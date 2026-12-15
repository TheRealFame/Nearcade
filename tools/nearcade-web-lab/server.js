'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const os = require('os');
const PORT = parseInt(process.env.PORT || '3099', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROM_DIRS = [
  process.env.ROM_DIR,
  path.join(os.homedir(), 'Downloads', 'nearcade-web-roms'),
  path.join(os.tmpdir(), 'nearcade-web-roms'),
].filter(Boolean);

function findDefaultRom() {
  for (const dir of ROM_DIRS) {
    try {
      const candidate = path.join(dir, 'pong1k2p.nes');
      if (fs.existsSync(candidate)) return candidate;
      const files = fs.readdirSync(dir).filter(f => /\.(nes|sfc|smc|gba|gb|gbc|md|gen|z64|n64)$/i.test(f));
      if (files.length > 0) return path.join(dir, files[0]);
    } catch (_) {}
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/rom/default.nes') {
    const romPath = findDefaultRom();
    if (!romPath) { res.writeHead(404); res.end('No external ROM found'); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Rom-Name': path.basename(romPath) });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(romPath).pipe(res);
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

// Simple room-based WebSocket signaling relay (mirrors serverless Trystero/Nostr signaling)
const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new Map(); // room -> { host: ws|null, viewers: Map<id, ws> }

function getRoom(id) {
  if (!rooms.has(id)) rooms.set(id, { host: null, viewers: new Map() });
  return rooms.get(id);
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

wss.on('connection', (ws) => {
  let role = null;
  let roomId = null;
  let peerId = 'v-' + Math.random().toString(36).slice(2, 8);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

    if (msg.type === 'register-host') {
      roomId = String(msg.room || 'DEMO').toUpperCase();
      role = 'host';
      const room = getRoom(roomId);
      room.host = ws;
      sendJson(ws, { type: 'host-ready', room: roomId });
      for (const [vid, vws] of room.viewers) {
        sendJson(ws, { type: 'viewer-joined', peerId: vid });
        sendJson(vws, { type: 'host-online', room: roomId });
      }
      return;
    }

    if (msg.type === 'join-viewer') {
      roomId = String(msg.room || 'DEMO').toUpperCase();
      role = 'viewer';
      const room = getRoom(roomId);
      room.viewers.set(peerId, ws);
      sendJson(ws, { type: 'viewer-ready', room: roomId, peerId, hostOnline: !!(room.host && room.host.readyState === 1) });
      if (room.host) sendJson(room.host, { type: 'viewer-joined', peerId });
      return;
    }

    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;

    if (role === 'host' && msg.target) {
      const targetWs = room.viewers.get(msg.target);
      sendJson(targetWs, { ...msg, from: 'host' });
    } else if (role === 'viewer' && room.host) {
      sendJson(room.host, { ...msg, from: peerId });
    }
  });

  ws.on('close', () => {
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    if (role === 'host' && room.host === ws) {
      room.host = null;
      for (const [, vws] of room.viewers) sendJson(vws, { type: 'host-offline' });
    } else if (role === 'viewer') {
      room.viewers.delete(peerId);
      if (room.host) sendJson(room.host, { type: 'viewer-left', peerId });
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Nearcade Web Lab] Running at http://localhost:${PORT}/`);
  console.log(`  Split Lab : http://localhost:${PORT}/`);
  console.log(`  Host only : http://localhost:${PORT}/host.html?room=DEMO`);
  console.log(`  Viewer    : http://localhost:${PORT}/viewer.html?room=DEMO`);
});
