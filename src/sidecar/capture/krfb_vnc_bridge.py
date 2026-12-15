#!/usr/bin/env python3
"""
Direct RFB/VNC -> FFmpeg fMP4 capture bridge for krfb-virtualmonitor.
Eliminates the XDG Desktop Portal ScreenCast picker dialog completely for virtual displays.
"""

import argparse
import json
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

from cryptography.hazmat.decrepit.ciphers.algorithms import TripleDES
from cryptography.hazmat.primitives.ciphers import Cipher, modes


def jem(obj):
    sys.stderr.write(json.dumps(obj) + "\n")
    sys.stderr.flush()


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("VNC socket closed")
        buf.extend(chunk)
    return bytes(buf)


def vnc_des_key(password: str) -> bytes:
    raw = password.encode("utf-8", "replace")[:8].ljust(8, b"\x00")
    rev = bytearray(8)
    for i, b in enumerate(raw):
        r = 0
        for bit in range(8):
            if b & (1 << bit):
                r |= 1 << (7 - bit)
        rev[i] = r
    return bytes(rev)


def build_ffmpeg_args(a, w, h):
    kb = max(100, round(a.bitrate / 1000))
    g = max(1, int(a.fps / 2))
    args = [
        a.ffmpeg_bin, "-hide_banner", "-loglevel", "info",
        "-fflags", "nobuffer", "-flags", "low_delay",
        "-probesize", "32", "-analyzeduration", "0",
        "-f", "rawvideo", "-pix_fmt", "bgr0", "-s", f"{w}x{h}",
        "-framerate", str(a.fps), "-i", "-"
    ]
    if a.format == "ivf":
        args += [
            "-sws_flags", "fast_bilinear",
            "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "10",
            "-threads", "8", "-lag-in-frames", "0", "-error-resilient", "1",
            "-pix_fmt", "yuv420p", "-b:v", f"{kb}k", "-maxrate", f"{kb}k",
            "-bufsize", f"{max(500, kb // 8)}k", "-qmin", "12", "-qmax", "48",
            "-g", "30",
            "-f", "ivf", "-flush_packets", "1", "pipe:1"
        ]
        return args
    if a.format == "h264":
        if a.encoder == "vaapi":
            args += [
                "-init_hw_device", f"vaapi=va:{a.vaapi_device}",
                "-filter_hw_device", "va",
                "-vf", "format=nv12,hwupload",
                "-c:v", "h264_vaapi", "-profile:v", "constrained_baseline", "-level", "4.0",
                "-async_depth", "1", "-b:v", f"{kb}k", "-bf", "0", "-g", str(max(15, a.fps))
            ]
        elif a.encoder == "nvenc":
            args += [
                "-c:v", "h264_nvenc", "-profile:v", "baseline", "-preset", "p1", "-tune", "ll",
                "-delay", "0", "-b:v", f"{kb}k", "-bf", "0", "-g", str(max(15, a.fps))
            ]
        else:
            args += [
                "-sws_flags", "neighbor",
                "-c:v", "libx264", "-profile:v", "baseline", "-level", "4.0",
                "-preset", "ultrafast", "-tune", "zerolatency",
                "-pix_fmt", "yuv420p", "-b:v", f"{kb}k", "-bf", "0", "-g", str(max(15, a.fps))
            ]
        args += ["-f", "h264", "-flush_packets", "1", "pipe:1"]
        return args
    if a.encoder == "vaapi":
        args += [
            "-init_hw_device", f"vaapi=va:{a.vaapi_device}",
            "-filter_hw_device", "va",
            "-vf", "format=nv12,hwupload",
            "-c:v", "h264_vaapi", "-profile:v", "high", "-level", "4.2",
            "-async_depth", "1",
            "-b:v", f"{kb}k", "-bf", "0", "-g", str(g)
        ]
    elif a.encoder == "nvenc":
        args += [
            "-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll",
            "-delay", "0",
            "-b:v", f"{kb}k", "-bf", "0", "-g", str(g), "-cq", "20"
        ]
    else:
        args += [
            "-c:v", "libx264", "-profile:v", "high", "-level", "4.2",
            "-preset", "ultrafast", "-tune", "zerolatency",
            "-pix_fmt", "yuv420p",
            "-b:v", f"{kb}k", "-bf", "0", "-g", str(g)
        ]
    args += ["-f", "mp4", "-movflags", "empty_moov+default_base_moof+frag_every_frame+skip_sidx", "-flush_packets", "1", "pipe:1"]
    return args


