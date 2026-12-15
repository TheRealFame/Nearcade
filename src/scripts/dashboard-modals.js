// ── Companion Device Pairing ──────────────────────────────────────────
function isHostCompanionRole() {
  if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) {
    return false;
  }
  return navigator.userAgent.includes('Nearcade/') || !!window.electronAPI;
}

function isBothPairAuthEnabled() {
  return localStorage.getItem('ns_adv_both_pair_auth') === '1';
}

window.toggleBothPairAuth = function () {
  const next = !isBothPairAuthEnabled();
  localStorage.setItem('ns_adv_both_pair_auth', next ? '1' : '0');
  syncCompanionRoleUI();
};

window.syncCompanionRoleUI = function () {
  const isHost = isHostCompanionRole();
  const both = isBothPairAuthEnabled();

  const track = document.getElementById('settingTrackBothPairAuth');
  if (track) track.classList.toggle('on', both);

  const label = document.getElementById('companionDockLabel');
  const btn = document.getElementById('pairNewDeviceBtn');
  if (label) {
    label.textContent = isHost ? 'Authorize Companion Device' : 'Pair with Host';
  }
  if (btn) {
    btn.title = isHost ? 'Authorize Companion Device' : 'Pair with Host';
  }

  const sidebarLinkBtn = document.getElementById('sidebarMobileLinkBtn');
  if (sidebarLinkBtn) {
    // Only show the extra sidebar link button when "Allow Both Pair & Authorize" is enabled
    sidebarLinkBtn.style.display = both ? '' : 'none';
  }

  const companionDisplayTab = document.getElementById('tab-companion-display');
  if (companionDisplayTab) {
    const isPaired = !!localStorage.getItem('ns_device_token');
    companionDisplayTab.style.display = (isPaired && (!isHost || both)) ? '' : 'none';
  }
};

window.openCompanionPrimaryModal = function (forceMode) {
  const isHost = isHostCompanionRole();
  const both = isBothPairAuthEnabled();
  const mode = forceMode || (isHost ? 'auth' : 'pair');

  if (mode === 'auth' && (isHost || both)) {
    document.getElementById('mobileAuthModal')?.classList.remove('gone');
    document.getElementById('mobileAuthModal')?.classList.add('open');
    startCompanionPairingAuth();
  } else {
    document.getElementById('mobileLinkModal')?.classList.remove('gone');
    document.getElementById('mobileLinkModal')?.classList.add('open');
    startCompanionPairingGen();
  }
};

let _companionPairPollTimer = null;

function _getCompanionHostBase() {
  if (isHostCompanionRole()) return '';
  if (window._usbCompanionActive) return 'http://127.0.0.1:3000';
  return (localStorage.getItem('ns_companion_host_url') || 'http://127.0.0.1:3000').replace(/\/+$/, '');
}

async function resolveCompanionHostBase() {
  if (isHostCompanionRole()) return '';
  const usbBase = 'http://127.0.0.1:3000';
  try {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), 500) : null;
    const res = await fetch(`${usbBase}/api/status`, { cache: 'no-store', signal: ac ? ac.signal : undefined });
    if (t) clearTimeout(t);
    if (res && res.ok) {
      window._usbCompanionActive = true;
      return usbBase;
    }
  } catch (_) { }
  window._usbCompanionActive = false;
  return _getCompanionHostBase();
}

