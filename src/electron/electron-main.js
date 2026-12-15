const {
  app, BrowserWindow, ipcMain, shell, Tray, Menu,
  nativeImage, dialog, desktopCapturer, clipboard, systemPreferences,
} = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { powerSaveBlocker } = require('electron');
const { loadSettings, saveSettings, CONFIG_DIR, LOG_FILE } = require('./config');
const { registerIpcHandlers } = require('./ipc');
const { checkSystemDependencies, probeGPUAcceleration } = require('./checkDependencies');

// Enable Chromium logging BEFORE any other initialization
app.commandLine.appendSwitch('enable-logging');
app.commandLine.appendSwitch('v', '1');
app.commandLine.appendSwitch('vmodule', 'gpu*=1,render*=1,web_content*=1');
app.commandLine.appendSwitch('log-file', path.join(CONFIG_DIR, 'nearcade.log'));

powerSaveBlocker.start('prevent-app-suspension');
powerSaveBlocker.start('prevent-display-sleep');
process.env['ELECTRON_DISABLE_SECURITY_WARNINGS'] = 'true';
app.setName('Nearcade');
app.setAppUserModelId('Nearcade');
process.title = 'Nearcade';
app.userAgentFallback = app.userAgentFallback + ' Nearcade/' + app.getVersion();

if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('openremoteplay', process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient('openremoteplay');
}
const isArcadeWorker = process.argv.includes('--arcade-worker');
const isFFmpegExperimental = process.argv.includes('--ffmpeg-experimental');
let isWebCodecs = process.argv.includes('--webcodecs');
let isFFmpegCapture = process.argv.includes('--ffmpeg');
let isGstWebRTC = process.argv.includes('--webrtc');
const gotTheLock = isArcadeWorker ? true : app.requestSingleInstanceLock();

function registerDiscordProtocol(clientId) {
  try {
    const protocol = 'discord-' + clientId;
    const home = os.homedir();
    const appsDir = path.join(home, '.local', 'share', 'applications');
    const desktopFile = path.join(appsDir, protocol + '.desktop');
    const mimeType = 'x-scheme-handler/' + protocol;

    const args = process.argv.slice(1).join(' ');
    const execLine = process.execPath + ' ' + args + ' %u';

    if (!fs.existsSync(appsDir)) fs.mkdirSync(appsDir, { recursive: true });

    fs.writeFileSync(desktopFile, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Nearcade (Discord Join)',
      'Exec=' + execLine,
      'MimeType=' + mimeType + ';',
      'StartupNotify=true',
      'Categories=Network;',
      'NoDisplay=true',
    ].join('\n'), 'utf-8');

    const mimeAppsPath = path.join(home, '.config', 'mimeapps.list');
    let mimeContent = '';
    if (fs.existsSync(mimeAppsPath)) {
      mimeContent = fs.readFileSync(mimeAppsPath, 'latin1')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .filter(l => {
          if (l.startsWith(mimeType + '=')) return false;
          if (l.startsWith('x-scheme-handler/openremoteplay=')) return false;
          if (l.includes(mimeType) && !l.startsWith('[') && !l.startsWith('#')) return false;
          return true;
        })
        .join('\n');
    }

    // Also register openremoteplay:// protocol for Linux
    const openremoteDesktopFile = path.join(appsDir, 'openremoteplay-protocol.desktop');
    fs.writeFileSync(openremoteDesktopFile, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Nearcade Deep Link Handler',
      'Exec=' + execLine,
      'MimeType=x-scheme-handler/openremoteplay;',
      'StartupNotify=true',
      'Categories=Network;',
      'NoDisplay=true',
    ].join('\n'), 'utf-8');

    const marker = '[Default Applications]';
    const newLines = [
      mimeType + '=' + protocol + '.desktop',
      'x-scheme-handler/openremoteplay=openremoteplay-protocol.desktop'
    ].join('\n');
    
    if (mimeContent.includes(marker)) {
      mimeContent = mimeContent.replace(marker, marker + '\n' + newLines);
    } else {
      mimeContent += (mimeContent ? '\n' : '') + marker + '\n' + newLines + '\n';
    }

    fs.writeFileSync(mimeAppsPath, mimeContent, 'utf-8');
    console.log('[Discord] Protocol ' + protocol + ' registered (desktop file + mimeapps.list)');
    return true;
  } catch (e) {
    console.log('[Discord] Protocol registration failed:', e.message);
    return false;
  }
}

function getConfigDir() {
  const home = require('os').homedir();
  if (process.platform === 'win32')
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Nearcade');
  if (process.platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', 'Nearcade');
  return path.join(home, '.config', 'Nearcade');
}

var _discordClientId = null;
try {
  const _earlySettings = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(getConfigDir(), 'nearcade.config.json'), 'utf8')); } catch { return {}; }
  })();
  _discordClientId = _earlySettings.discordClientId || '1522864642953711776';
  if (!isArcadeWorker) registerDiscordProtocol(_discordClientId);
} catch (_) { }

try {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(LOG_FILE, `--- Nearcade Session Log (${new Date().toISOString()}) | Version: ${app.getVersion()} ---\n`);
} catch (e) { }

function appendLog(msg) {
  try { fs.appendFileSync(LOG_FILE, msg + '\n'); } catch (e) { }
}

const _nativeLog = console.log.bind(console);
const _nativeErr = console.error.bind(console);

console.log = function (...args) {
  _nativeLog(...args);
  const s = args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch (_) { return String(a); }
  }).join(' ');
  appendLog(`[LOG] ${s}`);
};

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

  if (callerInfo) {
    _nativeErr(callerInfo, ...args);
  } else {
    _nativeErr(...args);
  }

  const s = args.map(a => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch (_) { return String(a); }
  }).join(' ');
  appendLog(`[ERR] ${callerInfo}${s}`);
};

try {
  if (fs.existsSync(CONFIG_DIR)) {
    const configFile = path.join(CONFIG_DIR, 'nearcade.config.json');
    if (fs.existsSync(configFile)) {
      const rawConfig = fs.readFileSync(configFile, 'utf8');
      const parsedConfig = JSON.parse(rawConfig);
      if (!process.argv.includes('--webcodecs') && !process.argv.includes('--ffmpeg') && !process.argv.includes('--webrtc')) {
        let method = parsedConfig.captureMethod || 'webcodecs';

        if (method === 'webcodecs' || method === 'custom_webcodecs') isWebCodecs = true;
        if (method === 'ffmpeg') isFFmpegCapture = true;
        if (method === 'gstreamer_webrtc') isGstWebRTC = true;
        console.log(`[Main] Loaded capture method from config: ${method}`);
      } else {
        console.log(`[Main] Capture method forced by CLI arguments.`);
      }
    }
  }
} catch (err) {
  console.warn('[Main] Could not read nearcade.config.json, falling back to defaults.');
}

