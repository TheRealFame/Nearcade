// Containers and Auto-Host Module
let _autoSteamByLabel = new Map();
let _autoSteamLoaded = false;
let _autoSteamLoading = false;
let _autoSteamLastPickedName = '';

let _allDetectedGames = [];
let _activeAutoTab = 'setup';
let _activeGameFilter = 'all';
let _selectedAutoGame = null;
let _editingHostId = null;
let _autoLaunchMode = 'background';
let _selectedMonitorHostId = null;

function _getAutoHostPort() {
  if (typeof _getServerPort === 'function') return _getServerPort();
  const params = new URLSearchParams(window.location.search);
  return params.get('port') || window.location.port || '3000';
}

function switchAutoHostTab(tabName) {
  _activeAutoTab = tabName;
  const tabIds = {
    setup: 'autohostTabSetup',
    monitor: 'autohostTabMonitor',
    settings: 'autohostTabSettings'
  };

  const nav = document.getElementById('autoHostTabsNav');
  if (nav) {
    const tabs = nav.querySelectorAll('.autohost-tab-link');
    const order = ['setup', 'monitor', 'settings'];
    tabs.forEach((t, idx) => {
      t.classList.toggle('active', order[idx] === tabName);
    });
  }

  Object.keys(tabIds).forEach(t => {
    const el = document.getElementById(tabIds[t]);
    if (el) {
      if (t === tabName) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    }
  });

  const navActions = document.querySelector('.autohost-navbar-actions');
  if (navActions) {
    navActions.style.display = tabName === 'monitor' ? 'none' : 'flex';
  }

  if (tabName === 'setup' && (!_allDetectedGames || _allDetectedGames.length === 0)) {
    loadAutoHostGames();
  } else if (tabName === 'monitor') {
    renderMonitorInstances();
  } else if (tabName === 'settings') {
    checkAutoHostPreflight();
    const domInp = document.getElementById('autoInstanceDomain');
    if (domInp && typeof appConfig !== 'undefined') {
      domInp.value = appConfig.instanceDomain || '';
    }
    const ckToggle = document.getElementById('autoControllerKbmToggle');
    if (ckToggle && typeof appConfig !== 'undefined') {
      ckToggle.classList.toggle('on', appConfig.autoHostControllerAndKbm !== false);
    }
  }
}

function toggleAutoHostControllerKbm() {
  const el = document.getElementById('autoControllerKbmToggle');
  if (!el) return;
  const enabled = el.classList.toggle('on');
  if (typeof appConfig !== 'undefined') {
    appConfig.autoHostControllerAndKbm = enabled;
    if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
    if (typeof syncToNode === 'function') syncToNode();
  }
}

function saveAutoInstanceDomain() {
  const domInp = document.getElementById('autoInstanceDomain');
  const statusEl = document.getElementById('autoInstanceDomainStatus');
  if (!domInp) return;
  const cleaned = domInp.value.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  domInp.value = cleaned;
  if (typeof appConfig !== 'undefined') {
    appConfig.instanceDomain = cleaned;
    if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
    if (typeof syncToNode === 'function') syncToNode();
  }
  if (statusEl) {
    statusEl.textContent = cleaned ? `Saved: ${cleaned}` : 'Cleared (using active tunnel URL)';
    statusEl.style.color = '#22c55e';
    setTimeout(() => { statusEl.textContent = ''; }, 2500);
  }
}

function onLaunchModeChanged(val) {
  _autoLaunchMode = val || 'background';
}

function toggleCustomCommandDrawer() {
  const drawer = document.getElementById('autoCustomDrawer');
  if (!drawer) return;
  drawer.style.display = (drawer.style.display === 'none') ? 'flex' : 'none';
}

function selectAutoTunnelProvider(provider) {
  const sel = document.getElementById('autoTunnel');
  if (sel) sel.value = provider;

  const cards = document.querySelectorAll('#autoProvidersGrid .autohost-provider-card');
  cards.forEach(c => {
    c.classList.toggle('selected', c.dataset.provider === provider);
  });

  const teleBadge = document.getElementById('autoTeleTunnel');
  if (teleBadge) teleBadge.textContent = 'Tunnel: ' + provider;
}

function selectAutoMaxPlayers(count) {
  const input = document.getElementById('autoMaxPlayers');
  if (input) input.value = count;

  const group = document.getElementById('autoMaxPlayersGroup');
  if (group) {
    const btns = group.querySelectorAll('.autohost-segmented-btn');
    btns.forEach(b => {
      b.classList.toggle('active', b.textContent.trim().startsWith(count));
    });
  }
}

function checkAutoHostPreflight() {
  const port = _getAutoHostPort();
  const alertEl = document.getElementById('autohostPreflightAlert');
  const msgEl = document.getElementById('autohostPreflightMsg');
  const codeEl = document.getElementById('autohostPreflightCode');
  const descEl = document.getElementById('preflightXvfbDesc');
  const badgeEl = document.getElementById('preflightXvfbBadge');
  const audioBadge = document.getElementById('preflightAudioBadge');

  fetch(`http://localhost:${port}/api/autohost/preflight`)
    .then(r => r.json())
    .then(d => {
      if (audioBadge && d.pulseSink) audioBadge.textContent = d.pulseSink;
      if (d.isLinux) {
        if (d.hasXvfb) {
          if (badgeEl) {
            badgeEl.textContent = 'Installed';
            badgeEl.style.color = '#22c55e';
          }
          if (descEl) descEl.textContent = 'Virtual X11 framebuffer is installed and ready for headless hosting.';
          if (alertEl) alertEl.style.display = 'none';
        } else {
          if (badgeEl) {
            badgeEl.textContent = 'Missing';
            badgeEl.style.color = '#ef4444';
          }
          if (descEl) descEl.textContent = 'xvfb-run is required to isolate the game from your physical monitor.';
          if (alertEl) {
            alertEl.style.display = 'flex';
            if (msgEl) msgEl.textContent = 'xvfb-run is not installed. Install it on your host system:';
            if (codeEl) {
              codeEl.style.display = 'block';
              codeEl.textContent = 'sudo apt install xvfb';
            }
          }
        }
      } else {
        if (badgeEl) badgeEl.textContent = d.platform || 'Supported';
        if (descEl) descEl.textContent = 'Application segmentation via virtual display driver or desktop capturer.';
        if (alertEl) alertEl.style.display = 'none';
      }
    })
    .catch(() => {
      if (badgeEl) badgeEl.textContent = 'Ready';
    });
}

