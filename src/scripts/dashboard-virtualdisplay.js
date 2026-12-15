'use strict';

let _vdCache = { displays: [], companions: [] };
let _vdEditingId = null;

async function loadVdSetupStatus() {
  const card = document.getElementById('vdLowLatencySetupCard');
  const txt = document.getElementById('vdSetupStatusText');
  const btn = document.getElementById('vdSetupBtn');
  if (!card || !txt) return;
  try {
    const res = await fetch('/api/virtual-displays/setup-status');
    const st = await res.json();
    if (!st || !st.supported) {
      card.style.display = 'none';
      return;
    }
    card.style.display = '';
    const badges = [
      `vkms: ${st.vkmsLoaded ? 'OK' : 'Missing'}`,
      `DRM cap: ${st.drmCap ? 'OK' : 'Missing'}`,
      `USB udev: ${st.udevRule ? 'OK' : 'Missing'}`
    ];
    txt.textContent = st.ready
      ? `Ready (${badges.join(' • ')})`
      : `Setup required (${badges.join(' • ')})`;
    txt.style.color = st.ready ? '#34d399' : '#fbbf24';
    if (btn) btn.textContent = st.ready ? 'Re-run Setup' : 'Setup Low-Latency Capture & USB';
  } catch (_) {}
}

async function runVirtualDisplayLowLatencySetup() {
  const btn = document.getElementById('vdSetupBtn');
  const txt = document.getElementById('vdSetupStatusText');
  if (btn) { btn.disabled = true; btn.textContent = 'Running setup...'; }
  try {
    const res = await fetch('/api/virtual-displays/setup-vkms', { method: 'POST' });
    const data = await res.json();
    if (!data || !data.ok) {
      const msg = (data && (data.stderr || data.error)) || 'Setup failed or canceled';
      if (window.showError) window.showError(msg, 'red');
      if (txt) txt.textContent = msg;
    } else if (window.showError) {
      window.showError('Low-latency virtual display & USB udev setup complete!', 'green');
    }
  } catch (e) {
    if (window.showError) window.showError(e.message || 'Setup failed', 'red');
  } finally {
    if (btn) btn.disabled = false;
    await loadVdSetupStatus();
  }
}

async function loadVirtualDisplaysTab() {
  loadVdSetupStatus();
  try {
    const [dispRes, compRes] = await Promise.all([
      fetch('/api/virtual-displays'),
      fetch('/api/companions/list')
    ]);
    const dispData = await dispRes.json();
    const compData = await compRes.json();
    _vdCache.displays = (dispData && dispData.ok && Array.isArray(dispData.displays)) ? dispData.displays : [];
    _vdCache.companions = (compData && compData.ok && Array.isArray(compData.companions)) ? compData.companions : [];
    renderVirtualDisplaysList();
  } catch (e) {
    console.warn('[VirtualDisplay] Failed to load tab data:', e);
  }
}