async function startCompanionPairingGen() {
  const el = document.getElementById('companionPinDisplayGen');
  const label = document.getElementById('companionPinLabelGen');
  const timer = document.getElementById('companionPinTimerGen');
  const box = document.getElementById('companionPairingBoxGen');

  if (!el || !label || !timer || !box) return;
  if (_companionPairPollTimer) {
    clearInterval(_companionPairPollTimer);
    _companionPairPollTimer = null;
  }

  el.style.fontSize = '36px';
  el.style.letterSpacing = '6px';
  label.innerText = 'Pairing PIN';
  box.style.borderColor = 'var(--accent)';

  let activePin = Math.floor(100000 + Math.random() * 900000).toString();
  if (isHostCompanionRole()) {
    el.innerText = '......';
    try {
      const res = await fetch('/api/companions/pair/start', { method: 'POST' });
      const data = await res.json();
      if (data && data.ok && data.pin) activePin = data.pin;
    } catch (_) { }
  }
  el.innerText = activePin;

  if (!isHostCompanionRole()) {
    const hostBase = _getCompanionHostBase();
    _companionPairPollTimer = setInterval(async () => {
      const modal = document.getElementById('mobileLinkModal');
      if (!modal || modal.classList.contains('gone')) {
        clearInterval(_companionPairPollTimer);
        _companionPairPollTimer = null;
        return;
      }
      try {
        const res = await fetch(`${hostBase}/api/companions/pair/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pin: activePin,
            deviceName: navigator.userAgent.includes('Android') ? 'Android Tablet' : 'Companion Device'
          })
        });
        const data = await res.json();
        if (data && data.ok && data.deviceToken) {
          clearInterval(_companionPairPollTimer);
          _companionPairPollTimer = null;
          localStorage.setItem('ns_device_token', data.deviceToken);
          localStorage.setItem('ns_device_id', data.deviceId || '');
          modal.classList.add('gone');
          modal.classList.remove('open');
          syncCompanionRoleUI();
          if (typeof switchTab === 'function') switchTab('companion-display');
          if (window.showError) window.showError('Paired with Host!', 'green');
        }
      } catch (_) { /* host not reachable yet or PIN not authorized yet */ }
    }, 2000);
  }

  timer.style.display = 'block';
  timer.style.animation = 'none';
  void timer.offsetWidth;
  timer.style.animation = 'pinTimerGen 60s linear forwards';

  timer.onanimationend = () => {
    const modal = document.getElementById('mobileLinkModal');
    if (modal && !modal.classList.contains('gone')) {
      startCompanionPairingGen();
    }
  };
}

function startCompanionPairingAuth() {
  const input = document.getElementById('companionPinInputAuth');
  if (input) {
    input.value = '';
    setTimeout(() => input.focus(), 100);
  }
}

async function pairCompanionDevice() {
  const pin = (document.getElementById('companionPinInputAuth')?.value || '').trim();
  if (!pin || pin.length !== 6) {
    if (window.showError) window.showError('Please enter a valid 6-digit PIN', 'yellow');
    return;
  }
  try {
    const endpoint = isHostCompanionRole() ? '/api/companions/authorize' : `${_getCompanionHostBase()}/api/companions/pair/complete`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, deviceName: navigator.userAgent.includes('Android') ? 'Android Tablet' : 'Companion Device' })
    });
    const data = await res.json();
    if (!data || !data.ok) {
      if (window.showError) window.showError((data && data.error) || 'Pairing failed', 'red');
      return;
    }
    if (data.deviceToken) {
      localStorage.setItem('ns_device_token', data.deviceToken);
      localStorage.setItem('ns_device_id', data.deviceId || '');
    }
    if (window.renderCompanionDevices) await window.renderCompanionDevices();
    document.getElementById('mobileAuthModal')?.classList.add('gone');
    document.getElementById('mobileAuthModal')?.classList.remove('open');
    if (isHostCompanionRole() && window.showError) {
      window.showError('Device PIN authorized! Waiting for companion to complete handshake...', 'green');
      setTimeout(() => { if (window.renderCompanionDevices) window.renderCompanionDevices(); }, 2500);
    }
  } catch (e) {
    if (window.showError) window.showError('Pairing request failed: ' + e.message, 'red');
  }
}

let _companionDockRefreshTimer = null;

function _getDockSvgIcon(kind) {
  if (kind === 'desktop') {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>';
  }
  if (kind === 'tv') {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"></rect><polyline points="17 2 12 7 7 2"></polyline></svg>';
  }
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);"><rect x="4" y="2" width="16" height="20" rx="2" ry="2"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg>';
}

function _makeDockBubbleHtml({ title, iconKind, dotColor, onClick }) {
  const safeTitle = String(title || '').replace(/"/g, '&quot;');
  return `<div title="${safeTitle}" onclick="${onClick}" style="position: relative; width: 40px; height: 40px; border-radius: 50%; background: var(--surface-hover); border: 2px solid var(--border); display: flex; justify-content: center; align-items: center; cursor: pointer; transition: all 0.2s; flex-shrink: 0;" onmouseover="this.style.borderColor='var(--accent)'" onmouseout="this.style.borderColor='var(--border)'">
      ${_getDockSvgIcon(iconKind)}
      <div style="position: absolute; bottom: 0; right: 0; width: 10px; height: 10px; background: ${dotColor}; border-radius: 50%; border: 2px solid var(--surface);"></div>
    </div>`;
}

window.renderCompanionDevices = async function () {
  const list = document.getElementById('companionDevicesList');
  const modalLists = [document.getElementById('pairedDevicesListModalAuth'), document.getElementById('pairedDevicesListModalGen')];

  if (!isHostCompanionRole()) {
    const token = localStorage.getItem('ns_device_token');
    if (!token) {
      if (list) list.innerHTML = '<span class="companion-empty-hint" style="font-size: 11px; color: var(--muted); font-style: italic;">No devices paired</span>';
      modalLists.forEach((l) => {
        if (l) l.innerHTML = `<div style="padding: 8px; background: rgba(0,0,0,0.2); border-radius: 6px; text-align: center; font-style: italic;">No companion devices currently paired.</div>`;
      });
      return;
    }

    const base = await resolveCompanionHostBase();
    let hostOnline = false;
    let sessionData = null;
    try {
      const res = await fetch(`${base}/api/companions/session`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      const data = await res.json();
      if (data && data.ok) {
        hostOnline = true;
        sessionData = data;
      }
    } catch (_) { /* host offline or unreachable */ }

    const lastMode = localStorage.getItem('ns_companion_last_mode') || 'main';
    const modeLabel = lastMode === 'virtual' ? 'Virtual Display' : 'Main Monitor';
    const hostDot = hostOnline ? '#34d399' : '#6b7280';

    if (list) {
      list.innerHTML = _makeDockBubbleHtml({
        title: hostOnline ? `Host PC Online • Click to connect (${modeLabel})` : 'Host PC Offline',
        iconKind: 'desktop',
        dotColor: hostDot,
        onClick: hostOnline ? 'connectCompanionShortcut()' : "switchTab('companion-display')"
      });
    }

    const displays = (sessionData && Array.isArray(sessionData.displays)) ? sessionData.displays : (sessionData && sessionData.boundDisplay ? [sessionData.boundDisplay] : []);
    const hasActiveVd = displays.some((d) => d && d.active);
    const modalHtml = `<div style="background: var(--surface-hover); padding: 8px 12px; border-radius: 6px; font-size: 11px; display: flex; justify-content: space-between; align-items: center; border: 1px solid var(--border); margin-bottom: 8px;">
       <div>
         <div style="font-weight: bold; color: #fff;">Host PC (${hostOnline ? 'Online' : 'Offline'})</div>
         <div style="color: var(--muted); margin-top: 2px;">${hasActiveVd ? 'Virtual Display Active' : 'Main Monitor & Virtual Display Ready'}</div>
       </div>
       <button onclick="if(typeof unpairFromHost==='function') unpairFromHost();" style="background: none; border: none; color: var(--danger); cursor: pointer; padding: 4px;">Unpair</button>
    </div>`;
    modalLists.forEach((l) => {
      if (l) l.innerHTML = modalHtml;
    });
    return;
  }

  let devices = [];
  try {
    const compRes = await fetch('/api/companions/list');
    const compData = await compRes.json();
    if (compData && compData.ok && Array.isArray(compData.companions)) {
      devices = compData.companions;
    }
  } catch (_) { /* ignore on viewer */ }

  let modalHtml = '';
  let bubbleHtml = '';

  devices.forEach((d) => {
    const safeName = String(d.name || 'Companion Device').replace(/</g, '&lt;');
    const safeId = String(d.deviceId || '').replace(/'/g, '');
    const isRecentlySeen = d.lastSeen && (Date.now() - d.lastSeen < 15000);
    modalHtml += `<div style="background: var(--surface-hover); padding: 8px 12px; border-radius: 6px; font-size: 11px; display: flex; justify-content: space-between; align-items: center; border: 1px solid var(--border); margin-bottom: 8px;">
       <div>
         <div style="font-weight: bold; color: #fff;">${safeName}</div>
         <div style="color: var(--muted); margin-top: 2px;">Paired: ${new Date(d.pairedAt || Date.now()).toLocaleDateString()}${d.boundDisplayId ? ' • Bound' : ''}</div>
       </div>
       <button onclick="unpairCompanion('${safeId}')" style="background: none; border: none; color: var(--danger); cursor: pointer; padding: 4px;">Unpair</button>
    </div>`;

    bubbleHtml += _makeDockBubbleHtml({
      title: `${safeName}${isRecentlySeen ? ' (Online)' : ' (Offline)'}`,
      iconKind: 'tablet',
      dotColor: isRecentlySeen ? '#34d399' : '#6b7280',
      onClick: "switchTab('virtualdisplay')"
    });
  });

  if (list) {
    list.innerHTML = bubbleHtml || '<span class="companion-empty-hint" style="font-size: 11px; color: var(--muted); font-style: italic;">No devices paired</span>';
  }
  modalLists.forEach((l) => {
    if (l) {
      l.innerHTML = devices.length === 0
        ? `<div style="padding: 8px; background: rgba(0,0,0,0.2); border-radius: 6px; text-align: center; font-style: italic;">No companion devices currently paired.</div>`
        : modalHtml;
    }
  });
};

window.joinCompanion = function () {
  switchTab(isHostCompanionRole() ? 'virtualdisplay' : 'companion-display');
};

window.unpairCompanion = async function (deviceId) {
  try {
    await fetch(`/api/companions/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    if (window.renderCompanionDevices) await window.renderCompanionDevices();
    if (typeof loadVirtualDisplaysTab === 'function') await loadVirtualDisplaysTab();
  } catch (_) { }
};

document.addEventListener('DOMContentLoaded', () => {
  if (window.syncCompanionRoleUI) window.syncCompanionRoleUI();
  if (window.renderCompanionDevices) window.renderCompanionDevices();
  if (!_companionDockRefreshTimer) {
    _companionDockRefreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && window.renderCompanionDevices) {
        window.renderCompanionDevices();
      }
    }, 4000);
  }
});

// ── UI Version & About Modal ──────────────────────────────────────────
function toggleUIVersion() {
  const current = localStorage.getItem('ns_ui_version') || 'new';
  const next = current === 'new' ? 'old' : 'new';
  localStorage.setItem('ns_ui_version', next);
  alert(`Host UI set to: ${next.toUpperCase()} version. This will apply next time you launch a Host session.`);
}

function openAbout() {
  const modal = document.getElementById('aboutModal');
  if (modal) modal.style.display = 'flex';
}

function closeAbout() {
  const modal = document.getElementById('aboutModal');
  if (modal) modal.style.display = 'none';
}

function switchAboutTab(tabId, btnEl) {
  document.querySelectorAll('.ns-about-tab').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.ns-about-section').forEach(el => el.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
  const target = document.getElementById('about-tab-' + tabId);
  if (target) target.classList.add('active');
}

// ── Documentation Viewer ───────────────────────────────────────────
function openDocs() {
  const modal = document.getElementById('docsModal');
  if (modal) modal.style.display = 'flex';
  loadDoc('GETTING_STARTED.md');
}

function closeDocs() {
  const modal = document.getElementById('docsModal');
  if (modal) modal.style.display = 'none';
}

function parseMarkdown(raw) {
  return raw
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/```[\s\S]*?```/g, m => {
      const inner = m.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
      return `<pre style="background:rgba(0,0,0,0.4);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:10px 14px;overflow-x:auto;font-size:11px;line-height:1.6;margin:8px 0;">${inner}</pre>`;
    })
    .replace(/^# (.+)$/gm, '<h2 style="color:var(--accent);font-size:16px;font-weight:700;margin:16px 0 6px;border-bottom:1px solid rgba(255,255,255,0.08);padding-bottom:6px;">$1</h2>')
    .replace(/^## (.+)$/gm, '<h3 style="color:var(--text);font-size:13px;font-weight:600;margin:12px 0 4px;">$1</h3>')
    .replace(/^### (.+)$/gm, '<h4 style="color:var(--muted);font-size:11px;font-weight:600;margin:10px 0 3px;text-transform:uppercase;letter-spacing:.08em;">$1</h4>')
    .replace(/`([^`\n]+)`/g, '<code style="background:rgba(255,255,255,0.08);padding:1px 5px;border-radius:4px;font-size:11px;font-family:monospace;">$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/^---+$/gm, '<hr style="border:none;border-top:1px solid rgba(255,255,255,0.08);margin:12px 0;">')
    .replace(/^[-*] (.+)$/gm, '<li style="margin:3px 0 3px 16px;color:var(--muted);">$1</li>')
    .replace(/\n/g, '<br>');
}

async function loadDoc(filename) {
  const contentDiv = document.getElementById('docContent');
  if (!contentDiv) return;
  contentDiv.innerHTML = '<span style="color:var(--muted)">Loading...</span>';

  const port = new URLSearchParams(window.location.search).get('port') || '3000';
  const targetLang = (typeof I18N !== 'undefined' && I18N.targetLang) || 'en';
  const candidates = targetLang !== 'en'
    ? [`${targetLang}/${filename}`, filename]
    : [filename];

  try {
    let raw = null, used = null;
    if (window.electronAPI && window.electronAPI.readDoc) {
      for (const cand of candidates) {
        try { raw = await window.electronAPI.readDoc(cand); used = cand; break; } catch (_) { }
      }
      if (raw === null) throw new Error('Not found');
    } else {
      for (const cand of candidates) {
        const url = `http://localhost:${port}/docs/${cand}`;
        const res = await fetch(url);
        if (res.ok) { raw = await res.text(); used = cand; break; }
      }
      if (raw === null) throw new Error('Not found');
    }

    const html = parseMarkdown(raw);
    contentDiv.innerHTML = `<div style="line-height:1.7;font-size:13px;color:var(--muted);">${html}</div>`;
  } catch (e) {
    const safeFile = String(filename || '').replace(/[^a-zA-Z0-9_\-\.]/g, '');
    const safePort = String(port || '3000').replace(/[^0-9]/g, '');
    const url = `http://localhost:${safePort}/docs/${safeFile}`;
    contentDiv.textContent = '';
    const dangerSpan = document.createElement('span');
    dangerSpan.style.color = 'var(--danger)';
    dangerSpan.appendChild(document.createTextNode('Could not load '));
    const strong = document.createElement('strong');
    strong.textContent = safeFile;
    dangerSpan.appendChild(strong);
    dangerSpan.appendChild(document.createTextNode(' from '));
    const code = document.createElement('code');
    code.style.fontSize = '11px';
    code.textContent = url;
    dangerSpan.appendChild(code);
    dangerSpan.appendChild(document.createElement('br'));
    dangerSpan.appendChild(document.createElement('br'));
    const mutedSpan = document.createElement('span');
    mutedSpan.style.color = 'var(--muted)';
    mutedSpan.style.fontSize = '11px';
    mutedSpan.textContent = `Error: ${e.message}`;
    dangerSpan.appendChild(mutedSpan);
    contentDiv.appendChild(dangerSpan);
  }
}

