/**
 * Serverless signaling shim for Nearcade Web (website/web/).
 * Uses BroadcastChannel for instant same-browser testing + Trystero/Nostr for
 * cross-device internet signaling with zero VPS/server required.
 * Does NOT affect Desktop Nearcade clients.
 */
window.createNearcadeWebSignal = function createNearcadeWebSignal(roomCode) {
  const params = new URLSearchParams(location.search);
  const customWs = params.get('ws');
  if (customWs) return new WebSocket(customWs);

  const room = String(roomCode || 'DEMO').toUpperCase();
  const isHost = location.pathname.endsWith('host.html');
  const peerId = isHost ? 'host' : ('v-' + Math.random().toString(36).slice(2, 8));
  const listeners = { open: null, message: null };
  let closed = false;
  let hostSeen = false;
  const knownViewers = new Set();

  const emitLocal = (obj) => {
    if (closed || !listeners.message) return;
    listeners.message({ data: JSON.stringify(obj) });
  };

  // Same-browser transport (Split Lab / two tabs on same origin)
  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(`nearcade-web-${room}`) : null;
  let sendNet = null;

  const publish = (obj) => {
    const payload = { ...obj, _from: peerId, _room: room };
    if (bc) {
      try { bc.postMessage(payload); } catch (_) {}
    }
    if (sendNet) {
      try { sendNet(payload); } catch (_) {}
    }
  };

  const handleIncoming = (msg) => {
    if (!msg || msg._from === peerId || msg._room !== room) return;

    if (isHost) {
      if (msg.type === 'join-viewer') {
        const vid = msg._from;
        if (!knownViewers.has(vid)) {
          knownViewers.add(vid);
          publish({ type: 'viewer-ready', target: vid, room, peerId: vid, hostOnline: true });
          emitLocal({ type: 'viewer-joined', peerId: vid });
        } else {
          publish({ type: 'host-online', target: vid, room });
        }
      } else if (msg.type === 'viewer-left') {
        knownViewers.delete(msg._from);
        emitLocal({ type: 'viewer-left', peerId: msg._from });
      } else if (msg.target === 'host' || !msg.target) {
        emitLocal({ ...msg, from: msg._from });
      }
    } else {
      if (msg.type === 'register-host') {
        hostSeen = true;
        emitLocal({ type: 'host-online', room });
        publish({ type: 'join-viewer', room });
      } else if (msg.type === 'host-offline') {
        hostSeen = false;
        emitLocal({ type: 'host-offline' });
      } else if (msg.target === peerId) {
        emitLocal({ ...msg, from: 'host' });
      }
    }
  };

  if (bc) bc.onmessage = (ev) => handleIncoming(ev.data);

  window.addEventListener('beforeunload', () => {
    closed = true;
    publish({ type: isHost ? 'host-offline' : 'viewer-left', room });
    if (bc) bc.close();
  });

  // Load Trystero Nostr relay signaling asynchronously for cross-device internet sessions
  import('https://esm.sh/trystero@0.20.1/nostr').then(({ joinRoom }) => {
    if (closed) return;
    const netRoom = joinRoom({ appId: 'nearcade-web-v1' }, room);
    const [sendSig, getSig] = netRoom.makeAction('sig');
    sendNet = sendSig;
    getSig((data) => handleIncoming(data));
    netRoom.onPeerJoin(() => {
      if (isHost) publish({ type: 'register-host', room });
      else publish({ type: 'join-viewer', room });
    });
    netRoom.onPeerLeave(() => {
      if (!isHost && hostSeen) emitLocal({ type: 'host-offline' });
    });
    // Announce immediately once connected
    publish({ type: isHost ? 'register-host' : 'join-viewer', room });
  }).catch((err) => {
    console.warn('[Nearcade Web] Serverless Nostr relay unavailable; using local BroadcastChannel only:', err && err.message);
  });

  const api = {
    readyState: 1,
    set onopen(fn) {
      listeners.open = fn;
      setTimeout(() => { if (!closed && fn) fn(); }, 0);
    },
    get onopen() { return listeners.open; },
    set onmessage(fn) { listeners.message = fn; },
    get onmessage() { return listeners.message; },
    send(raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch (_) { return; }
      if (msg.type === 'register-host') {
        emitLocal({ type: 'host-ready', room });
        publish({ type: 'register-host', room });
        return;
      }
      if (msg.type === 'join-viewer') {
        emitLocal({ type: 'viewer-ready', room, peerId, hostOnline: hostSeen });
        publish({ type: 'join-viewer', room });
        return;
      }
      if (!isHost && !msg.target) msg.target = 'host';
      publish(msg);
    },
    close() {
      closed = true;
      if (bc) bc.close();
    }
  };
  return api;
};