function loadAutoHostGames(force) {
  renderTopFreeGames();
  if (_autoSteamLoading && !force) return Promise.resolve();
  _autoSteamLoading = true;

  const grid = document.getElementById('autoGamesGrid');
  if (grid) grid.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--muted); grid-column: 1 / -1;">Scanning installed game libraries...</div>';

  const port = _getAutoHostPort();
  return fetch(`http://localhost:${port}/api/games`)
    .then(r => r.json())
    .then(d => {
      _allDetectedGames = Array.isArray(d.games) ? d.games : [];
      _allDetectedGames.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || String(a.name).localeCompare(String(b.name)));

      _autoSteamByLabel = new Map();
      _allDetectedGames.forEach(g => {
        if (g.launcher === 'steam') {
          const label = String(g.name);
          const key = _autoSteamByLabel.has(label) ? `${label} (${g.id})` : label;
          _autoSteamByLabel.set(key, g);
        }
      });
      _autoSteamLoaded = true;

      renderAutoGamesList();
    })
    .catch(() => {
      if (grid) grid.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--muted); grid-column: 1 / -1;">Could not scan game libraries. You can type a custom command below.</div>';
    })
    .finally(() => {
      _autoSteamLoading = false;
    });
}

function loadAutoHostSteamGames(force) {
  return loadAutoHostGames(force);
}

const TOP_FREE_GAMES = [
  { name: 'PICO PARK: Classic Edition', tag: '2-10P Local Co-Op', source: 'Steam', appId: '461040' },
  { name: 'Spelunky Classic HD', tag: '4P Local Co-Op', source: 'Free Download', artAppId: '239350', url: 'https://spelunkyworld.com/original.html' },
  { name: 'DYO', tag: '2P Splitscreen Co-Op', source: 'Steam', appId: '791470' },
  { name: 'The Expendabros', tag: '4P Local Co-Op', source: 'Steam', appId: '312990' },
  { name: 'Relic Hunters Zero: Remix', tag: '2P Local Co-Op', source: 'Steam', appId: '382490' },
  { name: 'Castle Crashers (Demo)', tag: '4P Local Co-Op', source: 'Steam', appId: '204360' },
  { name: 'Super Crate Box', tag: 'Local Pass & Play', source: 'Steam', appId: '212800' },
  { name: 'FPS Chess', tag: '2P Local / Party', source: 'Steam', appId: '2028850' },
  { name: 'Soldat', tag: '2D Local / LAN Arena', source: 'Steam', appId: '638490' },
  { name: 'One Troll Army', tag: 'Local / Twitch Co-Op', source: 'Steam', appId: '438680' },
  { name: 'Clone Hero', tag: '4P Local Rhythm', source: 'Free Download', url: 'https://clonehero.net/' },
  { name: 'YARG', tag: '4P Local Band', source: 'Free Download', url: 'https://yarg.in/' },
  { name: 'SuperTuxKart', tag: '4P Splitscreen Kart', source: 'Free Download', url: 'https://supertuxkart.net/Download' },
  { name: "Dr. Robotnik's Ring Racers", tag: '4P Splitscreen Kart', source: 'Free Download', thumb: 'https://opengraph.githubassets.com/1/KartKrewDev/RingRacers', url: 'https://www.kartkrew.org/' },
  { name: 'Sonic Robo Blast 2', tag: '2P Splitscreen Co-Op', source: 'Free Download', thumb: 'https://opengraph.githubassets.com/1/STJr/SRB2', url: 'https://www.srb2.org/' },
  { name: 'Mari0', tag: '4P Local Co-Op', source: 'Free Download', thumb: 'https://stabyourself.net/images/screenshots/mari0-thumb1.png', url: 'https://stabyourself.net/mari0/' },
  { name: 'StepMania', tag: '2P Local Rhythm', source: 'Free Download', thumb: 'https://opengraph.githubassets.com/1/stepmania/stepmania', url: 'https://www.stepmania.com/' },
  { name: 'Ikemen GO', tag: '2-4P Local Fighter', source: 'Free Download', url: 'https://github.com/ikemen-engine/Ikemen-GO' },
  { name: 'Bombermaaan', tag: '5P Local Bomb Battle', source: 'Free Download', thumb: 'https://opengraph.githubassets.com/1/bjaraujo/Bombermaaan', url: 'https://bombermaaan.sourceforge.net/' },
  { name: 'OpenClonk', tag: '4P Splitscreen Co-Op', source: 'Free Download', thumb: 'https://opengraph.githubassets.com/1/openclonk/openclonk', url: 'https://www.openclonk.org/' }
];

function toggleTopFreeGames() {
  const grid = document.getElementById('topFreeGamesGrid');
  const btn = document.getElementById('topFreeGamesToggleBtn');
  if (!grid || !btn) return;
  const hidden = grid.style.display === 'none';
  grid.style.display = hidden ? 'grid' : 'none';
  btn.textContent = hidden ? 'Hide' : 'Show (20)';
}

function installTopFreeGame(idx) {
  const g = TOP_FREE_GAMES[idx];
  if (!g) return;
  const installed = (typeof _allDetectedGames !== 'undefined' && Array.isArray(_allDetectedGames))
    ? _allDetectedGames.find(item => item.name && item.name.toLowerCase().includes(g.name.toLowerCase().split(':')[0].replace(' (demo)', '')))
    : null;
  if (installed && typeof selectAutoGame === 'function') {
    selectAutoGame(installed);
    return;
  }
  if (g.url) {
    window.open(g.url, '_blank');
  } else if (g.appId) {
    window.open(`steam://install/${g.appId}`, '_blank');
  }
}

