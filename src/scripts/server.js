const express = require("express");
const http = require("http");
const https = require("https");
const WebSocket = require("ws");
const crypto = require('crypto');
const { z } = require('zod');
const rateLimitMiddleware = require('express-rate-limit');
require('dotenv').config();
const si = require('systeminformation');
const systemDoctor = require('./core/system-doctor.js');

// Helper to anonymize IPs so we never store them
function hashIp(ip) { return crypto.createHash('sha256').update(ip).digest('hex'); }
const os = require("os");

// --- STREAMER PRIVACY SCRUBBER ---
const _origLog = console.log;
console.log = function (...args) {
  let msg = args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a, null, 2); } catch (_) { return String(a); }
  }).join(' ');

  // Blur IPv4 addresses (except localhost and local LAN IPs)
  msg = msg.replace(/\b(?!127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3})(?:\d{1,3}\.){3}\d{1,3}\b/g, '***.***.***.***');

  // Blur Cloudflare tunnel URLs
  msg = msg.replace(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g, 'https://********.trycloudflare.com');

  // Blur Zrok / Playit / localhost.run / serveo URLs
  msg = msg.replace(/https:\/\/[a-zA-Z0-9-]+\.(share\.zrok\.io|playit\.gg|lhr\.life|serveo\.net|serveousercontent\.com)/g, 'https://********.$1');

  // Blur VPS SSH strings
  msg = msg.replace(/([a-zA-Z0-9_-]+@\*\*\*\.\*\*\*\.\*\*\*\.\*\*\*)/g, '********@***.***.***.***');

  // Blur VPS Master Key (64-char hex)
  msg = msg.replace(/("?vpsMasterKey"?\s*:\s*['"]?)[a-fA-F0-9]{64}(['"]?)/g, '$1********$2');

  // Blur Session Password
  msg = msg.replace(/("?sessionPassword"?\s*:\s*['"]?)[^'"\s,]+(['"]?)/g, '$1********$2');

  // Blur global PIN
  if (typeof PIN !== 'undefined' && PIN) {
    msg = msg.replace(new RegExp(PIN, 'g'), '****');
  }

  _origLog.call(console, msg);
};

const _origErr = console.error;
console.error = function (...args) {
  let callerInfo = '';
  try {
    const stack = new Error().stack.split('\\n');
    const caller = stack[2] || '';
    const match = caller.match(/\\((.*):(\\d+):(\\d+)\\)/) || caller.match(/at (.*):(\\d+):(\\d+)/);
    if (match) {
      const file = require('path').basename(match[1]);
      callerInfo = `[${file}:${match[2]}] `;
    }
  } catch (e) {}

  let msg = args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a, null, 2); } catch (_) { return String(a); }
  }).join(' ');

  // Blur sensitive data exactly like console.log
  msg = msg.replace(/\b(?!127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3})(?:\d{1,3}\.){3}\d{1,3}\b/g, '***.***.***.***');
  msg = msg.replace(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g, 'https://********.trycloudflare.com');
  msg = msg.replace(/https:\/\/[a-zA-Z0-9-]+\.(share\.zrok\.io|playit\.gg|lhr\.life|serveo\.net|serveousercontent\.com)/g, 'https://********.$1');
  msg = msg.replace(/([a-zA-Z0-9_-]+@\*\*\*\.\*\*\*\.\*\*\*\.\*\*\*)/g, '********@***.***.***.***');
  msg = msg.replace(/("?vpsMasterKey"?\s*:\s*['"]?)[a-fA-F0-9]{64}(['"]?)/g, '$1********$2');
  msg = msg.replace(/("?sessionPassword"?\s*:\s*['"]?)[^'"\s,]+(['"]?)/g, '$1********$2');
  if (typeof PIN !== 'undefined' && PIN) {
    msg = msg.replace(new RegExp(PIN, 'g'), '****');
  }

  if (callerInfo) {
    _origErr.call(console, callerInfo + msg);
  } else {
    _origErr.call(console, msg);
  }
};

const net = require("net");
const fs = require("fs");
const path = require('path');
const sidecarPath = __dirname.includes('app.asar')
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'src', 'sidecar', 'input_driver.py')
  : path.join(__dirname, "..", "sidecar", "input_driver.py");
const { exec, spawn } = require("child_process");
const open = (...args) => import('open').then(({ default: open }) => open(...args));
const which = require("which");
const tunnels = require('./core/network/tunnels.js');

const captureManager = require('../sidecar/capture/CaptureManager.js');
let activePort = 3000;
let hostWS = null;
let hostRegion = '';
let tunnelUrl = null;

// ── WiVRn lifecycle ──────────────────────────────────────────────────
let wivrnVrActivityTimer = null;
const WIVRN_VR_TIMEOUT_MS = 10000;

function wivrnBumpVrActivity() {
  if (wivrnVrActivityTimer) clearTimeout(wivrnVrActivityTimer);
  wivrnVrActivityTimer = setTimeout(() => {
    console.log('[WiVRn] No VR data for 10s — shutting down WiVRn');
    wivrnInt.stopServer();
  }, WIVRN_VR_TIMEOUT_MS);
}

async function wivrnEnsureRunning() {
  console.log('[WiVRn Trace] wivrnEnsureRunning called');
  
  // Check if the host has VR mode enabled. If not, don't spawn WiVRn.
  const cfg = loadConfig();
  if (!cfg.vrMode) {
    console.log('[WiVRn Trace] Aborting: Host vrMode is OFF in settings');
    return false;
  }
  
  if (wivrnInt._isServerOnBus()) {
    console.log('[WiVRn Trace] Server already on D-Bus');
    return true;
  }
  console.log('[WiVRn Trace] Starting server...');
  const result = await wivrnInt.startServer();
  if (!result.ok) {
    console.log('[WiVRn Trace] Failed to start:', result.message);
    return false;
  }
  console.log('[WiVRn Trace] Server started on D-Bus successfully');
  return true;
}
const MAX_VIEWER_CONTROLLERS = 1;
let uinputProc = null;
let audioProc = null;
const viewers = new Map();
const viewerWcHttpStreams = new Map();
const viewerNames = new Map();
const viewerTokens = new Map();
const viewerColors = new Map();
const viewerAvatars = new Map();
const viewerPlatforms = new Map();
const viewerWcSupport = new Map();
const viewerModalities = new Map();
const inputPerms = new Map();
const pinAttempts = new Map();
const urlSpam = new Map();
const reports = new Map();    // anonHash -> Array<{ timestamp, sessionId }>
const bannedIps = new Map();  // anonHash -> { bannedAt, expiresAt, reason }
const whitelistedIps = new Set(); // anonHash — these IPs never get reported/escalated

// Tournament mode flag — kept in sync with config so /ws/input can read it
// without calling loadConfig() on every gamepad packet.
let _tournamentMode = false;

// ── Friend list & ping module ─────────────────────────────────────────
// friendsEnabled + friends persist in a DEDICATED friends.json so a large
// list (100+ entries) never bloats or rewrites the main config file.
// Pings are ephemeral in memory. Friends are keyed by the friend's own
// persistent UUID (generated by their own server) — the avatar number is
// NOT an identity; display names/avatars are display-only.
const friendPings = []; // { uuid, name, avatar, url, at }
const MAX_FRIEND_PINGS = 30;
// Pending P2P invites received from friend servers: friendUuid → { fromUuid, fromName, roomCode, at }
const pendingP2PInvites = new Map();
const MAX_PENDING_INVITES = 20;
let _friendsCache = null; // { enabled, myUuid, friends: [{uuid, name, avatar, url}] }

function getFriendsConfig() {
  if (_friendsCache) return _friendsCache;
  try {
    if (fs.existsSync(FRIENDS_FILE)) {
      const data = JSON.parse(fs.readFileSync(FRIENDS_FILE, 'utf8'));
      _friendsCache = {
        enabled: data.enabled === true,
        myUuid: data.myUuid || '',
        friends: Array.isArray(data.friends) ? data.friends : []
      };
    } else {
      _friendsCache = { enabled: false, myUuid: '', friends: [] };
    }
  } catch (e) {
    console.error('[friends] Error reading friends.json:', e.message);
    _friendsCache = { enabled: false, myUuid: '', friends: [] };
  }
  // This server's own persistent identity — the non-replicable ID friends
  // use to add us. Generated once, stored forever.
  if (!_friendsCache.myUuid) {
    _friendsCache.myUuid = crypto.randomUUID();
    saveFriendsConfig({ myUuid: _friendsCache.myUuid });
  }
  return _friendsCache;
}

function saveFriendsConfig(updates) {
  const cfg = { ...getFriendsConfig(), ...updates };
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(FRIENDS_FILE, JSON.stringify(cfg, null, 2), { encoding: 'utf8', flag: 'w' });
    _friendsCache = cfg;
  } catch (e) {
    console.error('[friends] Error saving friends.json:', e.message);
  }
  return cfg;
}

let _gstOfferStr = null;
let _lastWcConfig = null;
let _lastWcKeyframe = null;
let _gstIceCandidates = [];

// Route GStreamer WebRTC outputs (Offers/ICE) back to viewers
// NEARCADE_DIAG=1 (bin/diag-run.js): census sidecar message types + a 60 s
// summary so a 5-minute run shows exactly what the backend produced.
const _diagOn = process.env.NEARCADE_DIAG === '1';
const _diagSidecar = { sdp: 0, ice: 0, thumbnail: 0, info: 0, error: 0, 'h264-chunk': 0, other: 0 };
if (_diagOn) {
  setInterval(() => {
    const parts = Object.entries(_diagSidecar).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(' ');
    console.log(`[diag] sidecar msgs/60s: ${parts || 'none'}`);
    for (const k of Object.keys(_diagSidecar)) _diagSidecar[k] = 0;
  }, 60000).unref();
}
captureManager.setGstSignalingCallback((msg) => {
  if (_diagOn && msg && typeof msg.type === 'string') {
    if (Object.prototype.hasOwnProperty.call(_diagSidecar, msg.type)) _diagSidecar[msg.type]++;
    else _diagSidecar.other++;
  }
  if (msg.type === 'sdp') {
    _gstOfferStr = msg.sdp;
    _gstIceCandidates = [];
    // Prime viewer state machine BEFORE the offer lands
    broadcast(JSON.stringify({ type: 'host-stream-ready' }));
    broadcast(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: _gstOfferStr } }));
  } else if (msg.type === 'ice') {
    const candidateObj = { candidate: msg.candidate, sdpMLineIndex: msg.sdpMLineIndex };
    _gstIceCandidates.push(candidateObj);
    broadcast(JSON.stringify({ type: 'ice-host', candidate: candidateObj }));
  } else if (msg.type === 'thumbnail' || msg.type === 'info' || msg.type === 'error' || msg.type === 'h264-chunk') {
    if (typeof hostWS !== 'undefined' && hostWS) {
        hostWS.send(JSON.stringify(msg));
    }
  }
});

captureManager.on('wc-config', (cfg) => {
  _lastWcConfig = cfg;
  _lastWcKeyframe = null;
  const readyMsg = JSON.stringify({ type: 'host-stream-ready', title: 'Virtual Display' });
  try {
    viewers.forEach((vws) => {
      if (vws && vws.readyState === 1) {
        vws.send(readyMsg);
        vws.send(cfg);
      }
    });
  } catch (_) {}
});

captureManager.on('wc-chunk', (buf) => {
  const isKey = buf.length > 0 && buf[0] === 1;
  if (isKey) _lastWcKeyframe = buf;
  viewers.forEach((vws, vid) => {
    const httpRes = viewerWcHttpStreams.get(vid);
    if (httpRes && !httpRes.writableEnded) {
      if (!isKey && httpRes.writableLength > 262144) return;
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32BE(buf.length, 0);
      try {
        httpRes.write(hdr);
        httpRes.write(buf);
      } catch (_) {
        viewerWcHttpStreams.delete(vid);
      }
      return;
    }
    if (vws && vws.readyState === 1) {
      if (buf.length > 0 && buf[0] === 0 && vws.bufferedAmount > 131072) return;
      vws.send(buf);
    }
  });
});

const { Worker } = require('worker_threads');

const PusherRaw = require('pusher-js');

const isPackaged = __dirname.includes('app.asar');
const inputDriver = require('../sidecar/input_backends/InputOrchestrator.js');
const experimentalDriver = require('../sidecar/input_backends/experimental/ExperimentalOrchestrator.js');
const wivrnInt = require('../sidecar/capture/wivrn-integration.js');
// ══════════════════════════════════════════════════════════════════════════════
// VIRTUAL AUDIO — delegated to audio_worker.js via worker_threads IPC
// The main event loop never calls pactl directly; all blocking OS shell work
// runs in the dedicated worker thread.
// ══════════════════════════════════════════════════════════════════════════════

// Prevents cleanup() running twice (e.g. SIGINT fires then process.exit fires)
let _cleanupDone = false;

// Module IDs are reported back by the worker so cleanup() can unload them
// synchronously via execSync if the worker has already exited by SIGINT time.
const _vAudioModules = { sink: null, remap: null, loopback: null, daemonHandle: null };

// Holds a reference to the running audio worker
let _audioWorker = null;

// ── Spawn and wire the audio worker ──────────────────────────────────────────
function spawnAudioWorker() {
  if (process.platform !== 'linux') return;

  const daemonPath = path.join(__dirname, '..', 'sidecar', 'audio', 'audio_blacklist_daemon.js');

  _audioWorker = new Worker(path.join(__dirname, '..', 'sidecar', 'audio', 'audio_worker.js'), {
    workerData: {
      isPackaged,
      idle: process.argv.includes('--arcade-worker'),
      daemonPath: fs.existsSync(daemonPath) ? daemonPath : null,
    }
  });

  _audioWorker.on('message', (msg) => {
    switch (msg.type) {
      case 'log': console.log(msg.message); break;
      case 'error': console.error(msg.message); break;
      case 'module-ids': Object.assign(_vAudioModules, msg.ids); break;
      case 'ready': console.log('[VirtualAudio] Worker ready.'); break;
      case 'destroyed': console.log('[VirtualAudio] Worker teardown complete.'); break;
      case 'backend-selected': console.log(`[VirtualAudio] Using ${msg.backend} backend.`); break;
    }
  });

  _audioWorker.on('error', (e) => console.error('[audio_worker] Runtime error:', e.message));
  _audioWorker.on('exit', (code) => {
    if (code !== 0) console.warn(`[audio_worker] Exited with code ${code}`);
    _audioWorker = null;
  });

  _audioWorker.postMessage({ type: 'init' });
}

/**
 * PUBLIC — Create all virtual audio modules in sequence.
 * Attempts PipeWire native (pw-loopback) first for zero-latency capture.
 * Falls back to PulseAudio (pactl) if PipeWire is unavailable.
 * Delegates heavy shell work to audio_worker.js.
 */
function initVirtualAudio(callback) {
  if (process.platform !== 'linux') {
    const cfg = loadConfig();
    if (process.platform === 'win32' && cfg.windowsExperimental) {
      console.log('[VirtualAudio] Windows Experimental: Checking for VB-Audio Virtual Cable...');
      const { exec } = require('child_process');
      exec('powershell -Command "Get-CimInstance Win32_SoundDevice | Where-Object { $_.Name -match \'VB-Audio\' }"', (err, stdout) => {
        if (!stdout || stdout.trim().length === 0) {
          console.warn('[VirtualAudio] VB-Audio Cable not found.');
          if (callback) callback(false, 'VB-Audio Virtual Cable is required for Windows Virtual Mic routing. Please run bin/install_vbcable.ps1 as Administrator and reboot.');
        } else {
          console.log('[VirtualAudio] VB-Audio Cable detected. Audio routing will be handled by the browser via setSinkId.');
          if (callback) callback(true);
        }
      });
      return;
    }
    if (callback) callback(false, 'Linux only (unless Windows Experimental is enabled)');
    return;
  }

  if (!_audioWorker) {
    spawnAudioWorker();
  } else {
    _audioWorker.postMessage({ type: 'init' });
  }

  // Probe PipeWire availability and pass the result to the worker
  // so it can choose the right capture path without the main thread blocking.
  const { execFile } = require('child_process');
  execFile('pw-cli', ['info', 'all'], { timeout: 2000 }, (err) => {
    const pwAvailable = !err;
    if (_audioWorker) {
      _audioWorker.postMessage({ type: 'set-audio-backend', pipewire: pwAvailable });
      console.log(`[VirtualAudio] Backend probe: ${pwAvailable ? 'PipeWire (native)' : 'PulseAudio (legacy)'}`);
    }
  });

  if (callback && _audioWorker) {
    const onMsg = (msg) => {
      if (msg.type === 'ready') {
        _audioWorker && _audioWorker.off('message', onMsg);
        callback(true);
      } else if (msg.type === 'error') {
        _audioWorker && _audioWorker.off('message', onMsg);
        callback(false, msg.message);
      }
    };
    _audioWorker.on('message', onMsg);
  }
}

/**
 * PUBLIC — Route game audio (delegates to worker).
 */
function routeGameAudio(gameProcessName) {
  if (_audioWorker) _audioWorker.postMessage({ type: 'route', processName: gameProcessName || null });
}

// Call it on boot
// ── Venmic must init BEFORE virtual audio so pb is ready when the sink
// appears in the PipeWire graph. initVirtualAudio() is async — we start it
// here but let venmic load synchronously first.

// Now create the sink — venmic is already listening to the PipeWire graph
initVirtualAudio();

// ── Bulletproof Electron/Node Module Extractor ──
let Pusher;
if (typeof PusherRaw === 'function') {
  Pusher = PusherRaw;
} else if (PusherRaw && typeof PusherRaw.Pusher === 'function') {
  Pusher = PusherRaw.Pusher;
} else if (PusherRaw && typeof PusherRaw.default === 'function') {
  Pusher = PusherRaw.default;
} else {
  console.error("PUSHER DIAGNOSTIC:", PusherRaw);
  Pusher = class DummyPusher {
    subscribe() { return { trigger: () => { } }; }
  };
}

let pusher = null;
let globalArcadeChannel = null;

function initPusher(cfg) {
  if (pusher) return;
  const arcadeUrl = cfg.arcadeUrl || DEFAULT_ARCADE_URL;
  pusher = new Pusher('a93f5405058cd9fc7967', {
    cluster: 'us2',
    authEndpoint: arcadeUrl + '/api/pusher-auth'
  });
  globalArcadeChannel = pusher.subscribe('private-arcade-global');
}

// ── Arcade Heartbeat Worker ───────────────────────────────────────────────────
// All arcadePingInterval / Pusher sync loops run in a dedicated thread so they
// can never delay the signaling event loop, even under heavy load.
let _arcadeWorker = null;

function spawnArcadeHeartbeatWorker() {
  _arcadeWorker = new Worker(path.join(__dirname, '..', 'sidecar', 'workers', 'arcade_heartbeat_worker.js'), {
    workerData: { syncIntervalMs: 30_000, pingIntervalMs: 25_000 }
  });

  _arcadeWorker.on('message', (msg) => {
    switch (msg.type) {
      case 'log': console.log(msg.message); break;
      case 'error': console.error(msg.message); break;

      // Worker asks main thread to fire the Pusher trigger
      // (pusher-js channels must live on the thread that owns the WebSocket)
      case 'pusher-trigger':
        try {
          if (typeof globalArcadeChannel !== 'undefined') {
            globalArcadeChannel.trigger(msg.event, msg.data);
          }
        } catch (e) {
          console.warn('[arcade_heartbeat] Pusher trigger failed:', e.message);
        }
        break;
    }
  });

  _arcadeWorker.on('error', (e) => console.error('[arcade_heartbeat] Runtime error:', e.message));
  _arcadeWorker.on('exit', (code) => {
    if (code !== 0) console.warn(`[arcade_heartbeat] Exited with code ${code}`);
    _arcadeWorker = null;
  });
}

// Helper — post to arcade worker only when it's alive
function _arcadePost(msg) {
  if (_arcadeWorker) _arcadeWorker.postMessage(msg);
}

// Boot the arcade heartbeat (Pusher + worker) after config is available
function initArcadeHeartbeat(cfg) {
  if (cfg.tournamentMode) {
    console.log('[Tournament] Arcade heartbeat & Pusher disabled');
    return;
  }
  initPusher(cfg);
  spawnArcadeHeartbeatWorker();
}

function toUinput(msg) {
  // The Orchestrator handles routing to either the native binary or the Python stdin
  inputDriver.send(msg);
}

// ── Gamepad Wire-Format Normalizer ───────────────────────────────────────────
// viewer.js sends the raw Gamepad API format:
//   axes:    [lx, ly, rx, ry, ...]  as int16 (-32767..+32767)
//   buttons: [{pressed, value}...]  value is 0-255 int
// InputOrchestrator._handleGamepad expects NAMED scalar fields:
//   lx, ly, rx, ry  → int16 passed straight through to C++ buffer
//   lt, rt          → float 0..1
//   buttons         → 16-bit bitmask in JS viewer layout
//
// If msg already has named fields (Python path) it is returned as-is.
function normalizeGamepadMsg(msg) {
  if (!msg || typeof msg !== 'object') return null;

  // Already normalized — named axes present, nothing to do
  if (msg.lx !== undefined || !Array.isArray(msg.axes)) return msg;

  const axes = Array.isArray(msg.axes) ? msg.axes : [];
  const btns = Array.isArray(msg.buttons) ? msg.buttons : [];

  // ── STRICT DATA VALIDATION REWRITE ──
  // Actively drop malformed or maliciously large data chunks.
  // NOTE: We do NOT reject empty arrays — an all-zero/rest state is
  // still valid and MUST be processed so that _claimSlot runs for new viewers.
  if (axes && axes.length > 20 || btns && btns.length > 40) {
    console.warn('[input_validator] REJECTED: Gamepad API arrays exceed maximum size.');
    return null;
  }

  // Axes arrive as int16 (-32767..+32767) — pass directly.
  // _validateGamepadMsg → _clampAxis handles range clamping.
  let lx = Number(axes[0]); if (!isFinite(lx)) lx = 0;
  let ly = Number(axes[1]); if (!isFinite(ly)) ly = 0;
  let rx = Number(axes[2]); if (!isFinite(rx)) rx = 0;
  let ry = Number(axes[3]); if (!isFinite(ry)) ry = 0;

  // Triggers: buttons[6]=LT, buttons[7]=RT (viewer encodes value 0-255)
  let lt = (Number((btns[6] && btns[6].value) || 0)) / 255;
  if (!isFinite(lt)) lt = 0;
  let rt = (Number((btns[7] && btns[7].value) || 0)) / 255;
  if (!isFinite(rt)) rt = 0;

  //  W3C Gamepad API index → JS viewer bitmask (correct per W3C spec)
  const W3C_TO_JS = [
    0x0001, // 0  A (South)
    0x0002, // 1  B (East)
    0x0004, // 2  X (West)
    0x0008, // 3  Y (North)
    0x0100, // 4  LB
    0x0200, // 5  RB
    0,      // 6  LT — handled as lt float above
    0,      // 7  RT — handled as rt float above
    0x2000, // 8  Select / Back
    0x1000, // 9  Start
    0x0400, // 10 L3
    0x0800, // 11 R3
    0x0010, // 12 D-Up
    0x0020, // 13 D-Down
    0x0040, // 14 D-Left
    0x0080, // 15 D-Right
    0x4000, // 16 Guide / Home
  ];
  let buttons = 0;
  for (let i = 0; i < btns.length && i < W3C_TO_JS.length; i++) {
    if (!W3C_TO_JS[i]) continue;
    if (btns[i] && (btns[i].pressed || btns[i].value > 127)) buttons |= W3C_TO_JS[i];
  }

  return {
    ...msg,
    axes, btns, // Preserving varying length arrays for python sidecar
    lx, ly, rx, ry, lt, rt, buttons,
  };
}

const projectRoot = path.join(__dirname, '..', '..');

// ── Safe App Data Pathing for Production ASAR ──
function getSafeDataDir() {
  const home = os.homedir();
  let p;
  if (process.platform === 'win32') p = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Nearcade');
  else if (process.platform === 'darwin') p = path.join(home, 'Library', 'Application Support', 'Nearcade');
  else p = path.join(home, '.config', 'Nearcade');

  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  return p;
}

const dataDir = getSafeDataDir();
const envFile = path.join(dataDir, '.env');

// ── Convenience symlink for source-code devs ──────────────────────────────────
// Creates config/nearcade.config.json → ~/.config/Nearcade/…
// so you can always find/edit the live config right inside the project tree.
// Windows symlinks require elevated privilege — skip on win32.
(function ensureConfigSymlink() {
  if (process.platform === 'win32' || isPackaged) return;
  try {
    const projectRoot = path.resolve(__dirname, '..', '..');
    const configDir = path.join(projectRoot, 'config');
    const symlinkPath = path.join(configDir, 'nearcade.config.json');
    const realTarget = path.join(dataDir, 'nearcade.config.json');
    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
    try {
      const existing = fs.lstatSync(symlinkPath);
      if (existing.isSymbolicLink() && fs.realpathSync(symlinkPath) !== realTarget) {
        fs.unlinkSync(symlinkPath);
      } else if (!existing.isSymbolicLink()) {
        return; // A real file exists there — don't clobber it
      } else {
        return; // Already correct
      }
    } catch (_) { /* doesn't exist yet — fall through to create */ }
    fs.symlinkSync(realTarget, symlinkPath);
    console.log('[config] Symlink: config/nearcade.config.json → ' + realTarget);
  } catch (e) {
    console.warn('[config] Could not create config symlink:', e.message);
  }
})();

if (!fs.existsSync(envFile)) {
  try {
    fs.writeFileSync(envFile, `CF_TOKEN=\nCUSTOM_URL=\nZROK_RESERVED_NAME=\nUSE_VPS=false\nVPS_HOST=\nIS_VPS=false\n`);
  } catch (e) { console.warn("[env] Could not create .env file:", e.message); }
}

try {
  if (fs.existsSync(envFile)) {
    fs.readFileSync(envFile, 'utf8').split('\n').forEach(line => {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) process.env[match[1]] = (match[2] || '').trim().replace(/^['"]|['"]$/g, '');
    });
  }
} catch (e) { }

function getLanIP() {
  try {
    return systemDoctor.sanitizeLanInterfaces().primaryIp;
  } catch (_) {
    for (const iface of Object.values(os.networkInterfaces()))
      for (const n of iface)
        if (n.family === "IPv4" && !n.internal) return n.address;
    return "127.0.0.1";
  }
}
function shouldRequirePin(ip, hasTunnelHeader = false) {
  // REQ 5: Arcade Mode PIN Stripping
  if (process.argv.includes('--arcade-worker')) return false;

  if (!ip) return true;
  // Localhost (host's own machine) bypasses PIN only if not tunneled
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') {
    if (hasTunnelHeader || process.env.USING_TUNNEL === 'true') return true;
    return false;
  }
  
  // All other clients (including LAN) must provide a PIN
  return true;
}
function findFreePort(start) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(start, () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", () => findFreePort(start + 1).then(resolve));
  });
}
function openBrowser(url) {
  open(url).catch(() => { });
}
function getPublicIP(timeoutMs = 5000) {
  return new Promise(resolve => {
    const req = https.get("https://api.ipify.org", res => {
      let d = ""; res.on("data", c => d += c); res.on("end", () => resolve(d.trim()));
    });
    req.on("error", () => resolve(null));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
  });
}

// ── Tunnel providers moved to ./tunnels.js ───────────────────────────────────

function sanitize(str) {
  return String(str).replace(/[<>&"'`]/g, c =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c])).slice(0, 300);
}
function makePin() {
  return String(crypto.randomInt(1000, 10000));
}

// ── Simple in-memory rate limiter ──────────────────────────────────────────────
const rateLimitStore = new Map();
function rateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  let entry = rateLimitStore.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    entry = { count: 0, windowStart: now };
    rateLimitStore.set(key, entry);
  }
  entry.count++;
  return entry.count <= maxRequests;
}
setInterval(() => {
  const cutoff = Date.now() - 60000;
  for (const [key, entry] of rateLimitStore) {
    if (entry.windowStart < cutoff) rateLimitStore.delete(key);
  }
}, 60000);

// ── Arcade session registry ───────────────────────────────────────────────────
const arcadeSessions = new Map();
const arcadeClients = new Set();
let arcadeHostId = 0;

const ARCADE_ALLOWED_DOMAINS = [
  'trycloudflare.com',
  'zrok.io',
  'localhost.run',
  'serveo.net',
];
function isAllowedArcadeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    return ARCADE_ALLOWED_DOMAINS.some(d =>
      u.hostname === d || u.hostname.endsWith('.' + d)
    );
  } catch { return false; }
}
function broadcastToArcade(msg) {
  const data = JSON.stringify(msg);
  arcadeClients.forEach(c => { if (c.readyState === 1) c.send(data); });
}

// ── Persistent config ────────────────────────────────────────────────────────
const CONFIG_VERSION = 4;
const CONFIG_FILE = path.join(dataDir, 'nearcade.config.json');
const FRIENDS_FILE = path.join(dataDir, 'friends.json');
const VirtualDisplayManager = require('../sidecar/capture/VirtualDisplayManager');
const virtualDisplayMgr = new VirtualDisplayManager(dataDir);
virtualDisplayMgr.cleanupOrphanedOutputs().catch(() => {});
virtualDisplayMgr.startAdbReverseMonitor(Number(process.env.PORT) || 3000);
const COMPANIONS_FILE = path.join(dataDir, 'companions.json');
let _pendingCompanionPins = new Map(); // pin -> { expiresAt }