function renderVirtualDisplaysList() {
  const container = document.getElementById('virtualDisplaysList');
  if (!container) return;

  if (_vdCache.displays.length === 0) {
    container.innerHTML = `<div style="padding: 16px; background: rgba(0,0,0,0.2); border-radius: 8px; color: var(--muted); text-align: center; font-size: 13px;">No virtual displays created yet. Create one above to extend your desktop to a paired device.</div>`;
    return;
  }

  let html = '';
  for (const d of _vdCache.displays) {
    const safeName = String(d.name || '').replace(/</g, '&lt;');
    const statusColor = d.active ? '#34d399' : '#9ca3af';
    const statusText = d.active ? 'Active' : 'Stopped';
    const optionsHtml = [
      `<option value="">-- Unbound --</option>`,
      ..._vdCache.companions.map((c) => {
        const selected = d.boundDeviceId === c.deviceId ? 'selected' : '';
        return `<option value="${c.deviceId}" ${selected}>${String(c.name || c.deviceId).replace(/</g, '&lt;')}</option>`;
      })
    ].join('');

    html += `
      <div style="background: var(--surface, #1b1a22); border: 1px solid var(--border, #2a2833); border-radius: 10px; padding: 14px 16px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;">
        <div>
          <div style="display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; color: #fff;">
            <span>${safeName}</span>
            <span style="font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(255,255,255,0.06); color: ${statusColor}; border: 1px solid ${statusColor};">${statusText}</span>
            ${d.loopbackOnly ? '<span style="font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(96,165,250,0.12); color: #60a5fa;">127.0.0.1 USB Only</span>' : ''}
          </div>
          <div style="font-size: 12px; color: var(--muted, #888); margin-top: 4px;">
            ${d.width}x${d.height} @ ${d.fps}Hz • Position: ${d.position} • Input: ${d.allowInput ? 'Enabled' : 'View-only'}
          </div>
        </div>
        <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center;">
          <select onchange="bindVirtualDisplay('${d.id}', this.value)" style="background: #211f28; color: #fff; border: 1px solid var(--border, #2a2833); border-radius: 6px; padding: 6px 8px; font-size: 12px;">
            ${optionsHtml}
          </select>
          <button onclick="editVirtualDisplay('${d.id}')" style="background: rgba(255,255,255,0.08); color: #fff; border: 1px solid var(--border, #2a2833); border-radius: 6px; padding: 6px 10px; font-size: 12px; cursor: pointer;">Edit</button>
          ${d.active
            ? `<button onclick="stopVirtualDisplay('${d.id}')" style="background: #374151; color: #fff; border: none; border-radius: 6px; padding: 6px 12px; font-size: 12px; cursor: pointer;">Stop</button>`
            : `<button onclick="startVirtualDisplay('${d.id}')" style="background: var(--accent, #34d399); color: #000; font-weight: 700; border: none; border-radius: 6px; padding: 6px 12px; font-size: 12px; cursor: pointer;">Start</button>`
          }
          <button onclick="deleteVirtualDisplay('${d.id}')" style="background: rgba(239,68,68,0.15); color: #f87171; border: 1px solid rgba(239,68,68,0.3); border-radius: 6px; padding: 6px 10px; font-size: 12px; cursor: pointer;">Delete</button>
        </div>
        ${_vdEditingId === d.id ? `
        <div style="width: 100%; border-top: 1px solid var(--border, #2a2833); padding-top: 12px; margin-top: 4px; display: flex; flex-direction: column; gap: 10px;">
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px;">
            <input type="text" id="vdEditName_${d.id}" value="${safeName}" placeholder="Name" style="background:#211f28; border:1px solid var(--border,#2a2833); border-radius:6px; padding:6px 8px; color:#fff; font-size:12px;">
            <input type="number" id="vdEditWidth_${d.id}" value="${d.width}" placeholder="Width" style="background:#211f28; border:1px solid var(--border,#2a2833); border-radius:6px; padding:6px 8px; color:#fff; font-size:12px;">
            <input type="number" id="vdEditHeight_${d.id}" value="${d.height}" placeholder="Height" style="background:#211f28; border:1px solid var(--border,#2a2833); border-radius:6px; padding:6px 8px; color:#fff; font-size:12px;">
            <input type="number" id="vdEditFps_${d.id}" value="${d.fps}" placeholder="FPS" style="background:#211f28; border:1px solid var(--border,#2a2833); border-radius:6px; padding:6px 8px; color:#fff; font-size:12px;">
            <select id="vdEditPos_${d.id}" style="background:#211f28; border:1px solid var(--border,#2a2833); border-radius:6px; padding:6px 8px; color:#fff; font-size:12px;">
              <option value="right" ${d.position === 'right' ? 'selected' : ''}>Right</option>
              <option value="left" ${d.position === 'left' ? 'selected' : ''}>Left</option>
              <option value="above" ${d.position === 'above' ? 'selected' : ''}>Above</option>
              <option value="below" ${d.position === 'below' ? 'selected' : ''}>Below</option>
            </select>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:14px; align-items:center; justify-content:space-between; font-size:12px; color:var(--muted,#aaa);">
            <div style="display:flex; flex-wrap:wrap; gap:14px;">
              <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" id="vdEditLoopback_${d.id}" ${d.loopbackOnly ? 'checked' : ''}> USB / Loopback Only</label>
              <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" id="vdEditInput_${d.id}" ${d.allowInput ? 'checked' : ''}> Enable Input</label>
            </div>
            <div style="display:flex; gap:8px;">
              <button onclick="cancelEditVirtualDisplay()" style="background:#374151; color:#fff; border:none; border-radius:6px; padding:6px 12px; font-size:12px; cursor:pointer;">Cancel</button>
              <button onclick="saveEditVirtualDisplay('${d.id}')" style="background:var(--accent,#c084fc); color:#000; font-weight:700; border:none; border-radius:6px; padding:6px 12px; font-size:12px; cursor:pointer;">Save</button>
            </div>
          </div>
        </div>` : ''}
      </div>`;
  }
  container.innerHTML = html;
}

async function createVirtualDisplay() {
  const name = document.getElementById('vdNameInput')?.value.trim() || 'FireHD10';
  const preset = document.getElementById('vdResPreset')?.value || '1920x1200';
  const [pw, ph] = preset.split('x').map((n) => parseInt(n, 10));
  const width = parseInt(document.getElementById('vdWidthInput')?.value, 10) || pw || 1920;
  const height = parseInt(document.getElementById('vdHeightInput')?.value, 10) || ph || 1200;
  const fps = parseInt(document.getElementById('vdFpsInput')?.value, 10) || 60;
  const position = document.getElementById('vdPositionSelect')?.value || 'right';
  const loopbackOnly = document.getElementById('vdLoopbackOnly')?.checked !== false;
  const allowInput = document.getElementById('vdAllowInput')?.checked !== false;

  const res = await fetch('/api/virtual-displays', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, width, height, fps, position, loopbackOnly, allowInput })
  });
  const data = await res.json();
  if (data && data.ok) {
    await loadVirtualDisplaysTab();
  } else if (window.showError) {
    window.showError((data && data.error) || 'Failed to create virtual display', 'red');
  }
}

