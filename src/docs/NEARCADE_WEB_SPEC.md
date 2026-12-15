# Nearcade Web — Architecture & Prototype Spec

## 1. Overview
**Nearcade Web** is a zero-install, serverless couch co-op mode that runs entirely inside standard web browsers. It complements Desktop Nearcade rather than replacing it:

| Capability | Desktop Nearcade | Nearcade Web |
|---|---|---|
| Target Games | Native PC games (Steam, Vulkan, DX11/12, OpenGL) | Browser-runnable games (Wasm emulators, DOSBox, PICO-8, HTML5, Godot Web) |
| Host Requirements | Electron app + OS capture/audio/input drivers (`uinput`/`ViGEmBus`) | Any modern browser tab |
| Server Infrastructure | Optional VPS / Tunnel (`zrok`, `cloudflared`) | Static hosting (Cloudflare Pages) + serverless P2P signaling (Trystero / Nostr) + STUN |
| Viewer Requirements | Browser | Browser |

---

## 2. Core Pipeline (Zero Native Code)

### 2.1 Video & Audio Capture (Host Browser Tab)
Because the game or emulator renders directly inside a `<canvas>` and `AudioContext` owned by the host tab:
1. **Video:** `const videoStream = gameCanvas.captureStream(60);`
2. **Audio:** Route the emulator/game `AudioContext` output into `const audioDest = audioCtx.createMediaStreamDestination();`
3. Combine tracks into a single `MediaStream` and attach to each viewer's `RTCPeerConnection` (`pc.addTrack(track, stream)`), or optionally encode frames via `VideoEncoder` over `RTCDataChannel` on Chromium hosts.
4. No OS screen-capture picker (`getDisplayMedia`), no PipeWire/PulseAudio loopback, and no DXGI/GPU adapter quirks are needed.

### 2.2 Virtual Input Injection (No `uinput` / `ViGEmBus`)
Viewers poll `navigator.getGamepads()`, keyboard, or on-screen touch controls and send compact JSON input packets over an unordered, unreliable `RTCDataChannel` (`orp-input`, `ordered: false, maxRetransmits: 0`):

```json
{
  "type": "gamepad",
  "slot": 1,
  "axes": [0.0, -1.0, 0.0, 0.0],
  "buttons": [1, 0, 0, 0]
}
```

On the host tab, incoming viewer packets update an in-memory **Virtual Gamepad Table** (`virtualPads[slot]`):
- **HTML5 / Godot Web Games:** Wrap `navigator.getGamepads()` in the game frame so `navigator.getGamepads()[1..3]` returns the remote viewers' live `Gamepad`-shaped state at 60Hz alongside the host's local controller at slot `0`.
- **Wasm Emulators (EmulatorJS / RetroArch Wasm):** Map `virtualPads[1..3]` directly to EmulatorJS/RetroArch player ports 2–4.

---

## 3. Serverless Signaling & Room Discovery
- **Static App:** Hosted on Cloudflare Pages (`nearcade.cutefame.net/web`).
- **Signaling:** Trystero (BitTorrent trackers) or Nostr relays exchange SDP offers/answers and ICE candidates between the host tab and viewer tabs using a Room Code / PIN.
- **NAT Traversal:** Free public STUN servers (`stun:stun.l.google.com:19302`, `tools/always-online-stun`) handle direct P2P connections for most home networks.
- **Optional Arcade Integration:** Hosts can advertise their Nearcade Web room on `nearcade.cutefame.net` with a `"web"` tag so players know zero downloads are needed.

---

## 4. Security & Isolation
- **Host-Owned Game Files:** ROMs, `.wasm` bundles, or game zips stay strictly in the host browser's memory; viewers only receive the rendered video/audio stream.
- **Sandboxed Game Iframe:** Third-party HTML5/Wasm games run inside a sandboxed `<iframe>` (`allow-scripts allow-same-origin` only when needed for `getGamepads` shim), isolated from the host's signaling keys or localStorage.
- **Input Rate & Slot Enforcement:** The host assigns each peer a fixed player slot (`1..3`) and ignores out-of-bounds axes/button payloads.

---

## 5. Local Test Environment (`tools/nearcade-web-lab/`)
A self-contained test lab is included in `tools/nearcade-web-lab/` to validate 60fps canvas + WebAudio streaming and P2P DataChannel input latency locally:
- `server.js`: Lightweight HTTP + WebSocket signaling server (port `3099`).
- `public/index.html`: Side-by-side Split Lab (Host + Viewer in one window) plus separate-tab/LAN URLs.
- `public/host.html`: 60fps 4-player co-op Canvas + WebAudio test game (`captureStream(60)` + WebRTC host).
- `public/viewer.html`: WebRTC viewer + Gamepad/Keyboard/Touch sender + RTT/FPS telemetry.