function _escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderTopFreeGames() {
  const grid = document.getElementById('topFreeGamesGrid');
  if (!grid) return;
  const port = Math.max(1, Math.min(65535, parseInt(_getAutoHostPort(), 10) || 3000));
  grid.innerHTML = TOP_FREE_GAMES.map((g, idx) => {
    const steamId = g.artAppId || g.appId;
    const rawThumb = g.thumb
      ? g.thumb
      : (steamId
        ? `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${encodeURIComponent(String(steamId))}/header.jpg`
        : `http://localhost:${port}/api/autohost/free-game-thumb?url=${encodeURIComponent(g.url || '')}&q=${encodeURIComponent(g.name)}`);
    const safeThumb = _escHtml(rawThumb);
    const safeSource = _escHtml(g.source);
    const safeName = _escHtml(g.name);
    const safeTag = _escHtml(g.tag);
    const safeIdx = Number(idx) || 0;
    const thumbHtml = `<img src="${safeThumb}" alt="" loading="lazy" style="width: 100%; height: 68px; object-fit: cover; border-radius: 6px; margin-bottom: 6px; background: #0a0c10;" onerror="this.outerHTML='<div style=\\'width:100%;height:68px;border-radius:6px;margin-bottom:6px;background:linear-gradient(135deg,rgba(255,107,53,0.16),rgba(20,24,33,0.9));display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:var(--accent);\\'>${safeSource}</div>';" />`;
    return `
      <div style="background: rgba(255,255,255,0.025); border: 1px solid var(--border); border-radius: 8px; padding: 8px; display: flex; flex-direction: column; justify-content: space-between; gap: 6px;">
        <div>
          ${thumbHtml}
          <div style="font-size: 12px; font-weight: 700; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${safeName}">${safeName}</div>
          <div style="font-size: 10px; color: var(--muted); margin-top: 2px;">${safeTag} · ${safeSource}</div>
        </div>
        <button type="button" class="autohost-btn-sm" style="width: 100%; padding: 5px 8px; font-size: 11px;" onclick="installTopFreeGame(${safeIdx})">${g.appId ? 'Install via Steam' : 'Get Free'}</button>
      </div>
    `;
  }).join('');
}

function filterAutoGames(filter) {
  _activeGameFilter = filter || 'all';

  const nav = document.getElementById('autoGameFilterNav');
  if (nav) {
    const btns = nav.querySelectorAll('.autohost-segmented-btn');
    const filters = ['all', 'steam', 'heroic_lutris', 'emulators', 'custom'];
    btns.forEach((b, idx) => {
      b.classList.toggle('active', filters[idx] === filter);
    });
  }

  if (filter === 'custom') {
    const drawer = document.getElementById('autoCustomDrawer');
    if (drawer) drawer.style.display = 'flex';
  }

  renderAutoGamesList();
}

function onAutoGameSearch(_query) {
  renderAutoGamesList();
}

function getLaunchCmdForGame(g) {
  if (!g) return '';
  if (g.launcher === 'steam') {
    return `steam steam://rungameid/${g.id}`;
  } else if (g.launcher === 'heroic') {
    return `heroic heroic://launch/${g.id}`;
  } else if (g.launcher === 'lutris') {
    return `lutris lutris:rungame/${g.id}`;
  } else if (g.cmd) {
    return g.cmd;
  }
  return String(g.name || '');
}

function getGameArtUrl(g) {
  if (!g) return '';
  if (g.launcher === 'steam') {
    return `/api/game-art/${encodeURIComponent(g.id)}`;
  }
  if (g.artCover) {
    if (g.artCover.startsWith('/api/') || g.artCover.startsWith('http')) return g.artCover;
    return `/api/local-image?path=${encodeURIComponent(g.artCover.replace(/^file:\/\//, ''))}`;
  }
  return '';
}

function selectAutoGame(g) {
  _selectedAutoGame = g;
  const nameInput = document.getElementById('autoName');
  const cmdInput = document.getElementById('autoCmd');

  if (nameInput) nameInput.value = g.name || '';
  if (cmdInput) cmdInput.value = getLaunchCmdForGame(g);

  const titleEl = document.getElementById('autoSelectedTitle');
  const metaEl = document.getElementById('autoSelectedMeta');
  const thumbEl = document.getElementById('autoSelectedThumb');

  if (titleEl) titleEl.textContent = g.name || 'Selected Game';
  if (metaEl) metaEl.textContent = `Launcher: ${g.launcher || 'custom'} | ID: ${g.id || 'n/a'}`;

  const artUrl = getGameArtUrl(g);
  if (thumbEl) {
    if (artUrl) {
      thumbEl.src = artUrl;
      thumbEl.style.display = 'block';
    } else {
      thumbEl.style.display = 'none';
    }
  }

  document.querySelectorAll('#autoGamesGrid .autohost-game-card').forEach(el => {
    el.classList.toggle('selected', el.dataset.gameId === String(g.id));
  });
}