function editVirtualDisplay(id) {
  _vdEditingId = (_vdEditingId === id) ? null : id;
  renderVirtualDisplaysList();
}

function cancelEditVirtualDisplay() {
  _vdEditingId = null;
  renderVirtualDisplaysList();
}

async function saveEditVirtualDisplay(id) {
  const payload = {
    name: document.getElementById(`vdEditName_${id}`)?.value.trim(),
    width: parseInt(document.getElementById(`vdEditWidth_${id}`)?.value, 10),
    height: parseInt(document.getElementById(`vdEditHeight_${id}`)?.value, 10),
    fps: parseInt(document.getElementById(`vdEditFps_${id}`)?.value, 10),
    position: document.getElementById(`vdEditPos_${id}`)?.value,
    loopbackOnly: !!document.getElementById(`vdEditLoopback_${id}`)?.checked,
    allowInput: !!document.getElementById(`vdEditInput_${id}`)?.checked
  };
  const res = await fetch(`/api/virtual-displays/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data && data.ok) {
    _vdEditingId = null;
    await loadVirtualDisplaysTab();
  } else if (window.showError) {
    window.showError((data && data.error) || 'Failed to update virtual display', 'red');
  }
}

async function startVirtualDisplay(id) {
  const res = await fetch(`/api/virtual-displays/${encodeURIComponent(id)}/start`, { method: 'POST' });
  const data = await res.json();
  if (!data || !data.ok) {
    if (window.showError) window.showError((data && data.error) || 'Failed to start virtual display', 'red');
  }
  await loadVirtualDisplaysTab();
}

async function stopVirtualDisplay(id) {
  await fetch(`/api/virtual-displays/${encodeURIComponent(id)}/stop`, { method: 'POST' });
  await loadVirtualDisplaysTab();
}

async function deleteVirtualDisplay(id) {
  await fetch(`/api/virtual-displays/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await loadVirtualDisplaysTab();
}

async function bindVirtualDisplay(displayId, deviceId) {
  if (!deviceId) {
    const disp = _vdCache.displays.find((d) => d.id === displayId);
    if (disp && disp.boundDeviceId) {
      await fetch('/api/companions/bind', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: disp.boundDeviceId, displayId: null })
      });
    }
  } else {
    await fetch('/api/companions/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, displayId })
    });
  }
  await loadVirtualDisplaysTab();
  if (window.renderCompanionDevices) await window.renderCompanionDevices();
}

function onVdPresetChange(val) {
  const [w, h] = String(val || '').split('x');
  const wi = document.getElementById('vdWidthInput');
  const hi = document.getElementById('vdHeightInput');
  if (wi && w) wi.value = w;
  if (hi && h) hi.value = h;
}

