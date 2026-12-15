#!/usr/bin/env python3
"""
portal_bridge.py — Wayland capture bridge: XDG Portal screencast -> PipeWire
-> (GStreamer dumb reader) -> FFmpeg hardware encode -> fragmented MP4.

Why this shape: on Wayland, x11grab sees only the XWayland root (black +
cursor) and kmsgrab needs DRM master (the compositor holds it). The sanctioned
path is the portal, but FFmpeg cannot speak portal/PipeWire. So GStreamer does
exactly ONE dumb job (pipewiresrc -> rawvideo fdsink); every encoding decision
stays in FFmpeg, whose flags mirror CaptureManager._buildFFmpegArgs.

Process contract (matches the GStreamer-backend JSON-over-stdio protocol):
  - stdout (fd 1) carries PURE fragmented-MP4 bytes (pumped from ffmpeg).
    Node relays it to the HTTP stream server byte-identical to _startFFmpeg.
    NEVER print text to stdout.
  - stderr carries JSON status lines + ffmpeg's raw stderr passthrough
    (frame= progress lines feed the Node watchdog unchanged):
      {"type": "portal-ready", "width": W, "height": H, "fps": F, "node": N}
      {"type": "error", "message": "..."}
      {"type": "exit", "code": N, "who": "gst"|"ffmpeg"}
  - --test skips the portal (headless CI): videotestsrc ball -> same chain.
  - SIGTERM tears down children orderly (TERM, then KILL).

Portal flow adapted from gstreamer_webrtc.py (same persist/monitor choices).
"""
import argparse
import json
import os
import random
import signal
import subprocess
import sys
import threading

CHILDREN = []

# Children must die with us (even on SIGKILL, which we cannot catch):
# plain Popen orphans gst/ffmpeg into permanently-running zombies every time
# a supervisor kills this bridge. PDEATHSIG via preexec_fn is stdlib-only.
try:
    import ctypes as _ctypes

    _libc = _ctypes.CDLL("libc.so.6", use_errno=True)

    def _die_with_parent():
        try:
            _libc.prctl(1, signal.SIGTERM)
        except Exception:
            pass
except Exception:
    def _die_with_parent():
        pass


def jem(msg):
    sys.stderr.write(json.dumps(msg) + "\n")
    sys.stderr.flush()


def _token_store_path():
    cfg_dir = os.path.join(os.path.expanduser("~"), ".config", "Nearcade")
    os.makedirs(cfg_dir, exist_ok=True)
    return os.path.join(cfg_dir, "portal_tokens.json")


def load_restore_token(key):
    if not key:
        return None
    try:
        p = _token_store_path()
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f)
            val = data.get(key)
            return str(val) if val else None
    except Exception:
        pass
    return None


def save_restore_token(key, token):
    if not key or not token:
        return
    try:
        p = _token_store_path()
        data = {}
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f) or {}
        data[key] = str(token)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
    except Exception:
        pass


def clear_restore_token(key):
    if not key:
        return
    try:
        p = _token_store_path()
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                data = json.load(f) or {}
            if key in data:
                del data[key]
                with open(p, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=2)
    except Exception:
        pass