// ── Splash Screen & Error Listener ──────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const splash = document.getElementById('ns-splash-screen');
  if (splash && sessionStorage.getItem('splashPlayed') !== 'true') {
    sessionStorage.setItem('splashPlayed', 'true');
    setTimeout(() => {
      splash.classList.add('fading-out');
      splash.style.opacity = '0';
      setTimeout(() => splash.style.display = 'none', 200);
    }, 200);
  }

  if (window.electronAPI && window.electronAPI.onAppError) {
    window.electronAPI.onAppError((msg, severity) => {
      if (window.showError) window.showError(msg, severity);
    });
  }
});

// ── Games Launcher Overlay ──────────────────────────────────────────
(function initGamesLauncher() {
  window.openGamesOverlay = function () {
    const overlay = document.getElementById('gamesOverlay');
    if (!overlay) return;
    if (overlay.classList.contains('open')) {
      closeGamesOverlay();
      return;
    }
    const panel = overlay.querySelector('.go-panel');
    if (panel && !panel.querySelector('iframe')) {
      const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || 'c084fc';
      panel.innerHTML = '<iframe src="/games-picker.html?accent=' + encodeURIComponent(accent) + '"></iframe>';
    }
    overlay.classList.add('open');
  };

  window.closeGamesOverlay = function () {
    const overlay = document.getElementById('gamesOverlay');
    if (overlay) overlay.classList.remove('open');
  };

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeGamesOverlay();
  });

  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'close-games') {
      closeGamesOverlay();
      return;
    }
    if (e.data && e.data.type === 'launch-game') {
      const overlay = document.getElementById('gamesOverlay');
      if (!overlay) return;
      const panel = overlay.querySelector('.go-panel');
      if (panel) {
        panel.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;height:100%;color:var(--muted);font-size:13px;">Launching ' + (e.data.name || '').replace(/[<>"&]/g, '') + '...</div>';
      }
      sessionStorage.setItem('ns_launch_game', JSON.stringify({
        launcher: e.data.launcher,
        gameId: e.data.gameId,
        name: (e.data.name || '').replace(/[<>"&]/g, '')
      }));
      fetch('/api/launch-game', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ launcher: e.data.launcher, gameId: e.data.gameId })
      }).then(() => {
        window.location.href = '/host?launch=1';
      }).catch(() => {
        window.location.href = '/host?launch=1';
      });
    }
  });
})();
