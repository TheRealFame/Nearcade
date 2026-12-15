#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include <drm.h>
#include <drm_fourcc.h>
#include <drm_mode.h>
#include <xf86drm.h>
#include <xf86drmMode.h>
#include <jpeglib.h>

static volatile sig_atomic_t g_stop = 0;
static volatile sig_atomic_t g_force_full = 0;

static void on_sig(int sig) {
    (void)sig;
    g_stop = 1;
}

static void on_usr1(int sig) {
    (void)sig;
    g_force_full = 1;
}

static uint64_t now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static void write_be16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)(v & 0xff);
}

static void write_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)((v >> 16) & 0xff);
    p[2] = (uint8_t)((v >> 8) & 0xff);
    p[3] = (uint8_t)(v & 0xff);
}

static int write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    while (len > 0) {
        ssize_t n = write(fd, p, len);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static int find_vkms_card(uint32_t *out_crtc_id, uint32_t *out_w, uint32_t *out_h) {
    DIR *d = opendir("/dev/dri");
    if (!d) return -1;
    struct dirent *ent;
    int chosen_fd = -1;

    while ((ent = readdir(d)) != NULL) {
        if (strncmp(ent->d_name, "card", 4) != 0) continue;
        char path[512];
        snprintf(path, sizeof(path), "/dev/dri/%s", ent->d_name);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;

        drmVersionPtr ver = drmGetVersion(fd);
        int is_vkms = (ver && ver->name && strcmp(ver->name, "vkms") == 0);
        if (ver) drmFreeVersion(ver);
        if (!is_vkms) {
            close(fd);
            continue;
        }

        drmModeResPtr res = drmModeGetResources(fd);
        if (!res) {
            close(fd);
            continue;
        }
        for (int i = 0; i < res->count_connectors; i++) {
            drmModeConnectorPtr conn = drmModeGetConnector(fd, res->connectors[i]);
            if (!conn) continue;
            if (conn->connection == DRM_MODE_CONNECTED && conn->encoder_id) {
                drmModeEncoderPtr enc = drmModeGetEncoder(fd, conn->encoder_id);
                if (enc && enc->crtc_id) {
                    drmModeCrtcPtr crtc = drmModeGetCrtc(fd, enc->crtc_id);
                    if (crtc && crtc->mode_valid) {
                        *out_crtc_id = crtc->crtc_id;
                        *out_w = crtc->width;
                        *out_h = crtc->height;
                        chosen_fd = fd;
                        drmModeFreeCrtc(crtc);
                        drmModeFreeEncoder(enc);
                        drmModeFreeConnector(conn);
                        break;
                    }
                    if (crtc) drmModeFreeCrtc(crtc);
                }
                if (enc) drmModeFreeEncoder(enc);
            }
            drmModeFreeConnector(conn);
        }
        drmModeFreeResources(res);
        if (chosen_fd >= 0) break;
        close(fd);
    }
    closedir(d);
    return chosen_fd;
}

static uint32_t find_plane_for_crtc(int fd, uint32_t crtc_id, uint64_t want_type) {
    drmModePlaneResPtr pres = drmModeGetPlaneResources(fd);
    if (!pres) return 0;
    uint32_t found = 0;
    for (uint32_t i = 0; i < pres->count_planes && !found; i++) {
        drmModePlanePtr pl = drmModeGetPlane(fd, pres->planes[i]);
        if (!pl) continue;
        if (pl->crtc_id == crtc_id || (want_type == DRM_PLANE_TYPE_CURSOR && (pl->possible_crtcs != 0))) {
            drmModeObjectPropertiesPtr props = drmModeObjectGetProperties(fd, pl->plane_id, DRM_MODE_OBJECT_PLANE);
            if (props) {
                for (uint32_t p = 0; p < props->count_props; p++) {
                    drmModePropertyPtr prop = drmModeGetProperty(fd, props->props[p]);
                    if (prop) {
                        if (strcmp(prop->name, "type") == 0 && props->prop_values[p] == want_type) {
                            if (pl->crtc_id == crtc_id || want_type == DRM_PLANE_TYPE_CURSOR) {
                                found = pl->plane_id;
                            }
                        }
                        drmModeFreeProperty(prop);
                    }
                    if (found) break;
                }
                drmModeFreeObjectProperties(props);
            }
        }
        drmModeFreePlane(pl);
    }
    drmModeFreePlaneResources(pres);
    return found;
}

static void blend_cursor_argb(uint8_t *comp, int stride_bytes, int scr_w, int scr_h,
                              const uint8_t *cur, int cur_pitch, int cx, int cy, int cw, int ch) {
    for (int j = 0; j < ch; j++) {
        int dy = cy + j;
        if (dy < 0 || dy >= scr_h) continue;
        const uint8_t *srow = cur + (size_t)j * (size_t)cur_pitch;
        uint8_t *drow = comp + (size_t)dy * (size_t)stride_bytes;
        for (int i = 0; i < cw; i++) {
            int dx = cx + i;
            if (dx < 0 || dx >= scr_w) continue;
            const uint8_t *sp = srow + (size_t)i * 4;
            uint8_t a = sp[3];
            if (a == 0) continue;
            uint8_t *dp = drow + (size_t)dx * 4;
            if (a == 255) {
                dp[0] = sp[0]; dp[1] = sp[1]; dp[2] = sp[2]; dp[3] = 255;
            } else {
                uint32_t inv = 255U - a;
                dp[0] = (uint8_t)((sp[0] * a + dp[0] * inv) / 255U);
                dp[1] = (uint8_t)((sp[1] * a + dp[1] * inv) / 255U);
                dp[2] = (uint8_t)((sp[2] * a + dp[2] * inv) / 255U);
            }
        }
    }
}

static int encode_jpeg_rect(const uint8_t *bgra, int stride_bytes,
                            int rx, int ry, int rw, int rh, int quality,
                            uint8_t **out_buf, unsigned long *out_size) {
    struct jpeg_compress_struct cinfo;
    struct jpeg_error_mgr jerr;
    cinfo.err = jpeg_std_error(&jerr);
    jpeg_create_compress(&cinfo);

    *out_buf = NULL;
    *out_size = 0;
    jpeg_mem_dest(&cinfo, out_buf, out_size);

    cinfo.image_width = (JDIMENSION)rw;
    cinfo.image_height = (JDIMENSION)rh;
    cinfo.input_components = 4;
    cinfo.in_color_space = JCS_EXT_BGRX;
    jpeg_set_defaults(&cinfo);
    jpeg_set_quality(&cinfo, quality, TRUE);
    cinfo.dct_method = JDCT_FASTEST;

    jpeg_start_compress(&cinfo, TRUE);
    JSAMPROW row_ptr[1];
    while (cinfo.next_scanline < cinfo.image_height) {
        row_ptr[0] = (JSAMPROW)(bgra + (size_t)(ry + (int)cinfo.next_scanline) * (size_t)stride_bytes + (size_t)rx * 4);
        jpeg_write_scanlines(&cinfo, row_ptr, 1);
    }
    jpeg_finish_compress(&cinfo);
    jpeg_destroy_compress(&cinfo);
    return 0;
}

int main(int argc, char **argv) {
    int fps = 60;
    int quality = 78;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--fps") == 0 && i + 1 < argc) fps = atoi(argv[++i]);
        else if (strcmp(argv[i], "--quality") == 0 && i + 1 < argc) quality = atoi(argv[++i]);
    }
    if (fps < 15) fps = 15;
    if (fps > 240) fps = 240;

    signal(SIGTERM, on_sig);
    signal(SIGINT, on_sig);
    signal(SIGUSR1, on_usr1);

    uint32_t crtc_id = 0, width = 0, height = 0;
    int fd = -1;
    for (int attempt = 0; attempt < 20 && !g_stop; attempt++) {
        fd = find_vkms_card(&crtc_id, &width, &height);
        if (fd >= 0) break;
        usleep(250000);
    }
    if (fd < 0) {
        fprintf(stderr, "{\"type\":\"error\",\"message\":\"vkms active CRTC not found\"}\n");
        return 2;
    }

    drmSetClientCap(fd, DRM_CLIENT_CAP_UNIVERSAL_PLANES, 1);
    drmSetClientCap(fd, DRM_CLIENT_CAP_ATOMIC, 1);
    uint32_t primary_plane = find_plane_for_crtc(fd, crtc_id, DRM_PLANE_TYPE_PRIMARY);
    uint32_t cursor_plane = find_plane_for_crtc(fd, crtc_id, DRM_PLANE_TYPE_CURSOR);

    uint32_t prop_cx = 0, prop_cy = 0, prop_cw = 0, prop_ch = 0, prop_cfb = 0, prop_ccrtc = 0;
    if (cursor_plane) {
        drmModeObjectPropertiesPtr cprops = drmModeObjectGetProperties(fd, cursor_plane, DRM_MODE_OBJECT_PLANE);
        if (cprops) {
            for (uint32_t p = 0; p < cprops->count_props; p++) {
                drmModePropertyPtr pr = drmModeGetProperty(fd, cprops->props[p]);
                if (pr) {
                    if (strcmp(pr->name, "CRTC_X") == 0) prop_cx = pr->prop_id;
                    else if (strcmp(pr->name, "CRTC_Y") == 0) prop_cy = pr->prop_id;
                    else if (strcmp(pr->name, "CRTC_W") == 0) prop_cw = pr->prop_id;
                    else if (strcmp(pr->name, "CRTC_H") == 0) prop_ch = pr->prop_id;
                    else if (strcmp(pr->name, "FB_ID") == 0) prop_cfb = pr->prop_id;
                    else if (strcmp(pr->name, "CRTC_ID") == 0) prop_ccrtc = pr->prop_id;
                    drmModeFreeProperty(pr);
                }
            }
            drmModeFreeObjectProperties(cprops);
        }
    }
    if (!primary_plane) {
        fprintf(stderr, "{\"type\":\"error\",\"message\":\"vkms primary plane not found\"}\n");
        close(fd);
        return 3;
    }

    fprintf(stderr, "{\"type\":\"portal-ready\",\"w\":%u,\"h\":%u,\"mode\":\"vkms-drm\",\"cursor_plane\":%u}\n",
            width, height, cursor_plane);
    fflush(stderr);

    size_t row_bytes = (size_t)width * 4;
    size_t frame_bytes = row_bytes * (size_t)height;
    uint8_t *prev = (uint8_t *)calloc(1, frame_bytes);
    uint8_t *comp = (uint8_t *)calloc(1, frame_bytes);
    if (!prev || !comp) {
        free(prev); free(comp); close(fd);
        return 4;
    }

    uint64_t interval_ns = 1000000000ULL / (uint64_t)fps;
    int first = 1;
    uint32_t prev_cur_fb = 0;
    int prev_cx = 0, prev_cy = 0, prev_cw = 0, prev_ch = 0;
    uint32_t cached_cur_fb = 0;
    int cached_cur_w = 0, cached_cur_h = 0, cached_cur_pitch = 0;
    uint8_t *cached_cur_buf = NULL;

    while (!g_stop) {
        uint64_t t0 = now_ns();
        drmModePlanePtr pl = drmModeGetPlane(fd, primary_plane);
        if (pl && pl->fb_id) {
            drmModeFB2Ptr fb2 = drmModeGetFB2(fd, pl->fb_id);
            if (fb2 && fb2->handles[0]) {
                int prime_fd = -1;
                if (drmPrimeHandleToFD(fd, fb2->handles[0], DRM_CLOEXEC | O_RDONLY, &prime_fd) == 0 && prime_fd >= 0) {
                    uint32_t pitch = fb2->pitches[0];
                    size_t map_len = (size_t)pitch * (size_t)fb2->height;
                    uint8_t *map = (uint8_t *)mmap(NULL, map_len, PROT_READ, MAP_SHARED, prime_fd, fb2->offsets[0]);
                    if (map != MAP_FAILED) {
                        int min_y = (int)height, max_y = -1;
                        int min_x = (int)width, max_x = -1;

                        if (first || g_force_full) {
                            min_x = 0; min_y = 0; max_x = (int)width - 1; max_y = (int)height - 1;
                            first = 0;
                            g_force_full = 0;
                            for (uint32_t y = 0; y < height; y++) {
                                memcpy(prev + y * row_bytes, map + (size_t)y * pitch, row_bytes);
                            }
                        } else {
                            for (uint32_t y = 0; y < height; y++) {
                                const uint8_t *src_row = map + (size_t)y * pitch;
                                uint8_t *dst_row = prev + y * row_bytes;
                                if (memcmp(src_row, dst_row, row_bytes) != 0) {
                                    if ((int)y < min_y) min_y = (int)y;
                                    if ((int)y > max_y) max_y = (int)y;
                                    const uint32_t *s32 = (const uint32_t *)src_row;
                                    const uint32_t *d32 = (const uint32_t *)dst_row;
                                    for (int x = 0; x < (int)width; x++) {
                                        if (s32[x] != d32[x]) {
                                            if (x < min_x) min_x = x;
                                            break;
                                        }
                                    }
                                    for (int x = (int)width - 1; x >= min_x; x--) {
                                        if (s32[x] != d32[x]) {
                                            if (x > max_x) max_x = x;
                                            break;
                                        }
                                    }
                                    memcpy(dst_row, src_row, row_bytes);
                                }
                            }
                        }

                        // Check cursor plane unconditionally via atomic properties
                        uint32_t cur_fb = 0, c_crtc = 0;
                        int cx = 0, cy = 0, cw = 64, ch = 64;
                        if (cursor_plane) {
                            drmModeObjectPropertiesPtr cprops = drmModeObjectGetProperties(fd, cursor_plane, DRM_MODE_OBJECT_PLANE);
                            if (cprops) {
                                for (uint32_t p = 0; p < cprops->count_props; p++) {
                                    uint32_t pid = cprops->props[p];
                                    uint64_t val = cprops->prop_values[p];
                                    if (pid == prop_cx) cx = (int)(int32_t)(uint32_t)val;
                                    else if (pid == prop_cy) cy = (int)(int32_t)(uint32_t)val;
                                    else if (pid == prop_cw && val > 0) cw = (int)val;
                                    else if (pid == prop_ch && val > 0) ch = (int)val;
                                    else if (pid == prop_cfb) cur_fb = (uint32_t)val;
                                    else if (pid == prop_ccrtc) c_crtc = (uint32_t)val;
                                }
                                drmModeFreeObjectProperties(cprops);
                            }
                        }
                        if (c_crtc != crtc_id) cur_fb = 0;

                        if (cur_fb && cur_fb != cached_cur_fb) {
                            drmModeFB2Ptr cfb2 = drmModeGetFB2(fd, cur_fb);
                            if (cfb2 && cfb2->handles[0]) {
                                int cfd = -1;
                                if (drmPrimeHandleToFD(fd, cfb2->handles[0], DRM_CLOEXEC | O_RDONLY, &cfd) == 0 && cfd >= 0) {
                                    size_t cmap_len = (size_t)cfb2->pitches[0] * (size_t)cfb2->height;
                                    uint8_t *cmap = (uint8_t *)mmap(NULL, cmap_len, PROT_READ, MAP_SHARED, cfd, cfb2->offsets[0]);
                                    if (cmap != MAP_FAILED) {
                                        uint8_t *nb = (uint8_t *)realloc(cached_cur_buf, cmap_len);
                                        if (nb) {
                                            memcpy(nb, cmap, cmap_len);
                                            cached_cur_buf = nb;
                                            cached_cur_fb = cur_fb;
                                            cached_cur_w = (int)cfb2->width;
                                            cached_cur_h = (int)cfb2->height;
                                            cached_cur_pitch = (int)cfb2->pitches[0];
                                        }
                                        munmap(cmap, cmap_len);
                                    }
                                    close(cfd);
                                }
                            }
                            if (cfb2) drmModeFreeFB2(cfb2);
                        }
                        if (cur_fb && cached_cur_buf) {
                            cw = cached_cur_w;
                            ch = cached_cur_h;
                        }

                        if (cur_fb != prev_cur_fb || cx != prev_cx || cy != prev_cy || cw != prev_cw || ch != prev_ch) {
                            int boxes[2][4] = {
                                { prev_cur_fb ? prev_cx : 0, prev_cur_fb ? prev_cy : 0, prev_cur_fb ? prev_cw : 0, prev_cur_fb ? prev_ch : 0 },
                                { cur_fb ? cx : 0, cur_fb ? cy : 0, cur_fb ? cw : 0, cur_fb ? ch : 0 }
                            };
                            for (int b = 0; b < 2; b++) {
                                if (boxes[b][2] <= 0 || boxes[b][3] <= 0) continue;
                                int bx0 = boxes[b][0] < 0 ? 0 : boxes[b][0];
                                int by0 = boxes[b][1] < 0 ? 0 : boxes[b][1];
                                int bx1 = boxes[b][0] + boxes[b][2] - 1;
                                int by1 = boxes[b][1] + boxes[b][3] - 1;
                                if (bx1 >= (int)width) bx1 = (int)width - 1;
                                if (by1 >= (int)height) by1 = (int)height - 1;
                                if (bx0 <= bx1 && by0 <= by1) {
                                    if (bx0 < min_x) min_x = bx0;
                                    if (by0 < min_y) min_y = by0;
                                    if (bx1 > max_x) max_x = bx1;
                                    if (by1 > max_y) max_y = by1;
                                }
                            }
                            prev_cur_fb = cur_fb;
                            prev_cx = cx; prev_cy = cy; prev_cw = cw; prev_ch = ch;
                        }

                        if (max_y >= min_y && max_x >= min_x) {
                            int rx = min_x & ~1;
                            int ry = min_y & ~1;
                            int rw = ((max_x - rx + 1) + 1) & ~1;
                            int rh = ((max_y - ry + 1) + 1) & ~1;
                            if (rx + rw > (int)width) rw = (int)width - rx;
                            if (ry + rh > (int)height) rh = (int)height - ry;

                            const uint8_t *src_fb = prev;
                            if (cur_fb && cached_cur_buf &&
                                rx < cx + cw && rx + rw > cx &&
                                ry < cy + ch && ry + rh > cy) {
                                memcpy(comp + (size_t)ry * row_bytes, prev + (size_t)ry * row_bytes, (size_t)rh * row_bytes);
                                blend_cursor_argb(comp, (int)row_bytes, (int)width, (int)height,
                                                  cached_cur_buf, cached_cur_pitch, cx, cy,
                                                  cached_cur_w, cached_cur_h);
                                src_fb = comp;
                            }

                            uint8_t *jpg = NULL;
                            unsigned long jpg_len = 0;
                            encode_jpeg_rect(src_fb, (int)row_bytes, rx, ry, rw, rh, quality, &jpg, &jpg_len);
                            if (jpg && jpg_len > 0) {
                                uint32_t pkt_len = 3 + 12 + (uint32_t)jpg_len;
                                uint8_t hdr[19];
                                write_be32(hdr, pkt_len);
                                hdr[4] = 2; // tiles-jpeg packet type
                                write_be16(hdr + 5, 1); // numRects = 1
                                write_be16(hdr + 7, (uint16_t)rx);
                                write_be16(hdr + 9, (uint16_t)ry);
                                write_be16(hdr + 11, (uint16_t)rw);
                                write_be16(hdr + 13, (uint16_t)rh);
                                write_be32(hdr + 15, (uint32_t)jpg_len);
                                if (write_all(STDOUT_FILENO, hdr, sizeof(hdr)) < 0 ||
                                    write_all(STDOUT_FILENO, jpg, jpg_len) < 0) {
                                    g_stop = 1;
                                }
                            }
                            if (jpg) free(jpg);
                        }
                        munmap(map, map_len);
                    }
                    close(prime_fd);
                }
            }
            if (fb2) drmModeFreeFB2(fb2);
        }
        if (pl) drmModeFreePlane(pl);

        uint64_t elapsed = now_ns() - t0;
        if (elapsed < interval_ns && !g_stop) {
            usleep((useconds_t)((interval_ns - elapsed) / 1000ULL));
        }
    }

    free(comp);
    free(prev);
    close(fd);
    return 0;
}
