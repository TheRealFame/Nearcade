#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int (*real_open)(const char *, int, ...) = NULL;
static int (*real_open64)(const char *, int, ...) = NULL;
static int (*real_openat)(int, const char *, int, ...) = NULL;
static int (*real_openat64)(int, const char *, int, ...) = NULL;

static void init_syms(void) {
    if (!real_open) real_open = dlsym(RTLD_NEXT, "open");
    if (!real_open64) real_open64 = dlsym(RTLD_NEXT, "open64");
    if (!real_openat) real_openat = dlsym(RTLD_NEXT, "openat");
    if (!real_openat64) real_openat64 = dlsym(RTLD_NEXT, "openat64");
}

static const char *extract_input_node(const char *path) {
    if (!path) return NULL;
    const char *base = NULL;
    if (strncmp(path, "/dev/input/", 11) == 0) {
        base = path + 11;
    } else if (strncmp(path, "event", 5) == 0 || strncmp(path, "js", 2) == 0) {
        base = path;
    } else {
        return NULL;
    }
    if (strncmp(base, "event", 5) == 0 && base[5] >= '0' && base[5] <= '9') return base;
    if (strncmp(base, "js", 2) == 0 && base[2] >= '0' && base[2] <= '9') return base;
    return NULL;
}

static int is_allowed_virtual_input(const char *node) {
    char sys_dev[PATH_MAX];
    char resolved[PATH_MAX];
    snprintf(sys_dev, sizeof(sys_dev), "/sys/class/input/%s/device", node);
    if (!realpath(sys_dev, resolved)) return 0;

    /* Block all hardware devices (PCI/USB/HID); only allow virtual uinput nodes */
    if (strncmp(resolved, "/sys/devices/virtual/input/", 27) != 0) {
        return 0;
    }

    /* Block host-side virtual remappers like ydotoold / input-remapper */
    char name_path[PATH_MAX];
    snprintf(name_path, sizeof(name_path), "/sys/class/input/%s/device/name", node);
    init_syms();
    int fd = real_open ? real_open(name_path, O_RDONLY) : -1;
    if (fd >= 0) {
        char buf[256] = {0};
        ssize_t n = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (n > 0) {
            if (strncmp(buf, "ydotoold", 8) == 0 || strncmp(buf, "input-remapper", 14) == 0) {
                return 0;
            }
        }
    }
    return 1;
}

static int should_block_path(int dirfd, const char *path) {
    if (!path) return 0;
    const char *node = extract_input_node(path);
    if (!node) return 0;

    /* If relative name, verify dirfd points to /dev/input */
    if (path[0] != '/') {
        if (dirfd == AT_FDCWD) return 0;
        char fd_link[64], dir_path[PATH_MAX];
        snprintf(fd_link, sizeof(fd_link), "/proc/self/fd/%d", dirfd);
        ssize_t len = readlink(fd_link, dir_path, sizeof(dir_path) - 1);
        if (len <= 0) return 0;
        dir_path[len] = '\0';
        if (strcmp(dir_path, "/dev/input") != 0) return 0;
    }

    return !is_allowed_virtual_input(node);
}

int open(const char *pathname, int flags, ...) {
    init_syms();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    if (should_block_path(AT_FDCWD, pathname)) {
        errno = EACCES;
        return -1;
    }
    return (flags & (O_CREAT | O_TMPFILE)) ? real_open(pathname, flags, mode) : real_open(pathname, flags);
}

int open64(const char *pathname, int flags, ...) {
    init_syms();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    if (should_block_path(AT_FDCWD, pathname)) {
        errno = EACCES;
        return -1;
    }
    return (flags & (O_CREAT | O_TMPFILE)) ? real_open64(pathname, flags, mode) : real_open64(pathname, flags);
}

int openat(int dirfd, const char *pathname, int flags, ...) {
    init_syms();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    if (should_block_path(dirfd, pathname)) {
        errno = EACCES;
        return -1;
    }
    return (flags & (O_CREAT | O_TMPFILE)) ? real_openat(dirfd, pathname, flags, mode) : real_openat(dirfd, pathname, flags);
}

int openat64(int dirfd, const char *pathname, int flags, ...) {
    init_syms();
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = (mode_t)va_arg(ap, int);
        va_end(ap);
    }
    if (should_block_path(dirfd, pathname)) {
        errno = EACCES;
        return -1;
    }
    return (flags & (O_CREAT | O_TMPFILE)) ? real_openat64(dirfd, pathname, flags, mode) : real_openat64(dirfd, pathname, flags);
}