def find_gst_launch_and_env():
    """Find a gst-launch-1.0 binary + env that actually has pipewiresrc."""
    candidates = [
        ("/usr/bin/gst-launch-1.0", "/usr/bin/gst-inspect-1.0", "/usr/lib/x86_64-linux-gnu/gstreamer-1.0"),
        ("gst-launch-1.0", "gst-inspect-1.0", os.environ.get("GST_PLUGIN_PATH", "")),
    ]
    for launch_bin, inspect_bin, plugin_path in candidates:
        if launch_bin.startswith("/") and not os.path.exists(launch_bin):
            continue
        env = os.environ.copy()
        if plugin_path:
            env["GST_PLUGIN_PATH"] = plugin_path
        try:
            r = subprocess.run([inspect_bin, "pipewiresrc"], env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            if r.returncode == 0:
                return launch_bin, env
        except Exception:
            pass
    return "gst-launch-1.0", os.environ.copy()


def list_wayland_windows():
    """Enumerate open Wayland & XWayland windows via KWin WindowsRunner (or xwininfo fallback)."""
    windows = []
    seen = set()
    try:
        import dbus
        bus = dbus.SessionBus()
        runner = bus.get_object("org.kde.KWin", "/WindowsRunner")
        iface = dbus.Interface(runner, "org.kde.krunner1")
        for m in iface.Match(""):
            mid = str(m[0])
            title = str(m[1])
            app = str(m[2]) if len(m) > 2 else ""
            uuid = mid.split("_", 1)[1] if "_{" in mid else mid
            if uuid and uuid not in seen:
                seen.add(uuid)
                windows.append({"id": uuid, "title": title, "app": app, "backend": "kwin"})
        if windows:
            return windows
    except Exception:
        pass
    try:
        out = subprocess.check_output(["xwininfo", "-root", "-tree"], text=True, timeout=3)
        for line in out.splitlines():
            line = line.strip()
            if line.startswith("0x") and '"' in line:
                parts = line.split('"', 2)
                if len(parts) >= 2 and parts[1].strip():
                    wid = parts[0].strip().split()[0]
                    if wid not in seen:
                        seen.add(wid)
                        windows.append({"id": wid, "title": parts[1].strip(), "app": "x11", "backend": "xwininfo"})
    except Exception:
        pass
    return windows


def request_portal_screencast(source_type="any", restore_key=None):
    """Run CreateSession -> SelectSources(types, restore_token) -> Start -> OpenPipeWireRemote.
    Returns (fd, node_id, width, height) or (None, None, 0, 0) on failure.
    When a valid restore_token exists for restore_key, captures automatically with zero popup!"""
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib

    type_map = {"monitor": 1, "window": 2, "any": 3}
    source_mask = type_map.get(source_type, 3)
    saved_token = load_restore_token(restore_key) if restore_key else None

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    sender = bus.get_unique_name()[1:].replace('.', '_')

    token_create = "nearcade_pb_create_" + str(random.randint(100000, 999999))
    token_select = "nearcade_pb_select_" + str(random.randint(100000, 999999))
    token_start = "nearcade_pb_start_" + str(random.randint(100000, 999999))
    req_create = f"/org/freedesktop/portal/desktop/request/{sender}/{token_create}"
    req_select = f"/org/freedesktop/portal/desktop/request/{sender}/{token_select}"
    req_start = f"/org/freedesktop/portal/desktop/request/{sender}/{token_start}"

    portal = bus.get_object("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop")
    screencast = dbus.Interface(portal, "org.freedesktop.portal.ScreenCast")

    loop = GLib.MainLoop()
    out = {"fd": None, "node": None, "w": 0, "h": 0, "session": None, "denied": False}

    def on_start_response(response, results):
        bus.remove_signal_receiver(on_start_response, signal_name="Response", path=req_start)
        if response != 0:
            out["denied"] = True
            jem({"type": "error", "message": f"portal Start denied/timed out: {response}"})
            loop.quit()
            return
        new_token = results.get("restore_token")
        if new_token and restore_key:
            save_restore_token(restore_key, str(new_token))
        streams = results.get('streams', [])
        if streams:
            out["node"] = int(streams[0][0])
            props = dict(streams[0][1]) if len(streams[0]) > 1 else {}
            size = props.get('size', (0, 0))
            try:
                out["w"], out["h"] = int(size[0]), int(size[1])
            except Exception:
                pass
            try:
                fd = screencast.OpenPipeWireRemote(
                    dbus.ObjectPath(out["session"]), dbus.Dictionary(signature='sv'))
                out["fd"] = fd.take()
            except Exception as e:
                jem({"type": "error", "message": f"OpenPipeWireRemote failed: {e}"})
        loop.quit()

    def on_select_response(response, results):
        bus.remove_signal_receiver(on_select_response, signal_name="Response", path=req_select)
        if response != 0:
            out["denied"] = True
            jem({"type": "error", "message": f"portal SelectSources failed: {response}"})
            loop.quit()
            return
        bus.add_signal_receiver(on_start_response, signal_name="Response",
                                bus_name="org.freedesktop.portal.Desktop", path=req_start)
        screencast.Start(dbus.ObjectPath(out["session"]), "",
                         dbus.Dictionary({"handle_token": token_start}, signature='sv'))

    def on_create_response(response, results):
        bus.remove_signal_receiver(on_create_response, signal_name="Response", path=req_create)
        if response != 0:
            jem({"type": "error", "message": f"portal CreateSession failed: {response}"})
            loop.quit()
            return
        handle = results.get('session_handle')
        if not handle:
            loop.quit()
            return
        out["session"] = str(handle)
        bus.add_signal_receiver(on_select_response, signal_name="Response",
                                bus_name="org.freedesktop.portal.Desktop", path=req_select)
        select_opts = {
            "types": dbus.UInt32(source_mask),
            "multiple": False,
            "handle_token": token_select,
            "persist_mode": dbus.UInt32(2 if restore_key else 1),
        }
        if saved_token:
            select_opts["restore_token"] = str(saved_token)
        screencast.SelectSources(
            dbus.ObjectPath(out["session"]),
            dbus.Dictionary(select_opts, signature='sv'))

    bus.add_signal_receiver(on_create_response, signal_name="Response",
                            bus_name="org.freedesktop.portal.Desktop", path=req_create)
    screencast.CreateSession(
        dbus.Dictionary({"session_handle_token": token_create,
                         "handle_token": token_create}, signature='sv'))
    GLib.timeout_add_seconds(60, loop.quit)
    loop.run()

    # If a saved restore_token failed (e.g. target window closed), clear stale token & retry interactively once
    if out["fd"] is None and saved_token and restore_key:
        clear_restore_token(restore_key)
        return request_portal_screencast(source_type=source_type, restore_key=restore_key)

    return out["fd"], out["node"], out["w"], out["h"]


def build_ffmpeg_args(a, w, h):
    kb = max(100, round(a.bitrate / 1000))
    g = max(1, int(a.fps / 2))  # 0.5s GOP for fast sync and minimal buffer latency
    args = ["-hide_banner", "-loglevel", "info",
            "-fflags", "nobuffer", "-flags", "low_delay",
            "-probesize", "32", "-analyzeduration", "0",
            "-f", "rawvideo", "-pix_fmt", "nv12", "-s", f"{w}x{h}",
            "-framerate", str(a.fps), "-i", "-"]
    if a.encoder == "vaapi":
        args += ["-init_hw_device", f"vaapi=va:{a.vaapi_device}",
                 "-filter_hw_device", "va",
                 "-vf", "format=nv12,hwupload",
                 "-c:v", "h264_vaapi", "-profile:v", "high", "-level", "4.2",
                 "-async_depth", "1",
                 "-b:v", f"{kb}k", "-bf", "0", "-g", str(g)]
    elif a.encoder == "nvenc":
        args += ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll",
                 "-delay", "0",
                 "-b:v", f"{kb}k", "-bf", "0", "-g", str(g), "-cq", "20"]
    else:
        args += ["-c:v", "libx264", "-profile:v", "high", "-level", "4.2",
                 "-preset", "ultrafast", "-tune", "zerolatency",
                 "-pix_fmt", "yuv420p",
                 "-b:v", f"{kb}k", "-bf", "0", "-g", str(g)]
    args += ["-f", "mp4", "-movflags", "empty_moov+default_base_moof+frag_every_frame+skip_sidx", "-flush_packets", "1", "pipe:1"]
    return args