function renderAutoGamesList() {
  const grid = document.getElementById('autoGamesGrid');
  if (!grid) return;

  const searchInput = document.getElementById('autoGameSearch');
  const query = (searchInput ? searchInput.value : '').trim().toLowerCase();

  let filtered = _allDetectedGames.filter(g => {
    if (query && !String(g.name || '').toLowerCase().includes(query)) return false;

    if (_activeGameFilter === 'steam') {
      return g.launcher === 'steam';
    } else if (_activeGameFilter === 'heroic_lutris') {
      return g.launcher === 'heroic' || g.launcher === 'lutris' || g.launcher === 'epic';
    } else if (_activeGameFilter === 'emulators') {
      const name = String(g.name || '').toLowerCase();
      return name.includes('retroarch') || name.includes('mame') || name.includes('dolphin') || name.includes('pcsx') || name.includes('rpcs');
    }
    return true;
  });

  if (filtered.length === 0) {
    grid.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--muted); grid-column: 1 / -1;">No matching games found. Type a command in the Custom Command drawer.</div>';
    return;
  }

  let html = '';
  filtered.slice(0, 60).forEach(g => {
    const isSelected = _selectedAutoGame && String(_selectedAutoGame.id) === String(g.id);
    const artUrl = getGameArtUrl(g);
    const safeName = String(g.name || '').replace(/"/g, '&quot;');
    const safeLauncher = String(g.launcher || 'game').replace(/"/g, '&quot;');

    html += `
      <div class="autohost-game-card ${isSelected ? 'selected' : ''}" data-game-id="${g.id}" onclick="selectAutoGameFromGrid('${g.id}')">
        ${artUrl ? `<img class="autohost-game-art" src="${artUrl}" alt="${safeName}" loading="lazy" onerror="this.style.display='none'">` : '<div class="autohost-game-art"></div>'}
        <div class="autohost-game-meta">
          <div class="autohost-game-title" title="${safeName}">${safeName}</div>
          <div class="autohost-game-launcher">${safeLauncher}</div>
        </div>
      </div>
    `;
  });

  grid.innerHTML = html;
}

window.selectAutoGameFromGrid = function(gameId) {
  const g = _allDetectedGames.find(item => String(item.id) === String(gameId));
  if (g) selectAutoGame(g);
};

function onAutoGamePicked(quiet) {
  const input = document.getElementById('autoGamePick');
  if (!input) return;
  const meta = document.getElementById('autoGamePickMeta');
  const game = _autoSteamByLabel.get(input.value.trim());
  if (!game) {
    if (meta && !quiet) meta.textContent = 'Unknown entry - pick a suggested game, or type a command below.';
    return;
  }
  selectAutoGame(game);
}

// ═══════════════════════════════════════════════════════════════
// MONITOR TAB CONTROLLER: Mini Dashboard Interface
// ═══════════════════════════════════════════════════════════════

function _findWorkerForHost(curStatus, h) {
  if (!curStatus || !h) return null;
  if (Array.isArray(curStatus.workers) && curStatus.workers.length > 0) {
    return curStatus.workers.find(w => w.command === h.cmd || (w.title && w.title === h.name)) || null;
  }
  if (curStatus.running && (curStatus.command === h.cmd || (curStatus.title && curStatus.title === h.name))) {
    return {
      port: curStatus.workerPort,
      title: curStatus.title,
      command: curStatus.command,
      startedAt: curStatus.workerStartedAt,
      uptime: curStatus.workerUptime,
      viewers: curStatus.viewers,
      tunnelUrl: curStatus.tunnelUrl,
      tunnelProvider: curStatus.tunnelProvider,
      display: curStatus.workerDisplay,
      audio: curStatus.workerAudio,
      arcadeError: curStatus.arcadeError,
      arcadeListed: curStatus.arcadeListed
    };
  }
  return null;
}

function renderMonitorInstances() {
  const list = document.getElementById('autoMonitorInstancesList');
  if (!list) return;

  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };

  const runningBadge = document.getElementById('autoMonitorRunningBadge');
  const liveCount = Array.isArray(curStatus.workers) ? curStatus.workers.length : (curStatus.running ? 1 : 0);
  if (runningBadge) runningBadge.textContent = `${liveCount} Live`;

  if (hosts.length === 0) {
    list.innerHTML = '<div style="font-size: 11px; color: var(--muted); text-align: center; padding: 12px;">No auto-hosts configured yet. Add one in Setup.</div>';
    selectMonitorInstance(null);
    return;
  }

  let html = '';
  hosts.forEach(h => {
    const isRunning = !!_findWorkerForHost(curStatus, h);
    const isSelected = _selectedMonitorHostId === h.id || (!_selectedMonitorHostId && isRunning);

    const thumbHtml = h.thumbnail
      ? `<img src="${h.thumbnail}" alt="" style="width: 24px; height: 24px; border-radius: 5px; object-fit: cover; flex-shrink: 0; border: 1px solid rgba(255,255,255,0.08);" />`
      : '';

    html += `
      <div class="autohost-instance-item ${isSelected ? 'active' : ''}" onclick="selectMonitorInstance(${JSON.stringify(h.id).replace(/"/g, '&quot;')})" title="${h.name}">
        <div style="display: flex; align-items: center; gap: 8px; overflow: hidden; min-width: 0;">
          <div class="autohost-status-dot ${isRunning ? 'active' : ''}" style="flex-shrink: 0;"></div>
          ${thumbHtml}
          <div style="font-size: 12px; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${h.name}</div>
        </div>
        <div style="font-size: 10px; color: ${isRunning ? '#22c55e' : 'var(--muted)'}; font-weight: 600; flex-shrink: 0;">
          ${isRunning ? 'ACTIVE' : 'OFFLINE'}
        </div>
      </div>
    `;
  });

  list.innerHTML = html;

  if (hosts.length > 0) {
    const runningHost = hosts.find(h => curStatus.running && (curStatus.command === h.cmd || (curStatus.title && curStatus.title === h.name)));
    const targetId = _selectedMonitorHostId && hosts.some(h => h.id === _selectedMonitorHostId)
      ? _selectedMonitorHostId
      : (runningHost ? runningHost.id : hosts[0].id);
    selectMonitorInstance(targetId);
  }
}

function _formatTunnelProvider(raw, fallback) {
  const key = String(raw || '').trim().toLowerCase();
  const map = {
    'cloudflared': 'Cloudflare',
    'cloudflare': 'Cloudflare',
    'vps-sfu': 'VPS SFU',
    'vps': 'VPS Relay',
    'p2p': 'P2P',
    'localtunnel': 'Localtunnel',
    'serveo': 'Serveo',
    'portforward': 'Port Forward',
    'default': 'Default'
  };
  if (map[key]) return map[key];
  if (raw && String(raw).trim()) return String(raw).trim();
  return fallback || 'Default';
}