// ── Companion Device "Host Displays" Tab ──────────────────────────────────
function _getCompanionBaseUrl() {
  if (typeof _getCompanionHostBase === 'function') return _getCompanionHostBase();
  return (localStorage.getItem('ns_companion_host_url') || 'http://127.0.0.1:3000').replace(/\/+$/, '');
}

function _buildCompanionViewerUrl(extraQuery) {
  const base = _getCompanionBaseUrl();
  const token = localStorage.getItem('ns_device_token') || '';
  const prefix = base ? `${base}/` : '/viewer.html';
  return `${prefix}?client=1&compat=1&${extraQuery}&deviceToken=${encodeURIComponent(token)}`;
}

async function loadCompanionDisplayTab() {
  const statusEl = document.getElementById('companionHostStatusText');
  const listEl = document.getElementById('companionVirtualDisplaysList');
  const autoChk = document.getElementById('companionAutoConnectVd');
  if (autoChk) autoChk.checked = localStorage.getItem('ns_auto_connect_vd') !== '0';
  const burnChk = document.getElementById('companionAntiBurnIn');
  if (burnChk) burnChk.checked = localStorage.getItem('ns_anti_burn_in') === '1';
  const tpChk = document.getElementById('companionTouchTrackpad');
  if (tpChk) tpChk.checked = localStorage.getItem('ns_vd_touch_mode') === 'trackpad';

  const token = localStorage.getItem('ns_device_token');
  if (!token) {
    if (statusEl) statusEl.textContent = 'Not paired. Use + in the top-right dock to pair with your host PC.';
    if (listEl) listEl.innerHTML = '';
    return;
  }

  const base = (typeof resolveCompanionHostBase === 'function')
    ? await resolveCompanionHostBase()
    : _getCompanionBaseUrl();
  try {
    const res = await fetch(`${base}/api/companions/session`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json();
    if (!data || !data.ok) {
      if (statusEl) statusEl.innerHTML = `<span style="color:#f87171;">Host rejected pairing (${(data && data.error) || 'Unauthorized'}). Try unpairing and pairing again.</span>`;
      if (listEl) listEl.innerHTML = '';
      return;
    }

    const safeName = String(data.name || 'Companion Device').replace(/</g, '&lt;');
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:#34d399; font-weight:600;">Connected</span> as <strong>${safeName}</strong> via ${base || 'local host'}`;
    }

    const displays = Array.isArray(data.displays) ? data.displays : (data.boundDisplay ? [data.boundDisplay] : []);
    if (!listEl) return;

    if (displays.length === 0) {
      listEl.innerHTML = `
        <div style="background: rgba(0,0,0,0.2); border: 1px solid var(--border,#2a2833); border-radius: 10px; padding: 14px 16px; display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between;">
          <div>
            <div style="font-weight:700; font-size:14px; color:#fff;">Default Virtual Display (${window.screen ? `${window.screen.width}x${window.screen.height}` : '1920x1200'})</div>
            <div style="font-size:12px; color:var(--muted,#888); margin-top:4px;">No virtual display created on host yet. Start one now to extend your desktop.</div>
          </div>
          <button class="btn-connect" onclick="startAndConnectCompanionVirtual('')">Start &amp; Connect Virtual Display</button>
        </div>`;
      return;
    }

    listEl.innerHTML = displays.map((d) => {
      const safeDisp = String(d.name || d.id).replace(/</g, '&lt;');
      const isBound = data.boundDisplay && data.boundDisplay.id === d.id;
      const statusColor = d.active ? '#34d399' : '#9ca3af';
      const statusLabel = d.active ? 'Active' : 'Stopped';
      return `
        <div style="background: var(--surface, #1b1a22); border: 1px solid var(--border, #2a2833); border-radius: 10px; padding: 14px 16px; display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between;">
          <div>
            <div style="display:flex; align-items:center; gap:8px; font-weight:700; font-size:14px; color:#fff;">
              <span>${safeDisp}</span>
              <span style="font-size:11px; padding:2px 8px; border-radius:999px; background:rgba(255,255,255,0.06); color:${statusColor}; border:1px solid ${statusColor};">${statusLabel}</span>
              ${isBound ? '<span style="font-size:11px; padding:2px 8px; border-radius:999px; background:rgba(167,139,250,0.15); color:#c4b5fd;">Bound</span>' : ''}
            </div>
            <div style="font-size:12px; color:var(--muted,#888); margin-top:4px;">${d.width}x${d.height} @ ${d.fps}Hz • ${d.allowInput ? 'Input Enabled' : 'View-only'}</div>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center;">
            ${d.active
              ? `<button class="btn-connect" onclick="connectCompanionVirtualDisplay()">Connect</button>
                 <button onclick="stopCompanionVirtual('${d.id}')" style="background:#374151; color:#fff; border:none; border-radius:6px; padding:8px 12px; font-size:12px; cursor:pointer;">Stop</button>`
              : `<button class="btn-connect" onclick="startAndConnectCompanionVirtual('${d.id}')">Start &amp; Connect</button>`
            }
          </div>
        </div>`;
    }).join('');
  } catch (e) {
    if (statusEl) statusEl.innerHTML = `<span style="color:#f87171;">Host unreachable at ${base || 'localhost'}. Ensure Nearcade is running on PC and USB ADB/network is connected.</span>`;
    if (listEl) listEl.innerHTML = '';
  }
}