if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

process.on('uncaughtException', (e) => {
  const msg = e?.message || String(e);
  console.error('\n[electron] [Uncaught Exception]:', msg);
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.executeJavaScript(`
        (function showErrorBanner(safeMsg) {
          if (document.getElementById('ns-crash-banner')) return;
          var b = document.createElement('div');
          b.id = 'ns-crash-banner';
          b.style.cssText = 'animation:nsCrashIn 0.3s ease-out;';
          var inner = document.createElement('div');
          inner.style.cssText = 'padding:12px 20px;background:rgba(211,47,47,0.9);color:#fff;font-family:monospace;font-size:12px;text-align:center;border-radius:0 0 6px 6px;position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:999999;max-width:90vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
          inner.textContent = '[Nearcade Error] ' + safeMsg;
          b.appendChild(inner);
          document.body.appendChild(b);
        })(${JSON.stringify(String(msg).slice(0, 120))});
      `).catch(() => {});
    }
  } catch (_) {}
});
process.on('unhandledRejection', (e) => {
  const msg = e?.message || String(e);
  if (msg.includes('could not be cloned') || msg.includes('no video stream')) return;
  console.error('\n[electron] [Unhandled Rejection]:', msg);
});

function _electronSignalCleanup(signal) {
  console.log(`\n[electron] Received ${signal} — triggering cleanup...`);
  if (serverCore && serverCore.cleanup) {
    serverCore.cleanup(false);
  } else {
    const { execSync } = require('child_process');
    if (process.platform === 'linux') {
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
    }
  }
  setTimeout(() => {
    try { process.stderr.destroy(); } catch(e){}
    process.exit(0);
  }, 250);
}
process.on('SIGINT', () => _electronSignalCleanup('SIGINT'));
process.on('SIGTERM', () => _electronSignalCleanup('SIGTERM'));