function selectMonitorInstance(id) {
  _selectedMonitorHostId = id;

  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const h = hosts.find(item => item.id === id);
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };

  const targetTitle = document.getElementById('autoMonitorTargetTitle');
  const targetTag = document.getElementById('autoMonitorTargetTag');
  const statusDot = document.getElementById('autoMonitorStatusDot');
  const tunnelVal = document.getElementById('autoMonitorTunnel');
  const viewersVal = document.getElementById('autoMonitorViewers');
  const launchBtn = document.getElementById('autoMonitorLaunchBtn');
  const stopBtn = document.getElementById('autoMonitorStopBtn');
  const shareBtn = document.getElementById('autoMonitorShareBtn');
  const placeholder = document.getElementById('autoMonitorPlaceholder');
  const placeholderTitle = document.getElementById('autoMonitorPlaceholderTitle');
  const placeholderSub = document.getElementById('autoMonitorPlaceholderSub');
  const iframe = document.getElementById('autoMonitorIframe');
  const previewImg = document.getElementById('autoMonitorPreviewImg');

  document.querySelectorAll('#autoMonitorInstancesList .autohost-instance-item').forEach(el => {
    el.classList.toggle('active', el.textContent.includes(h ? h.name : '___'));
  });

  if (!h) {
    if (targetTitle) targetTitle.textContent = 'No Session Selected';
    if (targetTag) targetTag.textContent = 'Standby';
    if (statusDot) statusDot.classList.remove('active');
    if (launchBtn) launchBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = 'none';
    if (placeholder) placeholder.style.display = 'flex';
    if (iframe) iframe.style.display = 'none';
    return;
  }

  const hostWorker = _findWorkerForHost(curStatus, h);
  const isRunning = !!hostWorker;
  if (isRunning && window._autoHostLaunchingMap) delete window._autoHostLaunchingMap[h.id];
  const launchUntil = (window._autoHostLaunchingMap && window._autoHostLaunchingMap[h.id]) || 0;
  const isStarting = !isRunning && launchUntil > Date.now();

  if (targetTitle) targetTitle.textContent = h.name;
  if (targetTag) {
    const updateUptimeTag = () => {
      let runLabel = 'Running';
      const elapsedSec = (hostWorker && hostWorker.startedAt)
        ? Math.max(0, Math.floor((Date.now() - hostWorker.startedAt) / 1000))
        : (hostWorker && typeof hostWorker.uptime === 'number' ? Math.max(0, Math.floor(hostWorker.uptime)) : null);
      if (isRunning && elapsedSec !== null) {
        const mins = Math.floor(elapsedSec / 60);
        const rem = String(elapsedSec % 60).padStart(2, '0');
        runLabel = `Live · ${mins}:${rem}`;
      }
      targetTag.textContent = isRunning ? runLabel : (isStarting ? 'Starting...' : 'Standby');
    };
    updateUptimeTag();
    targetTag.style.color = isRunning ? '#22c55e' : (isStarting ? '#f59e0b' : 'var(--muted)');
    if (window._autoMonitorUptimeTimer) clearInterval(window._autoMonitorUptimeTimer);
    if (isRunning) {
      window._autoMonitorUptimeTimer = setInterval(updateUptimeTag, 1000);
    }
  }
  if (statusDot) statusDot.classList.toggle('active', isRunning);
  if (tunnelVal) {
    const provRaw = (isRunning && hostWorker.tunnelProvider) ? hostWorker.tunnelProvider : h.tunnel;
    const tunnelLabel = _formatTunnelProvider(provRaw, 'Default');
    tunnelVal.textContent = tunnelLabel;
    tunnelVal.title = (isRunning && hostWorker.tunnelUrl) ? `${tunnelLabel} (${hostWorker.tunnelUrl})` : tunnelLabel;
  }
  if (viewersVal) {
    const vCount = isRunning ? (hostWorker.viewers || 0) : 0;
    viewersVal.textContent = `${vCount} ${vCount === 1 ? 'Player' : 'Players'}`;
  }

  if (isRunning) {
    if (launchBtn) {
      launchBtn.style.display = 'none';
      launchBtn.disabled = false;
      launchBtn.textContent = 'Launch Session';
    }
    if (stopBtn) stopBtn.style.display = 'inline-block';
    if (shareBtn) shareBtn.style.display = 'inline-block';
    if (iframe) {
      iframe.style.display = 'none';
      iframe.src = '';
    }
    if (previewImg) {
      const targetPort = Math.max(1, Math.min(65535, parseInt((hostWorker && hostWorker.port) || _getAutoHostPort(), 10) || 3000));
      if (window._autoMonitorPreviewPort !== targetPort) {
        window._autoMonitorPreviewPort = targetPort;
        if (placeholder) placeholder.style.display = 'flex';
        if (placeholderTitle) placeholderTitle.textContent = 'Connecting to Sandbox Stream...';
        if (placeholderSub) placeholderSub.textContent = 'Waiting for first 60 fps frame from isolated Xvfb display.';
        previewImg.style.opacity = '0';
        previewImg.style.display = 'block';
        previewImg.onload = () => {
          previewImg.style.opacity = '1';
          if (placeholder) placeholder.style.display = 'none';
        };
        previewImg.src = `http://localhost:${targetPort}/api/worker-preview-stream?t=${Date.now()}`;
      }
    }
  } else {
    if (launchBtn) {
      launchBtn.style.display = 'inline-block';
      launchBtn.disabled = !!isStarting;
      launchBtn.textContent = isStarting ? 'Launching...' : 'Launch Session';
      launchBtn.style.opacity = isStarting ? '0.65' : '1';
      launchBtn.style.cursor = isStarting ? 'wait' : 'pointer';
    }
    if (stopBtn) stopBtn.style.display = 'none';
    if (shareBtn) shareBtn.style.display = 'none';
    if (placeholder) placeholder.style.display = 'flex';
    if (placeholderTitle) placeholderTitle.textContent = 'Isolated Sandbox Display';
    if (placeholderSub) placeholderSub.textContent = 'Headless sessions run in an isolated Xvfb display with hardware input protection. Launch to stream and preview live at 60 fps.';
    if (iframe) {
      iframe.style.display = 'none';
      iframe.src = '';
    }
    if (previewImg) {
      previewImg.style.display = 'none';
      previewImg.style.opacity = '0';
      previewImg.onload = null;
      previewImg.removeAttribute('src');
    }
    window._autoMonitorPreviewPort = null;
  }
}

function openMonitorFullscreen() {
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  if (curStatus.running && curStatus.workerPort) {
    window.open(`http://localhost:${curStatus.workerPort}/api/worker-preview-stream`, '_blank', 'width=1280,height=720,menubar=no,toolbar=no,location=no');
    return;
  }
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const h = hosts.find(item => item.id === _selectedMonitorHostId) || hosts[0];
  const title = h ? h.name : 'Auto-Host';
  const url = `/host?auto=1&title=${encodeURIComponent(title)}`;
  window.location.href = url;
}

function openMonitorPopout() {
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  if (curStatus.running && curStatus.workerPort) {
    window.open(`http://localhost:${curStatus.workerPort}/api/worker-preview-stream`, '_blank', 'width=1280,height=720,menubar=no,toolbar=no,location=no');
    return;
  }
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const h = hosts.find(item => item.id === _selectedMonitorHostId) || hosts[0];
  const title = h ? h.name : 'Auto-Host';
  const url = `/host?auto=1&title=${encodeURIComponent(title)}`;
  window.open(url, '_blank', 'width=1280,height=720,menubar=no,toolbar=no,location=no');
}

function launchSelectedMonitorSession() {
  if (_selectedMonitorHostId) {
    launchAutoHostById(_selectedMonitorHostId);
  } else {
    deployCurrentAutoHost();
  }
}