def ensure_clean_pipewire_node(node_id):
    """
    Cleans up any dead or dormant link (like an inactive Steam Remote Play link)
    attached to the PipeWire video node that could cause buffer exhaustion.
    """
    try:
        res = subprocess.run(["pw-cli", "list-objects", "Link"], capture_output=True, text=True, timeout=2)
        if res.returncode == 0:
            current_id = None
            for line in res.stdout.splitlines():
                line = line.strip()
                if line.startswith("id "):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].rstrip(',').isdigit():
                        current_id = parts[1].rstrip(',')
                elif f'link.output.node = "{node_id}"' in line and current_id:
                    subprocess.run(["pw-cli", "destroy", current_id], capture_output=True, timeout=2)
    except Exception:
        pass


def build_gst_args(gst_bin, fd, node, w, h, fps, raw_w):
    keepalive = max(1, int(1000 / fps))
    return [
        gst_bin, "--quiet",
        "pipewiresrc", f"fd={fd}", f"path={node}",
        "always-copy=true", f"keepalive-time={keepalive}", "do-timestamp=true", "!",
        "video/x-raw", "!",
        "videoconvert", "!", "videoscale", "!", "videorate", "drop-only=true", "!",
        f"video/x-raw,format=NV12,width={w},height={h},framerate={fps}/1", "!",
        "fdsink", "sync=false", f"fd={raw_w}"
    ]