def connect_rfb(host, port, password):
    sock = socket.create_connection((host, port), timeout=10)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    sock.settimeout(10)

    ver = recv_exact(sock, 12)
    if not ver.startswith(b"RFB "):
        raise RuntimeError(f"Unexpected RFB banner: {ver!r}")
    sock.sendall(b"RFB 003.008\n")

    num_types = recv_exact(sock, 1)[0]
    if num_types == 0:
        reason_len = struct.unpack(">I", recv_exact(sock, 4))[0]
        raise RuntimeError("RFB handshake failed: " + recv_exact(sock, reason_len).decode("utf-8", "replace"))
    sec_types = list(recv_exact(sock, num_types))

    if 2 in sec_types:
        sock.sendall(b"\x02")
        challenge = recv_exact(sock, 16)
        key = vnc_des_key(password)
        enc = Cipher(TripleDES(key * 3), modes.ECB()).encryptor()
        sock.sendall(enc.update(challenge) + enc.finalize())
    elif 1 in sec_types:
        sock.sendall(b"\x01")
    else:
        raise RuntimeError(f"Unsupported RFB security types: {sec_types}")

    sec_res = struct.unpack(">I", recv_exact(sock, 4))[0]
    if sec_res != 0:
        raise RuntimeError(f"RFB authentication failed (code {sec_res})")

    # ClientInit: shared = 1
    sock.sendall(b"\x01")
    srv_init = recv_exact(sock, 24)
    w, h = struct.unpack(">HH", srv_init[:4])
    name_len = struct.unpack(">I", srv_init[20:24])[0]
    if name_len:
        recv_exact(sock, name_len)

    # SetPixelFormat: 32bpp, depth 24, little-endian, true-color, R=16, G=8, B=0 (BGR0)
    pix_fmt = struct.pack(
        ">B3xBBBBHHHBBB3x",
        0,                   # msg=0
        32, 24, 0, 1,        # bpp=32, depth=24, big_endian=0, true_color=1
        255, 255, 255,       # r_max, g_max, b_max
        16, 8, 0             # r_shift, g_shift, b_shift
    )
    sock.sendall(pix_fmt)

    # SetEncodings: Raw (0)
    sock.sendall(struct.pack(">BxHi", 2, 1, 0))
    return sock, w, h