function openAutoHostEditor() {
  const currentConfig = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const editorHtml = `
    <div id="hostEditorModal" style="position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.85); display:flex; justify-content:center; align-items:center; z-index:999999;">
      <div style="background:var(--surface); padding:20px; border-radius:12px; width:640px; max-width:92%; border:1px solid var(--border);">
        <h3 style="margin-bottom:10px; color:var(--accent);">Edit Auto-Hosts (JSON)</h3>
        <textarea id="hostEditorText" style="width:100%; height:320px; background:#000; color:#0f0; font-family:monospace; font-size:12px; padding:10px; border:1px solid #333; border-radius:6px;">${JSON.stringify(currentConfig, null, 2)}</textarea>
        <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:15px;">
          <button style="padding:8px 16px; cursor:pointer; background:transparent; border:1px solid var(--border); color:#fff; border-radius:6px;" onclick="document.getElementById('hostEditorModal').remove()">Cancel</button>
          <button style="padding:8px 16px; cursor:pointer; background:var(--accent); border:none; color:#000; border-radius:6px; font-weight:bold;" onclick="saveAutoHostConfig()">Save Changes</button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', editorHtml);
}

function saveAutoHostConfig() {
  try {
    const parsed = JSON.parse(document.getElementById('hostEditorText').value);
    if (typeof appConfig !== 'undefined') appConfig.autoHosts = parsed;
    if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
    if (typeof syncToNode === 'function') syncToNode();
    const modal = document.getElementById('hostEditorModal');
    if (modal) modal.remove();
    renderAutoHosts();
    renderMonitorInstances();
  } catch (e) {
    alert('Invalid JSON! Check for missing commas or quotes.');
  }
}

function saveAutoHost() {
  const nameInput = document.getElementById('autoName');
  const cmdInput = document.getElementById('autoCmd');
  const tunnelInput = document.getElementById('autoTunnel');
  const maxPlayersInput = document.getElementById('autoMaxPlayers');

  const name = nameInput ? nameInput.value.trim() : '';
  const cmd = cmdInput ? cmdInput.value.trim() : '';
  const tunnel = tunnelInput ? (tunnelInput.value || 'default') : 'default';
  const maxPlayers = maxPlayersInput ? (maxPlayersInput.value || '4') : '4';

  if (!name || !cmd) {
    alert('Please choose a game or provide both a Game Name and Launch Command.');
    return;
  }
  if (typeof appConfig === 'undefined') return;
  if (!appConfig.autoHosts) appConfig.autoHosts = [];

  const existing = _editingHostId
    ? appConfig.autoHosts.find(h => h.id === _editingHostId)
    : appConfig.autoHosts.find(h => h.name === name);

  if (existing) {
    existing.name = name;
    existing.cmd = cmd;
    existing.tunnel = tunnel;
    existing.maxPlayers = maxPlayers;
    existing.status = 'offline';
  } else {
    appConfig.autoHosts.push({
      id: Date.now(),
      name,
      cmd,
      tunnel,
      maxPlayers,
      status: 'offline'
    });
  }

  _editingHostId = null;
  if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
  if (typeof syncToNode === 'function') syncToNode();

  renderAutoHosts();
  renderMonitorInstances();
  switchAutoHostTab('monitor');
}

function shellQuote(s) {
  return '"' + String(s).replace(/[\\"`$]/g, (m) => '\\' + m) + '"';
}

function buildAutoHostCommand(h) {
  const tunnel = h.tunnel && h.tunnel !== 'default' ? ` --game-tunnel ${h.tunnel}` : '';
  return `./bin/start-arcade.sh --game-name ${shellQuote(h.name || 'Auto-Host')}${tunnel}`;
}

function deployCurrentAutoHost(targetHostId) {
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const targetHost = targetHostId ? hosts.find(item => item.id === targetHostId) : null;
  if (targetHost && _findWorkerForHost(curStatus, targetHost)) {
    killGame(targetHost);
    return;
  }
  const trackKey = targetHostId || _selectedMonitorHostId || '_current';
  window._autoHostLaunchingMap = window._autoHostLaunchingMap || {};
  if (window._autoHostLaunchingMap[trackKey] && Date.now() < window._autoHostLaunchingMap[trackKey]) {
    return;
  }
  window._autoHostLaunchingMap[trackKey] = Date.now() + 15000;
  if (typeof renderMonitorInstances === 'function') renderMonitorInstances();

  const nameInput = document.getElementById('autoName');
  const cmdInput = document.getElementById('autoCmd');
  const tunnelInput = document.getElementById('autoTunnel');
  const modeSel = document.getElementById('autoLaunchMode');

  const name = nameInput ? nameInput.value.trim() : '';
  const cmd = cmdInput ? cmdInput.value.trim() : '';
  const tunnel = tunnelInput ? (tunnelInput.value || 'default') : 'default';
  const mode = modeSel ? (modeSel.value || 'background') : 'background';

  if (!cmd || !name) {
    alert('Select an installed game or provide a Game Name and Command in Setup first.');
    switchAutoHostTab('setup');
    return;
  }

  saveAutoHost();

  const port = _getAutoHostPort();
  const cfgWithoutTunnel = typeof _cfgWithoutTunnel === 'function' ? _cfgWithoutTunnel() : appConfig;
  fetch('http://localhost:' + port + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfgWithoutTunnel)
  }).catch(() => { }).then(() => fetch('http://localhost:' + port + '/api/open-terminal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cmd: buildAutoHostCommand({ name, tunnel }),
      name,
      tunnel,
      mode
    })
  })).then(r => r.json()).then(d => {
    if (!d.ok) alert('Launch failed: ' + (d.reason || ''));
  }).catch(() => alert('Launch failed.'));

  switchAutoHostTab('monitor');
}

function launchAutoHostById(id) {
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const h = hosts.find(item => item.id === id);
  if (!h) return;

  const nameInput = document.getElementById('autoName');
  const cmdInput = document.getElementById('autoCmd');
  if (nameInput) nameInput.value = h.name;
  if (cmdInput) cmdInput.value = h.cmd;
  selectAutoTunnelProvider(h.tunnel || 'default');
  if (typeof selectAutoMaxPlayers === 'function') selectAutoMaxPlayers(h.maxPlayers || '4');

  deployCurrentAutoHost(h.id);
}

function editAutoHostById(id) {
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const h = hosts.find(item => item.id === id);
  if (!h) return;

  _editingHostId = id;
  const nameInput = document.getElementById('autoName');
  const cmdInput = document.getElementById('autoCmd');
  if (nameInput) nameInput.value = h.name;
  if (cmdInput) cmdInput.value = h.cmd;
  selectAutoTunnelProvider(h.tunnel || 'default');
  selectAutoMaxPlayers(h.maxPlayers || '4');

  const titleEl = document.getElementById('autoSelectedTitle');
  const metaEl = document.getElementById('autoSelectedMeta');
  if (titleEl) titleEl.textContent = h.name;
  if (metaEl) metaEl.textContent = `Editing preset: ${h.name}`;

  switchAutoHostTab('setup');
}

