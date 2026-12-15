'use strict';

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

/**
 * Manages virtual extended displays across platforms (Linux KDE Wayland, wlroots,
 * Windows/macOS virtual display adapters) and binds them to paired devices.
 */
class VirtualDisplayManager {
  constructor(configDir) {
    this._configDir = configDir || path.join(os.homedir(), '.config', 'Nearcade');
    this._storePath = path.join(this._configDir, 'virtual_displays.json');
    this._processes = new Map(); // id -> { proc, outputName, startedAt }
    this._displays = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this._storePath)) {
        const parsed = JSON.parse(fs.readFileSync(this._storePath, 'utf8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.warn('[VirtualDisplay] Failed to read virtual_displays.json:', e.message);
    }
    return [];
  }

  _save() {
    try {
      if (!fs.existsSync(this._configDir)) fs.mkdirSync(this._configDir, { recursive: true });
      fs.writeFileSync(this._storePath, JSON.stringify(this._displays, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error('[VirtualDisplay] Failed to save virtual_displays.json:', e.message);
    }
  }

  _sanitizeName(name) {
    const clean = String(name || 'NearcadeDisplay').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
    return clean || 'NearcadeDisplay';
  }

  _findFreePort() {
    return new Promise((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => resolve(port));
      });
      srv.on('error', () => resolve(5990 + Math.floor(Math.random() * 100)));
    });
  }

  _exec(cmd, args, timeoutMs = 4000) {
    return new Promise((resolve) => {
      execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', err });
      });
    });
  }

  async _computePositionCoords(position, width, height) {
    // Default right-of-primary fallback; on KDE Wayland query kscreen-doctor for exact bounding box
    if (process.platform === 'linux') {
      const res = await this._exec('kscreen-doctor', ['-o']);
      if (res.ok && res.stdout) {
        let minX = 0, maxX = 0, minY = 0, maxY = 0;
        const matches = [...res.stdout.matchAll(/Geometry:\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)/g)];
        for (const m of matches) {
          const x = parseInt(m[1], 10);
          const y = parseInt(m[2], 10);
          const w = parseInt(m[3], 10);
          const h = parseInt(m[4], 10);
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x + w);
          maxY = Math.max(maxY, y + h);
        }
        if (matches.length > 0) {
          if (position === 'left') return { x: minX - width, y: 0 };
          if (position === 'above') return { x: 0, y: minY - height };
          if (position === 'below') return { x: 0, y: maxY };
          return { x: maxX, y: 0 };
        }
      }
    }
    if (position === 'left') return { x: -width, y: 0 };
    if (position === 'above') return { x: 0, y: -height };
    if (position === 'below') return { x: 0, y: 1080 };
    return { x: 1920, y: 0 };
  }

  list() {
    return this._displays.map((d) => ({
      ...d,
      active: this._processes.has(d.id),
      runtime: this._processes.get(d.id) ? {
        outputName: this._processes.get(d.id).outputName,
        startedAt: this._processes.get(d.id).startedAt
      } : null
    }));
  }

  get(id) {
    const found = this._displays.find((d) => d.id === id);
    if (!found) return null;
    return { ...found, active: this._processes.has(found.id) };
  }

  getByBoundDevice(deviceId) {
    if (!deviceId) return null;
    const found = this._displays.find((d) => d.boundDeviceId === deviceId);
    if (!found) return null;
    return { ...found, active: this._processes.has(found.id) };
  }

  create(spec = {}) {
    const width = Math.max(640, Math.min(7680, parseInt(spec.width, 10) || 1920));
    const height = Math.max(480, Math.min(4320, parseInt(spec.height, 10) || 1200));
    const fps = Math.max(15, Math.min(240, parseInt(spec.fps, 10) || 60));
    const scale = Math.max(0.5, Math.min(4, parseFloat(spec.scale) || 1));
    const safeName = this._sanitizeName(spec.name || `Display${this._displays.length + 1}`);
    const entry = {
      id: 'vd-' + crypto.randomBytes(6).toString('hex'),
      name: safeName,
      width,
      height,
      fps,
      scale,
      position: ['right', 'left', 'above', 'below'].includes(spec.position) ? spec.position : 'right',
      loopbackOnly: spec.loopbackOnly !== false,
      allowInput: spec.allowInput !== false,
      forwardAudio: spec.forwardAudio === true,
      boundDeviceId: spec.boundDeviceId || null,
      createdAt: Date.now()
    };
    this._displays.push(entry);
    this._save();
    return { ...entry, active: false };
  }

  update(id, patch = {}) {
    const idx = this._displays.findIndex((d) => d.id === id);
    if (idx === -1) return null;
    const cur = this._displays[idx];
    const next = {
      ...cur,
      ...(patch.name !== undefined ? { name: this._sanitizeName(patch.name) } : {}),
      ...(patch.width !== undefined ? { width: Math.max(640, Math.min(7680, parseInt(patch.width, 10) || cur.width)) } : {}),
      ...(patch.height !== undefined ? { height: Math.max(480, Math.min(4320, parseInt(patch.height, 10) || cur.height)) } : {}),
      ...(patch.fps !== undefined ? { fps: Math.max(15, Math.min(240, parseInt(patch.fps, 10) || cur.fps)) } : {}),
      ...(patch.position !== undefined ? { position: patch.position, positionApplied: false } : {}),
      ...(patch.positionApplied !== undefined ? { positionApplied: !!patch.positionApplied } : {}),
      ...(patch.loopbackOnly !== undefined ? { loopbackOnly: !!patch.loopbackOnly } : {}),
      ...(patch.allowInput !== undefined ? { allowInput: !!patch.allowInput } : {}),
      ...(patch.forwardAudio !== undefined ? { forwardAudio: !!patch.forwardAudio } : {}),
      ...(patch.boundDeviceId !== undefined ? { boundDeviceId: patch.boundDeviceId || null } : {})
    };
    this._displays[idx] = next;
    this._save();
    return { ...next, active: this._processes.has(id) };
  }

  unbindDevice(deviceId) {
    let changed = false;
    this._displays = this._displays.map((d) => {
      if (d.boundDeviceId === deviceId) {
        changed = true;
        return { ...d, boundDeviceId: null };
      }
      return d;
    });
    if (changed) this._save();
  }

  async remove(id) {
    await this.stop(id);
    const before = this._displays.length;
    this._displays = this._displays.filter((d) => d.id !== id);
    if (this._displays.length !== before) this._save();
    return this._displays.length !== before;
  }

  async setupAdbReverse(serverPort) {
    if (!serverPort) return { ok: false, reason: 'missing port' };
    return await this._exec('adb', ['reverse', `tcp:${serverPort}`, `tcp:${serverPort}`], 3000);
  }

  _getPhysicalOutputs(cleanKs) {
    const blocks = String(cleanKs || '').split(/Output:\s+\d+\s+/).slice(1);
    const list = [];
    for (const b of blocks) {
      const nameMatch = b.match(/^(\S+)/);
      if (!nameMatch) continue;
      const name = nameMatch[1];
      if (name.startsWith('Virtual-')) continue;
      if (!/\benabled\b/.test(b)) continue;
      const g = b.match(/Geometry:\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)/);
      if (!g) continue;
      list.push({
        name,
        x: parseInt(g[1], 10),
        y: parseInt(g[2], 10),
        w: parseInt(g[3], 10),
        h: parseInt(g[4], 10)
      });
    }
    return list;
  }

  async _ensureVkmsLayout(disp, cleanKsInput = null) {
    if (process.platform !== 'linux') return;
    let cleanKs = cleanKsInput;
    if (!cleanKs) {
      const ksOut = await this._exec('kscreen-doctor', ['-o']);
      if (!ksOut.ok) return;
      cleanKs = (ksOut.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
    }
    const v1Block = cleanKs.split(/Output:\s+\d+\s+/).find((b) => b.startsWith('Virtual-1')) || '';
    if (!v1Block) return;
    const phys = this._getPhysicalOutputs(cleanKs);
    if (phys.length === 0) return;

    const minX = Math.min(...phys.map((p) => p.x));
    const maxX = Math.max(...phys.map((p) => p.x + p.w));
    const minY = Math.min(...phys.map((p) => p.y));
    const maxY = Math.max(...phys.map((p) => p.y + p.h));

    const pos = disp.position || 'above';
    const args = [];
    if (!/\benabled\b/.test(v1Block)) args.push('output.Virtual-1.enable');
    const modeRegex = new RegExp(`(\\d+):${disp.width}x${disp.height}@(?:59|60|${disp.fps})`);
    const modeMatch = v1Block.match(modeRegex);
    const curGeom = v1Block.match(/Geometry:\s*(-?\d+),(-?\d+)\s+(\d+)x(\d+)/);
    const curW = curGeom ? parseInt(curGeom[3], 10) : 0;
    const curH = curGeom ? parseInt(curGeom[4], 10) : 0;
    if (modeMatch && (curW !== disp.width || curH !== disp.height)) {
      args.push(`output.Virtual-1.mode.${modeMatch[1]}`);
    }

    let targetVx = Math.max(0, Math.round((minX + maxX - disp.width) / 2));
    let targetVy = 0;
    let physShiftY = 0;
    if (pos === 'above') {
      targetVy = 0;
      physShiftY = disp.height - minY;
    } else if (pos === 'below') {
      physShiftY = -minY;
      targetVy = maxY + physShiftY;
    } else if (pos === 'left') {
      physShiftY = -minY;
      targetVx = 0;
    } else {
      physShiftY = -minY;
      targetVx = maxX;
    }

    let needsMove = !/\benabled\b/.test(v1Block) || (curW !== disp.width || curH !== disp.height);
    if (curGeom) {
      const cx = parseInt(curGeom[1], 10);
      const cy = parseInt(curGeom[2], 10);
      if (cx !== targetVx || cy !== targetVy) needsMove = true;
    } else {
      needsMove = true;
    }

    if (physShiftY !== 0) {
      needsMove = true;
      for (const p of phys) {
        args.push(`output.${p.name}.position.${p.x},${p.y + physShiftY}`);
      }
    }
    if (needsMove) {
      args.push(`output.Virtual-1.position.${targetVx},${targetVy}`);
    }
    if (args.length > 0) {
      await this._exec('kscreen-doctor', args);
    }
    const totalW = Math.max(maxX, targetVx + disp.width);
    const totalH = Math.max(maxY + physShiftY, targetVy + disp.height);
    this._activeBounds = { vx: targetVx, vy: targetVy, vw: disp.width, vh: disp.height, totalW, totalH };
  }

  getActiveDisplayBounds() {
    return this._activeBounds || null;
  }

  async start(id, serverPort = 3000) {
    const disp = this._displays.find((d) => d.id === id);
    if (!disp) throw new Error('Virtual display not found');
    if (this._processes.has(id)) {
      if (disp.loopbackOnly) this.setupAdbReverse(serverPort).catch(() => {});
      return this.get(id);
    }

    let proc = null;
    let outputName = `Virtual-${disp.name}`;
    let vncPort = null;
    let vncPass = null;
    let useVkms = false;

    if (process.platform === 'linux') {
      const ksOut = await this._exec('kscreen-doctor', ['-o']);
      const cleanKs = (ksOut.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
      const hasVirtual1 = ksOut.ok && /Output:\s+\d+\s+Virtual-1\b/.test(cleanKs);
      const drmBin = path.join(__dirname, 'drm_tiles_capture');
      const hasDrmBin = fs.existsSync(drmBin);
      let hasCap = false;
      if (hasVirtual1 && hasDrmBin) {
        const capBin = fs.existsSync('/usr/sbin/getcap') ? '/usr/sbin/getcap' : 'getcap';
        const capRes = await this._exec(capBin, [drmBin], 1500);
        hasCap = capRes.ok && capRes.stdout.includes('cap_sys_admin');
      }

      if (hasVirtual1 && hasCap) {
        useVkms = true;
        outputName = 'Virtual-1';
        await this._exec('pkill', ['-f', `krfb-virtualmonitor.*--name ${disp.name}`], 2000);
        await this._ensureVkmsLayout(disp, cleanKs);
      } else {
        const hasKrfb = (await this._exec('which', ['krfb-virtualmonitor'])).ok;
        if (hasKrfb) {
          await this._exec('pkill', ['-f', `krfb-virtualmonitor.*--name ${disp.name}`], 2000);
          await new Promise((r) => setTimeout(r, 250));
          vncPort = await this._findFreePort();
          vncPass = crypto.randomBytes(12).toString('hex');
          const coords = await this._computePositionCoords(disp.position, disp.width, disp.height);
          proc = spawn('krfb-virtualmonitor', [
            '--resolution', `${disp.width}x${disp.height}`,
            '--name', disp.name,
            '--port', String(vncPort),
            '--password', vncPass,
            '--scale', String(disp.scale || 1)
          ], { stdio: ['ignore', 'pipe', 'pipe'] });

          proc.on('exit', () => {
            this._processes.delete(id);
          });

          await new Promise((r) => setTimeout(r, 900));
          if (!disp.positionApplied) {
            await this._exec('kscreen-doctor', [
              `output.${outputName}.enable`,
              `output.${outputName}.position.${coords.x},${coords.y}`
            ]);
            this.update(id, { positionApplied: true });
          } else {
            await this._exec('kscreen-doctor', [
              `output.${outputName}.enable`
            ]);
          }
        } else {
          // Fallback for Hyprland/Sway wlroots compositors
          const hypr = await this._exec('hyprctl', ['output', 'create', 'headless', disp.name]);
          if (!hypr.ok) {
            await this._exec('swaymsg', ['create_output']);
          }
        }
      }
    }

    this._processes.set(id, { proc, outputName, useVkms, vncPort, vncPass, startedAt: Date.now() });
    if (disp.loopbackOnly) {
      this.setupAdbReverse(serverPort).catch(() => {});
    }
    return this.get(id);
  }

  getConnectionInfo(id) {
    const entry = this._processes.get(id);
    if (!entry) return null;
    return { outputName: entry.outputName, useVkms: !!entry.useVkms, vncPort: entry.vncPort, vncPass: entry.vncPass };
  }

  async _restorePhysicalMonitors() {
    if (process.platform !== 'linux') return;
    const ksOut = await this._exec('kscreen-doctor', ['-o']);
    const cleanKs = (ksOut.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
    const phys = this._getPhysicalOutputs(cleanKs);
    const args = ['output.Virtual-1.disable'];
    if (phys.length > 0) {
      const minY = Math.min(...phys.map((p) => p.y));
      if (minY !== 0) {
        for (const p of phys) {
          args.push(`output.${p.name}.position.${p.x},${p.y - minY}`);
        }
      }
    }
    await this._exec('kscreen-doctor', args);
  }

  async cleanupOrphanedOutputs() {
    if (process.platform !== 'linux' || this._processes.size > 0) return;
    const ksOut = await this._exec('kscreen-doctor', ['-o']);
    const cleanKs = (ksOut.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
    const v1Block = cleanKs.split(/Output:\s+\d+\s+/).find((b) => b.startsWith('Virtual-1')) || '';
    if (v1Block && /\benabled\b/.test(v1Block)) {
      await this._restorePhysicalMonitors();
    }
  }

  async stop(id) {
    const entry = this._processes.get(id);
    if (!entry) return false;
    this._processes.delete(id);
    if (entry.proc && !entry.proc.killed) {
      try { entry.proc.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => {
        try { if (entry.proc && !entry.proc.killed) entry.proc.kill('SIGKILL'); } catch (_) {}
      }, 2000);
    }
    if (entry.useVkms) {
      await this._restorePhysicalMonitors();
    }
    return true;
  }

  async stopAll() {
    if (this._adbReverseTimer) {
      clearInterval(this._adbReverseTimer);
      this._adbReverseTimer = null;
    }
    const ids = [...this._processes.keys()];
    for (const id of ids) {
      await this.stop(id);
    }
  }

  startAdbReverseMonitor(serverPort = 3000) {
    if (this._adbReverseTimer) return;
    this._lastAdbSerials = '';
    const check = async () => {
      try {
        const res = await this._exec('adb', ['devices'], 2000);
        if (!res.ok || !res.stdout) {
          this._lastAdbSerials = '';
          return;
        }
        const serials = res.stdout
          .split('\n')
          .slice(1)
          .map((l) => l.trim())
          .filter((l) => /\tdevice$/.test(l))
          .map((l) => l.split('\t')[0])
          .sort()
          .join(',');
        if (serials && serials !== this._lastAdbSerials) {
          this._lastAdbSerials = serials;
          await this.setupAdbReverse(serverPort);
        } else if (!serials) {
          this._lastAdbSerials = '';
        }
        for (const [vdId, entry] of this._processes.entries()) {
          if (entry && entry.useVkms) {
            const disp = this._displays.find((d) => d.id === vdId);
            if (disp) await this._ensureVkmsLayout(disp);
            await this.bindVirtualInputToOutput(entry.outputName || 'Virtual-1');
          }
        }
      } catch (_) { }
    };
    check().catch(() => {});
    this._adbReverseTimer = setInterval(check, 4000);
    if (this._adbReverseTimer.unref) this._adbReverseTimer.unref();
  }

  isInputBoundToOutput() {
    return !!this._inputBoundToOutput;
  }

  ensureInputBound() {
    if (this._inputBindPending) return;
    const now = Date.now();
    if (this._lastInputBindMs && (now - this._lastInputBindMs) < 1000) return;
    this._lastInputBindMs = now;
    this._inputBindPending = true;
    const outputName = (this._activeBounds && this._activeBounds.outputName) || 'Virtual-1';
    setTimeout(() => {
      this.bindVirtualInputToOutput(outputName)
        .catch(() => {})
        .finally(() => { this._inputBindPending = false; });
    }, 120);
  }

  async bindVirtualInputToOutput(outputName = 'Virtual-1') {
    try {
      if (!fs.existsSync('/proc/bus/input/devices')) return false;
      const raw = fs.readFileSync('/proc/bus/input/devices', 'utf8');
      const blocks = raw.split(/\n\s*\n/);
      if (!this._boundInputEvents) this._boundInputEvents = new Set();
      let anyBound = this._inputBoundToOutput || false;
      for (const blk of blocks) {
        if (!blk.includes('"Nearcade Virtual Touch"') && !blk.includes('"Nearcade Virtual Stylus"')) continue;
        const m = blk.match(/H:\s*Handlers=.*\b(event\d+)\b/);
        if (!m) continue;
        const ev = m[1];
        if (this._boundInputEvents.has(`${ev}:${outputName}`)) {
          anyBound = true;
          continue;
        }
        const res = await this._exec('qdbus6', [
          'org.kde.KWin',
          `/org/kde/KWin/InputDevice/${ev}`,
          'org.freedesktop.DBus.Properties.Set',
          'org.kde.KWin.InputDevice',
          'outputName',
          outputName
        ], 1500);
        if (res.ok) {
          this._boundInputEvents.add(`${ev}:${outputName}`);
          anyBound = true;
        }
      }
      this._inputBoundToOutput = anyBound;
      return anyBound;
    } catch (_) {
      return false;
    }
  }
}

module.exports = VirtualDisplayManager;