async function connectCompanionMainMonitor() {
  localStorage.setItem('ns_companion_last_mode', 'main');
  const token = localStorage.getItem('ns_device_token');
  const base = (typeof resolveCompanionHostBase === 'function')
    ? await resolveCompanionHostBase()
    : _getCompanionBaseUrl();
  if (token) {
    try {
      await fetch(`${base}/api/companions/session/start-main`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
    } catch (_) {}
  }
  window.location.href = _buildCompanionViewerUrl('companion=1');
}

async function connectCompanionVirtualDisplay(skipStart) {
  localStorage.setItem('ns_companion_last_mode', 'virtual');
  if (!skipStart) {
    await startAndConnectCompanionVirtual('');
    return;
  }
  window.location.href = _buildCompanionViewerUrl('virtualDisplay=1');
}

function connectCompanionShortcut() {
  const lastMode = localStorage.getItem('ns_companion_last_mode') || 'main';
  if (lastMode === 'virtual') {
    startAndConnectCompanionVirtual('');
  } else {
    connectCompanionMainMonitor();
  }
}

async function startAndConnectCompanionVirtual(displayId) {
  const token = localStorage.getItem('ns_device_token');
  const base = (typeof resolveCompanionHostBase === 'function')
    ? await resolveCompanionHostBase()
    : _getCompanionBaseUrl();
  if (!token) return;
  try {
    const res = await fetch(`${base}/api/companions/session/start-virtual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({
        displayId: displayId || undefined,
        width: (window.screen && window.screen.width) || 1920,
        height: (window.screen && window.screen.height) || 1200
      })
    });
    const data = await res.json();
    if (data && data.ok) {
      await connectCompanionVirtualDisplay(true);
    } else if (window.showError) {
      window.showError((data && data.error) || 'Failed to start virtual display', 'red');
    }
  } catch (e) {
    if (window.showError) window.showError('Failed to reach host: ' + e.message, 'red');
  }
}

async function stopCompanionVirtual(displayId) {
  const token = localStorage.getItem('ns_device_token');
  const base = (typeof resolveCompanionHostBase === 'function')
    ? await resolveCompanionHostBase()
    : _getCompanionBaseUrl();
  if (!token) return;
  try {
    await fetch(`${base}/api/companions/session/stop-virtual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      },
      body: JSON.stringify({ displayId })
    });
  } catch (_) {}
  await loadCompanionDisplayTab();
}

function toggleCompanionAntiBurnIn(enabled) {
  localStorage.setItem('ns_anti_burn_in', enabled ? '1' : '0');
}

function toggleCompanionTouchTrackpad(enabled) {
  localStorage.setItem('ns_vd_touch_mode', enabled ? 'trackpad' : 'touchscreen');
}

function toggleCompanionAutoConnectVd(enabled) {
  localStorage.setItem('ns_auto_connect_vd', enabled ? '1' : '0');
}

function unpairFromHost() {
  localStorage.removeItem('ns_device_token');
  localStorage.removeItem('ns_device_id');
  if (typeof syncCompanionRoleUI === 'function') syncCompanionRoleUI();
  if (typeof switchTab === 'function') switchTab('home');
  if (window.showError) window.showError('Unpaired from host', 'green');
}