async function deleteAutoHostById(id) {
  const showConfirm = typeof showAppConfirm === 'function' ? showAppConfirm : window.confirm;
  if (await showConfirm('Delete Configuration', 'Remove this saved Auto-Host configuration?', 'Delete', 'Cancel')) {
    if (typeof appConfig !== 'undefined' && appConfig.autoHosts) {
      appConfig.autoHosts = appConfig.autoHosts.filter(item => item.id !== id);
      if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
      if (typeof syncToNode === 'function') syncToNode();
      renderAutoHosts();
      renderMonitorInstances();
    }
  }
}

function onAutoHostPresetSelected(val) {
  if (val === 'new') {
    _editingHostId = null;
    const nameInput = document.getElementById('autoName');
    const cmdInput = document.getElementById('autoCmd');
    if (nameInput) nameInput.value = '';
    if (cmdInput) cmdInput.value = '';
    switchAutoHostTab('setup');
  } else {
    editAutoHostById(Number(val));
  }
}

async function copyActiveArcadeLink(ev) {
  const btn = (ev && ev.currentTarget) ? ev.currentTarget : (typeof event !== 'undefined' && event && event.currentTarget ? event.currentTarget : null);
  const flashBtn = (msg) => {
    if (btn && btn.tagName === 'BUTTON') {
      const prev = btn.textContent;
      btn.textContent = msg;
      setTimeout(() => { btn.textContent = prev; }, 1800);
    }
  };

  const port = _getAutoHostPort();
  let curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  try {
    const freshRes = await fetch(`http://localhost:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
    if (freshRes.ok) {
      curStatus = await freshRes.json();
      if (typeof currentGameStatus !== 'undefined') Object.assign(currentGameStatus, curStatus);
    }
  } catch (_) { }

  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const selHost = hosts.find(item => item.id === _selectedMonitorHostId) || null;
  const selWorker = _findWorkerForHost(curStatus, selHost);
  const rawUrl = (selWorker && selWorker.tunnelUrl) || curStatus.tunnelUrl || '';
  if (!rawUrl) {
    flashBtn('Tunnel Not Ready');
    return;
  }
  const cleanUrl = rawUrl.replace(/\/$/, '');
  try {
    const probe = await fetch(cleanUrl, { method: 'HEAD', signal: AbortSignal.timeout(2500) });
    if (!probe.ok && probe.status >= 400) {
      flashBtn('Link Not Live Yet');
      return;
    }
  } catch (_) {
    flashBtn('Link Not Live Yet');
    return;
  }

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(cleanUrl).then(() => flashBtn('Copied!')).catch(() => {
      alert('Share URL: ' + cleanUrl);
    });
  } else {
    alert('Share URL: ' + cleanUrl);
  }
}

function openAutoHostTerminal() {
  deployCurrentAutoHost(h.id);
}

async function killGame(explicitHost) {
  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];
  const selHost = explicitHost || hosts.find(item => item.id === _selectedMonitorHostId) || null;
  const selWorker = _findWorkerForHost(curStatus, selHost);
  const showConfirm = typeof showAppConfirm === 'function' ? showAppConfirm : window.confirm;
  const label = selHost ? selHost.name : 'the running game session';
  if (await showConfirm('Stop Game', `Stop ${label}?`, 'Stop', 'Cancel')) {
    const port = _getAutoHostPort();
    await fetch(`http://localhost:${port}/api/restart-game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        command: 'KILL_ONLY',
        workerPort: selWorker ? selWorker.port : undefined,
        presetName: selHost ? selHost.name : undefined
      })
    }).catch(() => { });
    if (selHost && window._autoHostLaunchingMap) delete window._autoHostLaunchingMap[selHost.id];
    if (typeof currentGameStatus !== 'undefined' && Array.isArray(currentGameStatus.workers) && selWorker) {
      currentGameStatus.workers = currentGameStatus.workers.filter(w => w.port !== selWorker.port);
      currentGameStatus.running = currentGameStatus.workers.length > 0;
    }
    if (typeof renderMonitorInstances === 'function') renderMonitorInstances();
  }
}

function toggleAutoHost() {
  const track = document.getElementById('settingTrackAutoHost');
  if (!track) return;
  const isAuto = track.classList.toggle('on');
  localStorage.setItem('ns_auto_host', isAuto ? 'true' : 'false');
  if (typeof appConfig !== 'undefined') {
    appConfig.bootToHost = isAuto;
    appConfig.autoStartHost = isAuto;
  }
  if (typeof saveAppConfigToElectron === 'function') saveAppConfigToElectron();
  const port = _getAutoHostPort();
  fetch('http://localhost:' + port + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bootToHost: isAuto })
  }).catch(() => { });
}