if (process.platform === 'linux') {
  try {
    const { execSync } = require('child_process');
    const moduleList = execSync('pactl list short modules 2>/dev/null', {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const staleIds = [];
    for (const line of moduleList.split('\n')) {
      if (
        line.includes('NearsecVirtual') || line.includes('NearsecVirtualCapture') ||
        line.includes('NearcadeVirtual') || line.includes('NearcadeVirtualCapture') ||
        line.includes('NearsecAppAudio') || line.includes('NearsecAppMic') ||
        line.includes('NearcadeAppAudio') || line.includes('NearcadeAppMic') ||
        line.includes('NearcadeMic_')
      ) {
        const id = line.trim().split(/\s+/)[0];
        if (id && /^\d+$/.test(id)) staleIds.push(id);
      }
    }
    if (staleIds.length > 0) {
      console.log(`[electron] Startup purge: removing ${staleIds.length} stale PA module(s)`);
      for (const id of staleIds) {
        try { execSync(`pactl unload-module ${id}`, { stdio: 'ignore' }); } catch (_) { }
      }
    }
  } catch (_) { }
}

if (process.platform === 'darwin') app.dock.setIcon(path.join(__dirname, '..', '..', 'assets', 'NearcadeLogo.png'));

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('log-level', '3'); // Suppress STUN timeouts & VSync C++ spam
// app.commandLine.appendSwitch('disable-logging');
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

// Never touch the desktop keyring: on mixed gnome-keyring/KWallet boxes
// Chromium's backend autodetect lands on the wrong store and begs for
// unlock on every launch and at shutdown (even when the app never uses
// safeStorage — Chromium encrypts its own cookies). 'basic' keeps an
// obfuscated local store instead. This app's own secrets already live in
// its plaintext config file, so no real secret protection is lost.
// Override with NEARCADE_PASSWORD_STORE=gnome-libsecret|kwallet* if wanted.
app.commandLine.appendSwitch('password-store', process.env.NEARCADE_PASSWORD_STORE || 'basic');

// Check for missing system dependencies before proceeding
if (!checkSystemDependencies()) {
  console.error('[electron] Dependency check failed - exiting gracefully');
  app.quit();
  process.exit(1);
}

// Probe GPU acceleration capabilities
probeGPUAcceleration();

// Chromium FATAL-crashes the renderer when /dev/shm is unusable (bad perms,
// tiny/prohibited mount, container quirks) and the whole app tears itself
// down with no explanation — blank dashboard, instant exit. A startup probe is
// NOT sufficient: Node can write /dev/shm fine while Chromium's own access()
// still fails, so gate nothing and always use the /tmp-backed shared memory
// path (Chromium's blessed container mode). Permanent machine-side fix for
// users who want shm back: sudo chmod 1777 /dev/shm
if (process.platform === 'linux') {
    console.log('[electron] Using --disable-dev-shm-usage (shared memory via /tmp) so broken /dev/shm mounts cannot kill the renderer. Machine fix if wanted: sudo chmod 1777 /dev/shm');
    app.commandLine.appendSwitch('disable-dev-shm-usage');
}

const isSteamDeckHardware = (process.platform === 'linux' && (
  fs.existsSync('/sys/class/dmi/id/product_name') && (() => {
    try {
      const board = fs.existsSync('/sys/class/dmi/id/board_name') ? fs.readFileSync('/sys/class/dmi/id/board_name', 'utf8').trim() : '';
      const vendor = fs.existsSync('/sys/class/dmi/id/sys_vendor') ? fs.readFileSync('/sys/class/dmi/id/sys_vendor', 'utf8').trim() : '';
      return board === 'Jupiter' || board === 'Galileo' || vendor === 'Valve';
    } catch (_) { return false; }
  })()
));

function applyGamescopeScaler() {
  if (process.platform !== 'linux') return;
  try {
    const { exec } = require('child_process');
    exec('DISPLAY=:0 xprop -root -f GAMESCOPE_NEW_SCALING_SCALER 32c -set GAMESCOPE_NEW_SCALING_SCALER 4 2>/dev/null || true');
  } catch (_) {}
}

function refocusGamescopeWindow(targetWin) {
  if (process.platform !== 'linux') return;
  const isGamescope = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('gamescope') ||
    (process.env.DESKTOP_SESSION || '').toLowerCase().includes('gamescope') ||
    process.env.SteamDeck === '1' ||
    process.env.SteamGamepadUI === '1' ||
    process.env.DISPLAY === ':1' ||
    Boolean(isGamescopeEnv);

  if (!isGamescope) return;

  const { execSync } = require('child_process');
  const displays = process.env.DISPLAY ? [process.env.DISPLAY, ':1', ':0'] : [':1', ':0'];
  const uniqueDisplays = Array.from(new Set(displays));

  let foundWid = null;
  for (const d of uniqueDisplays) {
    try {
      const widStr = execSync(
        `DISPLAY=${d} xdotool search --onlyvisible --class nearcade 2>/dev/null | tail -n 1`,
        { encoding: 'utf8', timeout: 500 }
      ).trim();
      if (widStr) {
        foundWid = widStr;
        try {
          execSync(`DISPLAY=${d} xdotool windowactivate ${widStr} windowfocus ${widStr} 2>/dev/null || true`, { timeout: 500 });
        } catch (_) {}
      }
    } catch (_) {}
  }

  if (foundWid) {
    for (const d of [':0', ':1']) {
      try {
        execSync(`DISPLAY=${d} xprop -root -f GAMESCOPECTRL_BASELAYER_WINDOW 32c -set GAMESCOPECTRL_BASELAYER_WINDOW ${foundWid} 2>/dev/null || true`, { timeout: 500 });
      } catch (_) {}
    }
  }
}

function scheduleGamescopeRefocus(targetWin) {
  if (targetWin && !targetWin.isDestroyed()) {
    try {
      targetWin.focus();
      if (targetWin.webContents) {
        targetWin.webContents.focus();
        targetWin.webContents.executeJavaScript(`
          try {
            window.focus();
            if (document.body) document.body.focus();
            const c = document.getElementById('virtual-cursor');
            if (c && document.documentElement.classList.contains('handheld-mode')) {
              c.style.display = 'block';
            }
          } catch (_) {}
        `).catch(() => {});
      }
    } catch (_) {}
  }
  refocusGamescopeWindow(targetWin);
  setTimeout(() => refocusGamescopeWindow(targetWin), 80);
  setTimeout(() => refocusGamescopeWindow(targetWin), 250);
  setTimeout(() => refocusGamescopeWindow(targetWin), 600);
  setTimeout(() => refocusGamescopeWindow(targetWin), 1200);
}

function startLinuxJoystickBridge(targetWin) {
  if (process.platform !== 'linux') return;
  const fs = require('fs');

  let activeStream = null;
  let retryTimer = null;

  function tryOpenJoystick() {
    if (!targetWin || targetWin.isDestroyed()) return;
    const jsPath = '/dev/input/js0';
    if (!fs.existsSync(jsPath)) {
      retryTimer = setTimeout(tryOpenJoystick, 2000);
      return;
    }

    try {
      const stream = fs.createReadStream(jsPath);
      activeStream = stream;
      let lastAxes = {};

      stream.on('data', (chunk) => {
        if (!targetWin || targetWin.isDestroyed()) return;
        for (let i = 0; i + 8 <= chunk.length; i += 8) {
          const val = chunk.readInt16LE(i + 4);
          const type = chunk.readUInt8(i + 6);
          const num = chunk.readUInt8(i + 7);
          const isInit = (type & 0x80) !== 0;
          const actualType = type & ~0x80;

          if (actualType === 2) {
            // Axis event
            const norm = Math.max(-1, Math.min(1, val / 32767.0));
            if (!isInit) {
              if (Math.abs((lastAxes[num] || 0) - norm) > 0.015 || (norm === 0 && lastAxes[num] !== 0)) {
                lastAxes[num] = norm;
                try {
                  targetWin.webContents.send('hardware-gamepad-event', { type: 'axis', num, val: norm });
                } catch (_) {}
              }
            }
          } else if (actualType === 1) {
            // Button event
            if (!isInit) {
              try {
                targetWin.webContents.send('hardware-gamepad-event', { type: 'button', num, pressed: val === 1 });
              } catch (_) {}
            }
          }
        }
      });

      stream.on('error', () => {
        try { stream.destroy(); } catch (_) {}
        activeStream = null;
        retryTimer = setTimeout(tryOpenJoystick, 2000);
      });

      stream.on('close', () => {
        activeStream = null;
        retryTimer = setTimeout(tryOpenJoystick, 2000);
      });
    } catch (_) {
      retryTimer = setTimeout(tryOpenJoystick, 2000);
    }
  }

  tryOpenJoystick();

  targetWin.on('closed', () => {
    if (retryTimer) clearTimeout(retryTimer);
    if (activeStream) {
      try { activeStream.destroy(); } catch (_) {}
      activeStream = null;
    }
  });
}

// ── Consolidated Feature Flags ───────────────────────────────────────────────
// Keep features in sets to ensure switches are never silently overwritten.
const _enabledFeatures = new Set();
const _disabledFeatures = new Set();

// NOTE: WGC screen capturer feature switches are deliberately NOT enabled on Windows.
// WGC screen capture fails with "Could not start video source" on Intel UHD / hybrid systems.
// Leaving it omitted forces Chromium to use native DXGI Desktop Duplication (the rock-solid 3.0.0 pipeline).

if (isArcadeWorker && process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'x11');
  _enabledFeatures.add('WebRTCPipeWireCapturer');
} else if (process.platform === 'linux') {
  const isGamescope = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('gamescope') ||
    (process.env.DESKTOP_SESSION || '').toLowerCase().includes('gamescope') ||
    process.env.SteamDeck === '1' ||
    process.env.SteamGamepadUI === '1' ||
    isSteamDeckHardware;

  if (isGamescope) {
    // Prevent Steam Deck virtual keyboard from constantly popping up and crashing the app
    process.env.GTK_IM_MODULE = 'None';
    applyGamescopeScaler();
    
    // Choose Wayland if available, otherwise X11
    app.commandLine.appendSwitch('ozone-platform-hint', process.env.NEARCADE_OZONE || 'auto');
    _enabledFeatures.add('WebRTCPipeWireCapturer');
    _enabledFeatures.add('CanvasOopRasterization');
    _enabledFeatures.add('UseOzonePlatform');
    _enabledFeatures.add('WaylandWindowDecorations');
    _enabledFeatures.add('VaapiVideoEncoder');
    _enabledFeatures.add('VaapiVideoDecoder');
    _enabledFeatures.add('VaapiIgnoreDriverChecks');
    _enabledFeatures.add('AcceleratedVideoEncoder');
    _enabledFeatures.add('AcceleratedVideoDecodeLinuxZeroCopyGL');
    _enabledFeatures.add('UseMultiPlaneFormatForHardwareVideo');
    _disabledFeatures.add('UseChromeOSDirectVideoDecoder');
    
    // Gamescope often struggles with Chromium's sandbox, so these are kept disabled
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  } else {
    // Never force a platform: respect the desktop session (Wayland stays
    // Wayland). Override for testing with NEARCADE_OZONE=x11|wayland|auto.
    // NOTE: if the GPU process cannot initialize GL here, the compositor
    // fallback below (SwiftShader) is what keeps the dashboard painting.
    app.commandLine.appendSwitch('ozone-platform-hint', process.env.NEARCADE_OZONE || 'auto');
    _enabledFeatures.add('WebRTCPipeWireCapturer');
    _enabledFeatures.add('WaylandWindowDecorations');
    _enabledFeatures.add('VaapiVideoEncoder');
    _enabledFeatures.add('VaapiVideoDecoder');
    _enabledFeatures.add('CanvasOopRasterization');
    _enabledFeatures.add('VaapiIgnoreDriverChecks');
    _enabledFeatures.add('AcceleratedVideoEncoder');
    _enabledFeatures.add('AcceleratedVideoDecodeLinuxZeroCopyGL');
    _enabledFeatures.add('UseMultiPlaneFormatForHardwareVideo');
    _disabledFeatures.add('UseChromeOSDirectVideoDecoder');
  }
  app.commandLine.appendSwitch('enable-zero-copy');

  // Auto-detect if OS restricts unprivileged namespaces (e.g. Ubuntu 24.04 AppArmor) or running as root
  let autoNoSandbox = false;
  if (process.getuid && process.getuid() === 0) autoNoSandbox = true;
  else {
    try {
      if (fs.existsSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')) {
        if (fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1') autoNoSandbox = true;
      }
      if (fs.existsSync('/proc/sys/kernel/unprivileged_userns_clone')) {
        if (fs.readFileSync('/proc/sys/kernel/unprivileged_userns_clone', 'utf8').trim() === '0') autoNoSandbox = true;
      }
    } catch (_) { }
  }

  if (autoNoSandbox) {
    console.log('[electron] OS restricts user namespaces or running as root. Auto-applying --no-sandbox.');
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  }
}

// NOTE: --no-sandbox must stay CONDITIONAL (autoNoSandbox above). Forcing it
// unconditionally turns recoverable shm hiccups into FATAL renderer hangs on
// healthy-namespace systems (proven: sandboxed 0 FATALs + painted dashboard
// vs unsandboxed FATAL + hang on the same box). Only userns-restricted, root,
// or Gamescope sessions get it, where boot is impossible otherwise.

app.commandLine.appendSwitch('ignore-gpu-blocklist');
// Common decoding features across all platforms
_enabledFeatures.add('PlatformHEVCDecoderSupport');
if (process.platform === 'linux') {
  // Prevent washed-out colors when dragging between HDR and SDR monitors on Wayland
  _disabledFeatures.add('WaylandWpColorManagerV1');
  _disabledFeatures.add('WaylandPerWindowColorProfile');
}

if (_enabledFeatures.size > 0) {
  app.commandLine.appendSwitch('enable-features', Array.from(_enabledFeatures).join(','));
}
if (_disabledFeatures.size > 0) {
  app.commandLine.appendSwitch('disable-features', Array.from(_disabledFeatures).join(','));
}
// Uncapped compositing is gated behind the user's explicit settings —
// forcing it always made the shell burn CPU/GPU presenting a mostly-static
// dashboard at hundreds of fps. Background flags below stay unconditional:
// the host must keep encoding while minimized. Both take effect on restart.
let _bootFlags = {};
try { _bootFlags = loadSettings(); } catch (_) {}
if (_bootFlags.vsyncOff) app.commandLine.appendSwitch('disable-gpu-vsync');
if (_bootFlags.fpsUnlock) app.commandLine.appendSwitch('disable-frame-rate-limit');
// NOTE: no 'disable-software-rasterizer' — when native GL fails (broken
// Mesa/driver combos), SwiftShader software rasterization is the only thing
// standing between a working dashboard and a permanently blank window.
// Forcing it off turns every GPU hiccup into a black screen.
app.commandLine.appendSwitch('force-color-profile', 'srgb');

// GPU adapter selection for dual-GPU systems (NVIDIA Optimus / AMD Switchable Graphics)
//
// DXGI Desktop Duplication (the Windows screen capture API) requires the capturing
// process to run on the SAME adapter that drives the display output. Forcing the wrong
// adapter returns DXGI_ERROR_UNSUPPORTED on every capture path — this was the root
// cause of the regression from NearsecTogether 3.0.0 → Nearcade 3.0.7.
//
// Default (gpuPreference = 'auto'): let the OS pick the adapter. Windows will land
// Electron on the display-owning adapter, which is exactly what DXGI needs.
//
// Manual override: the user can set gpuPreference = 'integrated' or 'discrete' in
// settings (or pass --force-low-power-gpu / --force-high-performance-gpu on the CLI)
// if they explicitly know their hardware and want to lock a specific adapter.
// The override is honoured but a warning is logged so support requests include it.
{
  const isWin = process.platform === 'win32';
  const pref = _bootFlags.gpuPreference || 'auto';
  const forceLow  = pref === 'integrated'
    || process.argv.includes('--low-power-gpu')
    || process.argv.includes('--force-low-power-gpu')
    || process.argv.includes('--force_low_power_gpu');
  const forceHigh = pref === 'discrete'
    || process.argv.includes('--high-performance-gpu')
    || process.argv.includes('--force-high-performance-gpu')
    || process.argv.includes('--force_high_performance_gpu');

  if (forceLow) {
    console.log('[electron] GPU preference: forcing low-power (integrated) GPU — WARNING: on hybrid GPU laptops where the display is driven by the dGPU this will break DXGI capture (DXGI_ERROR_UNSUPPORTED). Use auto unless you know your display is on the iGPU.');
    app.commandLine.appendSwitch('force-low-power-gpu');
  } else if (forceHigh) {
    console.log('[electron] GPU preference: forcing high-performance (discrete) GPU');
    app.commandLine.appendSwitch('force-high-performance-gpu');
  } else if (!isWin) {
    // Non-Windows (Linux VA-API / macOS Metal): always prefer the dGPU.
    // No DXGI constraint applies here.
    app.commandLine.appendSwitch('force-high-performance-gpu');
  } else {
    // Windows auto: leave adapter selection to the OS. DXGI will use the adapter
    // that owns the display output — the only configuration that works on hybrid
    // GPU laptops. No flag is appended.
    console.log('[electron] Windows GPU: adapter selection left to OS (auto). DXGI capture will use the display-owning adapter.');
  }

  // On Windows: force ANGLE D3D11 renderer backend. This is safe — it selects
  // the ANGLE rendering backend, not a GPU adapter, and is compatible with DXGI.
  if (isWin) {
    app.commandLine.appendSwitch('use-angle', 'd3d11');
  }

  // disable-gpu-driver-bug-workarounds: suppress only on non-Windows.
  // Was absent in NT 3.0.0 (working build) and may suppress workarounds
  // that hybrid GPU setups rely on. Safe to apply on Linux/macOS.
  if (!isWin) {
    app.commandLine.appendSwitch('disable-gpu-driver-bug-workarounds');
  }
}
app.commandLine.appendSwitch('disable-rtc-smoothness-algorithm');
app.commandLine.appendSwitch('disable-hardware-cursors');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

let serverPort = null;
let serverCore = null;

function startServer() {
  return new Promise((resolve) => {
    process.env.ELECTRON_MODE = '1';

    serverCore = require('../scripts/server.js');
    const _appLog = console.log.bind(console);

    const _serverLog = console.log;
    console.log = function (...args) {
      _serverLog(...args);
      const s = args.join(' ');
      const m = s.match(/Listening on port (\d+)/);
      if (m && !serverPort) {
        serverPort = parseInt(m[1]);
        console.log = _serverLog;
        resolve(serverPort);
      }
    };
    setTimeout(() => { if (!serverPort) { serverPort = 3000; console.log = _serverLog; resolve(3000); } }, 2000);
  });
}

let settings = loadSettings();
let win = null;
let tray = null;
const isGamescopeEnv = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('gamescope') ||
  (process.env.DESKTOP_SESSION || '').toLowerCase().includes('gamescope') ||
  process.env.SteamDeck === '1' ||
  process.env.SteamGamepadUI === '1' ||
  isSteamDeckHardware;

async function createWindow() {
  settings = loadSettings();

  const port = await startServer();
  console.log('[electron] server ready on port', port);

  let companionHostWin = null;

  global.onCompanionRequestHost = ({ mode, display } = {}) => {
    try {
      const params = ['companionHost=1'];
      const method = (settings && settings.captureMethod) || (process.platform === 'linux' ? 'gstreamer_webrtc' : '');
      if (method) params.push(`pipeline=${encodeURIComponent(method)}`);
      if (method === 'gstreamer_webrtc') params.push('gst=1');
      else if (method === 'ffmpeg') params.push('ff=1');
      else if (method === 'custom_webcodecs') params.push('wc=2');
      else if (method === 'webcodecs') params.push('wc=1');
      if (mode === 'virtual' && display && display.id) {
        params.push(`virtualDisplayId=${encodeURIComponent(display.id)}`);
      }
      const targetUrl = `http://localhost:${port}/host?${params.join('&')}`;
      if (companionHostWin && !companionHostWin.isDestroyed()) {
        const curUrl = companionHostWin.webContents.getURL() || '';
        if (curUrl === targetUrl && mode !== 'virtual') return;
        companionHostWin.loadURL(targetUrl);
        return;
      }
      companionHostWin = new BrowserWindow({
        width: 960,
        height: 600,
        show: false,
        title: 'Nearcade Companion Capture',
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          preload: path.join(__dirname, 'electron-preload.js'),
        },
        autoHideMenuBar: true,
      });
      companionHostWin.on('closed', () => { companionHostWin = null; });
      companionHostWin.loadURL(targetUrl);
    } catch (e) {
      console.warn('[electron] onCompanionRequestHost error:', e.message);
    }
  };

  global.onCompanionStopHost = () => {
    try {
      if (companionHostWin && !companionHostWin.isDestroyed()) {
        companionHostWin.close();
        companionHostWin = null;
      }
    } catch (_) {}
  };

  const explicitCliPortrait = process.argv.includes('-portrait') || process.argv.includes('--portrait');
  const explicitCliHandheld = process.argv.includes('-handheld') || process.argv.includes('--handheld') || process.argv.includes('-tv') || process.argv.includes('--tv');

  let isPortrait = explicitCliPortrait;
  let isHandheld = explicitCliHandheld;

  if (!explicitCliPortrait && !explicitCliHandheld) {
    if (settings.layoutMode === 'default') {
      isPortrait = false;
      isHandheld = false;
    } else if (settings.layoutMode === 'handheld') {
      isHandheld = true;
      isPortrait = false;
    } else if (settings.layoutMode === 'portrait') {
      isPortrait = true;
      isHandheld = false;
    } else {
      isHandheld = Boolean(isGamescopeEnv);
    }
  }

  const isFullscreen = isGamescopeEnv || process.argv.includes('-fullscreen') || process.argv.includes('--fullscreen') || process.argv.includes('-tv') || process.argv.includes('--tv');
  const safeW = isPortrait ? 420 : (isGamescopeEnv ? 1280 : ((typeof settings.w === 'number' && !isNaN(settings.w)) ? settings.w : 1280));
  const safeH = isPortrait ? 880 : (isGamescopeEnv ? 800 : ((typeof settings.h === 'number' && !isNaN(settings.h)) ? settings.h : 800));

  win = new BrowserWindow({
    width: isPortrait ? 420 : Math.max(safeW, 600),
    height: isPortrait ? 880 : Math.max(safeH, 500),
    minWidth: isPortrait ? 320 : 600,
    minHeight: isPortrait ? 480 : 500,
    title: 'Nearcade',
    icon: path.join(__dirname, '..', '..', 'assets', 'NearcadeLogo.png'),
    backgroundColor: '#080808',
    alwaysOnTop: settings.alwaysOnTop,
    show: isGamescopeEnv ? true : false,
    fullscreen: isFullscreen ? true : false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'electron-preload.js'),
    },
    autoHideMenuBar: true,
  });

  if (process.platform === 'linux') {
    startLinuxJoystickBridge(win);
  }

  if (isGamescopeEnv) {
    applyGamescopeScaler();
    scheduleGamescopeRefocus(win);
    win.on('focus', () => {
      applyGamescopeScaler();
      scheduleGamescopeRefocus(win);
    });
    const gsInterval = setInterval(() => {
      if (win && !win.isDestroyed()) {
        applyGamescopeScaler();
        refocusGamescopeWindow(win);
      } else {
        clearInterval(gsInterval);
      }
    }, 3000);
  } else {
    const shouldStartMinimized = !!(
      settings.startMinimized ||
      process.argv.includes('--minimized') ||
      process.argv.includes('--start-minimized')
    );
    win.once('ready-to-show', () => {
      if (isArcadeWorker) return;
      if (shouldStartMinimized) {
        if (settings.tray !== false && tray) {
          win.hide();
          console.log('[electron] Started minimized to system tray.');
        } else {
          win.minimize();
          console.log('[electron] Started minimized.');
        }
        return;
      }
      win.show();
    });
  }
  // Blank-screen detection: Monitor for 3 seconds after ready-to-show
  let blankScreenDetected = false;
  const blankScreenTimeout = setTimeout(() => {
    if (win && !win.isDestroyed()) {
      win.webContents.executeJavaScript(`
        document.body.offsetWidth === 0 || 
        document.body.offsetHeight === 0 ||
        document.documentElement.innerHTML.trim() === ''
      `).then(isBlank => {
        if (isBlank) {
          blankScreenDetected = true;
          console.error('[electron] Blank screen detected - renderer output is empty');
          
          // If --debug flag, open devtools
          if (process.argv.includes('--debug')) {
            win.webContents.openDevTools({ mode: 'detach' });
            console.log('[electron] DevTools opened automatically due to --debug flag and blank screen detection');
          }
        }
      }).catch(() => {
        // Renderer may have crashed
        blankScreenDetected = true;
      });
    }
  }, 3000); // 3 second timeout

  // If content loads normally, clear the timeout
  win.webContents.on('did-finish-load', () => {
    clearTimeout(blankScreenTimeout);
  });


  const PAGES_DIR = path.join(__dirname, 'src', 'pages');

  if (isArcadeWorker) {
    function getCliArg(flag) {
      const idx = process.argv.indexOf(flag);
      return idx > -1 ? process.argv[idx + 1] : null;
    }
    const gameName = getCliArg('--game-name') || 'Arcade Game';
    const tunnelProv = getCliArg('--game-tunnel') || 'cloudflared';
    win.loadURL(`http://localhost:${port}/host?auto=1&title=${encodeURIComponent(gameName)}&tunnel=${encodeURIComponent(tunnelProv)}`);
  } else {
    // Show setup wizard on first run instead of dashboard
    let modeParam = '';
    if (isPortrait) modeParam = '&portrait=1';
    else if (isHandheld) modeParam = '&handheld=1';

    if (!settings.firstRunComplete && !settings.neverBotherSetup) {
      const paramStr = modeParam ? modeParam.replace(/^&/, '?') : '';
      win.loadURL(`http://localhost:${port}/setup${paramStr}`);
    } else {
      win.loadURL(`http://localhost:${port}/dashboard?port=${port}${modeParam}`);
    }
  }

  win.webContents.on('console-message', (event, level, message, line, sourceId) => {
    if (message && message.includes('Trystero: relay failure')) return; // Suppress harmless tracker downtime spam

    let prefix = '[FrontEnd]';
    if (level === 2) prefix = '[FrontEnd WARN]';
    if (level === 3) prefix = '[FrontEnd ERR]';
    appendLog(`${prefix} ${message}`);
  });

  win.webContents.on('did-fail-load', (e, code, desc) => {
    if (code === -3) return;
    console.error('[electron] failed to load:', code, desc);
    setTimeout(() => {
      if (isArcadeWorker) win.loadURL(`http://localhost:${port}/host?auto=1`);
      else if (!settings.firstRunComplete && !settings.neverBotherSetup) win.loadURL(`http://localhost:${port}/setup${paramStr}`);
      else win.loadURL(`http://localhost:${port}/dashboard?port=${port}${modeParam}`);
    }, 1000);
  });

  win.webContents.on('did-navigate', (e, url) => {
    if (isHandheld || isGamescopeEnv) {
      scheduleGamescopeRefocus(win);
    }
    if (url.includes('/host')) {
      win.webContents.insertCSS(`
        body { animation: nsFadeIn 0.2s ease both; }
        @keyframes nsFadeIn { from { opacity: 0; } to { opacity: 1; } }
      `);
    } else if (url.includes('/dashboard')) {
      win.webContents.insertCSS(`
        body { animation: nsDashFade 0.18s ease both; }
        @keyframes nsDashFade { from { background: #e2e8f0; opacity: 0; } to { opacity: 1; } }
      `);
    }
  });

  win.webContents.on('did-finish-load', () => {
    if (isHandheld || isGamescopeEnv) {
      scheduleGamescopeRefocus(win);
    }
    const currentURL = win.webContents.getURL();
    if (currentURL.includes('/old_host') || currentURL.includes('client=1')) {
      win.webContents.executeJavaScript(`
      if (!document.getElementById('ns-dash-btn') && window.electronAPI) {
        const btn = document.createElement('button');
        btn.id = 'ns-dash-btn';
        btn.innerHTML = '← Dashboard';
        btn.style.cssText = 'position:fixed;bottom:24px;left:0;opacity:0;pointer-events:none;z-index:999999;padding:12px 20px;background:var(--accent, #c084fc);color:var(--accent-ink, #000);border:none;border-radius:0 8px 8px 0;font-family:monospace;font-weight:bold;cursor:pointer;transition:all 0.2s;box-shadow:0 4px 12px rgba(0,0,0,0.4);';
        btn.onmouseover = () => { btn.style.filter='brightness(1.2)'; };
        btn.onmouseleave = () => { btn.style.filter='none'; };
        btn.onclick = () => {
          window.electronAPI.backToDashboard();
        };
        document.body.appendChild(btn);
        let hideTimer = null;
        function showBtn() {
            const isConnected = document.body.getAttribute('data-connected') === 'true';
            if (isConnected) {
                btn.style.opacity = '0';
                btn.style.pointerEvents = 'none';
                return;
            }
            btn.style.opacity = '0.9';
            btn.style.pointerEvents = 'auto';
            clearTimeout(hideTimer);
            const pinScreen = document.getElementById('pinScreen');
            if (pinScreen && !pinScreen.classList.contains('gone')) return;
            hideTimer = setTimeout(() => { btn.style.opacity = '0'; btn.style.pointerEvents = 'none'; }, 2700);
        }
        document.addEventListener('mousemove', showBtn, { passive: true });
        showBtn();
      }
      `);
    }
  });

  if (process.argv.includes('--show-warning')) {
    win.webContents.on('did-finish-load', () => {
      win.webContents.executeJavaScript(`
        if (location.pathname.includes('/host') && !document.getElementById('ns-test-warning')) {
          const el = document.createElement('div');
          el.id = 'ns-test-warning';
          el.style.cssText = 'width:100%;background:#fbbf24;color:#000;text-align:center;padding:12px 16px;font-weight:600;font-size:14px;font-family:sans-serif;border-bottom:2px solid #f59e0b;flex-shrink:0;';
          el.textContent = '⚠ --show-warning was used — host warning banner is working. Restart without the flag to dismiss.';
          document.body.prepend(el);
          requestAnimationFrame(function() {
            var el2 = document.getElementById('ns-test-warning');
            var h = el2 ? el2.offsetHeight : 0;
            var c = document.querySelector('.app-layout') || document.querySelector('.app-shell') || document.body;
            if (c) c.style.height = 'calc(100vh - ' + h + 'px)';
          });
        }
      `);
    });
  }

  win.webContents.session.setPermissionCheckHandler(() => true);
  win.webContents.session.setPermissionRequestHandler((wc, permission, callback) => callback(true));

  const ctx = { win, tray, serverPort: port, settings, isWebCodecs, isFFmpegCapture, isGstWebRTC, isHandheld, isPortrait, isGamescopeEnv, isSteamDeckHardware, scheduleGamescopeRefocus, refocusGamescopeWindow };
  registerIpcHandlers(ctx);

  let _resizeSaveTimer = null;
  win.on('resize', () => {
    if (!win || win.isFullScreen() || win.isMaximized() || isFullscreen || isPortrait || isGamescopeEnv) return;
    const [w, h] = win.getSize();
    clearTimeout(_resizeSaveTimer);
    _resizeSaveTimer = setTimeout(() => {
      if (!win || win.isFullScreen() || win.isMaximized()) return;
      settings.w = w; settings.h = h;
      saveSettings({ w, h });
    }, 200);
  });

  win.on('closed', () => { win = null; ctx.win = null; });
  win.on('moved', () => { if (win && !win.isDestroyed()) win.webContents.invalidate(); });

  if (!isGamescopeEnv && !isArcadeWorker) {
    const trayIcon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'assets', 'NearcadeLogo.png')).resize({ height: 22 });
    tray = new Tray(trayIcon);
    ctx.tray = tray;
    tray.setToolTip('Nearcade');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show Dashboard', click: () => { if (win) { win.show(); win.focus(); } else createWindow(); } },
      { type: 'separator' },
      { label: 'Quit', click: () => { app.isQuiting = true; app.quit(); } },
    ]));
    tray.on('click', () => { if (win) { win.isVisible() ? win.hide() : win.show(); } });
  }

  win.on('close', (e) => {
    if (!app.isQuiting) {
      if (isGamescopeEnv || isArcadeWorker || !settings.tray) {
        app.isQuiting = true;
        app.quit();
      } else {
        e.preventDefault();
        win.hide();
        if (tray && tray.displayBalloon) tray.displayBalloon({ title: 'Nearcade', content: 'Running in background.' });
      }
    }
  });

  try { os.setPriority(process.pid, os.constants.priority.PRIORITY_HIGH); } catch (_) { }

  win.webContents.setWindowOpenHandler(({ url, features }) => {
    if (url.includes('localhost:') || url.includes('127.0.0.1:') || url === 'about:blank') {
      let width = 600, height = 500;
      if (features) {
        const wMatch = features.match(/width=(\d+)/);
        const hMatch = features.match(/height=(\d+)/);
        if (wMatch) width = parseInt(wMatch[1]);
        if (hMatch) height = parseInt(hMatch[1]);
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width, height,
          autoHideMenuBar: true,
          frame: !features?.includes('frame=no'),
          backgroundColor: '#000000',
          webPreferences: {
            nodeIntegration: features?.includes('nodeIntegration=yes') || false,
            contextIsolation: !features?.includes('contextIsolation=no')
          }
        }
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('before-input-event', (event, input) => {
    if ((input.control && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12') {
      if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
      else win.webContents.openDevTools({ mode: 'detach' });
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.warn('[electron] Renderer process gone:', details.reason);
    if (details.reason !== 'clean-exit' && serverCore && serverCore.cleanup) {
      serverCore.cleanup(true);
    }
  });

  // Monitor GPU process health
  app.on('gpu-process-crashed', (_event, killed) => {
    console.error('\n[electron] ⚠ GPU process crashed!');
    console.error('  Reason: ' + (killed ? 'killed by OS' : 'crashed'));
    console.error('  This may be due to:');
    console.error('    - Outdated GPU drivers');
    console.error('    - Missing GPU libraries (libgbm1, libxshmfence1)');
    console.error('    - Hardware acceleration disabled by OS');
    console.error('\n[electron] Attempting to continue with software rendering...');
  });
}


app.whenReady().then(() => {
  const { session } = require('electron');
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['Bypass-Tunnel-Reminder'] = 'true'; // Cloudflare / Localtunnel
    details.requestHeaders['ngrok-skip-browser-warning'] = 'true'; // Ngrok
    callback({ requestHeaders: details.requestHeaders });
  });

  // --- Windows GPU adapter classification ---
  // After Electron has initialized, interrogate which GPU adapter(s) it landed on.
  // We classify the setup so the System Doctor can surface actionable warnings:
  //
  //   dGPU only      → ideal, DXGI capture will work
  //   hybrid (iGPU+dGPU) → fine IF Electron is on the display-owning adapter (our fix ensures this)
  //   iGPU only      → less ideal but workable (only one adapter, no ambiguity)
  //   APU            → AMD/Intel CPU-integrated graphics with no discrete GPU.
  //                    Capture works but encoding throughput is limited; warn the user.
  //   nothing active → all GPUs report active:false (the original bug symptom) → error
  //
  // Result is stored in process.env so server.js / system-doctor.js can read it
  // without needing Electron IPC from within the Node-side module.
  if (process.platform === 'win32') {
    app.getGPUInfo('basic').then((gpuInfo) => {
      try {
        const gpus = (gpuInfo && gpuInfo.gpuDevice) ? gpuInfo.gpuDevice : [];

        // Vendor ID constants (decimal from Electron's GPU info)
        const VENDOR_INTEL  = 32902;  // 0x8086
        const VENDOR_AMD    = 4098;   // 0x1002
        const VENDOR_NVIDIA = 4318;   // 0x10DE
        const VENDOR_MS_SW  = 5140;   // 0x1414 — Microsoft Basic Display / WARP software renderer

        const activeGpus = gpus.filter(g => g.active);
        const allGpus    = gpus.filter(g => g.vendorId !== VENDOR_MS_SW); // exclude software renderer
        const hasActive  = activeGpus.length > 0;

        const hasIntel  = allGpus.some(g => g.vendorId === VENDOR_INTEL);
        const hasNvidia = allGpus.some(g => g.vendorId === VENDOR_NVIDIA);
        const hasAmd    = allGpus.some(g => g.vendorId === VENDOR_AMD);
        const hasDiscrete = hasNvidia || (hasAmd && allGpus.length > 1);

        // APU: AMD-only with a single physical adapter (no discrete partner).
        // Also covers Intel-only machines with no dGPU.
        const isApu = (hasAmd && !hasNvidia && allGpus.length === 1) ||
                      (hasIntel && !hasNvidia && !hasAmd && allGpus.length === 1);
        const isHybrid = (hasIntel && hasDiscrete) || (hasAmd && hasNvidia);
        const isDgpuOnly = hasDiscrete && !hasIntel;

        let gpuClass = 'unknown';
        if (allGpus.length === 0) {
          gpuClass = 'none_active';
        } else if (isHybrid) {
          gpuClass = 'hybrid';
        } else if (isDgpuOnly) {
          gpuClass = 'dgpu';
        } else if (isApu) {
          gpuClass = 'apu';
        } else if (!hasActive) {
          // Hardware GPUs enumerated, but Chromium basic GPUInfo hasn't activated an adapter context yet
          gpuClass = hasDiscrete ? 'hybrid' : 'igpu';
        } else {
          gpuClass = 'igpu';
        }

        const summary = {
          gpuClass,
          hasActive,
          isHybrid,
          isApu,
          devices: gpus.map(g => ({
            vendor: g.vendorId,
            device: g.deviceId,
            active: g.active,
          })),
        };

        process.env.NEARCADE_GPU_INFO = JSON.stringify(summary);

        const classLabel = {
          none_active: 'NO ACTIVE GPU DETECTED — DXGI capture will fail',
          apu:         'APU (integrated-only) — capture works, encoding throughput limited',
          hybrid:      'Hybrid GPU (iGPU + dGPU) — DXGI requires display-owning adapter (adapter selection is now left to OS)',
          dgpu:        'Discrete GPU only — optimal for capture and encoding',
          igpu:        'Integrated GPU only — capture works, no discrete GPU detected',
          unknown:     'GPU topology unknown',
        }[gpuClass] || gpuClass;

        console.log(`[electron] Windows GPU class: ${classLabel}`);
        console.log(`[electron] Active GPU devices: ${gpus.map(g =>
          `(Vendor: ${g.vendorId}, Device: ${g.deviceId}, Active: ${g.active})`
        ).join(' | ')}`);

        if (gpuClass === 'none_active') {
          console.error('[electron] WARNING: All GPU devices report Active: false. DXGI Desktop Duplication may fail on every capture path. Check GPU driver installation.');
        }
        if (gpuClass === 'apu') {
          console.warn('[electron] INFO: APU detected — no discrete GPU present. Video encoding will use the CPU-integrated graphics engine. For best streaming quality, an external GPU is recommended but not required.');
        }
      } catch (gpuErr) {
        console.warn('[electron] GPU classification failed:', gpuErr.message);
      }
    }).catch(e => console.warn('[electron] getGPUInfo failed:', e.message));
  }

  createWindow();

  const { dialog, globalShortcut } = require('electron');
  let isPanicActive = false;

  globalShortcut.register('CommandOrControl+Shift+Backspace', () => {
    isPanicActive = !isPanicActive;
    console.log(`\n[electron] PANIC MODE ${isPanicActive ? 'ACTIVATED' : 'DEACTIVATED'}`);
    if (serverCore && serverCore.toUinput) {
      serverCore.toUinput({ type: 'panic_toggle', enabled: isPanicActive });
    }
  });

  if (settings.checkForUpdates !== false) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;

      autoUpdater.on('update-downloaded', (info) => {
        console.log('[electron] Update downloaded:', info.version);
        if (win && !win.isDestroyed()) {
          win.webContents.send('update-ready', info.version);

          win.webContents.executeJavaScript(`
            if (!document.getElementById('ns-update-btn') && window.electronAPI) {
              const btn = document.createElement('button');
              btn.id = 'ns-update-btn';
              btn.innerHTML = 'Update Required (' + '${info.version}' + ')';
              btn.style.cssText = 'position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:999999;padding:12px 24px;background:#d32f2f;color:#fff;border:none;border-radius:8px;font-family:monospace;font-weight:bold;cursor:pointer;box-shadow:0 8px 16px rgba(0,0,0,0.5);';
              btn.onclick = () => window.electronAPI.installUpdate();
              document.body.appendChild(btn);
            }
          `).catch(() => { });
        }
      });

      autoUpdater.checkForUpdatesAndNotify().catch(e => console.error('[electron] Auto-update check failed:', e));
    } catch (e) {
      console.error('[electron] autoUpdater error:', e);
    }
  }
});