def run_tiles_mode(sock, w, h, fps):
    import io
    from PIL import Image

    stop = False
    force_full = False

    def on_sig(signum, frame):
        nonlocal stop
        stop = True

    def on_usr1(signum, frame):
        nonlocal force_full
        force_full = True

    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGINT, on_sig)
    if hasattr(signal, "SIGUSR1"):
        signal.signal(signal.SIGUSR1, on_usr1)

    out = sys.stdout.buffer
    interval = 1.0 / max(15, fps)
    req_pending = False

    def encode_rect(rw, rh, raw):
        im = Image.frombuffer("RGB", (rw, rh), raw, "raw", "BGRX", 0, 1)
        bio = io.BytesIO()
        im.save(bio, format="JPEG", quality=78, optimize=False)
        return bio.getvalue()

    def read_and_emit():
        nonlocal req_pending
        msg_type = recv_exact(sock, 1)[0]
        if msg_type == 0:  # FramebufferUpdate
            _, num_rects = struct.unpack(">BH", recv_exact(sock, 3))
            encoded = []
            for _ in range(num_rects):
                rx, ry, rw, rh, enc = struct.unpack(">HHHHi", recv_exact(sock, 12))
                if enc != 0:
                    raise RuntimeError(f"Unsupported VNC encoding {enc}")
                raw = recv_exact(sock, rh * rw * 4)
                if rw > 0 and rh > 0:
                    jpg = encode_rect(rw, rh, raw)
                    encoded.append((rx, ry, rw, rh, jpg))
            req_pending = False
            if encoded:
                parts = [struct.pack(">BH", 2, len(encoded))]
                for rx, ry, rw, rh, jpg in encoded:
                    parts.append(struct.pack(">HHHHI", rx, ry, rw, rh, len(jpg)))
                    parts.append(jpg)
                pkt = b"".join(parts)
                out.write(struct.pack(">I", len(pkt)) + pkt)
                out.flush()
        elif msg_type == 1:
            _, _, cnt = struct.unpack(">BHH", recv_exact(sock, 5))
            recv_exact(sock, cnt * 6)
        elif msg_type == 2:
            pass
        elif msg_type == 3:
            _, length = struct.unpack(">3sI", recv_exact(sock, 7))
            if length:
                recv_exact(sock, length)
        else:
            raise RuntimeError(f"Unknown RFB server message {msg_type}")

    try:
        sock.settimeout(5.0)
        sock.sendall(struct.pack(">BBHHHH", 3, 0, 0, 0, w, h))
        req_pending = True
        while req_pending and not stop:
            read_and_emit()

        last_req = time.monotonic()
        while not stop:
            if not req_pending:
                inc = 0 if force_full else 1
                force_full = False
                sock.sendall(struct.pack(">BBHHHH", 3, inc, 0, 0, w, h))
                req_pending = True
                last_req = time.monotonic()

            rlist, _, _ = select.select([sock], [], [], 0.05)
            if rlist:
                read_and_emit()
                while not stop:
                    r2, _, _ = select.select([sock], [], [], 0)
                    if not r2:
                        break
                    read_and_emit()
                # Pace incremental requests slightly only if we are running faster than fps
                elapsed = time.monotonic() - last_req
                if elapsed < interval * 0.5:
                    time.sleep(interval * 0.5 - elapsed)
    except Exception as e:
        if not stop:
            jem({"type": "error", "message": f"krfb VNC tiles error: {e}"})
    finally:
        try:
            sock.close()
        except Exception:
            pass
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--password", default="")
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=1200)
    ap.add_argument("--fps", type=int, default=60)
    ap.add_argument("--bitrate", type=int, default=4000000)
    ap.add_argument("--encoder", default="vaapi", choices=["vaapi", "nvenc", "software"])
    ap.add_argument("--vaapi-device", default="/dev/dri/renderD128")
    ap.add_argument("--ffmpeg-bin", default="ffmpeg")
    ap.add_argument("--format", default="mp4", choices=["mp4", "ivf", "h264", "tiles"])
    a = ap.parse_args()

    sock = None
    last_err = None
    for _ in range(15):
        try:
            sock, w, h = connect_rfb(a.host, a.port, a.password)
            break
        except Exception as e:
            last_err = e
            time.sleep(0.25)
    if sock is None:
        jem({"type": "error", "message": f"krfb VNC connect failed: {last_err}"})
        return 2

    jem({"type": "portal-ready", "w": w, "h": h, "mode": "krfb-vnc"})

    if a.format == "tiles":
        return run_tiles_mode(sock, w, h, a.fps)

    ff = subprocess.Popen(
        build_ffmpeg_args(a, w, h),
        stdin=subprocess.PIPE,
        stdout=sys.stdout.buffer,
        stderr=subprocess.PIPE,
    )

    def watch_err():
        try:
            while True:
                chunk = ff.stderr.read(65536)
                if not chunk:
                    break
                sys.stderr.write(chunk.decode("utf-8", "replace"))
                sys.stderr.flush()
        except Exception:
            pass

    threading.Thread(target=watch_err, daemon=True).start()

    stop = False
    def on_sig(signum, frame):
        nonlocal stop
        stop = True
        try:
            ff.terminate()
        except Exception:
            pass
    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGINT, on_sig)

    framebuf = bytearray(w * h * 4)
    stride = w * 4
    mv = memoryview(framebuf)
    interval = 1.0 / max(15, a.fps)
    req_pending = False
    dirty = False

    def drain_one_msg():
        nonlocal req_pending, dirty
        msg_type = recv_exact(sock, 1)[0]
        if msg_type == 0:  # FramebufferUpdate
            _, num_rects = struct.unpack(">BH", recv_exact(sock, 3))
            if num_rects > 0:
                dirty = True
            for _ in range(num_rects):
                rx, ry, rw, rh, enc = struct.unpack(">HHHHi", recv_exact(sock, 12))
                if enc != 0:
                    raise RuntimeError(f"Unsupported VNC encoding {enc}")
                row_bytes = rw * 4
                raw = recv_exact(sock, rh * row_bytes)
                if rw == w and rx == 0 and ry + rh <= h:
                    off = ry * stride
                    mv[off:off + len(raw)] = raw
                else:
                    rmv = memoryview(raw)
                    for row in range(rh):
                        dst = (ry + row) * stride + rx * 4
                        src = row * row_bytes
                        mv[dst:dst + row_bytes] = rmv[src:src + row_bytes]
            req_pending = False
        elif msg_type == 1:  # SetColourMapEntries
            _, _, cnt = struct.unpack(">BHH", recv_exact(sock, 5))
            recv_exact(sock, cnt * 6)
        elif msg_type == 2:  # Bell
            pass
        elif msg_type == 3:  # ServerCutText
            _, length = struct.unpack(">3sI", recv_exact(sock, 7))
            if length:
                recv_exact(sock, length)
        else:
            raise RuntimeError(f"Unknown RFB server message {msg_type}")

    try:
        sock.settimeout(5.0)
        # Wait for the initial full frame first
        sock.sendall(struct.pack(">BBHHHH", 3, 0, 0, 0, w, h))
        req_pending = True
        while req_pending and not stop:
            drain_one_msg()

        sock.settimeout(5.0)
        # Send initial frame immediately so decoder locks onto a keyframe without delay
        ff.stdin.write(framebuf)
        ff.stdin.flush()
        last_write = time.monotonic()
        dirty = False
        idle_keepalive = 0.1

        while not stop and ff.poll() is None:
            if not req_pending:
                sock.sendall(struct.pack(">BBHHHH", 3, 1, 0, 0, w, h))
                req_pending = True

            now = time.monotonic()
            # If we already have a dirty frame and >= interval has passed, emit immediately.
            # Otherwise wait up to interval (if dirty) or idle_keepalive (if clean) for VNC updates.
            wait_s = max(0.0, (last_write + (interval if dirty else idle_keepalive)) - now)
            if wait_s > 0:
                rlist, _, _ = select.select([sock], [], [], wait_s)
                if rlist:
                    drain_one_msg()
                    while not stop:
                        r2, _, _ = select.select([sock], [], [], 0)
                        if not r2:
                            break
                        drain_one_msg()
                    if not req_pending:
                        sock.sendall(struct.pack(">BBHHHH", 3, 1, 0, 0, w, h))
                        req_pending = True

            now2 = time.monotonic()
            if dirty and (now2 - last_write) >= interval * 0.9:
                ff.stdin.write(framebuf)
                ff.stdin.flush()
                last_write = now2
                dirty = False
            elif not dirty and (now2 - last_write) >= idle_keepalive:
                ff.stdin.write(framebuf)
                ff.stdin.flush()
                last_write = now2
    except Exception as e:
        if not stop:
            jem({"type": "error", "message": f"krfb VNC stream error: {e}"})
    finally:
        try:
            sock.close()
        except Exception:
            pass
        try:
            if ff.stdin:
                ff.stdin.close()
        except Exception:
            pass
        try:
            ff.terminate()
            ff.wait(timeout=2)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
