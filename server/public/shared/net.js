'use strict';

// Ploink networking: gives the game clients one WebSocket-like "link", whatever the
// transport is.
//
// - Server mode: the page was served by the Ploink Node server (GET health answers
//   {ploink: true}) -> a plain WebSocket to that server.
// - PeerJS mode (e.g. static hosting): the first phone that enters a code claims the
//   PeerJS id "ploink-v1-<mode>-<code>" and becomes the host; the game hub runs in its
//   browser. Everyone else gets "unavailable-id" and connects to that host directly via
//   WebRTC. PeerJS' public broker is only used to find each other.
//
// A link behaves like a WebSocket: addEventListener('open' | 'message' | 'close'),
// send(string), close(), readyState (1 = open). link.role is 'server', 'host' or 'guest'.
// Force a transport with ?net=server or ?net=p2p. ?netdebug shows a log of the connection
// steps on screen (for phones without a console).

(function (root) {
  const PEER_PREFIX = 'ploink-v1-';
  const HEARTBEAT_MS = 3000;
  const SILENCE_TIMEOUT_MS = 12_000;
  const CONNECT_TIMEOUT_MS = 12_000;
  const HB = '{"type":"__hb"}';

  const DEBUG = /[?&]netdebug\b/.test(location.search);
  const LOG_LINES = 60;
  const MAX_ATTEMPTS = 8;
  const debugLines = [];
  let debugEl = null;
  /** What the connection panel (net-panel.js) shows: the current link and its WebRTC attempts. */
  const netInfo = { link: null, attempts: [], nextAttempt: 1 };
  const infoListeners = new Set();
  let infoQueued = false;
  /** Tell the panel something changed (batched to one call per task). */
  function infoChanged() {
    if (infoQueued) return;
    infoQueued = true;
    queueMicrotask(() => {
      infoQueued = false;
      for (const fn of infoListeners) { try { fn(); } catch { /* a broken listener must not stop the others */ } }
    });
  }

  /**
   * One line in the connection log. Always kept (the menu's connection panel shows it);
   * with ?netdebug also on screen and in the console (for phones without a console).
   */
  function debug(text) {
    debugLines.unshift(`${(performance.now() / 1000).toFixed(1)}s ${text}`);
    debugLines.length = Math.min(debugLines.length, LOG_LINES);
    infoChanged();
    if (!DEBUG) return;
    console.info('[ploink net]', text);
    if (!debugEl && document.body) {
      debugEl = document.createElement('pre');
      Object.assign(debugEl.style, {
        position: 'fixed', left: '4px', bottom: '4px', zIndex: 9999, margin: 0, padding: '6px 8px',
        maxWidth: 'calc(100vw - 8px)', font: '11px/1.35 ui-monospace, monospace', whiteSpace: 'pre-wrap',
        color: '#b6ffb0', background: 'rgba(0, 0, 0, 0.75)', borderRadius: '6px', pointerEvents: 'none',
      });
      document.body.append(debugEl);
    }
    if (debugEl) debugEl.textContent = debugLines.slice(0, 16).join('\n');
  }

  /** {type, kind, protocol} of an ICE candidate, without the address itself. */
  function candidateInfo(c) {
    const addr = c.address || c.ip || '';
    let kind = 'hidden';
    if (/\.local$/i.test(addr)) kind = 'mdns';
    else if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(addr)) kind = 'lan';
    else if (/^(fe80|fc|fd)/i.test(addr)) kind = 'lan6';
    else if (addr.includes(':')) kind = 'v6';
    else if (addr) kind = 'public';
    const info = { type: c.candidateType || c.type, kind, protocol: c.protocol };
    const net = networkId(addr, kind);
    if (net) info.net = net;
    return info;
  }
  const candidateKey = (c) => `${c.type}/${c.kind}/${c.protocol}`;

  /** The first four groups of an IPv6 address (its /64 network), expanded. */
  function v6Prefix(addr) {
    const [head, tail = ''] = addr.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const groups = addr.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
    return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
  }

  /**
   * Short id of the network behind a public address: the IPv4 address (= the internet line,
   * i.e. the router) or the IPv6 /64 (= the network segment; guest networks get their own).
   * Two phones can compare it without showing the address on screen.
   */
  function networkId(addr, kind) {
    let text;
    if (kind === 'public') text = `4/${addr}`;
    else if (kind === 'v6') text = `6/${v6Prefix(addr)}`;
    else return null;
    let h = 0x811c9dc5; // FNV-1a
    for (const ch of `ploink:${text}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return h.toString(36).toUpperCase().padStart(4, '0').slice(-4);
  }

  /** Distinct candidate kinds with counts and network ids: [{type, kind, protocol, count, nets}]. */
  function groupCandidates(list) {
    const groups = new Map();
    for (const raw of list) {
      const c = candidateInfo(raw);
      const key = candidateKey(c);
      if (!groups.has(key)) groups.set(key, { type: c.type, kind: c.kind, protocol: c.protocol, count: 0, nets: [] });
      const g = groups.get(key);
      g.count += 1;
      if (c.net && !g.nets.includes(c.net)) g.nets.push(c.net);
    }
    return [...groups.values()];
  }

  /**
   * Which paths this device offers on its own, measured with a throwaway WebRTC connection
   * to a public STUN server (nothing is sent to other players). Resolves within ~3 s to
   * {candidates: groups, error}.
   */
  function probeNetwork() {
    return new Promise((resolve) => {
      let pc;
      try {
        pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      } catch (err) {
        resolve({ candidates: [], error: 'WebRTC nicht verfügbar' });
        return;
      }
      const found = [];
      let done = false;
      const finish = (error = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.close();
        resolve({ candidates: groupCandidates(found), error });
      };
      const timer = setTimeout(() => finish(), 3000);
      pc.onicecandidate = (e) => {
        if (!e.candidate) return finish();
        const c = e.candidate;
        // Older Safari has no address/type fields on RTCIceCandidate: read the SDP line.
        const parts = (c.candidate || '').split(' ');
        found.push({
          address: c.address || parts[4],
          type: c.type || parts[7],
          protocol: (c.protocol || parts[2] || '').toLowerCase(),
        });
      };
      pc.createDataChannel('probe');
      pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch((err) => finish(String(err && err.message || err)));
    });
  }

  /** "host/mdns/udp, srflx/public/udp x2" or "none" (for the log). */
  const summarize = (groups) => groups.map((g) => candidateKey(g) + (g.count > 1 ? ` x${g.count}` : '')).join(', ') || 'none';

  /**
   * Follow one WebRTC connection attempt (the path between two phones) for the connection
   * panel and the log: ICE state, which paths both sides offered and which one is used.
   * PeerJS closes the RTCPeerConnection before it reports "failed", so the stats are sampled
   * while ICE is still checking.
   */
  function trackAttempt(conn, side) {
    const attempt = {
      id: netInfo.nextAttempt++, side, startedAt: Date.now(), endedAt: null,
      ice: 'new', open: false, outcome: null, error: null, local: null, remote: null, used: null,
    };
    netInfo.attempts.unshift(attempt);
    netInfo.attempts.length = Math.min(netInfo.attempts.length, MAX_ATTEMPTS);
    infoChanged();

    let timer = null;
    let reported = false;
    const sample = async () => {
      const pc = conn.peerConnection;
      if (!pc || pc.signalingState === 'closed') return;
      try {
        const stats = await pc.getStats();
        const local = [];
        const remote = [];
        let pair = null;
        let selectedId = null;
        stats.forEach((s) => {
          if (s.type === 'local-candidate') local.push(s);
          else if (s.type === 'remote-candidate') remote.push(s);
          else if (s.type === 'transport' && s.selectedCandidatePairId) selectedId = s.selectedCandidatePairId;
          else if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
        });
        // The transport names the pair in use; Safari only marks it as nominated.
        if (selectedId && stats.get(selectedId)) pair = stats.get(selectedId);
        attempt.local = groupCandidates(local);
        attempt.remote = groupCandidates(remote);
        const l = pair && stats.get(pair.localCandidateId);
        const r = pair && stats.get(pair.remoteCandidateId);
        if (l && r) attempt.used = { local: candidateInfo(l), remote: candidateInfo(r) };
        infoChanged();
      } catch { /* connection already gone */ }
    };
    const stop = () => {
      clearInterval(timer);
      timer = null;
    };
    const report = () => {
      if (reported) return;
      reported = true;
      if (!attempt.local) return debug(`${side}: no ICE stats`);
      debug(`${side}: remote offered ${summarize(attempt.remote)}`);
      debug(`${side}: local offered ${summarize(attempt.local)}`);
      if (attempt.used) debug(`${side}: using ${candidateKey(attempt.used.local)} -> ${candidateKey(attempt.used.remote)}`);
    };
    const end = (outcome) => {
      if (attempt.endedAt) return;
      stop();
      attempt.endedAt = Date.now();
      attempt.outcome = attempt.outcome || outcome;
      report();
      infoChanged();
    };
    timer = setInterval(sample, 700);
    conn.on('iceStateChanged', async (state) => {
      debug(`${side}: ICE ${state}`);
      attempt.ice = state;
      infoChanged();
      if (state === 'connected' || state === 'completed') {
        stop();
        await sample();
        report();
        setTimeout(sample, 1500); // the pair in use is sometimes named only a moment later
      } else if (state === 'failed') {
        end('failed');
      }
    });
    conn.on('open', () => {
      attempt.open = true;
      infoChanged();
    });
    conn.on('error', (err) => {
      attempt.error = err && err.type ? err.type : String(err);
      if (attempt.error === 'negotiation-failed') attempt.outcome = 'failed';
      infoChanged();
    });
    // Closed before it ever opened without an ICE failure: the link gave up waiting.
    conn.on('close', () => end(attempt.open ? 'closed' : 'timeout'));
  }

  // Read lazily: Pong switches rooms without reloading the page.
  const currentHash = () => location.hash.replace(/^#/, '');

  /** 'server' | 'p2p' | 'auto' (server when the page comes from the Ploink server). */
  function chosenTransport() {
    const forced = new URLSearchParams(location.search).get('net');
    return forced === 'server' || forced === 'p2p' ? forced : 'auto';
  }

  /** Two-digit room code from "#42". */
  function roomCodeFromHash() {
    const m = /^(\d{2})$/.exec(currentHash());
    return m ? m[1] : '';
  }

  let serverDetection = null;
  /** Resolves to true when the page is served by the Ploink game server. */
  function detectServer() {
    if (!serverDetection) {
      serverDetection = (async () => {
        if (location.protocol === 'file:') return false;
        try {
          const res = await fetch('health', { cache: 'no-store' });
          if (!res.ok) return false;
          const body = await res.json();
          return !!(body && body.ploink === true);
        } catch {
          return false;
        }
      })();
    }
    return serverDetection;
  }

  const scripts = new Map();
  /** Load a classic script once (vendor libraries, optional modules). */
  function loadScript(src) {
    if (!scripts.has(src)) {
      scripts.set(src, new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = () => resolve();
        script.onerror = () => {
          scripts.delete(src);
          reject(new Error(`${src} could not be loaded`));
        };
        document.head.append(script);
      }));
    }
    return scripts.get(src);
  }

  /** The hub side of a connection, shaped like a "ws" server socket. */
  class HubSocket {
    constructor(sendFn, closeFn) {
      this.OPEN = 1;
      this.readyState = 1;
      this.listeners = { message: [], close: [] };
      this.sendFn = sendFn;
      this.closeFn = closeFn;
    }

    on(event, fn) {
      (this.listeners[event] ||= []).push(fn);
    }

    send(data) {
      if (this.readyState === 1) this.sendFn(data);
    }

    close() {
      if (this.readyState !== 1) return;
      this.closeFn();
      this.markClosed();
    }

    emit(event, data) {
      for (const fn of this.listeners[event] || []) fn(data);
    }

    markClosed() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close');
    }
  }

  /**
   * Wrap a peer connection (host side) for a game hub, with heartbeats. `conn` is a
   * PeerJS DataConnection or anything with the same on('data'|'close'|'error'), send, close.
   */
  function hubSocketFromConnection(conn) {
    let lastSeen = Date.now();
    const sock = new HubSocket((data) => conn.send(data), () => conn.close());
    const beat = setInterval(() => {
      if (Date.now() - lastSeen > SILENCE_TIMEOUT_MS) {
        conn.close();
        finish();
        return;
      }
      try { conn.send(HB); } catch { finish(); }
    }, HEARTBEAT_MS);
    function finish() {
      clearInterval(beat);
      sock.markClosed();
    }
    conn.on('data', (data) => {
      lastSeen = Date.now();
      if (data === HB) return;
      sock.emit('message', String(data));
    });
    conn.on('close', finish);
    conn.on('error', finish);
    return sock;
  }

  class Link extends EventTarget {
    constructor(options) {
      super();
      this.options = options;
      this.readyState = 0;
      this.role = null;
      this.transport = null;
      this.ws = null;
      this.peer = null;
      this.conn = null;
      this.loopback = null;
      this.timers = [];
      this.cleanups = [];
      this.start().catch((err) => {
        console.warn('[ploink] connection failed:', err && err.message ? err.message : err);
      debug(`connection failed: ${err && (err.message || err.type) ? err.message || err.type : err}`);
        this.finish();
      });
    }

    async start() {
      const choice = chosenTransport();
      const useServer = choice === 'server' || (choice === 'auto' && await detectServer());
      debug(`transport: ${useServer ? 'server' : 'p2p'} · room ${this.options.mode}-${this.options.code}`);
      if (useServer) {
        this.transport = 'server';
        this.startServer();
        return;
      }
      this.transport = 'peerjs';
      await loadScript('vendor/peerjs-1.5.5.min.js');
      if (this.readyState === 3) return;
      await this.startPeer();
    }

    // ------------------------------------------------------------------ server
    startServer() {
      if (this.readyState === 3) return;
      this.role = 'server';
      const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${protocol}://${location.host}${this.options.wsPath}`);
      this.ws = ws;
      ws.addEventListener('open', () => this.opened());
      ws.addEventListener('message', (e) => this.receive(e.data));
      ws.addEventListener('close', () => this.finish());
    }

    // ----------------------------------------------------------------- PeerJS
    peerId() {
      return `${PEER_PREFIX}${this.options.mode}-${this.options.code}`;
    }

    startPeer() {
      return new Promise((resolve, reject) => {
        const peer = new root.Peer(this.peerId(), { debug: 1 });
        this.peer = peer;
        const timeout = setTimeout(() => reject(new Error('broker timeout')), CONNECT_TIMEOUT_MS);
        this.timers.push(timeout);
        peer.on('open', () => {
          clearTimeout(timeout);
          if (this.role === 'host') {
            debug('host: back on the broker');
            return;
          }
          debug('host: got the room id, hosting');
          this.hostGame();
          peer.on('connection', (conn) => {
            debug('host: a guest is connecting');
            trackAttempt(conn, 'host');
            conn.on('open', () => {
              debug('host: guest connected');
              this.acceptPeer(conn);
            });
            conn.on('error', (err) => debug(`host: guest error ${err && err.type ? err.type : err}`));
          });
          // Keep the id reserved on the broker so new guests can still find us.
          peer.on('disconnected', () => {
            debug('host: lost the broker, reconnecting');
            if (!peer.destroyed) setTimeout(() => !peer.destroyed && peer.reconnect(), 1000);
          });
          resolve();
        });
        peer.on('error', (err) => {
          clearTimeout(timeout);
          debug(`peer error: ${err.type}`);
          if (err.type === 'unavailable-id' && !this.role) {
            // Somebody already hosts this room: join as a guest.
            peer.destroy();
            this.joinPeerAsGuest().then(resolve, reject);
          } else if (!this.role) {
            reject(err);
          } else if (err.type === 'unavailable-id' && this.role === 'host') {
            // While this page was away (locked phone, other app) the broker gave the room
            // id to another phone, which now hosts. Staying here would leave two rooms
            // that never see each other: start over, which joins the other host as a guest.
            this.finish();
          } else {
            console.warn('[ploink] peer error:', err.type);
          }
        });
      });
    }

    joinPeerAsGuest() {
      this.role = 'guest';
      const peer = new root.Peer({ debug: 1 });
      this.peer = peer;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('host not reachable')), CONNECT_TIMEOUT_MS);
        this.timers.push(timeout);
        peer.on('error', (err) => {
          clearTimeout(timeout);
          debug(`guest: peer error ${err.type}`);
          reject(err);
          this.finish();
        });
        peer.on('open', () => {
          debug('guest: on the broker, connecting to the host');
          const conn = peer.connect(this.peerId(), { serialization: 'raw', reliable: true });
          trackAttempt(conn, 'guest');
          this.useGuestConnection(conn).then(() => {
            clearTimeout(timeout);
            resolve();
          });
        });
      });
    }

    // ------------------------------------------------------- PeerJS host/guest
    /** Run the game hub in this browser and join it through an in-memory loopback. */
    hostGame() {
      this.role = 'host';
      const hub = this.options.hub;
      if (!hub) throw new Error('no hub for this game');
      const server = new HubSocket(
        (data) => queueMicrotask(() => this.receive(data)),
        () => queueMicrotask(() => this.finish()),
      );
      this.loopback = server;
      hub.handleConnection(server);
      const destroy = () => this.finish();
      root.addEventListener('pagehide', destroy, { once: true });
      this.opened();
    }

    /**
     * Host side: a guest's connection is open; hand it to the hub. The hosting phone runs
     * exactly one room, so every paired guest joins it — whatever room code the guest's
     * page happened to pick before scanning (otherwise host and guest end up alone in
     * two different rooms on the same hub).
     */
    acceptPeer(conn) {
      const sock = hubSocketFromConnection(conn);
      const hostCode = this.options.code;
      const emit = sock.emit.bind(sock);
      sock.emit = (event, data) => {
        if (event === 'message' && typeof data === 'string' && data.includes('"join"')) {
          try {
            const msg = JSON.parse(data);
            if (msg && msg.type === 'join') data = JSON.stringify({ ...msg, code: hostCode });
          } catch { /* not JSON: leave it to the hub */ }
        }
        emit(event, data);
      };
      this.options.hub.handleConnection(sock);
    }

    /** Guest side: use `conn` (PeerJS-like) as this link's transport. Resolves on open. */
    useGuestConnection(conn) {
      this.role = 'guest';
      this.conn = conn;
      let lastSeen = Date.now();
      return new Promise((resolve) => {
        conn.on('open', () => {
          debug('guest: connected to the host');
          const beat = setInterval(() => {
            if (Date.now() - lastSeen > SILENCE_TIMEOUT_MS) {
              this.finish();
              return;
            }
            try { conn.send(HB); } catch { this.finish(); }
          }, HEARTBEAT_MS);
          this.timers.push(beat);
          this.opened();
          resolve();
        });
        conn.on('data', (data) => {
          lastSeen = Date.now();
          if (data !== HB) this.receive(String(data));
        });
        conn.on('close', () => {
          debug('guest: connection closed');
          this.finish();
        });
        conn.on('error', (err) => {
          debug(`guest: connection error ${err && err.type ? err.type : err}`);
          this.finish();
        });
      });
    }

    onCleanup(fn) {
      this.cleanups.push(fn);
    }

    // ----------------------------------------------------------------- common
    opened() {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      infoChanged();
      this.dispatchEvent(new Event('open'));
      requestWakeLock();
    }

    receive(data) {
      if (this.readyState !== 1) return;
      this.dispatchEvent(new MessageEvent('message', { data }));
    }

    send(data) {
      if (this.readyState !== 1) return;
      if (this.ws) this.ws.send(data);
      else if (this.loopback) {
        const server = this.loopback;
        queueMicrotask(() => server.emit('message', data));
      } else if (this.conn) this.conn.send(data);
    }

    close() {
      this.finish();
    }

    finish() {
      if (this.readyState === 3) return;
      debug(`link closed (${this.role || 'no role'})`);
      this.readyState = 3;
      this.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
      this.cleanups.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
      if (this.ws && this.ws.readyState <= 1) this.ws.close();
      if (this.loopback) this.loopback.markClosed();
      if (this.conn) this.conn.close();
      if (this.peer && !this.peer.destroyed) this.peer.destroy();
      this.dispatchEvent(new Event('close'));
    }
  }

  let wakeLock = null;
  async function requestWakeLock() {
    // Keeps the screen on; especially important for the hosting phone.
    try {
      if ('wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch { /* not supported, denied or no secure context */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') requestWakeLock();
  });

  // Offline cache (needs a secure context): the site loads instantly on later visits.
  // Playing still needs internet for the PeerJS broker.
  // Only on static hosting: next to the Node server (often localhost:<port> shared with
  // other projects) a lingering worker would cache foreign files.
  if ('serviceWorker' in navigator && root.isSecureContext && location.protocol !== 'file:') {
    detectServer().then((isServer) => {
      if (!isServer) navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  root.PloinkNet = {
    /**
     * @param {{mode: 'pong'|'blaster'|'gallery', code: string, wsPath: string, hub: object}} options
     */
    open: (options) => {
      const link = new Link(options);
      netInfo.link = link;
      if (DEBUG) root.PloinkNet.lastLink = link; // for poking at it from the console
      infoChanged();
      return link;
    },
    /** Snapshot for the connection panel (net-panel.js). */
    info() {
      const link = netInfo.link;
      const peer = link && link.peer;
      return {
        transport: link ? link.transport : null, // 'server' | 'peerjs' | null (not decided yet)
        role: link ? link.role : null, // 'server' | 'host' | 'guest' | null
        state: link ? link.readyState : null, // 0 connecting, 1 open, 3 closed
        mode: link ? link.options.mode : null,
        code: link ? link.options.code : null,
        peerId: link ? link.peerId() : null,
        broker: peer ? (peer.destroyed ? 'gone' : peer.disconnected ? 'lost' : peer.open ? 'ok' : 'connecting') : null,
        attempts: netInfo.attempts.map((a) => ({ ...a })),
        log: debugLines.slice(),
      };
    },
    probeNetwork,
    /** Call fn whenever the connection info changes; returns an unsubscribe function. */
    onInfo(fn) {
      infoListeners.add(fn);
      return () => infoListeners.delete(fn);
    },
    detectServer,
    roomCodeFromHash,
    loadScript,
    hubSocketFromConnection,
  };

})(typeof self !== 'undefined' ? self : this);