def teardown(signum=None, frame=None):
    for p in CHILDREN:
        try:
            p.terminate()
        except Exception:
            pass


def _forward_gst_err(gst):
    """Forward gst stderr (prefixed) so deaths are diagnosable downstream."""
    try:
        while True:
            chunk = gst.stderr.read(4096)
            if not chunk:
                break
            for line in chunk.decode('utf-8', 'replace').split('\n'):
                line = line.strip()
                if line:
                    sys.stderr.write(f"[gst] {line}\n")
                    sys.stderr.flush()
    except Exception:
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--width", type=int, default=960)
    ap.add_argument("--height", type=int, default=540)
    ap.add_argument("--fps", type=int, default=70)
    ap.add_argument("--bitrate", type=int, default=4000000)
    ap.add_argument("--encoder", default="software", choices=["vaapi", "nvenc", "software"])
    ap.add_argument("--vaapi-device", default="/dev/dri/renderD128")
    ap.add_argument("--ffmpeg-bin", default="ffmpeg")
    ap.add_argument("--source-type", default="any", choices=["monitor", "window", "any"],
                    help="Portal source type: monitor, window, or any (monitor|window)")
    ap.add_argument("--restore-key", default="default",
                    help="Key for persisting portal restore_token across launches (auto-capture without popup)")
    ap.add_argument("--clear-restore-token", action="store_true",
                    help="Clear saved restore_token for --restore-key before starting")
    ap.add_argument("--list-windows", action="store_true",
                    help="Print JSON list of open Wayland/XWayland windows and exit")
    ap.add_argument("--test", action="store_true",
                    help="headless self-test: videotestsrc instead of portal")
    a = ap.parse_args()

    if a.list_windows:
        sys.stdout.write(json.dumps(list_wayland_windows(), indent=2) + "\n")
        return 0

    if a.clear_restore_token:
        clear_restore_token(a.restore_key)

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda s, f: (teardown(), sys.exit(0)))

    gst_bin, gst_env = find_gst_launch_and_env()
    w, h = a.width, a.height
    if a.test:
        # fdsink sync=true is LOAD-BEARING (like --quiet and videorate):
        # fdsink defaults to sync=false, i.e. an unthrottled firehose
        # (videotestsrc blasted 386fps here). sync=true paces to the pipeline
        # clock so the encoder receives realtime cadence.
        src = (f"videotestsrc pattern=ball ! video/x-raw,width={w},height={h} ! "
               f"videoconvert ! videorate ! "
               f"video/x-raw,format=NV12,width={w},height={h},framerate={a.fps}/1 ! fdsink sync=true")
        # --quiet is LOAD-BEARING: gst-launch status lines go to stdout by
        # default and would interleave with (and corrupt) the rawvideo bytes.
        # gst stderr is FORWARDED (not DEVNULL): a silent gst death is
        # otherwise undiagnosable; Node ignores non-frame lines harmlessly.
        gst = subprocess.Popen(
            [gst_bin, "--quiet"] + src.split() + ["fd=1"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=gst_env,
            preexec_fn=_die_with_parent)
        CHILDREN.append(gst)
        raw_r, raw_w = gst.stdout, None
        threading.Thread(target=_forward_gst_err, args=(gst,),
                         daemon=True).start()
    else:
        fd, node, pw, ph = request_portal_screencast(source_type=a.source_type, restore_key=a.restore_key)
        if fd is None or node is None:
            jem({"type": "error", "message": "portal produced no stream (denied/timeout)"})
            return 2

        is_gamescope = (
            os.environ.get("XDG_CURRENT_DESKTOP", "").lower() == "gamescope" or
            os.environ.get("DESKTOP_SESSION", "").lower() == "gamescope-wayland" or
            os.environ.get("SteamDeck") == "1" or
            os.environ.get("GAMESCOPE_WAYLAND_DISPLAY") is not None or
            os.path.exists("/run/user/1000/gamescope-0")
        )
        if pw > 0 and ph > 0:
            w, h = pw, ph
        elif is_gamescope:
            w, h = (1280, 800) if (a.width == 960 and a.height == 540) else (a.width, a.height)

        ensure_clean_pipewire_node(node)

        raw_r, raw_w = os.pipe()
        gst = subprocess.Popen(
            build_gst_args(gst_bin, fd, node, w, h, a.fps, raw_w),
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=gst_env,
            pass_fds=(fd, raw_w), preexec_fn=_die_with_parent)
        CHILDREN.append(gst)
        threading.Thread(target=_forward_gst_err, args=(gst,),
                         daemon=True).start()
        os.close(raw_w)

    jem({"type": "portal-ready" if not a.test else "test-ready",
         "width": w, "height": h, "fps": a.fps, "node": node if not a.test else -1})

    ff = subprocess.Popen(
        [a.ffmpeg_bin] + build_ffmpeg_args(a, w, h),
        stdin=raw_r, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        preexec_fn=_die_with_parent)
    CHILDREN.append(ff)
    if not a.test:
        try:
            os.close(raw_r)
        except Exception:
            pass

    # Pump compressed MP4 to OUR stdout (the Node relay) using raw descriptor reads
    # to avoid io.BufferedReader 64KB fill latency.
    out_fd = sys.stdout.fileno()
    in_fd = ff.stdout.fileno()

    def pump():
        try:
            while True:
                chunk = os.read(in_fd, 65536)
                if not chunk:
                    break
                os.write(out_fd, chunk)
        except Exception:
            pass

    # Forward ffmpeg stderr (frame= progress + errors) to OUR stderr.
    # CHUNK reads, never readline(): ffmpeg progress updates are \r-terminated
    # (no \n until exit) — readline() would starve the watchdog forever while
    # encoding runs perfectly. This exact bug cost a full debug session.
    def watch_err():
        try:
            while True:
                chunk = ff.stderr.read(65536)
                if not chunk:
                    break
                sys.stderr.write(chunk.decode('utf-8', 'replace'))
                sys.stderr.flush()
        except Exception:
            pass

    threading.Thread(target=pump, daemon=True).start()
    threading.Thread(target=watch_err, daemon=True).start()

    code = ff.wait()
    jem({"type": "exit", "code": code, "who": "ffmpeg"})
    if gst.poll() is None:
        try:
            gst.terminate()
            gst.wait(timeout=3)
        except Exception:
            try:
                gst.kill()
            except Exception:
                pass
    if gst.returncode not in (0, None):
        jem({"type": "exit", "code": gst.returncode, "who": "gst"})
    return 0 if code == 0 else 3


if __name__ == "__main__":
    sys.exit(main())
