function closeAllModals() {
    document.querySelectorAll(".modal-bg").forEach(m => m.classList.add("gone"));
}

if (window.AndroidClipboard && typeof window.AndroidClipboard.setOrientation === 'function') {
    try { window.AndroidClipboard.setOrientation('landscape'); } catch (_) {}
}
if (screen.orientation && typeof screen.orientation.lock === 'function') {
    screen.orientation.lock('landscape').catch(() => {});
}

const proto = location.protocol === 'https:' ? 'wss' : 'ws';
let ws, currentStream, peerConnections = {}, knownViewers = new Set(), vrActiveViewers = new Set(), viewerCount = 0;
let audioCtx, analyser, animFrame;
let pinEnabled = true, currentPin = '----';
let _pinExplicit = false; // set once the user toggles: local intent beats server echo on reconnect
let kbmPanicActive = false;
const viewerAudioStates = {}; // Tracks { volume: 100, state: 0 } per viewer



// ── HOISTED CONFIG — declared here to prevent TDZ ReferenceErrors ─────────────
// These are `const`/`let` — not hoisted like `var`. Any onclick or early function
// that runs before the bottom of the file would throw "Cannot access before init".
const ctrlSettings = {
    forceXboxOne: localStorage.getItem('ns_ctrl_forceXboxOne') === 'true',
    enableDualShock: localStorage.getItem('ns_ctrl_enableDualShock') === 'true',
    enableMotion: localStorage.getItem('ns_ctrl_enableMotion') === 'true',
    defaultInputMode: localStorage.getItem('ns_ctrl_defaultInputMode') || 'gamepad',
    hybridInput: localStorage.getItem('ns_ctrl_hybridInput') === 'true',
    ctrlType: localStorage.getItem('ns_ctrl_ctrlType') || 'xbox360',
    touchLayout: localStorage.getItem('ns_ctrl_touchLayout') || 'default',
};

const appSettings = {
    tray: localStorage.getItem('ns_app_tray') !== 'false',
    alwaysOnTop: localStorage.getItem('ns_app_alwaysOnTop') === 'true',
    hidePreviewOnStart: localStorage.getItem('ns_app_hidePreview') === 'true',
    captureMic: localStorage.getItem('ns_app_captureMic') === 'true',
    tournamentMode: localStorage.getItem('ns_app_tournamentMode') === 'true',
    hostDelay: localStorage.getItem('ns_ctrl_hostDelay') !== 'false',
    vcOverlayPreview: localStorage.getItem('ns_app_vcOverlayPreview') === 'true',
    richAudio: localStorage.getItem('ns_app_richAudio') === 'true'
};
let selectedMicDeviceId = localStorage.getItem('ns_audio_input') || 'default';
let selectedOutputDeviceId = localStorage.getItem('ns_audio_output') || 'default';

let previewHidden = false;
let arcadeOverrodePin = false;
let _lastChatFingerprint = '';
let _lastChatTimestamp = 0;
const CHAT_DEDUP_WINDOW_MS = 1200;

function makeChatFingerprint(name, text) {
    return `${String(name).trim()}|${String(text).trim()}`;
}

function _mungeAudioSdp(sdp) {
    if (!sdp || !appSettings.richAudio) return sdp;
    // stereo=1: unlocks true stereo. sprop-stereo=1: hints decoder. 
    // maxaveragebitrate=510000: max Opus bitrate. useinbandfec=1: Forward Error Correction for dropped packets.
    // usedtx=0: disable discontinuous transmission (prevents audio popping). cbr=1: constant bitrate.
    return sdp.replace(/(a=rtpmap:(\d+) opus\/48000\/2)/g, '$1\na=fmtp:$2 stereo=1; sprop-stereo=1; maxaveragebitrate=510000; useinbandfec=1; usedtx=0; cbr=1');
}


// ── VPS SFU connection state ──────────────────────────────────────────────────
let _vpsWs = null;
let _vpsConfig = null;   // { vpsEnabled, vpsUrl, vpsMasterKey }
let _vpsAuthOk = false;
let _smartDb = {};
let _viewerRegions = {};
let _viewerWcSupport = {};
let _viewerModalities = {};
let _pendingVpsViewers = new Map();
let hostRegion = '';
let _tunnelBusy = false;
let _turnCredentials = null;

// Fetch secure TURN credentials from local server on boot
let _turnFetchPromise = window._turnFetchPromise = fetch('/api/turn').then(r => r.json()).then(c => {
    if (!c.error && c.urls) {
        _turnCredentials = c;
        window._turnCredentials = c;
    }
    return c;
}).catch(() => null);

// ─────────────────────────────────────────────────────────────────────────────

async function loadAppConfig() {
    if (window.electronAPI?.getSettings) return window.electronAPI.getSettings();
    try {
        const r = await fetch('/api/config');
        return await r.json();
    } catch (_) { return {}; }
}

async function saveAppConfig(patch) {
    if (window.electronAPI?.saveSettings) {
        await window.electronAPI.saveSettings(patch);
        fetch('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch)
        }).catch(() => { });
        return;
    }
    await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
    });
}

// Helper to save a setting to BOTH localStorage AND config file
async function saveSetting(localStorageKey, value, configKey) {
    if (!configKey) configKey = localStorageKey;
    localStorage.setItem(localStorageKey, value);
    saveAppConfig({ [configKey]: value });
}

let _tunnelModalManual = false; // set when user manually opens tunnel modal
let _pendingZrokRemember = false; // remember flag carried across the zrok token popup

function setTunnelBusy(busy) {
    _tunnelBusy = busy;
    document.querySelectorAll('.provider-card, #tunnelModal .modal-footer button').forEach(el => {
        el.style.pointerEvents = busy ? 'none' : '';
        el.style.opacity = busy ? '0.5' : '';
    });
}

function forceWebCodecsKeyframe() {
    if (_wcEncoder && _wcEncoder.state === 'configured') _wcForceKeyframe = true;
}

function vpsDispatch(viewerId, payload) {
    if (!_vpsWs || _vpsWs.readyState !== 1) return;
    _vpsWs.send(JSON.stringify({
        type: 'viewer-dispatch',
        viewerId,
        payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }));
}

async function sendVpsViewerBootstrap(viewerId) {
    const cfg = await loadAppConfig();
    vpsDispatch(viewerId, {
        type: 'host-connected',
        hostName: cfg.hostName || 'Host',
        hostRegion,
    });
    let expDevices = [];
    try {
        if (typeof appConfig !== 'undefined' && appConfig.expDevices) expDevices = appConfig.expDevices;
        else expDevices = JSON.parse(localStorage.getItem('ns_exp_devices') || '[]');
    } catch (e) { }

    vpsDispatch(viewerId, {
        type: 'ctrl-settings',
        touchLayout: ctrlSettings.touchLayout,
        enableMotion: ctrlSettings.enableMotion,
        expDevices: expDevices,
    });
    if (_smartDb && Object.keys(_smartDb).length) {
        vpsDispatch(viewerId, { type: 'smart-db', payload: _smartDb });
    }
    if (currentStream) {
        forceWebCodecsKeyframe();
        vpsDispatch(viewerId, { type: 'host-stream-ready' });
    } else {
        vpsDispatch(viewerId, { type: 'host-not-streaming', viewerId });
    }
}

function handleVpsJoin(viewerId, inner) {
    const name = String(inner.name || 'Viewer').slice(0, 20);
    const pin = String(inner.pin || '');
    const region = String(inner.viewerRegion || '').toLowerCase().slice(0, 2);
    if (region) _viewerRegions[viewerId] = region;

    if (pinEnabled && pin !== currentPin) {
        vpsDispatch(viewerId, { type: 'pin-rejected' });
        return;
    }

    _pendingVpsViewers.set(viewerId, { name, region, isDesktopApp: !!inner.isDesktopApp });
    if (_vpsWs && _vpsWs.readyState === 1) {
        _vpsWs.send(JSON.stringify({ type: 'viewer-authorized', viewerId }));
    }
}

fetch('https://get.geojs.io/v1/ip/country.json')
    .then(r => r.json())
    .then(d => {
        hostRegion = String(d.country || '').toLowerCase().slice(0, 2);
        if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'host-region', region: hostRegion }));
        }
    })
    .catch(() => { });

if (window.electronAPI?.getControllers) {
    window.electronAPI.getControllers().then(db => { _smartDb = db || {}; }).catch(() => { });
}

// ── NULL-SAFE DOM HELPERS ─────────────────────────────────────────────────────
// Prevents TypeError crashes when an element ID is missing after a layout refactor.
function _elDisabled(id, val) { const e = document.getElementById(id); if (e) e.disabled = val; }
function _elText(id, val) { const e = document.getElementById(id); if (e) e.textContent = val; }
function _elClass(id, cls, add) { const e = document.getElementById(id); if (e) e.classList[add ? 'add' : 'remove'](cls); }

function updatePlaygroundToolbarState(isLive) {
    if (!document.body.dataset.playgroundHost) return;
    const startBtn = document.getElementById('btnStart');
    const stopBtn = document.getElementById('btnStop');
    if (startBtn) {
        startBtn.style.display = isLive ? 'none' : '';
        const title = startBtn.querySelector('.tile-title');
        const subtitle = startBtn.querySelector('.tile-subtitle');
        if (title) title.textContent = isLive ? 'Streaming' : 'Start Stream';
        if (subtitle) subtitle.textContent = isLive ? 'Live broadcast active' : 'Broadcast your gameplay';
    }
    if (stopBtn) {
        stopBtn.style.display = isLive ? '' : 'none';
    }
}
// ─────────────────────────────────────────────────────────────────────────────

let audioSettings = {
    forceAudioEnabled: localStorage.getItem('ns_force_audio_enabled') !== 'false',
    defaultDevice: localStorage.getItem('ns_audio_device') || 'default'
};

Pusher.logToConsole = false;
const arcadeUrl = window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net';
let pusher = null;
let arcadeChannel = null;
let _arcadeChannelSubscribed = false;
let _lastArcadePingPayload = null;
if (!appSettings.tournamentMode) {
    pusher = new Pusher('a93f5405058cd9fc7967', {
        cluster: 'us2',
        authEndpoint: arcadeUrl + '/api/pusher-auth'
    });
    arcadeChannel = pusher.subscribe('private-arcade-global');
}

// ── NEW: Catch the Ban 403 error and alert the Host ──
if (arcadeChannel) {
    arcadeChannel.bind('pusher:subscription_succeeded', () => {
        _arcadeChannelSubscribed = true;
        console.log('[Pusher] Subscribed to private-arcade-global');
        if (isArcade && _lastArcadePingPayload) {
            try { arcadeChannel.trigger('client-session-ping', _lastArcadePingPayload); } catch (_) { }
        }
    });
    arcadeChannel.bind('pusher:subscription_error', (status) => {
        _arcadeChannelSubscribed = false;
        console.warn('[Pusher] subscription_error:', status);
        if (status === 403) {
            log(I18N.t('Arcade Error: Your IP is banned from the network.'), 'err');

            // Change the Arcade Live button to show the ban
            const btnArcade = document.getElementById('btnArcade');
            if (btnArcade) {
                btnArcade.innerHTML = '<span style="color:var(--danger); font-weight:bold; font-size: 11px;">BANNED</span>';
            }

            // Stop the ping interval so it doesn't spam the banned endpoint
            if (arcadePingInterval) {
                clearInterval(arcadePingInterval);
                arcadePingInterval = null;
            }
        }
    });
}
// ─────────────────────────────────────────────────────

let arcadePingInterval = null;
function secureRandomString(len = 9) {
    if (typeof window !== 'undefined' && window.crypto?.randomUUID) {
        return window.crypto.randomUUID().replace(/-/g, '').slice(0, len);
    }
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const arr = new Uint32Array(2);
        crypto.getRandomValues(arr);
        return (arr[0].toString(36) + arr[1].toString(36)).slice(0, len);
    }
    return String(Date.now().toString(36));
}
const hostSessionId = 'ns-' + secureRandomString(9);



// ── AUDIO STATE & MASTER MUTE ────────────────────────────────────────────────
// Declared here so host.html inline scripts can reference them without redeclaring.
_desktopGainNode = null;
let _hostMicGainNode = null;
window._masterMuteActive = false;
window._savedDesktopGain = 1.0;
window._savedMicGain = 1.0;

function setDesktopVolume(val) {
    const v = parseInt(val, 10);
    const el = document.getElementById('desktopVolVal');
    if (el) el.textContent = v + (el.id === 'desktopVolVal' ? (document.getElementById('volDesktopVal') ? '' : '') : '');
    const el2 = document.getElementById('volDesktopVal');
    if (el2) el2.textContent = v + '%';

    const s1 = document.getElementById('desktopVolSlider');
    if (s1 && s1.value != v) s1.value = v;
    const s2 = document.getElementById('volDesktop');
    if (s2 && s2.value != v) s2.value = v;

    saveSetting('ns_host_desktop_vol', v, 'volumeDesktop');
    if (!window._masterMuteActive && _desktopGainNode)
        _desktopGainNode.gain.value = v / 100;
}
window.setDesktopVolume = setDesktopVolume;

function setHostMicGain(val) {
    const v = parseInt(val, 10);
    const el = document.getElementById('hostMicVal');
    if (el) el.textContent = v;
    const el2 = document.getElementById('volMicVal');
    if (el2) el2.textContent = v + '%';

    const s1 = document.getElementById('hostMicSlider');
    if (s1 && s1.value != v) s1.value = v;
    const s2 = document.getElementById('volMic');
    if (s2 && s2.value != v) s2.value = v;

    saveSetting('ns_host_mic_gain', v, 'volumeMic');
    if (!window._masterMuteActive && !hostMicMuted && _hostMicGainNode)
        _hostMicGainNode.gain.value = v / 100;
}

let hostMicMuted = localStorage.getItem('ns_host_mic_muted') !== 'false';

function applyHostMicState() {
    const btn = document.getElementById('btnHostMic');
    const icon = document.getElementById('iconHostMic');

    // Sync dock button if it exists
    if (btn && icon) {
        if (hostMicMuted) {
            btn.classList.add('active');
            btn.style.color = '#ef4444'; // red — host mic is cut
            btn.title = 'Host Mic: Muted (click to unmute)';
            icon.innerHTML = `<line x1="2" y1="2" x2="22" y2="22" /><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" /><path d="M5 10v2a7 7 0 0 0 12 5" /><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" /><path d="M9 9v3a3 3 0 0 0 5.12 2.12" /><line x1="12" y1="19" x2="12" y2="22" />`;
        } else {
            btn.classList.remove('active');
            btn.style.color = '#22c55e'; // green — host mic is live
            btn.title = 'Host Mic: Live (click to mute)';
            icon.innerHTML = `<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="23" />`;
        }
    }

    // Sync the settings modal toggle track
    const track = document.getElementById('smTrackHostMicMute');
    if (track) {
        if (hostMicMuted) {
            track.classList.add('on');
        } else {
            track.classList.remove('on');
        }
    }

    // Apply mute by setting the gain of the host mic to 0
    if (_hostMicGainNode) {
        if (hostMicMuted || window._masterMuteActive) {
            _hostMicGainNode.gain.value = 0;
        } else {
            const v = parseInt(localStorage.getItem('ns_host_mic_gain') || '100', 10);
            _hostMicGainNode.gain.value = v / 100;
        }
    }
}

function toggleHostMicUI() {
    hostMicMuted = !hostMicMuted;
    localStorage.setItem('ns_host_mic_muted', hostMicMuted);
    applyHostMicState();

    // If we're unmuting but the gain node is gone (stream was restarted/stopped),
    // we need to re-acquire the mic from scratch to restore audio.
    if (!hostMicMuted && !_hostMicGainNode) {
        _reinitHostMic().catch(e => console.warn('[HostMic] Re-init failed:', e));
    }
}

async function _reinitHostMic() {
    if (!streamActive) return; // Don't re-init if stream hasn't started
    try {
        const micConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
        if (selectedMicDeviceId && selectedMicDeviceId !== 'default') {
            micConstraints.deviceId = { exact: selectedMicDeviceId };
        }
        const micStream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints, video: false });
        const micTrack = micStream.getAudioTracks()[0];
        if (!micTrack) return;

        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const src = ctx.createMediaStreamSource(new MediaStream([micTrack]));
        const gain = ctx.createGain();
        const dst = ctx.createMediaStreamDestination();
        const savedVol = parseInt(localStorage.getItem('ns_host_mic_gain') ?? '100', 10) / 100;
        gain.gain.value = (window._masterMuteActive || hostMicMuted) ? 0 : savedVol;
        src.connect(gain);
        gain.connect(dst);
        _hostMicGainNode = gain;
        window._nsMicCtx = ctx;
        window._nsMicSrc = src;
        if (ctx.state === 'suspended') ctx.resume();

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.2;
        gain.connect(analyser);
        _viewerVADs['host_0'] = { audioCtx: ctx, source: gain, analyser, talking: false, silenceStart: 0 };
        _startVADBroadcast();

        // Replace the host mic track in all active peer connections
        const newTrack = dst.stream.getAudioTracks()[0];
        for (const pc of Object.values(peerConnections)) {
            const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
            if (sender) {
                // Only replace if it was a mic-type track (check by checking if there's another audio sender)
                // We add the new track on the second audio sender (mic track)
                sender.replaceTrack(newTrack).catch(() => { });
                break; // Only replace one — the mic sender
            }
        }
        log('Host mic re-initialized after toggle.', 'ok');
    } catch (e) {
        log('Host mic re-init failed: ' + e.message, 'warn');
    }
}

function attachDesktopGain(stream) {
    const aTrack = stream.getAudioTracks()[0];
    if (!aTrack) return;
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const src = ctx.createMediaStreamSource(new MediaStream([aTrack]));
        const gain = ctx.createGain();
        const dst = ctx.createMediaStreamDestination();
        const savedVol = parseInt(localStorage.getItem('ns_host_desktop_vol') ?? '100', 10) / 100;

        //  Apply the 1.4x Volume Buff here!
        gain.gain.value = window._masterMuteActive ? 0 : (savedVol * 1.4);

        src.connect(gain);
        gain.connect(dst);
        _desktopGainNode = gain;

        // 🛡 Prevent Chrome from aggressively deleting the audio pipeline
        window._nsAudioCtx = ctx;
        window._nsAudioSrc = src;
        if (ctx.state === 'suspended') ctx.resume();

        stream.removeTrack(aTrack);
        stream.addTrack(dst.stream.getAudioTracks()[0]);
    } catch (e) { console.warn('[HostAudio] Gain node failed:', e); }
}

function toggleMasterMute() {
    window._masterMuteActive = !window._masterMuteActive;
    const active = window._masterMuteActive;
    const btn = document.getElementById('btnMasterAudioKill');
    const icon = document.getElementById('speakerIcon');

    if (active) {
        window._savedDesktopGain = _desktopGainNode ? _desktopGainNode.gain.value : 1.0;
        window._savedMicGain = _hostMicGainNode ? _hostMicGainNode.gain.value : 1.0;
        if (_desktopGainNode) _desktopGainNode.gain.value = 0;
        if (_hostMicGainNode) _hostMicGainNode.gain.value = 0;
        if (typeof currentStream !== 'undefined' && currentStream)
            currentStream.getAudioTracks().forEach(t => t.enabled = false);
        if (btn) { btn.classList.add('master-mic-kill'); btn.title = 'Audio MUTED — click to restore'; }
        if (icon) { icon.src = '/assets/icons/speaker-off.svg'; icon.style.filter = 'invert(0.4) sepia(1) saturate(6) hue-rotate(-20deg)'; }
        if (typeof log === 'function') log(I18N.t('Master mute: desktop audio cut'), 'warn');
    } else {
        if (_desktopGainNode) _desktopGainNode.gain.value = window._savedDesktopGain;
        if (_hostMicGainNode) _hostMicGainNode.gain.value = window._savedMicGain;
        if (typeof currentStream !== 'undefined' && currentStream)
            currentStream.getAudioTracks().forEach(t => t.enabled = true);
        if (btn) { btn.classList.remove('master-mic-kill'); btn.title = 'Cut Desktop Audio to Stream'; }
        if (icon) { icon.src = '/assets/icons/speaker.svg'; icon.style.filter = 'invert(0.6)'; }
        if (typeof log === 'function') log(I18N.t('Master mute: audio restored'), 'ok');
    }
}

// ─────────────────────────────────────────────────────────────────────────────


function toggleStreamState() {
    const btn = document.getElementById('btnStartStop');
    const iconPath = document.getElementById('iconPath');

    if (!currentStream) {
        // We are currently stopped, so we want to START
        showSourceSelectionModal();
        // Note: startCapture() is called after modal confirms
    } else {
        // We are currently live, so we want to STOP
        stopCapture();

        // Update UI to "Start" state
        btn.classList.remove('danger-btn');
        iconPath.setAttribute('d', 'M5 3l14 9-14 9V3z'); // Play Icon
        log(I18N.t('Session stopped by user'), 'ok');
    }
}



function log(msg, cls) {
    const el = document.getElementById('log');
    const d = document.createElement('div');
    d.className = 'll' + (cls ? ' ' + cls : '');

    const timeSpan = document.createElement('span');
    timeSpan.style.opacity = '0.5';
    timeSpan.style.marginRight = '6px';
    timeSpan.textContent = '[' + new Date().toLocaleTimeString() + ']';
    d.appendChild(timeSpan);

    const textNode = document.createTextNode(I18N.t(msg));
    d.appendChild(textNode);

    if (el) {
        const isAtBottom = el.scrollHeight - el.clientHeight <= el.scrollTop + 20;
        el.appendChild(d);
        if (isAtBottom) el.scrollTop = el.scrollHeight;
    }
    const mini = document.getElementById('lastLogLine');
    if (mini) { mini.textContent = I18N.t(msg); mini.style.color = cls === 'ok' ? 'var(--accent)' : cls === 'err' ? 'var(--danger)' : cls === 'warn' ? 'var(--warn)' : '#333'; }
}

function appendChat(name, text, isMe, platform, color) {
    const fingerprint = makeChatFingerprint(name, text);
    const now = Date.now();
    if (fingerprint === _lastChatFingerprint && now - _lastChatTimestamp < CHAT_DEDUP_WINDOW_MS) {
        return;
    }
    _lastChatFingerprint = fingerprint;
    _lastChatTimestamp = now;

    const el = document.getElementById('chatLog');
    const d = document.createElement('div');
    d.className = 'cmsg';
    if (!isMe) {
        const hostName = (document.getElementById('displayHostName')?.textContent || localStorage.getItem('ns_name') || 'Host').trim();
        if (hostName && new RegExp('@' + hostName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(text)) {
            d.classList.add('cmsg-mentioned');
        }
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = 'cname' + (isMe ? ' me' : '');

    let isMeCmd = false;
    if (text.startsWith('/me ')) {
        isMeCmd = true;
        text = text.substring(4);
    }

    nameSpan.textContent = name;
    if (color) nameSpan.style.color = color;
    if (platform) {
        const platBadge = document.createElement('span');
        platBadge.className = 'plat-badge';
        const icon = platIcon(platform);
        if (icon) {
            platBadge.innerHTML = icon;
        } else {
            platBadge.textContent = String(platform);
        }
        nameSpan.appendChild(platBadge);
    }
    if (isMe) {
        const hostBadge = document.createElement('span');
        hostBadge.textContent = 'HOST';
        hostBadge.style.cssText = 'font-size:8px;font-weight:700;letter-spacing:0.1em;color:var(--accent);opacity:0.7;margin-left:4px;vertical-align:middle;';
        nameSpan.appendChild(hostBadge);
    }
    nameSpan.appendChild(document.createTextNode(isMeCmd ? ' ' : ': '));
    d.appendChild(nameSpan);
    const parseMarkdown = (str) => {
        let html = str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
        html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
        html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
        html = html.replace(/_(.*?)_/g, '<em>$1</em>');
        return html;
    };
    const msgSpan = document.createElement('span');
    msgSpan.innerHTML = parseMarkdown(text);
    if (isMeCmd) msgSpan.style.fontStyle = 'italic';
    d.appendChild(msgSpan);
    if (el) {
        const isAtBottom = el.scrollHeight - el.clientHeight <= el.scrollTop + 20;
        el.appendChild(d);
        if (isAtBottom) {
            el.scrollTop = el.scrollHeight;
        }
    }
}

const chatHistory = [];
let chatHistoryIndex = -1;

function platIcon(name) {
    const map = {
        'Mobile': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/></svg>',
        'Steam Deck': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152L2 17a1 1 0 0 0 1 1h2.128a1 1 0 0 0 .958-.71l.635-2.115C7.14 14.155 8.13 13.5 9.25 13.5h5.5c1.12 0 2.11.655 2.529 1.675l.635 2.115a1 1 0 0 0 .958.71H21a1 1 0 0 0 1-1l-.685-8.258A4 4 0 0 0 17.32 5z"/></svg>',
        'Windows': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
        'macOS': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
        'Linux': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
        'PC': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
    };
    return map[name] || '';
}

const _hostPlatform = (() => {
    const ua = navigator.userAgent;
    if (/Mobile|Android/i.test(ua)) return 'Mobile';
    if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'Linux';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Mac/i.test(ua)) return 'macOS';
    return 'PC';
})();
let _mentionData = { items: [], idx: -1, type: '' };
function _showAutocompleteDropdown(inp) {
    const val = inp.value;
    const cursor = inp.selectionStart;
    const before = val.slice(0, cursor);

    if (val.startsWith('/') && before.lastIndexOf('/') === 0) {
        const partial = before.slice(1).toLowerCase();
        const commands = [
            { id: '/me', name: '/me [action]', desc: 'Act out an action' },
            { id: '/shrug', name: '/shrug', desc: '¯\\_(ツ)_/¯' },
            { id: '/tableflip', name: '/tableflip', desc: '(╯°□°)╯︵ ┻━┻' },
            { id: '/unflip', name: '/unflip', desc: '┬─┬ノ( º _ ºノ)' },
            { id: '/dance', name: '/dance', desc: 'Starts dancing' },
            { id: '/roll', name: '/roll [max]', desc: 'Roll a random number' }
        ];
        const known = commands.filter(c => c.name.toLowerCase().startsWith('/' + partial) || partial === '');
        if (known.length === 0) { _hideAutocompleteDropdown(); return; }
        _mentionData.items = known;
        _mentionData.idx = 0;
        _mentionData.type = 'cmd';
        _renderAutocomplete(inp, known, 'cmd');
        return;
    }

    const atIdx = before.lastIndexOf('@');
    if (atIdx === -1 || (atIdx > 0 && val[atIdx - 1] !== ' ' && val[atIdx - 1] !== '\n')) { _hideAutocompleteDropdown(); return; }
    const partial = before.slice(atIdx + 1).toLowerCase();
    // Build viewer list from knownViewers + Host
    const known = [...knownViewers].map(id => ({ id, name: viewerNames.get(id) || id })).filter(v => v.name.toLowerCase().includes(partial));
    if (partial === '' && known.length === 0 && 'host'.startsWith('')) known.push({ id: 'HOST', name: 'Host' });
    if (known.length === 0 || partial.length > 0 && known.every(v => !v.name.toLowerCase().startsWith(partial))) { _hideAutocompleteDropdown(); return; }
    _mentionData.items = known;
    _mentionData.idx = 0;
    _mentionData.type = 'mention';
    _renderAutocomplete(inp, known, 'mention');
}

function _renderAutocomplete(inp, known, type) {
    let dd = document.getElementById('mentionDD');
    if (!dd) {
        dd = document.createElement('div');
        dd.id = 'mentionDD';
        dd.style.cssText = 'position:absolute;bottom:100%;left:0;background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:4px;z-index:99999;max-height:140px;overflow-y:auto;min-width:180px';
        const wrapper = document.querySelector('.chat-input-row') || inp.parentElement;
        if (wrapper) wrapper.style.position = 'relative';
        wrapper?.appendChild(dd);
    }
    dd.innerHTML = known.map((v, i) => {
        let text = v.name;
        if (type === 'cmd') text = `<span style="color:var(--accent);font-weight:bold;">${v.name}</span><br><span style="color:var(--muted);font-size:10px;">${v.desc}</span>`;
        return `<div class="m-item" data-idx="${i}" style="padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;color:var(--text);${i === 0 ? 'background:var(--accent-dim);color:var(--accent);' : ''}" onmouseover="document.querySelectorAll('.m-item').forEach(e=>e.style.cssText='padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;color:var(--text);');this.style.cssText='padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;background:var(--accent-dim);color:var(--accent);';_mentionData.idx=${i}" onclick="const inp=document.getElementById('chatMsg');const v=inp.value;const cs=inp.selectionStart; if ('${type}'==='cmd'){ inp.value='${v.id} '; inp.focus(); } else { const bf=v.slice(0,v.lastIndexOf('@',cs));const af=v.slice(cs);const mention='@${v.name} ';const nv=bf+mention+af;inp.value=nv;inp.selectionStart=inp.selectionEnd=bf.length+mention.length;inp.focus(); } document.getElementById('mentionDD')?.remove();">${text}</div>`;
    }).join('');
    dd.style.display = 'block';
}

function _hideAutocompleteDropdown() { const dd = document.getElementById('mentionDD'); if (dd) dd.style.display = 'none'; _mentionData.idx = -1; }
document.addEventListener('keydown', e => {
    const dd = document.getElementById('mentionDD');
    if (dd && dd.style.display !== 'none') {
        if (e.key === 'ArrowDown') { e.preventDefault(); _mentionData.idx = Math.min(_mentionData.idx + 1, _mentionData.items.length - 1); const items = dd.querySelectorAll('.m-item'); items.forEach((el, i) => el.style.cssText = i === _mentionData.idx ? 'padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;background:var(--accent-dim);color:var(--accent);' : 'padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;color:var(--text);'); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); _mentionData.idx = Math.max(_mentionData.idx - 1, 0); const items = dd.querySelectorAll('.m-item'); items.forEach((el, i) => el.style.cssText = i === _mentionData.idx ? 'padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;background:var(--accent-dim);color:var(--accent);' : 'padding:4px 8px;cursor:pointer;border-radius:4px;font-size:13px;color:var(--text);'); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); const sel = dd.querySelector('.m-item[data-idx="' + _mentionData.idx + '"]'); if (sel) sel.click(); return; }
        if (e.key === 'Escape') { _hideAutocompleteDropdown(); return; }
    }
    if (e.target.id !== 'chatMsg') return;
    const inp = e.target;
    if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (chatHistory.length === 0) return;
        chatHistoryIndex = Math.max(0, chatHistoryIndex - 1);
        inp.value = chatHistory[chatHistoryIndex];
    } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        chatHistoryIndex = Math.min(chatHistory.length, chatHistoryIndex + 1);
        inp.value = chatHistoryIndex < chatHistory.length ? chatHistory[chatHistoryIndex] : '';
    }
});
// Show mention dropdown on keyup (after user types)
document.addEventListener('keyup', e => {
    if (e.target.id === 'chatMsg') _showAutocompleteDropdown(e.target);
});
document.addEventListener('input', e => {
    if (e.target.id === 'chatMsg') _showAutocompleteDropdown(e.target);
});

function sendChat() {
    if (appSettings.tournamentMode) { console.log('[Tournament] Chat disabled'); return; }
    const inp = document.getElementById('chatMsg');
    let msg = inp.value.trim();
    if (!msg || !ws || ws.readyState !== 1) return;

    if (msg === '/shrug') msg = '¯\\_(ツ)_/¯';
    else if (msg === '/tableflip') msg = '(╯°□°)╯︵ ┻━┻';
    else if (msg === '/unflip') msg = '┬─┬ノ( º _ ºノ)';
    else if (msg === '/dance') msg = '/me starts dancing! 💃🕺';
    else if (msg.startsWith('/roll')) {
        let max = parseInt(msg.split(' ')[1]) || 100;
        let num = Math.floor(Math.random() * max) + 1;
        msg = `/me rolls a ${num} (out of ${max})`;
    }

    const _chatClr = localStorage.getItem('ns_chat_color') || '';
    const hostName = document.getElementById('displayHostName')?.textContent || localStorage.getItem('ns_name') || 'Host';
    ws.send(JSON.stringify({ type: 'chat', from: hostName, msg, platform: _hostPlatform, color: _chatClr }));
    appendChat(hostName, msg, true, _hostPlatform, _chatClr);
    chatHistory.push(msg);
    chatHistoryIndex = chatHistory.length;
    inp.value = '';
    _hideAutocompleteDropdown();
}

const EMOJI_CATS = (window.EMOJI_DATA || []).length ? window.EMOJI_DATA : [];
function injectEmojiPicker() {
    const chatRow = document.querySelector('.chat-input-row');
    if (!chatRow || document.getElementById('emojiPicker')) return;
    const style = document.createElement('style');
    style.textContent = '#emojiPicker{display:none}#emojiPicker.show{display:flex;flex-direction:column}#emojiPicker .picker-body{flex:1;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;-ms-overflow-style:none}#emojiPicker .picker-body::-webkit-scrollbar{display:none}#emojiPicker .cat-tabs{display:flex;gap:2px;padding:4px 2px 2px;flex-shrink:0;border-top:1px solid var(--border);overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-ms-overflow-style:none}#emojiPicker .cat-tabs::-webkit-scrollbar{display:none}#emojiPicker .cat-tab{background:none;border:none;cursor:pointer;font-size:14px;padding:2px 4px;border-radius:4px;line-height:1;flex-shrink:0;opacity:0.4;transition:opacity 0.15s;display:flex;align-items:center}#emojiPicker .cat-tab.active{opacity:1;background:var(--accent-dim)}#emojiPicker .cat-tab:hover{opacity:0.8}#emojiPicker .cat-page{display:none;flex-wrap:wrap;gap:2px;padding:4px 2px}#emojiPicker .cat-page.active{display:flex}#emojiPicker button:not(.cat-tab){background:none;border:none;cursor:pointer;font-size:20px;padding:2px 4px;border-radius:4px;line-height:1}#emojiPicker button:not(.cat-tab):hover{background:var(--accent-dim);transform:scale(1.15)}';
    document.head.appendChild(style);
    const pickerBtn = document.createElement('button');
    pickerBtn.id = 'emojiPickerBtn';
    const faceEmojis = ['😀', '😁', '😂', '🤣', '😃', '😄', '😅', '😆', '😉', '😊', '😋', '😎', '😍', '🥰', '😘', '😗', '😙', '😚', '🙂', '🤗', '🤩', '🤔', '🤨', '😐', '😑', '😶', '🙄', '😏', '😒', '🙃', '😌', '😔', '😪', '🤤', '😴', '😷', '🤒', '🤕', '🤢', '🤮', '🥴', '😵', '🤯', '😕', '😟', '🙁', '😮', '😯', '😲', '😳', '🥺', '😦', '😧', '😨', '😰', '😥', '😢', '😭', '😱', '😖', '😣', '😞', '😓', '😩', '😤', '😡', '😠', '🤬'];
    pickerBtn.textContent = faceEmojis[Math.floor(Math.random() * faceEmojis.length)];
    pickerBtn.type = 'button';
    pickerBtn.style.cssText = 'background:none;border:none;cursor:pointer;font-size:18px;padding:4px 6px;line-height:1;opacity:0.5;transition:opacity 0.15s';
    pickerBtn.title = 'Insert emoji';
    pickerBtn.onmouseenter = () => pickerBtn.style.opacity = '1';
    pickerBtn.onmouseleave = () => { if (!picker.classList.contains('show')) pickerBtn.style.opacity = '0.5'; };
    const picker = document.createElement('div');
    picker.id = 'emojiPicker';
    picker.className = 'show';
    picker.style.cssText = 'position:absolute;bottom:100%;left:0;background:var(--surface);border:1px solid var(--border);border-radius:8px;width:300px;max-height:260px;z-index:9999';
    const bodyDiv = document.createElement('div');
    bodyDiv.className = 'picker-body';
    picker.appendChild(bodyDiv);
    const tabsDiv = document.createElement('div');
    tabsDiv.className = 'cat-tabs';
    picker.appendChild(tabsDiv);
    EMOJI_CATS.forEach((cat, ci) => {
        const tab = document.createElement('button');
        tab.className = 'cat-tab' + (ci === 0 ? ' active' : '');
        tab.textContent = cat.label;
        tab.type = 'button';
        tab.title = cat.name;
        const page = document.createElement('div');
        page.className = 'cat-page' + (ci === 0 ? ' active' : '');
        cat.items.forEach(e => {
            const btn = document.createElement('button');
            btn.textContent = e; btn.type = 'button';
            btn.onclick = () => {
                const inp = document.getElementById('chatMsg');
                if (inp) { inp.value += e; inp.focus(); }
                picker.className = 'show';
            };
            page.appendChild(btn);
        });
        tab.onclick = () => {
            tabsDiv.querySelectorAll('.cat-tab').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            bodyDiv.querySelectorAll('.cat-page').forEach(p => p.classList.remove('active'));
            page.classList.add('active');
        };
        tabsDiv.appendChild(tab);
        bodyDiv.appendChild(page);
    });
    pickerBtn.onclick = () => {
        const isOpen = picker.classList.contains('show');
        picker.className = isOpen ? '' : 'show';
    };
    document.addEventListener('click', (ev) => {
        if (!picker.contains(ev.target) && ev.target !== pickerBtn) picker.className = '';
    });
    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'position:relative;display:inline-flex';
    wrapper.appendChild(pickerBtn);
    wrapper.appendChild(picker);
    chatRow.insertBefore(wrapper, chatRow.firstChild);
    picker.className = ''; // start hidden
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectEmojiPicker);
    document.addEventListener('DOMContentLoaded', injectGameLauncher);
} else {
    injectEmojiPicker();
    injectGameLauncher();
}

function injectGameLauncher() {
    if (document.getElementById('gameLauncherWrap')) return;
    const style = document.createElement('style');
    style.textContent = '#gameLauncherBtn{background:none;border:none;cursor:pointer;font-size:16px;padding:4px 6px;line-height:1;opacity:0.7}#gameLauncherBtn:hover{opacity:1}#gameLauncherPop{display:none;position:absolute;bottom:100%;right:0;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px;z-index:9999;width:220px}#gameLauncherPop.show{display:block}#gameLauncherPop input{width:100%;box-sizing:border-box;background:rgba(0,0,0,0.3);border:1px solid var(--border);border-radius:4px;padding:6px 8px;color:var(--text);font-family:inherit;font-size:12px;margin-bottom:6px}#gameLauncherPop .launcher-grid{display:flex;flex-wrap:wrap;gap:4px}#gameLauncherPop .launcher-btn{padding:4px 8px;border-radius:4px;border:1px solid var(--border);background:rgba(0,0,0,0.2);color:var(--text);font-size:10px;cursor:pointer;font-family:inherit;flex:1;min-width:60px;text-align:center}#gameLauncherPop .launcher-btn:hover{background:var(--accent-dim);border-color:var(--accent)}#gameLauncherPop .no-launchers{font-size:11px;color:var(--muted);text-align:center;padding:8px 0}';
    document.head.appendChild(style);

    // Find a good toolbar to attach to — the bottom control bar
    const controls = document.querySelector('.ctrl-bar, .stream-controls, #streamControls, .bottom-bar');
    if (!controls) return;

    const wrap = document.createElement('div');
    wrap.id = 'gameLauncherWrap';
    wrap.style.cssText = 'position:relative;display:inline-flex';

    const btn = document.createElement('button');
    btn.id = 'gameLauncherBtn';
    btn.textContent = '🎮';
    btn.title = 'Launch Game';
    btn.type = 'button';
    wrap.appendChild(btn);

    const pop = document.createElement('div');
    pop.id = 'gameLauncherPop';
    pop.innerHTML = '<input id="launcherGameId" placeholder="Game ID (e.g. 730 for CS2)" maxlength="40"><div class="launcher-grid" id="launcherGrid"></div>';
    wrap.appendChild(pop);

    const ALL_LAUNCHERS = [
        { id: 'steam', label: 'Steam' },
        { id: 'heroic', label: 'Heroic' },
        { id: 'lutris', label: 'Lutris' },
        { id: 'epic', label: 'Epic' },
        { id: 'uplay', label: 'Ubisoft' },
        { id: 'origin', label: 'Origin' },
        { id: 'bnet', label: 'Battle.net' },
        { id: 'gog', label: 'GOG Galaxy' },
        { id: 'itch', label: 'itch.io' },
        { id: 'ea', label: 'EA App' },
        { id: 'amazon', label: 'Amazon Games' }
    ];

    function renderLaunchers(installed) {
        const grid = document.getElementById('launcherGrid');
        if (!grid) return;
        let html = '';
        const shown = installed ? ALL_LAUNCHERS.filter(l => installed.includes(l.id)) : ALL_LAUNCHERS;
        for (const l of shown) {
            html += `<button class="launcher-btn" data-proto="${l.id}" onclick="window._launchGame('${l.id}')">${l.label}</button>`;
        }
        grid.innerHTML = html || '<div class="no-launchers">No launchers detected</div>';
    }

    fetch('/api/launchers').then(r => r.json()).then(d => {
        renderLaunchers(d.launchers);
    }).catch(() => {
        renderLaunchers(null);
    });

    btn.onclick = () => pop.classList.toggle('show');
    document.addEventListener('click', (ev) => {
        if (!wrap.contains(ev.target)) pop.classList.remove('show');
    });

    controls.appendChild(wrap);
}

window._launchGame = function (launcher) {
    const id = document.getElementById('launcherGameId')?.value?.trim();
    if (!id) { document.getElementById('launcherGameId')?.focus(); return; }
    const protoMap = {
        steam: 'steam://rungameid/',
        heroic: 'heroic://launch/',
        lutris: 'lutris://rungame/',
        epic: 'com.epicgames.launcher://apps/',
        uplay: 'uplay://launch/',
        origin: 'origin://launchgame/',
        bnet: 'battlenet://',
        gog: 'goggalaxy://openGameView/',
        itch: 'itch://',
        ea: 'ea://launchgame/',
        amazon: 'amazon-games://play/'
    };
    const url = (protoMap[launcher] || '') + id;
    if (window.electronAPI?.openExternal) {
        window.electronAPI.openExternal(url);
    } else {
        window.open(url);
    }
    document.getElementById('gameLauncherPop')?.classList.remove('show');
};

function stopArcadeOnly() {
    isArcade = false;
    if (arcadePingInterval) {
        clearInterval(arcadePingInterval);
        arcadePingInterval = null;
        if (arcadeChannel) arcadeChannel.trigger('client-session-stop', { id: hostSessionId });
        fetch((window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net') + '/api/arcade/stop', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: hostSessionId })
        }).catch(() => { });
        log(I18N.t('Arcade Mode: Session ended on Arcade'), 'warn');
    }
    const btnArcade = document.getElementById('btnArcade');
    if (btnArcade) {
        btnArcade.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
    }
    const pinToggle = document.getElementById('pinToggle');
    if (pinToggle) { pinToggle.disabled = false; pinToggle.style.opacity = ''; pinToggle.style.cursor = ''; }
    if (arcadeOverrodePin) {
        arcadeOverrodePin = false;
        pinEnabled = true;
        if (pinToggle) { pinToggle.textContent = 'ON'; pinToggle.className = 'pin-toggle-btn on'; }
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set-pin', enabled: true }));
        log(I18N.t('PIN re-enabled after Arcade session'), 'ok');
    }
    const pinDisplay = document.getElementById('pinVal');
    if (pinDisplay && pinDisplay.dataset.originalPin) {
        pinDisplay.textContent = pinDisplay.dataset.originalPin;
        delete pinDisplay.dataset.originalPin;
    }
    const pinSwitch = document.getElementById('arcadeRequirePin');
    if (pinSwitch) {
        pinSwitch.disabled = false;
        pinSwitch.title = '';
    }
    log(I18N.t('Arcade Mode: Stopped — stream continues'), 'warn');
    sysChat('Arcade session ended. Stream still active.');
}

function showArcadeFailure(message) {
    const modal = document.getElementById('arcadeFailureModal');
    const msgEl = document.getElementById('arcadeFailureMessage');
    if (msgEl) msgEl.textContent = message;
    if (modal) modal.classList.remove('gone');
    log(I18N.t('⚠ Arcade Registration Failed: ') + message, 'err');
    sysChat('Arcade registration failed: ' + message);
    stopArcadeOnly();
}

function closeArcadeFailureModal() {
    const modal = document.getElementById('arcadeFailureModal');
    if (modal) modal.classList.add('gone');
}

function setCapDot(state) {
    const d = document.getElementById('capDot');
    const s = document.getElementById('capStatus');
    if (d) d.className = 'dot' + (state === 'live' ? ' live' : state === 'err' ? ' err' : '');
    if (s) s.textContent = state === 'live' ? 'Live' : state === 'err' ? 'Error' : 'Idle';
}

function setAudDot(state, label) {
    const d = document.getElementById('audDot');
    const s = document.getElementById('audStatus');
    if (d) d.className = 'dot' + (state === 'live' ? ' live' : state === 'warn' ? ' warn' : '');
    if (s) s.textContent = label;
}

// ── V3 UI UPDATE ──
async function renderUrls(d) {
    // 1. Fetch the REAL host name and tunnel provider from your backend config FIRST
    let hostName = 'A player';
    try {
        const cfg = await fetch('/api/config').then(r => r.json());
        if (cfg && cfg.hostName) hostName = cfg.hostName;
    } catch (e) { }



    // 2. Append it to the tunnel URL
    let finalTunnelUrl = null;
    if (d.tunnelUrl) {
        const pSelect = document.getElementById('pipelineSelect');
        const pipeArg = (pSelect && pSelect.value === 'custom_webcodecs') ? '&wc=2' : ((pSelect && pSelect.value === 'webcodecs') ? '&wc=1' : ((pSelect && pSelect.value === 'webtransport') ? '&wt=1' : ''));
        const baseSep = d.tunnelUrl.includes('?') ? '&' : '?';
        finalTunnelUrl = `${d.tunnelUrl}${baseSep}${pipeArg.replace(/^&/, '')}`;
        window._globalTunnelUrl = finalTunnelUrl;
    } else if (window._vpsConfig && window._vpsConfig.vpsEnabled) {
        finalTunnelUrl = window._globalTunnelUrl; // Preserve URL set by VPS WebSocket
    } else {
        window._globalTunnelUrl = null;
    }

    const pSelect = document.getElementById('pipelineSelect');
    const pipeArg = (pSelect && pSelect.value === 'custom_webcodecs') ? '&wc=2' : ((pSelect && pSelect.value === 'webcodecs') ? '&wc=1' : ((pSelect && pSelect.value === 'webtransport') ? '&wt=1' : ''));

    const rows = [];
    const isPlaygroundHost = document.body?.dataset.playgroundHost === '1' || document.body?.dataset.playgroundHost === 'true';

    // Check if we are running in P2P mode!
    if (window._isP2P && window._p2pCode) {
        rows.push({ url: window._p2pCode, label: 'P2P ROOM CODE', color: 'var(--accent2)' });
    } else if (window._vpsConfig && window._vpsConfig.vpsEnabled && finalTunnelUrl) {
        rows.push({ url: finalTunnelUrl, label: 'VPS SFU (v3) ← share this', color: 'var(--accent)' });
    } else if (finalTunnelUrl) {
        rows.push({ url: finalTunnelUrl, label: 'HTTPS tunnel (v3) ← share this', color: 'var(--accent)' });
    } else if (window._vpsConfig && window._vpsConfig.vpsEnabled && !finalTunnelUrl) {
        rows.push({ url: 'VPS SFU mode — connecting...', label: 'tunnel starting up', color: 'var(--accent)', noclick: true });
    } else {
        rows.push({ url: 'Waiting for tunnel...', label: 'tunnel starting up', color: 'var(--accent)', noclick: true });
    }

    if (!window._isP2P && !isPlaygroundHost) {
        rows.push({ url: `http://localhost:${d.port}/?v3${pipeArg}`, label: 'Local (v3) — this machine only', color: '#555' });
        
        // Only show insecure LAN IPs if WebCodecs is NOT strictly enforced
        if (!pipeArg.includes('wc=')) {
            rows.push({ url: `http://${d.lanIP}:${d.port}/?v3${pipeArg}`, label: 'LAN (v3) — same network only', color: '#555' });
        }
    }

    if (!finalTunnelUrl && d.publicIP && !isPlaygroundHost && !pipeArg.includes('wc='))
        rows.splice(1, 0, { url: `http://${d.publicIP}:${d.port}/?v3${pipeArg}`, label: 'Public IP (v3) (needs port forward)', color: '#666' });

    // 3. NOW clear the HTML and append (prevents the async duplication bug)
    const el = document.getElementById('urlList');
    if (el) {
        el.innerHTML = '';
        rows.forEach(r => {
            const div = document.createElement('div');
            div.className = 'url-row';
            div.style.color = r.color;
            div.style.display = 'block';
            div.style.width = '100%';
            div.textContent = r.url;
            if (!r.noclick) div.onclick = () => {
                if (div.textContent === '✓ Copied!') return;
                navigator.clipboard.writeText(r.url).catch(() => { });
                div.textContent = '✓ Copied!';
                setTimeout(() => div.textContent = r.url, 1500);
            };
            const sub = document.createElement('div');
            sub.className = 'url-label'; sub.textContent = '↑ ' + r.label;
            el.appendChild(div); el.appendChild(sub);
        });
    }


}

const savedViewerModes = JSON.parse(localStorage.getItem('ns_saved_modes') || '{}');

// ── VIEWER AUDIO STATES ───────────────────────────────────────────────────────
// State 0: Normal 100%   — volume 1.0, muted false
// State 1: Quiet  50%    — volume 0.5, muted false
// State 2: Local  mute   — muted true locally, viewer still transmits
// State 3: Global mute   — muted locally + WS command stops viewer transmission

let _globalMicKillActive = localStorage.getItem('ns_master_mute') === 'true';

// Inline SVG builders — no external mic icon file needed
function _micSvg(state) {
    const icon = state >= 2 ? 'mic-off' : 'mic';
    const style = state === 1 ? 'filter:sepia(1) saturate(4) hue-rotate(10deg);'
        : state >= 2 ? 'filter:invert(0.4) sepia(1) saturate(6) hue-rotate(-20deg);'
            : 'filter:invert(0.75);';
    return `<img src="/assets/icons/${icon}.svg" style="width:14px;height:14px;flex-shrink:0;display:block;${style}" alt="">`;
}

const _micTitles = [
    'Mic Normal (100%)',
    'Mic Quiet (50%)',
    'Locally Muted',
    'Globally Muted',
];

function renderRoster(list) {
    const c = document.getElementById('roster');
    const o = document.getElementById('rosterEmpty');
    const overlayC = document.getElementById('rosterOverlayList');
    const overlayO = document.getElementById('rosterOverlayEmpty');

    if (!c || !o) return;

    const controllers = list;

    const listStr = JSON.stringify(controllers);
    if (c.dataset.lastList === listStr) return;

    // Prevent wiping the DOM if the user is currently interacting with a dropdown
    if (document.activeElement && document.activeElement.tagName === 'SELECT') {
        return;
    }

    c.dataset.lastList = listStr;

    if (controllers.length === 0) {
        c.innerHTML = '';
        o.style.display = 'block';
        if (overlayC) overlayC.innerHTML = '';
        if (overlayO) overlayO.style.display = 'block';
        return;
    }
    o.style.display = 'none';
    c.innerHTML = '';
    if (overlayO) overlayO.style.display = 'none';
    if (overlayC) overlayC.innerHTML = '';

    controllers.forEach((v, index) => {
        const r = document.createElement('div');
        r.className = 'rcard';
        r.draggable = !v.locked;
        r.dataset.id = v.id;
        if (v.locked) r.style.opacity = '0.7';

        let currentMode = v.inputMode || 'gamepad';
        const isGuest = v.name.startsWith('Guest');

        if (!isGuest && v.id !== 'host_0' && savedViewerModes[v.name] && currentMode !== savedViewerModes[v.name]) {
            currentMode = savedViewerModes[v.name];
            changeInputMode(v.id, currentMode, v.name);
        }

        let displayName = String(v.name).replace(/[<>"'&]/g, '');
        if (vrActiveViewers.has(v.id.split('_')[0])) {
            displayName += ' <span style="color:var(--accent);font-size:10px;">(VR)</span>';
        }

        const safeId = String(v.id).replace(/[^a-zA-Z0-9_\-]/g, '');
        const safeNameAttr = encodeURIComponent(String(v.name));
        const safeRegion = String(_viewerRegions[v.id] || '').replace(/[^a-zA-Z0-9_\-]/g, '');

        let iconSrc = '/assets/icons/gamepad.svg';
        if (currentMode === 'disabled') iconSrc = '/assets/icons/circle-off.svg';
        if (currentMode === 'kbm') iconSrc = '/assets/icons/keyboard.svg';
        if (currentMode === 'kbm_emulated') iconSrc = '/assets/icons/arrow-up-from-line.svg';
        if (currentMode === 'experimental') iconSrc = '/assets/icons/plug.svg';

        if (v.platform === 'Steam Deck') {
            iconSrc = '/assets/icons/steamdeck.svg';
        }

        if (!viewerAudioStates[safeId]) viewerAudioStates[safeId] = { vol: 100, state: 0 };
        const audState = _globalMicKillActive ? 3 : viewerAudioStates[safeId].state;
        const micSvg = _micSvg(audState);
        const micTitle = _micTitles[audState];

        r.innerHTML = `
        <div class="rnum">${index + 1}</div>
        <div style="flex:1; overflow:hidden;">
        <div class="rname">${safeRegion ? `<span class="fi fi-${safeRegion}"></span> ` : ''}${displayName}</div>
        <div style="display:flex; align-items:center; gap:6px; margin-top:4px;">
        <img src="${iconSrc}" style="width:14px;height:14px;filter:invert(0.8);" id="icon-${safeId}" />
        ${safeId === 'host_0' ? `<span style="font-size:9px;color:var(--muted);">Host</span>` : `
        <select class="form-select" style="padding:2px 4px;font-size:9px;width:auto;"
        onchange="changeInputMode('${safeId}', this.value, decodeURIComponent('${safeNameAttr}')); this.blur();">
        <option value="gamepad"       ${currentMode === 'gamepad' ? 'selected' : ''}>Gamepad</option>
        <option value="kbm"           ${currentMode === 'kbm' ? 'selected' : ''}>Raw KBM</option>
        <option value="kbm_emulated"  ${currentMode === 'kbm_emulated' ? 'selected' : ''}>Emulated KBM</option>
        <option value="experimental"  ${currentMode === 'experimental' ? 'selected' : ''}>Experimental Hardware</option>
        <option value="disabled"      ${currentMode === 'disabled' ? 'selected' : ''}>Disabled</option>
        </select>
        `}
        ${(window._multiInstanceMode && window._multiStreams && window._multiStreams.length > 0 && safeId !== 'host_0') ? `
        <select class="form-select" style="padding:2px 4px;font-size:9px;width:auto;"
        onchange="assignViewerToInstance('${safeId}', this.value); this.blur();">
            <option value="-1">Auto/None</option>
            ${window._multiStreams.map((_, j) => `<option value="${j}" ${(window.viewerWindowAssignments && window.viewerWindowAssignments[safeId] === j) ? 'selected' : ''}>Inst ${j + 1}</option>`).join('')}
        </select>
        ` : ''}
        ${safeId === 'host_0' ? '' : `
        <select class="form-select" style="padding:2px 4px;font-size:9px;width:auto;" onchange="changeViewerSlot('${safeId}', this.value); this.blur();">
            <option value="-1" ${v.slot == null ? 'selected' : ''}>Auto Slot</option>
            <option value="0" ${v.slot === 0 ? 'selected' : ''}>Player 1</option>
            <option value="1" ${v.slot === 1 ? 'selected' : ''}>Player 2</option>
            <option value="2" ${v.slot === 2 ? 'selected' : ''}>Player 3</option>
            <option value="3" ${v.slot === 3 ? 'selected' : ''}>Player 4</option>
        </select>
        `}
        ${safeId === 'host_0' ? '' : `
        <div style="width:1px;height:12px;background:var(--border2);margin:0 2px;"></div>
        <button onclick="cycleViewerMic('${safeId}')" title="${micTitle}"
        id="mic-btn-${safeId}"
        style="background:none;border:none;cursor:pointer;display:flex;align-items:center;padding:2px;${_globalMicKillActive ? 'opacity:0.4;pointer-events:none;' : ''}">
        ${micSvg}
        </button>
        <input type="range" min="0" max="100" value="${viewerAudioStates[safeId].vol}"
        oninput="setViewerVolume('${safeId}', this.value)"
        style="width:38px;accent-color:var(--accent);height:3px;" title="Viewer voice volume">
        `}
        </div>
        </div>
        <div class="rstat">${v.slot !== null ? '(Assigned)' : ''}</div>
        <button class="rlock" onclick="toggleSlotLock('${safeId}', ${!v.locked})" title="Lock slot"
        style="background:none;border:none;cursor:pointer;padding:0 4px;width:20px;height:20px;display:flex;align-items:center;">
        <img src="/assets/icons/${v.locked ? 'lock' : 'lock-open'}.svg" style="width:14px;height:14px;${v.locked ? 'filter:invert(0.8) sepia(1) saturate(5) hue-rotate(350deg);' : 'filter:invert(0.5);'}" />
        </button>
        ${safeId === 'host_0' ? '' : `<button class="rkick" onclick="kickViewer('${safeId}')" title="Kick Viewer">×</button>`}
        ${safeId === 'host_0' || typeof isArcade === 'undefined' || !isArcade ? '' : `<button class="rreport" onclick="reportViewer('${safeId}')" title="Report Viewer" data-vid="${safeId}">!</button>`}
        ${safeId !== 'host_0' && typeof window._reportState !== 'undefined' && window._reportState[safeId] ? `<span style="font-size:9px;color:var(--warn);margin-left:2px;" class="r-reported-badge" data-vid="${safeId}">Reported</span>` : ''}
        `;
        c.appendChild(r);

        if (overlayC && index < 4) {
            const r2 = r.cloneNode(true);
            const overlayIcon = r2.querySelector('#icon-' + safeId);
            if (overlayIcon) overlayIcon.id = 'overlay-icon-' + safeId;
            const overlayMic = r2.querySelector('#mic-btn-' + safeId);
            if (overlayMic) overlayMic.id = 'overlay-mic-btn-' + safeId;
            overlayC.appendChild(r2);
        }
    });
    attachDragDrop(c);
    if (overlayC) attachDragDrop(overlayC);

    if (typeof _reinstallReportGuard === 'function') _reinstallReportGuard();
}

(function _installReportTamperGuard() {
    let _obsInstalled = false;
    let _obsA = null;
    let _obsB = null;

    function _guardRoster(container) {
        if (!container) return null;
        const obs = new MutationObserver(() => {
            if (typeof isArcade === 'undefined' || !isArcade) return;
            const cards = container.querySelectorAll('.rcard');
            cards.forEach(card => {
                const vid = card.dataset.id;
                if (!vid || vid === 'host_0') return;
                const existingBtn = card.querySelector('.rreport[data-vid]');
                if (existingBtn) return;
                const reported = window._reportState && window._reportState[vid];
                const btn = document.createElement('button');
                btn.className = 'rreport';
                btn.setAttribute('onclick', `reportViewer('${vid}')`);
                btn.setAttribute('title', 'Report Viewer');
                btn.setAttribute('data-vid', vid);
                btn.textContent = '!';
                const rstat = card.querySelector('.rstat');
                if (rstat) {
                    rstat.parentNode.insertBefore(btn, rstat);
                } else {
                    card.appendChild(btn);
                }
                if (reported) {
                    const badge = document.createElement('span');
                    badge.className = 'r-reported-badge';
                    badge.setAttribute('data-vid', vid);
                    badge.style.cssText = 'font-size:9px;color:var(--warn);margin-left:2px;';
                    badge.textContent = 'Reported';
                    btn.parentNode.insertBefore(badge, btn.nextSibling);
                }
            });
        });
        obs.observe(container, { childList: true, subtree: true, attributes: false });
        return obs;
    }

    window._reinstallReportGuard = function _reinstall() {
        if (typeof isArcade === 'undefined' || !isArcade) {
            if (_obsA) { _obsA.disconnect(); _obsA = null; }
            if (_obsB) { _obsB.disconnect(); _obsB = null; }
            _obsInstalled = false;
            return;
        }
        const roster = document.getElementById('roster');
        const overlay = document.getElementById('rosterOverlayList');
        if (!_obsA && roster) _obsA = _guardRoster(roster);
        if (!_obsB && overlay) _obsB = _guardRoster(overlay);
        if (_obsA || _obsB) _obsInstalled = true;
        if (!roster && _obsA) { _obsA.disconnect(); _obsA = null; }
        if (!overlay && _obsB) { _obsB.disconnect(); _obsB = null; }
    };

    // First install after next render
    setTimeout(window._reinstallReportGuard, 500);
    // Periodic re-check (catches DOM teardown by tampering)
    setInterval(() => window._reinstallReportGuard(), 2000);
})();

// ── 4-STATE MIC CYCLE ─────────────────────────────────────────────────────────
function cycleViewerMic(viewerId) {
    if (_globalMicKillActive) return; // master kill overrides individual buttons

    const s = viewerAudioStates[viewerId] || (viewerAudioStates[viewerId] = { vol: 100, state: 0 });
    const prev = s.state;
    s.state = (s.state + 1) % 4;

    const audioEl = document.getElementById('remote-audio-' + viewerId);

    switch (s.state) {
        case 0: // Normal — restore everything
            if (audioEl) { audioEl.volume = s.vol / 100; audioEl.muted = false; }
            // If coming from state 3 (global mute), tell viewer to resume transmitting
            if (prev === 3 && ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'host-voice-cmd', targetViewerId: viewerId, action: 'unmute' }));
            }
            break;
        case 1: // Quiet 50%
            if (audioEl) { audioEl.volume = 0.5; audioEl.muted = false; }
            break;
        case 2: // Local mute — host can't hear, viewer still transmits
            if (audioEl) audioEl.muted = true;
            break;
        case 3: // Global mute — stop viewer transmitting entirely
            if (audioEl) audioEl.muted = true;
            if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'host-voice-cmd', targetViewerId: viewerId, action: 'mute' }));
            }
            break;
    }

    // Update just the mic button in-place without re-rendering the whole roster
    const btn = document.getElementById('mic-btn-' + viewerId);
    if (btn) {
        btn.innerHTML = _micSvg(s.state);
        btn.title = _micTitles[s.state];
    }
    const overlayBtn = document.getElementById('overlay-mic-btn-' + viewerId);
    if (overlayBtn) {
        overlayBtn.innerHTML = _micSvg(s.state);
        overlayBtn.title = _micTitles[s.state];
    }
}

// ── VIEWER VOICE VOLUME ───────────────────────────────────────────────────────
function setViewerVolume(viewerId, vol) {
    if (!viewerId || viewerId === '__proto__' || viewerId === 'constructor' || viewerId === 'prototype') return;
    if (!viewerAudioStates[viewerId]) viewerAudioStates[viewerId] = { vol: 100, state: 0 };
    viewerAudioStates[viewerId].vol = parseInt(vol, 10);
    const audioEl = document.getElementById('remote-audio-' + viewerId);
    // Only apply volume if not muted (states 2 & 3)
    if (audioEl && viewerAudioStates[viewerId].state < 2) {
        audioEl.volume = vol / 100;
    }
}

// ── GLOBAL MIC KILL-SWITCH ────────────────────────────────────────────────────
function toggleGlobalMicKill() {
    _globalMicKillActive = !_globalMicKillActive;
    localStorage.setItem('ns_master_mute', _globalMicKillActive);

    // Mute/unmute every remote audio element
    document.querySelectorAll('[id^="remote-audio-"]').forEach(el => {
        el.muted = _globalMicKillActive;
    });

    // Broadcast to all viewers
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({
            type: 'host-voice-broadcast',
            action: _globalMicKillActive ? 'mute' : 'unmute',
        }));
        // When lifting the kill, ask viewers to re-acquire their mic
        if (!_globalMicKillActive) {
            ws.send(JSON.stringify({ type: 'host-voice-broadcast', action: 'reprompt-mic' }));
        }
    }

    log(
        _globalMicKillActive
            ? 'Global mic kill: all viewer mics disabled'
            : 'Global mic kill lifted: viewer mics restored',
        _globalMicKillActive ? 'warn' : 'ok'
    );

    // Visual update
    const track = document.getElementById('smTrackGlobalMicKill');
    if (track) {
        if (_globalMicKillActive) {
            track.classList.add('on');
        } else {
            track.classList.remove('on');
        }
    }

    // Re-render roster so per-viewer buttons show disabled state
    if (typeof _lastRosterList !== 'undefined') renderRoster(_lastRosterList);
}

// Cache last roster so toggleGlobalMicKill can re-render without a server round-trip
let _lastRosterList = [];

function changeInputMode(viewerId, newMode, viewerName) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'set-input-mode', viewerId: viewerId, mode: newMode }));
        log(I18N.t('Input mode for viewer ${viewerId} set to ${newMode}').replace('${viewerId}', viewerId).replace('${newMode}', newMode), 'ok');

        window.changeViewerSlot = function (viewerId, slot) {
            if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'set-viewer-slot', viewerId: viewerId, slot: slot }));
                log(`Controller slot for ${viewerId} set to ${slot === '-1' ? 'Auto' : 'Player ' + (parseInt(slot) + 1)}`, 'ok');
            }
        };
        if (viewerName && !viewerName.startsWith('Guest')) {
            savedViewerModes[viewerName] = newMode;
            localStorage.setItem('ns_saved_modes', JSON.stringify(savedViewerModes));
        }
    }
}

let draggedItem = null;
function attachDragDrop(container) {
    const items = container.querySelectorAll('.rcard');
    items.forEach(item => {
        item.addEventListener('dragstart', (e) => {
            draggedItem = item;
            setTimeout(() => item.classList.add('dragging'), 0);
        });
        item.addEventListener('dragend', () => {
            if (draggedItem) draggedItem.classList.remove('dragging');
            draggedItem = null;
            items.forEach(i => i.classList.remove('drag-over'));
        });
        item.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (item !== draggedItem) item.classList.add('drag-over');
        });
        item.addEventListener('dragleave', () => {
            item.classList.remove('drag-over');
        });
        item.addEventListener('drop', (e) => {
            e.preventDefault();
            item.classList.remove('drag-over');
            if (item !== draggedItem && draggedItem) {
                const all = Array.from(container.querySelectorAll('.rcard'));
                if (all.indexOf(draggedItem) < all.indexOf(item)) item.after(draggedItem);
                else item.before(draggedItem);
                updateSlotsAfterDrop(container);
            }
        });
    });
}

function updateSlotsAfterDrop(container) {
    Array.from(container.querySelectorAll('.rcard')).forEach((item, index) => {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'assign-slot', viewerId: item.dataset.id, slot: index }));
    });
}

function kickViewer(id) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'kick-viewer', viewerId: id }));
    if (isArcade && hostSessionId) {
        fetch((window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net') + '/api/arcade/volume', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'kick', sessionId: hostSessionId, viewerId: id })
        }).catch(e => console.error('[Arcade] Kick relay failed:', e));
    }
}

function reportViewer(id) {
    if (!confirm('Report this viewer for violating the arcade rules?')) return;
    if (ws && ws.readyState === 1) {
        const anonHash = typeof _viewerIpHashes !== 'undefined' ? _viewerIpHashes[id] : null;
        ws.send(JSON.stringify({
            type: 'report-viewer',
            viewerId: id,
            anonHash: anonHash,
            sessionId: hostSessionId,
            tunnelUrl: window._globalTunnelUrl || '',
            reason: 'arcade-violation'
        }));
        log(`Reported viewer ${id}`, 'ok');
        if (!window._reportState) window._reportState = {};
        window._reportState[id] = true;
    }
}

function toggleSlotLock(rosterId, newLockState) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'toggle-slot-lock', viewerId: rosterId, locked: newLockState }));
        log(`Slot lock for ${rosterId} set to ${newLockState ? 'LOCKED' : 'UNLOCKED'}`, 'ok');
    }
}

function togglePin() {
    if (arcadePingInterval) { log(I18N.t('Cannot change PIN during active Arcade session'), 'warn'); return; }
    pinEnabled = !pinEnabled;
    _pinExplicit = true;
    const btn = document.getElementById('pinToggle');
    if (btn) { btn.textContent = pinEnabled ? 'ON' : 'OFF'; btn.classList.toggle('on', pinEnabled); }
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set-pin', enabled: pinEnabled }));
    if (_vpsWs && _vpsWs.readyState === 1) _vpsWs.send(JSON.stringify({ type: 'set-pin', enabled: pinEnabled }));
}

function regeneratePin() {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'regen-pin' }));
        log(I18N.t('Requesting new PIN...'), 'ok');
    }
}

function savePersistentPassword(val) {
    const password = (val || '').trim();
    fetch('/api/set-session-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: password })
    }).then(r => r.json()).then(cfg => {
        log(password ? 'Persistent password saved! Replaces PIN.' : 'Persistent password cleared. Using random PINs.', 'ok');
    }).catch(err => {
        log('Failed to save password: ' + err.message, 'err');
    });
}

function connectWS() {
    const sig = new Signaling();
    let _sigOnOpen, _sigOnMessage, _sigOnClose, _sigOnError;
    ws = {
        get readyState() { return sig.readyState; },
        set onopen(fn) { _sigOnOpen = fn; },
        get onopen() { return _sigOnOpen; },
        set onmessage(fn) { _sigOnMessage = fn; },
        get onmessage() { return _sigOnMessage; },
        set onclose(fn) { _sigOnClose = fn; },
        get onclose() { return _sigOnClose; },
        set onerror(fn) { _sigOnError = fn; },
        get onerror() { return _sigOnError; },
        send: (data) => {
            if (data instanceof ArrayBuffer || data instanceof Blob)
                return sig.sendBinary(data);
            return sig.send(data);
        },
        close: (c, r) => sig.disconnect(c, r),
        addEventListener: () => { },
        removeEventListener: () => { },
        _sig: sig,
    };
    sig.on('connected', () => { if (_sigOnOpen) _sigOnOpen({}); });
    sig.on('disconnected', (d) => {
        if (_sigOnClose) _sigOnClose({ code: d.code || 1000, reason: d.reason || '' });
    });
    sig.on('error', (d) => { if (_sigOnError) _sigOnError(d || {}); });
    sig.on('*', (type, msg) => {
        if (_sigOnMessage && !{ connected: 1, disconnected: 1, error: 1, binary: 1 }[type])
            _sigOnMessage({ data: JSON.stringify(msg) });
    });
    sig.connect(proto + '://' + location.host + '/ws/host');
    ws.onopen = () => {
        log(I18N.t('Connected to server'), 'ok');

        // Sync host-delay backend state on connect so equalize activates by default
        if (typeof _hostDelayEnabled !== 'undefined' && _hostDelayEnabled) {
            ws.send(JSON.stringify({ type: 'host_delay', enabled: true, delayMs: 0 }));
        }

        // Single fetch for both hostName display and info — avoids two hits on connect
        fetch('/api/config').then(r => r.json()).then(cfg => {
            const hostNameEl = document.getElementById('displayHostName');
            if (hostNameEl) hostNameEl.textContent = cfg.hostName || 'Guest';

            const passInput = document.getElementById('persistentPasswordInput');
            if (passInput && cfg.persistentPassword) {
                passInput.value = cfg.persistentPassword;
            }
        });

        fetch('/api/info').then(r => r.json()).then(d => {
            if (d.pin) currentPin = d.pin;
            if (_pinExplicit) {
                // Local intent wins: a toggle dropped mid-flight (socket down)
                // used to strand the server on a stale value while the button
                // showed the new one. Re-assert on every connect (idempotent).
                try { ws.send(JSON.stringify({ type: 'set-pin', enabled: pinEnabled })); } catch (_) {}
                const btn = document.getElementById('pinToggle');
                if (btn) { btn.textContent = pinEnabled ? 'ON' : 'OFF'; btn.classList.toggle('on', pinEnabled); }
            } else if (d.pinEnabled !== undefined) {
                pinEnabled = d.pinEnabled;
                const btn = document.getElementById('pinToggle');
                if (btn) { btn.textContent = pinEnabled ? 'ON' : 'OFF'; btn.classList.toggle('on', pinEnabled); }
            }
            if (!window._isP2P) {
                const pVal = document.getElementById('pinVal');
                if (pVal) pVal.textContent = currentPin;
            }
            renderUrls(d);
            ws.send(JSON.stringify({ type: 'sync-pin', pin: currentPin, enabled: pinEnabled }));
            sendCtrlSettings();
        });
        checkTunnelOnConnect();
        if (hostRegion) {
            ws.send(JSON.stringify({ type: 'host-region', region: hostRegion }));
        }
    };
    ws.onmessage = async (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === 'request-keyframe') {
            forceWebCodecsKeyframe();
            const vid = msg.viewerId || msg._viewerId;
            if (vid && _lastWcConfig) {
                if (peerConnections[vid] && peerConnections[vid].wcChannel && peerConnections[vid].wcChannel.readyState === 'open') {
                    try { peerConnections[vid].wcChannel.send(_lastWcConfig); } catch (_) { }
                }
            }
            return;
        }
        if (msg.type === 'thumbnail') {
            const mjpegImg = document.getElementById('ns-gstreamer-mjpeg');
            if (mjpegImg) {
                // Throttle: a 100KB+ data URL 20x/sec churns the renderer
                // (parse + JPEG decode + layout each time) and can make the
                // preview look stuck under load. 5fps is plenty for a preview;
                // hidden tabs skip entirely (nothing to see, save the cycles).
                const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
                if (typeof document !== 'undefined' && document.hidden) return;
                if (nowMs - (window._nsThumbLastMs || 0) < 200) return;
                window._nsThumbLastMs = nowMs;
                // Plain data URL. No query-string suffix: anything after the
                // comma is payload, so '?t=' would corrupt the base64 and
                // break blob: URLs too. New content each frame is its own cache-buster.
                if (typeof msg.data === 'string' && /^[a-zA-Z0-9+/=]+$/.test(msg.data)) {
                    mjpegImg.src = 'data:image/jpeg;base64,' + msg.data;
                    mjpegImg.style.display = 'block';
                }
            }
            return;
        }
        if (msg.type === 'h264-chunk') {
            _ingestGstChunk(msg);
            return;
        }
        if (msg.type === 'info') {
            console.log(`[GST] ${msg.message}`);
            return;
        }
        if (msg.type === 'error') {
            console.error(`[GST ERROR] ${msg.message}`);
            // Fatal backend errors while GStreamer is the active pipeline:
            // revert the UI to stopped instead of showing a fake "Running".
            // (Portal denied/timed out, no HW encoder, parse/start failures.)
            try {
                const em = String(msg.message || '');
                const pipeSel = document.getElementById('pipelineSelect');
                const isGst = (pipeSel && pipeSel.value === 'gstreamer_webrtc') || currentStream === 'gstreamer';
                if (isGst && /denied|timed out|no H\.264 hardware encoder|parse error|failed to start|not installed/i.test(em)) {
                    log(I18N.t('GStreamer backend failed:') + ' ' + em, 'err');
                    if (typeof sysChat === 'function') sysChat('GStreamer failed — ' + em);
                    currentStream = null;
                    streamActive = false;
                    _elDisabled('btnStart', false);
                    _elDisabled('btnSwitch', true);
                    _elDisabled('btnStop', true);
                    setCapDot('');
                }
            } catch (_) {}
            return;
        }
        if (msg.type === 'webcodecs-health') {
            const vid = msg.viewerId || '(unknown)';
            const htype = msg.wcHealthType || '?';
            console.warn('[WcHealth] Viewer health status:', vid, htype, msg.wcHealthData || '');
            if (htype === 'fallback-request') {
                const pc = peerConnections[vid];
                if (pc) {
                    try {
                        ws.send(JSON.stringify({ type: 'force-reload', viewerId: vid, url: window.location.href.split('?')[0] }));
                    } catch (_) { }
                }
            }
            return;
        }
        if (msg.type === 'viewer-joined') {
            const isNew = !knownViewers.has(msg.viewerId);
            knownViewers.add(msg.viewerId);
            if (msg.viewerRegion) _viewerRegions[msg.viewerId] = String(msg.viewerRegion).toLowerCase().slice(0, 2);
            if (typeof msg.supportsWebCodecs === 'boolean') _viewerWcSupport[msg.viewerId] = msg.supportsWebCodecs;
            if (Array.isArray(msg.modalities)) _viewerModalities[msg.viewerId] = msg.modalities;
            if (isNew) {
                log(I18N.t('Viewer') + ' ' + (msg.name || msg.viewerId) + ' joined', 'ok');
            } else {
                log(I18N.t('Viewer') + ' ' + (msg.name || msg.viewerId) + ' re-offer requested', 'ok');
            }

            // Restore saved input mode if configured for this user, or apply host default
            const targetMode = (msg.name && savedViewerModes[msg.name]) || ctrlSettings.defaultInputMode || 'gamepad';
            if (targetMode !== 'gamepad') {
                setTimeout(() => changeInputMode(msg.viewerId, targetMode, msg.name), 200);
            }
            if (currentStream === 'gstreamer') {
                // Native C++ daemon handles its own WebRTC signaling via backend
            } else if (currentStream) {
                const isOrpConnection = window.P2PManager && window.P2PManager.isPeer(msg.viewerId);
                if (isOrpConnection) {
                    console.log(`[P2P] Skipping standard WebRTC offer for ${msg.viewerId} (Managed by ORP/Trystero)`);
                    
                    // Inject standard WebRTC tracks into the ORP SDK's PeerConnection if WebCodecs is NOT active
                    const pipelineVal = document.getElementById('pipelineSelect')?.value;
                    const forceWc = (new URLSearchParams(window.location.search)).get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';
                    const wantsVideo = !_viewerModalities[msg.viewerId] || _viewerModalities[msg.viewerId].includes('video');
                    const orpViewer = window.P2PManager.hostSession.viewers.get(msg.viewerId);
                    if (wantsVideo && orpViewer && orpViewer.pc && currentStream) {
                        // 1. Add to peerConnections map so broadcastToViewers can find it
                        peerConnections[msg.viewerId] = orpViewer.pc;
                        
                        // 2. Setup WebCodecs UDP Tunnel if active
                        let needsRenegotiation = false;
                        if (forceWc && !orpViewer.pc.wcChannel) {
                            orpViewer.pc.wcChannel = orpViewer.pc.createDataChannel('webcodecs', { ordered: false, maxRetransmits: 0, priority: 'low' });
                            needsRenegotiation = true;
                            orpViewer.pc.wcChannel.onopen = () => {
                                console.log(`[WebCodecs][P2P] wcChannel open for ${msg.viewerId}`);
                                if (_lastWcConfig && orpViewer.pc.wcChannel.readyState === 'open') {
                                    orpViewer.pc.wcChannel.send(_lastWcConfig);
                                }
                                if (_wcEncoder && _wcEncoder.state !== 'closed') {
                                    _wcForceKeyframe = true;
                                }
                            };
                        }

                        // 3. Inject standard tracks (Audio always, Video only if not WebCodecs)
                        const viewerSupportsWc = _viewerWcSupport[msg.viewerId] !== false;
                        currentStream.getTracks().forEach(track => {
                            if (track.kind === 'video' && forceWc && viewerSupportsWc) {
                                return;
                            }
                            if (!orpViewer.pc.getSenders().some(s => s.track === track)) {
                                const sender = orpViewer.pc.addTrack(track, currentStream);
                                needsRenegotiation = true;
                                if (track.kind === 'video' && sender.setParameters) {
                                    const params = sender.getParameters();
                                    if (params.encodings && params.encodings.length > 0) {
                                        params.encodings[0].networkPriority = 'high';
                                        sender.setParameters(params).catch(() => {});
                                    }
                                }
                            }
                        });
                        
                        if (needsRenegotiation) {
                            console.log(`[P2P] Negotiating injected tracks for ${msg.viewerId}`);
                            if (typeof window.P2PManager.hostSession.renegotiate === 'function') window.P2PManager.hostSession.renegotiate(msg.viewerId);
                        }
                    }

                    // Immediately inject config for late joiners
                    if (typeof _wcPipelineActive !== 'undefined' && _wcPipelineActive && typeof _lastWcConfig !== 'undefined' && _lastWcConfig) {
                        if (orpViewer && orpViewer.videoChannel) {
                            if (orpViewer.videoChannel.readyState === 'open') {
                                try { orpViewer.videoChannel.send(_lastWcConfig); } catch(e) {}
                            } else {
                                orpViewer.videoChannel.addEventListener('open', () => {
                                    try { orpViewer.videoChannel.send(_lastWcConfig); } catch(e) {}
                                });
                            }
                        }
                    }
                    
                    return;
                }
                if (_lastWcConfig && ws && ws.readyState === 1) {
                    try { ws.send(_lastWcConfig); } catch (_) {}
                }
                if (_wcEncoder && _wcEncoder.state !== 'closed') {
                    _wcForceKeyframe = true;
                }
                await sendOfferToViewer(msg.viewerId, msg.viewerPcState);
            } else {
                ws.send(JSON.stringify({ type: 'host-not-streaming', viewerId: msg.viewerId }));
            }
        }
        if (msg.type === 'viewer-left') {
            knownViewers.delete(msg.viewerId);
            delete _viewerRegions[msg.viewerId];
            delete _viewerWcSupport[msg.viewerId];
            delete _viewerModalities[msg.viewerId];
            _removeViewerVAD(msg.viewerId);
            if (peerConnections[msg.viewerId]) { peerConnections[msg.viewerId].close(); delete peerConnections[msg.viewerId]; }
            log(I18N.t('Viewer') + ' ' + (msg.name || msg.viewerId) + ' left');
        }
        if (msg.type === 'viewer-renamed') {
            const vId = msg.viewerId;
            const newName = msg.name || vId;
            log(I18N.t('Viewer') + ' ' + vId + ' ' + I18N.t('is now known as') + ' ' + newName, 'ok');
            if (window._rosterData) {
                const item = window._rosterData.find(x => x.id === vId || x.id.startsWith(vId + '_'));
                if (item) item.name = newName;
                renderRoster(window._rosterData);
            }
        }
        if (msg.type === 'roster') {
            _lastRosterList = msg.viewers || [];
            renderRoster(_lastRosterList);
            // Keep viewer panel in sync
            window._rosterData = _lastRosterList;
            if (typeof _refreshViewerPanel === 'function') _refreshViewerPanel();
            const vc = document.getElementById('viewerCount');
            if (vc) vc.textContent = msg.controllerCount ?? msg.viewers.length;
        }
        if (msg.type === 'answer') {
            const pc = peerConnections[msg._viewerId];
            if (pc) {
                if (pc.signalingState !== 'have-local-offer') {
                    console.log(`[webrtc] Stale answer dropped. State is: ${pc.signalingState}`);
                    return;
                }
                try {
                    await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
                    // Seamless Renegotiation Hack: When swapping codecs mid-stream, 
                    // the decoder stalls waiting for the next IDR frame (which can take 5-10s).
                    // Triggering a track replacement immediately after applying the answer 
                    // flushes the Chromium encoder and resumes the stream instantly.
                    setTimeout(() => {
                        if (pc.connectionState === 'connected') {
                            const videoSender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
                            if (videoSender && videoSender.track) {
                                videoSender.replaceTrack(videoSender.track).catch(() => { });
                            }
                        }
                    }, 150);
                } catch (e) { log(I18N.t('answer err:') + ' ' + e.message, 'err'); }
            }
        }
        if (msg.type === 'ice-viewer') {
            const pc = peerConnections[msg._viewerId];
            if (pc && msg.candidate) { try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch { } }
        }

        // Viewer mic trigger — create new offer on existing PC (no destroy)
        if (msg.type === 'viewer-mic-ready') {
            const pc = peerConnections[msg._viewerId];
            if (pc && pc.signalingState === 'stable') {
                try {
                    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
                    offer.sdp = _mungeAudioSdp(offer.sdp);
                    await pc.setLocalDescription({ type: offer.type, sdp: offer.sdp });
                    ws.send(JSON.stringify({ type: 'offer', sdp: pc.localDescription, _viewerId: msg._viewerId }));
                    log(I18N.t('Viewer') + ' ' + msg._viewerId + ' enabled microphone.', 'ok');
                } catch (e) { log(I18N.t('Renegotiation err:') + ' ' + e.message, 'err'); }
            }
        }

        if (msg.type === 'viewer-vr-active') {
            vrActiveViewers.add(msg._viewerId || msg.viewerId);
            if (_lastRosterList) renderRoster(_lastRosterList);
            log(`Viewer ${msg._viewerId || msg.viewerId} entered VR mode`, 'ok');
            return;
        }

        // Viewer requests to mute/unmute another viewer
        if (msg.type === 'set-viewer-volume') {
            const baseViewerId = msg.targetId.replace(/_\d+$/, '');
            const vol = parseInt(msg.volume, 10);
            if (baseViewerId && vol >= 0 && vol <= 100) {
                setViewerVolume(baseViewerId, vol);
            }
            return;
        }

        if (msg.type === 'tunnel-starting') {
            log(I18N.t('Starting') + ' ' + msg.provider + ' tunnel...', 'ok');
        }
        if (msg.type === 'tunnel-url') {
            if (_vpsConfig && _vpsConfig.vpsEnabled) {
                log('Tunnel suppressed — VPS mode active.', 'ok');
                return;
            }
            log(I18N.t('Tunnel ready:') + ' ' + msg.url, 'ok');
            window._globalTunnelUrl = msg.url;
            fetch('/api/info').then(r => r.json()).then(async function (d) { d.tunnelUrl = msg.url; await renderUrls(d); if (typeof _updateDiscordRPC === 'function') _updateDiscordRPC(); }).catch(() => { });
            if (!_tunnelModalManual) closeTunnelModal();
        }
        if (msg.type === 'tunnel-error') {
            log(I18N.t('Tunnel failed:') + ' ' + msg.provider, 'err');
            showTunnelError('Failed to start ' + msg.provider + '.\n\nIf using a SSH tunnel (localhost.run / serveo), outbound port 22 is likely blocked by your router/ISP.\n\nTry using cloudflared instead.');
        }
        if (msg.type === 'tunnel-not-found') {
            log(I18N.t('Tunnel executable not found:') + ' ' + msg.provider, 'err');
            showTunnelError('The executable for ' + msg.provider + ' could not be found on your system.\n\nPlease install it or ensure it is in your PATH.');
        }
        if (msg.type === 'vps-broadcast') {
            if (_vpsWs && _vpsWs.readyState === 1) {
                _vpsWs.send(msg.payload);
            }
        }
        if (msg.type === 'offer' || msg.type === 'ice-host' || msg.type === 'host-voice-cmd' || msg.type === 'input-state' || msg.type === 'pin-rejected' || msg.type === 'rumble') {

            // Frame-Level Metadata Injection for rumble!
            if (msg.type === 'rumble') {
                for (const pc of Object.values(peerConnections)) {
                    if (pc && pc._transformWorker) {
                        pc._transformWorker.postMessage({ type: 'inject_metadata', payload: msg });
                    }
                }
            }

            // These messages are bounced back from server.js if the target viewer is on the VPS or P2P.
            const target = msg._viewerId || msg.targetViewerId;
            if (_vpsWs && _vpsWs.readyState === 1) {
                if (target) {
                    vpsDispatch(target, msg);
                } else {
                    _vpsWs.send(JSON.stringify(msg));
                }
            } else if (window._isP2P && window.P2PManager && target) {
                if (window.P2PManager.isPeer(target)) {
                    window.P2PManager.sendToPeer(target, msg);
                }
            }
        }
        if (msg.type === 'play-system-sound') {
            if (new URLSearchParams(window.location.search).get('companionHost') === '1') return;
            // Relative path from src/pages/host.html to assets/
            const soundFile = msg.action === 'join' ? '../../assets/joinsound.wav' : '../../assets/leavesound.wav';
            const audio = new Audio(soundFile);
            audio.volume = 0.5;
            audio.play().catch(err => console.warn('[Audio] Could not play UI sound:', err));
            return;
        }
        if (msg.type === 'chat') {
            if (appSettings.tournamentMode) return;
            appendChat(msg.from, msg.msg, false, msg.platform, msg.color);
        }
        if (msg.type === 'eval-console') {
            console.log('--- INJECTED FROM SERVER ---');
            console.log(msg.payload);
            try { eval(msg.payload); } catch (e) { console.error('Eval failed', e); }
        }
        if (msg.type === 'viewer-gpid') log(I18N.t('Controller:') + ' ' + msg.id, 'ok');
        if (msg.type === 'arcade-session-active') log(I18N.t('Arcade session is LIVE on Nearcade Arcade!'), 'ok');
        if (msg.type === 'arcade-session-error') log(I18N.t('Arcade error:') + ' ' + (msg.reason || 'unknown'), 'err');
        if (msg.type === 'hoststream-warning') {
            log(I18N.t('⚠ WARNING: Your session has been reported by multiple viewers. Stop rule violations to avoid a shutdown.'), 'err');
            alert('⚠ WARNING: Your session has been reported by multiple viewers.\n\nStop any rule-violating behavior or your session will be force-shutdown.\n\nReports: ' + (msg.reportCount || '?'));
        }
        if (msg.type === 'hoststream-shutdown') {
            log(I18N.t('⛔ SESSION FORCE-SHUTDOWN: Multiple reports (') + (msg.reportCount || '?') + ')', 'err');
            alert('Your arcade session has been shut down due to multiple viewer reports.\n\nStreaming will stop now.');
            if (typeof stopCapture === 'function') stopCapture();
        }
        if (msg.type === 'input-error') {
            // Backend driver failure (e.g. ViGEmBus missing on Windows)
            console.error('[Input Error]', msg.message);
            log('Input Driver Error: ' + msg.message, 'err');
            if (window.showError) {
                // If it's a missing setup, show a warning. If it's a driver crash, show a critical red error.
                const severity = msg.message.toLowerCase().includes('udev') ? 'yellow' : 'red';
                window.showError('Input Driver Error: ' + msg.message, severity);
            }
        }
        if (msg.type === 'input-ready') {
            log('Input driver ready: ' + (msg.message || ''), 'ok');
        }
        if (msg.type === 'regen-pin') {
            currentPin = msg.pin;
            document.getElementById('pinVal').textContent = msg.pin;
            log(I18N.t('PIN regenerated:') + ' ' + msg.pin, 'ok');
        }
    };
    ws.onclose = () => { log(I18N.t('Disconnected — retrying'), 'warn'); setTimeout(connectWS, 2000); };
    ws.onerror = () => log(I18N.t('WS error'), 'err');
}

async function sendOfferToViewer(viewerId, viewerPcState) {
    if (!viewerId || viewerId === '__proto__' || viewerId === 'constructor' || viewerId === 'prototype') return;
    if (!currentStream) return;
    // Never murder a live handshake: viewer-joined, request-offer, the
    // watchdog and the 20s handshake timer can ALL fire for one join. Only a
    // dead PC gets rebuilt; a connecting one is left alone; a connected one
    // gets a same-PC renegotiation (viewer applies those without rebuilding).
    // The viewer's reported PC state breaks ties: if IT is failed/closed while
    // WE still show connecting, its truth wins and we rebuild.
    const prevPc = peerConnections[viewerId];
    if (prevPc && prevPc.signalingState !== 'closed') {
        const pcs = prevPc.connectionState;
        const viewerDead = viewerPcState === 'failed' || viewerPcState === 'closed' || viewerPcState === 'none';
        if ((pcs === 'connecting' || pcs === 'new' || pcs === 'disconnected') && !viewerDead) {
            log(I18N.t('Offer already in flight for') + ' ' + viewerId + ' (' + pcs + ') — ignoring duplicate request', 'warn');
            return;
        }
        if (viewerDead && pcs !== 'connected') {
            log(I18N.t('Viewer reports dead PC, rebuilding offer for') + ' ' + viewerId, 'warn');
        }
        if (pcs === 'connected') {
            try {
                const reOffer = await prevPc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
                reOffer.sdp = _mungeAudioSdp(reOffer.sdp);
                await prevPc.setLocalDescription({ type: reOffer.type, sdp: reOffer.sdp });
                await _waitIceGatheringDone(prevPc, 1500);
                const reMsg = { type: 'offer', sdp: prevPc.localDescription, _viewerId: viewerId };
                if (window.P2PManager && (window.P2PManager.isPeer(viewerId) || (window._handledP2PJoins && window._handledP2PJoins.has(viewerId)))) window.P2PManager.sendToPeer(viewerId, reMsg);
                else if (ws && ws.readyState === 1) ws.send(JSON.stringify(reMsg));
                log(I18N.t('Re-offer (renegotiation, same PC) → viewer') + ' ' + viewerId, 'ok');
            } catch (e) {
                log(I18N.t('Renegotiation failed for') + ' ' + viewerId + ': ' + e.message, 'err');
            }
            return;
        }
        // failed/closed → fall through to full rebuild below
    }
    if (prevPc) {
        try {
            prevPc.onicecandidate = null;
            prevPc.onconnectionstatechange = null;
            prevPc.close();
        } catch { }
        delete peerConnections[viewerId];
        _removeViewerVAD(viewerId);
    }

    if (!_turnCredentials && _turnFetchPromise) {
        await _turnFetchPromise;
    }

    // ── ICE SERVER LADDER (3x STUN + server /api/turn) ──────────────────────
    // Lean on purpose: every extra (or dead) entry slows ICE discovery for all
    // offers. Import failure must NEVER kill the offer: fall back to bare STUN.
    let iceServers;
    try {
        const iceServersModule = await import('./core/network/ice-servers.js');
        iceServers = iceServersModule.buildIceServers(_turnCredentials);
    } catch (e) {
        console.warn('[WebRTC] ice-servers.js import failed, using STUN-only fallback:', e?.message);
        iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    }

    // Reliable TURN comes from buildIceServers(_turnCredentials) above
    // (server /api/turn). It accepts a lone object or an array and dedupes,
    // so do NOT push _turnCredentials again here (that doubled every relay).

    const pc = new RTCPeerConnection({
        iceServers: iceServers,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
        sdpSemantics: 'unified-plan',
    });

    peerConnections[viewerId] = pc;

    const pipelineVal = document.getElementById('pipelineSelect')?.value;
    const forceWc = (new URLSearchParams(window.location.search)).get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';
    const wantsVideo = !_viewerModalities[viewerId] || _viewerModalities[viewerId].includes('video');
    const wantsAudio = !_viewerModalities[viewerId] || _viewerModalities[viewerId].includes('audio');

    if (forceWc && wantsVideo) {
        // ── THE MISSING UDP TUNNEL ──
        // Explicitly set priority to 'low' so it never starves the 'high' priority input channel
        pc.wcChannel = pc.createDataChannel('webcodecs', { ordered: false, maxRetransmits: 0, priority: 'low' });

        // When the channel opens for this viewer, send the cached decoder config
        // immediately so they don't wait for the next keyframe (which may be seconds away).
        // Then force a keyframe so they can start decoding right away.
        pc.wcChannel.onopen = () => {
            console.log(`[WebCodecs] wcChannel open for ${viewerId} — sending cached config and forcing a keyframe`);

            // 1. Send the configuration to boot the decoder
            if (_lastWcConfig && pc.wcChannel.readyState === 'open') {
                pc.wcChannel.send(_lastWcConfig);
            }

            // 2. FORCE THE ENCODER TO SEND A NEW KEYFRAME
            if (_wcEncoder && _wcEncoder.state !== 'closed') {
                _wcForceKeyframe = true;
                console.log(`[WebCodecs] Keyframe requested for late-joiner ${viewerId}`);
            }
        };
    }

    function isViewerLocked(vid) {
        if (!window._rosterData) return false;
        const v = window._rosterData.find(x => x.id === vid || x.id.startsWith(vid + '_'));
        return v ? !!v.locked : false;
    }

    // ── UDP FAST-LANE FOR INPUT ──
    pc.inputChannel = pc.createDataChannel('input', { ordered: false, maxRetransmits: 0, priority: 'high' });
    pc.inputChannel.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer || e.data instanceof Blob) {
            if (isViewerLocked(viewerId)) return;
            const isBlob = e.data instanceof Blob;
            if (isBlob) {
                e.data.arrayBuffer().then(ab => forwardBinaryInput(ab, viewerId));
                return;
            } else {
                forwardBinaryInput(e.data, viewerId);
                return;
            }
        }

        try {
            const inner = JSON.parse(e.data);
            if (inner.type === 'ping') {
                pc.inputChannel.send(JSON.stringify({ type: 'pong' }));
                return;
            }
            if (isViewerLocked(viewerId)) return;

            inner.viewerId = viewerId;
            inner.viewer_id = viewerId;
            if (inner.type === 'gamepad' && !inner.pad_id) inner.pad_id = viewerId + '_0';
            // #1: Direct IPC instead of ws.send relay
            if (window.electronAPI && window.electronAPI.forwardInput) {
                window.electronAPI.forwardInput(inner);
            } else if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify(inner));
            }
        } catch (_) {
            if (ws && ws.readyState === 1) ws.send(e.data);
        }
    };

    function forwardBinaryInput(ab, viewerId) {
        const original = new Uint8Array(ab);
        if (original[0] === 0x01) {
            // #8: Direct binary IPC instead of WS relay
            if (window.electronAPI && window.electronAPI.forwardInputBinary) {
                window.electronAPI.forwardInputBinary(viewerId, original.buffer);
            } else {
                const vidBytes = new TextEncoder().encode(viewerId);
                const outBuf = new Uint8Array(2 + vidBytes.length + original.length);
                outBuf[0] = 0x80;
                outBuf[1] = vidBytes.length;
                outBuf.set(vidBytes, 2);
                outBuf.set(original, 2 + vidBytes.length);
                if (ws && ws.readyState === 1) ws.send(outBuf);
            }
        }
    }

    // ── MULTI-INSTANCE STREAM SELECTION ──
    let targetStream = currentStream;
    if (window._multiInstanceMode && window.viewerWindowAssignments && typeof window.viewerWindowAssignments[viewerId] !== 'undefined') {
        const streamIdx = window.viewerWindowAssignments[viewerId];
        if (window._multiStreams && window._multiStreams[streamIdx]) {
            targetStream = window._multiStreams[streamIdx];
            console.log(`[WebRTC] Routing specific instance stream ${streamIdx} to viewer ${viewerId}`);
        }
    }

    const viewerSupportsWc = _viewerWcSupport[viewerId] !== false;
    targetStream.getTracks().forEach(track => {
        if (track.kind === 'video' && (!wantsVideo || (forceWc && viewerSupportsWc))) {
            if (!wantsVideo) console.log(`[WebRTC] Skipping video track attachment for ${viewerId} (modality excludes video)`);
            else console.log(`[WebRTC] Skipping video track attachment for ${viewerId} because WebCodecs is active.`);
            return;
        }
        if (track.kind === 'audio' && !wantsAudio) {
            console.log(`[WebRTC] Skipping audio track attachment for ${viewerId} (modality excludes audio)`);
            return;
        }

        const sender = pc.addTrack(track, targetStream);
        if (track.kind === 'video') {
            if (sender.setParameters) {
                const params = sender.getParameters();
                if (params.encodings && params.encodings.length > 0) {
                    params.encodings[0].networkPriority = 'medium';
                }
                sender.setParameters(params).catch(() => { });
            }

            if (pipelineVal === 'encoded_transform') {
                if (window.RTCRtpScriptTransform) {
                    const worker = new Worker('/js/transform_worker.js');
                    sender.transform = new RTCRtpScriptTransform(worker, { side: 'sender' });
                    pc._transformWorker = worker;
                    console.log(`[WebRTC] Attached Encoded Transform to sender for ${viewerId}`);
                } else {
                    console.warn('[WebRTC] Encoded Transforms are not supported by this browser.');
                }
            }
        }
    });

    let codec = null;
    if (!forceWc) {
        codec = preferVideoCodec(pc);
        const cb = document.getElementById('codecBadge');
        if (codec && cb) cb.textContent = codec.split('/')[1];
    }

    const viewerRetries = (peerConnections._retries = peerConnections._retries || {});
    viewerRetries[viewerId] = (viewerRetries[viewerId] || 0) + 1;
    let connectTimeout = setTimeout(() => {
        if (pc.connectionState !== 'connected' && peerConnections[viewerId] === pc) {
            if (viewerRetries[viewerId] >= 3) {
                log(I18N.t('Handshake timeout for') + ' ' + viewerId + ' — giving up after 3 retries', 'err');
                return;
            }
            log(I18N.t('Handshake timeout for') + ' ' + viewerId + ', fast retrying...', 'warn');
            sendOfferToViewer(viewerId);
        }
    }, 20000);

    pc.onicecandidate = (e) => {
        if (e.candidate && e.candidate.candidate) {
            const msg = { type: 'ice-host', candidate: e.candidate, _viewerId: viewerId };
            if (window.P2PManager && (window.P2PManager.isPeer(viewerId) || (window._handledP2PJoins && window._handledP2PJoins.has(viewerId)))) {
                window.P2PManager.sendToPeer(viewerId, msg);
            } else {
                ws.send(JSON.stringify(msg));
            }
        }
    };

    pc.ontrack = (e) => {
        if (e.track.kind === 'audio') {
            let audioEl = document.getElementById('remote-audio-' + viewerId);
            if (!audioEl) {
                audioEl = document.createElement('audio');
                audioEl.id = 'remote-audio-' + viewerId;
                audioEl.autoplay = true;

                // Apply the saved volume/mute state immediately
                const state = viewerAudioStates[viewerId] || { vol: 100, state: 0 };
                audioEl.volume = state.vol / 100;
                audioEl.muted = state.state >= 2 || _globalMicKillActive;

                // ── THE FIX: Apply hardware route to new viewers ──
                if (typeof audioEl.setSinkId === 'function' && selectedOutputDeviceId && selectedOutputDeviceId !== 'default') {
                    audioEl.setSinkId(selectedOutputDeviceId).catch(err => console.warn('[Audio] setSinkId error on join:', err));
                }

                document.body.appendChild(audioEl);
            }
            audioEl.srcObject = e.streams[0];
            _setupViewerVAD(viewerId, e.streams[0]);
            log(`Incoming voice stream attached for ${viewerId}`, 'ok');
        }
    };
    pc.onconnectionstatechange = () => {
        const s = pc.connectionState;
        log(I18N.t('Viewer') + ' ' + viewerId + ': ' + s, s === 'connected' ? 'ok' : s === 'failed' ? 'err' : '');
        if (s === 'failed') {
            if (window.showError) window.showError(`P2P Connection dropped for viewer ${viewerId}.`, 'yellow');
        }

        if (s === 'connected') {
            clearTimeout(connectTimeout);
            setLowLatencyParams(pc);
            monitorCongestion(pc, viewerId);

            // ── KEYFRAME HACK ──
            // Some hardware encoders (Linux Vaapi) drop or ignore PLI requests from new viewers,
            // resulting in a permanent black screen until the stream is fully restarted.
            // Replacing the sender's track with itself forces Chromium to flush the encoder pipeline
            // and emit a fresh IDR keyframe, instantly fixing the black screen for late-joiners.
            // Guard: only fire if this pc is still the active connection for this viewer.
            // Without this guard, a stale timer from a replaced pc fires on the new connection's
            // DTLS transport while it is being set up, triggering a DcSctpTransport abort cascade.
            setTimeout(() => {
                if (peerConnections[viewerId] !== pc) return;
                try {
                    const videoSender = pc.getSenders().find(s => s.track && s.track.kind === 'video');
                    if (videoSender && videoSender.track) {
                        videoSender.replaceTrack(videoSender.track).catch(e => console.warn('[WebRTC] Keyframe force failed:', e));
                        log(I18N.t('Forced keyframe for') + ' ' + viewerId, 'ok');
                    }
                } catch (e) { }
            }, 600);
        }

        if (s === 'failed' || s === 'disconnected') {
            clearTimeout(connectTimeout);
            if (peerConnections[viewerId] === pc) {
                log(I18N.t('Retrying offer to') + ' ' + viewerId, 'warn');
                delete peerConnections[viewerId];
                setTimeout(() => sendOfferToViewer(viewerId), 500);
            }
        }
    };

// Wait for host ICE candidates so the FIRST offer already carries a routable
// path (≤1.5s cap, then send whatever we have — trickle covers the rest).
// Previously offers went out candidate-less and viewers failed before trickle
// arrived, burning an offer cycle every join.
function _waitIceGatheringDone(pc, timeoutMs) {
    return new Promise((resolve) => {
        if (!pc || pc === Object.prototype || pc.iceGatheringState === 'complete') return resolve();
        let done = false;
        const finish = () => {
            if (done) return; done = true;
            try { pc.addEventListener && pc.removeEventListener
                ? pc.removeEventListener('icegatheringstatechange', onChg)
                : (pc.onicegatheringstatechange = null); } catch (_) {}
            resolve();
        };
        const onChg = () => { if (pc.iceGatheringState === 'complete') finish(); };
        try {
            if (pc.addEventListener) pc.addEventListener('icegatheringstatechange', onChg);
            else pc.onicegatheringstatechange = onChg;
        } catch (_) { return finish(); }
        setTimeout(finish, timeoutMs || 1500);
    });
}

    try {
        const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
        offer.sdp = _mungeAudioSdp(offer.sdp);
        await pc.setLocalDescription({ type: offer.type, sdp: offer.sdp });
        await _waitIceGatheringDone(pc, 1500);
        const rawCodecName = codec ? codec.split('/')[1].toLowerCase() : null;
        const msg = { type: 'offer', sdp: pc.localDescription, _viewerId: viewerId, codec: rawCodecName };
        if (window.P2PManager && (window.P2PManager.isPeer(viewerId) || (window._handledP2PJoins && window._handledP2PJoins.has(viewerId)))) {
            window.P2PManager.sendToPeer(viewerId, msg);
        } else {
            ws.send(JSON.stringify(msg));
        }
        log(I18N.t('Offer → viewer') + ' ' + viewerId, 'ok');
    } catch (err) {
        log(I18N.t('Fatal WebRTC Error for') + ' ' + viewerId + ': ' + err.message, 'err');
    }
}

let selectedSourceId = null;
let selectedSourceName = null;


async function showSourceSelectionModal(forceGrid = false) {
    closeAllModals();
    const ua = navigator.userAgent.toLowerCase();
    const isLinux = ua.includes('linux');
    const isMac = ua.includes('mac os x');
    const isExplicitDefault = (() => {
        try {
            return localStorage.getItem('ns_layout_mode') === 'default' ||
                (JSON.parse(localStorage.getItem('ns_app_config') || '{}')).layoutMode === 'default';
        } catch (_) { return false; }
    })();

    const isDeckOrHandheld = !isExplicitDefault && Boolean(
        window.electronAPI?.isHandheld ||
        document.documentElement.classList.contains('handheld-mode') ||
        sessionStorage.getItem('ns_handheld_session') === 'true' ||
        new URLSearchParams(window.location.search).get('handheld') === '1'
    );

    // Steam Deck / handheld mode: always capture the entire display directly without any window picker modal
    if (isDeckOrHandheld) {
        log(I18N.t('Steam Deck / Handheld mode: Capturing entire display'), 'ok');
        selectedSourceId = 'screen:0:0';
        selectedSourceName = 'Entire Display';
        if (window.electronAPI?.setSelectedSource) {
            window.electronAPI.setSelectedSource('screen:0:0', 'Entire Display').catch(() => {});
        }
        startCapture();
        return;
    }

    // Default Linux/Mac behavior: skip the HTML grid entirely and go straight to native picker (XDG Portal/SCK)
    if (!forceGrid && (!window.electronAPI || !window.electronAPI.getWindowSources || isLinux || isMac)) {
        if (isLinux || isMac) log(I18N.t('Platform detected: Delegating to native portal/picker for audio support'), 'ok');
        else log(I18N.t('Source selection not available on this platform'), 'warn');
        startCapture();
        return;
    }

    document.getElementById('sourceModal').classList.remove('gone');
    await _populateSourceGrid(isLinux || isMac);
}
window.showSourceSelectionModal = showSourceSelectionModal;

async function refreshSourceModal() {
    const isLinux = navigator.userAgent.toLowerCase().includes('linux');
    const isMac = navigator.userAgent.toLowerCase().includes('mac os x');
    await _populateSourceGrid(isLinux || isMac);
}

async function _populateSourceGrid(skipElectronSources) {
    const sourceGrid = document.getElementById('sourceGrid');
    const noSources = document.getElementById('sourceNoSources');
    const confirmBtn = document.getElementById('confirmSourceBtn');

    sourceGrid.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted);font-size:11px;">Scanning sources…</div>';
    if (noSources) noSources.style.display = 'none';
    if (confirmBtn) confirmBtn.disabled = true;
    if (confirmBtn) confirmBtn.disabled = true;
    selectedSourceId = null;
    selectedSourceName = null;

    try {
        let sources = [];
        
        if (!skipElectronSources && window.electronAPI && window.electronAPI.getWindowSources) {
            sources = await window.electronAPI.getWindowSources({
                types: ['window', 'screen'],
                thumbnailSize: { width: 320, height: 180 },
                fetchWindowIcons: true
            });
        }

        let adbSources = [];
        try {
            const adbRes = await fetch('/api/adb-devices');
            if (adbRes.ok) {
                const data = await adbRes.json();
                adbSources = (data.devices || []).map(d => ({
                    id: d.id,
                    name: d.name,
                    isAndroid: true
                }));
            }
        } catch(e) {}
        
        sources.push(...adbSources);

        // On Linux/Mac, always add a native Desktop Screen fallback button
        if (skipElectronSources) {
            sources.unshift({
                id: 'xdg_portal_fallback',
                name: 'Desktop Screen (Native OS Picker)',
                isFallback: true
            });
        }

        sourceGrid.innerHTML = '';

        if (!sources || sources.length === 0) {
            document.getElementById('sourceModal').classList.remove('gone');
            if (noSources) noSources.style.display = 'flex';
            log(I18N.t('No capture sources found — try clicking Refresh or opening a window'), 'warn');
            return;
        }

        // Show modal now if it wasn't shown earlier
        document.getElementById('sourceModal').classList.remove('gone');

        sources.forEach((source, idx) => {
            const card = document.createElement('div');
            card.className = 'source-card';
            card.id = 'source-' + idx;
            card.onclick = () => selectSource(idx, source.id, source.name);

            const thumbnail = source.thumbnail || '';
            const imgHtml = thumbnail
                ? `<img src="${thumbnail}" class="source-thumbnail" alt="${source.name}">`
                : '<div class="source-thumbnail" style="background:#2a2a2a;display:flex;align-items:center;justify-content:center;color:#666;font-size:10px;">No Preview</div>';

            let sourceType = 'Window';
            if (source.isScreen) sourceType = 'Screen';
            if (source.isAndroid) sourceType = 'Device';
            if (source.isFallback) sourceType = 'Native Picker';

            card.innerHTML = `${imgHtml}
            <div class="source-name">${source.name}</div>
            <div class="source-type">${sourceType}</div>`;

            sourceGrid.appendChild(card);
        });

        log(I18N.t('Found ${sources.length} capture source(s)').replace('${sources.length}', sources.length), 'ok');
    } catch (e) {
        log(I18N.t('Error loading sources:') + ' ' + e.message, 'err');
        sourceGrid.innerHTML = '';
        if (noSources) {
            noSources.style.display = 'flex';
            const detail = noSources.querySelector('div:last-child');
            if (detail) detail.textContent = 'Error: ' + e.message + ' — try Refresh.';
        }
    }
}

function selectSource(idx, sourceId, sourceName) {
    document.querySelectorAll('.source-card').forEach(card => {
        card.style.borderColor = '';
        card.style.background = '';
    });

    const selectedCard = document.getElementById('source-' + idx);
    selectedCard.style.borderColor = 'var(--ok)';
    selectedCard.style.background = 'rgba(100, 200, 100, 0.1)';

    selectedSourceId = sourceId;
    selectedSourceName = sourceName;
    document.getElementById('confirmSourceBtn').disabled = false;
}

function closeSourceModal() {
    document.getElementById('sourceModal').classList.add('gone');
    selectedSourceId = null;
    selectedSourceName = null;
    // If a capture stream is already live, keep the active Stop/Switch button states intact.
    if (streamActive || currentStream) {
        _elDisabled('btnStart', true);
        _elDisabled('btnSwitch', false);
        _elDisabled('btnStop', false);
        return;
    }
    // FREEZE FIX: Re-enable the Start button whenever the user dismisses without
    // confirming. Without this, the button stays disabled after cancellation because
    // startCapture() was never called (or is still awaiting getUserMedia).
    _elDisabled('btnStart', false);
    _elDisabled('btnSwitch', true);
    _elDisabled('btnStop', true);
    if (typeof setCapDot === 'function') setCapDot('');
}

async function confirmSource() {
    const pendingId = selectedSourceId;
    const pendingName = selectedSourceName;
    closeSourceModal();
    selectedSourceId = pendingId;
    selectedSourceName = pendingName;

    if (selectedSourceId === 'xdg_portal_fallback') {
        selectedSourceId = null;
        selectedSourceName = null;
    }

    if (selectedSourceId && (selectedSourceId.startsWith('android:') || selectedSourceId.startsWith('v4l2:'))) {
        // Open the native sidecapture dock inside Nearcade
        try {
            window.open('/pages/sidecapture-dock.html?target=' + encodeURIComponent(selectedSourceId), 'SidecaptureDock', 'width=350,height=300');
        } catch (e) {}
    }

    await startCapture();
}

let activeSourceId = null;

// Hydrate select values from localStorage once the DOM is ready.
// host.js now loads at the bottom of <body>, so readyState is almost always
// 'interactive' or 'complete' by execution time — addEventListener('DOMContentLoaded')
// would silently never fire. This pattern handles both cases.
function hydrateSelectsFromStorage() {
    const selectDefs = [
        { key: 'ns_codec', id: 'codecSelect', onChange: async () => { if (currentStream) await window.saveCodecUI(document.getElementById('codecSelect').value); } },
        { key: 'ns_bitrate', id: 'bitrateSelect', onChange: () => { if (currentStream) applyBitrateToAll(); } },
        { key: 'ns_deg', id: 'degSelect', onChange: () => { if (currentStream) applyBitrateToAll(); } },
        {
            key: 'ns_res', id: 'resSelect', onChange: async () => {
                const el = document.getElementById('resSelect');
                const rVal = parseInt(el?.value) || 0;
                if (typeof isArcade !== 'undefined' && isArcade && rVal > 0 && rVal <= 480) {
                    log(I18N.t('Arcade mode requires at least 720p or Native resolution.'), 'warn');
                    el.value = "720";
                    localStorage.setItem('ns_res', "720");
                }
                if (currentStream) await hotSwapCapture();
            }
        },
        { key: 'ns_fps', id: 'fpsSelect', onChange: async (v) => {
            const fpsNum = parseInt(v, 10) || 60;
            fetch('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetFps: fpsNum }) }).catch(() => { });
            if (currentStream) await hotSwapCapture();
        } },
    ];
    selectDefs.forEach(({ key, id, onChange }) => {
        const el = document.getElementById(id);
        if (!el) return;
        const saved = localStorage.getItem(key);
        if (saved) {
            el.value = saved;
            el.dispatchEvent(new Event('input'));
        }
        el.addEventListener('change', async (e) => {
            saveSetting(key, e.target.value, key.replace('ns_', 'quality_'));
            if (onChange) {
                try {
                    await Promise.resolve(onChange());
                } catch (err) {
                    console.error('Quality setting change error:', err);
                }
            }
        });
    });

    // Load VPS config from Electron main process on boot
    if (window.electronAPI && typeof window.electronAPI.getVpsConfig === 'function') {
        window.electronAPI.getVpsConfig().then(cfg => {
            if (cfg && cfg.vpsEnabled) {
                log('VPS SFU mode enabled — connecting to ' + cfg.vpsUrl, 'ok');
                connectVps(cfg);
            }
        }).catch(() => { });
    }

    if (window.electronAPI && typeof window.electronAPI.checkGstreamerDeps === 'function') {
        window.electronAPI.checkGstreamerDeps().then(hasDeps => {
            if (hasDeps) {
                const opt = document.getElementById('optGstreamer');
                if (opt) opt.style.display = 'block';
            }
        }).catch(() => { });
    }
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hydrateSelectsFromStorage);
} else {
    hydrateSelectsFromStorage();
}

//  THE HOT SWAP ENGINE
async function hotSwapCapture() {
    if (!currentStream) return;
    log(I18N.t('Applying new stream resolution/FPS...'), 'warn');

    // Disable buttons during swap to prevent re-entry
    _elDisabled('codecSelect', true);
    _elDisabled('bitrateSelect', true);
    _elDisabled('resSelect', true);
    _elDisabled('fpsSelect', true);
    _elDisabled('degSelect', true);

    let timeout;
    try {
        // Set a 15-second timeout to prevent indefinite hanging
        timeout = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Stream swap timeout - dialog might be stuck')), 15000)
        );

        // 1. Tell viewers to freeze their screen on the last frame
        if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'host-encoder-swap-start' }));
        }

        const _appFpsUnlock = (typeof appConfig !== 'undefined') && appConfig.fpsUnlock;
        const fpsVal = _appFpsUnlock ? Math.max(parseInt(document.getElementById('fpsSelect')?.value) || 60, 120) : (parseInt(document.getElementById('fpsSelect')?.value) || 60);
        const resVal = document.getElementById('resSelect')?.value || '1080p';

        // Strip artificial height constraints so the browser doesn't crop the screen
        const _isWinConstr = navigator.userAgent.includes('Windows') || navigator.platform.toLowerCase().includes('win');
        let videoConstraints = _isWinConstr ? {} : { frameRate: { ideal: fpsVal } };

        const isWindowsLoc = navigator.userAgent.includes('Windows') || navigator.platform.toLowerCase().includes('win');
        let mediaPromise;

        if (window._lastSourceId) {
            // Validate the source ID before attempting capture to avoid failed capture loops
            if (window.electronAPI && window.electronAPI.getWindowSources) {
                const currentSources = await window.electronAPI.getWindowSources({ types: ['window', 'screen'] });
                if (!currentSources.some(s => s.id === window._lastSourceId)) {
                    log(I18N.t('Previous capture source is no longer available. Reverting to OS picker.'), 'warn');
                    window._lastSourceId = null;
                    window._lastSourceName = null;
                }
            }
        }

        if (window._lastSourceId) {
            const isWindowCap = window._lastSourceId.startsWith('window:');
            if (window.electronAPI && typeof window.electronAPI.setSelectedSource === 'function') {
                await window.electronAPI.setSelectedSource(window._lastSourceId, window._lastSourceName);
            }
            if (isWindowsLoc) {
                const videoConstraint = {}; // Electron 44+ strictly rejects frameRate constraints on WinRT
                mediaPromise = navigator.mediaDevices.getDisplayMedia({ video: videoConstraint, audio: false });
            } else {
                // On Linux and macOS, setDisplayMediaRequestHandler does not suppress the native OS picker!
                // We must use getUserMedia with chromeMediaSourceId to bypass it.
                mediaPromise = navigator.mediaDevices.getUserMedia({
                    audio: false,
                    video: {
                        mandatory: {
                            chromeMediaSource: 'desktop',
                            chromeMediaSourceId: window._lastSourceId,
                            maxFrameRate: fpsVal
                        }
                    }
                });
            }
        } else {
            mediaPromise = navigator.mediaDevices.getDisplayMedia({ video: videoConstraints, audio: false });
        }

        // 2. Grab the new video track (with timeout protection)
        let newScreenStream = await Promise.race([
            mediaPromise,
            timeout
        ]);

        const newVideoTrack = newScreenStream.getVideoTracks()[0];
        newVideoTrack.contentHint = 'motion';

        // 3. Swap the track inside all active WebRTC peer connections (NO disconnects!)
        for (const pc of Object.values(peerConnections)) {
            if (!pc || typeof pc.getSenders !== 'function') continue;
            const sender = pc.getSenders().find(s => s.track?.kind === 'video');
            if (sender) {
                await sender.replaceTrack(newVideoTrack);
                setLowLatencyParams(pc);
            }
        }

        // 4. Swap it out locally
        const oldVideoTrack = currentStream.getVideoTracks()[0];
        currentStream.removeTrack(oldVideoTrack);
        oldVideoTrack.stop();
        currentStream.addTrack(newVideoTrack);

        // 5. Restart WebCodecs pipeline if active (the old track stop kills the reader)
        const urlParams = new URLSearchParams(window.location.search);
        const pipelineVal = document.getElementById('pipelineSelect')?.value;
        const forceWc = urlParams.get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';
        if (forceWc) {
            startWebCodecsNetworkPipeline(newVideoTrack);
        }

        const prev = document.getElementById('preview');
        if (prev && !previewHidden) prev.srcObject = currentStream;
        if (window._obsWin && !window._obsWin.closed) {
            const obsVid = window._obsWin.document.getElementById('obs-video');
            if (obsVid) { obsVid.srcObject = currentStream; obsVid.play().catch(() => { }); }
        }
        if (ndiActive) ndiBindSource();

        log(I18N.t('Stream settings applied seamlessly!'), 'ok');
    } catch (err) {
        // Handle user cancel (NotAllowedError, AbortError) vs real errors
        if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
            sysChat(I18N.t('Stream settings change cancelled by user'));
        } else if (err.message === 'Stream swap timeout - dialog might be stuck') {
            log(I18N.t('Stream swap operation timed out — try again'), 'err');
        } else {
            log(I18N.t('Failed to swap video track:') + ' ' + err.message, 'err');
        }
    } finally {
        // ALWAYS re-enable controls, no matter what happened
        _elDisabled('codecSelect', false);
        _elDisabled('bitrateSelect', false);
        _elDisabled('resSelect', false);
        _elDisabled('fpsSelect', false);
        _elDisabled('degSelect', false);
    }
}

// ── PIPELINE HOT-SWAP ──
// Switch between pipeline types (gstreamer_webrtc, webcodecs, ffmpeg, webtransport)
// without disconnecting viewers. Keeps WebRTC connections alive.
async function swapPipeline(newPipeline) {
    if (!currentStream || newPipeline === document.getElementById('pipelineSelect')?.value) return;
    
    log(I18N.t('Swapping pipeline to') + ' ' + newPipeline + '...', 'warn');
    
    const oldPipeline = document.getElementById('pipelineSelect')?.value;
    document.getElementById('pipelineSelect').value = newPipeline;
    
    // Notify viewers of encoder swap
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'host-encoder-swap-start', newPipeline }));
    }
    
    // Disable pipeline select during swap
    _elDisabled('pipelineSelect', true);
    _elDisabled('btnSwitch', true);
    
    let timeout;
    try {
        timeout = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Pipeline swap timeout')), 20000)
        );
        
        // Stop current pipeline backend
        if (oldPipeline === 'gstreamer_webrtc') {
            await fetch('/api/capture/stop', { method: 'POST' });
        } else if (oldPipeline === 'ffmpeg' || oldPipeline === 'windows_dxgi' || oldPipeline === 'ffmpeg-portal') {
            await fetch('/api/capture/stop', { method: 'POST' });
        } else if (oldPipeline === 'webcodecs' || oldPipeline === 'custom_webcodecs') {
            if (window._webcodecsReader) {
                try { window._webcodecsReader.cancel(); } catch (_) {}
                window._webcodecsReader = null;
            }
            if (_wcEncoder && _wcEncoder.state !== 'closed') {
                try { _wcEncoder.close(); } catch (_) {}
                _wcEncoder = null;
            }
        }
        
        // Stop WebCodecs reader if running
        if (window._webcodecsReader) {
            try { window._webcodecsReader.cancel(); } catch (_) {}
            window._webcodecsReader = null;
        }
        if (_wcEncoder && _wcEncoder.state !== 'closed') {
            try { _wcEncoder.close(); } catch (_) {}
            _wcEncoder = null;
        }
        
        // Persist the pipeline selection to settings so it persists across restarts
        if (window.electronAPI && window.electronAPI.saveSettingsSync) {
            await window.electronAPI.saveSettingsSync({ captureMethod: newPipeline });
        }
        
        // Restart with new pipeline (reuses current video track)
        await startCapture();
        
        log(I18N.t('Pipeline swapped to') + ' ' + newPipeline, 'ok');
    } catch (err) {
        log(I18N.t('Pipeline swap failed:') + ' ' + err.message, 'err');
        // Rollback on failure
        document.getElementById('pipelineSelect').value = oldPipeline;
    } finally {
        _elDisabled('pipelineSelect', false);
        _elDisabled('btnSwitch', false);
        if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'host-encoder-swap-end', newPipeline }));
        }
    }
}

let _deckyPreviewCanvas = null;
let _deckyPreviewInterval = null;

function setHostP2PCode(code) {
    window._p2pCode = code;
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'p2p-room-code', roomCode: code }));
    }
}

function _captureStreamThumbnail() {
    try {
        const vid = document.getElementById('preview') || document.getElementById('ffmpeg-hidden-video');
        const mjpeg = document.getElementById('ns-gstreamer-mjpeg');
        const srcEl = (vid && vid.readyState >= 2 && vid.videoWidth) ? vid : ((mjpeg && mjpeg.naturalWidth) ? mjpeg : null);
        if (!srcEl) return null;
        const srcW = srcEl.videoWidth || srcEl.naturalWidth;
        const srcH = srcEl.videoHeight || srcEl.naturalHeight;
        if (!srcW || !srcH) return null;
        if (!_deckyPreviewCanvas) _deckyPreviewCanvas = document.createElement('canvas');
        const w = 320;
        const h = Math.round((srcH / srcW) * w) || 180;
        _deckyPreviewCanvas.width = w;
        _deckyPreviewCanvas.height = h;
        const ctx = _deckyPreviewCanvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(srcEl, 0, 0, w, h);
        return _deckyPreviewCanvas.toDataURL('image/jpeg', 0.55);
    } catch (_) {
        return null;
    }
}

function _startStreamThumbnailLoop() {
    if (_deckyPreviewInterval) return;
    _deckyPreviewInterval = setInterval(() => {
        if (!streamActive && !currentStream) {
            _stopStreamThumbnailLoop();
            return;
        }
        const thumb = _captureStreamThumbnail();
        if (thumb && ws && ws.readyState === 1) {
            ws.send(JSON.stringify({
                type: 'stream-thumbnail',
                thumbnail: thumb,
                roomCode: window._p2pCode || null
            }));
        }
    }, 2500);
}

function _stopStreamThumbnailLoop() {
    if (_deckyPreviewInterval) {
        clearInterval(_deckyPreviewInterval);
        _deckyPreviewInterval = null;
    }
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({
            type: 'stream-thumbnail',
            thumbnail: null,
            roomCode: window._p2pCode || null
        }));
    }
}

async function startCapture() {
    // A fresh attempt must never inherit suppress flags from a previous one.
    window._portalAttemptFailed = false;
    streamActive = true;
    _updateDiscordRPC();

    const isExplicitDefault = (() => {
        try {
            return localStorage.getItem('ns_layout_mode') === 'default' ||
                (JSON.parse(localStorage.getItem('ns_app_config') || '{}')).layoutMode === 'default';
        } catch (_) { return false; }
    })();

    const isDeckOrHandheld = !isExplicitDefault && Boolean(
        window.electronAPI?.isHandheld ||
        document.documentElement.classList.contains('handheld-mode') ||
        sessionStorage.getItem('ns_handheld_session') === 'true' ||
        new URLSearchParams(window.location.search).get('handheld') === '1'
    );
    if (isDeckOrHandheld && !selectedSourceId) {
        selectedSourceId = 'screen:0:0';
        selectedSourceName = 'Entire Display';
        if (window.electronAPI?.setSelectedSource) {
            window.electronAPI.setSelectedSource('screen:0:0', 'Entire Display').catch(() => {});
        }
    }

    // ── HANG PROTECTION: Forces hanging OS promises to reject after 20 seconds ──
    const withTimeout = (promise, ms, msg) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(msg)), ms))
    ]);

    _elDisabled('btnStart', true);
    _elDisabled('btnSwitch', true);

    // Teardown old streams BEFORE we start capturing.
    // _forceKillStream nulls each track individually — required on Windows so
    // Chromium releases the OS capture device handle before we re-acquire it.
    if (currentStream) { _forceKillStream(currentStream); stopAudioMeter(); currentStream = null; }
    Object.values(peerConnections).forEach(pc => { try { pc.close(); } catch (_) { } });
    peerConnections = {};

    const isLinux = navigator.userAgent.includes('Linux') || navigator.platform.toLowerCase().includes('linux');
    const isWindows = navigator.userAgent.includes('Windows') || navigator.platform.toLowerCase().includes('win');

    const _appFpsUnlock = (typeof appConfig !== 'undefined') && appConfig.fpsUnlock;
    const fpsVal = _appFpsUnlock
        ? Math.max(parseInt(document.getElementById('fpsSelect')?.value) || 60, 120)
        : (parseInt(document.getElementById('fpsSelect')?.value) || 60);
    const resVal = document.getElementById('resSelect')?.value || '1080p';

    // Strip artificial height constraints. Requesting a resolution higher
    // than the native monitor causes the OS to crop/zoom the screen.
    // This forces pure, unscaled native hardware capture.
    // NOTE (2026-09): requesting a REDUCED height here was tried so the
    // compositor would pre-scale for the 540p pipeline — but on some portals
    // the constrained track delivers NO frames at all (silent encoder, zero
    // output, no errors). Native capture always flows, so it stays native;
    // the encode loop scales as fallback.
    const _isWinConstr2 = navigator.userAgent.includes('Windows') || navigator.platform.toLowerCase().includes('win');
    let videoConstraints = _isWinConstr2 ? {} : { frameRate: { ideal: fpsVal } };

    try {
        let screenStream = null;
        videoConstraints.cursor = 'never';
        const displayMediaOptions = { video: videoConstraints };

        if (!isLinux && audioSettings.forceAudioEnabled) {
            displayMediaOptions.audio = true;
            displayMediaOptions.systemAudio = 'include';
        } else {
            displayMediaOptions.audio = false;
        }

        // ── 0. INPUT ONLY MODE INTERCEPTOR ──
        if (localStorage.getItem('ns_input_only') === 'true' && !isArcade) {
            log('Input Only mode active. Generating static placeholder image...', 'warn');
            const cvs = document.createElement('canvas');
            cvs.width = 1280; cvs.height = 720;
            const ctx = cvs.getContext('2d');

            ctx.fillStyle = '#090a0e';
            ctx.fillRect(0, 0, 1280, 720);

            const grad = ctx.createLinearGradient(0, 0, 1280, 0);
            grad.addColorStop(0, '#c084fc');
            grad.addColorStop(1, '#ec4899');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, 1280, 8);

            ctx.fillStyle = '#a78bfa';
            ctx.font = 'bold 48px monospace';
            ctx.textAlign = 'center';
            ctx.fillText('INPUT ONLY MODE', 640, 320);

            ctx.fillStyle = '#7c85a2';
            ctx.font = '24px monospace';
            ctx.fillText('The host is sharing video externally (e.g. Discord).', 640, 380);
            ctx.fillText('This stream is for controller input processing only.', 640, 420);

            let tick = 0;
            const drawTick = () => {
                tick++;
                ctx.fillStyle = '#090a0e';
                ctx.fillRect(640 - 50, 460, 100, 40);
                ctx.fillStyle = '#ec4899';
                const offset = Math.sin(tick * 0.1) * 20;
                ctx.beginPath();
                ctx.arc(640 + offset, 480, 6, 0, Math.PI * 2);
                ctx.fill();
                if (streamActive) requestAnimationFrame(drawTick);
            };
            drawTick();

            screenStream = cvs.captureStream(5);
        }

        // ── 1. NATIVE GSTREAMER WEBRTC INTERCEPTOR ──
        if (document.getElementById('pipelineSelect')?.value === 'gstreamer_webrtc') {
            log('Starting Native C++ GStreamer WebRTC Daemon...', 'warn');
            
            // The Python daemon handles the full XDG Desktop Portal flow internally
            // (CreateSession -> SelectSources -> Start -> OpenPipeWireRemote)
            // to get both the fd and node_id needed for pipewiresrc.
            // We just pass the user-selected source metadata.
            let gstSourceId = selectedSourceId;
            
            try {
                const res = await fetch('/api/capture/start', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ method: 'gstreamer_webrtc', options: { sourceId: gstSourceId, sourceName: selectedSourceName } })
                });
                const data = await res.json();
                if (data.ok) {
                    const hwStr = data.encoder || 'VA-API';
                    log(`GStreamer WebRTC Pipeline Running (${hwStr})!`, 'ok');
                    setCapDot('live', 'GStreamer WebRTC');
                    ws.send(JSON.stringify({ type: 'host-stream-ready', title: selectedSourceName || '' }));
                    _startStreamThumbnailLoop();
                    sysChat('Native WebRTC daemon started.');

                    // Update UI: Connect to the new GStreamer MJPEG local server!
                    const overlaySpan = document.getElementById('previewOverlayText');
                    if (overlaySpan) overlaySpan.textContent = '';
                    
                    const localVideo = document.getElementById('preview') || document.getElementById('localVideo');
                    if (localVideo) {
                        let mjpegImg = document.getElementById('ns-gstreamer-mjpeg');
                        if (!mjpegImg) {
                            mjpegImg = document.createElement('img');
                            mjpegImg.id = 'ns-gstreamer-mjpeg';
                            mjpegImg.style.position = 'absolute';
                            mjpegImg.style.top = '0';
                            mjpegImg.style.left = '0';
                            mjpegImg.style.width = '100%';
                            mjpegImg.style.height = '100%';
                            mjpegImg.style.objectFit = 'contain';
                            mjpegImg.style.zIndex = '';
                            mjpegImg.style.pointerEvents = 'none';
                            localVideo.insertAdjacentElement('afterend', mjpegImg);
                        }
                        // Stop hides it (display:none) — a retry must re-show
                        // it or thumbnails update an invisible element.
                        mjpegImg.style.display = 'block';
                        mjpegImg.src = '';
                        // The server will push base64 thumbnail frames via websocket, which are handled in ws.onmessage
                    }

                    // We DO NOT capture screen here for WebRTC. Fake the stream state so the UI knows we are running.
                    currentStream = 'gstreamer'; // Truthy value so toggleStreamState knows to STOP
                    _elDisabled('btnSwitch', false);
                    _elDisabled('btnStop', false);
                    _elDisabled('btnKbmPanic', false);
                    const pOverlay = document.getElementById('prevOverlay');
                    if (pOverlay) pOverlay.classList.add('hidden');
                    if (typeof updatePlaygroundToolbarState === 'function') updatePlaygroundToolbarState(true);
                    return;
                } else {
                    log('Failed to start GStreamer: ' + data.message, 'err');
                    _elDisabled('btnStart', false);
                    return;
                }
            } catch (err) {
                console.error(err);
                log('Network error starting GStreamer', 'err');
                _elDisabled('btnStart', false);
                return;
            }
        }

// ── 0. FFMPEG/DXGI/SIDECAPTURE ARM INTERCEPTOR ──
        try {
            let _selPipe = document.getElementById('pipelineSelect')?.value || '';
            const _isWayland = await window.electronAPI?.getDisplayServer?.().then(r => r?.isWayland) || false;
            
            let _method = _selPipe;
            if (_selPipe === 'ffmpeg' && _isWayland) _method = 'ffmpeg-portal';
            
            // Auto-detect and force sidecapture pipeline if picking android: or v4l2:
            if (selectedSourceId && (selectedSourceId.startsWith('android:') || selectedSourceId.startsWith('v4l2:'))) {
                _method = 'sidecapture';
                _selPipe = 'sidecapture';
            }

            // On Steam Deck / Handheld under Gamescope, X11 root window is black.
            // Force sidecar capture via ffmpeg-portal (Gamescope PipeWire source).
            const isCompHost = new URLSearchParams(window.location.search).get('companionHost') === '1';
            if (isDeckOrHandheld || (isCompHost && isLinux)) {
                _method = 'ffmpeg-portal';
                _selPipe = 'ffmpeg-portal';
            }

            if (_method === 'ffmpeg' || _method === 'windows_dxgi' || _method === 'ffmpeg-portal' || _method === 'sidecapture') {
                const _ffRes = document.getElementById('resSelect')?.value || '';
                const _ffFps = parseInt(document.getElementById('fpsSelect')?.value, 10) || 0;
                const _ffBr = parseInt(document.getElementById('bitrateSelect')?.value, 10) || 0;
                const _ffWH = { '1080p': [1920, 1080], '720p': [1280, 720], '540p': [960, 540], '480p': [854, 480] }[_ffRes] || [];
                const _ffOpts = {};
                if (_ffWH.length === 2) { _ffOpts.width = _ffWH[0]; _ffOpts.height = _ffWH[1]; }
                if (_ffFps > 0) _ffOpts.fps = _ffFps;
                if (_ffBr > 0) _ffOpts.bitrate = _ffBr;
                
                if (isDeckOrHandheld) {
                    if (!_ffOpts.width) _ffOpts.width = 1280;
                    if (!_ffOpts.height) _ffOpts.height = 800;
                    if (!_ffOpts.fps) _ffOpts.fps = 60;
                }

                if (_method === 'sidecapture') {
                    _ffOpts.sourceId = selectedSourceId;
                }
                const _compVdId = new URLSearchParams(window.location.search).get('virtualDisplayId');
                if (_compVdId) {
                    _ffOpts.virtualDisplayId = _compVdId;
                    _ffOpts.sourceType = 'monitor';
                }

                log(`Arming ${_selPipe} backend...`, 'warn');
                const _armRes = await withTimeout(fetch('/api/capture/start', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ method: _method, options: _ffOpts })
                }).then(r => r.json()), 25000, 'FFmpeg backend arming timed out');
                if (_armRes && _armRes.ok) {
                    log(`FFmpeg backend live (${_armRes.encoder || _selPipe})`, 'ok');
                    if (_armRes.directWc) {
                        log('[CompanionHost] Direct VP8 WebCodecs bridge active (zero-reencode)', 'ok');
                        if (ws && ws.readyState === 1) {
                            ws.send(JSON.stringify({ type: 'host-stream-ready', title: selectedSourceName || 'Virtual Display' }));
                        }
                        _elDisabled('btnStart', true);
                        _elDisabled('btnStop', false);
                        _elDisabled('btnSwitch', false);
                        return;
                    }
                }
                else { log('FFmpeg backend refused (' + ((_armRes && _armRes.reason) || 'unknown') + ') — falling back to browser capture', 'err'); }
            }
        } catch (e) {
            console.warn('[Host] FFmpeg arm failed, falling back to browser capture:', e && e.message);
        }

        // ── 1. NATIVE SIDECAR INTERCEPTOR (DXGI / FFmpeg) ──
        let backendSidecarActive = false;
        let backendMethod = null;
        let backendPort = null;
        try {
            const statusRes = await fetch('/api/capture/status').then(r => r.json());
            if (statusRes.active && (statusRes.method === 'ffmpeg' || statusRes.method === 'windows_dxgi' || statusRes.method === 'ffmpeg-portal' || statusRes.method === 'sidecapture')) {
                backendSidecarActive = true;
                backendMethod = statusRes.method;
                backendPort = statusRes.port;
            }
        } catch (e) { }

        // If user wants to capture a specific window, DXGI cannot do it. Bypass DXGI and use standard capture.
        if (backendSidecarActive && backendMethod === 'windows_dxgi' && selectedSourceId && selectedSourceId.startsWith('window:')) {
            log('Window capture requested but DXGI only supports desktop. Bypassing DXGI for standard capture...', 'warn');
            backendSidecarActive = false;
        }

        if (backendSidecarActive) {
            log(`Routing capture through native sidecar pipeline (${backendMethod})...`, 'warn');
            try {
                const sidecarTrack = await withTimeout(
                    startSidecarCapture(backendMethod, selectedSourceId, selectedSourceName, backendPort),
                    75000,
                    'Sidecar timed out waiting for video frames (75s portal timeout)'
                );
                screenStream = new MediaStream([sidecarTrack]);
            } catch (e) {
                console.error('Sidecar pipeline failed:', e);
                log(`Sidecar failed (${e.message}).`, 'err');
                await fetch('/api/capture/stop', { method: 'POST' }).catch(()=>{});
                
                // If on Steam Deck or we explicitly picked an android or v4l2 device, DO NOT fall back to desktop capture,
                // because it will trigger the XDG portal, show a black screen, or crash Electron.
                if (isDeckOrHandheld || (selectedSourceId && (selectedSourceId.startsWith('android:') || selectedSourceId.startsWith('v4l2:')))) {
                    _forceKillStream(currentStream);
                    _elDisabled('btnStart', false);
                    _elDisabled('btnSwitch', false);
                    if (!isDeckOrHandheld) alert("Capture failed: " + e.message);
                    return;
                }
                
                log('Falling back to standard capture...', 'warn');
                backendSidecarActive = false;
            }
        }

        // ── 2. AUTO-CAPTURE: DRM addon → fallback to Portal ──
        if (!screenStream && window._autoCapture && window.electronAPI) {
            // Zero-Copy toggle: ON forces DRM/KMS-only capture (no portal fallback)
            const zeroCopyOn = (await loadAppConfig().catch(() => ({}))).zeroCopy === true;
            if (isLinux) {
                try {
                    // Race the DRM start with a timeout so a hung /dev/dri open
                    // cannot leave the UI frozen with the Start button disabled.
                    const dims = await Promise.race([
                        window.electronAPI.drmCaptureStart(),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('DRM start timed out')), 8000))
                    ]);
                    if (dims && dims.width > 0 && dims.height > 0) {
                        // Probe: try one frame with a short timeout
                        const firstFrame = await Promise.race([
                            window.electronAPI.drmCaptureGetFrame(),
                            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
                        ]);
                        if (!firstFrame || firstFrame.byteLength < dims.width * dims.height * 4) {
                            throw new Error('First DRM frame was empty');
                        }
                        const cvs = document.createElement('canvas');
                        cvs.width = dims.width;
                        cvs.height = dims.height;
                        cvs.style.position = 'absolute';
                        cvs.style.left = '-9999px';
                        cvs.style.top = '-9999px';
                        document.body.appendChild(cvs);
                        const ctx = cvs.getContext('2d');
                        const capStream = cvs.captureStream(10);
                        const tracks = capStream.getVideoTracks();
                        if (!tracks || tracks.length === 0) throw new Error('captureStream returned no video tracks');
                        const drmTrack = tracks[0];
                        drmTrack.contentHint = 'motion';
                        screenStream = new MediaStream([drmTrack]);
                        _drmCanvasLoop(ctx, dims, cvs);
                        log('DRM/KMS native capture started (' + dims.width + 'x' + dims.height + ')', 'ok');
                    }
                } catch (drmErr) {
                    if (zeroCopyOn) {
                        log('DRM/KMS capture failed (' + (drmErr.message || drmErr) + ') — Zero-Copy is enabled, so the portal fallback is skipped. Turn off GPU-Direct Capture in the Dashboard settings to use standard capture.', 'err');
                    } else {
                        log('DRM capture unavailable (' + (drmErr.message || drmErr) + '), falling back', 'warn');
                    }
                    window.electronAPI.drmCaptureStop().catch(() => { });
                }
            }
            // Fallback: portal with instruction hint (skipped when Zero-Copy forces DRM-only capture)
            // Non-blocking hint (pointer-events:none) so the user can still reach the system dialog.
            if (!screenStream && !zeroCopyOn && isLinux) {
                if (!isDeckOrHandheld) {
                    const portalMsg = document.createElement('div');
                    portalMsg.id = 'ns-portal-msg';
                    const rawGameName = (typeof launchGameData !== 'undefined' && launchGameData && launchGameData.name) || '';
                    const gameName = String(rawGameName).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
                    portalMsg.innerHTML = 'Screen Selection Required — select ' + (gameName ? '<strong>' + gameName + '</strong>' : 'your screen or game window') + ' in the system dialog that just appeared.<br><span style="color:#888;font-size:11px;">Required once per session on Wayland.</span>';
                    document.body.appendChild(portalMsg);
                }
                try {
                    await window.electronAPI.setSelectedSource('screen:0:0');
                    const abortCtrl = new AbortController();
                    const abortTimer = setTimeout(() => abortCtrl.abort(), 30000);
                    screenStream = await navigator.mediaDevices.getDisplayMedia({ ...displayMediaOptions, signal: abortCtrl.signal });
                    clearTimeout(abortTimer);
                    window._portalAttemptFailed = false;
                } catch (e) {
                    // Suppress the second native picker later in this flow so the user is not hit with two stacked dialogs.
                    window._portalAttemptFailed = true;
                    if (e.name === 'AbortError') {
                        sysChat('Auto-capture timed out waiting for screen selection.');
                    } else if (e.name === 'NotAllowedError') {
                        sysChat('Auto-capture cancelled by user.');
                    } else {
                        log('Auto-capture failed: ' + e.message, 'err');
                    }
                } finally {
                    const el = document.getElementById('ns-portal-msg');
                    if (el) el.remove();
                }
            }
        }
        // ── 3. LINUX WAYLAND BYPASS (manual capture only) ──
        // Captures entire desktop silently to avoid xdg-desktop-portal which hides audio checkbox.
        if (!screenStream && isLinux && !selectedSourceId && !window._portalAttemptFailed) {
            try {
                let desktopId = null;
                if (window.electronAPI && window.electronAPI.getWindowSources) {
                    const srcs = await window.electronAPI.getWindowSources({ types: ['screen'] });
                    const primary = Array.isArray(srcs) ? (srcs.find(s => s.isScreen || (s.id && s.id.startsWith('screen:'))) || srcs[0]) : null;
                    if (primary && primary.id) desktopId = primary.id;
                }
                const mandatory = { chromeMediaSource: 'desktop', maxFrameRate: fpsVal };
                if (desktopId) mandatory.chromeMediaSourceId = desktopId;
                screenStream = await navigator.mediaDevices.getUserMedia({
                    video: { mandatory },
                    audio: false
                });
            } catch (e) {
                if (e.name === 'NotAllowedError' || e.name === 'AbortError') {
                    sysChat('Linux desktop capture cancelled by user, falling back.');
                } else {
                    log('Linux desktop capture failed, falling back: ' + e.message, 'warn');
                }
            }
        }
        // ── 4. ELECTRON / PRE-SELECTED SOURCE PATH (all platforms) ──
        if (!screenStream && selectedSourceId && window.electronAPI) {
            try {
                if (!selectedSourceId.startsWith('window:') && !selectedSourceId.startsWith('screen:')) {
                    const isNumeric = /^\d+$/.test(selectedSourceId);
                    selectedSourceId = isNumeric
                        ? `window:${selectedSourceId}:0`
                        : `screen:${selectedSourceId}:0`;
                }

                // VALIDATE SOURCE ID
                const currentSources = await window.electronAPI.getWindowSources({ types: ['window', 'screen'] });
                let isValid = currentSources.some(s => s.id === selectedSourceId);
                if (!isValid && (isDeckOrHandheld || selectedSourceId.startsWith('screen:'))) {
                    const screenMatch = currentSources.find(s => s.isScreen || s.id.startsWith('screen:'));
                    if (screenMatch) {
                        selectedSourceId = screenMatch.id;
                        selectedSourceName = screenMatch.name;
                        isValid = true;
                    }
                }
                
                if (!isValid) {
                    log(I18N.t('Selected window or screen is no longer available. Reverting to OS picker.'), 'warn');
                    const err = new Error("StaleSourceError");
                    err.name = "StaleSourceError";
                    throw err;
                }

                window._lastSourceId = selectedSourceId;
                window._lastSourceName = selectedSourceName;
                const isWindowCap = selectedSourceId.startsWith('window:');
                let vidStream;

                await window.electronAPI.setSelectedSource(selectedSourceId, selectedSourceName);
                const videoConstraint = isWindows ? {} : { frameRate: { ideal: fpsVal } };

                if (isWindows) {
                    const wantsAudio = audioSettings.forceAudioEnabled && !isWindowCap;
                    try {
                        vidStream = await navigator.mediaDevices.getDisplayMedia({
                            audio: wantsAudio,
                            video: videoConstraint
                        });
                    } catch (eAudio) {
                        // If WASAPI loopback audio fails or WGC/DXGI fails, retry video-only then legacy GDI desktop capturer
                        try {
                            if (wantsAudio) console.warn('[host] Capture with loopback audio failed (' + eAudio.message + '), retrying without audio...');
                            vidStream = await navigator.mediaDevices.getDisplayMedia({
                                audio: false,
                                video: videoConstraint
                            });
                        } catch (eNoAud) {
                            console.warn('[host] getDisplayMedia failed for ' + selectedSourceId + ' (' + eNoAud.message + '), trying legacy desktop capturer...');
                            vidStream = await navigator.mediaDevices.getUserMedia({
                                audio: false,
                                video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: selectedSourceId } }
                            });
                        }
                    }
                } else {
                    vidStream = await navigator.mediaDevices.getDisplayMedia({
                        audio: false,
                        video: videoConstraint
                    });
                }
                log(I18N.t('Using selected source:') + ' ' + selectedSourceId, 'ok');

                let tempAudioTrack = null;
                // macOS does not support 'loopback' in getDisplayMedia — capture macOS system audio via getUserMedia
                const isMac = navigator.userAgent.includes('Mac OS X') || navigator.platform.toLowerCase().includes('mac');
                const needsLegacyAudio = isMac && audioSettings.forceAudioEnabled;
                if (needsLegacyAudio) {
                    try {
                        const audStream = await navigator.mediaDevices.getUserMedia({
                            audio: { mandatory: { chromeMediaSource: 'desktop' } },
                            video: false
                        });
                        tempAudioTrack = audStream.getAudioTracks()[0];
                    } catch (audErr) {
                        if (audErr.name === 'NotAllowedError' || audErr.name === 'AbortError') {
                            sysChat(I18N.t('System audio capture cancelled by user.'));
                        } else {
                            console.warn('[host] Could not attach system audio to capture:', audErr.message);
                            log(I18N.t('Could not attach system audio to window capture.'), 'warn');
                        }
                    }
                }

                screenStream = new MediaStream([vidStream.getVideoTracks()[0]]);

                // Add the getDisplayMedia audio track (Windows) OR the manually captured track (macOS)
                const existingAudio = vidStream.getAudioTracks()[0];
                if (existingAudio) screenStream.addTrack(existingAudio);
                else if (tempAudioTrack) screenStream.addTrack(tempAudioTrack);

            } catch (e) {
                if (e.name === 'NotAllowedError' || e.name === 'AbortError') {
                    sysChat('Source selection cancelled by user, falling back to native picker.');
                } else if (e.name === 'StaleSourceError') {
                    // Handled gracefully above, do not log a second scary warning
                } else {
                    console.error('[host] Source selection failed, falling back to full screen / native picker:', e);
                    log(I18N.t('Source selection failed, falling back to native picker:') + ' ' + e.message, 'warn');
                }
                selectedSourceId = null;
                // If an individual window capture failed on Windows, gracefully fall back to full screen (DXGI)
                if (isWindows && isWindowCap) {
                    try {
                        log('Window capture unavailable for this game, falling back to full screen (DXGI)...', 'warn');
                        await window.electronAPI.setSelectedSource('screen:0:0', 'Screen 1');
                        screenStream = await navigator.mediaDevices.getDisplayMedia({
                            audio: audioSettings.forceAudioEnabled,
                            video: {}
                        });
                    } catch (_) {}
                }
                if (!screenStream) {
                    try {
                        screenStream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);
                    } catch (e2) {
                        if (isWindows) {
                            log('Ultimate native picker fallback failed, attempting legacy Windows capture...', 'warn');
                            try {
                                await window.electronAPI.setSelectedSource('screen:0:0', 'Screen 1');
                                try {
                                    screenStream = await navigator.mediaDevices.getDisplayMedia({
                                        audio: false,
                                        video: {}
                                    });
                                } catch (_) {
                                    screenStream = await navigator.mediaDevices.getUserMedia({
                                        audio: false,
                                        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'screen:0:0' } }
                                    });
                                }
                            } catch (e3) {
                                console.error('[host] Capture failed [Windows Desktop Media API]:', e3);
                                log('Capture failed [Windows/Mac Desktop API]: ' + e3.message, 'err');
                            }
                        } else {
                            throw e2;
                        }
                    }
                }
            }
        } else if (!screenStream && !window._portalAttemptFailed) {
            // Ultimate fallback — native picker
            try {
                screenStream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);
            } catch (e) {
                if (isWindows) {
                    log('Native picker failed, attempting legacy Windows capture...', 'warn');
                    try {
                        await window.electronAPI.setSelectedSource('screen:0:0', 'Screen 1');
                        try {
                            screenStream = await navigator.mediaDevices.getDisplayMedia({
                                video: {},
                                audio: false
                            });
                        } catch (_) {
                            screenStream = await navigator.mediaDevices.getUserMedia({
                                audio: false,
                                video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'screen:0:0' } }
                            });
                        }
                    } catch (e3) {
                        console.error('[host] Native picker fallback failed:', e3);
                    }
                } else if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
                    log('Native picker failed (' + e.message + '), retrying video-only...', 'warn');
                    try {
                        screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
                    } catch (e2) {
                        if (window.electronAPI && window.electronAPI.getWindowSources) {
                            try {
                                const srcs = await window.electronAPI.getWindowSources({ types: ['screen', 'window'] });
                                const primary = Array.isArray(srcs) ? (srcs.find(s => s.isScreen || (s.id && s.id.startsWith('screen:'))) || srcs[0]) : null;
                                if (primary && primary.id) {
                                    screenStream = await navigator.mediaDevices.getUserMedia({
                                        audio: false,
                                        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: primary.id } }
                                    });
                                }
                            } catch (e3) {
                                log('Capture fallback failed: ' + (e3.message || e2.message), 'err');
                            }
                        } else {
                            log('Capture failed: ' + e2.message, 'err');
                        }
                    }
                }
            }
        } else if (!screenStream) {
            sysChat('Auto-capture cancelled — no second picker will be shown. Click Start to capture manually.');
        }

        if (selectedSourceId) activeSourceId = selectedSourceId;
        selectedSourceId = null;
        if (!screenStream) {
            if (window._portalAttemptFailed) {
                // Silently abort if portal attempt failed (handled via UI notification)
                if (typeof setCapDot === 'function') setCapDot('off');
            } else {
                log('Capture failed: No stream returned. Try without system audio.', 'err');
                if (typeof setCapDot === 'function') setCapDot('err');
                if (isWindows) reportWindowsCaptureFailureDiagnostic();
            }
            const badge = document.getElementById('capStatus');
            if (badge && typeof launchGameData !== 'undefined' && launchGameData) {
                badge.textContent = 'Capture cancelled — click Start to retry';
            }
            // Return to a clean stopped state so the host stays fully usable
            // after a denied/cancelled picker instead of freezing mid-launch.
            streamActive = false;
            window._autoCapture = false;
            _elDisabled('btnStart', false);
            _elDisabled('btnSwitch', true);
            _elDisabled('btnStop', true);
            return;
        }

        const vTrack = screenStream.getVideoTracks()[0];
        if (!vTrack || vTrack.readyState === 'ended') {
            throw new DOMException("Stream ended unexpectedly", "AbortError");
        }

        const settings = vTrack.getSettings();
        const combined = new MediaStream();

        // ── PIPELINE SELECTION ────────────────────────────────────────────────
        // vTrack is ALWAYS added to combined so WebRTC viewers get a video track.
        // WebCodecs is only active when explicitly selected (wc=1 flag) OR
        // when VPS mode is active AND the pipeline select is set to webcodecs.
        // This preserves WebRTC as a functional fallback even in VPS mode.
        vTrack.contentHint = 'motion';
        combined.addTrack(vTrack);

        const urlParams = new URLSearchParams(window.location.search);
        const pipelineEl = document.getElementById('pipelineSelect');
        const pipelineVal = pipelineEl ? pipelineEl.value : 'native';
        const forceWc = urlParams.get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';
        if (forceWc) {
            log('WebCodecs pipeline active.', 'ok');
            startWebCodecsNetworkPipeline(vTrack.clone());
        }

        let aTrack = screenStream.getAudioTracks()[0] || null;

        const findLoopbackDevice = async () => {
            const devices = await navigator.mediaDevices.enumerateDevices();
            const audioInputs = devices.filter(d => d.kind === 'audioinput');
            const match = audioInputs.find(d =>
                d.label.includes('NearcadeVirtualCapture') ||
                d.label.includes('NearcadeVirtual') ||
                d.label.includes('NearcadeAppMic') ||
                d.label.includes('NearcadeVirtualMic') ||
                d.label.includes('NearcadeMic_') ||
                d.label.includes('NearcadeAppAudio') ||
                d.label.includes('NearsecVirtualCapture') ||
                d.label.includes('NearsecVirtual') ||
                d.label.includes('Nearsec_App_Mic') ||
                d.label.includes('Nearsec_Virtual_Mic') ||
                d.label.includes('NearsecAppMic') ||
                d.label.includes('Nearsec_App_Audio') ||
                d.label.includes('NearsecAppAudio')
            );
            return { match, audioInputs };
        };

        if (isLinux) {
            try {
                try {
                    const unlockStream = await navigator.mediaDevices.getUserMedia({ audio: true });
                    _forceKillStream(unlockStream);
                } catch (e) { log(I18N.t('Audio permission missing, loopback labels hidden'), 'warn'); }

                let { match: loopbackDevice, audioInputs } = await findLoopbackDevice();
                for (let retry = 0; !loopbackDevice && retry < 4; retry++) {
                    await new Promise(r => setTimeout(r, 1500));
                    if (!currentStream) break;
                    ({ match: loopbackDevice, audioInputs } = await findLoopbackDevice());
                }

                if (loopbackDevice) {
                    const audioStream = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            deviceId: { exact: loopbackDevice.deviceId },
                            echoCancellation: false,
                            noiseSuppression: false,
                            autoGainControl: false,
                            channelCount: 2
                        }
                    });
                    aTrack = audioStream.getAudioTracks()[0];
                    if (aTrack) log(I18N.t('System audio captured'), 'ok');
                } else {
                    const labels = audioInputs.map(d => d.label || 'Hidden').join(', ');
                    log(I18N.t('Virtual cable not found. Seen labels:') + ' ' + labels, 'warn');
                }
            } catch (audErr) {
                if (audErr.name !== 'NotAllowedError' && audErr.name !== 'AbortError') {
                    console.warn('Linux audio loopback initialization failed:', audErr);
                }
            }
        }

        const disableFallback = localStorage.getItem('ns_disable_python_audio') === 'true';

        if (aTrack) {
            combined.addTrack(aTrack);
            if (typeof attachDesktopGain === 'function') attachDesktopGain(combined);
            log(I18N.t('System Audio Track Found:') + ' ' + (aTrack.label || 'default'), 'ok');
            if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop-audio-fallback' }));
        } else {
            if (!disableFallback) {
                log(I18N.t('Browser audio capture unavailable. Re-checking before Python fallback (12s)...'), 'warn');
                setTimeout(async () => {
                    if (!currentStream) return;
                    if (combined.getAudioTracks().some(t => t.readyState === 'live')) return;
                    if (isLinux) {
                        try {
                            const { match } = await findLoopbackDevice();
                            if (match) {
                                const audioStream = await navigator.mediaDevices.getUserMedia({
                                    audio: { deviceId: { exact: match.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 }
                                });
                                const lateTrack = audioStream.getAudioTracks()[0];
                                if (lateTrack) {
                                    combined.addTrack(lateTrack);
                                    if (typeof attachDesktopGain === 'function') attachDesktopGain(combined);
                                    log(I18N.t('System audio captured on retry:') + ' ' + (lateTrack.label || 'default'), 'ok');
                                    return;
                                }
                            }
                        } catch (_) { }
                    }
                    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'start-audio-fallback' }));
                    log(I18N.t('Python OS-level audio fallback activated.'), 'ok');
                }, 12000);
            } else {
                log(I18N.t('Browser capture failed. (Python Fallback disabled)'), 'err');
            }
        }

        if (appSettings.captureMic) {
            try {
                const micConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
                if (selectedMicDeviceId && selectedMicDeviceId !== 'default') {
                    micConstraints.deviceId = { exact: selectedMicDeviceId };
                }
                const micStream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints, video: false });
                const micTrack = micStream.getAudioTracks()[0];
                if (micTrack) {
                    try {
                        const ctx = new (window.AudioContext || window.webkitAudioContext)();
                        const src = ctx.createMediaStreamSource(new MediaStream([micTrack]));
                        const gain = ctx.createGain();
                        const dst = ctx.createMediaStreamDestination();
                        const savedVol = parseInt(localStorage.getItem('ns_host_mic_gain') ?? '100', 10) / 100;

                        gain.gain.value = (window._masterMuteActive || hostMicMuted) ? 0 : savedVol;

                        src.connect(gain);
                        gain.connect(dst);
                        _hostMicGainNode = gain;

                        window._nsMicCtx = ctx;
                        window._nsMicSrc = src;
                        if (ctx.state === 'suspended') ctx.resume();

                        const analyser = ctx.createAnalyser();
                        analyser.fftSize = 256;
                        analyser.smoothingTimeConstant = 0.2;
                        gain.connect(analyser);
                        _viewerVADs['host_0'] = { audioCtx: ctx, source: gain, analyser, talking: false, silenceStart: 0 };
                        _startVADBroadcast();

                        combined.addTrack(dst.stream.getAudioTracks()[0]);
                        log(I18N.t('Microphone added:') + ' ' + (micTrack.label || 'default'), 'ok');
                    } catch (e) {
                        console.warn('[HostAudio] Mic Gain node failed:', e);
                        combined.addTrack(micTrack);
                    }
                }
            } catch (e) {
                if (e.name === 'NotAllowedError' || e.name === 'AbortError') {
                    sysChat(I18N.t('Mic capture cancelled by user.'));
                } else {
                    log(I18N.t('Mic capture failed:') + ' ' + e.message, 'warn');
                }
            }
        }

        currentStream = combined;
        _startViewerStatsPoll();

        const cb = document.getElementById('codecBadge');
        if (cb) cb.textContent = document.getElementById('codecSelect').value;

        const prev = document.getElementById('preview');
        if (appSettings.hidePreviewOnStart) {
            previewHidden = true;
            prev.style.display = 'none';
            const btn = document.getElementById('btnPreviewToggle');
            if (btn) { btn.innerHTML = SVG_EYE_CLOSED; btn.style.color = 'var(--warn)'; }
        } else {
            prev.srcObject = screenStream;
        }

        if (settings.width && settings.height) prev.style.aspectRatio = settings.width + '/' + settings.height;
        document.getElementById('prevOverlay').classList.add('hidden');

        const finalAudioTracks = currentStream.getAudioTracks();
        const ti = document.getElementById('trackInfo');
        if (ti) {
            ti.innerHTML =
                '<strong>' + (vTrack.label?.split('(')[0].trim() || 'Screen') + '</strong><br>' +
                settings.width + '×' + settings.height + ' @ ' + Math.round(settings.frameRate || 0) + 'fps<br>' +
                (finalAudioTracks.length > 0 ? 'Audio: active' : (disableFallback && !aTrack ? 'No audio' : 'Audio: OS fallback'));
        }

        const liveResEl = document.getElementById('liveResDisplay');
        const liveResText = document.getElementById('liveResText');
        function _updateRes() {
            if (!currentStream) { clearInterval(_resInterval); return; }
            const vt = currentStream.getVideoTracks()[0];
            if (!vt) return;
            const s = vt.getSettings();
            const label = (s.width && s.height)
                ? s.width + '×' + s.height + ' @ ' + Math.round(s.frameRate || 0) + ' fps'
                : '';
            if (label) {
                if (liveResText) liveResText.textContent = label;
                if (liveResEl) liveResEl.style.display = 'block';
                const alt = document.getElementById('trackInfoAlt');
                if (alt && !alt.innerHTML.includes('<strong>')) {
                    alt.textContent = label;
                }
            }

            // WebRTC HW Encoding Diagnostics
            const pcList = Object.values(peerConnections);
            if (pcList.length > 0 && typeof pcList[0]?.getStats === 'function') {
                pcList[0].getStats().then(stats => {
                    let isHw = false;
                    let hwStr = '';
                    stats.forEach(report => {
                        if (report.type === 'outbound-rtp' && report.kind === 'video') {
                            if (report.encoderImplementation) {
                                const impl = report.encoderImplementation.toLowerCase();
                                isHw = !impl.includes('libvpx') && !impl.includes('openh264') && !impl.includes('fallback');
                                hwStr = report.encoderImplementation;
                            }
                        }
                    });
                    const cb = document.getElementById('codecBadge');
                    if (cb && hwStr) {
                        cb.title = `Encoder: ${hwStr} (${isHw ? 'Hardware' : 'Software'})`;
                        if (isHw) {
                            cb.style.border = '1px solid var(--ok)';
                            cb.style.color = 'var(--ok)';
                        } else {
                            cb.style.border = '';
                            cb.style.color = '';
                        }
                    }
                }).catch(() => { });
            }
        }
        _updateRes();
        if (window._resInterval) clearInterval(window._resInterval);
        window._resInterval = setInterval(_updateRes, 2000);

        setCapDot('live');
        _startStatsHud();

        // Independent host-delay loop — not gated by stats HUD
        // (equalize is a latency feature, not just a statistics feature).
        _startHostDelayLoop();

        // Notify VPS viewers the stream is now active so they dismiss standby
        if (_vpsWs && _vpsAuthOk && _vpsWs.readyState === 1) {
            _vpsWs.send(JSON.stringify({ type: 'stream-active', pinRequired: pinEnabled }));
        }

        setTimeout(() => {
            const checkTrack = currentStream ? currentStream.getAudioTracks()[0] : null;
            if (checkTrack || (!aTrack && !disableFallback)) {
                setAudDot('live', 'Audio active');
                if (checkTrack) startAudioMeter(currentStream);
            } else {
                setAudDot('warn', 'No audio — Check source');
            }
        }, 500);

        ws.send(JSON.stringify({ type: 'host-stream-ready', title: (vTrack.label?.split('(')[0].trim() || '') }));
        _startStreamThumbnailLoop();
        sysChat(I18N.t('Stream started.'));
        [...knownViewers].forEach(id => sendOfferToViewer(id));

        vTrack.onended = () => { log(I18N.t('Capture ended by OS'), 'warn'); stopCapture(); };
        _elDisabled('btnSwitch', false);
        _elDisabled('btnStop', false);
        _elDisabled('btnKbmPanic', false);
        updatePlaygroundToolbarState(true);

        if (window._obsWin && !window._obsWin.closed) {
            const obsVid = window._obsWin.document.getElementById('obs-video');
            if (obsVid) { obsVid.srcObject = currentStream; obsVid.play().catch(() => { }); }
        }

    } catch (err) {
        // UNFREEZE TRIGGER: Now runs cleanly whether by user abort or by our timeout
        const sysName = isLinux ? (window.electronAPI ? "Wayland/PipeWire" : "Linux Native") : "Windows/Mac Desktop API";

        if (err.name === 'NotAllowedError' || err.name === 'AbortError') {
            sysChat(`Screen capture cancelled by user [${sysName}]`);
            setCapDot('');
        } else {
            log(`Capture failed [${sysName}]: ${err.message}`, 'err');
            setCapDot('err');
            if (isWindows) reportWindowsCaptureFailureDiagnostic();
        }

        streamActive = false;
        window._autoCapture = false;

        _elDisabled('btnStart', false);
        _elDisabled('btnSwitch', true);
        _elDisabled('btnStop', true);
        updatePlaygroundToolbarState(false);
    }
}

/**
 * Surfaces actionable GPU/driver diagnostics when Windows desktop capture fails,
 * particularly when all adapters report Active: false in System Doctor.
 */
async function reportWindowsCaptureFailureDiagnostic() {
    try {
        const res = await fetch('/api/system-doctor');
        if (!res.ok) return;
        const data = await res.json();
        const checks = Array.isArray(data.checks) ? data.checks : [];
        const gpuCheck = checks.find(c => c && c.id === 'win_gpu_adapter');
        const devices = gpuCheck && gpuCheck.details && Array.isArray(gpuCheck.details.devices)
            ? gpuCheck.details.devices
            : [];
        const allInactive = devices.length > 0 && devices.every(d => !d.active);

        if ((gpuCheck && gpuCheck.status === 'fail') || allInactive) {
            const msg = 'Windows GPU driver issue detected (all GPUs report Active: false). Update or reinstall your GPU drivers, or check Windows Graphics Settings — capture cannot start without an active display adapter.';
            log(msg, 'err');
            if (typeof sysChat === 'function') sysChat(msg);
            const badge = document.getElementById('capStatus');
            if (badge) badge.textContent = 'GPU driver issue (Active: false) — check drivers';
            return;
        }
    } catch (_) {
        // Ignore diagnostic fetch errors during capture failure handling.
    }
    log('Windows capture is experimental (community-supported). If window and screen capture both fail, check your GPU drivers or Windows Graphics Settings for Nearcade.', 'warn');
}

// ── Windows-safe aggressive stream teardown ───────────────────────────────────
// Chromium on Windows refuses to start a new getUserMedia capture if the
// previous MediaStreamTrack was not explicitly stopped AND nulled. A simple
// forEach(t.stop()) is not sufficient — we must null each track reference
// and then null currentStream itself so the GC can release the OS handle.
function _forceKillStream(stream) {
    if (!stream) return;
    
    // Explicitly sever UI references to force Chromium to release the XDG Wayland portal token
    const prev = document.getElementById('preview');
    if (prev && prev.srcObject === stream) prev.srcObject = null;
    const localVideo = document.getElementById('localVideo');
    if (localVideo && localVideo.srcObject === stream) localVideo.srcObject = null;
    
    try {
        const tracks = stream.getTracks();
        for (let i = 0; i < tracks.length; i++) {
            try { tracks[i].stop(); } catch (_) { }
            tracks[i] = null;
        }
    } catch (_) { }
}

// ── DRM/KMS Canvas Frame Loop ─────────────────────────────────────────────────
// Polls the native DRM addon for raw RGBA frames via IPC and draws them onto
// a canvas whose captureStream() feeds the WebRTC pipeline. This is the only
// Wayland capture path that does not trigger xdg-desktop-portal.
function _drmCanvasLoop(ctx, dims, canvas) {
    let running = true;
    let busy = false;
    let failedFrames = 0;
    const MAX_FAILURES = 3;
    function tick() {
        if (!running || busy) return;
        busy = true;
        window.electronAPI.drmCaptureGetFrame()
            .then(buf => {
                if (!running) return;
                const expect = dims.width * dims.height * 4;
                if (!buf || buf.byteLength < expect) {
                    failedFrames++;
                    if (failedFrames >= MAX_FAILURES) {
                        log('DRM capture failing (' + failedFrames + ' failures), stopping', 'warn');
                        running = false;
                        window.electronAPI.drmCaptureStop().catch(() => { });
                        window._stopDrmLoop = null;
                        if (window._onDrmFailed) window._onDrmFailed();
                        return;
                    }
                    busy = false;
                    requestAnimationFrame(tick);
                    return;
                }
                failedFrames = 0;
                const imageData = new ImageData(new Uint8ClampedArray(buf.buffer || buf, 0, expect), dims.width);
                ctx.putImageData(imageData, 0, 0);
                busy = false;
                requestAnimationFrame(tick);
            })
            .catch(() => {
                failedFrames++;
                if (failedFrames >= MAX_FAILURES) {
                    log('DRM capture error (' + failedFrames + ' failures), stopping', 'warn');
                    running = false;
                    window.electronAPI.drmCaptureStop().catch(() => { });
                    window._stopDrmLoop = null;
                    if (window._onDrmFailed) window._onDrmFailed();
                    return;
                }
                busy = false;
                requestAnimationFrame(tick);
            });
    }
    tick();
    window._stopDrmLoop = function () {
        running = false;
        window.electronAPI.drmCaptureStop().catch(() => { });
    };
}

function stopCapture() {
    const _wasArcade = isArcade;
    isArcade = false;
    if (window._stopDrmLoop) { window._stopDrmLoop(); window._stopDrmLoop = null; }
    if (currentStream) { _forceKillStream(currentStream); currentStream = null; }
    if (window._multiStreams) {
        window._multiStreams.forEach(s => _forceKillStream(s));
        window._multiStreams = [];
    }
    if (window.viewerWindowAssignments) window.viewerWindowAssignments = {};
    if (window._resInterval) { clearInterval(window._resInterval); window._resInterval = null; }
    if (window._gstPreviewInterval) { clearInterval(window._gstPreviewInterval); window._gstPreviewInterval = null; }
    if (window._gstPreviewStream) { _forceKillStream(window._gstPreviewStream); window._gstPreviewStream = null; }
    const localVideo = document.getElementById('localVideo');
    if (localVideo) { localVideo.poster = ''; localVideo.srcObject = null; }
    window._nsPollId = null;
    const mjpegImg = document.getElementById('ns-gstreamer-mjpeg');
    if (mjpegImg) {
        mjpegImg.src = '';
        mjpegImg.style.display = 'none';
    }
    if (window._obsWin && !window._obsWin.closed) {
        const obsVid = window._obsWin.document.getElementById('obs-video');
        if (obsVid) obsVid.srcObject = null;
    }
    _stopStatsHud();
    _stopHostDelayLoop();
    stopAudioMeter();

    // Clean up host mic audio graph so toggle can re-init cleanly on next stream start
    _hostMicGainNode = null;
    if (window._nsMicCtx) { try { window._nsMicCtx.close(); } catch (_) { } window._nsMicCtx = null; }
    if (window._nsMicSrc) { window._nsMicSrc = null; }
    if (_viewerVADs['host_0']) {
        try { _viewerVADs['host_0'].audioCtx.close(); } catch (_) { }
        delete _viewerVADs['host_0'];
    }
    // Stop VAD broadcast if no viewers remain
    if (Object.keys(_viewerVADs).length === 0 && _vadInterval) {
        clearInterval(_vadInterval); _vadInterval = null; _lastActiveString = '';
    }
    _stopViewerStatsPoll();

    // Notify VPS viewers the stream has stopped — triggers standby screen
    if (_vpsWs && _vpsAuthOk && _vpsWs.readyState === 1) {
        _vpsWs.send(JSON.stringify({ type: 'stream-idle', pinRequired: pinEnabled }));
    }

    if (window._webcodecsReader) { try { window._webcodecsReader.cancel(); } catch (_) { } window._webcodecsReader = null; }
    if (_wcEncoder && _wcEncoder.state !== 'closed') { try { _wcEncoder.close(); } catch (_) { } }
    _wcEncoder = null;
    _wcForceKeyframe = false;
    window._gstWcConfig = false;
    // Manual stop = fresh intent: reset wedge-ladder budgets so the next
    // Start gets full automatic recovery again.
    window._wcAutoRestarts = 0;
    window._wcZeroOutWindows = 0;
    window._wcStarvedWindows = 0;
    window._wcOutstanding = 0;
    const wcCanvas = document.getElementById('webcodecs-preview-canvas');
    if (wcCanvas) wcCanvas.remove();

    // Stop backend pipeline if it was running (FFmpeg/GStreamer/WiVRn)
    fetch(`/api/capture/stop`, { method: 'POST' }).catch(() => { });
    const ffmpegVid = document.getElementById('ffmpeg-hidden-video');
    if (ffmpegVid) {
        try { ffmpegVid.pause(); ffmpegVid.src = ''; ffmpegVid.load(); } catch (_) {}
        ffmpegVid.remove();
    }
    if (window._ffmpegHealthInterval) { clearInterval(window._ffmpegHealthInterval); window._ffmpegHealthInterval = null; }
    const prevEl = document.getElementById('preview');
    if (prevEl) prevEl.srcObject = null;
    _elClass('prevOverlay', 'hidden', false);
    setCapDot(''); setAudDot('', 'No audio');
    _elText('trackInfo', '');
    // Reset Live Status
    const alt = document.getElementById('trackInfoAlt');
    if (alt) alt.textContent = 'No stream active';
    const liveResEl = document.getElementById('liveResDisplay');
    if (liveResEl) liveResEl.style.display = 'none';
    // Reset preview button to eye-open SVG
    previewHidden = false;
    const prevBtn = document.getElementById('btnPreviewToggle');
    if (prevBtn) { prevBtn.innerHTML = SVG_EYE_OPEN; prevBtn.style.color = ''; }
    // Restore "Click Start" overlay text
    const overlaySpan = document.querySelector('#prevOverlay span');
    if (overlaySpan) overlaySpan.textContent = 'Click Start to begin sharing';
    _elDisabled('btnStart', false);
    _elDisabled('btnSwitch', true);
    _elDisabled('btnStop', true);
    _elDisabled('btnKbmPanic', true);
    kbmPanicActive = false;
    updatePlaygroundToolbarState(false);
    updateKbmPanicButton();
    Object.values(peerConnections).forEach(pc => { try { pc.close(); } catch (_) { } });
    peerConnections = {};
    streamActive = false;
    _stopConnectionWatchdog();
    _updateDiscordRPC();

    if (ws && ws.readyState === 1) {
        if (_wasArcade) {
            ws.send(JSON.stringify({ type: 'arcade-session-stop' }));
        }
        ws.send(JSON.stringify({ type: 'host-stream-stopped' }));
        _stopStreamThumbnailLoop();
    }
    
    if (window.P2PManager && window.P2PManager.hostSession) {
        window.P2PManager.hostSession.viewers.forEach(viewer => {
            window.P2PManager.sendToPeer(viewer.id, { type: 'host-stream-stopped' });
        });
        setTimeout(() => {
            window.P2PManager.closeAll();
        }, 200);
    }

    if (arcadePingInterval) {
        clearInterval(arcadePingInterval);
        arcadePingInterval = null;
        if (arcadeChannel) arcadeChannel.trigger('client-session-stop', { id: hostSessionId });
        fetch((window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net') + '/api/arcade/stop', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: hostSessionId })
        }).catch(() => { });
        log(I18N.t('Arcade Mode: Session ended on Arcade'), 'warn');

        // Restore the Arcade button SVG icon
        const btnArcade = document.getElementById('btnArcade');
        if (btnArcade) {
            btnArcade.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`;
        }
    }

    // Re-enable PIN toggle after arcade
    const pinToggle = document.getElementById('pinToggle');
    if (pinToggle) { pinToggle.disabled = false; pinToggle.style.opacity = ''; pinToggle.style.cursor = ''; }

    if (arcadeOverrodePin) {
        arcadeOverrodePin = false;
        pinEnabled = true;
        if (pinToggle) { pinToggle.textContent = 'ON'; pinToggle.className = 'pin-toggle-btn on'; }
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set-pin', enabled: true }));
        log(I18N.t('PIN re-enabled after Arcade session'), 'ok');
    }

    // NEW: Unlock PIN UI when session ends (MOVED HERE SO IT ALWAYS RUNS)
    const pinSwitch = document.getElementById('arcadeRequirePin');
    const pinDisplay = document.getElementById('pinVal');

    if (pinSwitch) {
        pinSwitch.disabled = false;
        pinSwitch.title = '';
    }
    if (pinDisplay && pinDisplay.dataset.originalPin) {
        pinDisplay.textContent = pinDisplay.dataset.originalPin;
    }

    log(I18N.t('Capture stopped'));
    sysChat(I18N.t('Host stopped sharing.'));

    // ── P2P-INVITE STOP FALLBACK ─────────────────────────────────────────────
    // ONLY when the host invited a friend into a P2P session. Holds for 9
    // seconds before fully returning the setup to normal: if the invited
    // friend is still connected to the P2P room, keep waiting until they
    // leave, then restore the user's previous tunnel cleanly. Normal (non-
    // invite) sessions never enter this path.
    if (window._p2pInviteUuid) {
        const invitedUuid = window._p2pInviteUuid;
        const restoreProvider = window._p2pRestoreProvider || 'cloudflared';
        log(I18N.t('Holding P2P session for 9s before restoring your tunnel...'), 'ok');
        setTimeout(() => {
            const poll = setInterval(() => {
                // Only restore if this is still the SAME invite session —
                // a new invite must never be clobbered by a stale poll.
                if (window._p2pInviteUuid !== invitedUuid) {
                    clearInterval(poll);
                    return;
                }
                const peers = window._p2pPeerCount || 0;
                if (peers <= 0) {
                    clearInterval(poll);
                    restoreTunnelAfterP2PInvite(restoreProvider);
                    return;
                }
            }, 2000);
            // Safety cap: never wait forever — restore after 2 minutes max
            setTimeout(() => {
                clearInterval(poll);
                if (window._p2pInviteUuid === invitedUuid) {
                    restoreTunnelAfterP2PInvite(restoreProvider);
                }
            }, 120000);
        }, 9000);
    }

    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('auto') === '1') {
        console.log('[Headless] Stream terminated. Executing suicide protocol to restart worker.');
        if (window.electronAPI && window.electronAPI.close) {
            window.electronAPI.close();
        }
    }
}

// Restores the host's normal setup after a P2P-invite session ends.
// If their previous provider was a real tunnel it is restarted; if they were
// in manual P2P mode before, a fresh P2P room is booted so they are back to
// their original setup either way.
async function restoreTunnelAfterP2PInvite(provider) {
    if (!window._p2pInviteUuid) return;

    const restoreProvider = provider || 'cloudflared';

    if (restoreProvider === 'p2p') {
        // User's normal mode WAS manual P2P — boot a fresh P2P room
        const array = new Uint32Array(2);
        crypto.getRandomValues(array);
        const code = array[0].toString(36).padStart(6, '0') + '-' + array[1].toString(36).padStart(6, '0');
        window._isP2P = true;
        setHostP2PCode(code);
        window._p2pInviteUuid = null;
        window._p2pInviteAt = null;
        window._p2pPeerCount = 0;
        initP2PHostRoom(code);
        log(I18N.t('P2P session over — new P2P room ready'), 'ok');
    } else {
        window._isP2P = false;
        setHostP2PCode(null);
        window._p2pInviteUuid = null;
        window._p2pInviteAt = null;
        window._p2pPeerCount = 0;

        if (restoreProvider === 'vps-sfu' || restoreProvider === 'portforward') {
            // Browser-handled modes: nothing to restart server-side
            log(I18N.t('P2P session over'), 'ok');
        } else {
            try {
                const res = await fetch('/api/start-tunnel', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ provider: restoreProvider, remember: true })
                });
                await res.json();
                log(I18N.t('P2P session over — tunnel restored'), 'ok');
            } catch (_) {
                log(I18N.t('Could not restore tunnel automatically') + ' — ' + I18N.t('choose a provider again'), 'warn');
            }
        }
    }

    // Re-enable the PIN row (was forced off for P2P invite mode)
    pinEnabled = true;
    const pinRow = document.querySelector('.pin-row');
    if (pinRow) {
        pinRow.style.opacity = '';
        pinRow.style.pointerEvents = '';
        const pVal = document.getElementById('pinVal');
        if (pVal) pVal.textContent = currentPin || '----';
    }
    fetch('/api/info').then(r => r.json()).then(d => { renderUrls(d); }).catch(() => { });
}


async function startSidecarCapture(methodName, sourceId, sourceName, knownPort) {
    return new Promise(async (resolve, reject) => {
        try {
            let activePort = knownPort;
            if (!activePort) {
                // 1. Tell the backend to spin up the hardware encoder
                const capRes = await fetch('/api/capture/start', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ 
                        method: methodName || 'ffmpeg',
                        options: { sourceId, sourceName } 
                    })
                });
                const capData = await capRes.json();
                if (!capData.ok || (!capData.port && !capData.streamPort)) {
                    return reject(new Error('Failed to start sidecar capture on backend: ' + (capData.reason || 'no port')));
                }
                activePort = capData.streamPort || capData.port;
            }

            // Clean up any old instances
            let oldVideo = document.getElementById('ffmpeg-hidden-video');
            if (oldVideo) {
                try { oldVideo.pause(); oldVideo.src = ''; oldVideo.load(); } catch (_) {}
                oldVideo.remove();
            }

            // 2. Create an invisible video element to decode the stream natively
            // (It MUST be attached to the DOM for captureStream to work in Electron)
            const video = document.createElement('video');
            video.id = 'ffmpeg-hidden-video';
            video.autoplay = true;
            video.muted = true;
            video.playsInline = true;
            video.style.position = 'fixed';
            video.style.top = '0';
            video.style.left = '0';
            video.style.width = '16px';
            video.style.height = '16px';
            video.style.opacity = '0.01';
            video.style.pointerEvents = 'none';
            video.style.zIndex = '-9999';
            document.body.appendChild(video);

            const ms = new MediaSource();
            video.src = URL.createObjectURL(ms);

            let settled = false;
            const finishWithTrack = () => {
                if (settled) return;
                try {
                    const tracks = video.captureStream ? video.captureStream(60).getVideoTracks() : [];
                    if (tracks && tracks.length > 0) {
                        settled = true;
                        try { tracks[0].contentHint = 'motion'; } catch (_) {}
                        log(`FFmpeg stream hooked successfully (${video.videoWidth || '?'}x${video.videoHeight || '?'})`, 'ok');
                        resolve(tracks[0]);
                    }
                } catch (e) {
                    console.error('[Host] captureStream error:', e);
                }
            };

            ms.addEventListener('sourceopen', async () => {
                if (ms.sourceBuffers.length > 0) return;
                const candidates = [
                    'video/mp4; codecs="avc1.42e02a"',
                    'video/mp4; codecs="avc1.64002a"',
                    'video/mp4; codecs="avc1.42002a"',
                    'video/mp4; codecs="avc1.4d402a"'
                ];
                const mimeType = candidates.find(m => MediaSource.isTypeSupported(m)) || 'video/mp4; codecs="avc1.64002a"';
                let sourceBuffer;
                try {
                    sourceBuffer = ms.addSourceBuffer(mimeType);
                } catch (sbErr) {
                    return reject(new Error('MediaSource addSourceBuffer failed: ' + sbErr.message));
                }

                // 3. Connect to our dedicated HTTP stream port
                let response;
                try {
                    response = await fetch(`http://127.0.0.1:${activePort}/`);
                } catch (fetchErr) {
                    return reject(new Error('Failed to connect to stream port ' + activePort + ': ' + fetchErr.message));
                }
                if (!response.body) {
                    return reject(new Error('HTTP stream body unavailable from port ' + activePort));
                }
                const reader = response.body.getReader();

                let reading = false;
                let cleaningBuffer = false;
                let syncLoopActive = true;
                const syncPlaybackToBuffer = () => {
                    try {
                        if (video.buffered && video.buffered.length > 0) {
                            const bStart = video.buffered.start(0);
                            const bEnd = video.buffered.end(video.buffered.length - 1);
                            const drift = bEnd - video.currentTime;
                            if (video.currentTime < bStart || drift > 0.025) {
                                video.currentTime = Math.max(bStart, bEnd - 0.004);
                                video.playbackRate = 1.0;
                            } else if (drift > 0.015) {
                                video.playbackRate = 1.08;
                            } else if (drift < 0.008) {
                                video.playbackRate = 1.0;
                            }
                            if (video.paused) {
                                video.play().catch(() => {});
                            }
                        }
                    } catch (_) {}
                };

                const runSyncLoop = () => {
                    if (!syncLoopActive || !video.isConnected) return;
                    syncPlaybackToBuffer();
                    if (typeof video.requestVideoFrameCallback === 'function') {
                        video.requestVideoFrameCallback(runSyncLoop);
                    } else {
                        requestAnimationFrame(runSyncLoop);
                    }
                };
                runSyncLoop();

                const pushChunk = async () => {
                    if (reading || !sourceBuffer || sourceBuffer.updating) {
                        return;
                    }
                    reading = true;
                    try {
                        const { value, done } = await reader.read();
                        if (done) return;
                        sourceBuffer.appendBuffer(value);
                        syncPlaybackToBuffer();
                        if (video.videoWidth > 0 && !settled) {
                            setTimeout(finishWithTrack, 20);
                        }
                    } catch (err) {
                        console.error('[Host] Stream read error:', err);
                    } finally {
                        reading = false;
                    }
                };

                sourceBuffer.addEventListener('updateend', () => {
                    syncPlaybackToBuffer();
                    if (cleaningBuffer) {
                        cleaningBuffer = false;
                        pushChunk();
                        return;
                    }
                    try {
                        if (video.buffered && video.buffered.length > 0 && !sourceBuffer.updating) {
                            const bStart = video.buffered.start(0);
                            const bEnd = video.buffered.end(video.buffered.length - 1);
                            if (bEnd - bStart > 3.0) {
                                cleaningBuffer = true;
                                sourceBuffer.remove(bStart, bEnd - 1.0);
                                return;
                            }
                        }
                    } catch (_) {}
                    pushChunk();
                });
                sourceBuffer.addEventListener('error', (e) => {
                    console.error('[Host] SourceBuffer error:', e);
                });
                pushChunk(); // Kick off the loop

                video.onplaying = finishWithTrack;
                video.onloadedmetadata = () => {
                    syncPlaybackToBuffer();
                    setTimeout(finishWithTrack, 50);
                };
                video.ontimeupdate = () => {
                    finishWithTrack();
                };
                video.onloadeddata = () => {
                    syncPlaybackToBuffer();
                    setTimeout(finishWithTrack, 50);
                };
            }, { once: true });

            video.onerror = () => {
                if (!settled) {
                    settled = true;
                    const errDetail = video.error ? `${video.error.message} (code ${video.error.code})` : 'unknown';
                    reject(new Error("Video decode error: " + errDetail));
                }
            };

        } catch (err) {
            reject(err);
        }
    });
}

// ── EXPERIMENTAL WEBCODECS NETWORK TUNNEL (HOST) ──
// Last known decoder config — cached so late-joining viewers receive it
// immediately on wcChannel.onopen rather than waiting for a keyframe that
// already fired at pipeline start (when peerConnections was still empty).
let _lastWcConfig = null;
let _wcEncoder = null;
let _wcForceKeyframe = false;

// Detect hardware acceleration support for available codecs.
// Top-level (not nested in the pipeline) so the settings modal can call it.
let _wcHwSupportCache = null;
async function _getHwAccelSupport() {
    if (_wcHwSupportCache) return _wcHwSupportCache;
    try {
        const { detectAllCodecSupport } = await import('./core/hw-accel-detect.js');
        _wcHwSupportCache = await detectAllCodecSupport();
        return _wcHwSupportCache;
    } catch (_) {
        return { VP8: { supported: true, hardwareAccel: false, mimeType: 'video/vp8' } };
    }
}

// Update codec select UI to show/hide codecs based on hardware support.
// Reads the already-probed map (no per-codec re-probe, no bare globals).
async function _updateCodecSelectUI() {
    const selectEl = document.getElementById('codecSelect');
    if (!selectEl) return;

    const results = await _getHwAccelSupport();
    const currentValue = selectEl.value;

    // Clear and rebuild
    selectEl.innerHTML = '';

    const codecOrder = ['H264', 'H265', 'VP8', 'VP9', 'AV1'];

    for (const codec of codecOrder) {
        const result = results[codec];
        if (!result || !result.supported) continue;

        const option = document.createElement('option');
        option.value = codec;
        option.textContent = `${codec} (${result.hardwareAccel ? 'Hardware' : 'Software'})`;
        option.dataset.hwAccel = result.hardwareAccel ? 'true' : 'false';
        selectEl.appendChild(option);
    }

    // Restore selection if still valid
    if ([...selectEl.options].some(o => o.value === currentValue)) {
        selectEl.value = currentValue;
    } else if (selectEl.options.length > 0) {
        selectEl.value = selectEl.options[0].value;
    }
}
window._updateCodecSelectUI = _updateCodecSelectUI;

async function startWebCodecsNetworkPipeline(videoTrack) {
    console.log('[WebCodecs] Initializing Network Pipeline...');
    // Watchdog-driven restarts stay out of user chat (they already spam the
    // console on purpose); only manual/user starts announce.
    if (window._wcSilentPipelineStart) window._wcSilentPipelineStart = false;
    else if (typeof sysChat === 'function') sysChat('WebCodecs Network Pipeline Armed');

    _lastWcConfig = null;
    _wcForceKeyframe = false;
    window._wcHwFallbackDone = false;
    window._wcH264ConfigSent = false;

    // ── SINGLE-FLIGHT TEARDOWN ──────────────────────────────────────────
    // Capture restarts, track swaps, codec switches and watchdog reconnects
    // ALL re-enter here. The old instance's encoder was never closed and its
    // keyframe/ABR intervals never cleared: stale encoders kept broadcasting
    // interleaved streams while stale ABR timers reconfigured the NEW encoder
    // with OLD configs. Viewers saw that as resolution flapping, endless
    // decoder rebuilds and "frames only when it feels like it".
    if (window._webcodecsReader) { try { window._webcodecsReader.cancel(); } catch (_) {} window._webcodecsReader = null; }
    if (_wcEncoder && _wcEncoder.state !== 'closed') { try { _wcEncoder.close(); } catch (_) {} }
    _wcEncoder = null;
    if (Array.isArray(window._wcPipelineIntervals)) {
        for (const id of window._wcPipelineIntervals) { try { clearInterval(id); } catch (_) {} }
    }
    window._wcPipelineIntervals = [];
    // Generation token: stale loops/outputs/intervals from a previous instance
    // no-op themselves out even if they somehow survive teardown.
    const _pipeGen = (window._wcPipelineGen = (window._wcPipelineGen || 0) + 1);
    // Remember the live track: the top-level watchdog reconnect runs outside
    // this scope, so it restarts from here (with guards) instead of crashing
    // on an out-of-scope variable (which silently killed all recovery).
    window._wcVideoTrack = videoTrack;
    // Drop carried-over telemetry state so the fresh pipeline starts clean.
    // (Auto-restart budget is NOT reset here — only success resets it, so a
    // wedged box can't restart-loop forever. Manual Start resets via stopCapture.)
    window._wcPipeStats = { n: 0, lagSum: 0, lagMax: 0, dQ: 0, t0: 0, framesRead: 0 };
    window._wcEncodeStartTimes = new Map();
    window._wcOutstanding = 0;
    window._wcStarvedWindows = 0;
    window._wcZeroOutWindows = 0;

    // Grab the exact hardware resolution from the native capture track
    const settings = videoTrack.getSettings();
    const exactWidth = Math.floor((settings.width || 1920) / 16) * 16 || 16;
    const exactHeight = Math.floor((settings.height || 1080) / 16) * 16 || 16;

    let cfg = {};
    if (window.electronAPI && window.electronAPI.getSettings) {
        cfg = await window.electronAPI.getSettings() || {};
    }

    // 3.0.4-proven: encode at NATIVE capture size. resSelect downscaling was
    // removed with the canvas path (see loop) — the initial config matches
    // the track so there is no startup reconfigure flap either.
    const encWidth = Math.round(exactWidth / 16) * 16 || 16;
    const encHeight = Math.round(exactHeight / 16) * 16 || 16;

    // Pipeline telemetry: capture→send latency + per-cause drops + 5s
    // heartbeat summary. The summary ALWAYS fires (timer-driven): zero chunks
    // with zero reads = starved track alarm; zero chunks with reads = 100%
    // drop alarm. A silent pipeline can never hide again.
    function _reportPipeStats(fromTimer, chunk) {
        try {
            const nowMs = performance.now();
            const st = window._wcPipeStats || (window._wcPipeStats = { n: 0, lagSum: 0, lagMax: 0, dQ: 0, t0: nowMs, framesRead: 0 });
            if (!st.t0) st.t0 = nowMs;
            if (chunk) {
                const startMs = window._wcEncodeStartTimes ? window._wcEncodeStartTimes.get(chunk.timestamp) : undefined;
                if (startMs !== undefined && window._wcEncodeStartTimes) window._wcEncodeStartTimes.delete(chunk.timestamp);
                const lagMs = startMs !== undefined ? (nowMs - startMs) : (nowMs - chunk.timestamp / 1000);
                st.n++; // ALWAYS increment when a chunk is emitted
                if (lagMs >= 0 && lagMs < 10000) {
                    st.lagSum += lagMs;
                    if (lagMs > st.lagMax) st.lagMax = lagMs;
                }
            }
            if (!fromTimer && nowMs - st.t0 < 5000) return;
            const secs = Math.max(1, (nowMs - st.t0) / 1000);
            // Print gate: routine flow at most every 15s, alarms on state
            // change or every 30s. Escalation counters below still tick every
            // 5s window — only the console noise is throttled.
            const kind = st.n > 0 ? 'flow' : ((st.framesRead || 0) > 0 ? 'zero' : 'starved');
            const lastPrint = window._wcLastPipePrint || { kind: '', ms: 0 };
            const shouldPrint = kind !== lastPrint.kind || nowMs - lastPrint.ms >= (kind === 'flow' ? 15000 : 30000);
            if (shouldPrint) window._wcLastPipePrint = { kind, ms: nowMs };
            if (st.n > 0) {
                if (shouldPrint) console.log(`[WebCodecs] pipe out=${Math.round(st.n / secs)}fps sendLag avg=${Math.round(st.lagSum / st.n)}ms max=${Math.round(st.lagMax)}ms drops{queue:${st.dQ}} pend=${window._wcOutstanding || 0} src=${st.lastFrame || '?'}`);
                window._wcStarvedWindows = 0;
                window._wcZeroOutWindows = 0;
                window._wcAutoRestarts = 0;
            } else if ((st.framesRead || 0) > 0) {
                if (shouldPrint) console.error(`[WebCodecs] PIPE ALARM: ${st.framesRead} frames read, 0 emitted — all dropped {queue:${st.dQ}} pend=${window._wcOutstanding || 0}`);
                // Wedge ladder (reads flow, nothing comes out — mechanism
                // unknown, so escalate mechanically):
                //  1. windows 2-3: restart the whole pipeline same-config
                //     (fresh reader + encoder; fixes stuck engines/queues).
                //  2. windows 4+: abandon the codec for the VP8-SW baseline.
                //  3. past 6 auto-restarts total: stop escalating (alarms
                //     continue; a human needs to look).
                window._wcZeroOutWindows = (window._wcZeroOutWindows || 0) + 1;
                if (window._wcZeroOutWindows >= 2 && (window._wcAutoRestarts || 0) < 6 && typeof _forceFullReconnect === 'function') {
                    window._wcAutoRestarts = (window._wcAutoRestarts || 0) + 1;
                    window._wcZeroOutWindows = 0;
                    console.error(`[WebCodecs] Encoder wedged (attempt ${window._wcAutoRestarts}/6) — restarting pipeline same-config...`);
                    try { _forceFullReconnect(); } catch (_) {}
                } else if (window._wcZeroOutWindows >= 4 && !window._wcHwFallbackDone && typeof _fallbackToSoftwareEncoder === 'function') {
                    window._wcHwFallbackDone = true;
                    console.error('[WebCodecs] Restarts did not unstick output — falling back to VP8-SW safe baseline');
                    try { _fallbackToSoftwareEncoder('zero-output'); } catch (_) {}
                }
            } else {
                let trackState = 'unknown';
                try { trackState = (videoTrack ? videoTrack.readyState : 'no-track') + '/' + (videoTrack && videoTrack.muted ? 'muted' : 'live'); } catch (_) {}
                if (shouldPrint) console.error('[WebCodecs] PIPE ALARM: 0 frames read from capture track in ' + Math.round(secs) + 's — track starved/muted (track=' + trackState + ')');
                // A dead track never recovers on its own (portal revoked the
                // source, window closed, device suspended). After ~20s, stop
                // the pipeline instead of alarming forever: frees the encoder,
                // silences the timers, and tells the user the one action that
                // fixes it. No auto re-prompt — portals need a user gesture.
                window._wcStarvedWindows = (window._wcStarvedWindows || 0) + 1;
                const isCompanionLive = new URLSearchParams(window.location.search).get('companionHost') === '1' && videoTrack && videoTrack.readyState === 'live' && !videoTrack.muted;
                if (window._wcStarvedWindows >= 4 && !isCompanionLive) {
                    window._wcStarvedWindows = 0;
                    console.error('[WebCodecs] Capture track dead for ~20s — stopping pipeline. Click Start to re-pick the source.');
                    if (typeof sysChat === 'function') sysChat('Capture track died — click Start to re-pick the source');
                    try { if (window._webcodecsReader) window._webcodecsReader.cancel(); } catch (_) {}
                    window._webcodecsReader = null;
                    try { if (_wcEncoder && _wcEncoder.state !== 'closed') _wcEncoder.close(); } catch (_) {}
                    _wcEncoder = null;
                    if (Array.isArray(window._wcPipelineIntervals)) {
                        for (const id of window._wcPipelineIntervals) { try { clearInterval(id); } catch (_) {} }
                        window._wcPipelineIntervals = [];
                    }
                    window._wcPipelineGen = (window._wcPipelineGen || 0) + 1;
                }
            }
            window._wcPipeStats = { n: 0, lagSum: 0, lagMax: 0, dQ: 0, t0: nowMs, framesRead: 0 };
        } catch (_) {}
    }

    // Shared chunk path so a rebuilt (fallback) encoder feeds viewers identically.
    const _wcOutput = (chunk, metadata) => {
        try { if (window._wcOutstanding > 0) window._wcOutstanding--; } catch (_) {}
        if (_pipeGen !== window._wcPipelineGen) return; // stale instance: stay silent
        _reportPipeStats(false, chunk);
        // FIX: On Linux, VaapiVideoEncoder doesn't emit AVCC description for H264.
        // Extract SPS/PPS from first keyframe and send as webcodecs-config.
        // Note: EncodedVideoChunk doesn't have a codec property; use metadata or encoder config.
        const chunkCodec = metadata?.decoderConfig?.codec || encoder?._lastConfig?.codec || '';
        if (chunk.type === 'key' && chunkCodec.startsWith('avc1') && navigator.userAgent.toLowerCase().includes('linux')) {
            if (!window._wcH264ConfigSent) {
                const buffer = new ArrayBuffer(chunk.byteLength);
                chunk.copyTo(buffer);
                const cfg = _avccConfigFromAnnexB(new Uint8Array(buffer), chunk.codedWidth, chunk.codedHeight);
                if (cfg) {
                    _lastWcConfig = JSON.stringify({
                        type: 'webcodecs-config',
                        codec: cfg.codec,
                        codedWidth: cfg.width,
                        codedHeight: cfg.height,
                        description: Array.from(cfg.desc)
                    });
                    window._wcH264ConfigSent = true;
                    broadcastToViewers(_lastWcConfig);
                    console.log('[WebCodecs] Sent H264 AVCC description for Linux viewers');
                }
            }
        }

        if (metadata.decoderConfig) {
            _lastWcConfig = JSON.stringify({
                type: 'webcodecs-config',
                codec: metadata.decoderConfig.codec,
                codedWidth: metadata.decoderConfig.codedWidth || encWidth,
                codedHeight: metadata.decoderConfig.codedHeight || encHeight,
                description: metadata.decoderConfig.description
                    ? Array.from(new Uint8Array(metadata.decoderConfig.description))
                    : null
            });
            broadcastToViewers(_lastWcConfig);
        }

        const payload = new Uint8Array(1 + 8 + chunk.byteLength);
        payload[0] = chunk.type === 'key' ? 1 : 0;
        new DataView(payload.buffer).setFloat64(1, chunk.timestamp, true);
        chunk.copyTo(payload.subarray(9));

        broadcastToViewers(payload.buffer);
    };
    // Software encoder errors only log — there is nothing left to fall back to.
    const _wcSwError = (e) => console.error('[WebCodecs] Encoder Error:', e);
    // Hardware encoder death (e.g. broken VAAPI driver) rebuilds in software
    // instead of silently black-screening the stream.
    const _wcHwError = (e) => {
        console.error('[WebCodecs] Encoder Error:', e);
        if (!window._wcHwFallbackDone && _wcEncoder && encoder && encoder._lastConfig &&
            encoder._lastConfig.hardwareAcceleration !== 'prefer-software' &&
            encoder._lastConfig.codec !== 'vp8') {
            window._wcHwFallbackDone = true;
            _fallbackToSoftwareEncoder(String((e && e.message) || e));
        }
    };

    // Rebuilds the live encoder in software VP8 after a hardware driver failure.
    // The frame-reader loop keeps running against `encoder`, so swapping the
    // reference is enough — no stream restart, viewers just get a fresh config.
    async function _fallbackToSoftwareEncoder(reason) {
        // User-initiated stop nulls _wcEncoder and cancels the reader — never resurrect.
        if (!_wcEncoder || !window._webcodecsReader) return;
        const prev = (encoder && encoder._lastConfig) || {};
        try { _wcEncoder.close(); } catch (_) { }
        const swConfig = {
            codec: 'vp8',
            width: prev.width || encWidth,
            height: prev.height || encHeight,
            bitrate: prev.bitrate || 4000000,
            framerate: prev.framerate || 30,
            hardwareAcceleration: 'prefer-software',
            latencyMode: 'realtime'
        };
        let ok = { supported: false };
        try { ok = await VideoEncoder.isConfigSupported(swConfig); } catch (_) { }
        if (!ok.supported) return;
        encoder = new VideoEncoder({ output: _wcOutput, error: _wcSwError });
        _wcEncoder = encoder;
        try {
            encoder.configure(swConfig);
        } catch (e) {
            console.error('[WebCodecs] Software fallback configure failed:', e);
            return;
        }
        encoder._lastConfig = swConfig;
        _wcForceKeyframe = true;
        // Reset H264 config sent flag since we're now VP8
        window._wcH264ConfigSent = false;
        console.warn(`[WebCodecs] Hardware encoder failed (${reason}). Fell back to software VP8 — stream continues.`);
        if (typeof log === 'function') log('Hardware encoder failed, using software encoding instead.', 'warn');
    }

    // Encoder is instantiated below after config checking

    // Derive codec string from the host's UI selection so AV1/VP9/H264 are honored.
    // WebCodecs codec strings differ from WebRTC mimeTypes — map them explicitly.
    const _isCompHost = new URLSearchParams(window.location.search).get('companionHost') === '1';
    let _wcCodecSel = _isCompHost ? 'VP8' : (document.getElementById('codecSelect')?.value || 'VP8').toUpperCase();

    const _wcCodecMap = { 'AV1': 'av01.0.04M.08', 'VP9': 'vp09.00.10.08', 'VP8': 'vp8', 'H264': 'avc1.4d002a', 'H265': 'hvc1.1.6.L93.B0' };
    const _wcCodecStr = _wcCodecMap[_wcCodecSel] || 'vp8';

    // Dynamically calculate bitrate based on resolution (8 Mbps for 1080p baseline)
    const pixelRatio = (encWidth * encHeight) / (1920 * 1080);
    const dynamicBitrate = Math.max(1000000, Math.min(8000000, Math.round(8000000 * pixelRatio)));

    // Honor the user's configured bitrate — if they explicitly set one, use it.
    // Otherwise fall back to resolution-scaled dynamic bitrate (Auto mode).
    const sliderBitrate = parseInt(document.getElementById('bitrateSelect')?.value, 10) || 0;
    const cbrEnabled = document.getElementById('cbrToggle') ? document.getElementById('cbrToggle').checked : true;

    // User-configured target framerate (quality_fps in nearcade.config.json,
    // mirrored from the UI). Encoder hint only — backpressure is the queue cap.
    const _userTargetFps = parseInt(cfg.quality_fps || (function () { try { return localStorage.getItem('ns_quality_fps'); } catch (_) { return null; } })() || '0', 10)
        || Math.round(settings.frameRate || 60);

    const resolvedCodec = (encWidth * encHeight > 2228224 && _wcCodecStr === 'avc1.4d002a') ? 'avc1.4d0032' : _wcCodecStr;
    const baseBitrate = sliderBitrate > 0 ? sliderBitrate : dynamicBitrate;
    const wcConfig = {
        codec: resolvedCodec,
        width: encWidth,
        height: encHeight,
        bitrate: _isCompHost ? Math.max(12000000, baseBitrate) : baseBitrate,
        framerate: _isCompHost && resolvedCodec === 'vp8' ? Math.min(_userTargetFps, 60) : _userTargetFps,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'realtime'
    };

    // Do not inject scalabilityMode (SVC) here. 
    // It causes AMD VAAPI hardware encoders to crash on Linux, 
    // and wedges the VP8 software encoder (which falsely claims to support it).

    let supported = await VideoEncoder.isConfigSupported(wcConfig);
    if (!supported.supported) {
        wcConfig.hardwareAcceleration = 'no-preference';
        supported = await VideoEncoder.isConfigSupported(wcConfig);
    }
    if (!supported.supported) {
        console.warn(`[WebCodecs] Primary config not supported. Hardware might not support this profile.`);
    }

    let encoder;
    try {
        encoder = new VideoEncoder({
            output: _wcOutput,
            error: _wcHwError
        });
        
        // Ensure _lastConfig correctly tracks the initial state
        encoder._lastConfig = Object.assign({}, wcConfig);
        encoder.configure(wcConfig);
    } catch (e) {
        console.error('[WebCodecs] Encoder initialization failed:', e);
        _wcHwError(e);
        return;
    }
    _wcEncoder = encoder;

    console.log(`[WebCodecs] Encoder configured with codec: ${wcConfig.codec} (accel: ${wcConfig.hardwareAcceleration})`);

    const processor = new MediaStreamTrackProcessor({ track: videoTrack });
    const reader = processor.readable.getReader();
    window._webcodecsReader = reader;

    // Start connection watchdog
    _startConnectionWatchdog();

    // Pipeline telemetry drop counter (queue backpressure).
    const _bumpDrop = (k) => { try { const s = window._wcPipeStats; if (s && typeof s[k] === 'number') s[k]++; } catch (_) {} };

    async function processFrames() {
        try {
            while (true) {
                const { done, value: frame } = await reader.read();
                if (done) break;
                if (_pipeGen !== window._wcPipelineGen) { try { frame.close(); } catch (_) {} break; }
                try { if (window._wcPipeStats) window._wcPipeStats.framesRead++; } catch (_) {}
                try {
                    if (window._wcPipeStats) window._wcPipeStats.lastFrame =
                        (frame.codedWidth || 0) + 'x' + (frame.codedHeight || 0) + '/' + (frame.format || '?');
                } catch (_) {}

                if (encoder.state === 'closed') {
                    frame.close();
                    continue;
                }

                // Mark frame received for connection watchdog
                _markFrameReceived();

                // 3.0.4-proven: follow the SOURCE size (dynamic resolution
                // handling for resized emulators/capture cards). The resSelect
                // downscale + per-frame canvas scaling that came later is
                // GONE: on real boxes it wedged output to zero
                // (both H264-SW and VP8-SW, no errors) while 3.0.4's direct
                // encode flowed flawlessly under identical load. If a smaller
                // stream is wanted, captureMethod/native pipelines cover it.
                const fW = Math.floor((frame.displayWidth || frame.codedWidth) / 16) * 16 || 16;
                const fH = Math.floor((frame.displayHeight || frame.codedHeight) / 16) * 16 || 16;

                const newEncW = Math.round(fW / 16) * 16;
                const newEncH = Math.round(fH / 16) * 16;

                if (newEncW > 0 && newEncH > 0 && (newEncW !== encoder._lastConfig.width || newEncH !== encoder._lastConfig.height)) {
                    console.log(`[WebCodecs] Resolution changed from ${encoder._lastConfig.width}x${encoder._lastConfig.height} to ${newEncW}x${newEncH} (Native: ${fW}x${fH})`);
                    encoder._lastConfig.width = newEncW;
                    encoder._lastConfig.height = newEncH;
                    try { encoder.configure(encoder._lastConfig); } catch (e) { console.error(e); }
                    _wcForceKeyframe = true;
                    // Reset H264 config sent flag on resolution change
                    window._wcH264ConfigSent = false;
                }

                // Direct encode of the source frame (used by hardware and software)
                let frameToEncode = frame;

                // Low-latency backpressure: one queued frame max (and cap in-flight outstanding for companion host)
                if (encoder.encodeQueueSize > 1 || (_isCompHost && (window._wcOutstanding || 0) >= 2)) {
                    _bumpDrop('dQ');
                    frameToEncode.close();
                } else {
                    const keyFrame = _wcForceKeyframe;
                    if (keyFrame) _wcForceKeyframe = false;
                    try {
                        if (window._wcEncodeStartTimes) {
                            if (window._wcEncodeStartTimes.size > 120) window._wcEncodeStartTimes.clear();
                            window._wcEncodeStartTimes.set(frameToEncode.timestamp, performance.now());
                        }
                        encoder.encode(frameToEncode, { keyFrame });
                        // Our own in-flight count: if this grows while output
                        // stays zero, the encoder is wedged no matter what
                        // encodeQueueSize claims. The heartbeat acts on it.
                        try { window._wcOutstanding = (window._wcOutstanding || 0) + 1; } catch (_) {}
                    } catch (e) {
                        console.error('[WebCodecs] Encode frame error:', e);
                    }
                    frameToEncode.close();
                }
            }
        } catch (e) {
            console.log("[WebCodecs] Stream loop terminated.");
        }
    }
    processFrames();

    // Forced-IDR cadence (1/sec). Late-joiners and loss recovery use on-demand
    // keyframes (request-keyframe / wcChannel-open force), so the periodic
    // cadence only needs to bound worst-case drift — not run at 5Hz.
    const _kfInterval = setInterval(() => {
        if (_pipeGen !== window._wcPipelineGen) { clearInterval(_kfInterval); return; }
        if (!_wcEncoder || _wcEncoder.state !== 'configured') {
            clearInterval(_kfInterval);
            return;
        }
        _wcForceKeyframe = true;
    }, KEYFRAME_INTERVAL_MS);
    window._wcPipelineIntervals.push(_kfInterval);

    // Telemetry heartbeat: fires the pipe summary even when zero chunks flow.
    const _pipeStatTimer = setInterval(() => {
        if (_pipeGen !== window._wcPipelineGen) { clearInterval(_pipeStatTimer); return; }
        _reportPipeStats(true);
    }, 5000);
    window._wcPipelineIntervals.push(_pipeStatTimer);

    let _abrCurrentBitrate = wcConfig.bitrate;
    const _abrBaseBitrate = wcConfig.bitrate;
    
    // Only run Adaptive Bitrate if the user has Constant Bitrate (CBR) DISABLED.
    // Otherwise, it directly overrides their forced quality preferences.
    if (!cbrEnabled) {
        const _abrInterval = setInterval(() => {
            if (_pipeGen !== window._wcPipelineGen) { clearInterval(_abrInterval); return; }
            if (!_wcEncoder || _wcEncoder.state !== 'configured') {
                clearInterval(_abrInterval);
                return;
            }

            const pcList = Object.values(peerConnections);
            if (!pcList.length) return;

            const rttValues = [];
            const promises = pcList.map(pc => {
                if (typeof pc.getStats !== 'function') return Promise.resolve();
                return pc.getStats().then(stats => {
                    let bestPair = null;
                    stats.forEach(r => {
                        if (r.type === 'candidate-pair' && r.state === 'succeeded') {
                            if (!bestPair || r.currentRoundTripTime < (bestPair.currentRoundTripTime || 1)) {
                                bestPair = r;
                            }
                        }
                    });
                    if (bestPair?.currentRoundTripTime != null) {
                        rttValues.push(Math.round(bestPair.currentRoundTripTime * 1000));
                    }
                }).catch(() => {});
            });

            Promise.all(promises).then(() => {
                if (_pipeGen !== window._wcPipelineGen) return; // stale instance won the race: touch nothing
                if (rttValues.length === 0) return;

                // Sort and find median RTT to prevent one bad connection from dragging down everyone's quality
                rttValues.sort((a, b) => a - b);
                const mid = Math.floor(rttValues.length / 2);
                const medianRttMs = rttValues.length % 2 !== 0 ? rttValues[mid] : (rttValues[mid - 1] + rttValues[mid]) / 2;

                let newBitrate = _abrCurrentBitrate;
                if (medianRttMs > 150) {
                    newBitrate = Math.max(1000000, Math.round(_abrCurrentBitrate * 0.5));
                } else if (medianRttMs > 80) {
                    newBitrate = Math.max(1000000, Math.round(_abrCurrentBitrate * 0.9));
                } else if (medianRttMs < 50) {
                    newBitrate = Math.min(_abrBaseBitrate, Math.round(_abrCurrentBitrate * 1.1 + 250000));
                }

                if (newBitrate !== _abrCurrentBitrate && _wcEncoder && _wcEncoder.state === 'configured') {
                    _abrCurrentBitrate = newBitrate;
                    const nextConfig = { ...encoder._lastConfig, bitrate: newBitrate };
                    try {
                        _wcEncoder.configure(nextConfig);
                        encoder._lastConfig = nextConfig;
                        console.log(`[ABR] Median RTT: ${medianRttMs}ms | Adjusted Bitrate to ${Math.round(newBitrate/1000)}kbps`);
                    } catch (e) { }
                }
            });
        }, 2000);
        window._wcPipelineIntervals.push(_abrInterval);
}
    }

    // ── Connection Watchdog ──────────────────────────────────────────────────
    // Monitors connection health and forces recovery on stalls
    let _connWatchdogInterval = null;
    let _lastFrameReceived = 0;
    let _connectionStallCount = 0;
    const CONNECTION_STALL_TIMEOUT = 5000; // 5 seconds without frames = stall
    const MAX_STALL_RECOVERIES = 3;

    function _startConnectionWatchdog() {
        if (_connWatchdogInterval) {
            clearInterval(_connWatchdogInterval);
            _connWatchdogInterval = null;
        }
        _lastFrameReceived = performance.now();
        _connectionStallCount = 0;
        
        _connWatchdogInterval = setInterval(() => {
            if (!_wcEncoder || _wcEncoder.state !== 'configured') return;
            
            // Only monitor stalls if there are active connected viewers.
            // When 0 viewers are connected (host preview or idle), static screen delivers
            // 0 frames normally and must NOT trigger stall reconnection storms.
            const hasConnectedViewers = Object.values(peerConnections).some(pc => 
                pc && (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected')
            );
            if (!hasConnectedViewers) {
                _lastFrameReceived = performance.now();
                return;
            }

            const elapsed = performance.now() - _lastFrameReceived;
            if (elapsed > CONNECTION_STALL_TIMEOUT) {
                _connectionStallCount++;
                console.warn(`[Watchdog] Connection stall detected (${elapsed}ms), recovery attempt ${_connectionStallCount}/${MAX_STALL_RECOVERIES}`);
                
                // Force keyframe to recover
                _wcForceKeyframe = true;
                
                // Request fresh offer from all viewers
                Object.values(peerConnections).forEach(pc => {
                    if (pc && pc.connectionState === 'connected') {
                        pc.createOffer().then(offer => {
                            offer.sdp = _mungeAudioSdp(offer.sdp);
                            pc.setLocalDescription({ type: offer.type, sdp: offer.sdp }).catch(() => {});
                        }).catch(() => {});
                    }});
                
                if (_connectionStallCount >= MAX_STALL_RECOVERIES) {
                    console.error('[Watchdog] Max stall recoveries exceeded, forcing full reconnect');
                    _forceFullReconnect();
                }
            }
        }, 2000); // Check every 2 seconds
    }

    function _stopConnectionWatchdog() {
        if (_connWatchdogInterval) {
            clearInterval(_connWatchdogInterval);
            _connWatchdogInterval = null;
        }
        _lastFrameReceived = 0;
        _connectionStallCount = 0;
    }

    function _forceFullReconnect() {
        console.warn('[Watchdog] Forcing full reconnect...');
        _stopConnectionWatchdog();
        // Reset encoder
        if (_wcEncoder && _wcEncoder.state !== 'closed') {
            try { _wcEncoder.close(); } catch (_) {}
        }
        _wcEncoder = null;
        if (window._webcodecsReader) {
            try { window._webcodecsReader.cancel(); } catch (_) {}
            window._webcodecsReader = null;
        }
        // Reset encoder state
        window._wcH264ConfigSent = false;
        window._wcHwFallbackDone = false;
        window._wcForceKeyframe = true;

        // Restart pipeline (track comes from window — this function lives at
        // top level, outside the pipeline closure, so the parameter is NOT in
        // scope here; the old direct reference threw ReferenceError and no
        // recovery ever ran).
        window._wcSilentPipelineStart = true; // watchdog restarts: no chat spam
        setTimeout(() => {
            try {
                const vt = window._wcVideoTrack;
                if (!vt || vt.readyState === 'ended') {
                    console.error('[Watchdog] Cannot restart pipeline — capture track is gone. Click Start to re-pick the source.');
                    if (typeof sysChat === 'function') sysChat('Stream recovery needs a source — click Start');
                    return;
                }
                startWebCodecsNetworkPipeline(vt).catch(e => {
                    console.error('[Watchdog] Failed to restart pipeline:', e);
                });
            } catch (e) {
                console.error('[Watchdog] Restart scheduling failed:', e);
            }
        }, 1000);
    }

    // Update last frame received timestamp (call this when frames are processed)
    function _markFrameReceived() {
        _lastFrameReceived = performance.now();
    }

    let _lastKeyframeTime = 0;

// ── GStreamer native chunk ingest ──
// Feeds Rust-sidecar H264 Annex-B chunks into the exact same viewer transport
// as the browser WebCodecs pipeline: one decoder-config JSON, then binary
// frames (1-byte keyflag + 8-byte micros timestamp + payload).
function _splitNalus(data) {
    // Split one access unit into raw NAL payloads (no start codes, no
    // length prefixes), accepting BOTH framings:
    //  - Annex-B (00 00 01 / 00 00 00 01 delimited; x264 byte-stream output)
    //  - AVCC (4-byte big-endian lengths; what avc1 decoders actually want
    //    and what the VA-API chunk pipeline emits)
    const nalus = [];
    if (!data || data.length < 5) return nalus;
    const hasStartCodeAt0 = (data[0] === 0 && data[1] === 0 &&
        (data[2] === 1 || (data[2] === 0 && data[3] === 1)));
    if (!hasStartCodeAt0) {
        // Try AVCC length-walk with strict sanity (lengths must chain
        // exactly through the buffer); fall through to Annex-B scan below
        // if it doesn't parse cleanly.
        let offs = [];
        let p = 0, ok = false;
        while (p + 4 <= data.length) {
            const len = (data[p] * 16777216) + (data[p + 1] << 16) + (data[p + 2] << 8) + data[p + 3];
            if (len <= 0 || len > 8 * 1024 * 1024 || p + 4 + len > data.length) break;
            offs.push([p + 4, p + 4 + len]);
            p += 4 + len;
            if (p === data.length) { ok = true; break; }
        }
        if (ok && offs.length) {
            for (const [s, e] of offs) nalus.push(data.subarray(s, e));
            return nalus;
        }
    }
    let i = 0;
    while (i < data.length - 3) {
        let sc = 0;
        if (data[i] === 0 && data[i + 1] === 0) {
            if (data[i + 2] === 1) sc = 3;
            else if (data[i + 2] === 0 && data[i + 3] === 1) sc = 4;
        }
        if (!sc) { i++; continue; }
        const start = i + sc;
        let end = data.length;
        for (let j = start; j < data.length - 3; j++) {
            if (data[j] === 0 && data[j + 1] === 0 &&
                (data[j + 2] === 1 || (data[j + 2] === 0 && data[j + 3] === 1))) {
                end = j;
                break;
            }
        }
        if (end > start) nalus.push(data.subarray(start, end));
        i = end;
    }
    return nalus;
}

function _avccConfigFromAnnexB(data, w, h) {
    // Builds the AVCC decoder description from the SPS/PPS in a keyframe,
    // regardless of whether the chunk arrived Annex-B or AVCC framed
    // (name kept for backward compat).
    const nalus = _splitNalus(data);
    const hex = (b) => b.toString(16).padStart(2, '0');
    let sps = null, pps = null;
    for (const n of nalus) {
        if (!n.length) continue;
        const t = n[0] & 31;
        if (t === 7 && !sps) sps = n;
        else if (t === 8 && !pps) pps = n;
        if (sps && pps) break;
    }
    if (!sps || !pps || sps.length < 4) return null;
    const codec = 'avc1.' + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
    const desc = new Uint8Array(11 + sps.length + pps.length);
    let o = 0;
    desc[o++] = 1; desc[o++] = sps[1]; desc[o++] = sps[2]; desc[o++] = sps[3];
    desc[o++] = 0xFF;
    desc[o++] = 0xE1;
    desc[o++] = (sps.length >> 8) & 255; desc[o++] = sps.length & 255;
    desc.set(sps, o); o += sps.length;
    desc[o++] = 1;
    desc[o++] = (pps.length >> 8) & 255; desc[o++] = pps.length & 255;
    desc.set(pps, o);
    return { codec, width: w || 1280, height: h || 720, desc };
}

function _ingestGstChunk(msg) {
    try {
        const b64 = msg.data;
        if (!b64 || typeof b64 !== 'string') return;
        const bin = atob(b64);
        if (!bin.length) return;
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const isKey = !!msg.keyframe;
        // First keyframe (or codec change): extract SPS/PPS -> AVCC config.
        if (isKey && !window._gstWcConfig) {
            const cfg = _avccConfigFromAnnexB(bytes, msg.width | 0, msg.height | 0);
            if (cfg) {
                _lastWcConfig = JSON.stringify({
                    type: 'webcodecs-config',
                    codec: cfg.codec,
                    codedWidth: cfg.width,
                    codedHeight: cfg.height,
                    description: Array.from(cfg.desc)
                });
                window._gstWcConfig = true;
                broadcastToViewers(_lastWcConfig);
            }
        }
        if (!window._gstWcConfig) return; // viewers can't decode yet
        const payload = new Uint8Array(1 + 8 + bytes.length);
        payload[0] = isKey ? 1 : 0;
        new DataView(payload.buffer).setFloat64(1, performance.now() * 1000, true);
        payload.set(bytes, 9);
        broadcastToViewers(payload.buffer);
    } catch (e) {
        console.warn('[GStreamer] chunk ingest failed:', e);
    }
}

function broadcastToViewers(data) {
    if (typeof peerConnections === 'undefined') return;

    let isKeyframe = false;
    if (typeof data !== 'string' && data.byteLength > 0) {
        const view = new Uint8Array(data);
        if (view[0] === 1) {
            isKeyframe = true;
            _lastKeyframeTime = Date.now();
            // Re-broadcast config on every keyframe to instantly heal late-joining ORP viewers
            if (typeof _lastWcConfig !== 'undefined' && _lastWcConfig) {
                if (window.P2PManager && window.P2PManager.hostSession) {
                    window.P2PManager.hostSession.viewers.forEach(viewer => {
                        const channel = viewer.videoChannel;
                        if (channel && channel.readyState === 'open') {
                            try { channel.send(_lastWcConfig); } catch(e) {}
                        }
                    });
                }
            }
        }
    }

    // Smart Latency Threshold: 
    // Increased to 1MB (1000000) base limit to prevent high-motion delta frames (e.g. YouTube video)
    // from instantly spiking the buffer and triggering a drop-loop.
    // Allow up to 3MB for exactly 1000ms after a keyframe is generated.
    const timeSinceKf = Date.now() - _lastKeyframeTime;
    const vpsThreshold = timeSinceKf < 1000 ? 2000000 : 1000000;
    const p2pThreshold = timeSinceKf < 1000 ? 1000000 : 500000;

    // If VPS mode is active and authenticated, send to VPS instead of individual DataChannels
    if (_vpsWs && _vpsAuthOk && _vpsWs.readyState === 1) {
        if (typeof data !== 'string' && !isKeyframe && _vpsWs.bufferedAmount > vpsThreshold) {
            if (data.byteLength > 10) _wcForceKeyframe = true;
            return;
        }
        try { _vpsWs.send(data); } catch (e) {
            console.warn('[VPS] Send failed, falling back to P2P:', e.message);
            _broadcastP2P(data, p2pThreshold, isKeyframe);
        }
        return;
    }

    // Tunnel fallback: Send WebCodecs stream over standard signaling WS to the local Node.js server
    // Only send over WS if there is at least one viewer who hasn't opened their DataChannel yet,
    // otherwise we double the bandwidth and cause massive congestion drops!
    let needsWsFallback = false;
    if (typeof peerConnections !== 'undefined') {
        const pcs = Object.values(peerConnections);
        if (pcs.length === 0) needsWsFallback = true; // no pcs yet, maybe early stages
        for (const pc of pcs) {
            if (!pc.wcChannel || pc.wcChannel.readyState !== 'open') {
                needsWsFallback = true;
                break;
            }
        }
    }
    
    if (needsWsFallback && ws && ws.readyState === 1) {
        if (typeof data !== 'string' && !isKeyframe && ws.bufferedAmount > vpsThreshold) {
            if (data.byteLength > 10) _wcForceKeyframe = true;
        } else {
            try { ws.send(data); } catch (_) { }
        }
    }

    _broadcastP2P(data, p2pThreshold, isKeyframe);

    if (window._hostDelayEnabled) {
        if (typeof _hostDelayFrames !== 'undefined') {
            _hostDelayFrames++;
            if (_hostDelayFrames % 4 === 0) {
                if (typeof _calculateHostDelaySync === 'function') _calculateHostDelaySync();
            }
        }
    }
}

function _broadcastP2P(data, threshold, isKeyframeAlreadyChecked) {
    // If not called from broadcastToViewers, fallback to standard calculation
    if (!threshold) {
        const timeSinceKf = Date.now() - _lastKeyframeTime;
        threshold = timeSinceKf < 1000 ? 3000000 : 1000000;
    }
    
    let isKeyframe = isKeyframeAlreadyChecked || false;
    if (typeof isKeyframeAlreadyChecked === 'undefined' && typeof data !== 'string' && data.byteLength > 0) {
        isKeyframe = new Uint8Array(data)[0] === 1;
    }

    Object.values(peerConnections).forEach(pc => {
        const channel = pc.wcChannel;
        if (channel && channel.readyState === 'open') {
            if (typeof data !== 'string' && !isKeyframe && channel.bufferedAmount > threshold) {
                if (data.byteLength > 10) _wcForceKeyframe = true;
                return;
            }
            try { channel.send(data); } catch (_) { }
        }
    });

    if (window.P2PManager && window.P2PManager.hostSession) {
        window.P2PManager.hostSession.viewers.forEach(viewer => {
            const channel = viewer.videoChannel;
            if (channel && channel.readyState === 'open') {
                if (typeof data !== 'string') {
                    if (!isKeyframe && channel.bufferedAmount > threshold) {
                        if (data.byteLength > 10) _wcForceKeyframe = true;
                        return;
                    }
                }
                try { channel.send(data); } catch (e) {}
            }
        });
    }
}

// ── VPS SFU Connection ────────────────────────────────────────────────────────

/**
 * Establishes a WebSocket connection to the remote VPS/NAS SFU router.
 * Authenticates with vpsMasterKey, then pipes all WebCodecs binary chunks
 * to the server. Incoming JSON messages from the server (viewer inputs) are
 * routed to the local input dispatcher.
 * @param {{ vpsEnabled: boolean, vpsUrl: string, vpsMasterKey: string }} cfg
 */
// ── VPS URL Sanitizer ────────────────────────────────────────────────
// Rules (per spec):
//  1. Strip any http(s):// or ws(s):// prefix the user may have pasted
//  2. Force wss:// for domain names (contain a TLD) or if page is served over HTTPS
//  3. Use ws:// for raw IPs, localhost, or 127.0.0.1
//  4. Preserve any :port suffix exactly as typed
function sanitizeVpsUrl(raw) {
    if (!raw) return '';
    // Strip all known scheme prefixes
    let host = raw.trim().replace(/\/+$/, '')
        .replace(/^wss?:\/\//i, '')
        .replace(/^https?:\/\//i, '');
    // Separate host and port
    const portMatch = host.match(/:([\d]+)$/);
    const port = portMatch ? portMatch[0] : '';       // e.g. ':9000'
    const base = portMatch ? host.slice(0, -port.length) : host;
    // Choose scheme
    const isRawIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(base);
    const isLocal = base === 'localhost' || base === '127.0.0.1';
    const isSecurePage = typeof location !== 'undefined' && location.protocol === 'https:';
    const scheme = (isRawIp || isLocal) && !isSecurePage ? 'ws' : 'wss';
    return `${scheme}://${base}${port}`;
}

function connectVps(cfg) {
    if (_vpsWs) {
        _vpsWs.onclose = null;
        _vpsWs.onerror = null;
        try { _vpsWs.close(); } catch (_) { }
        _vpsWs = null;
    }
    _vpsConfig = cfg;
    _vpsAuthOk = false;

    if (!cfg.vpsEnabled || !cfg.vpsUrl) return;

    const url = sanitizeVpsUrl(cfg.vpsUrl);
    log('VPS: Connecting to ' + url, 'ok');

    _vpsWs = new WebSocket(url);
    _vpsWs.binaryType = 'arraybuffer';

    _vpsWs.onopen = () => {
        // Tell the VPS router who we are
        _vpsWs.send(JSON.stringify({
            type: 'auth',
            role: 'host',
            key: cfg.vpsMasterKey,
        }));
        log('VPS: Authenticating...', 'ok');
    };

    _vpsWs.onmessage = (e) => {
        if (typeof e.data === 'string') {
            let msg;
            try { msg = JSON.parse(e.data); } catch (_) { return; }

            if (msg.type === 'auth-ok') {
                _vpsAuthOk = true;
                log('VPS: Authenticated — SFU mode active', 'ok');
                _vpsWs.send(JSON.stringify({ type: 'set-pin', enabled: pinEnabled }));
                _vpsWs.send(JSON.stringify({ type: 'stream-idle', pinRequired: pinEnabled }));

                try {
                    const wsUrl = new URL(_vpsConfig.vpsUrl);
                    const scheme = wsUrl.protocol === 'wss:' ? 'https' : 'http';
                    const origin = scheme + '://' + wsUrl.host;
                    // Read hostName from config API — displayHostName element may not be populated yet
                    loadAppConfig().then(cfg => {
                        const hostParam = encodeURIComponent(cfg.hostName || 'Host');
                        const pSelect = document.getElementById('pipelineSelect');
                        const pipeArg = (pSelect && pSelect.value === 'custom_webcodecs') ? '&wc=2' : ((pSelect && pSelect.value === 'webcodecs') ? '&wc=1' : ((pSelect && pSelect.value === 'webtransport') ? '&wt=1' : ''));
                        const baseOrigin = cfg.customUrl ? cfg.customUrl.replace(/\/$/, '') : origin;
                        const viewerUrl = baseOrigin + '/?v3&host=' + hostParam + pipeArg;
                        window._globalTunnelUrl = viewerUrl;
                        if (typeof _updateDiscordRPC === 'function') _updateDiscordRPC();
                        const el = document.getElementById('urlList');
                        if (el) {
                            el.innerHTML = '';
                            const div = document.createElement('div');
                            div.className = 'url-row';
                            div.style.color = 'var(--accent)';
                            div.textContent = viewerUrl;
                            div.onclick = () => {
                                if (div.textContent === '✓ Copied!') return;
                                navigator.clipboard.writeText(viewerUrl).catch(() => { });
                                div.textContent = '✓ Copied!';
                                setTimeout(() => { div.textContent = viewerUrl; }, 1500);
                            };
                            const sub = document.createElement('div');
                            sub.className = 'url-label';
                            sub.textContent = 'VPS SFU — share this';
                            el.appendChild(div);
                            el.appendChild(sub);
                        }
                    }).catch(() => { });
                } catch (_) { }
                return;
            }

            if (msg.type === 'auth-fail') {
                log('VPS: Authentication failed — check master key', 'err');
                if (window.showError) window.showError('VPS Authentication Failed. Check Master Key.');
                _vpsWs.close();
                return;
            }

            // Rust router uses kebab-case field names — normalise to camelCase
            // before forwarding to the local server WebSocket dispatcher.
            const viewerId = msg['viewer-id'] || msg.viewer_id || msg.viewerId;

            // viewer-joined: fired only after PIN authorization in the waiting room.
            if (msg.type === 'viewer-joined' && viewerId) {
                const pending = _pendingVpsViewers.get(viewerId) || { name: 'Viewer', region: '' };
                _pendingVpsViewers.delete(viewerId);
                if (pending.region) _viewerRegions[viewerId] = pending.region;
                log('VPS viewer authorized: ' + viewerId, 'ok');
                if (ws && ws.readyState === 1) {
                    ws.send(JSON.stringify({
                        type: 'vps-viewer-join',
                        viewerId,
                        name: pending.name,
                        viewerRegion: pending.region,
                        isDesktopApp: pending.isDesktopApp,
                    }));
                }
                sendVpsViewerBootstrap(viewerId);
                return;
            }

            // viewer-left: viewer disconnected from VPS.
            if (msg.type === 'viewer-left' && viewerId) {
                log('VPS viewer disconnected: ' + viewerId, 'warn');
                if (ws && ws.readyState === 1) {
                    ws.send(JSON.stringify({ type: 'vps-viewer-leave', viewerId }));
                }
                return;
            }

            // viewer-input: viewer sent text input (gamepad/kbm/join/pin).
            // The Rust router injects viewer_id — parse the inner payload and
            // stamp the viewerId so the local server can route it correctly.
            if (msg.type === 'viewer-input' && viewerId && msg.payload) {
                if (!_checkPps(viewerId)) return;
                let inner;
                try { inner = JSON.parse(msg.payload); } catch (_) { return; }

                if (inner.type === 'join') {
                    handleVpsJoin(viewerId, inner);
                    return;
                }
                if (inner.type === 'request-keyframe') {
                    forceWebCodecsKeyframe();
                    if (_lastWcConfig) vpsDispatch(viewerId, _lastWcConfig);
                    return;
                }

                // Unconditionally stamp the viewer ID so the server can map it to a slot and prevent stale IDs
                inner.viewerId = viewerId;
                inner.viewer_id = viewerId;
                if (inner.type === 'gamepad' && !inner.pad_id) inner.pad_id = viewerId + '_0';

                if (inner.type === 'answer' || inner.type === 'ice-viewer' || inner.type === 'viewer-mic-ready' || inner.type === 'viewer-vr-active') {
                    inner._viewerId = viewerId;
                    // Feed directly to the local host's websocket handler so it processes the WebRTC handshake
                    if (ws && typeof ws.onmessage === 'function') {
                        ws.onmessage({ data: JSON.stringify(inner) });
                    }
                    return;
                }

                // #1: Direct IPC instead of ws.send relay (VPS path)
                if (window.electronAPI && window.electronAPI.forwardInput) {
                    window.electronAPI.forwardInput(inner);
                } else if (ws && ws.readyState === 1) {
                    ws.send(JSON.stringify(inner));
                }
                return;
            }
        }
    };

    _vpsWs.onclose = (e) => {
        _vpsAuthOk = false;
        log('VPS: Disconnected (code ' + e.code + '). Retrying in 5s...', 'warn');
        if (window.showError) window.showError('VPS SFU Disconnected (Code ' + e.code + '). Retrying...');
        setTimeout(() => { if (_vpsConfig?.vpsEnabled) connectVps(_vpsConfig); }, 5000);
    };

    _vpsWs.onerror = () => {
        log('VPS: Connection error', 'err');
        if (window.showError) window.showError('VPS Connection Error. Check IP and Port.');
    };
}

/** Tear down VPS connection cleanly (called from stopCapture). */
function disconnectVps() {
    // WORKAROUND: Forcefully drop all existing WebRTC peer connections and free gamepads
    // when tearing down the VPS, preventing zombie viewers from clinging to virtual inputs.
    if (typeof peerConnections !== 'undefined') {
        Object.keys(peerConnections).forEach(vid => {
            try { peerConnections[vid].close(); } catch (_) { }
            delete peerConnections[vid];
            if (typeof ws !== 'undefined' && ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'vps-viewer-leave', viewerId: vid }));
            }
        });
    }

    if (_vpsWs) {
        _vpsWs.onclose = null;
        _vpsWs.onerror = null;
        try { _vpsWs.close(1000, 'host-stopped'); } catch (_) { }
        _vpsWs = null;
    }
    _vpsAuthOk = false;
    if (_vpsConfig) _vpsConfig.vpsEnabled = false;
}

function updateKbmPanicButton() {
    const btn = document.getElementById('btnKbmPanic');
    if (!btn) return;
    const SPAN_STYLE = 'font-size:10px;font-weight:bold;color:inherit;letter-spacing:0.5px;line-height:1.1;text-align:center;';
    if (kbmPanicActive) {
        btn.innerHTML = `<span style="${SPAN_STYLE}">RESUME<br>KBM</span>`;
        btn.style.background = 'rgba(220,50,50,0.2)';
        btn.style.border = '1px solid var(--danger)';
        btn.style.color = 'var(--danger)';
    } else {
        btn.innerHTML = `<span style="${SPAN_STYLE}">KBM<br>PANIC</span>`;
        btn.style.background = 'transparent';
        btn.style.border = 'none';
        btn.style.color = '';
    }
}

function toggleKbmPanic() {
    kbmPanicActive = !kbmPanicActive;
    updateKbmPanicButton();

    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'panic_toggle', enabled: kbmPanicActive }));
    }

    if (kbmPanicActive) {
        log('⚠ KBM PANIC ACTIVATED - All viewer keyboard/mouse input frozen', 'warn');
    } else {
        log('✓ KBM panic released', 'ok');
    }
}

function showTunnelModal(isManual) {
    closeAllModals();
    resetTunnelModal();
    document.getElementById('tunnelModal').classList.remove('gone');
    if (isManual) _tunnelModalManual = true;

    loadAppConfig().then(cfg => {
        if (!cfg) return;
        const rememberBox = document.getElementById('rememberCheck');
        if (rememberBox) rememberBox.checked = !!cfg.neverAsk;

        if (cfg.tunnelProvider) {
            const radio = document.querySelector('input[name="provider"][value="' + cfg.tunnelProvider + '"]');
            if (radio) {
                radio.checked = true;
                document.querySelectorAll('.provider-card').forEach(c => {
                    c.classList.toggle('selected', c.querySelector('input').checked);
                });
            }
        }
        if (cfg.tunnelProvider === 'vps' && cfg.vpsHost) {
            const vpsInput = document.getElementById('vpsHostInput');
            if (vpsInput) vpsInput.value = cfg.vpsHost;
        }
        // Always restore VPS SFU fields — they should persist regardless of
        // which provider is currently selected, so switching away and back
        // never clears the URL and key the user already entered.
        if (window.electronAPI && typeof window.electronAPI.getVpsConfig === 'function') {
            window.electronAPI.getVpsConfig().then(vpsCfg => {
                if (!vpsCfg) return;
                const urlEl = document.getElementById('vpsUrlInput');
                const keyEl = document.getElementById('vpsKeyInput');
                if (urlEl && vpsCfg.vpsUrl) urlEl.value = vpsCfg.vpsUrl;
                if (keyEl && vpsCfg.vpsMasterKey) keyEl.value = vpsCfg.vpsMasterKey;
            }).catch(() => { });
        }
    }).catch(() => { });

    document.querySelectorAll('.provider-card').forEach(c => {
        c.classList.toggle('selected', c.querySelector('input').checked);
    });

    const bypassSaved = localStorage.getItem('cf_bypass_custom_url') !== null
        ? localStorage.getItem('cf_bypass_custom_url') === 'true'
        : (appSettings && appSettings.bypassCustomUrl === true);
    const bypassCheck = document.getElementById('cfBypassCheck');
    const bypassTrack = document.getElementById('cfBypassTrack');
    if (bypassCheck) bypassCheck.checked = bypassSaved;
    if (bypassTrack) bypassTrack.classList.toggle('on', bypassSaved);
    if (typeof updateTunnelModalOptions === 'function') updateTunnelModalOptions();
}

// ── SAVING THE CAPTURE METHOD (PIPELINE) ──
window.saveCodecUI = async function (val) {
    localStorage.setItem('ns_codec', val);
    const pipelineVal = document.getElementById('pipelineSelect')?.value;
    const forceWc = (new URLSearchParams(window.location.search)).get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';

    const cb = document.getElementById('codecBadge');
    if (cb) { cb.textContent = '⏳ switching...'; cb.style.background = 'var(--warning)'; }

    if (forceWc) {
        if (currentStream && window._webcodecsReader) {
            log(I18N.t('Restarting WebCodecs pipeline for new codec...'), 'warn');
            try {
                window._webcodecsReader.cancel();
                window._webcodecsReader = null;
                const vTrack = currentStream.getVideoTracks()[0];
                if (vTrack) await startWebCodecsNetworkPipeline(vTrack);
                log(I18N.t('WebCodecs encoder restarted'), 'ok');
            } catch (e) {
                log(I18N.t('WebCodecs restart failed: ') + e.message, 'err');
            }
        }
        if (cb) { cb.textContent = val.toUpperCase(); cb.style.background = ''; }
        return;
    }

    if (Object.keys(peerConnections).length === 0) {
        if (cb) { cb.textContent = val.toUpperCase(); cb.style.background = ''; }
        return;
    }

    log(I18N.t('Applying new codec to active viewers...'), 'warn');

    const selectEl = document.getElementById('codecSelect');
    if (selectEl && ws && ws.readyState === 1) {
        const codecName = selectEl.options[selectEl.selectedIndex].text;
        ws.send(JSON.stringify({ type: 'chat', from: 'Nearcade', msg: `Host swapped stream codec to ${codecName}.` }));
        if (typeof appendChat === 'function') appendChat('Nearcade', `Host swapped stream codec to ${codecName}.`, false);
    }

    let renegotiated = 0;
    for (const vid in peerConnections) {
        const pc = peerConnections[vid];
        if (pc.connectionState !== 'connected' && pc.connectionState !== 'connecting') continue;

        const transceiver = pc.getTransceivers().find(t => t.receiver?.track?.kind === 'video');
        if (!transceiver) continue;

        const codec = preferVideoCodec(pc);
        if (!codec) continue;

        const mimeType = codec.toLowerCase();
        const caps = RTCRtpReceiver.getCapabilities('video');
        const preferredCodecs = caps.codecs.filter(c => c.mimeType.toLowerCase() === mimeType);
        if (preferredCodecs.length === 0) continue;

        transceiver.setCodecPreferences(preferredCodecs);
        console.log('[codec] Set preference for viewer', vid, codec);

        try {
            const offer = await pc.createOffer({ iceRestart: false });
            offer.sdp = _mungeAudioSdp(offer.sdp);
            await pc.setLocalDescription({ type: offer.type, sdp: offer.sdp });
            const rawName = codec.split('/')[1].toLowerCase();
            const msg = { type: 'offer', sdp: pc.localDescription, _viewerId: vid, codec: rawName };
            if (window.P2PManager && (window.P2PManager.isPeer(vid) || (window._handledP2PJoins && window._handledP2PJoins.has(vid)))) {
                window.P2PManager.sendToPeer(vid, msg);
            } else if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify(msg));
            }
            renegotiated++;
        } catch (e) {
            console.warn('[codec] Renegotiation failed for', vid, e.message);
        }
    }

    if (cb) {
        const selectEl = document.getElementById('codecSelect');
        const codecName = selectEl ? selectEl.value.toUpperCase() : val.toUpperCase();
        cb.textContent = codecName;
        cb.style.background = '';
    }
    if (renegotiated > 0) log(I18N.t('Codec changed, renegotiated') + ' ' + renegotiated + ' ' + I18N.t('viewer(s)'), 'ok');
};

function saveCaptureMethod(method) {
    const pSelect = document.getElementById('pipelineSelect');

    // Determine what the CURRENT active pipeline is based on URL params
    const urlParams = new URLSearchParams(window.location.search);
    let activeMethod = urlParams.get('pipeline');
    if (!activeMethod) {
        if (urlParams.get('wc') === '1') activeMethod = 'webcodecs';
        else if (urlParams.get('wc') === '2') activeMethod = 'custom_webcodecs';
        else if (urlParams.get('ff') === '1' || (typeof process !== 'undefined' && process.argv?.includes('--ffmpeg'))) activeMethod = 'ffmpeg';
        else if (urlParams.get('gst') === '1') activeMethod = 'gstreamer_webrtc';
        else activeMethod = 'webcodecs';
    }

    // If a stream is already active, try hot-swap instead of restart
    if (currentStream && typeof swapPipeline === 'function' && method !== activeMethod) {
        swapPipeline(method);
        return;
    }

    if (window.electronAPI && window.electronAPI.saveSettingsSync) {
        // Let the user know they need to restart
        const confirmMsg = "Capture pipeline changed to " + method.toUpperCase() + ". You must restart Nearcade for this to take effect. Close the app now?";
        if (confirm(confirmMsg)) {
            window.electronAPI.saveSettingsSync({ captureMethod: method }).then(() => {
                console.log(`[Host] Capture pipeline saved as: ${method}. Closing app...`);
                window.electronAPI.closeApp();
            });
        } else {
            // Revert the dropdown
            if (pSelect) pSelect.value = activeMethod;
            console.log(`[Host] Pipeline change cancelled. Reverted to ${activeMethod}.`);
        }
    }
}

// Ensure the UI matches the loaded config or URL parameter on boot
function hydratePipelineSelect() {
    const pSelect = document.getElementById('pipelineSelect');
    if (!pSelect) return;

    const urlParams = new URLSearchParams(window.location.search);
    const pipelineParam = urlParams.get('pipeline');

    if (pipelineParam) {
        pSelect.value = pipelineParam;
    } else if (urlParams.get('wc') === '1') {
        pSelect.value = 'webcodecs';
    } else if (urlParams.get('wc') === '2') {
        pSelect.value = 'custom_webcodecs';
    } else if (urlParams.get('ff') === '1' || (typeof process !== 'undefined' && process.argv?.includes('--ffmpeg'))) {
        pSelect.value = 'ffmpeg';
    } else if (urlParams.get('gst') === '1') {
        pSelect.value = 'gstreamer_webrtc';
    } else {
        // Fallback to config (not localStorage)
        loadAppConfig().then(cfg => {
            if (cfg?.captureMethod) {
                pSelect.value = cfg.captureMethod;
            } else {
                pSelect.value = 'native';
            }
        }).catch(() => {
            pSelect.value = 'native';
        });
    }
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hydratePipelineSelect);
} else {
    hydratePipelineSelect();
}

function startAudioMeter(stream) {
    stopAudioMeter();
    const fill = document.getElementById('meter');
    if (!fill) return; // Safely exit if UI doesn't have a meter

    audioCtx = new AudioContext();
    analyser = audioCtx.createAnalyser(); analyser.fftSize = 256;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    (function draw() { animFrame = requestAnimationFrame(draw); analyser.getByteFrequencyData(data); fill.style.width = Math.min(100, data.reduce((a, b) => a + b, 0) / data.length * 2) + '%'; })();
}
function stopAudioMeter() {
    if (animFrame) cancelAnimationFrame(animFrame);
    if (audioCtx) { audioCtx.close(); audioCtx = null; }
    const fill = document.getElementById('meter');
    if (fill) fill.style.width = '0%';
}



function resetTunnelModal() {
    document.getElementById('tunnelLoading').classList.add('gone');
    document.getElementById('tunnelSpinner').classList.remove('gone');
    document.getElementById('tunnelErrorText').classList.add('gone');
    document.getElementById('tunnelRetryBtn').classList.add('gone');
}
function closeTunnelModal() {
    _tunnelModalManual = false;
    document.getElementById('tunnelModal').classList.add('gone');
    setTunnelBusy(false);
    resetTunnelModal();
}
function showTunnelError(msg) {
    setTunnelBusy(false);
    document.getElementById('tunnelSpinner').classList.add('gone');
    document.getElementById('tunnelLoadText').textContent = 'Connection Failed';
    document.getElementById('tunnelErrorText').textContent = msg;
    document.getElementById('tunnelErrorText').classList.remove('gone');
    document.getElementById('tunnelRetryBtn').classList.remove('gone');
}

function copyCmdText(e, el) {
    e.preventDefault();
    e.stopPropagation();
    // Re-entry guard: while the "Copied!" feedback is showing, the label IS
    // the element text — a second click would copy "Copied!" to the clipboard
    // instead of the command. Ignore feedback-state clicks outright.
    if (el.dataset.copyBusy === '1') return;
    const cmd = (el.dataset.orig || el.innerText).trim();
    if (!el.dataset.orig) el.dataset.orig = cmd;
    el.dataset.copyBusy = '1';
    navigator.clipboard.writeText(cmd).then(() => {
        el.innerText = 'Copied!';
        el.style.color = 'var(--accent)';
        setTimeout(() => {
            el.innerText = el.dataset.orig;
            el.style.color = '';
            el.dataset.copyBusy = '0';
        }, 1000);
    }).catch(() => { el.dataset.copyBusy = '0'; });
}

function copyCmd(e, cmd, el = null) {
    e.stopPropagation();
    let finalCmd = cmd;
    if (cmd.includes('VPS')) {
        const host = document.getElementById("vpsHostInput")?.value?.trim() || "VPS";
        finalCmd = cmd.replace('VPS', host);
    }
    navigator.clipboard.writeText(finalCmd).then(() => {
        if (el && el.tagName.toLowerCase() === 'code') {
            if (el.dataset.copyBusy === '1') return;
            el.dataset.copyBusy = '1';
            const orig = el.innerText;
            el.innerText = 'Copied!';
            el.style.color = 'var(--accent)';
            setTimeout(() => {
                el.innerText = orig;
                el.style.color = 'var(--muted)';
                el.dataset.copyBusy = '0';
            }, 1000);
        } else {
            const btn = e.target;
            if (btn && btn.dataset && btn.dataset.copyBusy === '1') return;
            if (btn && btn.dataset) btn.dataset.copyBusy = '1';
            const orig = btn.textContent;
            btn.textContent = '✓';
            btn.style.borderColor = 'var(--accent)';
            setTimeout(() => { btn.textContent = orig; btn.style.borderColor = '#4e5058'; if (btn && btn.dataset) btn.dataset.copyBusy = '0'; }, 1000);
        }
    }).catch(() => { try { if (el && el.dataset) el.dataset.copyBusy = '0'; } catch (_) {} });
}

function setCfBypassUI(checked) {
    localStorage.setItem('cf_bypass_custom_url', checked ? 'true' : 'false');
    const track = document.getElementById('cfBypassTrack');
    if (track) track.classList.toggle('on', checked);
    const check = document.getElementById('cfBypassCheck');
    if (check) check.checked = checked;
    saveAppConfig({ bypassCustomUrl: checked });
}

function toggleCfBypass(checked) {
    setCfBypassUI(checked);
}

function toggleCfBypassUI() {
    const check = document.getElementById('cfBypassCheck');
    const current = check ? check.checked : (localStorage.getItem('cf_bypass_custom_url') === 'true');
    setCfBypassUI(!current);
}

function updateTunnelModalOptions() {
    const radio = document.querySelector('input[name="provider"]:checked');
    const isCf = radio && radio.value === 'cloudflared';
    const cfRow = document.getElementById('cfBypassRow');
    if (cfRow) cfRow.style.display = isCf ? 'flex' : 'none';
}

function confirmTunnel() {
    if (_tunnelBusy) return;
    const radio = document.querySelector('input[name="provider"]:checked');
    if (!radio) return;
    const provider = radio.value;
    const remember = document.getElementById('rememberCheck').checked;
    const bypassCheck = document.getElementById('cfBypassCheck');
    const bypassCustomUrl = bypassCheck ? bypassCheck.checked : (localStorage.getItem('cf_bypass_custom_url') === 'true');
    setTunnelBusy(true);

    if (provider === 'cloudflared') {
        if (bypassCustomUrl) {
            doStartTunnel('cloudflared', remember, '', '', true);
            return;
        }
        fetch('/api/tunnels/providers').then(r => r.json()).then(data => {
            const cf = (data.providers || []).find(p => p.id === provider);
            const authed = !!(cf && cf.status && cf.status.authenticated);
            if (authed) {
                doStartTunnel(provider, remember, '', '', false);
            } else {
                closeTunnelModal();
                const modal = document.getElementById('cfTokenModal');
                if (modal) {
                    _pendingZrokRemember = remember;
                    const inp = document.getElementById('cfTokenPasteInput');
                    if (inp) { inp.value = ''; inp.focus(); }
                    modal.classList.remove('gone');
                } else {
                    doStartTunnel(provider, remember, '', '', false);
                }
            }
        }).catch(() => {
            doStartTunnel(provider, remember, '', '', false);
        });
        return;
    }

    if (provider === 'zrok') {
        fetch('/api/tunnels/providers').then(r => r.json()).then(data => {
            const zrok = (data.providers || []).find(p => p.id === provider);
            const authed = !!(zrok && zrok.status && zrok.status.authenticated);
            if (authed) {
                doStartTunnel(provider, remember, '', '');
            } else {
                closeTunnelModal();
                const modal = document.getElementById('zrokTokenModal');
                if (modal) {
                    _pendingZrokRemember = remember;
                    const inp = document.getElementById('zrokTokenPasteInput');
                    if (inp) { inp.value = ''; inp.focus(); }
                    modal.classList.remove('gone');
                } else {
                    doStartTunnel(provider, remember, '', '');
                }
            }
        }).catch(() => {
            doStartTunnel(provider, remember, '', '');
        });
        return;
    }

    doStartTunnel(provider, remember, '', '');
}

// Resume a zrok tunnel start from the token popup with the pasted token.
function submitZrokToken() {
    const modal = document.getElementById('zrokTokenModal');
    if (modal) modal.classList.add('gone');
    const inp = document.getElementById('zrokTokenPasteInput');
    const token = (inp && inp.value || '').trim();
    doStartTunnel('zrok', _pendingZrokRemember || false, token || 'skip', '');
}

// Resume a zrok tunnel start from the token popup without a token
function skipZrokToken() {
    const modal = document.getElementById('zrokTokenModal');
    if (modal) modal.classList.add('gone');
    doStartTunnel('zrok', _pendingZrokRemember || false, 'skip', '');
}

function submitCfToken() {
    const modal = document.getElementById('cfTokenModal');
    if (modal) modal.classList.add('gone');
    const inp = document.getElementById('cfTokenPasteInput');
    const domInp = document.getElementById('cfDomainPasteInput');
    const token = (inp && inp.value || '').trim();
    const domain = (domInp && domInp.value || '').trim();
    doStartTunnel('cloudflared', _pendingZrokRemember || false, '', token ? { token, domain } : 'skip', false);
}

function skipCfToken() {
    const modal = document.getElementById('cfTokenModal');
    if (modal) modal.classList.add('gone');
    doStartTunnel('cloudflared', _pendingZrokRemember || false, '', 'skip', false);
}

// Shared tunnel-start path used by confirmTunnel (direct) and the token
// popups (resume).
function doStartTunnel(provider, remember, zrokToken, cfToken, bypassCustomUrl = false) {

    if (provider === 'portforward') {
        saveAppConfig({ tunnelProvider: 'portforward', neverAsk: remember });
        fetch('/api/start-tunnel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'portforward' }) });
        setTunnelBusy(false);
        closeTunnelModal();
        log(I18N.t('Using direct Port Forwarding. Share your Public IP URL.'), 'ok');
        window._globalTunnelUrl = '';
        fetch('/api/info').then(r => r.json()).then(async function (d) { await renderUrls(d); }).catch(() => { });
        return;
    }

    // ── Dedicated VPS SFU ─────────────────────────────────────────────────────
    if (provider === 'vps-sfu') {
        const vpsUrl = (document.getElementById('vpsUrlInput')?.value || '').trim();
        const vpsMasterKey = (document.getElementById('vpsKeyInput')?.value || '').trim();

        if (!vpsUrl) {
            setTunnelBusy(false);
            showTunnelError('Please enter a WebSocket URL for your VPS (e.g. ws://your-vps-ip:9000)');
            return;
        }
        if (!vpsMasterKey) {
            setTunnelBusy(false);
            showTunnelError('Please enter the Master Key configured on your VPS.');
            return;
        }

        const vpsCfg = { vpsEnabled: true, vpsUrl, vpsMasterKey };

        if (window.electronAPI && typeof window.electronAPI.saveVpsConfig === 'function') {
            window.electronAPI.saveVpsConfig(vpsCfg);
        }
        saveAppConfig({ tunnelProvider: 'vps-sfu', neverAsk: remember, ...vpsCfg });

        // Clear P2P UI locks
        window._isP2P = false;
        setHostP2PCode(null);
        const pinRow = document.querySelector('.pin-row');
        if (pinRow) {
            pinRow.style.opacity = '1';
            pinRow.style.pointerEvents = 'auto';
            document.getElementById('pinVal').textContent = currentPin || '----';
        }

        connectVps(vpsCfg);
        setTunnelBusy(false);
        closeTunnelModal();
        log('VPS SFU enabled — connecting to ' + vpsUrl, 'ok');
        window._globalTunnelUrl = '';
        fetch('/api/start-tunnel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'vps-sfu' }) })
            .then(() => fetch('/api/info').then(r => r.json()).then(async function (d) { await renderUrls(d); }).catch(() => { }));
        return;
    }
    // ── End VPS SFU path ──────────────────────────────────────────────────────

    // Switching away from VPS SFU to any standard tunnel provider — tear down VPS
    if (typeof disconnectVps === 'function') {
        disconnectVps();
        if (window.electronAPI && typeof window.electronAPI.saveVpsConfig === 'function') {
            window.electronAPI.saveVpsConfig({ vpsEnabled: false });
        }
    }

    // Close the modal immediately — the tunnel URL will render via WS when ready.
    // Also schedule a guaranteed close after 5s in case of slow tunnel startup.
    setTunnelBusy(false);
    closeTunnelModal();
    let _autoCloseTimer = setTimeout(() => { closeTunnelModal(); }, 5000);

    log(I18N.t('Starting') + ' ' + provider + ' tunnel' + (remember ? ' (saved)' : '') + '...', 'ok');

    // Clear any active P2P flags so renderUrls displays the HTTPS link again
    window._isP2P = false;
    setHostP2PCode(null);
    window._globalTunnelUrl = '';

    const pinRow2 = document.querySelector('.pin-row');
    if (pinRow2) {
        pinRow2.style.opacity = '1';
        pinRow2.style.pointerEvents = 'auto';
        document.getElementById('pinVal').textContent = currentPin || '----';
    }

    fetch('/api/info').then(r => r.json()).then(async function (d) { await renderUrls(d); }).catch(() => { });

    const vpsHostVal = document.getElementById('vpsHostInput')?.value?.trim() || '';
    saveAppConfig({ tunnelProvider: provider, neverAsk: remember, vpsHost: vpsHostVal, vpsEnabled: false, bypassCustomUrl: !!bypassCustomUrl });

    fetch('/api/start-tunnel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, remember, vpsHost: document.getElementById('vpsHostInput')?.value?.trim(), zrokToken, cfToken, bypassCustomUrl })
    }).then(() => { clearTimeout(_autoCloseTimer); }).catch(() => { clearTimeout(_autoCloseTimer); showTunnelError(I18N.t('Network request failed')); });
}

function startP2POnly() {
    if (_tunnelBusy) return;

    if (localStorage.getItem('p2pWarned')) {
        proceedP2POnly();
        return;
    }
    closeTunnelModal();
    document.getElementById('p2pWarningModal').classList.remove('gone');
}

function proceedP2POnly() {
    localStorage.setItem('p2pWarned', 'true');

    const remember = document.getElementById('rememberCheck').checked;

    // Switch away from VPS SFU if it was active
    if (typeof disconnectVps === 'function') {
        disconnectVps();
        if (window.electronAPI && typeof window.electronAPI.saveVpsConfig === 'function') {
            window.electronAPI.saveVpsConfig({ vpsEnabled: false });
        }
    }

    saveAppConfig({ tunnelProvider: 'p2p', neverAsk: remember, vpsEnabled: false });

    // Generate a random 12-char room code
    const array = new Uint32Array(2);
    crypto.getRandomValues(array);
    const code = array[0].toString(36).padStart(6, '0') + '-' + array[1].toString(36).padStart(6, '0');

    // Set the global P2P flags for renderUrls to consume
    window._isP2P = true;
    setHostP2PCode(code);

    // Force PIN off for P2P mode (the 12-char room code acts as the security)
    pinEnabled = false;
    const pinRow = document.querySelector('.pin-row');
    if (pinRow) {
        pinRow.style.opacity = '0.3';
        pinRow.style.pointerEvents = 'none';
        const pVal = document.getElementById('pinVal');
        if (pVal) pVal.textContent = 'P2P';
        const pTog = document.getElementById('pinToggle');
        if (pTog) { pTog.textContent = 'OFF'; pTog.classList.remove('on'); }
    }

    // Immediately trigger a UI refresh so the Room Code is displayed
    fetch('/api/info').then(r => r.json()).then(d => { renderUrls(d); if (typeof _updateDiscordRPC === 'function') _updateDiscordRPC(); }).catch(() => {
        // Fallback if local Express server is unreachable
        renderUrls({ lanIP: '127.0.0.1', port: '4266' });
        if (typeof _updateDiscordRPC === 'function') _updateDiscordRPC();
    });

    log(I18N.t('Starting P2P tunnel') + (remember ? ' (saved)' : '') + '...', 'ok');

    initP2PHostRoom(code);

    closeTunnelModal();
}

// Shared Trystero host-room bootstrap used by BOTH the manual P2P provider
// (proceedP2POnly) and the friend-invite flow (inviteFriendToP2P). Counts
// connected peers on window._p2pPeerCount so the stop flow can check whether
// the invited friend has left the session before restoring the tunnel.
async function initP2PHostRoom(code) {
    if (!window.P2PManager) return;

    window._p2pPeerCount = 0;

    // Initialize Trystero
    if (window._turnFetchPromise) await window._turnFetchPromise;
    window.P2PManager.initHost(code, (msg, peerId) => {
        // Handle binary inputs sent over Trystero (during handshake before WebRTC channel is open)
        if (msg instanceof Uint8Array || msg instanceof ArrayBuffer) {
            if (typeof forwardBinaryInput === 'function') forwardBinaryInput(msg, peerId);
            return;
        }

        // Check PIN locally since there's no server.js
        window._handledP2PJoins = window._handledP2PJoins || new Set();
        if (msg.type === 'request-offer') {
            msg.type = 'viewer-joined';
            msg.reoffer = true;
            msg.name = msg.name || peerId;
            // Fall through to let ws.onmessage handle it
        }

        if (msg.type === 'join') {
            const isDuplicateJoin = window._handledP2PJoins.has(peerId);
            window._handledP2PJoins.add(peerId);
            if (pinEnabled && msg.pin !== currentPin) {
                window.P2PManager.sendToPeer(peerId, { type: 'pin-rejected' });
                return;
            }
            // Translate join to viewer-joined for host.js
            msg.type = 'viewer-joined';
            if (isDuplicateJoin) return;
            window._p2pPeerCount = (window._p2pPeerCount || 0) + 1;

            // Emulate server initialization packets so the Viewer hides the PIN screen
            window.P2PManager.sendToPeer(peerId, {
                type: 'your-id',
                viewerId: peerId
            });
            const actualHostName = (document.getElementById('displayHostName')?.textContent || localStorage.getItem('ns_name') || 'P2P Host').trim();
            window.P2PManager.sendToPeer(peerId, {
                    type: 'host-connected',
                    hostName: actualHostName
                });

            // Emulate server sending host-stream-ready if streaming
            if (currentStream) {
                window.P2PManager.sendToPeer(peerId, {
                    type: 'host-stream-ready',
                    needsOffer: false // Host sends offer
                });
            }

            // Forward join to server.js so the P2P viewer shows up in the Host UI roster
            if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({
                    type: 'vps-viewer-join',
                    viewerId: peerId,
                    name: msg.name,
                    viewerRegion: msg.viewerRegion,
                    isDesktopApp: msg.isDesktopApp,
                }));
            }
            // Fall through: ws.onmessage handles viewer-joined -> sendOfferToViewer
        }

        if (msg.type === 'viewer-left') {
            window._handledP2PJoins?.delete(peerId);
            window._p2pPeerCount = Math.max(0, (window._p2pPeerCount || 0) - 1);
            if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({
                    type: 'vps-viewer-leave',
                    viewerId: peerId,
                }));
            }
            // Fall through: ws.onmessage handles viewer-left cleanup
        }

        // Let the existing websocket logic handle it
        if (ws && typeof ws.onmessage === 'function') {
            // Ensure _viewerId exists for existing routing logic
            if (msg.viewer_id && !msg._viewerId) msg._viewerId = msg.viewer_id;
            if (msg.viewerId && !msg._viewerId) msg._viewerId = msg.viewerId;

            // We must unconditionally map the P2P peerId into viewerId so the Host routes the offer correctly!
            msg._viewerId = peerId;
            msg.viewerId = peerId;

            ws.onmessage({ data: JSON.stringify(msg) });
        }
    });

    log(I18N.t('P2P tunnel ready! Waiting for viewers...'), 'ok');
}

// ── FRIEND P2P INVITE ─────────────────────────────────────────────────────────
// Opens the friend-list modal (fetches /api/friends). Friend URLs are NEVER
// shown — only display name / avatar / short UUID.
async function showInviteFriendModal() {
    const modal = document.getElementById('inviteFriendModal');
    if (!modal) return;
    const listEl = document.getElementById('inviteFriendList');
    const statusEl = document.getElementById('inviteFriendStatus');
    const codeEl = document.getElementById('inviteFriendCode');
    const btn = document.getElementById('btnInviteFriend');
    if (btn) btn.disabled = true;
    if (listEl) listEl.innerHTML = '<div class="empty-note" style="padding:16px;color:var(--muted);font-size:11px;">' + I18N.t('Loading friends...') + '</div>';
    if (statusEl) statusEl.textContent = '';
    if (codeEl) codeEl.style.display = 'none';
    modal.classList.remove('gone');

    try {
        const res = await fetch('/api/friends');
        const data = await res.json();
        const friends = (data && data.friends) || [];
        if (!listEl) return;
        listEl.innerHTML = '';
        if (!friends.length) {
            listEl.innerHTML = '<div class="empty-note" style="padding:16px;color:var(--muted);font-size:11px;">' + I18N.t('No friends yet') + ' — ' + I18N.t('add them from the dashboard') + '</div>';
            return;
        }
        friends.forEach(f => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--border,#2a2833);border-radius:10px;margin-bottom:8px;';
            const safeName = String(f.name || f.uuid.slice(0, 8)).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
            row.innerHTML = `
                <img src="/assets/avatars/avatar-${f.avatar || 1}.svg" style="width:34px;height:34px;border-radius:50%;background:#11111b;border:2px solid var(--accent,#c084fc);flex-shrink:0;" onerror="this.style.display='none'">
                <div style="flex:1;min-width:0;">
                    <div style="font-size:13px;font-weight:700;color:var(--text,#e8e6ef);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${safeName}</div>
                    <div style="font-size:10px;color:var(--muted,#888);font-family:var(--mono);">${f.uuid.slice(0, 8)}</div>
                </div>
                <button onclick="inviteFriendToP2P('${f.uuid}')" style="background:var(--accent,#c084fc);border:none;border-radius:8px;padding:8px 14px;color:#111;font-weight:700;font-size:12px;cursor:pointer;font-family:inherit;flex-shrink:0;">${I18N.t('Invite')}</button>
            `;
            listEl.appendChild(row);
        });
    } catch (_) {
        if (listEl) listEl.innerHTML = '<div class="empty-note" style="padding:16px;color:var(--danger,#f66);font-size:11px;">' + I18N.t('Failed to load friends') + '</div>';
    } finally {
        if (btn) btn.disabled = false;
    }
}

function closeInviteFriendModal() {
    const modal = document.getElementById('inviteFriendModal');
    if (modal) modal.classList.add('gone');
}

// Host invites a friend into a P2P session: generates a room code, disables
// the tunnel, boots the Trystero room, then delivers the invite to the
// friend's server (their URL is used server-side only — never displayed).
async function inviteFriendToP2P(uuid) {
    if (!uuid) return;
    if (_tunnelBusy) return;
    const statusEl = document.getElementById('inviteFriendStatus');
    const codeEl = document.getElementById('inviteFriendCode');
    const listEl = document.getElementById('inviteFriendList');
    const setStatus = (txt) => { if (statusEl) statusEl.textContent = txt; };

    // Capture the previously-selected provider so the 9s stop-fallback can
    // restore the user's normal tunnel setup afterwards.
    let prevProvider = 'cloudflared';
    try {
        const cfg = await fetch('/api/config').then(r => r.json());
        if (cfg && cfg.tunnelProvider) prevProvider = cfg.tunnelProvider;
    } catch (_) { }
    window._p2pRestoreProvider = prevProvider;

    // Generate a random 12-char room code (same format as proceedP2POnly)
    const array = new Uint32Array(2);
    crypto.getRandomValues(array);
    const code = array[0].toString(36).padStart(6, '0') + '-' + array[1].toString(36).padStart(6, '0');

    // Set the global P2P flags so renderUrls shows the room code instead of the tunnel
    window._isP2P = true;
    setHostP2PCode(code);
    window._p2pInviteUuid = uuid;
    window._p2pInviteAt = Date.now();
    window._p2pPeerCount = 0;

    // Force PIN off for P2P mode (the 12-char room code acts as the security)
    pinEnabled = false;
    const pinRow = document.querySelector('.pin-row');
    if (pinRow) {
        pinRow.style.opacity = '0.3';
        pinRow.style.pointerEvents = 'none';
        const pVal = document.getElementById('pinVal');
        if (pVal) pVal.textContent = 'P2P';
        const pTog = document.getElementById('pinToggle');
        if (pTog) { pTog.textContent = 'OFF'; pTog.classList.remove('on'); }
    }

    // Disable the tunnel: stop the current tunnel process (best-effort)
    fetch('/api/tunnels/stop', { method: 'POST' }).catch(() => { });

    // Refresh the URL list so the room code is displayed immediately
    fetch('/api/info').then(r => r.json()).then(d => { renderUrls(d); }).catch(() => { });

    if (listEl) listEl.innerHTML = '';
    if (codeEl) {
        codeEl.style.display = 'flex';
        const codeText = codeEl.querySelector('.invite-room-code');
        if (codeText) codeText.textContent = code;
    }
    setStatus(I18N.t('Invite sent! Waiting for them to join...'));

    // Boot the Trystero room (shared bootstrap)
    initP2PHostRoom(code);
    log(I18N.t('Invited friend to P2P session') + ' (' + code + ')', 'ok');

    // Deliver the invite to the friend's server
    const hostName = (document.getElementById('displayHostName')?.textContent || localStorage.getItem('ns_name') || 'Host').trim();
    try {
        const res = await fetch('/api/friends/invite', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uuid, roomCode: code, hostName })
        });
        const data = await res.json();
        if (!data.ok) {
            setStatus(I18N.t('Invite failed') + ': ' + (data.error || ''));
            log(I18N.t('Invite failed') + ': ' + (data.error || ''), 'warn');
        } else if (!data.delivered) {
            setStatus(I18N.t('Room is ready but your friend could not be reached') + ' — ' + I18N.t('share the room code manually') + '.');
            log(I18N.t('Friend server unreachable — share the room code manually'), 'warn');
        } else {
            log(I18N.t('Invite delivered to friend!'), 'ok');
        }
    } catch (_) {
        setStatus(I18N.t('Room is ready but your friend could not be reached') + '.');
    }
}

document.querySelectorAll('input[name="provider"]').forEach(radio => {
    radio.addEventListener('change', () => {
        if (_tunnelBusy) return;
        document.querySelectorAll('.provider-card').forEach(c => {
            c.classList.toggle('selected', c.querySelector('input').checked);
        });
        if (typeof updateTunnelModalOptions === 'function') updateTunnelModalOptions();
    });
});
document.querySelectorAll('.provider-card').forEach(card => {
    card.addEventListener('click', () => {
        if (_tunnelBusy) return;
        const input = card.querySelector('input');
        input.checked = true;
        input.dispatchEvent(new Event('change'));
        document.querySelectorAll('.provider-card').forEach(c =>
            c.classList.toggle('selected', c.querySelector('input').checked));
        if (typeof updateTunnelModalOptions === 'function') updateTunnelModalOptions();
    });
});

// ── NDI / SPOUT EGRESS ─────────────────────────────────────────────────────────
// Broadcasts the host's display capture to the LAN. NDI (OBS picks it up
// natively) via the utilityProcess ndi-egress-worker.js (grandi: NDI SDK 6).
// Spout2 (Windows only) via spout-egress-worker.js (koffi + SpoutLibrary.dll).
// Frames flow: hidden <video> -> canvas -> RGBA -> utility process.
let ndiActive = false;
let spoutActive = false;
let ndiVideoEl = null;
let ndiCanvas = null;
let ndiCtx = null;
let ndiLastSend = 0;

function ndiResCfg() {
    const map = { '1080p': [1920, 1080], '720p': [1280, 720], '540p': [960, 540], '360p': [640, 360] };
    const [w, h] = map[localStorage.getItem('ns_ndi_res') || '720p'] || map['720p'];
    return { width: w, height: h, fps: 30 };
}

function ndiBindSource() {
    const targetStream = ndiOnlyStream || currentStream;
    if ((!ndiActive && !spoutActive) || !targetStream || typeof targetStream === 'string') return;
    if (!ndiVideoEl) {
        ndiVideoEl = document.createElement('video');
        ndiVideoEl.muted = true;
        ndiVideoEl.playsInline = true;
        ndiVideoEl.style.cssText = 'position:absolute;top:0;left:0;width:10px;height:10px;opacity:1;pointer-events:none;z-index:-9999;';
        document.body.appendChild(ndiVideoEl);
        ndiCanvas = document.createElement('canvas');
        ndiCtx = ndiCanvas.getContext('2d', { willReadFrequently: true });
    }
    ndiVideoEl.srcObject = targetStream;
    ndiVideoEl.play().catch(() => { });
    ndiLastSend = 0;
}

function ndiTick(now) {
    if ((!ndiActive && !spoutActive) || !ndiVideoEl || !window.electronAPI) return;
    const cfg = ndiResCfg();
    const interval = 1000 / cfg.fps;
    if (now - ndiLastSend >= interval) {
        try {
            if (ndiCanvas.width !== cfg.width) { ndiCanvas.width = cfg.width; ndiCanvas.height = cfg.height; }
            ndiCtx.drawImage(ndiVideoEl, 0, 0, cfg.width, cfg.height);
            const img = ndiCtx.getImageData(0, 0, cfg.width, cfg.height);

            // Send raw Uint8ClampedArray directly to avoid ArrayBuffer padding issues over IPC
            if (ndiActive) window.electronAPI.ndiFrame({ width: cfg.width, height: cfg.height, fps: cfg.fps }, img.data);
            if (spoutActive) window.electronAPI.spoutFrame({ width: cfg.width, height: cfg.height, fps: cfg.fps }, img.data);
            ndiLastSend = now;
        } catch (e) { console.error('[NDI] Tick error:', e); }
    }
    // On Linux Wayland, off-screen video elements get culled, freezing requestVideoFrameCallback
    setTimeout(() => ndiTick(Date.now()), interval || 16);
}

let ndiOnlyStream = null;

window.startNdi = async function () {
    if (!window.electronAPI) {
        alert('NDI broadcast is only available in the desktop app.');
        return false;
    }
    
    // If the main capture isn't a valid MediaStream (e.g., stopped or using Native GStreamer), we must get our own.
    if (!currentStream || typeof currentStream === 'string') {
        try {
            ndiOnlyStream = await navigator.mediaDevices.getDisplayMedia({ video: (navigator.userAgent.includes('Windows') || navigator.platform.toLowerCase().includes('win')) ? {} : { frameRate: { ideal: 60 } } });
        } catch (e) {
            console.error('NDI Capture cancelled:', e);
            return false;
        }
    }

    ndiActive = true;
    ndiBindSource();
    setTimeout(() => ndiTick(Date.now()), 16);
    window.electronAPI.ndiStart({ name: 'Nearcade Host' });

    const btn = document.getElementById('ndiToggle');
    if (btn) {
        btn.textContent = 'Stop Broadcast';
        btn.style.borderColor = 'var(--accent)';
    }

    return true;
};

window.stopNdi = function () {
    ndiActive = false;
    if (ndiOnlyStream) {
        _forceKillStream(ndiOnlyStream);
        ndiOnlyStream = null;
    }
    if (!ndiVideoEl) return;
    if (!spoutActive) { ndiVideoEl.srcObject = null; }
    if (window.electronAPI) window.electronAPI.ndiStop();

    const btn = document.getElementById('ndiToggle');
    if (btn) {
        btn.textContent = 'Start Broadcast';
        btn.style.borderColor = 'var(--border)';
    }
};

if (window.electronAPI && typeof window.electronAPI.onNdiStatus === 'function' && !window._ndiStatusHooked) {
    window._ndiStatusHooked = true;
    window.electronAPI.onNdiStatus((s) => {
        const st = document.getElementById('ndiStatus');
        if (st) {
            if (s.error) st.textContent = s.error;
            else if (s.running) st.textContent = 'Broadcasting' + (s.connections != null ? ' \u00b7 ' + s.connections + ' receiver' + (s.connections === 1 ? '' : 's') : '');
            else st.textContent = '';
        }
        const btn = document.getElementById('ndiToggle');
        if (btn && s.running !== undefined) {
            btn.textContent = s.running ? 'Stop Broadcast' : 'Start Broadcast';
            btn.style.borderColor = s.running ? 'var(--accent)' : 'var(--border)';
            window.ndiStatusActive = !!s.running;
        }
    });
}

window.startSpout = function () {
    if (!window.electronAPI) {
        alert('Spout2 broadcast is only available in the desktop app.');
        return false;
    }
    if (!currentStream) {
        alert('Start the stream first, then enable Spout2 Broadcast.');
        return false;
    }
    spoutActive = true;
    if (!ndiVideoEl) {
        ndiBindSource();
        if (ndiVideoEl.requestVideoFrameCallback) ndiVideoEl.requestVideoFrameCallback(ndiTick);
        else setTimeout(() => ndiTick(Date.now()), 16);
    }
    window.electronAPI.spoutStart({ name: 'Nearcade Host' });
    return true;
};

window.stopSpout = function () {
    spoutActive = false;
    if (!ndiVideoEl) return;
    if (!ndiActive) { ndiVideoEl.srcObject = null; }
    if (window.electronAPI) window.electronAPI.spoutStop();
};

if (window.electronAPI && typeof window.electronAPI.onSpoutStatus === 'function' && !window._spoutStatusHooked) {
    window._spoutStatusHooked = true;
    window.electronAPI.onSpoutStatus((s) => {
        const st = document.getElementById('spoutStatus');
        if (st) {
            if (s.error) { st.textContent = s.error; }
            else if (s.running) st.textContent = 'Broadcasting';
            else st.textContent = '';
        }
        const btn = document.getElementById('spoutToggle');
        if (btn && s.running !== undefined) {
            btn.textContent = s.running ? 'Stop Broadcast' : 'Start Broadcast';
            btn.style.borderColor = s.running ? 'var(--accent)' : 'var(--border)';
        }
    });
}

// Spout2 is a Windows/DirectX technology — hide its control elsewhere.
(function hideSpoutRowOnNonWindows() {
    try {
        if (!/Windows/i.test(navigator.userAgent)) {
            const row = document.getElementById('spoutRow');
            if (row) row.style.display = 'none';
        }
    } catch (_) { }
})();
// ── OBS EGRESS ─────────────────────────────────────────────────────────────────
window.spawnOBSWindow = function () {
    if (!currentStream) {
        alert("Please start the stream first before spawning the OBS Target Window.");
        return;
    }
    if (window._obsWin && !window._obsWin.closed) {
        window._obsWin.focus();
        return;
    }
    const obsWin = window.open('about:blank', 'OBS_Target', 'width=1280,height=720,frame=no');
    if (!obsWin) {
        alert("Failed to spawn OBS window. Please check your popup blocker.");
        return;
    }
    window._obsWin = obsWin;
    obsWin.document.write(`
<!DOCTYPE html>
<html>
<head>
    <title>Nearcade OBS Target</title>
    <style>
        body, html { margin:0; padding:0; background:#000; overflow:hidden; -webkit-app-region: drag; width:100vw; height:100vh; }
        video { display:block; width:100%; height:100%; object-fit:fill; -webkit-app-region: drag; pointer-events: none; border:none; outline:none; }
    </style>
</head>
<body>
    <video id="obs-video" autoplay playsinline muted></video>
    <script>
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') window.close();
        });
    </script>
</body>
</html>
    `);
    obsWin.document.close();

    // Assign the stream directly from the host context after a brief tick to ensure the DOM is painted
    setTimeout(() => {
        const vid = obsWin.document.getElementById('obs-video');
        if (vid) {
            vid.srcObject = currentStream;
            vid.play().catch(console.warn);
        }
    }, 100);
};


async function checkTunnelOnConnect() {
    if (_vpsConfig && _vpsConfig.vpsEnabled) {
        const el = document.getElementById('urlList');
        if (el && !el.querySelector('.url-row')) {
            el.innerHTML = '<div style="color:var(--muted);font-size:10px;padding:4px 0;">VPS SFU mode — connecting...</div>';
        }
        return;
    }
    try {
        const info = await fetch('/api/info').then(r => r.json());
        // ALWAYS render whatever URL the server already has (including LAN/Public IP if tunnelUrl is null)
        renderUrls(info);

        if (info.tunnelUrl || info.tunnelStarting) {
            return;
        }
        // No tunnel yet — only prompt for one if the user hasn't chosen "never ask"
        const cfg = await loadAppConfig();
        if (cfg.tunnelProvider === 'p2p') {
            startP2POnly(true);
        } else if (cfg.neverAsk && cfg.tunnelProvider && !['portforward', 'vps-sfu', 'p2p'].includes(cfg.tunnelProvider)) {
            log(I18N.t('Retrying saved tunnel:') + ' ' + cfg.tunnelProvider, 'warn');
            fetch('/api/start-tunnel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider: cfg.tunnelProvider, remember: true, vpsHost: cfg.vpsHost, bypassCustomUrl: !!cfg.bypassCustomUrl })
            });
        } else if (!cfg.neverAsk) {
            showTunnelModal();
        }
    } catch { }
}

function applyCtrlSettingsUI() {
    const trackXbox = document.getElementById('ctrlTrackForceXboxOne');
    const rowXbox = document.getElementById('ctrlRowForceXboxOne');
    const warnXbox = document.getElementById('ctrlWarnForceXboxOne');

    const trackDS = document.getElementById('ctrlTrackDualShock');
    const rowDS = document.getElementById('ctrlRowDualShock');

    const trackMotion = document.getElementById('ctrlTrackMotion');
    const rowMotion = document.getElementById('ctrlRowMotion');

    const modeSelect = document.getElementById('defaultInputModeSelect');
    if (modeSelect) modeSelect.value = ctrlSettings.defaultInputMode;
    const trackHybrid = document.getElementById('ctrlTrackHybrid');
    if (trackHybrid) trackHybrid.classList.toggle('on', !!ctrlSettings.hybridInput);
    const ctrlTypeSelect = document.getElementById('ctrlTypeSelect');
    if (ctrlTypeSelect) {
        ctrlTypeSelect.value = ctrlSettings.forceXboxOne ? 'xboxone' : (ctrlSettings.ctrlType || 'xbox360');
        const opt360 = ctrlTypeSelect.querySelector('option[value="xbox360"]');
        if (opt360) opt360.disabled = ctrlSettings.forceXboxOne;
    }

    const btn = document.getElementById('ctrlSettingsBtn');

    if (trackXbox) trackXbox.classList.toggle('on', ctrlSettings.forceXboxOne);
    if (rowXbox) rowXbox.classList.toggle('active', ctrlSettings.forceXboxOne);
    if (warnXbox) warnXbox.style.display = ctrlSettings.forceXboxOne ? 'block' : 'none';

    if (trackDS) trackDS.classList.toggle('on', ctrlSettings.enableDualShock);
    if (rowDS) rowDS.classList.toggle('active', ctrlSettings.enableDualShock);

    if (trackMotion) trackMotion.classList.toggle('on', ctrlSettings.enableMotion);
    if (rowMotion) rowMotion.classList.toggle('active', ctrlSettings.enableMotion);

    const touchSelect = document.getElementById('touchLayoutSelect');
    if (touchSelect) touchSelect.value = ctrlSettings.touchLayout;

    const isNonDefault = ctrlSettings.forceXboxOne || ctrlSettings.enableDualShock || ctrlSettings.enableMotion || ctrlSettings.defaultInputMode !== 'gamepad' || ctrlSettings.touchLayout !== 'default';
    if (btn) btn.style.color = isNonDefault ? 'var(--warn)' : '';
}

function toggleCtrlSetting(key) {
    ctrlSettings[key] = !ctrlSettings[key];
    saveSetting('ns_ctrl_' + key, ctrlSettings[key], 'ctrlSetting_' + key);
    applyCtrlSettingsUI();
    sendCtrlSettings();
    log(I18N.t('ctrl-settings:') + ' ' + key + ' = ' + ctrlSettings[key], 'ok');
}


function toggleHybridInput() {
    ctrlSettings.hybridInput = !ctrlSettings.hybridInput;
    saveSetting('ns_ctrl_hybridInput', ctrlSettings.hybridInput, 'ctrlSetting_hybridInput');

    if (ctrlSettings.hybridInput) {
        ctrlSettings.defaultInputMode = 'kbm_emulated';
        saveSetting('ns_ctrl_defaultInputMode', 'kbm_emulated', 'ctrlSetting_defaultInputMode');
    } else {
        ctrlSettings.defaultInputMode = 'gamepad';
        saveSetting('ns_ctrl_defaultInputMode', 'gamepad', 'ctrlSetting_defaultInputMode');
    }

    applyCtrlSettingsUI();
    sendCtrlSettings();
    if (ws && ws.readyState === 1 && ctrlSettings.hybridInput) {
        (_lastRosterList || []).forEach(v => {
            changeInputMode(v.id, 'kbm_emulated', v.name);
        });
        log(I18N.t('Hybrid Input ON — Gamepad + KBM active for all viewers'), 'ok');
    } else if (ws && ws.readyState === 1) {
        (_lastRosterList || []).forEach(v => {
            changeInputMode(v.id, 'gamepad', v.name);
        });
        log(I18N.t('Hybrid Input OFF'), 'warn');
    }
}

function changeCtrlType(type) {
    ctrlSettings.ctrlType = type;
    saveSetting('ns_ctrl_ctrlType', type, 'ctrlSetting_ctrlType');
    applyCtrlSettingsUI();
    sendCtrlSettings();
    if (ws && ws.readyState === 1) {
        (_lastRosterList || []).forEach(v => {
            ws.send(JSON.stringify({ type: 'set-ctrl-type', viewerId: v.id.split('_')[0], ctrlType: type }));
        });
    }
    log(I18N.t('Controller type:') + ' ' + type, 'ok');
    log(I18N.t('Controller type:') + ' ' + type, 'ok');
}

function changeTouchLayout(layout) {
    ctrlSettings.touchLayout = layout;
    saveSetting('ns_ctrl_touchLayout', layout, 'ctrlSetting_touchLayout');
    applyCtrlSettingsUI();
    sendCtrlSettings(); // This updates server.js state and broadcasts to local + VPS viewers automatically
    log('Mobile touch layout set to: ' + layout, 'ok');
}

function changeDefaultInputMode(mode) {
    ctrlSettings.defaultInputMode = mode;
    saveSetting('ns_ctrl_defaultInputMode', mode, 'ctrlSetting_defaultInputMode');
    applyCtrlSettingsUI();
    sendCtrlSettings();
    log(I18N.t('Default input mode set to:') + ' ' + mode, 'ok');
}

function sendCtrlSettings() {
    let expDevices = [];
    try {
        if (typeof appConfig !== 'undefined' && appConfig.expDevices) expDevices = appConfig.expDevices;
        else expDevices = JSON.parse(localStorage.getItem('ns_exp_devices') || '[]');
    } catch (e) { }

    const effectiveCtrlType = ctrlSettings.forceXboxOne ? 'xboxone' : ctrlSettings.ctrlType;

    const payload = JSON.stringify({
        type: 'ctrl-settings',
        forceXboxOne: ctrlSettings.forceXboxOne,
        enableDualShock: ctrlSettings.enableDualShock,
        enableMotion: ctrlSettings.enableMotion,
        defaultInputMode: ctrlSettings.defaultInputMode,
        hybridInput: ctrlSettings.hybridInput,
        ctrlType: effectiveCtrlType,
        touchLayout: ctrlSettings.touchLayout,
        expDevices: expDevices,
    });

    if (ws && ws.readyState === 1) {
        ws.send(payload);

        // Force-boot or teardown sidecars that require immediate kernel access but don't receive viewer input.
        let vmicFound = false;
        expDevices.forEach(d => {
            if (d.val === 'virtualmic') {
                vmicFound = true;
                if (d.enabled) {
                    if (typeof vMicSyncSinks === 'function') vMicSyncSinks();
                } else {
                    ws.send(JSON.stringify({ type: 'virtualmic', action: 'sync_sinks', sinks: [] }));
                }
            }
        });
        if (!vmicFound) ws.send(JSON.stringify({ type: 'virtualmic', action: 'sync_sinks', sinks: [] }));
    }

    if (typeof _vpsWs !== 'undefined' && _vpsWs && _vpsWs.readyState === 1) {
        _vpsWs.send(payload);
    }
}

function showCtrlModal() {
    // Legacy shim — opens the unified settings modal on the Input tab
    showSettingsModal('input');
}

function closeCtrlModal() {
    closeSettingsModal();
}

// ── Unified Settings Modal ─────────────────────────────────────────────────────
function showSettingsModal(tab) {
    closeAllModals();
    applyCtrlSettingsUI();
    _syncSmMicRow();
    enumerateAudioDevicesSM();
    const abSel = document.getElementById('audioBackendSelect');
    if (abSel) abSel.value = localStorage.getItem('ns_audio_backend') || 'auto';
    const ndiSel = document.getElementById('ndiRes');
    if (ndiSel) ndiSel.value = localStorage.getItem('ns_ndi_res') || '720p';
    switchSettingsTab(tab || 'video');
    document.getElementById('settingsModal').classList.remove('gone');
    // Update codec select UI to show hardware acceleration support
    _updateCodecSelectUI().catch(() => {});
}

function closeSettingsModal() {
    document.getElementById('settingsModal').classList.add('gone');
}

function switchSettingsTab(tab) {
    ['video', 'audio', 'input', 'viewers'].forEach(t => {
        const btn = document.getElementById('stab-' + t);
        const body = document.getElementById('stabContent-' + t);
        if (btn) btn.classList.toggle('active', t === tab);
        if (body) body.style.display = t === tab ? '' : 'none';
    });
    if (tab === 'viewers') _refreshViewerPanel();
}

// ── Stats HUD (inline in dock) ────────────────────────────────────────────────
// Timer is started automatically by startCapture() and stopped by stopCapture(),
// but ONLY if the user has enabled the Stats HUD toggle first.
let _statsHudTimer = null;
let _statsHudEnabled = false;  // toggled by the user in Settings → Video tab

// Shim so the HTML onclick="toggleStatsHud()" still works.
function toggleStatsHud() {
    _statsHudEnabled = !_statsHudEnabled;
    const track = document.getElementById('smTrackStatsHud');
    const row = document.getElementById('smRowStatsHud');
    if (track) track.classList.toggle('on', _statsHudEnabled);
    if (row) row.classList.toggle('active', _statsHudEnabled);

    if (_statsHudEnabled && currentStream) {
        _startStatsHud();
    } else {
        _stopStatsHud();
    }
}

function _startStatsHud() {
    // Respect the user toggle — never auto-show if they haven't turned it on
    if (!_statsHudEnabled) return;
    if (_statsHudTimer) return;
    const hud = document.getElementById('statsHud');
    if (hud) hud.style.display = 'flex';
    _statsHudTimer = setInterval(_updateStatsHud, 1500);
    _updateStatsHud();
}

function _stopStatsHud() {
    if (_statsHudTimer) { clearInterval(_statsHudTimer); _statsHudTimer = null; }
    const hud = document.getElementById('statsHud');
    if (hud) hud.style.display = 'none';
    ['hudPipeline', 'hudCodec', 'hudRtt', 'hudBitrate'].forEach(id => _elText(id, '—'));
}

function _updateStatsHud() {
    const pipe = document.getElementById('pipelineSelect');
    const codec = document.getElementById('codecSelect');

    _elText('hudPipeline', pipe ? (pipe.value === 'custom_webcodecs' ? 'WC (GL)' : pipe.value === 'webcodecs' ? 'WC' : 'WebRTC') : '—');
    _elText('hudCodec', codec ? (codec.options[codec.selectedIndex]?.text?.split(' ')[0] || '—') : '—');

    // Pull RTT and outgoing bitrate from the first active peer connection.
    // peerConnections is a plain object keyed by viewerId.
    const pcList = Object.values(peerConnections);
    if (!pcList.length || typeof pcList[0]?.getStats !== 'function') { _elText('hudRtt', '—'); _elText('hudBitrate', '—'); return; }

    pcList[0].getStats().then(stats => {
        let bestPair = null;
        let outboundVideo = null;

        stats.forEach(r => {
            // RTT: pick the succeeded candidate-pair with lowest RTT
            if (r.type === 'candidate-pair' && r.state === 'succeeded') {
                if (!bestPair || r.currentRoundTripTime < (bestPair.currentRoundTripTime || 1)) {
                    bestPair = r;
                }
            }
            // Bitrate: WebCodecs pipeline sends video over the DataChannel named 'webcodecs'.
            // Use data-channel bytesSent for KBPS; fall back to outbound-rtp for standard WebRTC.
            if (r.type === 'data-channel' && r.label === 'webcodecs') {
                outboundVideo = r;
            }
            if (!outboundVideo && r.type === 'outbound-rtp' && r.kind === 'video') {
                outboundVideo = r;
            }
        });

        if (bestPair?.currentRoundTripTime != null) {
            const rttMs = Math.round(bestPair.currentRoundTripTime * 1000);
            _elText('hudRtt', rttMs + 'ms');
        }

        if (outboundVideo) {
            if (outboundVideo.frameWidth && outboundVideo.frameHeight) {
                _elText('hudRes', `${outboundVideo.frameWidth}x${outboundVideo.frameHeight}`);
            } else {
                _elText('hudRes', '—');
            }

            if (outboundVideo.framesPerSecond != null) {
                _elText('hudFps', outboundVideo.framesPerSecond.toFixed(0));
            } else {
                _elText('hudFps', '—');
            }

            const prev = pcList[0].__statsSnapshot;
            if (outboundVideo.totalEncodeTime != null && outboundVideo.framesEncoded != null && prev) {
                if (outboundVideo.framesEncoded > prev.frames) {
                    const encodeDelta = outboundVideo.totalEncodeTime - prev.encodeTime;
                    const framesDelta = outboundVideo.framesEncoded - prev.frames;
                    const encodeLatencyMs = (encodeDelta / framesDelta) * 1000;
                    _elText('hudEncodeLat', encodeLatencyMs.toFixed(1) + 'ms');
                }
            } else {
                _elText('hudEncodeLat', '—');
            }

            if (outboundVideo.bytesSent != null) {
                const now = Date.now();
                let bytesPerSec = 0;
                if (prev) {
                    const dtSec = (now - prev.ts) / 1000;
                    const byteDiff = outboundVideo.bytesSent - prev.bytes;
                    bytesPerSec = byteDiff / dtSec;
                    const kbps = Math.round((byteDiff * 8) / dtSec / 1000);
                    _elText('hudBitrate', kbps > 0 ? kbps + 'k' : '—');
                }
                pcList[0].__statsSnapshot = {
                    ts: now,
                    bytes: outboundVideo.bytesSent,
                    encodeTime: outboundVideo.totalEncodeTime || 0,
                    frames: outboundVideo.framesEncoded || 0,
                    sendDelay: outboundVideo.totalPacketSendDelay || 0,
                    packets: outboundVideo.packetsSent || 0
                };
            }
        }
    }).catch(() => { });
}

// ── Independent Host-Delay Loop for Equalize Host Latency ─────────────────────
// NOT gated by stats HUD — runs whenever streaming + equalize is enabled.
// Uses max RTT across all viewers (worst case) so the host controller matches the slowest viewer.
let _hostDelayFrames = 0;
let _hostDelaySmoothed = 0;
let _lastHostDelaySent = 0;

function _startHostDelayLoop() {
    // Now handled by broadcastToViewers directly (frame-synced)
    _hostDelaySmoothed = 0;
}

function _stopHostDelayLoop() {
    _hostDelayFrames = 0;
}

function _calculateHostDelaySync() {
    if (!window._hostDelayEnabled || !ws || ws.readyState !== 1) return;

    let maxBuffer = 0;
    const pcList = Object.values(peerConnections);

    pcList.forEach(pc => {
        if (pc.wcChannel && pc.wcChannel.readyState === 'open') {
            if (pc.wcChannel.bufferedAmount > maxBuffer) {
                maxBuffer = pc.wcChannel.bufferedAmount;
            }
        }
    });

    if (typeof _vpsWs !== 'undefined' && _vpsWs && _vpsWs.readyState === 1) {
        if (_vpsWs.bufferedAmount > maxBuffer) {
            maxBuffer = _vpsWs.bufferedAmount;
        }
    }

    // Base 40ms + ~0.005ms delay per byte (assuming 2Mbps stream)
    let delayMs = 40 + (maxBuffer * 0.005);
    if (delayMs > 1000) delayMs = 1000;

    _hostDelaySmoothed = _hostDelaySmoothed * 0.95 + delayMs * 0.05;

    const sendVal = Math.round(_hostDelaySmoothed);
    if (Math.abs(sendVal - _lastHostDelaySent) > 3 || _hostDelayFrames % 120 === 0) {
        _lastHostDelaySent = sendVal;
        try { ws.send(JSON.stringify({ type: 'host_delay', delayMs: sendVal })); } catch (e) { }
    }
}

// ── Input Visualizer ──────────────────────────────────────────────────────────
let _inputVizVisible = false;
let _inputVizSse = null;
let _vizPktCount = 0;
let _vizPpsTimer = null;

function toggleInputVisualizer() {
    _inputVizVisible = !_inputVizVisible;
    const overlay = document.getElementById('inputVizOverlay');
    const track = document.getElementById('smTrackInputViz');
    const row = document.getElementById('smRowInputViz');
    if (overlay) overlay.style.display = _inputVizVisible ? 'block' : 'none';
    if (track) track.classList.toggle('on', _inputVizVisible);
    if (row) row.classList.toggle('active', _inputVizVisible);

    if (_inputVizVisible) {
        _startInputVizSse();
    } else {
        _stopInputVizSse();
    }
}

function _startInputVizSse() {
    if (_inputVizSse) return;
    const port = new URLSearchParams(location.search).get('port') || location.port || 3000;
    _inputVizSse = new EventSource(`http://localhost:${port}/api/input-visualizer`);
    _inputVizSse.onmessage = (e) => {
        try {
            const d = JSON.parse(e.data);
            _vizPktCount++;
            const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
            set('inputVizSource', d.source || '');
            set('vizButtons', '0x' + ((d.buttons || 0).toString(16).padStart(4, '0').toUpperCase()));
            set('vizTriggers', (+(d.lt || 0)).toFixed(2) + ' / ' + (+(d.rt || 0)).toFixed(2));
            set('vizLStick', (+(d.lx || 0)).toFixed(2) + ', ' + (+(d.ly || 0)).toFixed(2));
            set('vizRStick', (+(d.rx || 0)).toFixed(2) + ', ' + (+(d.ry || 0)).toFixed(2));
            set('vizSlot', d.slotIndex !== undefined ? String(d.slotIndex) : '—');

            // Flash active class on non-zero buttons
            const bEl = document.getElementById('vizButtons');
            if (bEl) bEl.classList.toggle('active', (d.buttons || 0) !== 0);
        } catch (_) { }
    };
    _inputVizSse.onerror = () => { };

    _vizPpsTimer = setInterval(() => {
        const el = document.getElementById('vizPps');
        if (el) el.textContent = String(_vizPktCount);
        _vizPktCount = 0;
    }, 1000);
}

function _stopInputVizSse() {
    if (_inputVizSse) { _inputVizSse.close(); _inputVizSse = null; }
    if (_vizPpsTimer) { clearInterval(_vizPpsTimer); _vizPpsTimer = null; }
}

// ── Viewer Panel ──────────────────────────────────────────────────────────────
const _viewerInputRevoked = new Set();

// Viewer panel is now the "Viewers" tab inside settingsModal — no floating sidebar.
function toggleViewerPanel() {
    showSettingsModal('viewers');
}

function _refreshViewerPanel() {
    renderVMicUI();
    _updateDiscordRPC();
    const list = document.getElementById('viewerPanelList');
    if (!list) return;
    // Rebuild from roster data exposed by host.js
    list.innerHTML = '';
    const viewers = typeof window._rosterData !== 'undefined' ? window._rosterData : [];
    if (!viewers.length) {
        list.innerHTML = '<div style="font-size:10px;color:var(--muted2);padding:12px;text-align:center;">No viewers connected</div>';
        return;
    }
    viewers.forEach(v => {
        if (v.id === 'host_0') return;
        const revoked = _viewerInputRevoked.has(v.id);
        const card = document.createElement('div');
        card.className = 'viewer-panel-card' + (revoked ? ' revoked' : '');
        card.dataset.viewerId = v.id;
        
        let slotDisplay = '?';
        if (v.slot !== undefined && v.slot !== null && v.slot !== -1 && v.slot !== '-1') {
            slotDisplay = parseInt(v.slot) + 1;
        } else if (v.slot === -1 || v.slot === '-1') {
            slotDisplay = 'AUTO';
        }

        card.innerHTML = `
            <div class="vpc-name" style="font-weight:bold;text-transform:capitalize;">${v.name || v.id}</div>
            <div class="vpc-profile" style="font-weight:bold;text-transform:uppercase;">${v.inputMode || 'GAMEPAD'} - SLOT ${slotDisplay}</div>
            <div class="vpc-row">
                <span style="font-size:9px;color:${revoked ? 'var(--danger)' : 'var(--green)'};font-weight:bold;">${revoked ? 'INPUT REVOKED' : 'INPUT ACTIVE'}</span>
                <button class="vpc-revoke-btn${revoked ? ' revoked' : ''}" onclick="toggleViewerInputPerm('${v.id}', this)">${revoked ? 'Restore' : 'Revoke'}</button>
            </div>`;
        list.appendChild(card);
    });
}




function toggleViewerInputPerm(viewerId, btn) {
    const revoked = !_viewerInputRevoked.has(viewerId);
    if (revoked) _viewerInputRevoked.add(viewerId);
    else _viewerInputRevoked.delete(viewerId);

    const port = new URLSearchParams(location.search).get('port') || location.port || 3000;
    fetch(`http://localhost:${port}/api/viewer-input-perm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ viewerId: viewerId.replace(/_0$/, ''), revoked })
    }).catch(() => { });

    _refreshViewerPanel();
}

// Audio backend setting (saved for the worker init path)
function saveAudioBackend(val) {
    saveSetting('ns_audio_backend', val, 'audioBackend');
    const port = new URLSearchParams(location.search).get('port') || location.port || 3000;
    fetch(`http://localhost:${port}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBackend: val })
    }).catch(() => { });
}

// Populates the sm-prefixed selects in settingsModal Audio tab by mirroring
// the canonical audioInputSelect / audioOutputSelect from appSettingsModal.
// Does NOT call getUserMedia - that would freeze the modal. Device list is
// populated from the already-enumerated devices (or defaults) and updated
// asynchronously when the user actually needs it.
function enumerateAudioDevicesSM() {
    // Mirror populated options into the sm selects immediately from existing data
    const srcOut = document.getElementById('audioOutputSelect');
    const dstOut = document.getElementById('smAudioOutputSelect');
    const srcIn = document.getElementById('audioInputSelect');
    const dstIn = document.getElementById('smAudioInputSelect');
    if (srcOut && dstOut) { dstOut.innerHTML = srcOut.innerHTML; dstOut.value = srcOut.value; }
    if (srcIn && dstIn) { dstIn.innerHTML = srcIn.innerHTML; dstIn.value = srcIn.value; }
    
    // Kick off async device enumeration in background (non-blocking)
    enumerateAudioDevices().catch(() => { });
}

// Keeps the smRowCaptureMic / smMicDeviceRow in sync with appSettings.captureMic
function _syncSmMicRow() {
    const smTrack = document.getElementById('smTrackCaptureMic');
    const smRow = document.getElementById('smRowCaptureMic');
    const smMicRow = document.getElementById('smMicDeviceRow');
    if (smTrack) smTrack.classList.toggle('on', !!appSettings.captureMic);
    if (smRow) smRow.classList.toggle('active', !!appSettings.captureMic);
    if (smMicRow) smMicRow.style.display = appSettings.captureMic ? 'block' : 'none';
}

let isArcade = false;
const arcadeConfig = {
    title: localStorage.getItem('ns_arcade_title') || 'Unknown Game',
    desc: localStorage.getItem('ns_arcade_desc') || '',
    thumbnail: localStorage.getItem('ns_arcade_thumb') || '',
    maxPlayers: localStorage.getItem('ns_arcade_maxPlayers') || '4',
    requirePin: localStorage.getItem('ns_arcade_requirePin') === 'true',
    category: localStorage.getItem('ns_arcade_category') || '',
    pipeline: localStorage.getItem('ns_arcade_pipeline') || 'auto'
};

function showArcadeModal(skipRules = false) {
    closeAllModals();
    if (!skipRules && localStorage.getItem('ns_arcade_rules_accepted') !== 'true') {
        document.getElementById('arcadeRulesModal').classList.remove('gone');
        return;
    }

    if (localStorage.getItem('ns_input_only') === 'true') {
        alert('Input Only mode cannot be used with the public Arcade. Please disable it in Settings > Video to host an Arcade session.');
        return;
    }
    document.getElementById('arcadeGameTitle').value = arcadeConfig.title;
    document.getElementById('arcadeGameDesc').value = arcadeConfig.desc;
    document.getElementById('arcadeMaxPlayers').value = arcadeConfig.maxPlayers;
    document.getElementById('arcadeRequirePin').checked = arcadeConfig.requirePin;
    if (arcadeConfig.category) {
        document.getElementById('arcadeCategory').value = arcadeConfig.category;
    }
    if (document.getElementById('arcadePipelineSelect')) {
        document.getElementById('arcadePipelineSelect').value = arcadeConfig.pipeline || 'auto';
    }
    document.getElementById('arcadeModal').classList.remove('gone');
}

function closeArcadeModal() {
    document.getElementById('arcadeModal').classList.add('gone');
}

async function startArcadeSession() {
    if (typeof appConfig !== 'undefined' && appConfig.hidmaestro) {
        log(I18N.t('Arcade mode is not compatible with the HIDMaestro backend. Disable HIDMaestro in Settings to host Arcade sessions.'), 'err');
        const overlay = document.createElement('div');
        overlay.id = 'arcadeHmConflict';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `<div style="background:#121518;border:1px solid var(--warn);border-radius:12px;padding:32px;max-width:440px;text-align:center;box-shadow:0 16px 48px rgba(0,0,0,0.8);font-family:sans-serif;">
            <h2 style="color:var(--warn);margin:0 0 12px 0;font-size:15px;">HIDMaestro Conflicts With Arcade</h2>
            <p style="color:#949ba4;font-size:13px;line-height:1.6;margin:0 0 6px 0;">
                The HIDMaestro virtual controller backend is not compatible with Arcade mode.
            </p>
            <p style="color:#949ba4;font-size:13px;line-height:1.6;margin:0 0 20px 0;">
                Disable it in <strong>Settings → HIDMaestro Virtual Controller</strong> to host Arcade sessions.
            </p>
            <button onclick="this.closest('[id=arcadeHmConflict]').remove()" style="padding:10px 28px;border-radius:6px;border:none;background:var(--accent);color:#000;font-weight:600;cursor:pointer;">OK</button>
        </div>`;
        document.body.appendChild(overlay);
        closeArcadeModal();
        return;
    }
    const provider = document.querySelector('input[name="provider"]:checked');
    if (provider && provider.value === 'p2p') {
        log(I18N.t('Arcade mode is not supported over P2P tunnels.'), 'err');
        closeArcadeModal();
        return;
    }

    const resVal = parseInt(document.getElementById('resSelect')?.value) || 0;
    if (resVal > 0 && resVal <= 480) {
        log(I18N.t('Arcade mode requires a minimum stream resolution of 720p or Native.'), 'err');
        const overlay = document.createElement('div');
        overlay.id = 'arcadeResConflict';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `<div style="background:#121518;border:1px solid var(--warn);border-radius:12px;padding:32px;max-width:440px;text-align:center;box-shadow:0 16px 48px rgba(0,0,0,0.8);font-family:sans-serif;">
            <h2 style="color:var(--warn);margin:0 0 12px 0;font-size:15px;">Resolution Too Low</h2>
            <p style="color:#949ba4;font-size:13px;line-height:1.6;margin:0 0 6px 0;">
                Nearcade Arcade requires high quality streams to provide a good experience for players.
            </p>
            <p style="color:#949ba4;font-size:13px;line-height:1.6;margin:0 0 20px 0;">
                Please set your <strong>Max Resolution</strong> to <strong>720p</strong> or higher (or Native) in Settings before hosting on the public directory.
            </p>
            <button onclick="this.closest('[id=arcadeResConflict]').remove()" style="padding:10px 28px;border-radius:6px;border:none;background:var(--accent);color:#000;font-weight:600;cursor:pointer;">OK</button>
        </div>`;
        document.body.appendChild(overlay);
        closeArcadeModal();
        return;
    }
    arcadeConfig.title = document.getElementById('arcadeGameTitle').value.trim() || 'Arcade Game';
    arcadeConfig.desc = document.getElementById('arcadeGameDesc').value.trim();
    arcadeConfig.maxPlayers = document.getElementById('arcadeMaxPlayers').value;
    arcadeConfig.requirePin = document.getElementById('arcadeRequirePin').checked;
    arcadeConfig.category = document.getElementById('arcadeCategory').value;
    arcadeConfig.pipeline = document.getElementById('arcadePipelineSelect')?.value || 'auto';

    arcadeConfig.thumbnail = await fetchGameThumbnail(arcadeConfig.title);

    localStorage.setItem('ns_arcade_title', arcadeConfig.title);
    localStorage.setItem('ns_arcade_desc', arcadeConfig.desc);
    localStorage.setItem('ns_arcade_thumb', arcadeConfig.thumbnail);
    localStorage.setItem('ns_arcade_maxPlayers', arcadeConfig.maxPlayers);
    localStorage.setItem('ns_arcade_requirePin', arcadeConfig.requirePin);
    localStorage.setItem('ns_arcade_category', arcadeConfig.category);
    localStorage.setItem('ns_arcade_pipeline', arcadeConfig.pipeline);

    closeArcadeModal();

    const needsCapture = !currentStream;
    if (needsCapture) {
        startCapture().then(() => _doArcadeRegister());
    } else {
        _doArcadeRegister();
    }

    // Lock PIN controls while arcade session is live
    const pinSwitch = document.getElementById('arcadeRequirePin');
    const pinDisplay = document.getElementById('pinVal');
    if (pinSwitch) {
        pinSwitch.disabled = true;
        pinSwitch.title = 'Cannot change PIN while session is live';
    }
    if (pinDisplay) {
        pinDisplay.dataset.originalPin = pinDisplay.textContent;
        // Inject a smaller, green badge style instead of plain text
        pinDisplay.innerHTML = '<span style="color:var(--green); font-size:14px; font-weight:800; letter-spacing:0.05em;">Arcade Session</span>';
    }
}

const getHostOS = () => {
    const ua = navigator.userAgent;
    if (ua.includes("Win")) return "Windows";
    if (ua.includes("Mac")) return "macOS";
    if (ua.includes("Linux")) return "Linux";
    return "Unknown OS";
};

async function _doArcadeRegister() {
    let info;
    try {
        const isAutoBoot = new URLSearchParams(window.location.search).get('auto') === '1';
        for (let attempt = 0; attempt < (isAutoBoot ? 50 : 1); attempt++) {
            const r = await fetch('/api/info');
            info = await r.json();
            if (!info.tunnelStarting && info.tunnelUrl) break;
            if (!isAutoBoot) break;
            await new Promise(res => setTimeout(res, 500));
        }
    } catch (_) {
        showArcadeFailure(I18N.t('Could not read server info. Please ensure the Nearcade server is running.'));
        return;
    }

    if (!info || !info.tunnelUrl) {
        const msg = I18N.t('No tunnel active. Start a tunnel first (Cloudflare, zrok, etc.) before launching an Arcade session.');
        fetch('/api/arcade/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg, listed: false }) }).catch(() => { });
        showArcadeFailure(msg);
        return;
    }

    if (localStorage.getItem('ns_input_only') === 'true') {
        showArcadeFailure(I18N.t('Input Only mode cannot be listed on the public Arcade directory. Disable Input Only in Settings to host an Arcade session.'));
        return;
    }

    const clientVer = (info && info.version) || window.NEARCADE_VERSION || window.CLIENT_VERSION;
    if (!clientVer || clientVer === '0.0.0') {
        showArcadeFailure(I18N.t('Client version is missing or invalid. Please restart Nearcade.'));
        return;
    }

    log(I18N.t('Arcade Mode: ${arcadeConfig.title} (${arcadeConfig.maxPlayers} players) → ${info.tunnelUrl}').replace('${arcadeConfig.title}', arcadeConfig.title).replace('${arcadeConfig.maxPlayers}', arcadeConfig.maxPlayers).replace('${info.tunnelUrl}', info.tunnelUrl), 'ok');

    if (info.tunnelUrl && !info.tunnelUrl.includes('voiceMode')) {
        const _sep = info.tunnelUrl.includes('?') ? '&' : '?';
        info.tunnelUrl += _sep + 'voiceMode=' + (arcadeConfig.captureMic ? 'push-to-talk' : 'off');
    }
    // Disable PIN toggle while arcade is active
    const pinToggle = document.getElementById('pinToggle');
    if (pinToggle) { pinToggle.disabled = true; pinToggle.style.opacity = '0.4'; pinToggle.style.cursor = 'not-allowed'; }

    if (!arcadeConfig.requirePin && pinEnabled) {
        pinEnabled = false;
        arcadeOverrodePin = true;
        if (pinToggle) { pinToggle.textContent = 'OFF'; pinToggle.className = 'pin-toggle-btn'; }
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set-pin', enabled: false }));
        if (typeof _vpsWs !== 'undefined' && _vpsWs && _vpsWs.readyState === 1) _vpsWs.send(JSON.stringify({ type: 'set-pin', enabled: false }));
        log(I18N.t('PIN disabled for Arcade session'), 'ok');
    }

    const getPingData = () => {
        const pipelineVal = document.getElementById('pipelineSelect')?.value;
        const forceWc = (new URLSearchParams(window.location.search)).get('wc') === '1' || pipelineVal === 'webcodecs' || pipelineVal === 'custom_webcodecs';
        const arcadeProtocol = arcadeConfig.pipeline || document.getElementById('arcadePipelineSelect')?.value || 'auto';
        let codecType;
        if (arcadeProtocol && arcadeProtocol !== 'auto') {
            codecType = arcadeProtocol;
        } else if (pipelineVal === 'encoded_transform' || pipelineVal === 'hybrid') {
            codecType = 'Hybrid';
        } else if (forceWc) {
            codecType = 'WebCodecs';
        } else {
            codecType = 'WebRTC';
        }
        const codec = localStorage.getItem('ns_codec') || document.getElementById('codecSelect')?.value || 'Auto';
        return {
            id: hostSessionId,
            game: arcadeConfig.title,
            hostName: localStorage.getItem('ns_name') || '',
            thumbnail: arcadeConfig.thumbnail,
            hasPin: arcadeConfig.requirePin,
            inputOnly: false,
            url: info.tunnelUrl,
            version: (info && info.version) || window.NEARCADE_VERSION || window.CLIENT_VERSION || '',
            hostRegion,
            os: getHostOS(),
            codecType,
            codec,
            category: arcadeConfig.category,
            players: knownViewers.size + 1,
            maxPlayers: parseInt(arcadeConfig.maxPlayers) || 4,
            region: `${knownViewers.size + 1}/${parseInt(arcadeConfig.maxPlayers) || 4} Players`,
            themePayload: localStorage.getItem('ns_native_theme_payload') || null,
            accentColor: localStorage.getItem('ns_chat_color') || null
        };
    };

    if (!appSettings.tournamentMode) {
        const pingPayload = getPingData();
        const arcadeApiUrl = (window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net') + '/api/arcade/ping';
        try {
            const pingRes = await fetch(arcadeApiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(pingPayload)
            });
            if (!pingRes.ok) {
                let errMsg = '';
                try {
                    const data = await pingRes.json();
                    errMsg = data.error || data.message;
                } catch (_) {
                    try { errMsg = await pingRes.text(); } catch (_) {}
                }
                if (pingRes.status === 403) {
                    errMsg = errMsg || 'Tunnel domain was not approved by the Arcade directory or session is forbidden.';
                } else if (pingRes.status === 429) {
                    errMsg = errMsg || 'Too many registration requests. Please wait 10 seconds before retrying.';
                }
                const finalErr = errMsg || `Arcade server rejected session (HTTP ${pingRes.status}: ${pingRes.statusText})`;
                fetch('/api/arcade/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: finalErr, listed: false }) }).catch(() => { });
                showArcadeFailure(finalErr);
                return;
            }
            fetch('/api/arcade/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: null, listed: true }) }).catch(() => { });
        } catch (netErr) {
            const netMsg = 'Network connection to Arcade server failed: ' + (netErr.message || netErr);
            fetch('/api/arcade/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: netMsg, listed: false }) }).catch(() => { });
            showArcadeFailure(netMsg);
            return;
        }

        _lastArcadePingPayload = pingPayload;
        if (arcadeChannel && _arcadeChannelSubscribed) {
            try { arcadeChannel.trigger('client-session-ping', pingPayload); } catch (_) { }
        }
    } else {
        console.log('[Tournament] Arcade pings disabled');
    }

    sysChat(I18N.t('Arcade Mode started:') + ' ' + arcadeConfig.title);
    document.getElementById('btnArcade').innerHTML = '<span style="color:var(--green); font-weight:bold; font-size: 10px;">ARCADE<br>LIVE</span>';

    if (arcadePingInterval) clearInterval(arcadePingInterval);
    if (!appSettings.tournamentMode) {
        arcadePingInterval = setInterval(async () => {
            const data = getPingData();
            _lastArcadePingPayload = data;
            if (arcadeChannel && _arcadeChannelSubscribed) {
                try { arcadeChannel.trigger('client-session-ping', data); } catch (_) { }
            }
            try {
                const res = await fetch((window.NEARCADE_ARCADE_URL || 'https://nearcade.cutefame.net') + '/api/arcade/ping', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
                if (!res.ok && res.status !== 429) {
                    console.warn('[Arcade] Heartbeat ping rejected:', res.status);
                }
            } catch (e) {
                console.warn('[Arcade] Heartbeat ping failed:', e);
            }
        }, 10000);
    }

    isArcade = true;
    if (!appSettings.tournamentMode) _updateDiscordRPC();
}

const SVG_EYE_OPEN = '<img src="/assets/icons/eye.svg"     style="width:20px;height:20px;filter:invert(0.6);pointer-events:none;" alt="">';
const SVG_EYE_CLOSED = '<img src="/assets/icons/eye-off.svg" style="width:20px;height:20px;filter:invert(0.6);pointer-events:none;" alt="">';

function togglePreview() {
    previewHidden = !previewHidden;
    const prev = document.getElementById('preview');
    const btn = document.getElementById('btnPreviewToggle');
    const overlay = document.getElementById('prevOverlay');
    const isGst = currentStream === 'gstreamer';
    const mjpegImg = isGst ? document.getElementById('ns-gstreamer-mjpeg') : null;

    if (previewHidden) {
        if (isGst) {
            if (mjpegImg) mjpegImg.style.display = 'none';
            // Also hide the underlying video element (empty but present)
            if (prev) prev.style.display = 'none';
        } else {
            prev.srcObject = null;
            prev.style.display = 'none';
        }
        // Only say "stream still active" if there actually IS a stream
        if (overlay) {
            overlay.classList.remove('hidden');
            const sp = overlay.querySelector('span');
            if (sp) sp.textContent = currentStream
                ? 'Preview hidden — stream still active'
                : 'Click Start to begin sharing';
        }
        if (btn) { btn.innerHTML = SVG_EYE_CLOSED; btn.style.color = 'var(--warn)'; }
        log(I18N.t('Preview hidden — stream unaffected'), 'ok');
    } else {
        if (isGst) {
            if (mjpegImg) mjpegImg.style.display = 'block';
            if (prev) prev.style.display = 'none'; // Keep video hidden, only show MJPEG
            if (overlay) overlay.classList.add('hidden');
        } else {
            prev.style.display = 'block';
            if (currentStream && currentStream !== 'gstreamer') {
                prev.srcObject = currentStream;
                if (overlay) overlay.classList.add('hidden');
            }
        }
        if (btn) { btn.innerHTML = SVG_EYE_OPEN; btn.style.color = ''; }
        log(I18N.t('Preview restored'), 'ok');
    }
}

function showAppSettings() {
    closeAllModals();
    applyAppSettingsUI();
    enumerateAudioDevices();
    document.getElementById('appSettingsModal').classList.remove('gone');
    // Scroll the system log to show the latest entry
    const logEl = document.getElementById('log');
    if (logEl) setTimeout(() => { logEl.scrollTop = logEl.scrollHeight; }, 50);
}
function closeAppSettings() {
    document.getElementById('appSettingsModal').classList.add('gone');
}

function applyAppSettingsUI() {
    const pairs = [
        ['tray', 'settingTrackTray', 'settingRowTray'],
        ['startMinimized', 'settingTrackStartMinimized', 'settingRowStartMinimized'],
        ['alwaysOnTop', 'settingTrackAlwaysOnTop', 'settingRowAlwaysOnTop'],
        ['hidePreviewOnStart', 'settingTrackHidePreview', 'settingRowHidePreview'],
        ['tournamentMode', 'settingTrackTournamentMode', 'settingRowTournamentMode'],
        ['captureMic', 'settingTrackMic', 'settingRowMic'],
        ['vcOverlayPreview', 'smTrackVcOverlay', 'smRowVcOverlay'],
        ['richAudio', 'smTrackRichAudio', 'smRowRichAudio'],
    ];
    pairs.forEach(([key, trackId, rowId]) => {
        const track = document.getElementById(trackId);
        const row = document.getElementById(rowId);
        if (track) track.classList.toggle('on', !!appSettings[key]);
        if (row) row.classList.toggle('active', !!appSettings[key]);
    });
    const micRow = document.getElementById('micDeviceRow');
    if (micRow) micRow.style.display = appSettings.captureMic ? 'block' : 'none';

    const vrBadge = document.getElementById('vrBadge');
    if (vrBadge) vrBadge.style.display = appSettings.vrMode ? 'inline-block' : 'none';

    document.querySelector('.app-shell')?.classList.toggle('tournament-mode', !!appSettings.tournamentMode);
}

function toggleAppSetting(key) {
    appSettings[key] = !appSettings[key];
    localStorage.setItem('ns_app_' + key, appSettings[key]);
    applyAppSettingsUI();

    if (key === 'alwaysOnTop' && window.electronAPI?.toggleAlwaysOnTop) {
        window.electronAPI.toggleAlwaysOnTop();
    }
    if (key === 'tournamentMode') {
        if (appSettings[key] && pusher) {
            try { pusher.disconnect(); } catch (_) { }
            pusher = null;
            arcadeChannel = null;
        }
    }
    if (typeof saveAppConfig === 'function') {
        saveAppConfig({ [key]: appSettings[key] });
    }
    log(I18N.t('Setting') + ' ' + key + ' = ' + appSettings[key], 'ok');
}

function saveAudioDevice(type, deviceId) {
    if (type === 'input') {
        selectedMicDeviceId = deviceId;
        localStorage.setItem('ns_audio_input', deviceId);
    } else {
        selectedOutputDeviceId = deviceId;
        localStorage.setItem('ns_audio_output', deviceId);

        // ── THE FIX: Route viewer voices explicitly to hardware ──
        // This forces the voice chat to bypass NearsecVirtual, preventing stream echo
        document.querySelectorAll('audio[id^="remote-audio-"]').forEach(el => {
            if (typeof el.setSinkId === 'function') {
                const targetId = deviceId === 'default' ? '' : deviceId;
                el.setSinkId(targetId).catch(e => console.warn('[Audio] setSinkId error:', e));
            }
        });

        if (typeof log === 'function') {
            log(deviceId === 'default' ? 'Viewer output set to Default (Warning: May cause echo)' : 'Viewer output securely routed to hardware', 'ok');
        }
    }
}

async function enumerateAudioDevices() {
    try {
        const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        _forceKillStream(tempStream);
    } catch (e) { }

    try {
        const devices = await navigator.mediaDevices.enumerateDevices();

        const inputSel = document.getElementById('audioInputSelect');
        const outputSel = document.getElementById('audioOutputSelect');
        if (!inputSel || !outputSel) return;

        const inputs = devices.filter(d => d.kind === 'audioinput');
        const outputs = devices.filter(d => d.kind === 'audiooutput');

        inputSel.innerHTML = '<option value="default">Default Microphone</option>';
        outputSel.innerHTML = '<option value="default">Default (all system audio)</option>';

        inputs.forEach(d => {
            const o = document.createElement('option');
            o.value = d.deviceId;
            o.text = d.label || ('Microphone ' + (inputs.indexOf(d) + 1));
            if (d.deviceId === selectedMicDeviceId) o.selected = true;
            inputSel.appendChild(o);
        });
        outputs.forEach(d => {
            const o = document.createElement('option');
            o.value = d.deviceId;
            o.text = d.label || ('Audio Device ' + (outputs.indexOf(d) + 1));
            if (d.deviceId === selectedOutputDeviceId) o.selected = true;
            outputSel.appendChild(o);
        });
    } catch (e) {
        log(I18N.t('Audio device enumeration failed:') + ' ' + e.message, 'warn');
    }
}

function sysChat(text) {
    if (!ws || ws.readyState !== 1 || appSettings.tournamentMode) return;
    ws.send(JSON.stringify({ type: 'chat', from: 'Nearcade', msg: text }));
    appendChat('Nearcade', text, false);
}

let globalViewerVolume = 1.0;
window.setGlobalViewerVolume = function (val) {
    globalViewerVolume = val / 100;
    const valDisplay = document.getElementById('globalViewerVolVal');
    if (valDisplay) valDisplay.textContent = val + '%';

    const s1 = document.getElementById('globalViewerVol');
    if (s1 && s1.value != val) s1.value = val;
    const s2 = document.getElementById('globalViewerVolSlider');
    if (s2 && s2.value != val) s2.value = val;

    saveSetting('ns_vol_others', val, 'volumeViewers');

    Object.keys(viewerAudioStates).forEach(vid => {
        const audioEl = document.getElementById('remote-audio-' + vid);
        // Only apply if the individual viewer isn't locally or globally muted (states 0 and 1)
        if (audioEl && viewerAudioStates[vid].state < 2) {
            audioEl.volume = (viewerAudioStates[vid].vol / 100) * globalViewerVolume;
        }
    });
};

function createVirtualAudioCable() {
    log(I18N.t('Creating virtual audio cable...'), 'ok');
    fetch('/api/create-virtual-audio', { method: 'POST' })
        .then(r => r.json())
        .then(res => {
            if (res.success) {
                log(I18N.t('Virtual cable created! Updating devices...'), 'ok');
                setTimeout(() => {
                    enumerateAudioDevices();
                    document.getElementById('virtualAudioHelp').style.color = 'var(--accent)';
                }, 1000);
            } else {
                log(I18N.t('Failed to create cable:') + ' ' + res.error, 'err');
            }
        }).catch(e => log(I18N.t('Network error creating cable'), 'err'));
}

applyCtrlSettingsUI();

// ── HYDRATE CONFIG FROM localStorage ──────────────────────────────────────────
// localStorage is a UI-layer cache only. On boot we push all settings that live
// there into the authoritative Electron config file so they survive config deletion
// and are always in sync. hydrateSettings does a shallow merge — it never removes
// keys the renderer doesn't know about.
if (window.electronAPI?.hydrateSettings) {
    const lsMap = {
        // ctrlSettings
        ctrlSetting_forceXboxOne: localStorage.getItem('ns_ctrl_forceXboxOne') === 'true',
        ctrlSetting_enableDualShock: localStorage.getItem('ns_ctrl_enableDualShock') === 'true',
        ctrlSetting_enableMotion: localStorage.getItem('ns_ctrl_enableMotion') === 'true',
        ctrlSetting_defaultInputMode: localStorage.getItem('ns_ctrl_defaultInputMode') || 'gamepad',
        ctrlSetting_hybridInput: localStorage.getItem('ns_ctrl_hybridInput') === 'true',
        ctrlSetting_ctrlType: localStorage.getItem('ns_ctrl_ctrlType') || 'xbox360',
        // quality / capture
        quality_codec: localStorage.getItem('ns_codec') || undefined,
        quality_res: localStorage.getItem('ns_quality_res') || undefined,
        quality_fps: localStorage.getItem('ns_quality_fps') || undefined,
        quality_bitrate: localStorage.getItem('ns_quality_bitrate') || undefined,
        quality_deg: localStorage.getItem('ns_quality_deg') || undefined,
        volumeDesktop: localStorage.getItem('ns_volume_desktop') != null ? Number(localStorage.getItem('ns_volume_desktop')) : undefined,
        volumeMic: localStorage.getItem('ns_volume_mic') != null ? Number(localStorage.getItem('ns_volume_mic')) : undefined,
    };
    // Strip out undefined entries so we don't overwrite real values with null
    const hydratePatch = Object.fromEntries(Object.entries(lsMap).filter(([, v]) => v !== undefined && v !== null));
    if (Object.keys(hydratePatch).length) window.electronAPI.hydrateSettings(hydratePatch).catch(() => { });
}
// ─────────────────────────────────────────────────────────────────────────────

connectWS();

// ── Refresh viewer URL when iframe becomes visible (dashboard tab switch) ────
{
    const _observer = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) {
            fetch('/api/info').then(r => r.json()).then(d => renderUrls(d)).catch(() => { });
        }
    });
    _observer.observe(document.documentElement);
}

// ── Auto-capture on game launch ───────────────────────────────────────────────
const launchGameData = (() => {
    try { return JSON.parse(sessionStorage.getItem('ns_launch_game') || 'null'); } catch { return null; }
})();
if (launchGameData) {
    sessionStorage.removeItem('ns_launch_game');
    document.addEventListener('DOMContentLoaded', () => {
        setTimeout(() => {
            const badge = document.getElementById('capStatus');
            if (badge) badge.textContent = (launchGameData.name || 'Game') + ' launched — click Start Stream to capture';
        }, 500);
    });
}

// ── Auto-capture on Multi-Instance Co-op launch ────────────────────────────────
const multiInstanceData = (() => {
    try { return JSON.parse(sessionStorage.getItem('ns_multi_instance') || 'null'); } catch { return null; }
})();
if (multiInstanceData && (Date.now() - multiInstanceData.timestamp < 120000)) {
    window._multiInstanceMode = multiInstanceData;
    document.addEventListener('DOMContentLoaded', () => {
        const overlay = document.getElementById('prevOverlay');
        if (overlay && window.electronAPI && window.electronAPI.getWindowSources) {
            overlay.innerHTML = `
            <div style="text-align:center; padding: 24px;">
                <div style="font-size:24px; font-weight:800; color:var(--accent); margin-bottom:8px;">${multiInstanceData.title}</div>
                <div style="font-size:14px; color:var(--muted); margin-bottom:24px;">${multiInstanceData.count} Local Instances Launched</div>
                <button onclick="startMultiInstanceCapture()" style="background:var(--st-accent); color:#fff; border:none; padding:12px 24px; border-radius:99px; font-weight:700; cursor:pointer; font-size:15px; box-shadow:0 4px 16px rgba(241, 91, 181, 0.4);">
                    Scan and Bind Windows
                </button>
            </div>
        `;
        }
    });
}

// Global array to store our multiplexed video streams
window._multiStreams = [];

async function startMultiInstanceCapture() {
    if (!window._multiInstanceMode || !window.electronAPI) return;

    const overlay = document.getElementById('prevOverlay');
    if (overlay) overlay.innerHTML = '<div style="color:var(--muted);">Scanning for windows...</div>';

    try {
        const sources = await window.electronAPI.getWindowSources();
        const targetTitle = window._multiInstanceMode.title.toLowerCase();
        // Fallback: match parts of the executable name if title doesn't match perfectly
        const targetExec = window._multiInstanceMode.executable.toLowerCase().split(/[/\\]/).pop().replace('.exe', '');

        let matchedSources = sources.filter(s =>
            !s.isScreen &&
            (s.name.toLowerCase().includes(targetTitle) || s.name.toLowerCase().includes(targetExec))
        );

        if (matchedSources.length === 0) {
            alert("Could not find any windows matching '" + targetTitle + "'. Did the game finish launching?");
            if (overlay) overlay.style.display = 'none';
            return;
        }

        // We only need up to the number of instances launched
        matchedSources = matchedSources.slice(0, window._multiInstanceMode.count);

        window._multiStreams = [];
        const grid = document.getElementById('previewGrid');
        if (grid) grid.innerHTML = '';

        // Dynamically adjust grid columns
        if (grid) {
            const cols = matchedSources.length === 1 ? 1 : 2;
            grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
            grid.style.gridTemplateRows = `repeat(${Math.ceil(matchedSources.length / 2)}, 1fr)`;
        }

        for (let i = 0; i < matchedSources.length; i++) {
            const src = matchedSources[i];
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: src.id, maxFrameRate: 30 } }
            });
            window._multiStreams.push(stream);

            if (grid) {
                const vid = document.createElement('video');
                vid.autoplay = true; vid.playsInline = true; vid.muted = true; vid.disablePictureInPicture = true;
                vid.style.cssText = 'width:100%; height:100%; object-fit:contain; border: 1px solid rgba(255,255,255,0.1);';
                vid.srcObject = stream;

                const container = document.createElement('div');
                container.style.cssText = 'position:relative; width:100%; height:100%;';
                container.innerHTML = `<div style="position:absolute; top:8px; left:8px; background:rgba(0,0,0,0.6); backdrop-filter:blur(4px); padding:4px 8px; border-radius:4px; font-size:10px; color:#fff; z-index:10; border:1px solid rgba(255,255,255,0.2);">Inst ${i + 1}</div>`;

                // Allow dropping viewers onto this tile to assign them
                container.addEventListener('dragover', (e) => { e.preventDefault(); container.style.border = '2px solid var(--accent)'; });
                container.addEventListener('dragleave', () => { container.style.border = 'none'; });
                container.addEventListener('drop', async (e) => {
                    e.preventDefault();
                    container.style.border = 'none';
                    if (window.draggedItem) {
                        const viewerId = window.draggedItem.dataset.id;
                        if (!window.viewerWindowAssignments) window.viewerWindowAssignments = {};
                        window.viewerWindowAssignments[viewerId] = i;
                        log(`Binding Viewer ${viewerId} to Instance ${i + 1}...`, 'ok');

                        // Tell the python input driver to isolate their virtual pad to this evdev window!
                        if (ws && ws.readyState === 1) {
                            ws.send(JSON.stringify({
                                type: 'bind-evdev',
                                viewerId: viewerId,
                                targetWindowName: src.name
                            }));
                        }

                        // Re-negotiate WebRTC to swap the stream!
                        if (peerConnections[viewerId]) {
                            log(`Hot-swapping WebRTC video track for Viewer ${viewerId}...`, 'ok');
                            try {
                                peerConnections[viewerId].close(); // force destroy existing PC
                            } catch (e) { }
                            delete peerConnections[viewerId];
                        }
                        await sendOfferToViewer(viewerId);
                    }
                });

                container.appendChild(vid);
                grid.appendChild(container);
            }
        }

        if (overlay) overlay.style.display = 'none';

        // Use the first stream as the fallback currentStream so the rest of the UI doesn't crash
        window.currentStream = window._multiStreams[0];
        window.activeSourceId = 'multi-instance';

        const badge = document.getElementById('capStatus');
        if (badge) badge.textContent = `Streaming ${window._multiStreams.length} Instances`;
        if (typeof setCapDot === 'function') setCapDot('ok');

    } catch (err) {
        console.error("Multi-instance capture failed:", err);
        alert("Failed to capture windows: " + err.message);
        if (overlay) overlay.style.display = 'none';
    }
}

async function assignViewerToInstance(viewerId, instanceIndexStr) {
    if (!window.viewerWindowAssignments) window.viewerWindowAssignments = {};
    const i = parseInt(instanceIndexStr);

    if (i === -1) {
        delete window.viewerWindowAssignments[viewerId];
        log(`Unbound Viewer ${viewerId} from instance.`, 'ok');
    } else {
        window.viewerWindowAssignments[viewerId] = i;
        log(`Binding Viewer ${viewerId} to Instance ${i + 1}...`, 'ok');

        if (ws && ws.readyState === 1 && window._multiInstanceMode && window.electronAPI) {
            // Re-fetch window name if possible, or use base name
            const targetName = window._multiInstanceMode.title;
            ws.send(JSON.stringify({
                type: 'bind-evdev',
                viewerId: viewerId,
                targetWindowName: targetName
            }));
        }
    }

    if (peerConnections[viewerId]) {
        log(`Hot-swapping WebRTC video track for Viewer ${viewerId}...`, 'ok');
        try { peerConnections[viewerId].close(); } catch (e) { }
        delete peerConnections[viewerId];
    }
    await sendOfferToViewer(viewerId);
}

// ── AUTOMATED HEADLESS BOOT (Arcade Worker) ───────────────────────────
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('auto') === '1') {
    let autoTitle = urlParams.get('title') || 'Arcade Game';
    const autoTunnel = urlParams.get('tunnel') || 'cloudflared';

    console.log(`[Headless] Initializing automated boot for: ${autoTitle}`);

    const isLinux = navigator.userAgent.includes('Linux') || navigator.platform.toLowerCase().includes('linux');
    if (isLinux) {
        console.log('[Headless] Auto-generating virtual audio sink...');
        fetch('/api/create-virtual-audio', { method: 'POST' }).catch(() => { });
    }

    setTimeout(() => {
        // Do not start any local tunnel when VPS SFU is configured —
        // the VPS connection is managed by connectVps() on WS open.
        if (_vpsConfig && _vpsConfig.vpsEnabled) {
            console.log('[Headless] VPS SFU active — skipping local tunnel boot.');
        } else if (autoTunnel === 'p2p') {
            console.log('[Headless] Starting P2P tunnel via auto boot...');
            proceedP2POnly();
        } else {
            fetch('/api/start-tunnel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ provider: autoTunnel, remember: true })
            }).catch(() => { });
        }

        fetch('/api/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tunnelProvider: autoTunnel, neverAsk: true })
        }).then(() => {
            fetch('/api/config').then(r => r.json()).then(cfg => {
                const normTitle = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                let target = (cfg.autoHosts || []).find(h => h.name === autoTitle)
                    || (cfg.autoHosts || []).find(h => normTitle(h.name) === normTitle(autoTitle));
                if (!target && cfg.autoHosts && cfg.autoHosts.length > 0 && !autoTitle) {
                    target = cfg.autoHosts[0];
                    autoTitle = target.name;
                    console.log(`[Headless] Target title not found, defaulting to: ${target.name}`);
                } else if (target) {
                    autoTitle = target.name;
                }

                document.getElementById('arcadeGameTitle').value = autoTitle;
                document.getElementById('arcadeMaxPlayers').value = target?.maxPlayers || "4";
                document.getElementById('arcadeRequirePin').checked = false;
                const fpsSel = document.getElementById('fpsSelect');
                if (fpsSel && cfg.targetFps) {
                    fpsSel.value = String(cfg.targetFps);
                }

                if (target && target.cmd) {
                    console.log(`[Headless] Launching game process: ${target.name || target.cmd}`);
                    fetch('/api/restart-game', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ presetId: target.id, presetName: target.name })
                    });
                }

                setTimeout(async () => {
                    if (window.electronAPI) {
                        try {
                            const sources = await window.electronAPI.getWindowSources();
                            let virtualScreen = sources.find(s => s.isScreen);
                            if (virtualScreen) {
                                console.log(`[Headless] Locked onto isolated virtual display: ${virtualScreen.id}`);
                                selectedSourceId = virtualScreen.id;
                            } else {
                                console.log('[Headless] No virtual display found, attempting fallback.');
                            }
                        } catch (e) {
                            console.log('[Headless] Failed to scan displays:', e);
                        }
                    }
                    startArcadeSession();
                }, 4000);
            });
        });
    }, 1500);
} else if (urlParams.get('companionHost') === '1') {
    console.log('[CompanionHost] Starting local capture for paired companion (no tunnel / no Arcade)...');
    setTimeout(async () => {
        try {
            if (typeof startCapture === 'function') await startCapture();
        } catch (e) {
            console.warn('[CompanionHost] Auto-capture failed:', e);
        }
    }, 600);
}
// ── GAMEPAD CALIBRATION SAVER ──
window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SAVE_CONTROLLER_CALIB') {
        const { hardwareId, map } = e.data;

        // Save to local storage for the browser viewer
        localStorage.setItem('nearsec_map_' + hardwareId, JSON.stringify(map));

        // If we are in Electron (Host), save it to the persistent config file
        if (window.electronAPI && window.electronAPI.saveSettings) {
            window.electronAPI.saveSettings({ [`calib_${hardwareId}`]: map });
            console.log('[Input] Saved calibration to disk for:', hardwareId);
        }
    }
});

// ── SYSTEM INFO POLL ─────────────────────────────────────────────────────────
async function fetchSysInfo() {
    try {
        const res = await fetch('/api/sysinfo');
        if (!res.ok) return;
        const data = await res.json();
        if (data.error) return;

        const cpuEl = document.getElementById('sysCpu');
        const ramEl = document.getElementById('sysRam');
        const netEl = document.getElementById('sysNet');

        if (cpuEl) cpuEl.textContent = `CPU: ${data.cpu}`;
        if (ramEl) ramEl.textContent = `RAM: ${data.ram}`;
        if (netEl) netEl.textContent = `NET: ${data.netTx} ↑ ${data.netRx} ↓`;
    } catch (e) { }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        setInterval(fetchSysInfo, 3000);
        fetchSysInfo();
        setTimeout(loadExpDevices, 500);
        setTimeout(_checkClientVersion, 1000);
        applyAppSettingsUI();
    });
} else {
    setInterval(fetchSysInfo, 3000);
    fetchSysInfo();
    setTimeout(loadExpDevices, 500);
    setTimeout(_checkClientVersion, 1000);
    applyAppSettingsUI();
}

// Initialize Host Mic Toggle State on page load
applyHostMicState();

// Initialize Global Mic Kill toggle state from persisted state
(function () {
    const track = document.getElementById('smTrackGlobalMicKill');
    if (track) {
        if (_globalMicKillActive) {
            track.classList.add('on');
        } else {
            track.classList.remove('on');
        }
    }
})();

let _discordStartTime = null;

function _updateDiscordRPC() {
    if (appSettings.tournamentMode) return;
    if (new URLSearchParams(window.location.search).get('companionHost') === '1') return;
    if (window._nsVerboseRpc) console.log('[DEBUG] _updateDiscordRPC called. streamActive:', typeof streamActive !== 'undefined' ? streamActive : 'undef', 'isArcade:', typeof isArcade !== 'undefined' ? isArcade : 'undef');
    if (!window.electronAPI || typeof window.electronAPI.discordSetActivity !== 'function') {
        if (window._nsVerboseRpc) console.log('[DEBUG] window.electronAPI.discordSetActivity is missing!');
        return;
    }

    if (!_discordStartTime) {
        _discordStartTime = Date.now();
    }

    const lang = (window.I18N && I18N.targetLang) ? I18N.targetLang : 'en';
    const supportedLogos = ['de', 'es', 'fr', 'ja', 'pt'];
    const imageKey = supportedLogos.includes(lang) ? `nearcade_logo_${lang}` : 'nearcade_logo';

    if (typeof isArcade !== 'undefined' && isArcade && typeof arcadeConfig !== 'undefined' && arcadeConfig.title) {
        const payload = {
            details: `Playing ${arcadeConfig.title}`,
            state: `Arcade Mode (${arcadeConfig.requirePin ? 'Private' : 'Public'})`,
            startTimestamp: _discordStartTime,
            largeImageKey: imageKey,
            largeImageText: 'Nearcade'
        };

        if (hostSessionId) payload.partyId = hostSessionId;
        if (typeof knownViewers !== 'undefined') {
            const max = parseInt(arcadeConfig.maxPlayers || 4);
            payload.partySize = Math.min(knownViewers.size + 1, Math.max(1, max));
            payload.partyMax = Math.max(1, max);
        }
        const secret = window._isP2P ? window._p2pCode : window._globalTunnelUrl;
        if (secret && secret !== 'none') payload.joinSecret = secret;

        if (window._nsVerboseRpc) console.log('[DEBUG] Sending Discord Arcade Activity:', payload);
        window.electronAPI.discordSetActivity(payload);
        return;
    }

    const secret = window._isP2P ? window._p2pCode : window._globalTunnelUrl;

    if (typeof streamActive !== 'undefined' && streamActive) {
        const payload = {
            details: 'Hosting a session',
            state: `${knownViewers.size} viewer(s) connected`,
            startTimestamp: _discordStartTime,
            largeImageKey: imageKey,
            largeImageText: 'Nearcade'
        };

        if (hostSessionId) payload.partyId = hostSessionId;
        if (typeof knownViewers !== 'undefined') {
            payload.partySize = knownViewers.size + 1;
            payload.partyMax = 10;
        }
        if (secret && secret !== 'none') payload.joinSecret = secret;

        if (window._nsVerboseRpc) console.log('[DEBUG] Sending Discord Private Activity:', payload);
        window.electronAPI.discordSetActivity(payload);
        return;
    }

    // Tunnel/P2P ready but not yet streaming — set a basic activity so
    // Discord "Invite to Play" works before the host starts capturing.
    if (secret && secret !== 'none') {
        const payload = {
            details: 'Session ready',
            state: 'Waiting to start stream',
            startTimestamp: _discordStartTime,
            largeImageKey: imageKey,
            largeImageText: 'Nearcade'
        };
        if (hostSessionId) payload.partyId = hostSessionId;
        payload.partySize = 1;
        payload.partyMax = 10;
        payload.joinSecret = secret;

        if (window._nsVerboseRpc) console.log('[DEBUG] Sending Discord Ready Activity:', payload);
        window.electronAPI.discordSetActivity(payload);
        return;
    }

    console.log('[DEBUG] Clearing Discord Activity');
    _discordStartTime = null;
    window.electronAPI.discordClear();
}

// ── Experimental Devices UI ──────────────────────────────────────────────────
function saveExpDevices() {
    const list = document.getElementById('expDeviceList');
    if (!list) return;
    const devices = [];
    list.querySelectorAll('[data-exp-val]').forEach(el => {
        const toggle = el.querySelector('.ctrl-toggle-track');
        const enabled = toggle ? toggle.classList.contains('on') : false;
        const val = el.dataset.expVal;

        const label = el.querySelector('.exp-status-label');
        if (label) {
            const isImplemented = val === 'tablet' || val === 'guitar' || val === 'eye' || val === 'hotas' || val === 'virtualmic' || val === 'webhid';
            if (!isImplemented) {
                label.innerHTML = '<span style="color:var(--muted2);">0 Users (Coming Soon)</span>';
            } else if (enabled) {
                label.innerHTML = '<span style="color:var(--green);">Status: Active</span>';
            } else {
                label.innerHTML = '<span style="color:var(--muted2);">Status: Inactive</span>';
            }
        }

        devices.push({
            val: val,
            text: el.dataset.expText,
            enabled: enabled
        });
    });
    localStorage.setItem('ns_exp_devices', JSON.stringify(devices));
    saveAppConfig({ expDevices: devices });

    // Update the global expDevices array so sendCtrlSettings picks it up
    expDevices = devices;

    const isVirtualMicActive = devices.some(d => d.val === 'virtualmic' && d.enabled);
    const micUI = document.getElementById('experimentalMicUI');
    if (micUI) {
        micUI.style.display = isVirtualMicActive ? 'block' : 'none';
        if (isVirtualMicActive) renderVMicUI();
    }

    // Broadcast the updated experimental devices list to connected viewers
    if (typeof sendCtrlSettings === 'function') {
        sendCtrlSettings();
    }
}

let vMicState = {
    mode: 'shared',
    sharedName: (navigator.platform.includes('Win') || navigator.appVersion.includes('Win')) ? 'CABLE Input' : 'NearcadeMic_Shared',
    splitNames: {},
    excludedViewers: {}
};

function vMicSetMode(mode) {
    vMicState.mode = mode;
    renderVMicUI();
}

function renderVMicUI() {
    const container = document.getElementById('vMicListContainer');
    if (!container) return;

    let html = '';
    const activeViewers = Object.keys(peerConnections);

    if (vMicState.mode === 'shared') {
        html += `
            <div style="background:rgba(255,255,255,0.03); border:1px solid var(--border2); padding:10px; border-radius:8px;">
                <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
                    <span style="font-size:11px; font-weight:bold; color:var(--text);">Shared Mic Name:</span>
                    <input type="text" class="form-input" style="padding:4px 8px; flex:1;" value="${vMicState.sharedName}" onchange="vMicState.sharedName=this.value;">
                </div>
                <div style="font-size:10px; color:var(--muted); margin-bottom:4px;">Allowed Viewers:</div>
                <div style="display:flex; flex-wrap:wrap; gap:6px;">
        `;
        if (activeViewers.length === 0) {
            html += `<span style="font-size:10px; color:var(--muted2);">No viewers connected.</span>`;
        }
        activeViewers.forEach(vid => {
            const isMuted = vMicState.excludedViewers[vid];
            html += `
                <label style="font-size:10px; display:flex; align-items:center; gap:4px; cursor:pointer; background:rgba(0,0,0,0.4); padding:2px 6px; border-radius:4px; border:1px solid var(--border);">
                    <input type="checkbox" ${!isMuted ? 'checked' : ''} onchange="vMicState.excludedViewers['${vid}'] = !this.checked; renderVMicUI();">
                    ${vid}
                </label>
            `;
        });
        html += `</div></div>`;
    } else {
        if (activeViewers.length === 0) {
            html += `<div style="text-align:center; font-size:11px; color:var(--muted); padding:12px;">No viewers connected.</div>`;
        }
        activeViewers.forEach(vid => {
            const isMuted = vMicState.excludedViewers[vid];
            const name = vMicState.splitNames[vid] || `NearcadeMic_${vid.substring(0, 6)}`;
            html += `
            <div style="background:rgba(255,255,255,0.03); border:1px solid var(--border2); padding:8px; border-radius:8px; display:flex; align-items:center; gap:8px;">
                <label style="display:flex; align-items:center; gap:4px; cursor:pointer; font-size:10px;" title="Route to virtual mic">
                    <input type="checkbox" ${!isMuted ? 'checked' : ''} onchange="vMicState.excludedViewers['${vid}'] = !this.checked; renderVMicUI();">
                </label>
                <span style="font-size:11px; font-weight:bold; color:var(--text); width:80px; overflow:hidden; text-overflow:ellipsis;">${vid}</span>
                <input type="text" class="pin-input" style="padding:4px 8px; font-size:11px; flex:1;" value="${name}" onchange="vMicState.splitNames['${vid}']=this.value;">
            </div>
            `;
        });
    }
    container.innerHTML = html;
}

function vMicSyncSinks() {
    log('Syncing Virtual Microphone configuration with OS...', 'ok');
    let sinks = [];
    if (vMicState.mode === 'shared') {
        sinks.push({ id: 'shared', desc: vMicState.sharedName });
    } else {
        Object.keys(peerConnections).forEach(vid => {
            if (!vMicState.excludedViewers[vid]) {
                const name = vMicState.splitNames[vid] || `NearcadeMic_${vid.substring(0, 6)}`;
                sinks.push({ id: vid, desc: name });
            }
        });
    }

    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'virtualmic', action: 'sync_sinks', sinks: sinks }));
    }

    // Give python sidecar 1.5s to create sinks via PulseAudio before routing
    setTimeout(() => vMicUpdateRouting(), 1500);
}

function vMicUpdateRouting() {
    log('Auto-routing viewer voices based on Virtual Mic settings...', 'ok');
    enumerateAudioDevicesSM();
    navigator.mediaDevices.enumerateDevices().then(devices => {
        let successCount = 0;
        Object.keys(peerConnections).forEach(vid => {
            const audioEl = document.getElementById('remote-audio-' + vid);
            if (!audioEl || typeof audioEl.setSinkId !== 'function') return;

            const defOut = selectedOutputDeviceId && selectedOutputDeviceId !== 'default' ? selectedOutputDeviceId : '';

            if (vMicState.excludedViewers[vid]) {
                audioEl.setSinkId(defOut).catch(e => { });
                return;
            }

            const targetDesc = vMicState.mode === 'shared' ? vMicState.sharedName : (vMicState.splitNames[vid] || `NearcadeMic_${vid.substring(0, 6)}`);
            const vMic = devices.find(d => d.kind === 'audiooutput' && d.label.includes(targetDesc));

            if (vMic) {
                audioEl.setSinkId(vMic.deviceId).catch(e => { });
                successCount++;
            } else {
                audioEl.setSinkId(defOut).catch(e => { });
            }
        });
        log(`Successfully mapped ${successCount} viewers to virtual microphones.`, 'ok');
    });
}

function loadExpDevices() {
    let devices = [];
    try {
        if (typeof appConfig !== 'undefined' && appConfig.expDevices) devices = appConfig.expDevices;
        else devices = JSON.parse(localStorage.getItem('ns_exp_devices') || '[]');
    } catch (e) { }

    if (!devices.some(d => d && d.val === 'webhid')) {
        devices.push({ val: 'webhid', text: 'Raw WebHID eSports (1000Hz)', enabled: true });
    }

    if (devices.length > 0) {
        const list = document.getElementById('expDeviceList');
        if (list) list.innerHTML = '';
        devices.forEach(d => addExpDevice(d.val, d.text, d.enabled));
    }

    // The Enable VR dashboard switch owns the VR module now; reconcile the
    // device entry on host load so the pipeline matches the switch.
    const vrEnabled = typeof appConfig !== 'undefined' && appConfig.vrEnabled === true;
    const hasVr = devices.some(d => d && d.val === 'vr');
    const list = document.getElementById('expDeviceList');
    if (vrEnabled && !hasVr) {
        addExpDevice('vr', 'VR Headsets (OpenVR)', true);
    } else if (!vrEnabled && hasVr && list) {
        const el = list.querySelector('[data-exp-val="vr"]');
        if (el) el.remove();
        saveExpDevices();
    }
}

function addExpDevice(inVal, inText, inEnabled = true) {
    let val, text, enabled = inEnabled;
    const sel = document.getElementById('expDeviceSelect');

    if (inVal && inText) {
        val = inVal;
        text = inText;
    } else {
        if (!sel) return;
        val = sel.value;
        text = sel.options[sel.selectedIndex].text;
    }

    const list = document.getElementById('expDeviceList');
    if (!list) return;
    if (list.innerText.includes('No experimental devices enabled')) {
        list.innerHTML = '';
    }

    // Check if already added
    if (list.querySelector(`[data-exp-val="${val}"]`)) return;

    const descMap = {
        'flight': 'Support for flight simulators.',
        'tablet': 'Support for drawing tablets (stylus pressure).',
        'webhid': '1000Hz polling rate for DualSense.',
        'guitar': 'Support for Guitar Hero / Rock Band guitars.',
        'hotas': 'Extended axis support for HOTAS setups.',
        'balance': 'Wii Balance Board support.',
        'eye': 'Head and eye tracking data passthrough.',
        'lightgun': 'Raw absolute mouse inputs for light guns.',
        'adaptive': 'Support for Xbox Adaptive Controllers.',
        'custom_hid': 'Raw HID passthrough to custom uinput driver.',
        'virtualmic': 'Routes viewer microphones to virtual Linux sinks.'
    };
    const desc = descMap[val] || 'Experimental hardware support.';

    const el = document.createElement('div');
    el.dataset.expVal = val;
    el.dataset.expText = text;
    el.style.cssText = "display:flex; align-items:center; justify-content:space-between; padding:10px; background:rgba(0,0,0,0.3); border:1px solid var(--border); border-radius:6px;";

    const toggleClass = enabled ? 'ctrl-toggle-track on' : 'ctrl-toggle-track';

    el.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:0;">
            <div class="${toggleClass}" onclick="this.classList.toggle('on'); saveExpDevices();" style="cursor:pointer; flex-shrink:0;">
                <div class="ctrl-toggle-thumb"></div>
            </div>
            <div style="flex:1; min-width:0; display:flex; flex-direction:column; justify-content:center;">
                <div style="font-size:11px; font-weight:600; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${text}</div>
                <div style="font-size:9px; color:var(--muted); margin-top:2px; line-height:1.4; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; text-overflow:ellipsis;">${desc}</div>
                <div class="exp-status-label" style="font-size:9px;"></div>
            </div>
        </div>
        <button onclick="this.parentElement.remove(); saveExpDevices(); if(document.getElementById('expDeviceList').children.length === 0) document.getElementById('expDeviceList').innerHTML='<div style=\\'text-align:center; color:var(--muted); font-size:11px; padding:20px;\\'>No experimental devices enabled.</div>';" class="close-modal" style="width:24px; height:24px; border:none; background:transparent; flex-shrink:0;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:14px; height:14px;">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
        </button>
    `;
    list.appendChild(el);
    saveExpDevices();
}

window._hostDelayEnabled = localStorage.getItem('ns_ctrl_hostDelay') !== 'false'; // Defaults to true
window.toggleHostDelay = function (enabled) {
    window._hostDelayEnabled = enabled;
    localStorage.setItem('ns_ctrl_hostDelay', enabled ? 'true' : 'false');
    if (window.ws && window.ws.readyState === 1) {
        window.ws.send(JSON.stringify({ type: 'host_delay', enabled: enabled, delayMs: 0 }));
    }
    if (currentStream) {
        if (enabled) _startHostDelayLoop(); else _stopHostDelayLoop();
    }
};

// Sync UI on load
document.addEventListener('DOMContentLoaded', () => {
    const hdToggle = document.getElementById('hostDelayToggle');
    if (hdToggle) hdToggle.checked = window._hostDelayEnabled;
    const hdTrack = document.getElementById('ctrlTrackHostDelay');
    if (hdTrack) hdTrack.classList.toggle('on', window._hostDelayEnabled);
    const hdWarn = document.getElementById('ctrlWarnHostDelay');
    if (hdWarn) hdWarn.style.display = window._hostDelayEnabled ? 'block' : 'none';
    // Sync backend state on load — the backend only starts when enabled:true is sent,
    // and on fresh load no toggle message is sent (only DOMContentLoaded syncs UI).
    if (window._hostDelayEnabled && window.ws && window.ws.readyState === 1) {
        window.ws.send(JSON.stringify({ type: 'host_delay', enabled: true, delayMs: 0 }));
    }
});

// ── FRIEND INVITE BUTTON GATING ──
// The invite-a-friend button only shows when the friend list setting is on
// (persisted in friends.json and mirrored into the main config). All three
// host pages share this id via host.js.
document.addEventListener('DOMContentLoaded', () => {
    fetch('/api/config').then(r => r.json()).then(cfg => {
        if (cfg && cfg.friendsEnabled === false) {
            document.querySelectorAll('#btnInviteFriend').forEach(b => { b.style.display = 'none'; });
        }
    }).catch(() => { });
});

// ── PREVENT ACCIDENTAL RELOADS ──
// Protects the host session from accidental Ctrl+R / F5 / Tab closes
window.addEventListener('keydown', (e) => {
    // Intercept Ctrl+R, Cmd+R, and F5
    if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') || e.key === 'F5') {
        if ((typeof _vpsConfig !== 'undefined' && _vpsConfig && _vpsConfig.vpsEnabled) || (typeof ws !== 'undefined' && ws && ws.readyState === 1)) {
            e.preventDefault();
            const sessionType = (typeof arcadePingInterval !== 'undefined' && arcadePingInterval) ? "Arcade" :
                ((typeof _vpsConfig !== 'undefined' && _vpsConfig && _vpsConfig.vpsEnabled) ? "VPS" : "Local");

            if (confirm(`You are currently hosting an active ${sessionType} session.\n\nReloading the page will drop all viewers and terminate the broadcast.\n\nAre you sure you want to reload?`)) {
                location.reload();
            }
        }
    }
});

// ── BRAND LOGO VR TOGGLE ──
document.addEventListener('DOMContentLoaded', async () => {
    const logo = document.querySelector('.rail-logo img') || document.querySelector('img[alt="Nearcade"][src*="NearcadeLogo"]');
    
    if (logo) {
        logo.style.cursor = 'pointer';
        logo.title = 'Toggle 3D Logo';
        
        window.toggleBrandLogo = async function() {
            const isCurrently3D = logo.src.includes('NearcadeIcon3D');
            const newOverride = isCurrently3D ? '2d' : '3d';
            if (typeof saveAppConfig === 'function') {
               await saveAppConfig({ overrideLogo: newOverride });
            }
            logo.src = (newOverride === '3d') ? '/assets/NearcadeIcon3D.png' : '/assets/NearcadeLogo.png';
        };
        logo.onclick = window.toggleBrandLogo;
        
        if (typeof loadAppConfig === 'function') {
            const cfg = await loadAppConfig();
            if (cfg) {
                if (cfg.tray !== undefined) appSettings.tray = cfg.tray;
                if (cfg.alwaysOnTop !== undefined) appSettings.alwaysOnTop = cfg.alwaysOnTop;
                if (cfg.hidePreviewOnStart !== undefined) appSettings.hidePreviewOnStart = cfg.hidePreviewOnStart;
                if (cfg.captureMic !== undefined) appSettings.captureMic = cfg.captureMic;
                if (cfg.tournamentMode !== undefined) appSettings.tournamentMode = cfg.tournamentMode;
                if (cfg.richAudio !== undefined) appSettings.richAudio = cfg.richAudio;
                if (cfg.vcOverlayPreview !== undefined) appSettings.vcOverlayPreview = cfg.vcOverlayPreview;
                if (cfg.vrMode !== undefined) appSettings.vrMode = cfg.vrMode;
                applyAppSettingsUI();
            }
            let use3D = !!cfg.vrMode;
            if (cfg.overrideLogo === '3d') use3D = true;
            if (cfg.overrideLogo === '2d') use3D = false;
            logo.src = use3D ? '/assets/NearcadeIcon3D.png' : '/assets/NearcadeLogo.png';
        }
    }
    
    // Populate Arcade Game Titles datalist
    fetch('/api/game-profiles').then(r => r.json()).then(titles => {
        const dl = document.getElementById('arcadeGameTitles');
        if (dl && Array.isArray(titles)) {
            titles.forEach(t => {
                const opt = document.createElement('option');
                opt.value = t;
                dl.appendChild(opt);
            });
        }
    }).catch(e => console.error('[host] failed to load game profiles:', e));
});

// ── Screen Sleep Prevention (WakeLock API) ────────────────────────────────────
let _hostWakeLock = null;
async function acquireHostWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
        _hostWakeLock = await navigator.wakeLock.request('screen');
        _hostWakeLock.addEventListener('release', () => {
            if (document.visibilityState === 'visible') acquireHostWakeLock();
        });
    } catch (err) {}
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') acquireHostWakeLock();
});
acquireHostWakeLock();