function renderAutoHosts() {
  const list = document.getElementById('activeAutoHostsList');
  const hosts = (typeof appConfig !== 'undefined' && appConfig.autoHosts) ? appConfig.autoHosts : [];

  const sel = document.getElementById('autoHostConfigSelector');
  if (sel) {
    let opts = '<option value="new">+ New Auto-Host</option>';
    hosts.forEach(h => {
      opts += `<option value="${h.id}">${h.name}</option>`;
    });
    sel.innerHTML = opts;
    if (_editingHostId) sel.value = String(_editingHostId);
  }

  const curStatus = (typeof currentGameStatus !== 'undefined') ? currentGameStatus : { running: false };
  const isAnyRunning = !!curStatus.running;

  const deployBtn = document.getElementById('autoDeployBtn');
  if (deployBtn) {
    if (isAnyRunning) {
      deployBtn.textContent = 'Stop Auto-Host';
      deployBtn.className = 'autohost-btn-action autohost-btn-stop';
    } else {
      deployBtn.textContent = 'Deploy Auto-Host';
      deployBtn.className = 'autohost-btn-action autohost-btn-deploy';
    }
  }

  const teleDot = document.getElementById('autoTeleDot');
  const teleText = document.getElementById('autoTeleStatusText');
  const teleDisplay = document.getElementById('autoTeleDisplay');
  const teleAudio = document.getElementById('autoTeleAudio');
  const teleTunnel = document.getElementById('autoTeleTunnel');

  if (teleDot) teleDot.classList.toggle('active', isAnyRunning);
  if (teleText) {
    if (isAnyRunning && curStatus.arcadeError) {
      teleText.textContent = `⚠ URL / Arcade Error: ${curStatus.arcadeError}`;
      teleText.style.color = '#f87171';
    } else {
      teleText.style.color = '';
      teleText.textContent = isAnyRunning
        ? 'Isolated Sandbox Active'
        : 'Standby';
    }
  }
  if (teleDisplay) {
    if (isAnyRunning && curStatus.workerDisplay) {
      teleDisplay.textContent = `Display: ${curStatus.workerDisplay}`;
      teleDisplay.style.display = 'inline-block';
    } else {
      teleDisplay.style.display = 'none';
    }
  }
  if (teleAudio) {
    if (isAnyRunning && curStatus.workerAudio) {
      teleAudio.textContent = `Audio: ${curStatus.workerAudio}`;
      teleAudio.style.display = 'inline-block';
    } else {
      teleAudio.style.display = 'none';
    }
  }
  if (teleTunnel) {
    const tLabel = isAnyRunning ? _formatTunnelProvider(curStatus.tunnelProvider, 'Default') : 'default';
    teleTunnel.textContent = `Tunnel: ${tLabel}`;
    teleTunnel.title = (isAnyRunning && curStatus.tunnelUrl) ? curStatus.tunnelUrl : tLabel;
  }

  if (_activeAutoTab === 'monitor') {
    renderMonitorInstances();
  }

  if (!list) return;

  if (hosts.length === 0) {
    list.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--muted); border: 1px dashed var(--border); border-radius: 8px;">No configurations saved yet. Select a game in the Setup tab to deploy.</div>';
    return;
  }

  let html = '';
  hosts.forEach(h => {
    const isRunning = curStatus.running && (curStatus.command === h.cmd || (curStatus.title && curStatus.title === h.name));
    const tunnelLabel = h.tunnel && h.tunnel !== 'default' ? h.tunnel : 'global default';

    html += `
      <div style="background: #0d1016; border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 14px; display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 10px; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 12px; flex: 1; min-width: 240px;">
          <div class="autohost-status-dot ${isRunning ? 'active' : ''}"></div>
          <div style="display: flex; flex-direction: column; gap: 2px; overflow: hidden;">
            <div style="font-size: 13px; font-weight: 700; color: var(--text);">${h.name}</div>
            <div style="font-size: 10px; font-family: monospace; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${h.cmd}</div>
            <div style="font-size: 10px; color: var(--muted); margin-top: 2px;">Tunnel: ${tunnelLabel} · Max Players: ${h.maxPlayers || '4'}</div>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
          ${isRunning
            ? '<button type="button" class="autohost-btn-sm danger" onclick="killGame()">Stop</button>'
            : `<button type="button" class="autohost-btn-sm primary" onclick="launchAutoHostById(${h.id})">Launch</button>`
          }
          <button type="button" class="autohost-btn-sm" onclick="editAutoHostById(${h.id})">Edit</button>
          <button type="button" class="autohost-btn-sm danger" onclick="deleteAutoHostById(${h.id})">Delete</button>
        </div>
      </div>
    `;
  });

  list.innerHTML = html;
}

// ── Import Game Modal (AppImage / EXE / ZIP) ──────────────────────────
let _importThumbBase64 = null;

function openImportGameModal() {
  const modal = document.getElementById('importGameModal');
  if (!modal) return;
  const fInp = document.getElementById('importGameFile');
  const nInp = document.getElementById('importGameName');
  const tInp = document.getElementById('importGameThumbFile');
  const tPrev = document.getElementById('importGameThumbPreview');
  const statusEl = document.getElementById('importGameStatus');
  if (fInp) fInp.value = '';
  if (nInp) nInp.value = '';
  if (tInp) tInp.value = '';
  if (tPrev) { tPrev.src = ''; tPrev.style.display = 'none'; }
  if (statusEl) statusEl.style.display = 'none';
  _importThumbBase64 = null;
  modal.classList.add('open');
}

function closeImportGameModal() {
  const modal = document.getElementById('importGameModal');
  if (modal) modal.classList.remove('open');
}

function onImportGameFilePicked(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  const nameInp = document.getElementById('importGameName');
  if (nameInp && !nameInp.value.trim()) {
    let raw = String(file.name || '').slice(0, 200)
      .replace(/\.(appimage|exe|zip|x86_64|sh)$/i, '');
    for (let i = 0; i < 6; i++) {
      const next = raw.replace(/[-_.]+(x86_64|amd64|x64|win64|win32|linux|macos|darwin|mac|portable|setup|v?\d{1,6}(?:\.\d{1,6}){0,4})$/i, '');
      if (next === raw) break;
      raw = next;
    }
    raw = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const UPPER = new Set(['hd', 'vr', '3d', '2d', 'ii', 'iii', 'iv', 'dx', 'ex']);
    nameInp.value = raw.split(' ').map(w => UPPER.has(w.toLowerCase()) ? w.toUpperCase() : (w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
  }
}

function onImportThumbPicked(input) {
  const file = input && input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    _importThumbBase64 = reader.result;
    const prev = document.getElementById('importGameThumbPreview');
    if (prev) {
      prev.src = reader.result;
      prev.style.display = 'block';
    }
  };
  reader.readAsDataURL(file);
}

async function submitImportGame() {
  const fInp = document.getElementById('importGameFile');
  const nInp = document.getElementById('importGameName');
  const statusEl = document.getElementById('importGameStatus');
  const btn = document.getElementById('importGameSubmitBtn');
  const file = fInp && fInp.files && fInp.files[0];
  if (!file) {
    alert('Please select a game file (.AppImage, .exe, or .zip) first.');
    return;
  }

  if (statusEl) {
    statusEl.textContent = 'Importing into sandboxed library & extracting metadata...';
    statusEl.style.color = 'var(--accent)';
    statusEl.style.display = 'block';
  }
  if (btn) btn.disabled = true;

  try {
    const payload = {
      name: nInp ? nInp.value.trim() : '',
      fileName: file.name,
      thumbBase64: _importThumbBase64 || null
    };

    if (file.path) {
      payload.filePath = file.path;
    } else {
      payload.fileDataBase64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
    }

    const port = _getAutoHostPort();
    const res = await fetch(`http://localhost:${port}/api/autohost/import-game`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const d = await res.json();
    if (!d || !d.ok || !d.game) {
      throw new Error((d && d.error) || 'Import failed');
    }

    await loadAutoHostGames(true);
    selectAutoGame(d.game);
    const drawer = document.getElementById('autoCustomDrawer');
    if (drawer) drawer.style.display = 'flex';
    closeImportGameModal();
  } catch (e) {
    if (statusEl) {
      statusEl.textContent = 'Error: ' + (e.message || 'Import failed');
      statusEl.style.color = '#ef4444';
      statusEl.style.display = 'block';
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    checkAutoHostPreflight();
  });
} else {
  checkAutoHostPreflight();
}