function _hashCompanionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function loadCompanions() {
  try {
    if (fs.existsSync(COMPANIONS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(COMPANIONS_FILE, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('[Companions] Failed to read companions.json:', e.message);
  }
  return [];
}

function saveCompanions(list) {
  try {
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(COMPANIONS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error('[Companions] Failed to save companions.json:', e.message);
  }
}

function authenticateCompanionToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return null;
  const hash = _hashCompanionToken(clean);
  const companions = loadCompanions();
  const match = companions.find((c) => c.tokenHash === hash);
  if (!match) return null;
  match.lastSeen = Date.now();
  saveCompanions(companions);
  return match;
}

function authenticateCompanionRequest(req) {
  const auth = String(req.headers['authorization'] || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const queryToken = String((req.query && req.query.deviceToken) || '').trim();
  return authenticateCompanionToken(bearer || queryToken);
}
const DEFAULT_ARCADE_URL = 'https://nearcade.cutefame.net';

function migrateConfig(cfg) {
  let v = cfg.configVersion || 0;
  // Ensure zeroCopy defaults to true on non-NVIDIA Linux hosts if not explicitly set
  if (cfg.zeroCopy === undefined) {
    let isNvidia = false;
    if (process.platform === 'linux') {
      try {
        if (fs.existsSync('/proc/driver/nvidia')) isNvidia = true;
        else {
          const lspciOut = require('child_process').execSync('lspci 2>/dev/null', { encoding: 'utf8' });
          isNvidia = /nvidia/i.test(lspciOut);
        }
      } catch (_) {}
      cfg.zeroCopy = !isNvidia;
    } else {
      cfg.zeroCopy = false;
    }
  }

  if (v >= CONFIG_VERSION) return cfg;
  // v0 → v1: rename legacy keys if present
  if (v < 1) {
    if (cfg.discordRPC === undefined && cfg.discord_rpc !== undefined) cfg.discordRPC = cfg.discord_rpc;
    if (cfg.hostName === undefined && cfg.host_name !== undefined) cfg.hostName = cfg.host_name;
    if (cfg.checkForUpdates === undefined && cfg.autoUpdate !== undefined) cfg.checkForUpdates = cfg.autoUpdate;
    v = 1;
  }
  // v1 → v2: seed arcadeUrl default
  if (v < 2) {
    if (!cfg.arcadeUrl) cfg.arcadeUrl = DEFAULT_ARCADE_URL;
    v = 2;
  }
  // v2 → v3: seed useNativeTheme and useSystemAccent
  if (v < 3) {
    if (cfg.useNativeTheme === undefined) cfg.useNativeTheme = true;
    if (cfg.useSystemAccent === undefined) cfg.useSystemAccent = true;
    v = 3;
  }
  // v3 → v4: Windows capture regression recovery & platform defaults
  if (v < 4) {
    if (process.platform === 'win32') {
      if (cfg.gpuPreference === 'integrated') {
        console.log('[server] Config v4 migration: Resetting gpuPreference from "integrated" to "auto" to prevent DXGI_ERROR_UNSUPPORTED on hybrid laptops.');
        cfg.gpuPreference = 'auto';
      }
      if (cfg.zeroCopy === true) cfg.zeroCopy = false;
      if (cfg.fpsUnlock === true) cfg.fpsUnlock = false;
      if (cfg.vsyncOff === true) cfg.vsyncOff = false;
    }
    if (cfg.gpuPreference === undefined) cfg.gpuPreference = 'auto';
    if (cfg.layoutMode === undefined) cfg.layoutMode = 'auto';
    v = 4;
  }
  cfg.configVersion = CONFIG_VERSION;
  return cfg;
}

function loadConfig() {
  try {
    // Check for legacy config file locations
    const legacyPaths = [];
    if (dataDir.endsWith('Nearcade')) {
      const parent = path.dirname(dataDir);
      legacyPaths.push(path.join(parent, 'nearcade.config.json'));
      legacyPaths.push(path.join(parent, 'nearcade.json'));
    }
    for (const lp of legacyPaths) {
      if (lp !== CONFIG_FILE && fs.existsSync(lp)) {
        try {
          const oldData = JSON.parse(fs.readFileSync(lp, "utf8"));
          if (oldData && typeof oldData === 'object') {
            const migrated = migrateConfig(oldData);
            saveConfig(migrated);
            console.log("[config] Migrated from legacy config:", lp);
            fs.renameSync(lp, lp + '.bak');
          }
        } catch (_) { }
        break;
      }
    }
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return data && typeof data === 'object' ? migrateConfig(data) : {};
  } catch (e) { return {}; }
}

function saveConfig(updates) {
  try {
    const cfg = { ...loadConfig(), ...updates, configVersion: CONFIG_VERSION };
    const configDir = path.dirname(CONFIG_FILE);
    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { encoding: 'utf8', flag: 'w' });
    console.log("[config] Configuration saved to disk.");
    return cfg;
  } catch (e) {
    console.error("[config] Error saving config:", e.message);
    return {};
  }
}

async function main() {
  // ── Platform Detection & Warnings ──────────────────────────────────────────
  console.log("");
  if (process.platform === 'win32') {
    console.log("============================================================");
    console.log("  WINDOWS - EXPERIMENTAL / COMMUNITY-SUPPORTED MODE");
    console.log("============================================================");
    console.log("  STATUS:   Developed on Linux; Windows fixes rely on PRs");
    console.log("  GAMEPAD:  Requires ViGEmBus driver");
    console.log("            https://github.com/nefarius/ViGEmBus/releases");
    console.log("  INPUT:    KBM (keyboard/mouse) working");
    console.log("  AUDIO:    WASAPI loopback fallback (Rust sidecar)");
    console.log("  NOTES:    Process priority may be limited without admin");
    console.log("============================================================");
  } else if (process.platform === 'darwin') {
    console.log("============================================================");
    console.log("  macOS - EXPERIMENTAL MODE");
    console.log("============================================================");
    console.log("  GAMEPAD:  NOT SUPPORTED (no injection API on macOS)");
    console.log("  INPUT:    KBM only (keyboard/mouse via pyautogui)");
    console.log("  AUDIO:    Using afplay (native)");
    console.log("  SETUP:    pip3 install pyautogui");
    console.log("============================================================");
  } else if (process.platform === 'linux') {
    console.log("✓ Linux - Fully supported (stable)");
  }
  try {
    const { protectSelf } = require('@nearcade/launcher-detect');
    protectSelf();
    console.log("  PRIORITY: Boosting Nearcade process priority & OOM protection");
  } catch { }
  console.log("");

  activePort = await findFreePort(3000);
  const PORT = activePort;
  const LAN_IP = getLanIP();
  getPublicIP().then(ip => { if (ip) console.log("  Public IP : http://" + ip + ":" + PORT + "/ (needs port forward)"); });
  const initialCfg = loadConfig();
  const safeInitialCfg = { ...initialCfg };
  if (safeInitialCfg.persistentPassword) safeInitialCfg.persistentPassword = '[REDACTED]';
  console.log("[config] Loaded initial configuration:", safeInitialCfg);
  initArcadeHeartbeat(initialCfg);
  let sessionPassword = initialCfg.persistentPassword || '';
  let PIN = sessionPassword ? sessionPassword : makePin();
  let pinEnabled = true; // Always require PIN on fresh server boot

  console.log("\n  \x1b[1mNearcade\x1b[0m");
  console.log("  Host page : http://localhost:" + PORT + "/host");
  console.log("  LAN URL   : http://" + LAN_IP + ":" + PORT + "/");
  const displayPin = sessionPassword ? '[SAVED PASSWORD ACTIVE]' : PIN;
  console.log("  PIN       : \x1b[1;32m" + displayPin + "\x1b[0m\n");

  // Non-blocking background System Doctor preflight
  systemDoctor.runAllChecks().then((report) => {
    if (report.hasFatal) {
      console.warn(`[doctor] WARNING: ${report.stats.fail} critical system issue(s) detected. Run "npm run doctor" for details.`);
      for (const c of report.checks) {
        if (c.status === 'fail') console.warn(`  [doctor] ${c.name}: ${c.message}`);
      }
    } else if (report.stats.warn > 0) {
      console.log(`[doctor] System preflight: ${report.stats.ok} ok, ${report.stats.warn} warning(s).`);
    } else {
      console.log(`[doctor] System preflight passed: ${report.stats.ok}/${report.stats.total} checks OK.`);
    }
  }).catch(() => { });

  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocket.Server({
    server,
    perMessageDeflate: false,
    maxPayload: 1048576,
    verifyClient: (info, cb) => {
      const origin = info.origin || info.req.headers['origin'] || '';
      if (!origin || origin === 'null') { cb(true); return; }
      try {
        const u = new URL(origin);
        const host = u.hostname;
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
          cb(true);
        } else if (u.protocol === 'http:' || u.protocol === 'https:') {
          cb(true);
        } else {
          cb(false, 403, 'Origin not allowed');
        }
      } catch {
        cb(false, 403, 'Origin not allowed');
      }
    }
  });

  const pageLimiter = rateLimitMiddleware({
    windowMs: 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many requests, please try again later.' }
  });
  const fileApiLimiter = rateLimitMiddleware({
    windowMs: 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many requests, please try again later.' }
  });
  const actionLimiter = rateLimitMiddleware({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many requests, please try again later.' }
  });

  app.use((req, res, next) => {
    res.setHeader("Permissions-Policy", "gamepad=*, display-capture=(self)");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS, DELETE");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // ── Viewer access control: block sensitive routes from tunnel traffic ──
  function isLocal(req) {
    const addr = req.socket.remoteAddress || '';
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }
  const VIEWER_SAFE_EXACT = ['/', '/favicon.ico', '/index.html', '/gamepad-popup.html', '/keyboard-popup.html', '/display-color-tweaks.html'];
  const VIEWER_SAFE_PREFIX = ['/assets/', '/js/', '/css/', '/api/info', '/api/pin', '/api/pin-required', '/api/turn', '/api/community-turn-servers', '/api/fe-log', '/api/ping', '/api/p2p-invite', '/ws'];
  app.use((req, res, next) => {
    if (isLocal(req)) return next();
    const p = req.path;
    if (VIEWER_SAFE_EXACT.includes(p) || VIEWER_SAFE_PREFIX.some(pre => p.startsWith(pre))) return next();
    res.status(403).type('html').send('<!DOCTYPE html><meta charset="utf-8"><title>Forbidden</title><body style="background:#0a0a0c;color:#ccc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-family:sans-serif;"><div style="text-align:center"><h1 style="color:var(--red,#f44);margin:0 0 8px;">403</h1><p style="color:#888;margin:0">Viewer access only</p></div></body>');
  });

  const APP_VERSION = (() => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
      return pkg.version || '1.0.0';
    } catch (e) { return '1.0.0'; }
  })();
  const COMMIT_HASH = (() => {
    try {
      return fs.readFileSync(path.join(projectRoot, 'commit.txt'), 'utf8').trim().substring(0, 7);
    } catch (e) { return ''; }
  })();
  app.use('/docs', express.static(path.join(__dirname, '..', '..', 'assets', 'locales', 'docs')));

  // ── Dynamic version.js — always reflects package.json ──────────────────
  app.get(['/js/version.js', '/js/extended/misc/version.js'], (req, res) => {
    res.type('application/javascript');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    const cfg = loadConfig();
    const arcadeUrl = cfg.arcadeUrl || 'https://nearcade.cutefame.net';
    res.send(`window.CLIENT_VERSION = "${APP_VERSION}";\nwindow.NEARCADE_VERSION = "${APP_VERSION}";\nwindow.NEARCADE_COMMIT = "${COMMIT_HASH}";\nwindow.NEARCADE_ARCADE_URL = "${arcadeUrl}";\nconsole.log("[Nearcade] Version loaded:", window.CLIENT_VERSION + (window.NEARCADE_COMMIT ? " ("+window.NEARCADE_COMMIT+")" : ""));`);
  });
  
  // Fix 404 error from legacy paths loading native-theme.js
  app.get('/js/native-theme.js', (req, res) => {
    res.redirect('/js/extended/ui/native-theme.js');
  });

  app.use("/js", express.static(path.join(__dirname, "..", "..", "src", "scripts"), { setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } }));
  app.use("/assets", express.static(path.join(__dirname, "..", "..", "assets")));

  const pagesDir = path.join(__dirname, "..", "..", "src/pages");

  // FIX: Serve the favicon explicitly so the browser finds it
  app.get("/favicon.ico", fileApiLimiter, (req, res) => res.sendFile(path.join(projectRoot, "favicon.ico")));

  let hostStreamTitle = "";

  app.get("/", pageLimiter, (req, res) => {
    const indexPath = path.join(pagesDir, "index.html");
    let html;
    try { html = fs.readFileSync(indexPath, "utf8"); } catch (_) { return res.sendFile(indexPath); }
    const sess = arcadeSessions.size > 0 ? [...arcadeSessions.values()][0] : null;

    // Grab the host name from the URL query, fallback to "A player"
    let hostName = String(req.query.hostName || req.query.name || req.query.host || "A player")
      .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
      .slice(0, 100);
    if (hostName.startsWith('p2p://')) hostName = "A player";

    const activeGame = String(sess ? sess.game : (hostStreamTitle || ''))
      .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
      .slice(0, 100);
    const gameText = activeGame ? activeGame : 'remote play';
    const displayHost = hostName === "A player" ? "this" : `${hostName}'s`;

    // Inject the host name dynamically into the Discord tags
    const ogTitle = activeGame ? activeGame : `${hostName} is looking to play!`;
    const ogDesc = `Connect instantly to ${displayHost} ${gameText} session via Nearcade.`;
    const cfgOg = loadConfig();
    const rawOgImage = (sess && sess.thumbnail) ? sess.thumbnail : (cfgOg.arcadeUrl || 'https://nearcade.cutefame.net') + '/assets/NearcadeLogo.png';
    const ogImage = String(rawOgImage).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    html = html
      .replace(/(<meta property="og:title"\s+content=")[^"]*"/, `$1${ogTitle}"`)
      .replace(/(<meta property="og:description"\s+content=")[^"]*"/, `$1${ogDesc}"`)
      .replace(/(<meta property="og:image"\s+content=")[^"]*"/, `$1${ogImage}"`);
    res.type("html").send(html);
  });
  // ── SECURITY MIDDLEWARE ──
  // Prevents remote viewers from accessing the Host UI or privileged APIs 
  // via reverse tunnels (Cloudflare, zrok) by checking for proxy headers.
  // Also strictly enforces that the UI is only accessible from within the Electron App.
  const adminMiddleware = (req, res, next) => {
    const remoteAddr = req.socket.remoteAddress || '';
    const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1' || remoteAddr.startsWith('127.') || remoteAddr.startsWith('::ffff:127.');
    const isForwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip'];
    const userAgent = req.headers['user-agent'] || '';
    const isApp = userAgent.includes('Nearcade/');
    const isArcade = process.argv.includes('--arcade-worker');

    if (isLocal && !isForwarded && (isApp || isArcade)) {
      next();
    } else {
      res.status(403).json({ ok: false, error: "Forbidden: Host actions cannot be performed remotely or outside the Nearcade app." });
    }
  };

  app.get("/dashboard", adminMiddleware, pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "dashboard.html")); });
  app.get("/setup", adminMiddleware, pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "setup.html")); });
  app.get("/host", adminMiddleware, pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "host.html")); });

  app.get("/host-minimal", adminMiddleware, pageLimiter, (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.sendFile(path.join(pagesDir, "host-minimal.html"));
  });
  app.get("/host-playground", adminMiddleware, pageLimiter, (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.sendFile(path.join(pagesDir, "host-playground.html"));
  });
  app.get("/host-custom", adminMiddleware, pageLimiter, (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.sendFile(path.join(pagesDir, "host-custom.html"));
  });
  app.get("/gamepad-popup.html", pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "gamepad-popup.html")); });
  app.get("/keyboard-popup.html", pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "keyboard-popup.html")); });
  app.get("/display-color-tweaks.html", pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(pagesDir, "display-color-tweaks.html")); });
  app.get("/games-picker.html", adminMiddleware, pageLimiter, (req, res) => { res.setHeader('Content-Type', 'text/html'); res.sendFile(path.join(path.dirname(require.resolve('@nearcade/launcher-detect')), 'games-picker.html')); });
  app.use('/css', express.static(path.join(__dirname, '..', 'css')));
  app.use('/pages', express.static(path.join(__dirname, '..', 'pages')));

  app.post("/api/save-custom-host", adminMiddleware, actionLimiter, express.json({ limit: '10mb' }), (req, res) => {
    const htmlContent = req.body.html;
    if (typeof htmlContent !== 'string') return res.status(400).json({ error: 'Invalid content' });
    if (htmlContent.length > 10485760) return res.status(400).json({ error: 'Content too large' });
    try {
      const targetPath = path.join(pagesDir, "host-custom.html");
      if (!targetPath.startsWith(pagesDir)) return res.status(403).json({ error: 'Invalid path' });
      fs.writeFileSync(targetPath, htmlContent);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/info", (req, res) => {
    const remoteAddr = req.socket.remoteAddress || '';
    const isLocal = remoteAddr.includes('127.') || remoteAddr === '::1';
    const infoCfg = loadConfig();
    res.json({ lanIP: LAN_IP, port: PORT, pin: isLocal ? PIN : undefined, hasPin: !!PIN, pinEnabled: pinEnabled, publicIP: null, tunnelUrl: tunnelUrl || null, tunnelStarting: !!global._tunnelStarting, version: APP_VERSION, arcadeUrl: infoCfg.arcadeUrl || 'https://nearcade.cutefame.net' });
  });
  app.post("/api/fe-log", express.json(), (req, res) => {
    const clientIp = req.socket.remoteAddress || 'unknown';
    if (!rateLimit('fe-log:' + clientIp, 30, 10000)) return res.status(429).json({ error: 'rate limited' });
    const { msg, src, line } = req.body || {};
    if (typeof msg !== 'string' || typeof src !== 'string' || (line !== undefined && typeof line !== 'string' && typeof line !== 'number')) {
      return res.status(400).json({ error: 'invalid payload' });
    }
    console.error(`[renderer] ${msg.slice(0, 500)} @ ${src.slice(0, 200)}:${String(line).slice(0, 20)}`);
    res.json({ ok: true });
  });

  app.get("/api/pin-required", actionLimiter, (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (dev) return res.json({ required: false, companion: true });
    const clientIp = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
    const hasTunnelHeader = !!req.headers['cf-connecting-ip'] || !!req.headers['x-forwarded-for'];
    res.json({ required: pinEnabled && shouldRequirePin(clientIp, hasTunnelHeader) });
  });

  app.get("/api/community-servers", fileApiLimiter, (req, res) => {
    const file = path.join(projectRoot, 'config', 'community-servers.json');
    if (fs.existsSync(file)) res.sendFile(file);
    else res.json([]);
  });

  app.get("/api/community-turn-servers", fileApiLimiter, (req, res) => {
    const file = path.join(projectRoot, 'config', 'community-turn-servers.json');
    if (fs.existsSync(file)) res.sendFile(file);
    else res.json([]);
  });
  app.get("/api/config", adminMiddleware, fileApiLimiter, (req, res) => {
    const cfg = loadConfig();
    if (process.env.CUSTOM_URL) cfg.customUrl = process.env.CUSTOM_URL.trim();
    // Friends-enabled lives in friends.json (its dedicated config file); mirror
    // it into the main config response so host pages can gate the invite UI.
    if (typeof cfg.friendsEnabled !== 'boolean') cfg.friendsEnabled = getFriendsConfig().enabled === true;
    res.json(cfg);
  });
app.post("/api/shutdown", adminMiddleware, actionLimiter, (req, res) => {
    res.json({ success: true });
    console.log('[server] Shutdown requested via API.');
    try { cleanup(false); } catch (e) { }
    setTimeout(() => process.exit(0), 1000);
  });

  app.post("/api/config", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    const oldCfg = loadConfig();
    const newCfg = saveConfig(req.body || {});

    if (req.body && req.body.customUrl !== undefined) {
      const cleanUrl = req.body.customUrl ? 'https://' + req.body.customUrl.replace(/^https?:\/\//, '') : '';
      process.env.CUSTOM_URL = cleanUrl;
      try {
        if (fs.existsSync(envFile)) {
          let envContent = fs.readFileSync(envFile, 'utf8');
          if (envContent.includes('CUSTOM_URL=')) envContent = envContent.replace(/CUSTOM_URL=.*/g, `CUSTOM_URL=${cleanUrl}`);
          else envContent += `\nCUSTOM_URL=${cleanUrl}\n`;
          fs.writeFileSync(envFile, envContent);
        }
      } catch(e) { console.warn("[env] Could not update CUSTOM_URL in .env", e); }
    }

    if (newCfg.tournamentMode && pusher) {
      try { pusher.disconnect(); } catch (_) { }
      pusher = null;
      if (_arcadeWorker) {
        try { _arcadeWorker.terminate(); } catch (_) { }
        _arcadeWorker = null;
      }
      console.log('[Tournament] Pusher disconnected & heartbeat worker terminated via config endpoint');
    }
    broadcast(JSON.stringify({ type: 'tournament-mode', enabled: !!newCfg.tournamentMode }));
    if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: 'tournament-mode', enabled: !!newCfg.tournamentMode }));
    inputDriver.send({ type: 'tournament-mode', enabled: !!newCfg.tournamentMode });
    _tournamentMode = !!newCfg.tournamentMode;



    // Broadcast roster if host identity changed
    if (oldCfg.hostColor !== newCfg.hostColor || oldCfg.hostAvatar !== newCfg.hostAvatar || oldCfg.hostName !== newCfg.hostName) {
      if (hostWS && hostWS.readyState === 1) {
        _hostDisplayName = newCfg.hostName || 'Host';
      }
      broadcastRoster();
    }

    res.json(newCfg);
  });
  app.post("/api/system-chat", adminMiddleware, express.json(), (req, res) => {
    const msg = (req.body?.msg || '').trim();
    if (!msg) return res.status(400).json({ ok: false });
    broadcast(JSON.stringify({ type: "chat", from: "Nearcade", msg }));
    if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "chat", from: "Nearcade", msg }));
    res.json({ ok: true });
  });

  app.post('/api/set-session-password', adminMiddleware, express.json(), (req, res) => {
    const newPass = (req.body?.password || '').trim();
    saveConfig({ persistentPassword: newPass });
    sessionPassword = newPass;
    PIN = sessionPassword ? sessionPassword : makePin();
    console.log(`[host] Session password ${sessionPassword ? 'set' : 'cleared'}`);
    if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "regen-pin", pin: PIN }));
    res.json({ ok: true, hasPassword: !!sessionPassword });
  });

  app.get('/api/session-password-status', actionLimiter, (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (dev) return res.json({ hasPassword: false, companion: true });
    res.json({ hasPassword: !!sessionPassword });
  });

  // ── System theme and accent API ──────────────────────────────────────────
  app.get('/api/system-theme', (req, res) => {
    try {
      const { getThemeColors } = require('../electron/native-palette');
      const theme = getThemeColors();
      if (theme) return res.json(theme);
    } catch (_) {}
    res.json({ accent: '#c084fc', isDark: true });
  });

  app.get('/api/system-accent', (req, res) => {
    try {
      const { getThemeColors } = require('../electron/native-palette');
      const theme = getThemeColors();
      if (theme && theme.accent) return res.json({ accent: theme.accent });
    } catch (_) {}
    res.json({ accent: '#c084fc' });
  });

  // ── Friend list & ping API ───────────────────────────────────────────
  // Friends are keyed by each friend's own persistent UUID (the non-replicable
  // ID generated by their server). Display names and avatars are DISPLAY ONLY.
  app.get("/api/friends", adminMiddleware, (req, res) => {
    const { enabled, myUuid, friends } = getFriendsConfig();
    // Clean stale invites older than 10 minutes
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingP2PInvites) {
      if (v.at < cutoff) pendingP2PInvites.delete(k);
    }
    const invites = [...pendingP2PInvites.values()].sort((a, b) => b.at - a.at);
    // Online = pinged us within the last 10 minutes (pings are one-way, so
    // recency is the only reliable presence signal).
    const ONLINE_WINDOW_MS = 10 * 60 * 1000;
    const now = Date.now();
    const friendsWithStatus = friends.map(f => {
      // The pairing secret never leaves the server after the one-time add
      // response — the dashboard re-fetches it only via /api/friends/paircode.
      const { secret, ...rest } = f;
      return {
        ...rest,
        lastAt: f.lastAt || 0,
        online: !!f.lastAt && (now - f.lastAt) <= ONLINE_WINDOW_MS
      };
    });
    res.json({ enabled, myUuid, friends: friendsWithStatus, pings: friendPings.slice(-MAX_FRIEND_PINGS).reverse(), invites });
  });

  app.post("/api/friends/toggle", adminMiddleware, express.json(), (req, res) => {
    const enabled = !!(req.body && req.body.enabled);
    saveFriendsConfig({ enabled });
    saveConfig({ friendsEnabled: enabled });
    res.json({ ok: true, enabled });
  });

  app.post("/api/friends/add", adminMiddleware, express.json(), (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    if (!uuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
      return res.status(400).json({ ok: false, error: 'invalid friend id' });
    }
    const { friends, myUuid } = getFriendsConfig();
    if (uuid === myUuid) {
      return res.status(400).json({ ok: false, error: 'cannot add yourself' });
    }
    if (friends.some(f => f.uuid === uuid)) {
      return res.status(409).json({ ok: false, error: 'friend already added' });
    }
    // Generate the pairing secret: the ONLY thing that proves a ping/invite
    // really comes from this friend. Shared out-of-band with the friend, who
    // stores it on their own server (see /api/friends/secret).
    const secret = crypto.randomBytes(24).toString('hex');
    const next = [...friends, { uuid, name: '', avatar: 0, url: '', lastAt: 0, secret }];
    saveFriendsConfig({ friends: next });
    res.json({ ok: true, friends: next.map(({ secret: _s, ...rest }) => rest), secret });
  });

  // Re-fetch a friend's pairing secret (admin only). Needed if the host
  // closed the one-time notice before sharing the code with the friend.
  app.post("/api/friends/paircode", adminMiddleware, express.json(), (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    const { friends } = getFriendsConfig();
    const friend = friends.find(f => f.uuid === uuid);
    if (!friend) return res.status(404).json({ ok: false, error: 'friend not found' });
    if (!friend.secret) return res.status(404).json({ ok: false, error: 'no pairing code' });
    res.json({ ok: true, secret: friend.secret });
  });

  // Friend side: store the pairing secret a friend's server gave us for one
  // of OUR friends. Used to VERIFY their pings/invites to us. The secret is
  // keyed by their UUID in a `pairKeys` map (admin only).
  app.post("/api/friends/secret", adminMiddleware, express.json(), (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    const secret = String((req.body && req.body.secret) || '').trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
      return res.status(400).json({ ok: false, error: 'invalid friend id' });
    }
    if (!/^[0-9a-f]{48}$/.test(secret)) {
      return res.status(400).json({ ok: false, error: 'invalid pairing code' });
    }
    const cfg = getFriendsConfig();
    saveFriendsConfig({ pairKeys: { ...(cfg.pairKeys || {}), [uuid]: secret } });
    res.json({ ok: true });
  });

  app.post("/api/friends/rename", adminMiddleware, express.json(), (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    const name = String((req.body && req.body.name) || '').trim().slice(0, 32);
    if (!uuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
      return res.status(400).json({ ok: false, error: 'invalid friend id' });
    }
    const { friends } = getFriendsConfig();
    const idx = friends.findIndex(f => f.uuid === uuid);
    if (idx === -1) return res.status(404).json({ ok: false, error: 'friend not found' });
    const next = friends.slice();
    next[idx] = { ...friends[idx], name };
    saveFriendsConfig({ friends: next });
    res.json({ ok: true, friends: next });
  });

  app.post("/api/friends/remove", adminMiddleware, express.json(), (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    const { friends } = getFriendsConfig();
    const next = friends.filter(f => f.uuid !== uuid);
    saveFriendsConfig({ friends: next });
    res.json({ ok: true, friends: next });
  });

  // ── Companion Device Pairing & Virtual Display API ───────────────────────
  app.post("/api/companions/pair/start", adminMiddleware, actionLimiter, (req, res) => {
    const now = Date.now();
    for (const [k, v] of _pendingCompanionPins.entries()) {
      if (v.expiresAt <= now) _pendingCompanionPins.delete(k);
    }
    const pin = String(crypto.randomInt(100000, 1000000));
    _pendingCompanionPins.set(pin, { expiresAt: now + 60 * 1000 });
    res.json({ ok: true, pin, expiresInSec: 60 });
  });

  app.post("/api/companions/authorize", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    const pin = String((req.body && req.body.pin) || '').trim();
    if (!/^\d{6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'Please enter a valid 6-digit PIN' });
    }
    const now = Date.now();
    for (const [k, v] of _pendingCompanionPins.entries()) {
      if (v.expiresAt <= now) _pendingCompanionPins.delete(k);
    }
    const deviceName = String((req.body && req.body.deviceName) || 'Companion Device').trim().slice(0, 48) || 'Companion Device';
    _pendingCompanionPins.set(pin, { expiresAt: now + 120 * 1000, deviceName });
    res.json({ ok: true, pin, expiresInSec: 120 });
  });

  app.post("/api/companions/pair/complete", actionLimiter, express.json(), (req, res) => {
    const pin = String((req.body && req.body.pin) || '').trim();
    const name = String((req.body && req.body.deviceName) || 'Companion Device').trim().slice(0, 48) || 'Companion Device';
    const pending = _pendingCompanionPins.get(pin);
    if (!pending || pending.expiresAt < Date.now()) {
      _pendingCompanionPins.delete(pin);
      return res.status(403).json({ ok: false, error: 'Invalid or expired pairing PIN' });
    }
    _pendingCompanionPins.delete(pin);
    const deviceToken = crypto.randomBytes(24).toString('hex');
    const deviceId = 'dev-' + crypto.randomBytes(6).toString('hex');
    const companions = loadCompanions();
    companions.push({
      deviceId,
      name,
      tokenHash: _hashCompanionToken(deviceToken),
      pairedAt: Date.now(),
      lastSeen: Date.now(),
      boundDisplayId: null
    });
    saveCompanions(companions);
    res.json({ ok: true, deviceId, deviceToken, name });
  });

  app.get("/api/companions/list", adminMiddleware, (req, res) => {
    const safe = loadCompanions().map(({ tokenHash, ...rest }) => rest);
    res.json({ ok: true, companions: safe });
  });

  app.post("/api/companions/bind", adminMiddleware, express.json(), (req, res) => {
    const deviceId = String((req.body && req.body.deviceId) || '').trim();
    const displayId = req.body && req.body.displayId ? String(req.body.displayId).trim() : null;
    const companions = loadCompanions();
    const dev = companions.find((c) => c.deviceId === deviceId);
    if (!dev) return res.status(404).json({ ok: false, error: 'Companion device not found' });

    if (displayId) {
      const disp = virtualDisplayMgr.get(displayId);
      if (!disp) return res.status(404).json({ ok: false, error: 'Virtual display not found' });
      for (const c of companions) {
        if (c.boundDisplayId === displayId && c.deviceId !== deviceId) c.boundDisplayId = null;
      }
      virtualDisplayMgr.unbindDevice(deviceId);
      virtualDisplayMgr.update(displayId, { boundDeviceId: deviceId });
    } else {
      virtualDisplayMgr.unbindDevice(deviceId);
    }
    dev.boundDisplayId = displayId;
    saveCompanions(companions);
    res.json({ ok: true, deviceId, boundDisplayId: displayId });
  });

  app.delete("/api/companions/:deviceId", adminMiddleware, (req, res) => {
    const deviceId = String(req.params.deviceId || '').trim();
    const companions = loadCompanions();
    const next = companions.filter((c) => c.deviceId !== deviceId);
    if (next.length === companions.length) {
      return res.status(404).json({ ok: false, error: 'Companion device not found' });
    }
    virtualDisplayMgr.unbindDevice(deviceId);
    saveCompanions(next);
    res.json({ ok: true });
  });

  app.get("/api/wc-stream/:viewerId", actionLimiter, (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (!dev) return res.status(403).end();
    const vid = String(req.params.viewerId || '').trim();
    if (!vid) return res.status(400).end();
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    });
    if (res.socket && typeof res.socket.setNoDelay === 'function') {
      res.socket.setNoDelay(true);
    }
    viewerWcHttpStreams.set(vid, res);
    req.on('close', () => {
      if (viewerWcHttpStreams.get(vid) === res) viewerWcHttpStreams.delete(vid);
    });
  });

  app.get("/api/companions/session", actionLimiter, (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (!dev) return res.status(403).json({ ok: false, error: 'Unauthorized companion device' });
    const boundDisplay = dev.boundDisplayId ? virtualDisplayMgr.get(dev.boundDisplayId) : null;
    if (boundDisplay && boundDisplay.loopbackOnly) {
      const remoteAddr = req.socket.remoteAddress || '';
      const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (!isLocal) {
        return res.status(403).json({ ok: false, error: 'Loopback-only virtual display cannot be accessed over Wi-Fi/LAN' });
      }
    }
    const remoteAddr = req.socket.remoteAddress || '';
    const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    const displays = virtualDisplayMgr.list()
      .filter((d) => !d.loopbackOnly || isLocal)
      .map((d) => ({
        id: d.id,
        name: d.name,
        width: d.width,
        height: d.height,
        fps: d.fps,
        position: d.position,
        active: d.active,
        loopbackOnly: d.loopbackOnly,
        allowInput: d.allowInput,
        boundDeviceId: d.boundDeviceId
      }));
    res.json({
      ok: true,
      deviceId: dev.deviceId,
      name: dev.name,
      hosting: !!hostWS,
      streaming: !!hostStreaming,
      boundDisplay,
      displays
    });
  });

  app.post("/api/companions/session/start-virtual", actionLimiter, express.json(), async (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (!dev) return res.status(403).json({ ok: false, error: 'Unauthorized companion device' });
    const remoteAddr = req.socket.remoteAddress || '';
    const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    try {
      let displayId = (req.body && req.body.displayId) || dev.boundDisplayId || null;
      let disp = displayId ? virtualDisplayMgr.get(displayId) : null;
      if (!disp) {
        const existing = virtualDisplayMgr.list().find((d) => !d.boundDeviceId || d.boundDeviceId === dev.deviceId);
        if (existing) {
          disp = existing;
        } else {
          disp = virtualDisplayMgr.create({
            name: dev.name || 'CompanionDisplay',
            width: Number(req.body && req.body.width) || 1920,
            height: Number(req.body && req.body.height) || 1200,
            fps: 60,
            position: 'right',
            loopbackOnly: isLocal,
            allowInput: true
          });
        }
        displayId = disp.id;
      }
      if (disp.loopbackOnly && !isLocal) {
        return res.status(403).json({ ok: false, error: 'Loopback-only virtual display cannot be started over Wi-Fi/LAN' });
      }
      virtualDisplayMgr.unbindDevice(dev.deviceId);
      virtualDisplayMgr.update(displayId, { boundDeviceId: dev.deviceId });
      const companions = loadCompanions();
      const idx = companions.findIndex((c) => c.deviceId === dev.deviceId);
      if (idx !== -1) {
        companions[idx].boundDisplayId = displayId;
        saveCompanions(companions);
      }
      const serverPort = (server && server.address && server.address()) ? server.address().port : 3000;
      const started = await virtualDisplayMgr.start(displayId, serverPort);
      if ((!hostWS || !hostStreaming) && typeof global.onCompanionRequestHost === 'function') {
        try { global.onCompanionRequestHost({ mode: 'virtual', display: started }); } catch (_) {}
      }
      res.json({ ok: true, display: started });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.post("/api/companions/session/start-main", actionLimiter, express.json(), async (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (!dev) return res.status(403).json({ ok: false, error: 'Unauthorized companion device' });
    if (!hostWS && typeof global.onCompanionRequestHost === 'function') {
      try { global.onCompanionRequestHost({ mode: 'main', device: dev }); } catch (_) {}
    }
    res.json({ ok: true, hosting: !!hostWS });
  });

  app.post("/api/companions/session/stop-virtual", actionLimiter, express.json(), async (req, res) => {
    const dev = authenticateCompanionRequest(req);
    if (!dev) return res.status(403).json({ ok: false, error: 'Unauthorized companion device' });
    const displayId = (req.body && req.body.displayId) || dev.boundDisplayId;
    if (typeof global.onCompanionStopHost === 'function') {
      try { global.onCompanionStopHost(); } catch (_) {}
    }
    if (!displayId) return res.json({ ok: true });
    try {
      await virtualDisplayMgr.stop(displayId);
      res.json({ ok: true, display: virtualDisplayMgr.get(displayId) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  async function getVdCaptureSetupStatus() {
    if (process.platform !== 'linux') {
      return { ok: true, platform: process.platform, supported: false };
    }
    const drmBin = path.join(__dirname, '..', 'sidecar', 'capture', 'drm_tiles_capture');
    const drmBinary = fs.existsSync(drmBin);
    let drmCap = false;
    if (drmBinary) {
      const capBin = fs.existsSync('/usr/sbin/getcap') ? '/usr/sbin/getcap' : 'getcap';
      const capRes = await virtualDisplayMgr._exec(capBin, [drmBin], 1500);
      drmCap = !!(capRes.ok && capRes.stdout.includes('cap_sys_admin'));
    }
    let vkmsLoaded = false;
    try { vkmsLoaded = fs.existsSync('/sys/module/vkms'); } catch (_) {}
    const udevRule = fs.existsSync('/etc/udev/rules.d/51-android.rules');
    return {
      ok: true,
      platform: 'linux',
      supported: true,
      vkmsLoaded,
      drmBinary,
      drmCap,
      udevRule,
      ready: !!(vkmsLoaded && drmBinary && drmCap && udevRule)
    };
  }

  app.get("/api/app-autostart", adminMiddleware, actionLimiter, (req, res) => {
    try {
      if (process.platform === 'linux') {
        const desktopPath = path.join(os.homedir(), '.config', 'autostart', 'nearcade.desktop');
        const enabled = fs.existsSync(desktopPath) && !/X-GNOME-Autostart-enabled\s*=\s*false/i.test(fs.readFileSync(desktopPath, 'utf8'));
        return res.json({ ok: true, enabled });
      }
      return res.json({ ok: true, enabled: false });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/api/app-autostart", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    try {
      const enabled = !!(req.body && req.body.enabled);
      if (process.platform === 'linux') {
        const dir = path.join(os.homedir(), '.config', 'autostart');
        const desktopPath = path.join(dir, 'nearcade.desktop');
        if (!enabled) {
          if (fs.existsSync(desktopPath)) fs.unlinkSync(desktopPath);
          return res.json({ ok: true, enabled: false });
        }
        fs.mkdirSync(dir, { recursive: true });
        const repoRoot = path.join(__dirname, '..', '..');
        const execCmd = process.env.APPIMAGE
          ? process.env.APPIMAGE
          : `${process.execPath} ${repoRoot}`;
        const content = [
          '[Desktop Entry]',
          'Type=Application',
          'Name=Nearcade',
          'Comment=Nearcade Host & Virtual Display Companion',
          `Exec=${execCmd}`,
          `Path=${repoRoot}`,
          'Terminal=false',
          'X-GNOME-Autostart-enabled=true',
          ''
        ].join('\n');
        fs.writeFileSync(desktopPath, content, 'utf8');
        return res.json({ ok: true, enabled: true });
      }
      return res.json({ ok: false, error: 'Autostart toggle only implemented for Linux.' });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/virtual-displays/setup-status", adminMiddleware, async (req, res) => {
    try {
      res.json(await getVdCaptureSetupStatus());
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.post("/api/virtual-displays/setup-vkms", adminMiddleware, actionLimiter, async (req, res) => {
    if (process.platform !== 'linux') {
      return res.json({ ok: false, error: 'Only needed on Linux hosts.' });
    }
    const scriptPath = path.join(__dirname, '..', '..', 'bin', 'setup-vkms-capture.sh');
    if (!fs.existsSync(scriptPath)) {
      return res.status(404).json({ ok: false, error: 'Setup script not found.' });
    }
    try {
      const { execFile } = require('child_process');
      const out = await new Promise((resolve) => {
        execFile('pkexec', ['bash', scriptPath], { timeout: 60000 }, (err, stdout, stderr) => {
          resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
      });
      await virtualDisplayMgr.cleanupOrphanedOutputs().catch(() => {});
      const status = await getVdCaptureSetupStatus();
      res.json({ ...out, status });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  app.get("/api/virtual-displays", adminMiddleware, (req, res) => {
    res.json({ ok: true, displays: virtualDisplayMgr.list() });
  });

  app.post("/api/virtual-displays", adminMiddleware, actionLimiter, express.json(), async (req, res) => {
    try {
      const display = virtualDisplayMgr.create(req.body || {});
      res.json({ ok: true, display });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.put("/api/virtual-displays/:id", adminMiddleware, actionLimiter, express.json(), async (req, res) => {
    try {
      const existing = virtualDisplayMgr.get(req.params.id);
      if (!existing) return res.status(404).json({ ok: false, error: 'Virtual display not found' });
      const b = req.body || {};
      const patch = {};
      if (b.name !== undefined) patch.name = String(b.name).trim() || existing.name;
      if (b.width !== undefined) patch.width = Math.max(640, Math.min(3840, parseInt(b.width, 10) || existing.width));
      if (b.height !== undefined) patch.height = Math.max(480, Math.min(2400, parseInt(b.height, 10) || existing.height));
      if (b.fps !== undefined) patch.fps = Math.max(15, Math.min(144, parseInt(b.fps, 10) || existing.fps));
      if (b.position !== undefined) patch.position = ['left', 'right', 'above', 'below'].includes(b.position) ? b.position : existing.position;
      if (b.loopbackOnly !== undefined) patch.loopbackOnly = !!b.loopbackOnly;
      if (b.allowInput !== undefined) patch.allowInput = !!b.allowInput;
      const updated = virtualDisplayMgr.update(req.params.id, patch);
      res.json({ ok: true, display: updated });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.post("/api/virtual-displays/:id/start", adminMiddleware, actionLimiter, async (req, res) => {
    try {
      const serverPort = (server && server.address && server.address()) ? server.address().port : 3000;
      const display = await virtualDisplayMgr.start(req.params.id, serverPort);
      res.json({ ok: true, display });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.post("/api/virtual-displays/:id/stop", adminMiddleware, actionLimiter, async (req, res) => {
    try {
      await virtualDisplayMgr.stop(req.params.id);
      res.json({ ok: true, display: virtualDisplayMgr.get(req.params.id) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.delete("/api/virtual-displays/:id", adminMiddleware, actionLimiter, async (req, res) => {
    try {
      const removed = await virtualDisplayMgr.remove(req.params.id);
      if (!removed) return res.status(404).json({ ok: false, error: 'Virtual display not found' });
      const companions = loadCompanions().map((c) => c.boundDisplayId === req.params.id ? { ...c, boundDisplayId: null } : c);
      saveCompanions(companions);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });

  // ── Friend ping/invite signature verification ─────────────────────────────
  // Pings and P2P invites are HMAC-SHA256 signed with the pairing secret so a
  // stranger who knows a friend's public UUID cannot impersonate them. The sig
  // covers the fields that matter (uuid, timestamp, url/roomCode), ts must be
  // fresh, and a per-identity monotonic check blocks replay inside the window.
  const FRIEND_SIG_SKEW_MS = 90 * 1000;
  const _lastFriendSigTs = new Map();

  function _friendSig(secret, parts) {
    return crypto.createHmac('sha256', String(secret)).update(parts.join(':')).digest('hex');
  }

  function _verifyFriendSig(identity, secret, parts, ts, sig) {
    if (!secret || !sig || !ts) return false;
    ts = parseInt(ts, 10);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > FRIEND_SIG_SKEW_MS) return false;
    if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
    const expected = _friendSig(secret, parts);
    const prevTs = _lastFriendSigTs.get(identity) || 0;
    if (ts <= prevTs) return false; // replay
    const ok = crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
    if (ok) _lastFriendSigTs.set(identity, ts);
    return ok;
  }

  // Public ping — a friend pings this host. Identity = the friend's own UUID
  // (non-replicable, from their server). Name/avatar are display-only and
  // come along for the dashboard. The friend also sends their CURRENT session
  // link so the host can join them. The ping is one-way — the pinger (viewer)
  // NEVER receives invites or popups here; joining happens host-side.
  const pingLimiter = rateLimitMiddleware({
    windowMs: 60 * 1000,
    max: 5,
    message: { ok: false, error: 'rate limited' }
  });

  const pingSchema = z.object({
    uuid: z.string().uuid(),
    name: z.string().max(32).optional().default(''),
    avatar: z.coerce.number().optional().default(0),
    url: z.string().url().max(500).optional().default(''),
    ts: z.number().optional(),
    sig: z.string().optional()
  });

  app.post("/api/ping", pingLimiter, express.json(), (req, res) => {
    const parsed = pingSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: 'invalid payload schema' });
    }
    const { uuid, name, avatar, url, ts, sig } = parsed.data;
    const { enabled, friends } = getFriendsConfig();
    if (!enabled) return res.status(403).json({ ok: false, error: 'pings disabled' });
    const friendIdx = friends.findIndex(f => f.uuid === uuid);
    if (friendIdx === -1) return res.status(403).json({ ok: false, error: 'not on friend list' });
    // Signature check: only the real friend holding the pairing secret can
    // ping as this UUID. The url is part of the signed payload, so a spoofed
    // ping cannot swap in an attacker's session link.
    const friend = friends[friendIdx];
    if (!friend.secret) {
      return res.status(403).json({ ok: false, error: 'pairing required', needsPairing: true });
    }

    if (!_verifyFriendSig('ping:' + uuid, friend.secret, [uuid, ts, url], ts, sig)) {
      return res.status(403).json({ ok: false, error: 'bad signature' });
    }
    friendPings.push({ uuid, name, avatar, url, at: Date.now() });
    if (friendPings.length > MAX_FRIEND_PINGS) friendPings.shift();
    // Update the friend record with their latest display info + session link,
    // and refresh lastAt so the host can show online/offline presence. Skip the
    // disk write when nothing meaningful changed (30s grace).
    const lastAt = Date.now();
    const needNameUpdate = friends[friendIdx].name !== name ||
      friends[friendIdx].avatar !== avatar || friends[friendIdx].url !== url;
    if (needNameUpdate || !friends[friendIdx].lastAt || lastAt - friends[friendIdx].lastAt > 30000) {
      const next = friends.slice();
      next[friendIdx] = { ...friends[friendIdx], name, avatar, url, lastAt };
      saveFriendsConfig({ friends: next });
    } else {
      friends[friendIdx].lastAt = lastAt;
    }
    res.json({ ok: true, pong: true, at: lastAt });
  });

  // P2P invite reception — called SERVER-TO-SERVER by a friend's server when
  // they invite us into their P2P session. Public (tunnel-safe) but strictly
  // friend-gated: the inviter's UUID must be on OUR friend list, otherwise
  // strangers could spam invites. The invite is held in memory and surfaced
  // to the dashboard via GET /api/friends → invites[].
  const inviteLimiter = rateLimitMiddleware({
    windowMs: 60 * 1000,
    max: 10,
    message: { ok: false, error: 'rate limited' }
  });

  const inviteSchema = z.object({
    fromUuid: z.string().uuid(),
    roomCode: z.string().regex(/^[0-9a-z]{6}-[0-9a-z]{6}$/),
    ts: z.number().optional(),
    sig: z.string().optional()
  });

  app.post("/api/p2p-invite", inviteLimiter, express.json(), (req, res) => {
    const parsed = inviteSchema.safeParse(req.body);
    if (!parsed.success) {
      console.warn('[P2P] Rejected invite: invalid payload schema');
      return res.status(400).json({ ok: false, error: 'invalid payload schema' });
    }
    const { fromUuid, roomCode, ts, sig } = parsed.data;
    const { enabled, friends } = getFriendsConfig();
    if (!enabled) {
      console.warn(`[P2P] Rejected invite from ${fromUuid}: invites disabled`);
      return res.status(403).json({ ok: false, error: 'invites disabled' });
    }
    if (!friends.some(f => f.uuid === fromUuid)) {
      console.warn(`[P2P] Rejected invite from ${fromUuid}: not on friend list`);
      return res.status(403).json({ ok: false, error: 'not on friend list' });
    }
    // Signature check: verify the inviter holds the pairing secret we stored
    // for their UUID — otherwise anyone could forge "friend invited you".
    const cfg = getFriendsConfig();
    const pairKey = (cfg.pairKeys || {})[fromUuid];
    if (!pairKey) {
      console.warn(`[P2P] Rejected invite from ${fromUuid}: not paired (needs pairing)`);
      return res.status(403).json({ ok: false, error: 'not paired', needsPairing: true });
    }
    if (!_verifyFriendSig('invite:' + fromUuid, pairKey, [fromUuid, ts, roomCode], ts, sig)) {
      console.warn(`[P2P] Rejected invite from ${fromUuid}: bad signature`);
      return res.status(403).json({ ok: false, error: 'bad signature' });
    }
    const fromName = String((req.body && req.body.fromName) || '').trim().slice(0, 32);
    
    console.log(`[P2P] Successfully queued P2P invite from ${fromName} (${fromUuid}) for room ${roomCode}`);
    
    pendingP2PInvites.set(fromUuid, { fromUuid, fromName, roomCode, at: Date.now() });
    if (pendingP2PInvites.size > MAX_PENDING_INVITES) {
      const oldest = [...pendingP2PInvites.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) pendingP2PInvites.delete(oldest[0]);
    }
    res.json({ ok: true, at: Date.now() });
  });

  // Admin clears a pending invite after the friend accepts or dismisses it.
  app.post("/api/p2p-invite/dismiss", adminMiddleware, express.json(), (req, res) => {
    const fromUuid = String((req.body && req.body.fromUuid) || '').trim().toLowerCase();
    if (fromUuid) pendingP2PInvites.delete(fromUuid);
    res.json({ ok: true });
  });

  // Host-side invite delivery: the HOST's server POSTs the invite to the
  // FRIEND's server (their stored session url) via /api/p2p-invite. The
  // friend's url is used server-side only and NEVER returned to the browser.
  app.post("/api/friends/invite", adminMiddleware, express.json(), async (req, res) => {
    const uuid = String((req.body && req.body.uuid) || '').trim().toLowerCase();
    const roomCode = String((req.body && req.body.roomCode) || '').trim();
    const hostName = String((req.body && req.body.hostName) || '').trim().slice(0, 32);
    if (!uuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
      return res.status(400).json({ ok: false, error: 'invalid friend id' });
    }
    if (!/^[0-9a-z]{6}-[0-9a-z]{6}$/.test(roomCode)) {
      return res.status(400).json({ ok: false, error: 'invalid room code' });
    }
    const { myUuid, friends } = getFriendsConfig();
    const friend = friends.find(f => f.uuid === uuid);
    if (!friend) return res.status(404).json({ ok: false, error: 'friend not found' });
    if (!friend.secret) {
      return res.status(400).json({ ok: false, error: 'friend not paired yet' });
    }
    const target = String(friend.url || '').trim();
    if (!target || !/^https?:\/\//i.test(target)) {
      return res.status(400).json({ ok: false, error: 'friend has no session link yet' });
    }
    try {
      const endpoint = target.replace(/\/+$/, '') + '/api/p2p-invite';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      // Sign the invite with the friend's pairing secret so their server can
      // prove it really came from us (fromUuid + ts + roomCode).
      const ts = Date.now();
      const sig = _friendSig(friend.secret, [myUuid, ts, roomCode]);
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromUuid: myUuid, fromName: hostName, roomCode, ts, sig }),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const data = await r.json().catch(() => ({}));
      res.json({ ok: true, delivered: r.ok && data.ok === true });
    } catch (e) {
      console.log(`  \x1b[31m~\x1b[0m P2P invite delivery to ${uuid} failed:`, e.message);
      res.json({ ok: true, delivered: false, error: 'friend server unreachable' });
    }
  });

  app.get("/api/sysinfo", adminMiddleware, async (req, res) => {
    try {
      const [cpu, mem, net] = await Promise.all([
        si.currentLoad(),
        si.mem(),
        si.networkStats()
      ]);
      const activeNet = net.find(n => n.tx_sec > 0 || n.rx_sec > 0) || net[0];
      res.json({
        cpu: cpu.currentLoad.toFixed(1) + '%',
        ram: (mem.active / 1024 / 1024 / 1024).toFixed(1) + 'GB / ' + (mem.total / 1024 / 1024 / 1024).toFixed(1) + 'GB',
        netTx: activeNet ? (activeNet.tx_sec / 1024).toFixed(1) + ' KB/s' : '0 KB/s',
        netRx: activeNet ? (activeNet.rx_sec / 1024).toFixed(1) + ' KB/s' : '0 KB/s',
        latency: 'Local'
      });
    } catch (e) {
      res.json({ error: true });
    }
  });

  app.get("/api/game-profiles", fileApiLimiter, (req, res) => {
    const csvPath = path.join(projectRoot, 'config', 'game_profiles.csv');
    if (!fs.existsSync(csvPath)) return res.json([]);
    try {
      const lines = fs.readFileSync(csvPath, 'utf8').split('\n');
      const titles = [];
      for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const cols = t.split(',');
        if (cols[0]) titles.push(cols[0].trim());
      }
      res.json(titles);
    } catch (e) {
      res.json([]);
    }
  });

  require('./core/server/turn-auth.js')(app);

  function freshLauncherDetect() {
    const modPath = require.resolve('@nearcade/launcher-detect');
    delete require.cache[modPath];
    return require('@nearcade/launcher-detect');
  }

  app.get("/api/launchers", fileApiLimiter, (_req, res) => {
    const { detect } = freshLauncherDetect();
    res.json({ launchers: detect() });
  });

  const arcadeGamesDir = path.join(dataDir, 'arcade_games');
  const importedManifestPath = path.join(arcadeGamesDir, 'imported.json');
  function loadImportedArcadeGames() {
    try {
      if (fs.existsSync(importedManifestPath)) {
        const parsed = JSON.parse(fs.readFileSync(importedManifestPath, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch (_) {}
    return [];
  }

  const gamesCache = { data: null, time: 0, TTL: 300000 }; // 5 minute cache
  app.get("/api/games", fileApiLimiter, (_req, res) => {
    const imported = loadImportedArcadeGames();
    if (gamesCache.data && Date.now() - gamesCache.time < gamesCache.TTL) {
      return res.json({ games: [...imported, ...gamesCache.data] });
    }

    const { Worker } = require('worker_threads');
    const modPath = require.resolve('@nearcade/launcher-detect');
    const worker = new Worker(`
      const { parentPort, workerData } = require('worker_threads');
      try {
        delete require.cache[workerData.modPath];
        const { detectGames } = require(workerData.modPath);
        
        const games = detectGames();
        parentPort.postMessage({ games });
      } catch(e) {
        parentPort.postMessage({ error: e.message, stack: e.stack });
      }
    `, { eval: true, workerData: { modPath } });

    worker.on('message', (msg) => {
      if (msg.error) {
        console.error('[api/games] Error detecting games in worker:', msg.error);
        return res.status(500).json({ error: msg.error, games: imported });
      }
      gamesCache.data = msg.games;
      gamesCache.time = Date.now();
      res.json({ games: [...imported, ...msg.games] });
    });

    worker.on('error', (err) => {
      console.error('[api/games] Worker crashed:', err);
      res.status(500).json({ error: 'Worker crashed', games: imported });
    });
  });

  app.get("/api/autohost/thumb/:slug", fileApiLimiter, (req, res) => {
    const slug = String(req.params.slug || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!slug) return res.status(400).end();
    const thumbPath = path.join(arcadeGamesDir, slug, 'thumb.png');
    if (fs.existsSync(thumbPath)) return res.sendFile(thumbPath);
    res.status(404).end();
  });

  const _freeGameThumbCache = new Map();
  app.get("/api/autohost/free-game-thumb", async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const rawQ = String(req.query.q || '').trim();
    const cacheKey = rawUrl || rawQ;
    if (!cacheKey) return res.status(400).end();

    if (_freeGameThumbCache.has(cacheKey)) {
      const cached = _freeGameThumbCache.get(cacheKey);
      return cached ? res.redirect(cached) : res.status(404).end();
    }

    const buildSafeFreeGameUrl = (u) => {
      try {
        const parsed = new URL(u);
        if (parsed.protocol !== 'https:') return null;
        const h = parsed.hostname.toLowerCase();
        const exactHosts = [
          'store.steampowered.com', 'itch.io', 'lutris.net', 'github.com',
          'flathub.org', 'gog.com', 'www.gog.com', 'store.epicgames.com', 'gamejolt.com'
        ];
        const matchedExact = exactHosts.find(allowed => allowed === h);
        let safeHost = matchedExact || null;
        if (!safeHost && h.endsWith('.itch.io') && /^[a-z0-9-]+\.itch\.io$/.test(h)) {
          safeHost = h;
        }
        if (!safeHost) return null;
        return new URL(parsed.pathname + parsed.search, `https://${safeHost}`).toString();
      } catch (_) {
        return null;
      }
    };

    let foundImg = null;
    const safeThumbFetchUrl = rawUrl ? buildSafeFreeGameUrl(rawUrl) : null;
    if (safeThumbFetchUrl) {
      try {
        const pageRes = await fetch(safeThumbFetchUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(3000)
        });
        if (pageRes.ok) {
          const html = await pageRes.text();
          const metaTags = html.match(/<meta\b[^>]{0,1024}>/gi) || [];
          let ogImgUrl = null;
          for (const tag of metaTags) {
            const propMatch = tag.match(/\bproperty\s*=\s*["']([^"']+)["']/i);
            const prop = propMatch ? propMatch[1].toLowerCase() : '';
            if (prop === 'og:image' || prop === 'twitter:image') {
              const contentMatch = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i);
              if (contentMatch && contentMatch[1]) {
                ogImgUrl = contentMatch[1];
                break;
              }
            }
          }
          if (ogImgUrl) {
            foundImg = new URL(ogImgUrl, rawUrl).toString();
          }
        }
      } catch (_) { }
    }

    if (!foundImg && rawQ) {
      try {
        const sRes = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(rawQ)}&l=english&cc=US`, {
          signal: AbortSignal.timeout(2000)
        });
        if (sRes.ok) {
          const sj = await sRes.json();
          const first = sj && Array.isArray(sj.items) ? sj.items[0] : null;
          if (first && first.tiny_image) foundImg = first.tiny_image;
        }
      } catch (_) { }
    }

    _freeGameThumbCache.set(cacheKey, foundImg);
    return foundImg ? res.redirect(foundImg) : res.status(404).end();
  });

  app.post("/api/autohost/import-game", adminMiddleware, actionLimiter, express.json({ limit: '150mb' }), async (req, res) => {
    try {
      const { filePath, fileName, fileDataBase64, name, thumbBase64 } = req.body || {};
      const rawName = String(fileName || (filePath ? path.basename(filePath) : '')).trim();
      if (!rawName) return res.status(400).json({ ok: false, error: 'Missing game file' });

      const cleanDisplayName = (raw) => {
        let s = String(raw || '').slice(0, 200)
          .replace(/\.(appimage|exe|zip|x86_64|sh)$/i, '');
        for (let i = 0; i < 6; i++) {
          const next = s.replace(/[-_.]+(x86_64|amd64|x64|win64|win32|linux|macos|darwin|mac|portable|setup|v?\d{1,6}(?:\.\d{1,6}){0,4})$/i, '');
          if (next === s) break;
          s = next;
        }
        s = s.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!s) return 'Imported Game';
        const UPPER = new Set(['hd', 'vr', '3d', '2d', 'ii', 'iii', 'iv', 'dx', 'ex']);
        return s.split(' ').map(w => UPPER.has(w.toLowerCase()) ? w.toUpperCase() : (w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
      };

      let gameName = (name && String(name).trim()) ? cleanDisplayName(name) : cleanDisplayName(rawName);
      let dbThumbUrl = null;
      try {
        const dbRes = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(gameName)}&l=english&cc=US`, {
          signal: AbortSignal.timeout(1800)
        });
        if (dbRes.ok) {
          const dbJson = await dbRes.json();
          const first = dbJson && Array.isArray(dbJson.items) ? dbJson.items[0] : null;
          if (first && first.name) {
            const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (norm(first.name).includes(norm(gameName)) || norm(gameName).includes(norm(first.name))) {
              gameName = first.name;
              dbThumbUrl = first.tiny_image || null;
            }
          }
        }
      } catch (_) { }
      const baseSlug = gameName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'game';
      const slug = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;
      const gameDir = path.join(arcadeGamesDir, slug);
      fs.mkdirSync(gameDir, { recursive: true });

      const safeFileName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
      const destFile = path.join(gameDir, safeFileName);

      if (fileDataBase64) {
        const b64 = String(fileDataBase64).replace(/^data:[^;]+;base64,/, '');
        fs.writeFileSync(destFile, Buffer.from(b64, 'base64'));
      } else if (filePath && fs.existsSync(String(filePath))) {
        fs.copyFileSync(String(filePath), destFile);
      } else {
        return res.status(400).json({ ok: false, error: 'No file data or readable file path provided' });
      }

      let targetBin = destFile;
      const lower = safeFileName.toLowerCase();

      // Extract zip archives safely and auto-detect primary executable
      if (lower.endsWith('.zip')) {
        const { execFileSync } = require('child_process');
        execFileSync('python3', ['-c', `
import zipfile, os, sys
zf_path, out_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zf_path, 'r') as z:
    for m in z.namelist():
        target = os.path.realpath(os.path.join(out_dir, m))
        if not target.startswith(os.path.realpath(out_dir) + os.sep) and target != os.path.realpath(out_dir):
            continue
        z.extract(m, out_dir)
`, destFile, gameDir], { timeout: 30000 });
        try { fs.unlinkSync(destFile); } catch (_) {}

        const findExec = (dir) => {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          let fallbackExe = null;
          for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
              const sub = findExec(p);
              if (sub) return sub;
            } else {
              const ln = e.name.toLowerCase();
              if (ln.endsWith('.appimage') || ln.endsWith('.x86_64')) return p;
              if (ln.endsWith('.exe') && !fallbackExe) fallbackExe = p;
            }
          }
          return fallbackExe;
        };
        targetBin = findExec(gameDir) || destFile;
      }

      const targetLower = targetBin.toLowerCase();
      if (process.platform !== 'win32' && !targetLower.endsWith('.exe')) {
        try { fs.chmodSync(targetBin, 0o755); } catch (_) {}
      }

      // Handle thumbnail: custom upload OR auto-extract .DirIcon from AppImage
      const thumbPath = path.join(gameDir, 'thumb.png');
      let hasThumb = false;
      if (thumbBase64) {
        try {
          const tb64 = String(thumbBase64).replace(/^data:[^;]+;base64,/, '');
          fs.writeFileSync(thumbPath, Buffer.from(tb64, 'base64'));
          hasThumb = true;
        } catch (_) {}
      } else if (targetLower.endsWith('.appimage') && process.platform === 'linux') {
        try {
          const resolvedGameDir = path.resolve(gameDir);
          const resolvedTarget = path.resolve(targetBin);
          const relTarget = path.relative(resolvedGameDir, resolvedTarget);
          if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
            throw new Error('Invalid AppImage target path');
          }
          const safeTarget = path.join(resolvedGameDir, relTarget);
          const diskEntry = fs.readdirSync(resolvedGameDir).find(f => path.join(resolvedGameDir, f) === safeTarget);
          if (!diskEntry) throw new Error('Target AppImage not found');
          const execTarget = path.join(resolvedGameDir, diskEntry);
          const { execFileSync } = require('child_process');
          const tmpEx = path.join(os.tmpdir(), `nearcade_appimg_${slug}`);
          fs.mkdirSync(tmpEx, { recursive: true });
          execFileSync(execTarget, ['--appimage-extract', '.DirIcon'], { cwd: tmpEx, timeout: 4000, stdio: 'ignore' });
          const extractedIcon = path.join(tmpEx, 'squashfs-root', '.DirIcon');
          if (fs.existsSync(extractedIcon)) {
            fs.copyFileSync(fs.realpathSync(extractedIcon), thumbPath);
            hasThumb = true;
          }
          fs.rmSync(tmpEx, { recursive: true, force: true });
        } catch (_) {}
      }
      if (!hasThumb && dbThumbUrl) {
        try {
          const imgRes = await fetch(dbThumbUrl, { signal: AbortSignal.timeout(1800) });
          if (imgRes.ok) {
            fs.writeFileSync(thumbPath, Buffer.from(await imgRes.arrayBuffer()));
            hasThumb = true;
          }
        } catch (_) {}
      }

      const cmd = (targetLower.endsWith('.exe') && process.platform !== 'win32')
        ? `wine "${targetBin}"`
        : `"${targetBin}"`;

      const entry = {
        id: slug,
        name: gameName,
        cmd,
        launcher: 'custom',
        artCover: hasThumb ? `/api/autohost/thumb/${slug}` : '',
        importedAt: Date.now()
      };

      const existing = loadImportedArcadeGames();
      existing.unshift(entry);
      fs.writeFileSync(importedManifestPath, JSON.stringify(existing, null, 2), 'utf8');
      gamesCache.data = null;

      res.json({ ok: true, game: entry });
    } catch (e) {
      console.error('[autohost/import-game] Error:', e);
      res.status(500).json({ ok: false, error: e.message || 'Import failed' });
    }
  });

  require('./core/server/game-art.js')(app);

  const ALLOWED_LAUNCHERS = new Set(['steam', 'heroic', 'lutris', 'epic', 'uplay', 'origin', 'bnet']);
  app.post("/api/launch-game", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    const { launch } = freshLauncherDetect();
    const { launcher, gameId } = req.body || {};
    const safeLauncher = typeof launcher === 'string' && ALLOWED_LAUNCHERS.has(launcher) ? launcher : null;
    const rawGameId = (typeof gameId === 'string' || typeof gameId === 'number') ? String(gameId) : '';
    const safeGameIdMatch = rawGameId.match(/^[a-zA-Z0-9\-_.]+$/);
    if (!safeLauncher || !safeGameIdMatch) {
      return res.status(400).json({ error: 'Invalid or missing launcher or gameId' });
    }
    try {
      launch(safeLauncher, safeGameIdMatch[0]);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });



  app.get("/api/local-image", adminMiddleware, fileApiLimiter, (req, res) => {
    const filePath = req.query.path;
    if (!filePath || typeof filePath !== 'string' || filePath.includes('\0') || filePath.split(/[/\\]/).includes('..')) {
      return res.status(400).end();
    }
    const resolvedPath = path.resolve(filePath);
    const allowedExts = ['.png', '.jpg', '.jpeg', '.webp', '.ico', '.bmp', '.svg'];
    if (!allowedExts.includes(path.extname(resolvedPath).toLowerCase())) {
      return res.status(403).end();
    }
    // Allow reading image files for launcher covers within known safe roots
    try {
      const realPath = fs.realpathSync(resolvedPath);
      const safeRoots = [
        os.homedir(),
        appRoot,
        '/usr/share',
        '/opt',
        '/var/lib/flatpak',
        '/Applications',
        process.env.LOCALAPPDATA,
        process.env.APPDATA,
        process.env.PROGRAMFILES,
        process.env['PROGRAMFILES(X86)'],
        process.env.PROGRAMDATA
      ].filter(Boolean).map(r => path.resolve(r));
      const matchedRoot = safeRoots.find(root => realPath === root || realPath.startsWith(root + path.sep));
      if (!matchedRoot) {
        return res.status(403).end();
      }
      const relPath = path.relative(matchedRoot, realPath);
      if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
        return res.status(403).end();
      }
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(relPath, { root: matchedRoot }, (err) => {
        if (err && !res.headersSent) res.status(404).end();
      });
    } catch (_) {}
    res.status(404).end();
  });

  let activeGameProc = null;
  let activeGameCmd = null;
  let arcadeError = null;
  let arcadeListed = false;
  const activeWorkersDir = path.join(dataDir, 'active_arcade_workers');
  const activeWorkerFile = path.join(activeWorkersDir, `${process.pid}.json`);

  function readActiveArcadeWorkers() {
    const workers = [];
    try {
      if (!fs.existsSync(activeWorkersDir)) return workers;
      for (const f of fs.readdirSync(activeWorkersDir)) {
        if (!f.endsWith('.json')) continue;
        const fp = path.join(activeWorkersDir, f);
        try {
          const info = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (!info || !info.pid) { fs.unlinkSync(fp); continue; }
          process.kill(info.pid, 0);
          workers.push(info);
        } catch (_) {
          try { fs.unlinkSync(fp); } catch (_) { }
        }
      }
    } catch (_) { }
    return workers;
  }

  app.get("/api/worker-preview-stream", actionLimiter, (req, res) => {
    if (!process.argv.includes('--arcade-worker')) {
      return res.status(404).end();
    }
    res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=frame');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Connection', 'close');

    const { spawn } = require('child_process');
    const display = process.env.DISPLAY;
    const previewFps = String(Math.min(30, Math.max(15, parseInt(loadConfig().targetFps || 60, 10) || 60)));
    if (display) {
      const ff = spawn('ffmpeg', [
        '-loglevel', 'error',
        '-f', 'x11grab',
        '-framerate', previewFps,
        '-video_size', '1280x720',
        '-i', display,
        '-f', 'mpjpeg',
        '-boundary_tag', 'frame',
        '-q:v', '4',
        '-'
      ], { stdio: ['ignore', 'pipe', 'ignore'] });

      let closed = false;
      const stopFf = () => {
        if (closed) return;
        closed = true;
        try { ff.kill('SIGKILL'); } catch (_) { }
      };
      req.on('close', stopFf);
      res.on('close', stopFf);
      ff.on('error', () => { if (!closed && !res.headersSent) res.status(500).end(); stopFf(); });
      ff.stdout.pipe(res);
      return;
    }

    let closed = false;
    req.on('close', () => { closed = true; });
    (async function pushLoop() {
      while (!closed) {
        if (typeof global.captureArcadePreviewJpeg === 'function') {
          const jpg = await global.captureArcadePreviewJpeg();
          if (jpg && jpg.length > 0 && !closed) {
            res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
            res.write(jpg);
            res.write('\r\n');
          }
        }
        await new Promise(r => setTimeout(r, 16));
      }
    })();
  });

  app.get("/api/worker-preview", async (req, res) => {
    if (typeof global.captureArcadePreviewJpeg !== 'function') {
      return res.status(404).end();
    }
    const jpg = await global.captureArcadePreviewJpeg();
    if (!jpg || jpg.length === 0) return res.status(204).end();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(jpg);
  });

  app.post("/api/arcade/status", adminMiddleware, express.json(), (req, res) => {
    const b = req.body || {};
    arcadeError = b.error ? String(b.error) : null;
    arcadeListed = !!b.listed;
    res.json({ ok: true });
  });

  app.get("/api/status", async (req, res) => {
    const rawWorkers = (!activeGameProc && !process.argv.includes('--arcade-worker')) ? readActiveArcadeWorkers() : [];
    const workers = await Promise.all(rawWorkers.map(async (w) => {
      let wsInfo = null;
      if (w.port) {
        try {
          const resp = await fetch(`http://127.0.0.1:${w.port}/api/status`, {
            signal: AbortSignal.timeout(250)
          });
          if (resp.ok) wsInfo = await resp.json();
        } catch (_) { }
      }
      return {
        pid: w.pid,
        port: w.port,
        title: w.title || null,
        command: w.cmd || null,
        startedAt: w.startedAt || null,
        display: w.display || null,
        audio: w.audio || null,
        online: wsInfo ? wsInfo.online : false,
        streaming: wsInfo ? wsInfo.streaming : false,
        viewers: wsInfo ? (wsInfo.viewers || 0) : 0,
        controllers: wsInfo ? (wsInfo.controllers || 0) : 0,
        tunnel: wsInfo ? wsInfo.tunnel : null,
        tunnelUrl: wsInfo ? wsInfo.tunnelUrl : null,
        tunnelProvider: wsInfo ? wsInfo.tunnelProvider : null,
        uptime: wsInfo ? wsInfo.uptime : null,
        arcadeError: wsInfo ? (wsInfo.arcadeError || null) : null,
        arcadeListed: wsInfo ? !!wsInfo.arcadeListed : false
      };
    }));
    const worker = workers[0] || null;
    res.json({
      online: worker ? worker.online : !!hostWS,
      streaming: worker ? worker.streaming : hostStreaming,
      viewers: worker ? worker.viewers : viewers.size,
      controllers: worker ? worker.controllers : controllerViewerCount(),
      tunnel: (worker && worker.tunnel) || tunnelUrl,
      tunnelUrl: (worker && worker.tunnelUrl) || tunnelUrl,
      tunnelProvider: (worker && worker.tunnelProvider) || loadConfig().tunnelProvider || null,
      version: APP_VERSION,
      uptime: process.uptime(),
      workerUptime: worker ? worker.uptime : null,
      workerStartedAt: worker ? worker.startedAt : null,
      workerDisplay: worker ? worker.display : null,
      workerAudio: worker ? worker.audio : null,
      arcadeError: worker ? worker.arcadeError : arcadeError,
      arcadeListed: worker ? worker.arcadeListed : arcadeListed,
      running: !!activeGameProc || workers.length > 0,
      command: activeGameCmd || (worker ? worker.command : null),
      title: worker ? worker.title : null,
      workerPort: worker ? worker.port : null,
      workers
    });
  });

  app.get("/api/device-status", async (req, res) => {
    try {
      const [netIfaces, battery] = await Promise.all([
        si.networkInterfaces(),
        si.battery()
      ]);
      const ifaces = Array.isArray(netIfaces) ? netIfaces : [];
      const defIface = ifaces.find(n => n.default && n.operstate === 'up')
        || ifaces.find(n => n.operstate === 'up' && n.type !== 'virtual')
        || ifaces[0] || null;

      const netType = defIface ? (defIface.type === 'wireless' ? 'wifi' : (defIface.type === 'wired' ? 'ethernet' : 'unknown')) : 'unknown';

      res.json({
        network: {
          type: netType,
          iface: defIface ? defIface.iface : '',
          online: !!defIface
        },
        battery: {
          hasBattery: !!battery.hasBattery,
          isCharging: !!battery.isCharging,
          percent: typeof battery.percent === 'number' && battery.hasBattery ? battery.percent : null,
          acConnected: !!battery.acConnected
        }
      });
    } catch (e) {
      res.json({
        network: { type: 'unknown', iface: '', online: true },
        battery: { hasBattery: false, isCharging: false, percent: null, acConnected: true }
      });
    }
  });

  // ── System Doctor Diagnostic API ──────────────────────────────────────────
  app.get("/api/system-doctor", (req, res) => {
    res.json(systemDoctor.getCachedReport());
  });

  app.post("/api/system-doctor/refresh", adminMiddleware, async (req, res) => {
    try {
      const report = await systemDoctor.runAllChecks();
      res.json(report);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/create-virtual-audio", adminMiddleware, (req, res) => {
    initVirtualAudio((success, error) => {
      res.json({ success, error: error || null });
    });
  });

  // ── Input Visualizer — SSE stream of parsed driver packets ────────────────
  app.get('/api/input-visualizer', adminMiddleware, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const onPacket = (data) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    inputDriver.events.on('input-packet', onPacket);

    req.on('close', () => {
      inputDriver.events.off('input-packet', onPacket);
    });
  });

  // ── Viewer Input Permission — revoke / restore ────────────────────────────
  app.post('/api/viewer-input-perm', adminMiddleware, express.json(), (req, res) => {
    const { viewerId, revoked } = req.body || {};
    if (!viewerId) return res.status(400).json({ ok: false, reason: 'missing viewerId' });
    const padId = viewerId + '_0';
    const cur = inputPerms.get(padId) || { gp: true, kb: false, slot: null };
    const updated = { ...cur, gp: !revoked, kb: revoked ? false : cur.kb, revokedByHost: !!revoked };
    inputPerms.set(padId, updated);
    // Flush neutral state so the game doesn't see a stuck button
    if (revoked) {
      inputDriver.send({ type: 'flush_neutral', viewer_id: padId });
    }
    // Notify host WS client so the viewer panel updates live
    if (typeof hostWS !== 'undefined' && hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'input-perm-changed', viewerId, revoked: !!revoked }));
    }
    res.json({ ok: true, viewerId, revoked: !!revoked });
  });

  app.get("/api/arcade/sessions", (req, res) => {
    res.json([...arcadeSessions.values()]);
  });

  app.post("/api/report", express.json(), (req, res) => {
    const clientIp = req.socket.remoteAddress || 'unknown';
    if (!rateLimit('report:' + clientIp, 5, 60000)) return res.status(429).json({ error: 'rate limited' });
    const { viewerId, reason, sessionId } = req.body || {};
    const anonHash = hashIp(clientIp);
    const list = reports.get(anonHash) || [];
    list.push({ timestamp: Date.now(), sessionId: sessionId || '?', viewerId: viewerId || null, reason: reason || 'unspecified' });
    if (list.length > 100) list.splice(0, list.length - 100);
    reports.set(anonHash, list);
    console.log(`[report] Session ${sessionId || '?'} reported from ${anonHash.slice(0, 8)} reason: ${reason || 'unspecified'} (${list.length} total reports for this IP)`);
    res.json({ ok: true });
  });
  // Sidecapture Devices API for native video picker integration
  app.get("/api/adb-devices", adminMiddleware, actionLimiter, (req, res) => {
    try {
      const { execFileSync } = require('child_process');
      const binPath = path.join(__dirname, '..', '..', 'tools', 'nearcade-sidecapture', 'target', 'debug', 'nearcade-sidecapture');
      const fs = require('fs');
      if (!fs.existsSync(binPath)) {
        return res.json({ devices: [] });
      }
      
      const output = execFileSync(binPath, ['list', '--json'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
      const rawDevices = JSON.parse(output);
      
      const devices = [];
      const seenNames = new Set();
      for (const d of rawDevices) {
          if (seenNames.has(d.name)) continue;
          
          if (d.id.startsWith('android:')) {
              seenNames.add(d.name);
              devices.push({ id: d.id, name: d.name });
          } else {
              seenNames.add(d.name);
              devices.push({ id: 'v4l2:' + d.id, name: d.name });
          }
      }
      return res.json({ devices });
    } catch (e) {
      console.error('[ADB] Failed to list devices:', e);
      return res.json({ devices: [] });
    }
  });

  // Launch scrcpy GUI for native window capture
  app.post("/api/adb-launch", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    try {
      const { spawn } = require('child_process');
      const { sourceId } = req.body;
      if (!sourceId || typeof sourceId !== 'string' || !sourceId.startsWith('android:')) return res.status(400).json({ error: 'invalid source' });
      
      const rawId = sourceId.replace('android:', '').trim();
      if (!/^[a-zA-Z0-9_\-\.:]+$/.test(rawId)) return res.status(400).json({ error: 'invalid device id' });
      
      const binPath = path.join(__dirname, '..', '..', 'tools', 'nearcade-sidecapture', 'capture-gui', 'src-tauri', 'bin', 'scrcpy', process.platform === 'win32' ? 'win64' : 'linux', process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy');
      
      const binDir = path.dirname(binPath);
      const env = Object.assign({}, process.env);
      env.PATH = `${binDir}${path.delimiter}${env.PATH || ''}`;

      // We spawn scrcpy in windowed mode (no --no-window flag)
      const p = spawn(binPath, ['-s', rawId, '--max-fps=60', '--video-codec=h264'], { env, stdio: 'ignore', detached: false });
      
      if (!global.scrcpyInstances) global.scrcpyInstances = [];
      global.scrcpyInstances.push(p);
      
      res.json({ ok: true });
    } catch(e) {
      console.error('Failed to launch scrcpy gui:', e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/sidecapture/controls", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    const { target, control, value } = req.body;
    try {
        if (target && typeof target === 'string' && target.startsWith('v4l2:')) {
            const dev = target.replace('v4l2:', '').trim();
            if (!/^\/dev\/(video\d+|v4l\/by-(id|path)\/[a-zA-Z0-9_\-\.:]+)$/.test(dev)) {
                return res.status(400).json({ error: 'invalid device' });
            }
            const { execFileSync } = require('child_process');
            
            // Helper to get min/max/default and map -100..100 correctly
            const mapValue = (ctrl, uiVal) => {
                try {
                    const out = execFileSync('v4l2-ctl', ['-d', dev, '-l'], { encoding: 'utf-8' });
                    const match = out.match(new RegExp(`${ctrl}.*min=(-?\\d+)\\s+max=(-?\\d+).*default=(-?\\d+)`));
                    if (match) {
                        const min = parseInt(match[1]);
                        const max = parseInt(match[2]);
                        const def = parseInt(match[3]);
                        const v = parseInt(uiVal);
                        if (v === 0) return def;
                        if (v < 0) return def + (def - min) * (v / 100);
                        if (v > 0) return def + (max - def) * (v / 100);
                    }
                } catch (e) {}
                return uiVal; // Fallback
            };

            if (control === 'brightness') {
                const bVal = String(Math.round(mapValue('brightness', value)));
                execFileSync('v4l2-ctl', ['-d', dev, '-c', `brightness=${bVal}`]);
            } else if (control === 'contrast') {
                const cVal = String(Math.round(mapValue('contrast', value)));
                execFileSync('v4l2-ctl', ['-d', dev, '-c', `contrast=${cVal}`]);
            } else if (control === 'mirror') {
                const val = value ? '1' : '0';
                execFileSync('v4l2-ctl', ['-d', dev, '-c', `hflip=${val}`]);
            }
        }
        res.json({ ok: true });
    } catch (e) {
        console.error("Failed to set v4l2-ctl:", e);
        res.status(500).json({ error: e.message });
    }
  });


  app.post("/api/open-terminal", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    if (process.platform !== "linux") return res.status(400).json({ ok: false, reason: "Linux only" });
    const { cmd, name, tunnel, mode } = req.body || {};
    const title = String(name || "Auto-Host").replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 100) || "Auto-Host";

    let safeTunnel = typeof tunnel === 'string' ? tunnel.trim() : '';
    if (!safeTunnel && typeof cmd === 'string') {
      const tm = cmd.match(/--game-tunnel\s+([a-zA-Z0-9-]+)/);
      if (tm) safeTunnel = tm[1];
    }
    safeTunnel = /^[a-zA-Z0-9-]+$/.test(safeTunnel) && safeTunnel !== 'default' ? safeTunnel : '';

    const startArcadeScript = path.resolve(__dirname, '..', '..', 'bin', 'start-arcade.sh');
    if (!fs.existsSync(startArcadeScript)) {
      return res.status(500).json({ ok: false, reason: 'start-arcade.sh not found' });
    }
    const scriptArgs = ['--game-name', title];
    if (safeTunnel) scriptArgs.push('--game-tunnel', safeTunnel);

    const { spawn } = require("child_process");

    if (mode === 'background') {
      try {
        const proc = spawn('bash', [startArcadeScript, ...scriptArgs], { stdio: 'ignore', detached: true });
        if (proc.pid) {
          global.activeArcadeLauncherPids = global.activeArcadeLauncherPids || new Set();
          global.activeArcadeLauncherPids.add(proc.pid);
          proc.on('exit', () => global.activeArcadeLauncherPids.delete(proc.pid));
        }
        proc.unref();
        return res.json({ ok: true, background: true });
      } catch (err) {
        return res.status(500).json({ ok: false, reason: err.message });
      }
    }

    const termRunner = '"$1" "${@:2}"; exec bash';
    const bashExecArgs = ['bash', '-c', termRunner, '_', startArcadeScript, ...scriptArgs];
    const terms = [
      { cmd: 'gnome-terminal', args: ['--title', title, '--', ...bashExecArgs] },
      { cmd: 'xterm', args: ['-title', title, '-e', ...bashExecArgs] },
      { cmd: 'konsole', args: ['-title', title, '-e', ...bashExecArgs] }
    ];
    let i = 0;
    (function t() {
      if (i >= terms.length) {
        try {
          const proc = spawn('bash', [startArcadeScript, ...scriptArgs], { stdio: 'ignore', detached: true });
          proc.unref();
          return res.json({ ok: true, fallbackBackground: true });
        } catch (e) {
          return res.json({ ok: false, reason: "no terminal found" });
        }
      }
      const term = terms[i++];
      const proc = spawn(term.cmd, term.args, { stdio: 'ignore', detached: true });
      proc.on('error', () => t());
      proc.on('spawn', () => { proc.unref(); res.json({ ok: true }); });
    })();
  });

  app.get("/api/autohost/preflight", adminMiddleware, fileApiLimiter, (_req, res) => {
    const isLinux = process.platform === "linux";
    let hasXvfb = false;
    if (isLinux) {
      const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
      hasXvfb = pathDirs.some((dir) => {
        try {
          fs.accessSync(path.join(dir, 'xvfb-run'), fs.constants.X_OK);
          return true;
        } catch (_) {
          return false;
        }
      });
    }
    res.json({
      platform: process.platform,
      isLinux,
      hasXvfb,
      pulseSink: process.env.PULSE_SINK || "NearcadeVirtual"
    });
  });

  app.post("/api/force-route", adminMiddleware, express.json(), (req, res) => {
    if (process.argv.includes('--arcade-worker') && (!req.body.processName || req.body.processName === 'ALL_DESKTOP')) {
      return res.json({ success: true, skipped: 'arcade-worker-isolated' });
    }
    if (viewers.size === 0) {
      return res.json({ success: true, skipped: 'no-active-viewers' });
    }
    const activeVds = virtualDisplayMgr.list().filter((d) => d.active);
    if (activeVds.length > 0 && activeVds.every((d) => !d.forwardAudio) && (!req.body.processName || req.body.processName === 'ALL_DESKTOP')) {
      return res.json({ success: true, skipped: 'virtual-display-audio-disabled' });
    }
    if (!pb) {
      console.warn("[Audio] PatchBay not ready.");
      return res.json({ success: false });
    }
    const targetProcess = req.body.processName || "ALL_DESKTOP";
    console.log(`[Audio] Engaging auto-router: ${targetProcess}`);
    routeGameAudio(targetProcess);
    res.json({ success: true });
  });

  // ── Unified Capture Manager API ───────────────────────────────────────────
  app.get('/api/capture/status', adminMiddleware, (req, res) => {
    res.json({ ...captureManager.getStatus(), directWc: !!captureManager._directWc });
  });

  app.post('/api/capture/start', adminMiddleware, express.json(), async (req, res) => {
    const { method, options } = req.body || {};
    if (!method) return res.status(400).json({ ok: false, reason: 'method is required (webcodecs | ffmpeg | webrtc)' });
    try {
      // Leaving GStreamer mode invalidates the cached native offer/ICE —
      // never let it leak into another pipeline's joins/retries.
      if (method !== 'gstreamer_webrtc') {
        _gstOfferStr = null;
        _gstIceCandidates = [];
      }
      let resolvedOptions = options || {};
      const vdIdFromKey = (!resolvedOptions.virtualDisplayId && typeof resolvedOptions.restoreKey === 'string' && resolvedOptions.restoreKey.startsWith('vd:'))
        ? resolvedOptions.restoreKey.slice(3)
        : resolvedOptions.virtualDisplayId;
      if (vdIdFromKey) {
        const vd = virtualDisplayMgr.get(vdIdFromKey);
        const conn = virtualDisplayMgr.getConnectionInfo ? virtualDisplayMgr.getConnectionInfo(vdIdFromKey) : null;
        if (vd) {
          resolvedOptions = {
            ...resolvedOptions,
            width: vd.width || 1920,
            height: vd.height || 1200,
            fps: vd.fps || 60,
            bitrate: Math.max(8000000, Number(resolvedOptions.bitrate) || 0),
            directWc: true,
            ...(conn && conn.useVkms ? { useVkms: true } : {}),
            ...(conn && conn.vncPort ? { vncPort: conn.vncPort, vncPass: conn.vncPass } : {})
          };
        }
      }
      const result = await captureManager.start(method, resolvedOptions);
      res.json({ ok: true, ...result });
    } catch (e) {
      console.error('[capture] start failed:', e.message);
      res.status(500).json({ ok: false, reason: e.message });
    }
  });

  app.post('/api/capture/stop', adminMiddleware, async (req, res) => {
    try {
      await captureManager.stop();
      _gstOfferStr = null;
      _gstIceCandidates = [];
      res.json({ ok: true });
    } catch (e) {
      console.error('[capture] stop failed:', e.message);
      res.status(500).json({ ok: false, reason: e.message });
    }
  });

  app.post("/api/restart-game", adminMiddleware, actionLimiter, express.json(), (req, res) => {
    if (activeGameProc) {
      try { process.kill(-activeGameProc.pid); } catch (e) { }
      try { activeGameProc.kill(); } catch (e) { }
      activeGameProc = null;
      activeGameCmd = null;
    }

    const body = req.body || {};
    if (body.command === 'KILL_ONLY') {
      const allWorkers = readActiveArcadeWorkers();
      for (const w of allWorkers) {
        if (!w.pid || w.pid === process.pid) continue;
        const matchPort = body.workerPort && Number(body.workerPort) === Number(w.port);
        const matchTitle = body.presetName && w.title === String(body.presetName);
        const matchAny = !body.workerPort && !body.presetName;
        if (matchPort || matchTitle || matchAny) {
          if (w.gamePid) {
            try { process.kill(-w.gamePid, 'SIGKILL'); } catch (_) {
              try { process.kill(w.gamePid, 'SIGKILL'); } catch (_) { }
            }
          }
          try { process.kill(w.pid, 'SIGTERM'); } catch (_) { }
          try { fs.unlinkSync(path.join(activeWorkersDir, `${w.pid}.json`)); } catch (_) { }
        }
      }
      return res.json({ success: true });
    }

    const savedHosts = Array.isArray(loadConfig().autoHosts) ? loadConfig().autoHosts : [];
    let matchedPreset = null;
    if (body.presetId) {
      matchedPreset = savedHosts.find(h => h && h.id === String(body.presetId));
    }
    if (!matchedPreset && body.presetName) {
      matchedPreset = savedHosts.find(h => h && h.name === String(body.presetName));
    }
    if (!matchedPreset && body.command) {
      matchedPreset = savedHosts.find(h => h && h.cmd === String(body.command));
    }

    if (matchedPreset && matchedPreset.cmd) {
      const rawCommand = String(matchedPreset.cmd).trim();
      const tokens = rawCommand.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
      let cmd = tokens.shift();
      if (!cmd || typeof cmd !== 'string') return res.status(400).json({ ok: false, reason: 'invalid command' });

      if ((cmd.startsWith('"') && cmd.endsWith('"')) || (cmd.startsWith("'") && cmd.endsWith("'"))) {
        cmd = cmd.slice(1, -1);
      }

      if (/[\r\n\0`$;|&><]/.test(cmd) || cmd.includes('..')) {
        return res.status(400).json({ ok: false, reason: 'invalid command path' });
      }

      const BLOCKED_SHELLS = new Set([
        'bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh',
        'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
        'wscript.exe', 'cscript.exe', 'mshta.exe'
      ]);
      const baseCmd = path.basename(cmd).toLowerCase();
      if (BLOCKED_SHELLS.has(baseCmd)) {
        console.warn(`[security] BLOCKED restart-game shell binary: "${cmd}"`);
        return res.status(403).json({ ok: false, reason: 'shell binaries not allowed' });
      }

      const ALLOWED_GAMES = ['steam', 'heroic', 'lutris', 'wine', 'mangohud', 'cs2', 'xenia', 'yuzu', 'ryujinx', 'pcsx2', 'dolphin-emu', 'rpcs3', 'ppsspp', 'duckstation', 'melonds', 'citra', 'flycast', 'redream', 'ares', 'bigpemu', 'cemu', 'mame', 'scummvm', 'vrchat', 'firefox', 'chromium', 'google-chrome', 'flatpak'];
      const allowMatch = (target) => {
        const t = target.toLowerCase();
        return ALLOWED_GAMES.some(a => t === a || t.startsWith(a + '-')) || t.endsWith('.exe') || t.endsWith('.appimage');
      };
      const isInsideArcadeSandbox = path.resolve(cmd).startsWith(path.resolve(arcadeGamesDir) + path.sep);
      if (!allowMatch(baseCmd) && !isInsideArcadeSandbox) {
        console.warn(`[security] BLOCKED restart-game: "${cmd}" not in allowlist`);
        return res.status(403).json({ ok: false, reason: 'game not in allowlist' });
      }

      const safeParts = tokens.map(p => {
        if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
          p = p.slice(1, -1);
        }
        return p;
      }).filter(p => typeof p === 'string' && !/[\r\n\0]/.test(p));
      console.log("  \x1b[35m~\x1b[0m Launching game process:", cmd);

      // ── CRITICAL AUDIO ROUTING: Force game audio into the virtual sink ──
      const spawnEnv = Object.assign({}, process.env);
      spawnEnv.PULSE_SINK = "NearcadeVirtual";
      const isArcadeWorker = process.argv.includes('--arcade-worker');
      const cfgNow = loadConfig();
      const targetFps = Math.max(15, Math.min(240, parseInt(cfgNow.targetFps || cfgNow.fps || 60, 10) || 60));
      const gamescopeBin = ['/usr/games/gamescope', '/usr/bin/gamescope'].find(p => fs.existsSync(p)) || null;
      const gstLaunchBin = ['/usr/bin/gst-launch-1.0', '/usr/local/bin/gst-launch-1.0'].find(p => fs.existsSync(p)) || null;
      const pwPluginExists = fs.existsSync('/usr/lib/x86_64-linux-gnu/gstreamer-1.0/libgstpipewire.so');
      const useGamescopeHeadless = Boolean(process.env.NEARCADE_GAMESCOPE_HEADLESS === '1' && isArcadeWorker && process.platform === 'linux' && gamescopeBin && gstLaunchBin && pwPluginExists && process.env.DISPLAY);

      if (isArcadeWorker) {
        delete spawnEnv.WAYLAND_DISPLAY;
        spawnEnv.XDG_SESSION_TYPE = 'x11';
        spawnEnv.SDL_VIDEODRIVER = 'x11';
        spawnEnv.GDK_BACKEND = 'x11';
        spawnEnv.QT_QPA_PLATFORM = 'xcb';
        spawnEnv.SDL_HINT_JOYSTICK_ALLOW_BACKGROUND_EVENTS = '0';
        spawnEnv.DXVK_FRAME_RATE = String(targetFps);
        spawnEnv.SDL_VIDEO_MINIMIZE_ON_FOCUS_LOSS = '0';
        spawnEnv.ELECTRON_OZONE_PLATFORM_HINT = 'x11';
        spawnEnv.SteamNoOverlayUIDrawing = '1';
        spawnEnv.SDL_GAMECONTROLLER_ALLOW_STEAM_VIRTUAL_GAMEPAD = '0';
        spawnEnv.SDL_AUDIODRIVER = 'pulseaudio';
        spawnEnv.AUDIODEV = 'pulse';
        spawnEnv.PIPEWIRE_NODE = 'NearcadeVirtual';
        spawnEnv.PULSE_LATENCY_MSEC = '60';
        spawnEnv.WINEDEBUG = '-all';
        if (!useGamescopeHeadless) {
          // Software Xvfb fallback (when gamescope GPU compositor is unavailable)
          spawnEnv.PROTON_USE_WINED3D = '1';
          spawnEnv.vblank_mode = '0';
          spawnEnv.__GL_SYNC_TO_VBLANK = '0';
          spawnEnv.LIBGL_DRI3_DISABLE = '1';
          spawnEnv.MESA_NO_ERROR = '1';
          spawnEnv.MESA_GLTHREAD = 'true';
          spawnEnv.LP_NUM_THREADS = String(Math.min(8, Math.max(2, os.cpus().length)));
          spawnEnv.WINE_FULLSCREEN_FSR = '0';
        }
        if (process.platform === 'linux') {
          const isolateLib = path.join(__dirname, '..', 'sidecar', 'input_backends', 'build', 'Release', 'libnearcade_evdev_isolate.so');
          if (fs.existsSync(isolateLib)) {
            spawnEnv.LD_PRELOAD = spawnEnv.LD_PRELOAD ? `${isolateLib}:${spawnEnv.LD_PRELOAD}` : isolateLib;
          }
        }
      }

      // ── LIFECYCLE MONITORING: Do NOT detach. Monitor the game and crash if it dies. ──
      activeGameCmd = rawCommand;
      let finalCmd = cmd;
      let finalArgs = safeParts;
      let finalCwd = undefined;
      let resolvedBinaryForAudio = cmd;
      if (isArcadeWorker && process.platform === 'linux' && baseCmd === 'steam') {
        const appMatch = rawCommand.match(/(?:steam:\/\/rungameid\/|-applaunch\s+)(\d+)/i);
        if (appMatch) {
          const appId = appMatch[1];
          const steamRoots = [
            path.join(os.homedir(), '.local', 'share', 'Steam'),
            path.join(os.homedir(), '.steam', 'steam'),
            path.join(os.homedir(), '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam')
          ];
          const libDirs = new Set();
          let primarySteamRoot = null;
          for (const sr of steamRoots) {
            if (!fs.existsSync(sr)) continue;
            if (!primarySteamRoot) primarySteamRoot = sr;
            const sa = path.join(sr, 'steamapps');
            if (fs.existsSync(sa)) libDirs.add(sa);
            const vdfPath = path.join(sa, 'libraryfolders.vdf');
            if (fs.existsSync(vdfPath)) {
              try {
                const vdf = fs.readFileSync(vdfPath, 'utf8');
                for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) {
                  const libSa = path.join(m[1], 'steamapps');
                  if (fs.existsSync(libSa)) libDirs.add(libSa);
                }
              } catch (_) { }
            }
          }
          for (const libSa of libDirs) {
            const acf = path.join(libSa, `appmanifest_${appId}.acf`);
            if (!fs.existsSync(acf)) continue;
            const acfTxt = fs.readFileSync(acf, 'utf8');
            const dirM = acfTxt.match(/"installdir"\s+"([^"]+)"/);
            if (!dirM) continue;
            const gameDir = path.join(libSa, 'common', dirM[1]);
            if (!fs.existsSync(gameDir)) continue;
            const skipRe = /(crashhandler|crashpad|unitycrash|unins|redist|vc_redist|dxsetup|dotnet|webview)/i;
            const findGameBin = (dir, depth = 0) => {
              if (depth > 2) return { linux: null, exe: null };
              let linux = null, exe = null;
              for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const fp = path.join(dir, ent.name);
                if (ent.isDirectory()) {
                  const sub = findGameBin(fp, depth + 1);
                  if (!linux && sub.linux) linux = sub.linux;
                  if (!exe && sub.exe) exe = sub.exe;
                } else if (!skipRe.test(ent.name)) {
                  const ln = ent.name.toLowerCase();
                  if (ln.endsWith('.x86_64') || ln.endsWith('.x86')) { if (!linux) linux = fp; }
                  else if (ln.endsWith('.exe')) { if (!exe) exe = fp; }
                  else if (!ln.includes('.')) {
                    try {
                      const fd = fs.openSync(fp, 'r');
                      const hdr = Buffer.alloc(4);
                      fs.readSync(fd, hdr, 0, 4, 0);
                      fs.closeSync(fd);
                      if (hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46 && !linux) linux = fp;
                    } catch (_) { }
                  }
                }
              }
              return { linux, exe };
            };
            const found = findGameBin(gameDir);
            if (found.linux) {
              spawnEnv.SteamAppId = appId;
              spawnEnv.SteamGameId = appId;
              finalCmd = found.linux;
              finalArgs = [];
              finalCwd = path.dirname(found.linux);
              resolvedBinaryForAudio = path.basename(found.linux);
              console.log(`[arcade-sandbox] Resolved Steam App ${appId} native binary: ${finalCmd}`);
            } else if (found.exe && primarySteamRoot) {
              const protonDir = fs.readdirSync(path.join(primarySteamRoot, 'steamapps', 'common')).find(d => /^Proton/i.test(d));
              const protonBin = protonDir ? path.join(primarySteamRoot, 'steamapps', 'common', protonDir, 'proton') : null;
              if (protonBin && fs.existsSync(protonBin)) {
                spawnEnv.SteamAppId = appId;
                spawnEnv.SteamGameId = appId;
                spawnEnv.STEAM_COMPAT_CLIENT_INSTALL_PATH = primarySteamRoot;
                spawnEnv.STEAM_COMPAT_DATA_PATH = path.join(libSa, 'compatdata', appId);
                try { fs.mkdirSync(spawnEnv.STEAM_COMPAT_DATA_PATH, { recursive: true }); } catch (_) { }
                if (!useGamescopeHeadless) {
                  // Xvfb lacks Vulkan WSI, so DXVK dxgi.dll divides by zero on refresh rate; use WineD3D OpenGL
                  spawnEnv.PROTON_USE_WINED3D = '1';
                }
                finalCmd = protonBin;
                finalArgs = ['run', found.exe];
                finalCwd = path.dirname(found.exe);
                resolvedBinaryForAudio = path.basename(found.exe);
                console.log(`[arcade-sandbox] Resolved Steam App ${appId} via Proton (${useGamescopeHeadless ? 'DXVK/VKD3D GPU' : 'WineD3D'}): ${found.exe}`);
              }
            }
            break;
          }
        }
      }
      if (isArcadeWorker && process.platform === 'linux' && fs.existsSync('/usr/bin/bwrap')) {
        spawnEnv.APPIMAGE_EXTRACT_AND_RUN = '1';
        const bwrapArgs = ['--dev-bind', '/', '/', '--tmpfs', '/dev/input'];
        try {
          for (const entry of fs.readdirSync('/dev/input')) {
            if (!/^event\d+$/.test(entry) && !/^js\d+$/.test(entry)) continue;
            const devReal = fs.realpathSync(`/sys/class/input/${entry}/device`);
            if (devReal.startsWith('/sys/devices/virtual/input/')) {
              const nameFile = `/sys/class/input/${entry}/device/name`;
              const devName = fs.existsSync(nameFile) ? fs.readFileSync(nameFile, 'utf8').trim() : '';
              if (!devName.startsWith('ydotoold') && !devName.startsWith('input-remapper')) {
                bwrapArgs.push('--dev-bind', `/dev/input/${entry}`, `/dev/input/${entry}`);
              }
            }
          }
        } catch (_) { }
        bwrapArgs.push('--', finalCmd, ...finalArgs);
        finalCmd = '/usr/bin/bwrap';
        finalArgs = bwrapArgs;
      }
      if (useGamescopeHeadless) {
        const gsArgs = [
          '--backend', 'headless',
          '-W', '1280', '-H', '720',
          '-r', String(targetFps),
          '--framerate-limit', String(targetFps),
          '--force-windows-fullscreen',
          '--', finalCmd, ...finalArgs
        ];
        finalCmd = gamescopeBin;
        finalArgs = gsArgs;
        console.log(`[arcade-sandbox] Launching GPU-accelerated gamescope headless (${targetFps} fps cap)`);
      }
      activeGameProc = spawn(finalCmd, finalArgs, {
        stdio: useGamescopeHeadless ? ['ignore', 'pipe', 'pipe'] : 'ignore',
        env: spawnEnv,
        cwd: finalCwd,
        detached: isArcadeWorker
      });
      if (isArcadeWorker && activeGameProc.pid) {
        global.activeSandboxGamePid = activeGameProc.pid;
      }
      if (useGamescopeHeadless && activeGameProc) {
        let mirrorStarted = false;
        const startPwMirror = (nodeId) => {
          if (mirrorStarted || !activeGameProc) return;
          mirrorStarted = true;
          console.log(`[arcade-sandbox] Bridging gamescope PipeWire node ${nodeId} -> ${process.env.DISPLAY}`);
          const gstEnv = Object.assign({}, process.env, {
            GST_PLUGIN_PATH: '/usr/lib/x86_64-linux-gnu/gstreamer-1.0'
          });
          const mirror = spawn(gstLaunchBin, [
            '-q', 'pipewiresrc', `path=${nodeId}`, 'do-timestamp=true',
            '!', 'videoconvert',
            '!', 'ximagesink', 'sync=false'
          ], { stdio: 'ignore', env: gstEnv, detached: true });
          if (mirror.pid) global.activeSandboxMirrorPid = mirror.pid;
          mirror.unref();
        };
        const onGsChunk = (buf) => {
          if (mirrorStarted) return;
          const m = buf.toString().match(/pipewire:\s+stream available on node ID:\s*(\d+)/i);
          if (m && m[1]) startPwMirror(m[1]);
        };
        if (activeGameProc.stdout) activeGameProc.stdout.on('data', onGsChunk);
        if (activeGameProc.stderr) activeGameProc.stderr.on('data', onGsChunk);

        // Fallback: gamescope buffers stdout/stderr when piped, so also query PipeWire directly
        let pwAttempts = 0;
        const pwPoll = setInterval(() => {
          if (mirrorStarted || !activeGameProc || ++pwAttempts > 20) {
            clearInterval(pwPoll);
            return;
          }
          const { exec } = require('child_process');
          exec('pw-cli list-objects Node 2>/dev/null', (err, out) => {
            if (err || !out || mirrorStarted) return;
            const blocks = out.split(/(?=^\s*id\s+\d+,)/m);
            let latestId = null;
            for (const blk of blocks) {
              if (blk.includes('node.name = "gamescope"') && blk.includes('media.class = "Video/Source"')) {
                const idM = blk.match(/id\s+(\d+),/);
                if (idM) latestId = idM[1];
              }
            }
            if (latestId) {
              clearInterval(pwPoll);
              startPwMirror(latestId);
            }
          });
        }, 500);
      }

      if (isArcadeWorker) {
        try {
          fs.mkdirSync(activeWorkersDir, { recursive: true });
          fs.writeFileSync(activeWorkerFile, JSON.stringify({
            pid: process.pid,
            gamePid: activeGameProc ? activeGameProc.pid : null,
            port: PORT,
            title: matchedPreset.name || null,
            cmd: rawCommand,
            display: process.env.DISPLAY || ':99',
            audio: spawnEnv.PULSE_SINK || 'NearcadeVirtual',
            startedAt: Date.now()
          }));
        } catch (e) {
          console.warn('[server] Failed to write active_arcade_worker.json:', e.message);
        }
      }

      // Extract the binary name to look for in PipeWire
      let binaryName = resolvedBinaryForAudio || cmd;
      if (rawCommand.includes('cs2')) binaryName = 'cs2';

      // Wait 4 seconds for the game window and audio engine to open, then route it
      setTimeout(() => {
        routeGameAudio(binaryName);
      }, 4000);

      if (isArcadeWorker && process.platform === 'linux' && process.env.DISPLAY) {
        const fitGameWindow = () => {
          const { exec } = require('child_process');
          exec('xdotool search --onlyvisible --name ".*" 2>/dev/null', { env: process.env }, (err, out) => {
            if (err || !out) return;
            for (const wid of out.trim().split(/\s+/)) {
              if (!wid) continue;
              exec(`xdotool getwindowname ${wid} 2>/dev/null`, { env: process.env }, (_e2, wname) => {
                const nm = String(wname || '').trim();
                if (!nm || /Nearcade/i.test(nm)) return;
                exec(`xdotool windowmove ${wid} 0 0 windowsize ${wid} 1280 720 2>/dev/null`, { env: process.env });
              });
            }
          });
        };
        setTimeout(fitGameWindow, 2200);
        setTimeout(fitGameWindow, 4500);
      }

      activeGameProc.on('exit', (code) => {
        console.log(`[server] Game process exited with code ${code}.`);
        activeGameProc = null;
        activeGameCmd = null;
        if (isArcadeWorker) {
          try { fs.unlinkSync(activeWorkerFile); } catch (_) { }
          console.log("[server] Arcade Worker: Game terminated externally. Executing suicide protocol...");
          process.exit(0);
        }
      });
    } else if (body.command) {
      return res.status(403).json({ ok: false, reason: 'command must belong to a saved Auto-Host preset' });
    }
    res.json({ success: true });
  });

  app.post("/api/start-tunnel", adminMiddleware, express.json(), async (req, res) => {
    const provider = (req.body && req.body.provider) || "cloudflared";
    const bypassCustomUrl = !!(req.body && req.body.bypassCustomUrl);
    const activeProvider = typeof tunnels.getCurrentTunnelProvider === 'function' ? tunnels.getCurrentTunnelProvider() : null;
    const isSameTunnel = !!tunnelUrl && activeProvider === provider && !!global._tunnelBypassCustomUrl === bypassCustomUrl;

    // Guard: if the exact same provider & mode is already active, keep it rather than churning URLs
    if (isSameTunnel) {
      console.log(`[tunnel] Reusing active ${provider} tunnel — ${tunnelUrl}`);
      return res.json({ ok: true, url: tunnelUrl, alreadyRunning: true });
    }
    if (global._tunnelStarting) {
      console.log(`[tunnel] Start already in progress for a tunnel — rejecting concurrent request`);
      return res.json({ ok: true, starting: true, inProgress: true });
    }

    tunnelUrl = null;
    saveConfig({ tunnelProvider: provider, neverAsk: !!(req.body && req.body.remember) });

    res.json({ ok: true, starting: true });

    if (provider === 'p2p' || provider === 'vps-sfu' || provider === 'portforward') {
      try { tunnels.stopCurrentTunnel(); } catch (_) {}
      return; // Handled entirely by the browser, no local Node tunnel needed
    }

    // CRITICAL FIX: Use readEnv to catch the host if the GUI fails to pass it!
    const resolvedVpsHost = (req.body && req.body.vpsHost)
      ? req.body.vpsHost.trim()
      : (tunnels.readEnv('VPS_HOST') || '').trim();

    const cfg = loadConfig();
    const normalizeCustomDomain = (raw) => {
      const stripped = String(raw || '').trim().slice(0, 255).replace(/^https?:\/\//i, '').split('/')[0];
      if (!stripped || !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(stripped)) return '';
      return 'https://' + stripped;
    };
    const requestedCustomUrl = (!bypassCustomUrl && req.body && req.body.cfToken && req.body.cfToken.domain)
      ? normalizeCustomDomain(req.body.cfToken.domain)
      : '';
    const vpsOwnsCustomUrl = tunnels.readEnv('USE_VPS') === 'true';
    const cfCustomUrl = requestedCustomUrl || tunnels.readEnv('CF_CUSTOM_URL') || (!vpsOwnsCustomUrl && cfg && cfg.customUrl ? cfg.customUrl : '');
    const customUrl = requestedCustomUrl || (cfg && cfg.customUrl ? cfg.customUrl : '');

    // Let tunnels.startTunnel handle stopping the previous process and returning the result
    const tunnelOptions = {
      zrokToken: req.body && req.body.zrokToken,
      zrokReservedName: req.body && req.body.zrokReservedName,
      cfToken: req.body && req.body.cfToken,
      bypassCustomUrl,
      customUrl,
      cfCustomUrl
    };
    if (requestedCustomUrl) {
      saveConfig({ customUrl: requestedCustomUrl });
    }
    const startPromise = (provider === 'portforward') ? Promise.resolve(null) : tunnels.startTunnel(PORT, provider, tunnelOptions);

    if (provider === 'vps' && resolvedVpsHost) {
      saveConfig({ vpsHost: resolvedVpsHost });
    }

    global._tunnelStarting = true;
    try {
      const tun = await startPromise;
      if (tun && tun.url) {
        tunnelUrl = tun.url;
        global._tunnelBypassCustomUrl = !!tun.bypassCustomUrl || bypassCustomUrl;
        tunnels.saveLastProvider(provider);
        const msg = JSON.stringify({ type: "tunnel-url", url: tunnelUrl, bypassCustomUrl: global._tunnelBypassCustomUrl });
        if (hostWS && hostWS.readyState === 1) hostWS.send(msg);
      } else if (tun && tun.error === 'RATE_LIMITED') {
        console.log(`  \x1b[31m~\x1b[0m Tunnel provider '${provider}' rate limited: ${tun.details}`);
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: provider, details: tun.details }));
      } else if (tun && tun.error === 'NOT_FOUND') {
        console.log(`  \x1b[31m~\x1b[0m Tunnel provider '${provider}' binary not found.`);
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-not-found", provider: provider }));
      } else {
        console.log(`  \x1b[31m~\x1b[0m Tunnel provider '${provider}' failed.`);
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: provider }));
      }
    } catch (e) {
      console.log(`  \x1b[31m~\x1b[0m Tunnel error:`, e.message);
      if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: provider }));
    } finally {
      global._tunnelStarting = false;
    }
  });

  // Stops the current tunnel process — used by the P2P invite flow so the
  // host's tunnel is disabled while they invite a friend into a P2P session.
  app.post("/api/tunnels/stop", adminMiddleware, (_req, res) => {
    tunnels.stopCurrentTunnel();
    tunnelUrl = null;
    const msg = JSON.stringify({ type: "tunnel-url", url: null });
    if (hostWS && hostWS.readyState === 1) hostWS.send(msg);
    res.json({ ok: true });
  });

  // Provider detection cache: each detect() can spawn binaries and wait on
  // subprocess timeouts (seconds). Without caching, every dashboard visit
  // freezes the shared server event loop — and the Electron UI with it.
  let _providersCache = { at: 0, data: null };
  app.get("/api/tunnels/providers", adminMiddleware, async (_req, res) => {
    try {
      if (_providersCache.data && Date.now() - _providersCache.at < 60000) {
        return res.json({ providers: _providersCache.data });
      }
    } catch (_) {}
    const results = await Promise.all(tunnels.PROVIDERS.map(async (p) => {
      let status;
      try { status = await p.detect(); } catch (e) { status = { found: false, error: e.message }; }
      return { id: p.id, name: p.name, type: p.type, pricing: p.pricing, difficulty: p.difficulty, description: p.description, tags: p.tags, requiresBinary: p.requiresBinary !== false, integrated: !!p.integrated, status };
    }));
    _providersCache = { at: Date.now(), data: results };
    res.json({ providers: results });
  });

  app.post("/api/tunnels/start", adminMiddleware, express.json(), async (req, res) => {
    const { provider } = req.body;
    if (!provider) { return res.status(400).json({ error: 'provider required' }); }
    saveConfig({ tunnelProvider: provider });
    const port = global.currentPort || 3000;
    try {
      const result = await tunnels.startTunnel(port, provider);
      if (result && result.url) {
        tunnelUrl = result.url;
        tunnels.saveLastProvider(provider);
        const msg = JSON.stringify({ type: "tunnel-url", url: tunnelUrl });
        if (hostWS && hostWS.readyState === 1) hostWS.send(msg);
        res.json({ success: true, url: result.url });
      } else if (result && result.error) {
        res.json({ success: false, error: result.error, details: result.details || '' });
      } else {
        res.json({ success: false, error: 'Tunnel failed to start', details: 'No URL returned' });
      }
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  // ── INPUT ORCHESTRATOR (Hybrid C++ / Python) ──
  const screenW = global.currentResW || 1920;
  const screenH = global.currentResH || 1080;

  // HIDMaestro backend selection (from persistent config)
  const _cfg = loadConfig();
  if (_cfg.hidmaestro) {
    inputDriver.setHidMaestroEnabled(true);
    console.log('[input] HIDMaestro backend enabled by config');
  }
  if (_cfg.androidExperimental) {
    inputDriver.setAndroidExperimentalEnabled(true);
    console.log('[input] Android Shizuku Host Mode enabled by config');
  }

  if (_cfg.windowsExperimental) {
    inputDriver.setWindowsExperimentalEnabled(true);
    console.log('[input] Windows Experimental Features enabled by config');
  }

  // This will try C++ first, and automatically fall back to Python if the .node file is missing
  const inputReady = inputDriver.init(screenW, screenH);

  // Track the last fatal input error to send it when the frontend connects
  let lastFatalInputError = null;

  // Forward input driver errors (e.g. ViGEmBus missing on Windows) to the host UI
  inputDriver.events.on('input-error', (err) => {
    console.error('[InputOrchestrator] input-error:', err.message, '(code:', err.code + ')');
    lastFatalInputError = err;
    if (hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'input-error', message: err.message, code: err.code || '' }));
    }
  });
  inputDriver.events.on('input-ready', (info) => {
    console.log('[InputOrchestrator] input-ready:', info.message || '');
    lastFatalInputError = null; // Clear if it recovered
    if (hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'input-ready', message: info.message || '' }));
    }
  });

  // ── C++ rumble callback — registered immediately after init so it fires
  // whether or not the Python sidecar is also running.
  // input-ready is a Python-only event so the old placement meant the callback
  // was never registered when the C++ bridge loaded successfully.
  if (inputDriver._bridge && inputDriver._bridge.setRumbleCallback) {
    inputDriver._bridge.setRumbleCallback((data) => {
      // getViewerForSlot returns the padId (e.g. "uuid_0"); strip the _N suffix
      // to get the bare viewer UUID that keys the viewers map.
      const padId = inputDriver.getViewerForSlot ? inputDriver.getViewerForSlot(data.slot) : null;
      const realId = padId ? padId.replace(/_\d+$/, '') : null;
      console.log(`[Rumble] C++ callback fired — slot=${data.slot} strong=${data.strong.toFixed(3)} weak=${data.weak.toFixed(3)}`);
      const rumbleMsg = JSON.stringify({
        type: 'rumble',
        strong: data.strong,
        weak: data.weak,
        duration: data.duration || 200,
      });
      if (realId) {
        const vws = viewers.get(realId);
        
        // Always send to hostWS for Frame-Level Metadata Injection
        if (hostWS && hostWS.readyState === 1) {
            hostWS.send(JSON.stringify({ type: 'rumble', targetViewerId: realId, strong: data.strong, weak: data.weak, duration: data.duration || 200 }));
        }

        if (vws && vws.readyState === 1) {
          // Direct local WebSocket viewer
          vws.send(rumbleMsg);
          console.log('[Rumble] Sent directly to local viewer');
        } else if (vws === null) {
          // VPS viewer — no direct WS, handled by hostWS above
        } else {
          console.warn(`[Rumble] Target viewer WebSocket not open (state: ${vws?.readyState})`);
        }
      } else {
        // Slot not yet resolved — broadcast to all viewers best-effort
        console.warn(`[Rumble] No viewer for slot ${data.slot} — broadcasting best-effort`);
        if (hostWS && hostWS.readyState === 1) {
            hostWS.send(JSON.stringify({ type: 'rumble', targetViewerId: '*', strong: data.strong, weak: data.weak, duration: data.duration || 200 }));
        }
        viewers.forEach((vws, vid) => {
          if (vws && vws.readyState === 1) try { vws.send(rumbleMsg); } catch (_) { }
        });
      }
    });
    console.log('[InputOrchestrator] C++ rumble callback registered.');
  }

  // ── Python sidecar rumble forwarding ─────────────────────────────────────────
  // When the Python backend detects an EV_FF/FF_RUMBLE event it emits 'rumble'
  // on the events bus. Route that to the specific viewer's WebSocket.
  inputDriver.events.on('rumble', (data) => {
    const rumbleMsg = JSON.stringify({
      type: 'rumble',
      strong: data.strong || 0,
      weak: data.weak || 0,
      duration: data.duration || 200,
    });
    // Send to hostWS for Frame-Level Metadata Injection
    if (hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'rumble', targetViewerId: data.viewerId || '*', ...data }));
    }
    
    if (data.viewerId) {
      const vws = viewers.get(data.viewerId);
      if (vws && vws.readyState === 1) vws.send(rumbleMsg);
    } else {
      // viewerId unknown — broadcast to all connected viewers (best-effort)
      viewers.forEach((vws) => {
        if (vws.readyState === 1) try { vws.send(rumbleMsg); } catch (_) { }
      });
    }
  });

  let hostStreaming = false;
  let lastStreamThumbnail = null;
  let currentRoomCode = null;
  let _hostDisplayName = 'Host';
  const audioViewers = new Set();
  const viewerGamepads = new Map();
  const viewerHasController = new Set();
  const hwIdToViewer = new Map();

  const JOIN_SOUND = __dirname.includes('app.asar')
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'joinsound.wav')
    : path.join(__dirname, '../../assets/joinsound.wav');

  const LEAVE_SOUND = __dirname.includes('app.asar')
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'leavesound.wav')
    : path.join(__dirname, '../../assets/leavesound.wav');

  const { playSound: playSoundUtil } = require('./core/audio/audio-util.js');

  function playSound(file) {
    if (!fs.existsSync(file)) return;
    playSoundUtil(file, (err) => {
      if (err) console.log("[audio] Could not play sound on " + process.platform + ":", err.message);
    });
  }
  function playJoinSound() {
    if (hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'play-system-sound', action: 'join' }));
    }
  }
  function playLeaveSound() {
    if (hostWS && hostWS.readyState === 1) {
      hostWS.send(JSON.stringify({ type: 'play-system-sound', action: 'leave' }));
    }
  }

  function broadcast(data) {
    let sentToVps = false;
    viewers.forEach(vws => {
      if (vws && vws.readyState === 1) vws.send(data);
      else if (vws === null && !sentToVps && hostWS && hostWS.readyState === 1) {
        hostWS.send(JSON.stringify({ type: 'vps-broadcast', payload: data }));
        sentToVps = true;
      }
    });
  }

  function controllerViewerCount() {
    return viewerHasController.size;
  }

  // Debounced roster broadcast — batches rapid join/leave/update storms into
  // a single serialization pass 50ms after the last trigger.
  let _rosterDebounceTimer = null;
  function broadcastRoster() {
    if (_rosterDebounceTimer) return; // already scheduled
    _rosterDebounceTimer = setTimeout(() => {
      _rosterDebounceTimer = null;
      _dobroadcastRoster();
    }, 50);
  }
  function getCurrentRoster() {
    const roster = [];
    const hCfgAtConnect = loadConfig();
    const hostAvatar = hCfgAtConnect.hostAvatar || '';
    const hostColor = hCfgAtConnect.hostColor || '#c084fc';
    roster.push({ id: 'host_0', name: _hostDisplayName, avatar: hostAvatar, color: hostColor, isHost: true, gp: false, kb: false, slot: 0, locked: true, inputMode: 'host' });
    let autoSlot = 1;
    viewers.forEach((vws, id) => {
      const pads = viewerGamepads.get(id) || new Set([0]);
      pads.forEach(padIdx => {
        const isExtra = padIdx > 0;
        const nameSuffix = isExtra ? ' ' + (padIdx + 1) : '';
        const rosterId = id + '_' + padIdx;
        const pBase = inputPerms.get(id) || {};
        const pPad = inputPerms.get(rosterId) || {};
        const p = { gp: true, kb: false, slot: null, locked: false, ...pBase, ...pPad };

        let mode = 'gamepad';
        if (!p.gp && p.kb) mode = 'kbm';
        else if (p.gp && p.kb) mode = 'kbm_emulated';
        else if (!p.gp && !p.kb) mode = 'disabled';

        const vname = viewerNames.get(id) || '';
        roster.push({
          id: rosterId,
          realId: id,
          name: vname + nameSuffix,
          color: viewerColors.get(id) || '',
          avatar: viewerAvatars.get(id) || '',
          gp: !!p.gp,
          kb: !!p.kb,
          slot: p.slot ?? autoSlot++,
          locked: !!p.locked,
          inputMode: mode,
          platform: viewerPlatforms.get(id) || ''
        });
      });
    });
    return roster;
  }

  function _dobroadcastRoster() {
    const roster = getCurrentRoster();
    const count = controllerViewerCount();
    const msg = JSON.stringify({ type: "roster", viewers: roster, controllerCount: count });
    broadcast(msg);
    if (hostWS && hostWS.readyState === 1) hostWS.send(msg);
  }

  app.get("/api/decky/status", adminMiddleware, (req, res) => {
    const cfg = loadConfig();
    const lan = getLanIP();
    const friendsCfg = getFriendsConfig();
    const now = Date.now();
    const ONLINE_WINDOW_MS = 10 * 60 * 1000;
    const onlineFriends = (friendsCfg.friends || []).filter(f => f.lastAt && (now - f.lastAt) <= ONLINE_WINDOW_MS);
    const effectiveRoomCode = currentRoomCode || (cfg.tunnelProvider === 'p2p' ? cfg.p2pRoomCode : null) || null;

    res.json({
      online: !!hostWS,
      streaming: hostStreaming,
      viewersCount: viewers.size,
      controllersCount: controllerViewerCount(),
      pin: PIN,
      pinEnabled: pinEnabled,
      tunnelUrl: tunnelUrl || null,
      tunnelProvider: cfg.tunnelProvider || 'none',
      lanIp: lan,
      lanUrl: `http://${lan}:${PORT}/`,
      inviteUrl: `http://${lan}:${PORT}/?pin=${PIN}`,
      roomCode: effectiveRoomCode,
      p2pJoinUrl: effectiveRoomCode ? `https://nearcade.cutefame.net/?room=${effectiveRoomCode}` : null,
      hasPreview: !!lastStreamThumbnail,
      preview: lastStreamThumbnail,
      friendsCount: (friendsCfg.friends || []).length,
      onlineFriendsCount: onlineFriends.length,
      pendingInvitesCount: pendingP2PInvites.size,
      roster: getCurrentRoster(),
      fps: cfg.targetFps || 60,
      resolution: cfg.resolution || '1280x800',
      bitrate: cfg.bitrate || 4000000,
      volumeDesktop: cfg.volumeDesktop ?? 100,
      volumeViewers: cfg.volumeViewers ?? 100
    });
  });

  app.get("/api/decky/preview", adminMiddleware, (req, res) => {
    if (!lastStreamThumbnail) {
      return res.status(204).end();
    }
    const match = lastStreamThumbnail.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      const mime = match[1];
      const buf = Buffer.from(match[2], 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.send(buf);
    }
    res.status(204).end();
  });

  app.get("/api/decky/friends", adminMiddleware, (req, res) => {
    const { enabled, myUuid, friends } = getFriendsConfig();
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingP2PInvites) {
      if (v.at < cutoff) pendingP2PInvites.delete(k);
    }
    const invites = [...pendingP2PInvites.values()].sort((a, b) => b.at - a.at);
    const ONLINE_WINDOW_MS = 10 * 60 * 1000;
    const now = Date.now();
    const friendsWithStatus = (friends || []).map(f => {
      const { secret, ...rest } = f;
      return {
        ...rest,
        lastAt: f.lastAt || 0,
        online: !!f.lastAt && (now - f.lastAt) <= ONLINE_WINDOW_MS
      };
    });
    res.json({
      enabled,
      myUuid,
      friends: friendsWithStatus,
      invites
    });
  });

  app.post("/api/decky/invite-friend", adminMiddleware, express.json(), async (req, res) => {
    const { uuid } = req.body || {};
    const code = currentRoomCode || req.body.roomCode;
    if (!code) {
      return res.status(400).json({ ok: false, error: 'No active P2P room code to invite with' });
    }
    const { myUuid, friends } = getFriendsConfig();
    const friend = friends.find(f => f.uuid === uuid);
    if (!friend) return res.status(404).json({ ok: false, error: 'friend not found' });
    if (!friend.secret) return res.status(400).json({ ok: false, error: 'friend not paired yet' });
    const target = String(friend.url || '').trim();
    if (!target || !/^https?:\/\//i.test(target)) return res.status(400).json({ ok: false, error: 'friend has no session link yet' });

    try {
      const endpoint = target.replace(/\/+$/, '') + '/api/p2p-invite';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const ts = Date.now();
      const sig = _friendSig(friend.secret, [myUuid, ts, code]);
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromUuid: myUuid, fromName: _hostDisplayName || 'Host', roomCode: code, ts, sig }),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const data = await r.json().catch(() => ({}));
      res.json({ ok: true, delivered: r.ok && data.ok === true });
    } catch (e) {
      res.json({ ok: true, delivered: false, error: e.message });
    }
  });

  app.post('/api/viewer-kick', adminMiddleware, express.json(), (req, res) => {
    const { viewerId } = req.body || {};
    if (!viewerId) return res.status(400).json({ ok: false, reason: 'missing viewerId' });
    const realId = viewerId.split('_')[0];
    const targetWs = viewers.get(realId);
    viewers.delete(realId);
    viewerNames.delete(realId);
    inputPerms.delete(realId);
    if (targetWs) {
      try { targetWs.send(JSON.stringify({ type: "pin-rejected", reason: "kicked" })); } catch { }
      targetWs.close(4003, "KICKED");
    }
    broadcastRoster();
    res.json({ ok: true, viewerId: realId });
  });

  app.post('/api/decky/regenerate-pin', adminMiddleware, (req, res) => {
    if (!sessionPassword) {
      PIN = makePin();
      console.log("[decky] PIN regenerated:", PIN);
    }
    broadcast(JSON.stringify({ type: 'pin-changed', pin: PIN }));
    if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "regen-pin", pin: PIN }));
    res.json({ ok: true, pin: PIN });
  });

  wss.on("connection", (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const url = new URL(req.url, "http://x");
    const wsPath = url.pathname;
    const pin = url.searchParams.get("pin") || "";

    // ── HOST ─────────────────────────────────────────────────────────────────
    if (wsPath === "/ws/host") {
      const hostAddr = req.socket.remoteAddress || '';
      const hostIsLoopback = hostAddr === '127.0.0.1' || hostAddr === '::1' || hostAddr === '::ffff:127.0.0.1' || hostAddr.startsWith('127.') || hostAddr.startsWith('::ffff:127.');
      const hostIsForwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip'];

      if (!hostIsLoopback || hostIsForwarded) {
        console.log(`[host] websocket connection rejected from ${hostAddr} (loopback: ${hostIsLoopback}, forwarded: ${hostIsForwarded})`);
        ws.close(4403, "HOST_LOCAL_ONLY");
        return;
      }
      
      console.log("[host] connected");
      hostWS = ws;
      
      // If the input driver failed during boot, surface the error banner immediately
      if (typeof lastFatalInputError !== 'undefined' && lastFatalInputError) {
        hostWS.send(JSON.stringify({ type: 'input-error', message: lastFatalInputError.message, code: lastFatalInputError.code || '' }));
      }

      const hostClientIp = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
      const hostAnonHash = hashIp(hostClientIp);
      const hCfgAtConnect = loadConfig();
      _hostDisplayName = hCfgAtConnect.hostName || 'Host';
      broadcast(JSON.stringify({ type: "host-connected", hostName: _hostDisplayName, hostRegion }));
      broadcast(JSON.stringify({ type: 'tournament-mode', enabled: !!hCfgAtConnect.tournamentMode }));
      inputDriver.send({ type: 'tournament-mode', enabled: !!hCfgAtConnect.tournamentMode });
      _tournamentMode = !!hCfgAtConnect.tournamentMode;

      // Start audio routing as soon as the host session opens (unless only a virtual display with forwardAudio=false is active)
      const activeVdsOnHost = virtualDisplayMgr.list().filter((d) => d.active);
      const skipVdAudio = activeVdsOnHost.length > 0 && activeVdsOnHost.every((d) => !d.forwardAudio);
      if (_audioWorker && !skipVdAudio) _audioWorker.postMessage({ type: 'route', processName: null });
      viewers.forEach((_, id) => hostWS.send(JSON.stringify({ type: "viewer-joined", viewerId: id, name: viewerNames.get(id) || id, supportsWebCodecs: viewerWcSupport.get(id) !== false, modalities: viewerModalities.get(id) || ['input', 'video', 'audio'] })));

      if (tunnelUrl) ws.send(JSON.stringify({ type: "tunnel-url", url: tunnelUrl }));

      ws.on("message", (raw, isBinary) => {
        if (isBinary) {
          if (raw[0] === 0x80) { // Binary Input from Host
            const vidLen = raw[1];
            const viewerId = raw.toString('utf8', 2, 2 + vidLen);
            const payload = raw.subarray(2 + vidLen);

            const padIndex = payload[1];
            const padId = viewerId + '_' + padIndex;
            const perms = inputPerms.get(padId) || inputPerms.get(viewerId + '_0') || { gp: true, kb: false };
            if (!perms.gp) return; // Dropped by perms

            if (inputDriver.sendBinary) inputDriver.sendBinary(viewerId, payload);
            return;
          }

          // Tunnel WebCodecs binary frames from Host -> Node.js Server -> Viewers
          viewers.forEach((vws, vid) => {
            const httpRes = viewerWcHttpStreams.get(vid);
            if (httpRes && !httpRes.writableEnded) {
              const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
              const isKey = buf.length > 0 && buf[0] === 1;
              if (!isKey && httpRes.writableLength > 262144) {
                return;
              }
              const hdr = Buffer.allocUnsafe(4);
              hdr.writeUInt32BE(buf.length, 0);
              try {
                httpRes.write(hdr);
                httpRes.write(buf);
              } catch (_) {
                viewerWcHttpStreams.delete(vid);
              }
              return;
            }
            if (vws && vws.readyState === 1) vws.send(raw);
          });
          return;
        }

        try {
          let msg = JSON.parse(raw);

          if (msg.type === "webcodecs-config") {
            _lastWcConfig = raw.toString();
            broadcast(_lastWcConfig);
            return;
          }

          // ── OS-LEVEL AUDIO FALLBACK COMMANDS ──
          if (msg.type === "start-audio-fallback") {
            if (audioProc) {
              audioProc.kill();
              audioProc = null;
            }

            // Windows has no pactl/PipeWire — audio_driver.py cannot run there.
            // Use the WASAPI loopback sidecar (Rust) instead. Falls back to
            // the dev-build target/ path when running from source rather than
            // a packaged release build.
            if (process.platform === "win32") {
              console.log("  [host] Engaging Windows WASAPI Loopback Audio Fallback...");
              const base = __dirname.includes('app.asar')
                ? path.join(process.resourcesPath, 'app.asar.unpacked', 'src', 'sidecar', 'audio', 'rust_windows_audio')
                : path.join(__dirname, '..', 'sidecar', 'audio', 'rust_windows_audio');
              const releaseBin = path.join(base, 'target', 'release', 'windows_audio_loopback.exe');
              const audioBin = fs.existsSync(releaseBin)
                ? releaseBin
                : path.join(base, 'windows_audio_loopback.exe'); // packaged/CI artifact location

              if (!fs.existsSync(audioBin)) {
                console.error("  [host] windows_audio_loopback.exe not found at", audioBin);
                return;
              }

              audioProc = spawn(audioBin, [], { stdio: ['ignore', 'pipe', 'inherit'] });
              audioProc.on('error', (e) => console.error("  [host] Windows audio sidecar failed to start:", e.message));

              audioProc.stdout.on('data', (chunk) => {
                viewers.forEach(v => {
                  if (v.readyState === WebSocket.OPEN) v.send(chunk);
                });
              });
              return;
            }

            console.log("  [host] Engaging Python OS-Level Audio Fallback...");
            const audioScript = path.join(__dirname, "..", "sidecar", "audio", "audio_driver.py");

            // FIX: Added "-u" to bypass buffer lock, and "inherit" to expose Python crashes!
            audioProc = spawn("python3", ["-u", audioScript], { stdio: ['ignore', 'pipe', 'inherit'] });

            audioProc.stdout.on('data', (chunk) => {
              viewers.forEach(v => {
                if (v.readyState === WebSocket.OPEN) v.send(chunk);
              });
            });
            return;
          }

          if (msg.type === "stop-audio-fallback") {
            if (audioProc) {
              audioProc.kill();
              audioProc = null;
            }
            return;
          }

          if (msg.type === "host-region" && msg.region) {
            hostRegion = String(msg.region).toLowerCase().slice(0, 2);
            return;
          }

          if (msg.type === "request-offer" && msg.viewerId) {
            if (_diagOn) console.log('[diag] re-offer requested');
            if (hostWS && hostWS.readyState === 1) {
              // Pass through the viewer's reason + PC state so the host can
              // tell a dead-viewer retry (rebuild) from a mid-flight duplicate
              // (ignore) instead of murdering connecting PCs.
              hostWS.send(JSON.stringify({ type: "viewer-joined", viewerId: msg.viewerId, name: viewerNames.get(msg.viewerId) || msg.viewerId, reoffer: true, reason: msg.reason || null, viewerPcState: msg.pcState || null, supportsWebCodecs: viewerWcSupport.get(msg.viewerId) !== false, modalities: viewerModalities.get(msg.viewerId) || ['input', 'video', 'audio'] }));
            }
            // GStreamer native path: the browser host ignores re-offers (its
            // comment says the daemon owns signaling), so a retrying viewer
            // would wait forever. Replay the cached native offer + ICE
            // directly — same as the join path below. Fresh viewer PC +
            // re-gathering is exactly what unsticks NAT warmup.
            // Guarded on active method: a stale cached offer from an earlier
            // GStreamer session must never leak into a WebCodecs session.
            let _gstActiveNow = false;
            try { _gstActiveNow = captureManager.getStatus().method === 'gstreamer_webrtc'; } catch (_) {}
            if (_gstOfferStr && _gstActiveNow) {
              const vws = viewers.get(msg.viewerId);
              if (vws && vws.readyState === 1) {
                if (_diagOn) console.log('[diag] replaying cached native offer+ICE (retry)');
                try {
                  vws.send(JSON.stringify({ type: 'host-stream-ready' }));
                  vws.send(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: _gstOfferStr } }));
                  for (const c of _gstIceCandidates) {
                    vws.send(JSON.stringify({ type: 'ice-host', candidate: c }));
                  }
                } catch (_) {}
              }
            }
            return;
          }

          // ── STANDARD SIGNALING ──
          if ((msg.type === "offer" || msg.type === "ice-host" || msg.type === "answer") && msg._viewerId) {
            if (_diagOn && (msg.type === "offer" || msg.type === "answer")) console.log(`[diag] relay ${msg.type} signal`);
            const vws = viewers.get(msg._viewerId);
            if (vws && vws.readyState === 1) {
              vws.send(JSON.stringify(msg));
            } else if (vws === null && hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify(msg));
            }
            return;
          }

          // ── VOICE COMMANDS ────────────────────────────────────────────────
          // Individual viewer: relay to that specific viewer
          if (msg.type === "host-voice-cmd" && msg.targetViewerId) {
            const realId = msg.targetViewerId.split('_')[0];
            const targetWs = viewers.get(realId);
            if (targetWs && targetWs.readyState === 1) {
              targetWs.send(JSON.stringify(msg));
            } else if (targetWs === null && hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify(msg));
            }
            return;
          }
          // Broadcast: relay mute/unmute to every connected viewer
          if (msg.type === "host-voice-broadcast" && msg.action) {
            viewers.forEach((vws, id) => {
              if (vws && vws.readyState === 1) {
                vws.send(JSON.stringify({ type: "host-voice-cmd", action: msg.action, targetViewerId: id }));
              } else if (vws === null && hostWS && hostWS.readyState === 1) {
                hostWS.send(JSON.stringify({ type: "host-voice-cmd", action: msg.action, targetViewerId: id }));
              }
            });
            return;
          }
          if (msg.type === "force-reload") {
            const target = viewers.get(msg.viewerId);
            if (target && target.readyState === 1) {
              target.send(JSON.stringify(msg));
            }
            return;
          }
          // ─────────────────────────────────────────────────────────────────

          if (msg.type === "kick-viewer") {
            const realId = msg.viewerId.split('_')[0];
            const targetWs = viewers.get(realId);

            viewers.delete(realId);
            viewerNames.delete(realId);
            inputPerms.delete(realId);

            if (targetWs) {
              try { targetWs.send(JSON.stringify({ type: "pin-rejected", reason: "kicked" })); } catch { }
              targetWs.close(4003, "KICKED");
              console.log('[host] Kicked local viewer');
            } else if (hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({ type: "pin-rejected", reason: "kicked", targetViewerId: realId }));
              console.log('[host] Kicked VPS viewer');
            }

            broadcastRoster();
            return;
          }

          if (msg.type === "report-viewer") {
            const realId = msg.viewerId.split('_')[0];
            const name = viewerNames.get(realId) || realId;
            const anonHash = msg.anonHash || null;
            console.log('[host] Report received for viewer');
            if (anonHash) {
              const list = reports.get(anonHash) || [];
              list.push({ timestamp: Date.now(), sessionId: msg.sessionId || '?' });
              reports.set(anonHash, list);
              console.log(`[host] Viewer report added (${list.length} total reports)`);
            }
            // Track per-session report count for auto-warning/shutdown
            if (msg.sessionId && msg.tunnelUrl) {
              // Whitelist check — skip report escalation for whitelisted hosts
              if (whitelistedIps.has(hostAnonHash)) {
                console.log('[report] Host is whitelisted — skipping report escalation');
                return;
              }
              const key = `session:${msg.sessionId}`;
              const list = reports.get(key) || [];
              list.push({ timestamp: Date.now(), anonHash, viewerId: realId });
              reports.set(key, list);
              const count = list.length;
              console.log(`[report] Session report count: ${count}`);

              // Relay report count to arcade worker for delisting
              const arcadeApi = (cfg.arcadeUrl || 'https://nearcade.cutefame.net') + '/api/arcade/report';
              fetch(arcadeApi, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  sessionId: msg.sessionId,
                  tunnelUrl: msg.tunnelUrl,
                  hostName: _hostDisplayName || '',
                  reportCount: count
                })
              }).catch(() => {});

              if (count >= 5 && hostWS && hostWS.readyState === 1) {
                // Force shutdown
                hostWS.send(JSON.stringify({ type: 'hoststream-shutdown', reason: 'reported', reportCount: count }));
                console.log(`[report] Session FORCE SHUTDOWN (${count} reports)`);
                setTimeout(() => {
                  if (hostWS) { try { hostWS.close(4006, 'REPORTED'); } catch(_){} }
                }, 5000);
              } else if (count >= 3 && hostWS && hostWS.readyState === 1) {
                // Warning
                hostWS.send(JSON.stringify({ type: 'hoststream-warning', reason: 'reported', reportCount: count }));
                console.log(`[report] Session WARNING issued (${count} reports)`);
              }
            }
            return;
          }

          if (msg.type === "set-pin") { 
            pinEnabled = !!msg.enabled; 
            if (hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({ type: "set-pin", enabled: pinEnabled }));
            }
            return; 
          }

          if (msg.type === "set-input") {
            const cur = inputPerms.get(msg.viewerId) || { gp: true, kb: false, slot: null, mode: 'gamepad' };
            inputPerms.set(msg.viewerId, { ...cur, gp: !!msg.gp, kb: !!msg.kb });
            const realId = msg.viewerId.split('_')[0];
            const vws = viewers.get(realId);
            if (vws && vws.readyState === 1 && msg.viewerId.endsWith('_0')) {
              vws.send(JSON.stringify({ type: "input-state", gp: !!msg.gp, kb: !!msg.kb }));
            }
            broadcastRoster();
            return;
          }

          if (msg.type === "assign-slot") {
            const cur = inputPerms.get(msg.viewerId) || { gp: true, kb: false, slot: null };
            inputPerms.set(msg.viewerId, { ...cur, slot: msg.slot });
            const realId = msg.viewerId.split('_')[0];
            const vws = viewers.get(realId);
            if (vws && vws.readyState === 1 && msg.viewerId.endsWith('_0')) {
              vws.send(JSON.stringify({ type: "slot-assigned", slot: msg.slot }));
            }
            broadcastRoster();
            return;
          }

          if (msg.type === "bind-evdev") {
            console.log('[host] Binding viewer to evdev window target');
            // Send to Python input driver
            toUinput(msg);
            return;
          }

          if (msg.type === "chat") {
            const text = String(msg.msg || '');
            const urlRegex = /\b(?:https?:\/\/|www\.)[^\s]+\b/i;
            const hasUrl = urlRegex.test(text);
            const anonHash = hashIp(req.socket.remoteAddress || 'unknown');
            if (hasUrl) {
              const state = urlSpam.get(anonHash) || { count: 0, lockedUntil: 0 };
              state.count += 1;
              if (state.count > 3) {
                state.lockedUntil = Date.now() + 2 * 60 * 1000;
                urlSpam.set(anonHash, state);
                console.log(`[viewer] ${id} kicked for URL spam (count=${state.count})`);
                if (hostWS && hostWS.readyState === 1) {
                  hostWS.send(JSON.stringify({ type: "viewer-kicked", viewerId: id, name: viewerNames.get(id) || id, reason: "URL spam" }));
                }
                try { ws.send(JSON.stringify({ type: "session-blocked", reason: "url-spam-timeout" })); } catch { }
                ws.close(4003, "URL_SPAM_TIMEOUT");
                return;
              }
              urlSpam.set(anonHash, state);
              // Hide URLs from other viewers. Only the host dashboard sees that a URL was blocked.
              if (hostWS && hostWS.readyState === 1) {
                hostWS.send(JSON.stringify({ type: "chat", from: viewerNames.get(id) || msg.from || 'Guest', msg: '[URL hidden]', viewerId: id, urlHidden: true }));
              }
              try { ws.send(JSON.stringify({ type: "chat", from: "System", msg: "URLs are not shared in lobby chat. Your message was hidden from other viewers." })); } catch { }
              return;
            }
            const payload = JSON.stringify(msg);
            viewers.forEach((vws) => {
              if (vws && vws.readyState === 1 && vws !== ws) {
                vws.send(payload);
              }
            });
            if (hostWS && hostWS.readyState === 1) {
              hostWS.send(payload);
            }
            return;
          }

          // FIX 1: Catch the direct profile change from the UI and send to Python
          if (msg.type === "set-ctrl-type") {
            global.currentCtrlType = msg.ctrlType;
            toUinput(msg);
            return;
          }

          if (msg.type === "ctrl-settings") {
            toUinput({ type: 'set_force_xboxone', value: !!msg.forceXboxOne });
            toUinput({ type: 'set_enable_dualshock', value: !!msg.enableDualShock });
            toUinput({ type: 'set_enable_motion', value: !!msg.enableMotion });
            toUinput({ type: 'ctrl-settings-hybrid', enabled: !!msg.hybridInput });

            // Save global states
            global.currentCtrlType = msg.ctrlType || 'xbox360';
            global.hybridInputActive = msg.hybridInput;
            global.touchLayout = msg.touchLayout || 'default';
            global.enableMotion = !!msg.enableMotion;
            global.expDevices = msg.expDevices || [];

            // Kill any experimental sidecars (e.g. guitar) that were just disabled.
            // This prevents stale uinput devices from ghosting the roster.
            experimentalDriver.syncEnabled(global.expDevices);

            // Update the orchestrator's global default FIRST (no viewerId = set global default),
            // then update each connected viewer's per-viewer entry.
            toUinput({ type: 'set-ctrl-type', viewerId: null, ctrlType: global.currentCtrlType });
            viewers.forEach((_, vid) => {
              toUinput({ type: 'set-ctrl-type', viewerId: vid, ctrlType: global.currentCtrlType });
            });

            // Broadcast to viewers so they update their touch layout
            broadcast(JSON.stringify({ type: 'ctrl-settings', touchLayout: global.touchLayout, enableMotion: global.enableMotion, expDevices: global.expDevices }));

            console.log("[host] ctrl-settings: forceXboxOne=%s enableDualShock=%s enableMotion=%s hybrid=%s ctrlType=%s touchLayout=%s",
              !!msg.forceXboxOne, !!msg.enableDualShock, !!msg.enableMotion, !!msg.hybridInput, global.currentCtrlType, global.touchLayout);
            return;
          }

          if (msg.type === "panic_toggle") {
            toUinput({ type: 'panic_toggle', enabled: !!msg.enabled });
            console.log("[host] KBM Panic Mode: %s", !!msg.enabled ? "ACTIVATED" : "Released");
            return;
          }

          // Auto-map: host notifies which window is focused → uinput picks preset from CSV
          if (msg.type === "window-focus") {
            toUinput({ type: "window-focus", title: msg.title });
            return;
          }
          if (msg.type === "set-input-mode") {
            const modeMap = {
              gamepad: { gp: true, kb: false },
              kbm: { gp: false, kb: true },
              kbm_emulated: { gp: true, kb: true },
              experimental: { gp: true, kb: true },
              disabled: { gp: false, kb: false }
            };
            const perms = modeMap[msg.mode] || { gp: true, kb: false };
            const cur = inputPerms.get(msg.viewerId) || { gp: true, kb: false, slot: null, mode: 'gamepad' };
            inputPerms.set(msg.viewerId, { ...cur, ...perms, mode: msg.mode });

            const realId = msg.viewerId.split('_')[0];
            const vws = viewers.get(realId);
            if (vws && vws.readyState === 1) {
              vws.send(JSON.stringify({ type: "input-state", gp: perms.gp, kb: perms.kb, mode: msg.mode }));
            } else if (vws === null && hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({ type: "input-state", gp: perms.gp, kb: perms.kb, mode: msg.mode, targetViewerId: realId }));
            }
            toUinput({ type: 'set-input-mode', viewerId: msg.viewerId, mode: msg.mode });
            broadcastRoster();
            return;
          }

          if (msg.type === "toggle-slot-lock") {
            const realId = msg.viewerId.split('_')[0];
            const cur = inputPerms.get(realId) || { gp: true, kb: false, slot: null };
            inputPerms.set(realId, { ...cur, locked: !!msg.locked });
            broadcastRoster();
            return;
          }

          if (msg.type === "set-viewer-slot") {
            const cur = inputPerms.get(msg.viewerId) || { gp: true, kb: false, slot: null };
            const requestedSlot = msg.slot === '-1' || msg.slot == null ? null : parseInt(msg.slot);
            inputPerms.set(msg.viewerId, { ...cur, slot: requestedSlot });
            broadcastRoster();
            toUinput({ type: 'force-slot', pad_id: msg.viewerId, slot: requestedSlot });
            return;
          }

          if (msg.type === "regen-pin") {
            if (!sessionPassword) {
              PIN = makePin();
              console.log("[host] PIN regenerated: ****");
            }
            if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "regen-pin", pin: PIN }));
            return;
          }

          if (msg.type === "stream-thumbnail") {
            lastStreamThumbnail = msg.thumbnail || null;
            if (msg.roomCode) currentRoomCode = msg.roomCode;
            return;
          }

          if (msg.type === "p2p-room-code") {
            currentRoomCode = msg.roomCode || null;
            return;
          }

          if (msg.type === "host-stream-ready") {
            hostStreaming = true;
            hostStreamTitle = msg.title || "";
          }
          if (msg.type === "host-stream-stopped") {
            hostStreaming = false;
            hostStreamTitle = "";
            lastStreamThumbnail = null;
            currentRoomCode = null;
            for (const [id, s] of arcadeSessions) {
              arcadeSessions.delete(id);
              broadcastToArcade({ type: 'arcade-session-stopped', id });
            }
            if (sessionPassword && PIN !== sessionPassword) {
              PIN = sessionPassword;
              if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "regen-pin", pin: PIN }));
            }
          }

          // ── VPS viewer registration ───────────────────────────────────────
          // When a viewer connects via the Rust SFU router, host.js forwards
          // synthetic join/leave messages so the server can manage the roster,
          // input permissions, and controller slots without a direct viewer WS.
          if (msg.type === 'vps-viewer-join') {
            const id = String(msg.viewerId || '').slice(0, 64);
            if (!id) return;
            if (!viewers.has(id)) {
              viewers.set(id, null);
              viewerNames.set(id, String(msg.name || id).slice(0, 48));
              const cfg = loadConfig();
              const isArcadeKbmGp = process.argv.includes('--arcade-worker') && cfg.autoHostControllerAndKbm !== false;
              const defaultMode = isArcadeKbmGp ? 'kbm_emulated' : (cfg.defaultInputMode || 'gamepad');
              const padId = id + '_0';
              inputPerms.set(padId, {
                gp: defaultMode !== 'kbm',
                kb: defaultMode !== 'gamepad',
                slot: null,
                mode: defaultMode,
              });
              toUinput({ type: 'set-ctrl-type', viewerId: padId, ctrlType: global.currentCtrlType || 'xbox360' });
              if (hostWS && hostWS.readyState === 1) {
                hostWS.send(JSON.stringify({
                  type: 'viewer-joined',
                  viewerId: id,
                  name: viewerNames.get(id),
                  viewerRegion: msg.viewerRegion || null,
                  isDesktopApp: !!msg.isDesktopApp,
                  supportsWebCodecs: viewerWcSupport.get(id) !== false,
                  modalities: viewerModalities.get(id) || ['input', 'video', 'audio']
                }));
              }
              broadcastRoster();
              console.log('[VPS] Viewer joined');
            }
            return;
          }

          if (msg.type === 'vps-viewer-leave') {
            const id = String(msg.viewerId || '').slice(0, 64);
            if (!id || !viewers.has(id)) return;
            viewers.delete(id);
            viewerNames.delete(id);
            toUinput({ type: 'flush_neutral', viewer_id: id });
            toUinput({ type: 'disconnect_viewer', viewer_id: id });
            toUinput({ type: 'disconnect_viewer', viewer_id: id + '_0' });
            toUinput({ type: 'disconnect_viewer', viewer_id: id + '_99' });
            inputPerms.delete(id);
            inputPerms.delete(id + '_0');
            inputPerms.delete(id + '_99');
            if (hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({ type: 'viewer-left', viewerId: id }));
            }
            broadcastRoster();
            console.log('[VPS] Viewer left');
            return;
          }

          // ── VPS viewer input ──────────────────────────────────────────────
          // Gamepad/KBM packets stamped with viewerId by host.js VPS bridge.
          // Route directly to the uinput driver — same path as local viewers.
          // IMPORTANT: viewerId here is the full Rust UUID (e.g. "f4a38b29-9dee-...")
          // inputPerms is keyed by "UUID_padIndex" — do NOT split on '_' or you lose the UUID.
          if ((msg.type === 'gamepad' || msg.type === 'keyboard' || msg.type === 'kbm' || msg.type === 'gpid') && msg.viewerId) {

            if (msg.type === 'gamepad') {
              // Add simple debug logging to see if VPS inputs even reach this point
              console.log('[DEBUG VPS-GP] Arrived');
            }

            // Use the full UUID as canonical viewer id
            const id = String(msg.viewerId);
            const padIdx = (msg.type === 'gpid' ? (msg.padIndex || 0) : (msg.padIndex || 0));
            const padId = id + '_' + padIdx;

            if (msg.type === 'gpid') {
              const pads = viewerGamepads.get(id) || new Set();
              if (!pads.has(padIdx)) {
                pads.add(padIdx);
                viewerGamepads.set(id, pads);
                msg.pad_id = padId;
                msg.viewer_id = id;
                if (!inputPerms.has(padId)) inputPerms.set(padId, { gp: true, kb: false, slot: null, mode: 'gamepad' });
                if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "viewer-gpid", viewerId: id, id: msg.id }));
                toUinput(msg);
                broadcastRoster();
              }
              return;
            }

            if (msg.type === 'keyboard') msg.type = 'kbm';

            // Always stamp with server-canonical padId so it matches inputPerms
            msg.pad_id = padId;
            msg.viewer_id = id;
            msg.viewerId = id;

            const perms = inputPerms.get(padId) || inputPerms.get(id + '_0') || { gp: true, kb: false };

            if (msg.type === 'kbm') {
              console.log('[DEBUG KBM] (/ws/host) input event received');
            }

            if (msg.type === 'gamepad') {
              if (!perms.gp) {
                console.log('[DEBUG VPS-GP] DROPPED: perms.gp is false');
                return;
              }
              const norm = normalizeGamepadMsg(msg);
              if (!norm) {
                console.log(`[DEBUG VPS-GP] DROPPED: normalizeGamepadMsg returned null`);
                return; // validator rejected it
              }
              inputDriver.send(norm);
              return;
            }
            if (msg.type === 'kbm' && !perms.kb) {
              console.log(`[DEBUG KBM] Dropped in /ws/host due to perms.kb=false`);
              return;
            }
            if (msg.type === 'kbm') console.log(`[DEBUG KBM] Sending to InputOrchestrator!`);
            inputDriver.send(msg);
            return;
          }

          const expTypes = ['tablet', 'hotas', 'guitar', 'balanceboard', 'eyetracking', 'lightgun', 'adaptive', 'android', 'android-config', 'adaptive-config', 'config', 'host_delay', 'virtualmic'];
          if (expTypes.includes(msg.type)) {
            experimentalDriver.send(msg);
            return;
          }

          if (msg.type === 'chat') msg.isHost = true;
          broadcast(JSON.stringify(msg));

        } catch (err) {
          console.error("[host] Message parsing error:", err.message);
        }
      });

      ws.on("close", () => {
        if (hostWS !== ws) return;
        console.log("[host] disconnected");
        hostWS = null;
        hostStreaming = false;
        lastStreamThumbnail = null;
        currentRoomCode = null;
        for (const [id] of arcadeSessions) {
          arcadeSessions.delete(id);
          broadcastToArcade({ type: 'arcade-session-stopped', id });
        }
        broadcast(JSON.stringify({ type: "host-disconnected" }));
        // Clear experimental devices and terminate sidecars to prevent ghosting before next session's ctrl-settings arrive
        global.expDevices = [];
        experimentalDriver.destroy();
        // Stop routing daemon — no session active, audio should return to normal
        if (_audioWorker) _audioWorker.postMessage({ type: 'route-stop' });
      });

      // ── VIEWER ───────────────────────────────────────────────────────────────
    } else if (wsPath === "/ws/viewer") {
      try { if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true); } catch (_) {}
      const clientIp = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
      const hasTunnelHeader = !!req.headers['cf-connecting-ip'] || !!req.headers['x-forwarded-for'];;
      const requirePin = shouldRequirePin(clientIp, hasTunnelHeader);
      const anonHash = hashIp(clientIp);
      const spamState = urlSpam.get(anonHash) || { count: 0, lockedUntil: 0 };

      if (spamState.lockedUntil && Date.now() < spamState.lockedUntil) {
        try { ws.send(JSON.stringify({ type: "session-blocked", reason: "url-spam-timeout" })); } catch { }
        ws.close(4005, "URL_SPAM_TIMEOUT");
        console.log(`[viewer] rejected — URL spam timeout for ${clientIp}`);
        return;
      }

      // Temporary ban check
      const ban = bannedIps.get(anonHash);
      if (ban && Date.now() < ban.expiresAt) {
        try { ws.send(JSON.stringify({ type: "session-blocked", reason: "banned", banExpiresAt: ban.expiresAt })); } catch { }
        ws.close(4006, "BANNED");
        console.log(`[viewer] rejected — temporarily banned for ${ban.reason || 'reported'} (expires ${new Date(ban.expiresAt).toLocaleTimeString()})`);
        return;
      }

      const url = new URL("http://localhost" + req.url);
      const companionToken = url.searchParams.get('deviceToken') || '';
      const pairedCompanion = companionToken ? authenticateCompanionToken(companionToken) : null;

      if (pairedCompanion) {
        console.log(`[viewer] paired companion "${pairedCompanion.name}" (${pairedCompanion.deviceId}) bypassing PIN/password gate`);
      } else if (pinEnabled && requirePin) {
        if (global.obsDirectEnabled && url.searchParams.get('obs') === 'true') {
          console.log(`[viewer] bypassing PIN check due to OBS Direct Mode`);
        } else {
          const attempt = pinAttempts.get(anonHash) || { count: 0, lockedUntil: 0 };
          if (Date.now() < attempt.lockedUntil) {
            try { ws.send(JSON.stringify({ type: "pin-rejected", reason: "rate-limited" })); } catch { }
            ws.close(4001, "PIN_RATE_LIMITED");
            console.log(`[viewer] rejected — an anonymous user is rate-limited`);
            return;
          }
          if (pin !== PIN) {
            attempt.count++;
            if (attempt.count >= 6) {
              attempt.lockedUntil = Date.now() + 2 * 60 * 1000;
              console.log(`[viewer] anonymous user locked out for 2 minutes (PIN brute-force)`);
            }
            pinAttempts.set(anonHash, attempt);
            try { ws.send(JSON.stringify({ type: "pin-rejected" })); } catch { }
            ws.close(4002, "PIN_REJECTED");
            console.log("[viewer] rejected — wrong PIN");
            return;
          }
          pinAttempts.delete(anonHash);
        }
      } else {
        console.log(`[viewer] anonymous user (requirePin=${requirePin}) bypassing PIN check`);
      }

      // Only run when there is NO active pin gate, BUT only if pin is actually enabled.
      // If the user explicitly disabled the PIN in the UI (pinEnabled = false),
      // they intend for the stream to be fully open, so we must also bypass the persistent session password.
      if (!pairedCompanion && pinEnabled && sessionPassword && !requirePin) {
        const provided = url.searchParams.get('password') || url.searchParams.get('pin') || '';
        if (provided !== sessionPassword) {
          try { ws.send(JSON.stringify({ type: 'session-password-required', reason: 'Session password incorrect.' })); } catch { }
          ws.close(4004, "SESSION_PASSWORD_REJECTED");
          console.log(`[viewer] rejected — wrong session password (non-PIN path) from ${clientIp}`);
          return;
        }
      }
      // ─────────────────────────────────────────────────────────────────────

      // ── Client Verification (Heuristics, Turnstile, Crypto) ───────────────
      const challengeNonce = crypto.randomUUID();
      let isAuthenticClient = false;
      const authTimeout = setTimeout(() => {
        if (!isAuthenticClient && ws.readyState === 1) {
          console.log(`[viewer] rejected — failed to complete authentication handshake`);
          ws.close(4008, "AUTH_TIMEOUT");
        }
      }, 8000);
      
      ws.send(JSON.stringify({ type: 'auth-challenge', nonce: challengeNonce }));
      // ─────────────────────────────────────────────────────────────────────

      // Messages the viewer sends before completing the auth handshake (typically
      // the onopen 'join') are buffered and replayed instantly on success, so the
      // host offer is delivered without waiting for an extra your-id roundtrip.
      const pendingAuthMsgs = [];
      let _joinHandled = false;

      let id = "v" + crypto.randomUUID().slice(0, 8);
      const defaultName = "Guest" + crypto.randomInt(1000, 10000);

      // ── Arcade viewer cap ─────────────────────────────────────────────────
      // If an arcade session is active and has a maxPlayers limit, reject
      // viewers beyond that count before they are added to the viewers map.
      if (arcadeSessions.size > 0) {
        const sess = [...arcadeSessions.values()][0];
        if (sess && sess.maxPlayers && viewers.size >= sess.maxPlayers) {
          console.log(`[viewer] ${id} rejected — arcade session full (${viewers.size}/${sess.maxPlayers})`);
          ws.send(JSON.stringify({
            type: 'session-full',
            max: sess.maxPlayers,
            reason: `This session is full (${sess.maxPlayers} players max).`,
          }));
          ws.close();
          return;
        }
      }
      // ─────────────────────────────────────────────────────────────────────

      // NOTE: viewer is NOT added to the viewers map until auth completes.
      // your-id and input-state are sent inside the auth success block below.

      ws.on("message", async raw => {
        // Drop all inputs if the client hasn't completed the auth handshake
        if (!isAuthenticClient) {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === "auth-response") {
              const cryptoLib = require('crypto');
              const expected = cryptoLib.createHash('sha256').update(challengeNonce + "nearcade_client_v3").digest('hex');
              
              const isLanIp = clientIp.includes('192.168.') || clientIp.includes('10.') || clientIp.includes('100.') || clientIp.match(/^172\.(1[6-9]|2[0-9]|3[0-1])\./) || clientIp.includes('127.0.0.1') || clientIp === '::1' || clientIp.includes('::ffff:192.168.') || clientIp.includes('::ffff:10.') || clientIp.includes('::ffff:100.') || clientIp.includes('::ffff:127.0.0.1');

              if (msg.hash !== expected) {
                if (isLanIp && msg.hash === "LAN_INSECURE_BYPASS") {
                  console.log(`[viewer] accepted LAN insecure bypass from ${clientIp}`);
                } else {
                  console.log(`[viewer] rejected — crypto challenge failed`);
                  ws.close(4008, "CRYPTO_FAILED");
                  return;
                }
              }
              
              // Behavioral Heuristics Check (Option 3)
              const requireHumanHeuristics = (typeof appConfig !== 'undefined' && appConfig.requireHumanHeuristics)
                || process.env.REQUIRE_HUMAN_HEURISTICS === 'true';
              if (requireHumanHeuristics && !msg.human) {
                console.log(`[viewer] rejected — failed behavioral heuristics (no interaction detected)`);
                ws.close(4009, "BOT_DETECTED");
                return;
              }
              
              // Cloudflare Turnstile Check (Option 1)
              const turnstileSecret = (typeof appConfig !== 'undefined' && appConfig.turnstileSecret)
                || process.env.TURNSTILE_SECRET || '';
              if (turnstileSecret) {
                if (!msg.turnstileToken) {
                  ws.close(4010, "TURNSTILE_REQUIRED");
                  return;
                }
                try {
                  const formData = new URLSearchParams();
                  formData.append('secret', turnstileSecret);
                  formData.append('response', msg.turnstileToken);
                  formData.append('remoteip', clientIp);
                  
                  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
                    method: 'POST',
                    body: formData
                  });
                  const outcome = await res.json();
                  if (!outcome.success) {
                    console.log(`[viewer] rejected — Turnstile verification failed`);
                    ws.close(4010, "TURNSTILE_FAILED");
                    return;
                  }
                } catch (e) {
                  console.error('[viewer] Turnstile API error:', e.message);
                }
              }

              isAuthenticClient = true;
              clearTimeout(authTimeout);

              // ── Viewer is now authenticated — initialize them fully ────────
              viewers.set(id, ws);
              viewerNames.set(id, defaultName);

              const isArcadeKbmGp = process.argv.includes('--arcade-worker') && loadConfig().autoHostControllerAndKbm !== false;
              const compBoundDisp = (pairedCompanion && pairedCompanion.boundDisplayId) ? virtualDisplayMgr.get(pairedCompanion.boundDisplayId) : null;
              const allowCompanionMouse = !!pairedCompanion && (!compBoundDisp || compBoundDisp.allowInput !== false);
              const startKb = !!global.hybridInputActive || isArcadeKbmGp || allowCompanionMouse;
              inputPerms.set(id + '_0', { gp: true, kb: startKb, mouse: allowCompanionMouse, slot: null, mode: isArcadeKbmGp ? 'kbm_emulated' : undefined });

              console.log("[viewer]", id, "(" + defaultName + ") authenticated (" + viewers.size + " total)");

              // Tell Python the ctrl type and mode for this viewer
              toUinput({ type: 'set-ctrl-type', viewerId: id, ctrlType: global.currentCtrlType || 'xbox360' });
              if (global.hybridInputActive) {
                toUinput({ type: 'set-input-mode', viewerId: id + '_0', mode: 'hybrid' });
              }

              // Now send your-id so the viewer knows its assigned ID.
              const vToken = require('crypto').randomBytes(16).toString('hex');
              viewerTokens.set(id, vToken);
              ws.send(JSON.stringify({ type: "your-id", viewerId: id, name: defaultName, inputToken: vToken, allowDesktopMouse: allowCompanionMouse }));
              ws.send(JSON.stringify({ type: "input-state", gp: true, kb: startKb, allowDesktopMouse: allowCompanionMouse, mode: startKb ? 'hybrid' : 'gamepad' }));

              // Replay messages buffered during the auth handshake (the onopen
              // 'join') so the host offer is sent immediately — no extra
              // your-id -> re-join roundtrip, which delayed every connection.
              if (pendingAuthMsgs.length) {
                console.log(`[viewer] ${id} replaying ${pendingAuthMsgs.length} buffered pre-auth message(s)`);
                const toReplay = pendingAuthMsgs.splice(0);
                for (const m of toReplay) {
                  try { ws.emit('message', m); } catch (_) { }
                }
              }
              return;
            }
            // Buffer non-auth messages (e.g. the onopen 'join' and 'gpid') so
            // they can be replayed instantly once auth succeeds — avoids an
            // extra your-id -> re-join roundtrip that delays every connection.
            if (pendingAuthMsgs.length < 50) pendingAuthMsgs.push(raw);
          } catch (_) { }
          return; // Ignore all other messages until authenticated
        }

        // ── Binary gamepad → wrap & forward to host ──────────────────
        if (Buffer.isBuffer(raw) && raw[0] === 0x01) {
          if (hostWS && hostWS.readyState === 1) {
            const vidBytes = Buffer.from(id, 'utf8');
            const outBuf = Buffer.alloc(2 + vidBytes.length + raw.length);
            outBuf[0] = 0x80;
            outBuf[1] = vidBytes.length;
            vidBytes.copy(outBuf, 2);
            raw.copy(outBuf, 2 + vidBytes.length);
            hostWS.send(outBuf);
          }
          return;
        }
        try {
          const msg = JSON.parse(raw);

          // ── NAME HANDSHAKE: viewer sends { type:'join', name, viewerId, pin } ──
          // This is the first message from the viewer after ws.onopen.
          // We update the name here, then fire viewer-joined to the host.
          if (msg.type === "join") {
            if (_joinHandled) {
              const updatedName = sanitize(String(msg.name || '')).slice(0, 20);
              if (updatedName && updatedName !== viewerNames.get(id)) {
                viewerNames.set(id, updatedName);
                if (hostWS && hostWS.readyState === 1) {
                  hostWS.send(JSON.stringify({ type: "viewer-renamed", viewerId: id, name: updatedName }));
                }
                broadcastRoster();
              }
              return;
            }
            _joinHandled = true;
            let joinName = sanitize(String(msg.name || '')).slice(0, 20) || defaultName;
            viewerNames.set(id, joinName);
            const viewerColor = msg.color || '';
            const viewerAvatar = msg.avatar || '';
            const viewerPlatform = msg.platform || '';
            if (viewerColor) viewerColors.set(id, viewerColor);
            if (viewerAvatar) viewerAvatars.set(id, viewerAvatar);
            if (viewerPlatform) viewerPlatforms.set(id, viewerPlatform);
            viewerWcSupport.set(id, typeof msg.supportsWebCodecs === 'boolean' ? msg.supportsWebCodecs : true);
            viewerModalities.set(id, Array.isArray(msg.modalities) ? msg.modalities : ['input', 'video', 'audio']);
            // Script version check — warn host if viewer script is outdated
            const viewerScriptVer = msg.scriptVersion || null;
            const SERVER_SCRIPT_VER = APP_VERSION;
            if (viewerScriptVer && viewerScriptVer !== SERVER_SCRIPT_VER && hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({ type: 'script-version-mismatch', viewerId: id, viewerVer: viewerScriptVer, serverVer: SERVER_SCRIPT_VER }));
            }
            console.log('[viewer] New viewer connection acknowledged');

            // Always acknowledge the viewer immediately so it can transition
            // past the "Connecting" state, regardless of host connection status.
            ws.send(JSON.stringify({ type: "join-ack", id, name: joinName, viewerCount: viewers.size }));

            if (hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify({
                type: "viewer-joined",
                viewerId: id,
                name: joinName,
                viewerRegion: msg.viewerRegion || null,
                isDesktopApp: !!msg.isDesktopApp,
                platform: viewerPlatform,
                color: viewerColor,
                avatar: viewerAvatar,
                supportsWebCodecs: typeof msg.supportsWebCodecs === 'boolean' ? msg.supportsWebCodecs : true,
                modalities: viewerModalities.get(id) || ['input', 'video', 'audio']
              }));
            }

            // Send host-connected FIRST so viewer.js clears any stale PC
            // BEFORE we deliver the offer. If the offer arrives first, then
            // host-connected would destroy the newly negotiated PeerConnection.
            const hCfg = loadConfig();
            _hostDisplayName = hCfg.hostName || 'Host';
            ws.send(JSON.stringify({ type: "host-connected", hostName: _hostDisplayName, hostRegion }));

            // If GStreamer is running, replay the cached offer to this new viewer.
            // Guarded on active method: a stale cached offer from an earlier
            // GStreamer session must never hijack a WebCodecs session's joins.
            let _gstJoinActive = false;
            try { _gstJoinActive = captureManager.getStatus().method === 'gstreamer_webrtc'; } catch (_) {}
            if (_gstOfferStr && _gstJoinActive) {
              // host-stream-ready signals the viewer to show "Host found, connecting..."
              if (_diagOn) console.log(`[diag] replaying cached native offer+ICE to joining viewer`);
              ws.send(JSON.stringify({ type: 'host-stream-ready' }));
              ws.send(JSON.stringify({ type: 'offer', sdp: { type: 'offer', sdp: _gstOfferStr } }));
              for (const c of _gstIceCandidates) {
                ws.send(JSON.stringify({ type: 'ice-host', candidate: c }));
              }
            } else if (_lastWcConfig) {
              // Replay WebCodecs configuration state for late joiners
              ws.send(JSON.stringify({ type: 'host-stream-ready' }));
              try {
                ws.send(_lastWcConfig);
                if (_lastWcKeyframe) ws.send(_lastWcKeyframe);
                if (typeof captureManager.requestDirectKeyframe === 'function') captureManager.requestDirectKeyframe();
              } catch (_) {}
            }

            // ctrl-settings and host-stream-ready for non-GStreamer mode
            ws.send(JSON.stringify({
              type: "ctrl-settings",
              enableMotion: !!global.enableMotion,
              touchLayout: global.touchLayout || 'default',
              expDevices: global.expDevices || []
            }));

            // Inform new viewer of tournament mode
            if (hCfg.tournamentMode) {
              ws.send(JSON.stringify({ type: 'tournament-mode', enabled: true }));
            }

            // In non-GStreamer mode, host-stream-ready is sent if already streaming
            // (Fallback for WebRTC-only pipelines without WebCodecs metadata)
            if (hostStreaming && !_gstOfferStr && !_lastWcConfig) {
              ws.send(JSON.stringify({ type: "host-stream-ready" }));
            }

            // Chat notification — broadcast covers all viewers + hostWS
            const chatMsg = JSON.stringify({ type: "chat", from: "Nearcade", msg: joinName + ' joined' });
            broadcast(chatMsg);

            broadcastRoster();
            return;
          }

          if (msg.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
            return;
          }

          // Inject viewer ID for answers AND mic renegotiation requests
          if (msg.type === "answer" || msg.type === "ice-viewer" || msg.type === "viewer-mic-ready" || msg.type === "offer" || msg.type === "set-viewer-volume") {
            msg._viewerId = id;
            if (captureManager.getStatus().method === 'gstreamer_webrtc') {
              if (_diagOn && msg.type === 'answer') console.log(`[diag] forwarding answer from viewer ${id} to native backend`);
              captureManager.sendGstSignaling(msg);
            } else if (hostWS && hostWS.readyState === 1) {
              hostWS.send(JSON.stringify(msg));
            }
            return;
          }

          if (msg.type === "host-not-streaming") {
            const vws = viewers.get(msg.viewerId);
            if (vws && vws.readyState === 1) vws.send(JSON.stringify(msg));
            return;
          }

          if (msg.type === "viewer-rejoin") {
            const claimedId = msg.viewerId;
            if (claimedId && viewers.has(claimedId)) {
              const tempId = id;
              viewers.set(claimedId, ws);
              viewers.delete(tempId);
              viewerNames.set(claimedId, viewerNames.get(tempId) || viewerNames.get(claimedId) || "Guest");
              viewerNames.delete(tempId);
              if (viewerHasController.has(tempId)) {
                viewerHasController.delete(tempId);
                viewerHasController.add(claimedId);
              }
              console.log("[viewer]", claimedId, "rejoined (slot reused, no duplicate)");
              id = claimedId;
              if (hostWS && hostWS.readyState === 1) {
                hostWS.send(JSON.stringify({ type: "viewer-left", viewerId: tempId }));
                hostWS.send(JSON.stringify({ type: "viewer-joined", viewerId: id, name: viewerNames.get(id), supportsWebCodecs: viewerWcSupport.get(id) !== false, modalities: viewerModalities.get(id) || ['input', 'video', 'audio'] }));
              }
              ws.send(JSON.stringify({ type: "your-id", viewerId: id, name: viewerNames.get(id), inputToken: viewerTokens.get(id) }));
              broadcastRoster();
            }
            return;
          }

          if (msg.type === "request-offer") {
            if (hostWS && hostWS.readyState === 1)
              hostWS.send(JSON.stringify({ type: "viewer-joined", viewerId: id, name: viewerNames.get(id) || id, supportsWebCodecs: viewerWcSupport.get(id) !== false, modalities: viewerModalities.get(id) || ['input', 'video', 'audio'] }));
            return;
          }

          if (msg.type === "gpid") {
            const padIdx = msg.padIndex || 0;
            const pads = viewerGamepads.get(id) || new Set();
            if (pads.has(padIdx)) return;

            const hwKey = (msg.id || 'unknown') + ':' + padIdx;
            const staleViewerId = hwIdToViewer.get(hwKey);
            if (staleViewerId && staleViewerId !== id) {
              console.log('[viewer] evicting stale hw registration');
              const stalePads = viewerGamepads.get(staleViewerId);
              if (stalePads) {
                stalePads.delete(padIdx);
                if (stalePads.size === 0) {
                  viewerGamepads.delete(staleViewerId);
                  viewerHasController.delete(staleViewerId);
                }
              }
              inputPerms.delete(staleViewerId + '_' + padIdx);
              toUinput({ type: 'disconnect_viewer', viewer_id: staleViewerId });
            }
            hwIdToViewer.set(hwKey, id);

            const totalPads = [...viewerGamepads.values()].reduce((sum, s) => sum + s.size, 0);
            if (totalPads >= 16) {
              console.log("[viewer] global slot cap (16) reached, ignoring from", id);
              return;
            }
            if ((viewerGamepads.get(id) || new Set()).size >= MAX_VIEWER_CONTROLLERS) {
              console.log("[viewer] per-viewer cap (" + MAX_VIEWER_CONTROLLERS + ") reached for", id);
              return;
            }

            pads.add(padIdx);
            viewerGamepads.set(id, pads);
            msg.pad_id = id + '_' + padIdx;
            if (!inputPerms.has(msg.pad_id)) inputPerms.set(msg.pad_id, { gp: true, kb: false, slot: null });

            const isNewController = !viewerHasController.has(id);
            viewerHasController.add(id);
            if (isNewController) {
              playJoinSound();
              console.log("[viewer]", id, "controller detected — now counted (" + controllerViewerCount() + " with controllers)");
            }
            if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "viewer-gpid", viewerId: id, id: msg.id }));
            toUinput(msg);
            broadcastRoster();
            return;
          }

          if (msg.type === "set-name") {
            const name = sanitize(String(msg.name || '')).slice(0, 20) || viewerNames.get(id);
            viewerNames.set(id, name);
            ws.send(JSON.stringify({ type: "name-confirmed", name }));
            if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "viewer-renamed", viewerId: id, name }));
            broadcastRoster();
            return;
          }

          if (msg.type === "update-color") {
            if (msg.color) {
              viewerColors.set(id, String(msg.color).slice(0, 7));
              broadcastRoster();
            }
            return;
          }

          if (msg.type === "chat") {
            msg.msg = sanitize(msg.msg);
            msg.from = sanitize(viewerNames.get(id) || msg.from || 'Guest').slice(0, 20);
            const payload = JSON.stringify(msg);
            viewers.forEach((vws) => {
              if (vws && vws.readyState === 1 && vws !== ws) vws.send(payload);
            });
            if (hostWS && hostWS.readyState === 1 && ws !== hostWS) hostWS.send(payload);
            return;
          }

          if (msg.type === "touch-disconnect") {
            const padIdx = 99;
            const rosterId = id + '_' + padIdx;
            const pads = viewerGamepads.get(id);
            if (pads) pads.delete(padIdx);
            toUinput({ type: 'flush_neutral', viewer_id: rosterId });
            toUinput({ type: 'disconnect_viewer', viewer_id: rosterId });
            broadcastRoster();
            return;
          }

          if (msg.type === "viewer-vr-active") {
            console.log('[WiVRn Trace] Viewer', id, 'entered VR mode - triggering lifecycle');
            wivrnEnsureRunning();
            if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify(msg));
            return;
          }

          if (msg.type === "vr") {
            wivrnBumpVrActivity();
            const h = msg.head, l = msg.left, r = msg.right;
            if (h && l && r) {
              wivrnInt.injectVirtualTracking(
                { qx: h.qx || 0, qy: h.qy || 0, qz: h.qz || 0, qw: h.qw || 1, px: h.px || 0, py: h.py || 0, pz: h.pz || 0 },
                { qx: l.qx || 0, qy: l.qy || 0, qz: l.qz || 0, qw: l.qw || 1, px: l.px || 0, py: l.py || 0, pz: l.pz || 0 },
                { qx: r.qx || 0, qy: r.qy || 0, qz: r.qz || 0, qw: r.qw || 1, px: r.px || 0, py: r.py || 0, pz: r.pz || 0 },
                l.trigger ?? 0, l.grip ?? 0, r.trigger ?? 0, r.grip ?? 0,
                l.buttons ?? 0, r.buttons ?? 0
              ).catch(() => { });
            }
            return;
          }

          if (msg.type === "desktop-mouse" || msg.type === "desktop-stylus" || msg.type === "desktop-touch") {
            const perms = inputPerms.get(id + '_0') || { gp: true, kb: false, mouse: false };
            if ((perms.kb || perms.mouse) && !perms.locked) {
              if (msg.type === "desktop-mouse" && typeof inputDriver.sendDesktopMouse === 'function') {
                inputDriver.sendDesktopMouse(msg);
              } else {
                if (typeof virtualDisplayMgr.ensureInputBound === 'function') virtualDisplayMgr.ensureInputBound();
                const bounds = (typeof virtualDisplayMgr.isInputBoundToOutput === 'function' && virtualDisplayMgr.isInputBoundToOutput())
                  ? null
                  : (virtualDisplayMgr.getActiveDisplayBounds ? virtualDisplayMgr.getActiveDisplayBounds() : null);
                if (msg.type === "desktop-stylus" && typeof inputDriver.sendDesktopStylus === 'function') {
                  inputDriver.sendDesktopStylus(msg, bounds);
                } else if (msg.type === "desktop-touch" && typeof inputDriver.sendDesktopTouch === 'function') {
                  inputDriver.sendDesktopTouch(msg, bounds);
                }
              }
            }
            return;
          }

          if (msg.type === "gamepad" || msg.type === "keyboard") {
            if (msg.type === "keyboard") msg.type = "kbm";

            // ── PPS flood protection (gamepad-exempt) ─────────────────────────
            // Gamepad packets are tiny (14 B) and high-frequency — exempt from
            // the PPS cap so fast-paced PvP inputs aren't dropped. KBM stays
            // gated at 300 msg/s to prevent spam.
            if (msg.type !== "gamepad") {
              const _ppsNow = Date.now();
              if (!ws._ppsWindow || _ppsNow - ws._ppsWindow >= 1000) {
                ws._ppsWindow = _ppsNow;
                ws._ppsCount = 1;
              } else {
                ws._ppsCount = (ws._ppsCount || 0) + 1;
                if (ws._ppsCount > 300) {
                  console.warn(`[PPS] Viewer ${id} exceeded 300 inputs/sec — disconnecting`);
                  if (hostWS && hostWS.readyState === 1) {
                    hostWS.send(JSON.stringify({ type: 'viewer-flood-kick', viewerId: id }));
                  }
                  ws.close(1008, 'pps_flood');
                  return;
                }
              }
            }
            // ─────────────────────────────────────────────────────────────────
            const padIdx = msg.padIndex || 0;
            const rosterId = msg.type === "gamepad" ? id + '_' + padIdx : id + '_0';

            if (msg.type === "gamepad") {
              const pads = viewerGamepads.get(id) || new Set();
              if (!pads.has(padIdx)) {
                pads.add(padIdx);
                viewerGamepads.set(id, pads);
                if (!inputPerms.has(rosterId)) inputPerms.set(rosterId, { gp: true, kb: false, slot: null });
                const isNew = !viewerHasController.has(id);
                viewerHasController.add(id);
                if (isNew) {
                  playJoinSound();
                  console.log("[viewer]", id, "controller auto-detected from input");
                }
                broadcastRoster();
              }
            }

            const perms = inputPerms.get(id) || inputPerms.get(rosterId) || { gp: true, kb: false };

            if (msg.type === 'kbm') {
              console.log('[DEBUG KBM] (app.ws) input event received');
            }

            if (msg.type === "gamepad" && !perms.gp) return;
            if (msg.type === "kbm" && !perms.kb) {
              console.log(`[DEBUG KBM] Dropped in app.ws due to perms.kb=false`);
              return;
            }

            // If viewer's primary slot is kbm_emulated, suppress any extra gamepad devices
            // (e.g. touch padIndex:99) to prevent a second virtual gamepad appearing in the OS.
            // EXCEPTION: padIdx >= 100 are native XInput pads from read_gamepads.py via Electron IPC
            // and must always pass through regardless of the primary slot's input mode.
            if (msg.type === "gamepad" && padIdx !== 0 && padIdx < 100) {
              const primaryPerms = inputPerms.get(id + '_0') || {};
              const primaryMode = primaryPerms.gp && primaryPerms.kb ? 'kbm_emulated' : 'gamepad';
              if (primaryMode === 'kbm_emulated') return;
            }

            msg.pad_id = rosterId;
            const norm = normalizeGamepadMsg(msg);
            if (norm) toUinput(norm);
            return;
          }
        } catch { }
      });

      ws.on("close", () => {
        const hadController = viewerHasController.has(id);
        const wasActive = viewers.get(id) === ws;
        if (wasActive) {
          viewers.delete(id);
          viewerNames.delete(id);
          viewerModalities.delete(id);
          const pads = viewerGamepads.get(id);
          viewerGamepads.delete(id);
          viewerHasController.delete(id);
          for (const [hwKey, vid] of hwIdToViewer) {
            if (vid === id) hwIdToViewer.delete(hwKey);
          }
          if (hadController) {
            playLeaveSound();
          }
          toUinput({ type: 'flush_neutral', viewer_id: id });
          toUinput({ type: 'disconnect_viewer', viewer_id: id });
          toUinput({ type: 'disconnect_viewer', viewer_id: id + '_0' });
          toUinput({ type: 'disconnect_viewer', viewer_id: id + '_99' });
          if (pads) {
            for (const pIdx of pads) {
              toUinput({ type: 'disconnect_viewer', viewer_id: id + '_' + pIdx });
            }
          }
          inputPerms.delete(id);
          inputPerms.delete(id + '_0');
          inputPerms.delete(id + '_99');
          broadcastRoster();
          const leftName = viewerNames.get(id) || id;
          if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "viewer-left", viewerId: id, name: leftName }));
          // broadcast() already sends to hostWS — no need for a second send
          const leaveMsg = JSON.stringify({ type: "chat", from: "Nearcade", msg: leftName + ' left' });
          broadcast(leaveMsg);
        }
        console.log("[viewer]", id, "left (" + viewers.size + " total, " + controllerViewerCount() + " with controllers)");
      });

      // ── ARCADE CLIENTS ────────────────────────────────────────────────────────
    } else if (wsPath === "/ws/arcade") {
      arcadeClients.add(ws);
      ws.send(JSON.stringify({ type: 'arcade-sessions', sessions: [...arcadeSessions.values()] }));
      ws.on("message", raw => {
        try {
          const msg = JSON.parse(raw);
          if (msg.type === 'arcade-query') {
            ws.send(JSON.stringify({ type: 'arcade-sessions', sessions: [...arcadeSessions.values()] }));
          }
        } catch { }
      });
      ws.on("close", () => arcadeClients.delete(ws));

      // ── AUDIO ─────────────────────────────────────────────────────────────────
    } else if (wsPath === "/ws/audio-host") {
      const hostAddr = req.socket.remoteAddress || '';
      const hostIsLoopback = hostAddr === '127.0.0.1' || hostAddr === '::1' || hostAddr === '::ffff:127.0.0.1' || hostAddr.startsWith('127.') || hostAddr.startsWith('::ffff:127.');
      const hostIsForwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip'];
      if (!hostIsLoopback || hostIsForwarded) {
        console.log(`[audio-host] websocket connection rejected from ${hostAddr}`);
        ws.close(4403, "HOST_LOCAL_ONLY");
        return;
      }
      ws.on("message", raw => { audioViewers.forEach(v => { if (v.readyState === 1) v.send(raw); }); });

    } else if (wsPath === "/ws/audio") {
      audioViewers.add(ws);
      ws.on("close", () => audioViewers.delete(ws));

      // ── DEDICATED INPUT CHANNEL ───────────────────────────────────────────────
    } else if (wsPath === "/ws/input") {
      try { if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true); } catch (_) {}
      const clientIp = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
      const hasTunnelHeader = !!req.headers['cf-connecting-ip'] || !!req.headers['x-forwarded-for'];
      const requirePin = shouldRequirePin(clientIp, hasTunnelHeader);
      if (requirePin && pinEnabled && pin !== PIN) {
        ws.close(4001, "INVALID_PIN");
        return;
      }
      let myId = null;
      // Track input sequence per viewer for ack-based loss detection
      let _inputSeq = 0;
      ws.on("message", raw => {
        // ── Binary gamepad bypass — direct to inputDriver ─────────────
        // In tournament mode this runs synchronously (no yield) so gamepad
        // packets are never delayed behind signaling JSON in the event loop.
        if (Buffer.isBuffer(raw) && raw[0] === 0x01) {
          if (!myId) return;
          const padIdx = raw[1];
          const padId = myId + '_' + padIdx;
          const perms = inputPerms.get(padId) || inputPerms.get(myId + '_0') || { gp: true, kb: false };
          if (!perms.gp || perms.locked) return;
          inputDriver.sendBinary(myId, raw);
          return;
        }
        // Non-binary (JSON) messages on the input fast lane are lower priority.
        // In tournament mode, defer them to the next event-loop tick so any
        // binary gamepad packets that land in the same poll cycle are drained first.
        const _handleJson = () => {
          try {
            const msg = JSON.parse(raw);
            if (msg.type === "identify") {
              if (viewerTokens.get(msg.viewerId) !== msg.token) {
                console.warn('[input] token mismatch for viewer');
                ws.close(4003, "INVALID_TOKEN");
                return;
              }
              myId = msg.viewerId; console.log('[input] viewer identified'); return;
            }
            if (msg.type === "gpid") {
              if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "viewer-gpid", viewerId: myId, id: msg.id }));
              return;
            }
            if (msg.type === "gamepad") {
              if (!myId) return;
              const perms = inputPerms.get(msg.pad_id) || inputPerms.get(myId + '_0') || { gp: true, kb: false };
              if (!perms.gp || perms.locked) return;
              const seq = msg._seq || 0;
              if (seq > _inputSeq) _inputSeq = seq;
              toUinput(normalizeGamepadMsg(msg));
              if (seq > 0 && seq % 10 === 0) {
                try { ws.send(JSON.stringify({ type: 'input-ack', seq: _inputSeq })); } catch (_) { }
              }
              return;
            }

            if (msg.type === "desktop-mouse" || msg.type === "desktop-stylus" || msg.type === "desktop-touch") {
              if (!myId) return;
              const perms = inputPerms.get(msg.pad_id) || inputPerms.get(myId + '_0') || { gp: true, kb: false, mouse: false };
              if ((perms.kb || perms.mouse) && !perms.locked) {
                if (msg.type === "desktop-mouse" && typeof inputDriver.sendDesktopMouse === 'function') {
                  inputDriver.sendDesktopMouse(msg);
                } else {
                  if (typeof virtualDisplayMgr.ensureInputBound === 'function') virtualDisplayMgr.ensureInputBound();
                  const bounds = (typeof virtualDisplayMgr.isInputBoundToOutput === 'function' && virtualDisplayMgr.isInputBoundToOutput())
                    ? null
                    : (virtualDisplayMgr.getActiveDisplayBounds ? virtualDisplayMgr.getActiveDisplayBounds() : null);
                  if (msg.type === "desktop-stylus" && typeof inputDriver.sendDesktopStylus === 'function') {
                    inputDriver.sendDesktopStylus(msg, bounds);
                  } else if (msg.type === "desktop-touch" && typeof inputDriver.sendDesktopTouch === 'function') {
                    inputDriver.sendDesktopTouch(msg, bounds);
                  }
                }
              }
              return;
            }

            if (msg.type === "keyboard" || msg.type === "kbm") {
              console.log('[DEBUG KBM] (/ws/input) received keyboard event');
              if (!myId) {
                console.log('[DEBUG KBM] Dropped in /ws/input: myId is null');
                return;
              }
              const perms = inputPerms.get(msg.pad_id) || inputPerms.get(myId + '_0') || { gp: true, kb: false };
              if (!perms.kb || perms.locked) {
                console.log('[DEBUG KBM] Dropped in /ws/input: perms.kb=false or locked');
                return;
              }
              console.log(`[DEBUG KBM] Sending to InputOrchestrator from /ws/input!`);
              toUinput(msg);
              return;
            }

            const expTypes = ['tablet', 'hotas', 'guitar', 'balanceboard', 'eyetracking', 'lightgun', 'adaptive', 'android', 'android-config', 'adaptive-config', 'config', 'host_delay', 'virtualmic'];
            if (expTypes.includes(msg.type)) {
              experimentalDriver.send(msg);
              return;
            }
          } catch (e) { console.error("[input] error:", e.message); }
        };
        if (_tournamentMode) {
          setImmediate(_handleJson);
        } else {
          _handleJson();
        }
      });

      ws.on("close", () => {
        if (myId) {
          toUinput({ type: 'flush_neutral', viewer_id: myId });
        }
      });
    }
  });

  // Heartbeat — reap dead WebSockets every 30 seconds
  const interval = setInterval(() => {
    wss.clients.forEach(ws => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  wss.on('close', () => clearInterval(interval));

  const onListening = async () => {
    console.log("Listening on port " + PORT);
    try { require('fs').writeFileSync('/tmp/nearcade_port.txt', String(PORT), 'utf8'); } catch(e){}

    const cfg = loadConfig();

    if (process.env.USE_VPS === 'true' && process.env.VPS_HOST) {
      console.log("  ~ Tunnel: VPS (from .env)");
      if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-starting", provider: 'vps' }));
      const tun = await tunnels.startTunnelVps(PORT, process.env.VPS_HOST.trim());
      if (tun && tun.url) {
        tunnelUrl = tun.url;
        tunnels.saveLastProvider('vps');
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-url", url: tunnelUrl }));
      } else {
        console.log(`  \x1b[31m~\x1b[0m VPS Tunnel failed to start on boot.`);
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: 'vps' }));
      }
    } else if (cfg.tunnelProvider === 'vps-sfu') {
      // VPS SFU mode — the host app manages its own WebSocket to the Rust router.
      // The local server must NOT start any tunnel process. The domain is defined
      // by the user's saved VPS URL, not by any local tunnel provider.
      console.log("  \x1b[36m~\x1b[0m Tunnel: VPS SFU mode (managed by host app — no local tunnel started)");
      // Do NOT modify tunnelProvider or neverAsk here.
    } else if (cfg.tunnelProvider === 'p2p') {
      console.log("  \x1b[36m~\x1b[0m Tunnel: P2P mode (managed by host app — no local tunnel started)");
    } else if (cfg.neverAsk && cfg.tunnelProvider === 'portforward') {
      console.log("  ~ Tunnel: port forward mode (saved).");
    } else if (cfg.neverAsk && cfg.tunnelProvider) {
      const gtIdx = process.argv.indexOf('--game-tunnel');
      const cliTunnel = (gtIdx !== -1 && process.argv[gtIdx + 1]) ? String(process.argv[gtIdx + 1]).trim() : '';
      const provider = (cliTunnel && cliTunnel !== 'default') ? cliTunnel : cfg.tunnelProvider;

      console.log("  ~ Tunnel: using " + (cliTunnel ? `auto-host override '${provider}'` : `saved provider '${provider}'`));
      if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-starting", provider }));

      global._tunnelStarting = true;
      try {
        const vpsOwnsCustomUrl = tunnels.readEnv('USE_VPS') === 'true';
        const isAutoOverride = !!(cliTunnel && cliTunnel !== 'default' && cliTunnel !== cfg.tunnelProvider);
        const tunnelOptions = {
          bypassCustomUrl: isAutoOverride || !!cfg.bypassCustomUrl,
          customUrl: isAutoOverride ? '' : (cfg.customUrl || ''),
          cfCustomUrl: isAutoOverride ? '' : (tunnels.readEnv('CF_CUSTOM_URL') || (!vpsOwnsCustomUrl && cfg.customUrl ? cfg.customUrl : '')),
          vpsHost: cfg.vpsHost || process.env.VPS_HOST || ''
        };
        const tun = await tunnels.startTunnel(PORT, provider, tunnelOptions);
        if (tun && tun.url) {
          tunnelUrl = tun.url;
          global._tunnelBypassCustomUrl = !!tun.bypassCustomUrl || !!cfg.bypassCustomUrl;
          tunnels.saveLastProvider(provider);
          if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-url", url: tunnelUrl, bypassCustomUrl: global._tunnelBypassCustomUrl }));
        } else {
          console.log(`  \x1b[31m~\x1b[0m Tunnel provider '${provider}' failed to start on boot.`);
          if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: provider }));
        }
      } catch (err) {
        console.log(`  \x1b[31m~\x1b[0m Tunnel provider '${provider}' error on boot: ${err.message}`);
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-error", provider: provider }));
      } finally {
        global._tunnelStarting = false;
      }
    } else {
      const last = tunnels.getLastProvider();
      if (last) {
        console.log("  ~ Tunnel: using last provider '" + last + "' (from tunnels.js)");
        if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-starting", provider: last }));
        global._tunnelStarting = true;
        try {
          const tun = await tunnels.startTunnel(PORT, last);
          if (tun && tun.url) {
            tunnelUrl = tun.url;
            global._tunnelBypassCustomUrl = !!tun.bypassCustomUrl;
            tunnels.saveLastProvider(last);
            if (hostWS && hostWS.readyState === 1) hostWS.send(JSON.stringify({ type: "tunnel-url", url: tunnelUrl, bypassCustomUrl: global._tunnelBypassCustomUrl }));
          } else {
            console.log(`  \x1b[31m~\x1b[0m Last provider '${last}' failed to start on boot.`);
          }
        } catch (err) {
          console.log(`  \x1b[31m~\x1b[0m Last provider '${last}' error on boot: ${err.message}`);
        } finally {
          global._tunnelStarting = false;
        }
      } else {
        console.log("  ~ Tunnel: waiting for host to choose provider...");
      }
    }

    // Periodically fetch the global ban list from the arcade directory
    if (cfg.modEndpoint) {
      async function syncBans() {
        try {
          const modCfg = loadConfig();
          if (!modCfg.modEndpoint || !modCfg.modSecret) return;
          let endpoint = modCfg.modEndpoint;
          if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://'))
            endpoint = 'https://' + endpoint;
          const res = await fetch(endpoint, {
            headers: { 'Authorization': `Bearer ${modCfg.modSecret}` }
          });
          if (!res.ok) return;
          const list = await res.json();
          if (!Array.isArray(list)) return;
          bannedIps.clear();
          const now = Date.now();
          for (const ip of list) {
            const hash = hashIp(ip);
            bannedIps.set(hash, { bannedAt: now, expiresAt: now + 86400000, reason: 'remote-ban' });
          }
          console.log(`[bans] Synced ${list.length} banned IP(s) from directory`);

          // Also sync whitelist
          try {
            const wlRes = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${modCfg.modSecret}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'list-whitelist' })
            });
            if (wlRes.ok) {
              const wlList = await wlRes.json();
              whitelistedIps.clear();
              for (const entry of wlList) {
                whitelistedIps.add(hashIp(entry.ip));
              }
              console.log(`[bans] Synced ${wlList.length} whitelisted IP(s) from directory`);
            }
          } catch (_) {}
        } catch (_) { }
      }
      syncBans();
      setInterval(syncBans, 300000); // every 5 minutes
    }
  }; // End of onListening function

  // Update error handler to pass onListening
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Port ${PORT} is in use, trying ${PORT + 1}...`);
      PORT++;
      server.listen(PORT, onListening);
    } else {
      console.error('[server] Listener error:', err);
    }
  });

  server.listen(PORT, onListening);
}

main();


function cleanup(isElectron = false) {
  if (_cleanupDone) return;
  _cleanupDone = true;
  try { virtualDisplayMgr.stopAll(); } catch (_) { }

  if (process.argv.includes('--arcade-worker') && typeof dataDir === 'string') {
    if (global.activeSandboxMirrorPid) {
      try { process.kill(-global.activeSandboxMirrorPid, 'SIGKILL'); } catch (_) {
        try { process.kill(global.activeSandboxMirrorPid, 'SIGKILL'); } catch (_) { }
      }
      global.activeSandboxMirrorPid = null;
    }
    if (global.activeSandboxGamePid) {
      try { process.kill(-global.activeSandboxGamePid, 'SIGKILL'); } catch (_) {
        try { process.kill(global.activeSandboxGamePid, 'SIGKILL'); } catch (_) { }
      }
      global.activeSandboxGamePid = null;
    }
    try { fs.unlinkSync(path.join(dataDir, 'active_arcade_workers', `${process.pid}.json`)); } catch (_) { }
  } else {
    if (global.activeArcadeLauncherPids) {
      for (const pid of global.activeArcadeLauncherPids) {
        try { process.kill(-pid, 'SIGKILL'); } catch (_) {
          try { process.kill(pid, 'SIGKILL'); } catch (_) { }
        }
      }
      global.activeArcadeLauncherPids.clear();
    }
    if (typeof dataDir === 'string') {
      const wDir = path.join(dataDir, 'active_arcade_workers');
      try {
        if (fs.existsSync(wDir)) {
          for (const f of fs.readdirSync(wDir)) {
            if (!f.endsWith('.json')) continue;
            const wf = path.join(wDir, f);
            try {
              const info = JSON.parse(fs.readFileSync(wf, 'utf8'));
              if (info && info.gamePid) {
                try { process.kill(-info.gamePid, 'SIGKILL'); } catch (_) {
                  try { process.kill(info.gamePid, 'SIGKILL'); } catch (_) { }
                }
              }
              if (info && info.pid && info.pid !== process.pid) {
                try { process.kill(info.pid, 'SIGKILL'); } catch (_) { }
              }
            } catch (_) { }
            try { fs.unlinkSync(wf); } catch (_) { }
          }
        }
      } catch (_) { }
    }
  }

  console.log('\n[server] Shutting down — running cleanup...');

  try {
    if (typeof broadcast === 'function') {
      broadcast(JSON.stringify({ type: 'host-disconnected' }));
    }
  } catch (e) {
    console.error('[server] Error broadcasting session end:', e);
  }

  // ── Terminate external tools ──────────────────────────────────
  if (global.sidecaptureGui) {
    try { global.sidecaptureGui.kill(); } catch (e) {}
  }
  
  if (global.scrcpyInstances) {
    for (const p of global.scrcpyInstances) {
      try { p.kill(); } catch (e) {}
    }
  }

  // ── Terminate worker threads gracefully ──────────────────────────────────
  // Audio worker: ask it to destroy virtual audio, then terminate
  if (_audioWorker) {
    try {
      _audioWorker.postMessage({ type: 'destroy' });
      // Give it a brief window to run pactl teardown asynchronously, then force-terminate
      setTimeout(() => { try { _audioWorker && _audioWorker.terminate(); } catch (_) { } }, 150);
    } catch (_) { }
  }

  // Arcade heartbeat worker: clean shutdown
  if (_arcadeWorker) {
    try { _arcadeWorker.postMessage({ type: 'stop' }); } catch (_) { }
    setTimeout(() => { try { _arcadeWorker && _arcadeWorker.terminate(); } catch (_) { } }, 100);
  }

  tunnels.stopCurrentTunnel();

  // Stop WiVRn
  if (wivrnVrActivityTimer) clearTimeout(wivrnVrActivityTimer);
  try { wivrnInt.stopServer(); } catch { }

  // Stop active capture pipelines (GStreamer, FFmpeg, etc)
  try {
    const captureManager = require('../sidecar/capture/CaptureManager');
    captureManager.stop();
  } catch (e) {
    console.error("[Server] Capture manager cleanup error:", e);
  }

  // Cleanly destroy the input driver (whether it's using C++ or Python)
  try {
    inputDriver.destroy();
    experimentalDriver.destroy();
  } catch (e) {
    console.error("[Server] Input driver cleanup error:", e);
  }

  if (audioProc) { try { audioProc.kill(); } catch (_) { } }

  if (process.platform === 'linux') {
    const { execSync, execFileSync } = require('child_process');

    // THE FIX: Mute sink BEFORE unloading to prevent deafening buzz if unloaded out of order
    try { execSync('pactl set-sink-mute NearcadeVirtual 1', { stdio: 'ignore' }); } catch (_) { }
    try { execSync('pactl set-sink-mute NearsecVirtual 1', { stdio: 'ignore' }); } catch (_) { }

    // THE FIX: Unload loopback BEFORE the sink to prevent the audio buzz
    const unloadOrder = ['loopback', 'remap', 'sink', 'daemonHandle'];
    for (const key of unloadOrder) {
      const id = _vAudioModules[key];
      if (id) {
        const moduleId = parseInt(id, 10);
        if (!isNaN(moduleId)) {
          try { execFileSync('pactl', ['unload-module', String(moduleId)], { stdio: 'ignore' }); } catch (_) { }
          console.log(`[VirtualAudio] Cleaned up ${key} module ${moduleId}`);
        }
      }
    }

    // Belt and braces PulseAudio cleanup:
    // Strictly unload loopback/remap modules BEFORE their sinks to avoid the
    // deafening PulseAudio buzz. Matches BOTH 'Nearcade' and legacy 'Nearsec' names.
    try {
      const pModules = execSync('pactl list short modules 2>/dev/null', { encoding: 'utf8' });
      const pLines = (pModules || '').split('\n').filter(Boolean);
      const loopbacks = [];
      const others = [];
      for (const line of pLines) {
        if (/NearsecVirtual|NearcadeVirtual|NearsecAppAudio|NearcadeAppAudio|NearsecAppMic|NearcadeAppMic|NearsecVirtualCapture|NearcadeVirtualCapture|NearcadeMic_/.test(line)) {
          const modId = line.trim().split(/\s+/)[0];
          if (/^\d+$/.test(modId)) {
            if (line.includes('module-loopback')) loopbacks.push(modId);
            else others.push(modId);
          }
        }
      }
      for (const id of loopbacks.concat(others)) {
        try { execSync(`pactl unload-module ${id}`, { stdio: 'ignore' }); } catch (_) { }
      }
    } catch (_) { }

    // PipeWire node cleanup — destroy any pw-loopback nodes created by the worker
    try {
      execSync("pw-cli list-objects | grep -E 'Nearcade|Nearcade' | grep 'id ' | awk '{print $2}' | tr -d ',' | xargs -r -I{} pw-cli destroy {}", { stdio: 'ignore', timeout: 2000 });
    } catch (_) { }
    // Belt-and-braces: kill any dangling pw-loopback processes we spawned
    try { execSync("pkill -f 'pw-loopback.*(Nearcade|Nearcade)'", { stdio: 'ignore' }); } catch (_) { }
  }

  if (!isElectron) {
    setTimeout(() => {
      process.exit(0);
    }, 150);
  }
}

process.on('SIGINT', () => cleanup(false));
process.on('SIGTERM', () => cleanup(false));

process.on('uncaughtException', (err) => {
  console.error('[server] Uncaught exception during runtime:', err);
  if (hostWS && hostWS.readyState === 1) {
    try { hostWS.send(JSON.stringify({ type: 'server-error', message: err.message || 'Unknown error' })); } catch (_) {}
  }
});

module.exports = { cleanup, toUinput };