app.on('will-quit', () => {
  if (app.isReady()) {
    const { globalShortcut } = require('electron');
    globalShortcut.unregisterAll();
  }
  if (serverCore && serverCore.cleanup) serverCore.cleanup(true);
});

let _isCleanupDelayDone = false;
app.on('before-quit', (e) => {
  if (!_isCleanupDelayDone) {
    e.preventDefault();
    try { if (win && !win.isDestroyed()) win.hide(); } catch (_) {}
    if (serverCore && serverCore.cleanup) serverCore.cleanup(true);
    setTimeout(() => {
      _isCleanupDelayDone = true;
      app.quit();
    }, 120);
  }
});

app.on('window-all-closed', () => app.quit());

app.on('second-instance', (_event, argv) => {
  if (win) {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }

  if (!win || !serverPort) return;
  
// 1. Handle custom 'openremoteplay://' protocol links
  const nearcadeArg = argv.find(a => a.startsWith('openremoteplay://'));
  if (nearcadeArg) {
    try {
      const urlObj = new URL(nearcadeArg);
      if (urlObj.hostname === 'join' || urlObj.pathname.includes('join')) {
        const targetUrl = urlObj.searchParams.get('url');
        if (targetUrl) {
          console.log('[Protocol] Deep link join received:', targetUrl);
          const isUrl = targetUrl.startsWith('http://') || targetUrl.startsWith('https://');
          const viewerUrl = isUrl
            ? `http://localhost:${serverPort}/?client=1&compat=1&host=${encodeURIComponent(targetUrl)}`
            : `http://localhost:${serverPort}/?client=1&compat=1&host=${encodeURIComponent('p2p://' + targetUrl)}`;
          win.loadURL(viewerUrl);
          return;
        }
      }
    } catch (e) {
      console.error('[Protocol] Failed to parse openremoteplay:// URI:', e.message);
    }
  }

  // 2. Handle legacy Discord 'Ask to Join' protocol
  const joinArg = argv.find(a => a.startsWith('discord-'));
  if (!joinArg) return;

  try {
    const url = new URL(joinArg);
    const secret = url.searchParams.get('secret');
    if (!secret || secret === 'none') return;

    console.log('[Discord] Ask-to-Join received, secret:', secret);

    const isUrl = secret.startsWith('http://') || secret.startsWith('https://');
    const viewerUrl = isUrl
      ? `http://localhost:${serverPort}/?client=1&compat=1&host=${encodeURIComponent(secret)}`
      : `http://localhost:${serverPort}/?client=1&compat=1&host=${encodeURIComponent('p2p://' + secret)}`;

    win.loadURL(viewerUrl);
  } catch (e) {
    console.error('[Discord] Failed to parse join URI:', e.message);
  }
});
