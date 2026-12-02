'use strict';

// Ploink Katana-Küche client.
// One shared dojo on every phone. The own ninja is simulated here (swipes jump at once,
// no round trip); its position goes to the hub ~15 times per second and the other
// ninjas are drawn slightly in the past from those reports. Fruit paths come from the
// hub clock (PloinkNinjaHub.fruitPosition), cuts are claimed here and confirmed by the hub.

(() => {
  const HUB = window.PloinkNinjaHub;
  const SFX = window.PloinkSfx;
  const CFG = HUB.CONFIG;
  const W = CFG.width;
  const H = CFG.height;
  const FOOT = 0.5;                 // centre of a standing ninja above the floor

  // ---------------------------------------------------------------------------
  // Tunables
  // ---------------------------------------------------------------------------
  const SWIPE_PX = 24;              // finger travel that fires a jump
  const REARM_MS = 170;             // the same finger can jump again after this
  const TAP_PX = 12;
  const TAP_MAX_MS = 300;
  const POS_INTERVAL_MS = 66;
  const INTERP_DELAY_MS = 110;
  const HIT_REACH = CFG.bladeReach * 0.95;
  const ITEM_LOOK = {
    giant:  { icon: '🗡️', label: 'Riesen-Katana', rim: '#dfe7f2' },
    double: { icon: '×2', label: 'Doppelte Punkte', rim: '#ffd23f' },
    shield: { icon: '🛡️', label: 'Schild', rim: '#4dd6ff' },
    turbo:  { icon: '⚡', label: 'Turbo', rim: '#ffe156' },
    shuriken: { icon: '✦', label: 'Shuriken', rim: '#c9d3ff' },
  };
  const BIT = Object.fromEntries(Object.entries(HUB.ITEMS).map(([kind, def]) => [kind, def.bit]));
  const RECONNECT_DELAY_MS = 1200;
  const STEP = 1 / 120;
  const TRAIL_MS = 320;             // how long the light trail of a katana tip lasts
  const TUMBLE_MS = 450;
  const DOUBLE_TAP_MS = 320;            // a kicked ninja cannot cut or kick back for this long
  const NINJA_SCALE = 1.2;         // drawn a bit larger than its hit box for small screens

  const FLESH = {
    apple: '#fff3cf', orange: '#ffb347', tomato: '#ff6b4a', carrot: '#ff9f3a', eggplant: '#f1ead0',
    banana: '#fff1a6', pineapple: '#ffe066', watermelon: '#ff4d6d', golden: '#fff6b8', nest: '#c99a63',
  };
  const SKIN = {
    apple: '#e5383b', orange: '#ff9f1c', tomato: '#ff4d3d', carrot: '#ff8c1a', eggplant: '#6a3d9a',
    banana: '#ffd93d', pineapple: '#e8a33d', watermelon: '#2d8a3e', golden: '#ffd23f', nest: '#a67c52',
  };

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const canvas = $('arena');
  let ctx = canvas.getContext('2d'); // swapped briefly while drawing the cached backdrop
  const area = $('arena-wrap');
  const hint = $('gesture-hint');
  const lobby = $('lobby');
  const countdownEl = $('countdown');
  const offlineEl = $('offline');
  const toastsEl = $('toasts');

  const storage = {
    get(store, key) {
      try { return store.getItem(key); } catch { return null; }
    },
    set(store, key, value) {
      try { store.setItem(key, value); } catch { /* private mode */ }
    },
  };

  const roomCode = PloinkNet.roomCodeFromHash(); // "#42"
  if (!/^\d{2}$/.test(roomCode)) {
    location.replace('./');
    return;
  }

  // Personal bests are kept on this phone only, one per player name.
  const BEST_KEY = 'ploink-ninja-best';
  const localBests = () => {
    try { return JSON.parse(storage.get(localStorage, BEST_KEY) || '{}') || {}; } catch { return {}; }
  };
  const localBest = (name) => Math.max(0, Number(localBests()[name]) || 0);
  function saveLocalBest(name, score) {
    const all = localBests();
    if (score <= (Number(all[name]) || 0)) return false;
    all[name] = score;
    storage.set(localStorage, BEST_KEY, JSON.stringify(all));
    return true;
  }

  let token = storage.get(sessionStorage, 'ploink-ninja-token');
  if (!token) {
    token = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    storage.set(sessionStorage, 'ploink-ninja-token', token);
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let socket = null;
  let leaving = false;               // the player left on purpose: no reconnect
  let reconnectTimer = null;
  let hintTimer = null;
  let me = { id: null, name: storage.get(localStorage, 'ploink-name') || '', color: '#ffe156' };
  let state = null;                 // last 'state' message
  let startX = W / 2;
  const playerInfo = new Map();     // id -> {name, color}
  const others = new Map();         // id -> [{t, x, y, rot, air, stun, facing}]
  const fruits = new Map();         // id -> fruit (path parameters from the hub)
  const halves = [];
  const particles = [];
  const splats = [];
  const popups = [];
  const coins = [];
  let lastLava = null;              // latest lava phase from the hub (kept for the cool-down)
  let lavaPhaseSeen = 'none';
  let burnReadyAt = 0;
  let lastSizzle = 0;
  let spinTurn = 0;                 // how far the own katana turned since the last "wusch"
  let lastRot = 0;                 // little coins flying from a cut fruit into the score
  const cutSpots = new Map();       // fruit id -> where the own blade cut it (until the hub confirms)
  const items = new Map();          // id -> power-up bubble (same path formula as fruit)
  const myEffects = {};             // item kind -> active until (performance.now)
  let myStars = 0;                  // shuriken left to throw
  let nextStarCid = 1;
  const ownStars = [];              // own shuriken in flight, simulated here (no round trip)
  const otherStars = new Map();     // server id -> shuriken of other ninjas (hub clock)
  let lastTap = { t: 0 };           // for the double tap
  const trails = new Map();         // id -> recent positions [{x, y, t}] for the light trail
  const bumpCooldown = new Map();   // id -> time when the own katana may knock them again

  const ninja = {
    x: W / 2, y: FOOT, vx: 0, vy: 0, air: false, rot: 0, spinDir: 1, facing: 1,
    onPlatform: null, slashUntil: 0, stunnedUntil: 0, tumbleUntil: 0,
  };

  // Game clock: performance.now() minus all pauses, standing still while the dojo is
  // paused (an open menu pauses the round for everybody). Everything in the game runs on
  // it, so a pause freezes the picture and shifts no timer. The hub clock pauses the
  // same way, which keeps serverNow() ≈ the hub clock across pauses.
  let pausedSince = 0;              // performance.now() when the current pause began
  let pausedTotal = 0;
  let pauseChangedAt = 0;           // pongs sent before this are skewed by the pause
  const gameNow = () => (pausedSince || performance.now()) - pausedTotal;
  let clockOffset = 0;
  let bestRtt = Infinity;
  const serverNow = () => gameNow() + clockOffset;

  let cssW = 1;
  let cssH = 1;
  let dpr = 1;
  let S = 30;                        // px per world unit
  let ox = 0;                        // px of x = 0
  let gy = 0;                        // px of the floor (y = 0)
  const sx = (x) => ox + x * S;
  const sy = (y) => gy - y * S;

  // ---------------------------------------------------------------------------
  // Networking
  // ---------------------------------------------------------------------------
  function connect() {
    clearTimeout(reconnectTimer);
    // WebSocket to the Ploink server, or WebRTC to/as the hosting phone (see shared/net.js).
    const ws = PloinkNet.open({ mode: 'ninja', code: roomCode, wsPath: '/ws/ninja', hub: HUB });
    socket = ws;
    bestRtt = Infinity;
    ws.addEventListener('open', () => {
      if (ws.role === 'host') toast('📡 Du bist Gastgeber – lass diese Seite offen und das Display an.');
      send({ type: 'join', code: roomCode, name: me.name, token });
      for (let i = 0; i < 6; i++) setTimeout(ping, i * 250);
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleMessage(msg);
    });
    ws.addEventListener('close', () => {
      if (socket !== ws || leaving) return;
      socket = null;
      offlineEl.hidden = false;
      reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
    });
  }

  function send(msg) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(msg));
  }

  function ping() {
    send({ type: 'ping', t: performance.now() });
  }
  setInterval(ping, 5000);

  function handleMessage(msg) {
    switch (msg.type) {
      case 'pong': {
        const rtt = performance.now() - msg.t;
        if (pausedSince || msg.t < pauseChangedAt) break; // the hub clock stood still meanwhile
        if (rtt < bestRtt * 1.2) {
          bestRtt = Math.min(bestRtt, rtt);
          clockOffset = msg.server + rtt / 2 - gameNow();
        }
        break;
      }
      case 'joined':
        if (me.id === null) placeAtStart(msg.startX);
        me = { id: msg.you, name: msg.name, color: msg.color };
        startX = msg.startX;
        send({ type: 'best', score: localBest(me.name) });
        if (bestRtt === Infinity) clockOffset = msg.serverNow - gameNow();
        if (msg.token) {
          token = msg.token;
          storage.set(sessionStorage, 'ploink-ninja-token', token);
        }
        offlineEl.hidden = true;
        break;
      case 'error':
        alert(msg.message);
        location.replace('./');
        break;
      case 'state':
        applyState(msg);
        break;
      case 'spawn':
        fruits.set(msg.fruit.id, msg.fruit);
        break;
      case 'fruits':
        fruits.clear();
        for (const f of msg.list) fruits.set(f.id, f);
        break;
      case 'cut':
        handleCut(msg);
        break;
      case 'item':
        items.set(msg.item.id, msg.item);
        break;
      case 'items':
        items.clear();
        for (const it of msg.list) items.set(it.id, it);
        break;
      case 'collected':
        handleCollected(msg);
        break;
      case 'star':
        handleStar(msg);
        break;
      case 'starGone': {
        otherStars.delete(msg.id);
        const own = ownStars.findIndex((st) => st.id === msg.id);
        if (own >= 0) ownStars.splice(own, 1);
        break;
      }
      case 'deflect':
        sparks(msg.x, msg.y, '#ffe156', 14);
        popups.push({ x: msg.x, y: msg.y + 1, life: 1, text: 'Klirr!', color: '#ffe156' });
        SFX.clash();
        if (msg.target.id === me.id) shout('⚔️ Abgewehrt!', '#ffe156');
        break;
      case 'ninjas':
        receiveNinjas(msg.list);
        break;
      case 'kick':
        if (msg.blocked) {
          // The target's shield took the hit: the kicker bounces off (not a far-away thrower).
          sparks(msg.x, msg.y, '#4dd6ff', 14);
          SFX.block();
          if (msg.by.id === me.id) {
            if (msg.via !== 'star') knock(msg.vx, msg.vy, false);
            shout('🛡️ Abgeprallt!', '#4dd6ff');
          } else if (msg.target.id === me.id) {
            myEffects.shield = 0;
            shout('🛡️ Geblockt!', '#4dd6ff');
          }
          break;
        }
        sparks(msg.x, msg.y, '#ffffff', 10);
        if (msg.target.id === me.id) {
          SFX.kicked();
          knock(msg.vx, msg.vy, true);
          shout(`💨 ${msg.by.name}${msg.points ? ` −${msg.points}` : ''}`, msg.by.color);
          vibrate([40, 30, 40]);
        } else if (msg.by.id === me.id) {
          SFX.kick();
          popups.push({ x: msg.x, y: msg.y + 1.7, life: 1.1, text: `${msg.via === 'star' ? 'Treffer!' : 'Kick!'}${msg.points ? ` +${msg.points}` : ''}`, color: me.color });
          vibrate(20);
        }
        break;
      case 'clash': {
        SFX.clash();
        sparks(msg.x, msg.y, '#ffe156', 18);
        sparks(msg.x, msg.y, '#ffffff', 8);
        popups.push({ x: msg.x, y: msg.y + 1.7, life: 1, text: 'Klirr!', color: '#ffe156' });
        const push = msg.push[me.id];
        if (push) {
          knock(push[0], push[1], false);
          vibrate([15, 20, 15]);
        }
        break;
      }
      case 'burned':
        if (msg.by.id === me.id) {
          if (msg.points) shout(`🔥 −${msg.points}`, '#ff8a3d');
        } else {
          smoke(msg.x, 0.4, 10);
          popups.push({ x: msg.x, y: 1.6, life: 1, text: `🔥 ${msg.by.name}`, color: '#ff8a3d' });
          SFX.sizzle(0.4);
        }
        break;
      case 'stunned':
        SFX.buzz();
        ninja.stunnedUntil = gameNow() + msg.ms;
        shout('🐝 Autsch!', '#ffb84d');
        vibrate([120, 60, 120]);
        break;
      case 'roundEnd': {
        SFX.fanfare();
        const mine = msg.results.find((r) => r.id === me.id);
        if (mine && saveLocalBest(me.name, mine.score)) shout(`🎉 Neuer Rekord: ${mine.score}!`, '#ffe156');
        if (msg.results.length > 0) {
          const winner = msg.results[0];
          toast(winner.id === me.id ? '🏆 Du hast gewonnen!' : `🏆 ${winner.name} gewinnt mit ${winner.score} Punkten`, winner.color);
          vibrate([80, 60, 80]);
        }
        break;
      }
      case 'event':
        // Mid-round the score chips show newcomers; a message would only get in the way.
        if (msg.kind === 'join' && msg.id !== me.id && (!state || state.phase !== 'playing')) toast(`${msg.name} ist im Dojo`, msg.color);
        break;
      default:
        break;
    }
  }

  function applyState(msg) {
    const previous = state ? state.phase : null;
    state = msg;
    if (msg.lava) lastLava = msg.lava;
    if (msg.phase !== 'playing') lastLava = null;
    for (const p of msg.players) playerInfo.set(p.id, { name: p.name, color: p.color, bot: p.bot });
    const self = msg.players.find((p) => p.id === me.id);
    if (self) me.color = self.color;
    $('hud-count').textContent = msg.players.filter((p) => p.connected).length;
    $('hud-score').textContent = self ? self.score : 0;
    $('hud-timer').hidden = msg.phase !== 'playing';
    lobby.hidden = msg.phase !== 'lobby';
    if (msg.phase !== 'lobby') $('rules').hidden = true; // the round starts: back to the dojo
    countdownEl.hidden = msg.phase !== 'countdown';
    if (msg.phase !== 'playing') {
      fruits.clear();
      items.clear();
    }
    if (msg.phase === 'countdown' && previous !== 'countdown') placeAtStart(startX);
    if (msg.phase !== 'playing') {
      for (const kind of Object.keys(myEffects)) myEffects[kind] = 0;
      myStars = 0;
      ownStars.length = 0;
      otherStars.clear();
    }

    if (msg.phase !== 'playing') SFX.music.stop();
    if (msg.phase === 'lobby') {
      clearTimeout(hintTimer);
      hint.classList.remove('faded');
    } else if (msg.phase === 'playing' && previous !== 'playing') {
      SFX.go();
      SFX.music.setIntensity(0);
      SFX.music.start();
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => hint.classList.add('faded'), 8000);
    }

    applyPause(msg);
    renderTeam(msg.players);
    renderCrew(msg.players);
    renderBotPicker(msg.players);
    renderResults(msg.lastResults);
    renderLeaderboard(msg.players, msg.lastResults);
    $('start').textContent = msg.lastResults ? 'Nochmal!' : 'Runde starten';
    $('lobby-title').textContent = msg.lastResults ? '🍉 Runde vorbei!' : 'Schneidet, was vom Himmel fällt!';
  }

  /** Freeze or resume the game clock together with the hub (see gameNow). */
  function applyPause(msg) {
    const pausers = msg.paused || [];
    if (pausers.length && !pausedSince) {
      pausedSince = performance.now();
      pauseChangedAt = pausedSince;
      clockOffset = msg.serverNow - gameNow(); // exactly the hub's frozen time
      fingers.clear();
      SFX.music.stop();
    } else if (!pausers.length && pausedSince) {
      pausedTotal += performance.now() - pausedSince;
      pausedSince = 0;
      pauseChangedAt = performance.now();
      // The hub went on when it sent this, half a round trip ago.
      clockOffset = msg.serverNow + (bestRtt === Infinity ? 0 : bestRtt / 2) - gameNow();
      last = gameNow();
      if (msg.phase === 'playing') SFX.music.start();
      for (let i = 0; i < 3; i++) setTimeout(ping, i * 200);
    }
    const others = pausers.filter((id) => id !== me.id).map((id) => (playerInfo.get(id) || {}).name || 'Jemand');
    const mine = pausers.includes(me.id);
    pauseOverlay.hidden = !pausers.length || menuOpen;
    $('pause-who').textContent = mine && !others.length ? 'Du hast pausiert'
      : `${others.join(' & ')} ${others.length > 1 ? 'haben' : 'hat'} pausiert`;
    renderMenuNote();
  }

  function placeAtStart(x) {
    Object.assign(ninja, {
      x: Number.isFinite(x) ? x : W / 2, y: FOOT, vx: 0, vy: 0, air: false,
      rot: 0, onPlatform: null, slashUntil: 0, stunnedUntil: 0, tumbleUntil: 0,
    });
  }

  function receiveNinjas(list) {
    const t = gameNow();
    const seen = new Set();
    for (const [id, x, y, rot, air, stun, facing, eff] of list) {
      if (id === me.id) continue;
      seen.add(id);
      let buf = others.get(id);
      if (!buf) others.set(id, (buf = []));
      buf.push({ t, x, y, rot, air, stun, facing, eff: eff || 0 });
      if (buf.length > 12) buf.shift();
    }
    for (const id of others.keys()) if (!seen.has(id)) others.delete(id);
  }

  /** Other ninjas, drawn slightly in the past for smooth motion. */
  function otherNinjas(now) {
    const at = now - INTERP_DELAY_MS;
    const out = [];
    for (const [id, buf] of others) {
      let a = buf[0];
      let b = buf[buf.length - 1];
      for (let i = 0; i < buf.length - 1; i++) {
        if (buf[i].t <= at && buf[i + 1].t >= at) {
          a = buf[i];
          b = buf[i + 1];
          break;
        }
      }
      const k = b.t > a.t ? Math.min(1, Math.max(0, (at - a.t) / (b.t - a.t))) : 1;
      const lerp = (p, q) => p + (q - p) * k;
      // Landing resets the roll to 0: do not spin backwards through the whole turn.
      const rot = Math.abs(b.rot - a.rot) > Math.PI * 1.5 ? b.rot : lerp(a.rot, b.rot);
      out.push({ id, x: lerp(a.x, b.x), y: lerp(a.y, b.y), rot, air: b.air, stun: b.stun, facing: b.facing, eff: b.eff });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Own ninja
  // ---------------------------------------------------------------------------
  function jump(dx, dy) {
    const now = gameNow();
    if (now < ninja.stunnedUntil) return;
    let len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    if (!ninja.air && dy < -0.5) { // swipe down on the ground: spin the katana instead
      slash();
      return;
    }
    if (!ninja.air) dy = Math.max(dy, 0.35); // a sideways hop from the ground still lifts off
    len = Math.hypot(dx, dy);
    dx /= len;
    dy /= len;
    SFX.jump(ninja.air);
    // Air jumps are unlimited; a little puff under the feet shows each one.
    puff(ninja.x, ninja.y - FOOT);
    const speed = CFG.jumpSpeed * (effectOn('turbo') ? CFG.turboFactor : 1);
    ninja.vx = dx * speed;
    ninja.vy = dy * speed;
    ninja.air = true;
    ninja.onPlatform = null;
    ninja.tumbleUntil = 0; // jumping is how a kicked ninja catches himself
    if (Math.abs(dx) > 0.15) ninja.facing = dx > 0 ? 1 : -1;
    ninja.spinDir = ninja.facing;
    vibrate(8);
  }

  /** Thrown through the air by another katana. A kicked ninja tumbles with the sword away. */
  function knock(vx, vy, tumble) {
    ninja.air = true;
    ninja.onPlatform = null;
    ninja.vx = vx;
    ninja.vy = vy;
    ninja.spinDir = vx >= 0 ? 1 : -1;
    if (tumble) ninja.tumbleUntil = gameNow() + TUMBLE_MS;
  }

  function slash() {
    const now = gameNow();
    if (ninja.air || now < ninja.stunnedUntil || now < ninja.slashUntil) return;
    ninja.slashUntil = now + CFG.slashMs;
    ninja.spinDir = ninja.facing;
    vibrate(6);
  }

  function land(height, platform) {
    ninja.y = height + FOOT;
    ninja.vx = 0;
    ninja.vy = 0;
    ninja.air = false;
    ninja.onPlatform = platform;
    ninja.rot = 0;
    puff(ninja.x, height);
  }

  function step(dt, now) {
    const n = ninja;
    if (n.air) {
      const prevBottom = n.y - FOOT;
      n.vy = Math.max(-CFG.maxFallSpeed, n.vy - CFG.gravity * dt);
      n.x += n.vx * dt;
      n.y += n.vy * dt;
      n.rot += n.spinDir * CFG.spinSpeed * dt;
      if (n.x < CFG.ninjaRadius) {
        n.x = CFG.ninjaRadius;
        n.vx = Math.abs(n.vx) * 0.4;
      } else if (n.x > W - CFG.ninjaRadius) {
        n.x = W - CFG.ninjaRadius;
        n.vx = -Math.abs(n.vx) * 0.4;
      }
      if (n.y > H + 1.5) {
        n.y = H + 1.5;
        n.vy = Math.min(n.vy, 0);
      }
      const bottom = n.y - FOOT;
      if (n.vy <= 0) {
        for (const p of HUB.PLATFORMS) {
          if (prevBottom >= p[2] - 0.02 && bottom <= p[2] && n.x >= p[0] - 0.1 && n.x <= p[1] + 0.1) {
            land(p[2], p);
            return;
          }
        }
      }
      if (bottom <= 0) land(0, null);
      return;
    }
    // Standing: walking off the end of a platform means falling.
    if (n.onPlatform && (n.x < n.onPlatform[0] - 0.1 || n.x > n.onPlatform[1] + 0.1)) {
      n.air = true;
      n.onPlatform = null;
    }
    if (now < n.slashUntil) {
      const k = 1 - (n.slashUntil - now) / CFG.slashMs;
      n.rot = n.spinDir * Math.PI * 2 * k;
    } else {
      n.rot = 0;
    }
  }

  const bladeActive = (now) => (ninja.air || now < ninja.slashUntil) && now >= ninja.stunnedUntil && now >= ninja.tumbleUntil;

  /** The spinning katana cuts every fruit within reach. */
  function checkCuts(now) {
    if (!state || state.phase !== 'playing' || !bladeActive(now)) return;
    const t = serverNow();
    for (const f of fruits.values()) {
      const pos = HUB.fruitPosition(f, t);
      if (pos.y > H + 1) continue; // not in the dojo yet
      const dx = pos.x - ninja.x;
      const dy = pos.y - ninja.y;
      if (Math.hypot(dx, dy) > myReach() + f.r) continue;
      const angle = Math.atan2(dy, dx);
      fruits.delete(f.id);
      sliceFruit(f, pos, angle);
      cutSpots.set(f.id, { x: pos.x, y: pos.y });
      if (f.type === 'nest') SFX.buzz();
      else SFX.cut(1, f.type);
      sendPos(now, true);
      send({ type: 'cut', id: f.id, x: round2(ninja.x), y: round2(ninja.y), angle: round2(angle) });
      vibrate(f.type === 'nest' ? 0 : 12);
    }
  }

  /** Knock another ninja away with the katana. */
  function checkBumps(now, list) {
    if (!state || state.phase === 'lobby' || !bladeActive(now)) return;
    for (const o of list) {
      if ((bumpCooldown.get(o.id) || 0) > now) continue;
      if (Math.hypot(o.x - ninja.x, o.y - ninja.y) > myReach() + CFG.ninjaRadius) continue;
      bumpCooldown.set(o.id, now + CFG.bumpCooldownMs + 200);
      sendPos(now, true);
      send({ type: 'bump', id: o.id }); // the hub decides: kick or clash
    }
  }

  const effectOn = (kind, now = gameNow()) => (myEffects[kind] || 0) > now;
  const myReach = () => HIT_REACH + (effectOn('giant') ? CFG.giantReach * 0.95 : 0);
  const myBits = (now) => Object.keys(BIT).reduce((bits, kind) => bits | (effectOn(kind, now) ? BIT[kind] : 0), 0);

  /** Body or katana touches a power-up bubble. */
  function checkCollect(now) {
    if (!state || state.phase !== 'playing' || now < ninja.stunnedUntil) return;
    const t = serverNow();
    const reach = bladeActive(now) ? myReach() : CFG.ninjaRadius;
    for (const it of items.values()) {
      const pos = HUB.fruitPosition(it, t);
      if (pos.y > H + 1 || pos.y < 0) continue; // still in the floor or gone at the top
      if (Math.hypot(pos.x - ninja.x, pos.y - ninja.y) > reach + it.r) continue;
      items.delete(it.id);
      popBubble(it, pos);
      sendPos(now, true);
      send({ type: 'collect', id: it.id, x: round2(ninja.x), y: round2(ninja.y) });
    }
  }

  function handleCollected(msg) {
    const it = items.get(msg.id);
    let pos = null;
    if (it) {
      items.delete(msg.id);
      pos = HUB.fruitPosition(it, serverNow());
      popBubble(it, pos);
    }
    const look = ITEM_LOOK[msg.kind];
    if (msg.by.id === me.id) {
      if (msg.kind === 'shuriken') {
        myStars = msg.stars;
        shout(`${look.icon} ${myStars} Shuriken – doppelt tippen!`, look.rim);
      } else {
        myEffects[msg.kind] = gameNow() + msg.ms;
        shout(`${look.icon} ${look.label}!`, look.rim);
      }
      SFX.collect();
      vibrate([20, 30, 20]);
    } else if (pos) {
      popups.push({ x: pos.x, y: pos.y + 0.5, life: 1, text: `${msg.by.name}: ${look.icon}`, color: msg.by.color });
    }
  }

  function popBubble(it, pos) {
    sparks(pos.x, pos.y, ITEM_LOOK[it.kind].rim, 12);
    sparks(pos.x, pos.y, '#ffffff', 6);
  }

  // --- Shuriken ---------------------------------------------------------------
  /** Throw a shuriken towards world direction (dx, dy). */
  function throwStar(dx, dy) {
    const now = gameNow();
    if (!state || state.phase !== 'playing' || myStars <= 0 || now < ninja.stunnedUntil) return;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    myStars--;
    const cid = nextStarCid++;
    ownStars.push({ cid, id: null, x0: ninja.x, y0: ninja.y, dx, dy, t0: now, cut: new Set(), pending: [], spin: Math.random() * 6 });
    sendPos(now, true);
    send({ type: 'throw', dx: round2(dx), dy: round2(dy), cid });
    SFX.throw();
    vibrate(10);
  }

  /** Throw towards a point on the screen (the second tap of a double tap). */
  function throwAt(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const wx = (clientX - rect.left - ox) / S;
    const wy = (gy - (clientY - rect.top)) / S;
    let dx = wx - ninja.x;
    let dy = wy - ninja.y;
    if (Math.hypot(dx, dy) < 0.6) { // tapped on the ninja: straight ahead
      dx = ninja.facing;
      dy = 0;
    }
    throwStar(dx, dy);
  }

  function handleStar(msg) {
    if (msg.by.id === me.id) {
      myStars = msg.stars;
      const own = ownStars.find((st) => st.cid === msg.cid);
      if (!own) return;
      own.id = msg.star.id;
      for (const claim of own.pending) send({ ...claim, star: own.id });
      own.pending.length = 0;
    } else {
      otherStars.set(msg.star.id, { ...msg.star, color: msg.by.color, spin: Math.random() * 6 });
    }
  }

  function starPos(st, now) {
    const own = st.cid !== undefined;
    const age = own ? (now - st.t0) / 1000 : (serverNow() - st.t0) / 1000;
    const d = Math.max(0, age) * CFG.starSpeed;
    return { x: st.x0 + st.dx * d, y: st.y0 + st.dy * d, d };
  }

  /** Claims for the own stars wait until the hub has told us their id. */
  function claimForStar(st, claim) {
    if (st.id === null) st.pending.push(claim);
    else send({ ...claim, star: st.id });
  }

  /** Own shuriken: cut fruit on their way and knock other ninjas away. */
  function updateOwnStars(now, list) {
    const t = serverNow();
    for (let i = ownStars.length - 1; i >= 0; i--) {
      const st = ownStars[i];
      const pos = starPos(st, now);
      if (pos.d > CFG.starRange || pos.x < -1 || pos.x > W + 1 || pos.y < -0.5 || pos.y > H + 3) {
        ownStars.splice(i, 1);
        continue;
      }
      if (state && state.phase === 'playing') {
        for (const f of fruits.values()) {
          if (f.type === 'nest' || st.cut.has(f.id)) continue;
          const fp = HUB.fruitPosition(f, t);
          if (Math.hypot(fp.x - pos.x, fp.y - pos.y) > CFG.starRadius + f.r) continue;
          st.cut.add(f.id);
          fruits.delete(f.id);
          const angle = Math.atan2(st.dy, st.dx);
          sliceFruit(f, fp, angle);
          cutSpots.set(f.id, { x: fp.x, y: fp.y });
          SFX.cut(1, f.type);
          claimForStar(st, { type: 'cut', id: f.id, x: round2(pos.x), y: round2(pos.y), angle: round2(angle) });
        }
        const hit = list.find((o) => Math.hypot(o.x - pos.x, o.y - pos.y) <= CFG.starRadius + CFG.ninjaRadius);
        if (hit) {
          claimForStar(st, { type: 'starHit', target: hit.id, x: round2(pos.x), y: round2(pos.y) });
          ownStars.splice(i, 1);
        }
      }
    }
    for (const [id, st] of otherStars) {
      if (starPos(st, now).d > CFG.starRange + 1) otherStars.delete(id);
    }
  }

  function drawStar(x, y, spin, color) {
    ctx.save();
    ctx.translate(sx(x), sy(y));
    ctx.scale(S, S);
    ctx.rotate(spin);
    ctx.fillStyle = '#c9d3ff';
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.04;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const r = i % 2 ? 0.1 : 0.32;
      const a = (i / 8) * Math.PI * 2;
      if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#1b1d2e';
    ctx.beginPath();
    ctx.arc(0, 0, 0.05, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawStars(now) {
    for (const st of ownStars) {
      const p = starPos(st, now);
      drawStar(p.x, p.y, st.spin + p.d * 2.2, me.color);
    }
    for (const st of otherStars.values()) {
      const p = starPos(st, now);
      drawStar(p.x, p.y, st.spin + p.d * 2.2, st.color);
    }
  }

  function handleCut(msg) {
    const f = fruits.get(msg.id);
    let pos = null;
    if (f) {
      fruits.delete(msg.id);
      pos = HUB.fruitPosition(f, serverNow());
      sliceFruit(f, pos, msg.angle);
    }
    if (msg.shielded && msg.by.id === me.id) myEffects.shield = 0;
    const label = msg.shielded ? '🛡️ geschützt'
      : `${msg.points > 0 ? '+' : '−'}${Math.abs(msg.points)}${msg.chain > 1 ? ` · ${msg.chain}er-Kombo` : ''}`;
    const mine = msg.by.id === me.id;
    if (mine && msg.points > 0) SFX.combo(msg.chain, msg.points);
    else if (f) SFX.cut(0.4, f.type);
    const spot = cutSpots.get(msg.id);
    cutSpots.delete(msg.id);
    const at = pos || spot || (mine ? { x: ninja.x, y: ninja.y + 1 } : null);
    if (at) {
      popups.push({
        x: at.x, y: at.y + 0.4, life: 1,
        text: mine ? label : `${msg.by.name} ${label}`,
        color: msg.points < 0 ? '#ff5d73' : msg.by.color,
      });
      // The points fly into the score as coins: more points, more coins.
      if (msg.points > 0) {
        const count = Math.max(3, Math.min(12, Math.round(msg.points / 5)));
        spawnCoins(at.x, at.y, mine ? count : Math.ceil(count / 2), msg.by.id, mine);
      }
    }
    if (cutSpots.size > 50) cutSpots.clear(); // claims the hub turned down
  }

  /** Every full turn of the own spinning katana makes a "wusch". */
  function updateSwish(now) {
    const delta = Math.abs(ninja.rot - lastRot);
    lastRot = ninja.rot;
    if (!bladeActive(now)) {
      spinTurn = Math.PI * 2 - 0.4; // the first "wusch" comes right after the spin starts
      return;
    }
    if (delta > 1.5) return; // the roll was reset (landing), not a turn
    spinTurn += delta;
    if (spinTurn >= Math.PI * 2) {
      spinTurn -= Math.PI * 2;
      SFX.swish();
    }
  }

  // --- Lava -----------------------------------------------------------------------
  /** 'none' | 'warn' | 'hot' at hub time t. */
  function lavaPhase(t) {
    if (!lastLava || t < lastLava.warnAt) return 'none';
    if (t < lastLava.startAt) return 'warn';
    if (t <= lastLava.endAt) return 'hot';
    return 'none';
  }

  /** Each frame: sounds on phase changes, bubbling, and the own ninja on the hot floor. */
  function updateLava(now, dt) {
    const t = serverNow();
    const phase = lavaPhase(t);
    if (phase !== lavaPhaseSeen) {
      if (phase === 'warn') SFX.lavaWarn();
      if (phase === 'hot') SFX.lavaStart();
      lavaPhaseSeen = phase;
    }
    if (phase !== 'hot') return;
    if (Math.random() < dt * 2.5) SFX.blub();
    if (!ninja.air && !ninja.onPlatform && now >= burnReadyAt && state && state.phase === 'playing') {
      // Feet in the lava: flung up with a smoking bottom; the hub takes the points.
      burnReadyAt = now + 900;
      ninja.air = true;
      ninja.onPlatform = null;
      ninja.vy = CFG.jumpSpeed * 1.05;
      ninja.vx = (Math.random() - 0.5) * 4;
      ninja.spinDir = ninja.vx >= 0 ? 1 : -1;
      smoke(ninja.x, 0.4, 14);
      sparks(ninja.x, 0.3, '#ff8a3d', 10);
      SFX.sizzle(1);
      vibrate([60, 40, 60]);
      shout('🔥 Heiß!', '#ff8a3d');
      sendPos(now, true);
      send({ type: 'lava' });
    }
  }

  function smoke(x, y, count) {
    for (let i = 0; i < count; i++) {
      particles.push({
        x: x + (Math.random() - 0.5) * 0.6, y, vx: (Math.random() - 0.5) * 0.8, vy: 1 + Math.random() * 1.5,
        life: 1, decay: 0.9, color: i % 3 ? 'rgba(90, 80, 90, 0.55)' : 'rgba(255, 140, 50, 0.8)', size: 0.12 + Math.random() * 0.12, g: -0.5,
      });
    }
  }

  /** Glowing floor as a warning, then a bubbling lava lake, then a short cool-down. */
  function drawLava(now) {
    const t = serverNow();
    if (!lastLava) return;
    const phase = lavaPhase(t);
    const tt = now / 1000;
    let heat = 0;
    if (phase === 'warn') heat = (t - lastLava.warnAt) / (lastLava.startAt - lastLava.warnAt);
    else if (phase === 'hot') heat = 1;
    else if (t > lastLava.endAt) heat = Math.max(0, 1 - (t - lastLava.endAt) / 1200);
    if (heat <= 0) return;

    // Heat glow rising from the floor
    const glow = ctx.createLinearGradient(0, gy, 0, gy - S * 3);
    glow.addColorStop(0, `rgba(255, 110, 20, ${0.35 * heat})`);
    glow.addColorStop(1, 'rgba(255, 110, 20, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, gy - S * 3, cssW, S * 3);

    if (phase === 'warn') {
      // The planks glow, pulsing faster as it gets hot
      const pulse = 0.5 + 0.5 * Math.sin(tt * (8 + heat * 14));
      ctx.fillStyle = `rgba(255, 90, 20, ${0.15 + 0.4 * heat * pulse})`;
      ctx.fillRect(0, gy, cssW, cssH - gy);
      // Above the name tags of ninjas standing on the floor
      ctx.textAlign = 'center';
      ctx.fillStyle = `rgba(255, 225, 150, ${0.6 + 0.4 * pulse})`;
      ctx.font = `800 ${Math.max(16, Math.round(S * 0.6))}px system-ui, sans-serif`;
      outlinedText('🔥 Der Boden wird heiß!', cssW / 2, gy - S * 3.1);
      ctx.font = `700 ${Math.max(12, Math.round(S * 0.36))}px system-ui, sans-serif`;
      outlinedText('Ab auf die Plattformen', cssW / 2, gy - S * 2.5);
      return;
    }

    // Lava lake with a wavy surface
    ctx.globalAlpha = heat;
    const top = gy - S * 0.18;
    const lava = ctx.createLinearGradient(0, top, 0, cssH);
    lava.addColorStop(0, '#ffd04a');
    lava.addColorStop(0.25, '#ff7a1a');
    lava.addColorStop(1, '#a3150c');
    ctx.fillStyle = lava;
    ctx.beginPath();
    ctx.moveTo(0, cssH);
    for (let x = 0; x <= cssW + 8; x += 8) {
      ctx.lineTo(x, top + Math.sin(x * 0.045 + tt * 3) * S * 0.05 + Math.sin(x * 0.11 - tt * 5) * S * 0.03);
    }
    ctx.lineTo(cssW, cssH);
    ctx.closePath();
    ctx.fill();
    // Bubbles rising and popping on the surface
    for (let i = 0; i < 14; i++) {
      const k = (tt * 0.9 + i * 0.37) % 1;
      const bx = ((i * 137.5) % (W + 1)) - 0.3;
      ctx.fillStyle = `rgba(255, 230, 140, ${0.8 * (1 - k)})`;
      ctx.beginPath();
      ctx.arc(sx(bx), top - k * S * 0.15, Math.max(1, k * S * 0.16), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // --- Coins --------------------------------------------------------------------
  const COIN_DROP_S = 0.55;         // coins pop out and tumble down this long before they fly off

  function spawnCoins(x, y, count, targetId, mine) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = 2.5 + Math.random() * 3;
      coins.push({
        x, y, vx: Math.cos(a) * v * 0.8, vy: Math.sin(a) * v * 0.5 + 1.5, age: -i * 0.025, targetId,
        size: mine ? 0.17 : 0.12, spin: Math.random() * 6, mine,
      });
    }
  }

  /**
   * Where a ninja's coins are collected, in world units: the own ones fly into the
   * points badge top left, the others into that ninja's score chip (the canvas lies
   * under the HUD, so the coins vanish into it). Falls back to the ninja itself.
   */
  function coinTarget(id, list) {
    const el = id === me.id ? $('hud-score').parentElement : $('team').querySelector(`[data-id="${id}"]`);
    if (el && el.getClientRects().length) {
      const r = el.getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      const px = (id === me.id ? r.left + Math.min(r.width / 2, 18) : r.left + r.width / 2) - c.left;
      const py = r.top + r.height / 2 - c.top;
      return { x: (px - ox) / S, y: (gy - py) / S };
    }
    const n = id === me.id ? ninja : list.find((o) => o.id === id);
    return n ? { x: n.x, y: n.y + 0.1 } : null;
  }

  /** Coins burst out, then home in on their score in the HUD and get collected there. */
  function updateCoins(dt, list) {
    let arrived = false;
    const targets = new Map();
    for (let i = coins.length - 1; i >= 0; i--) {
      const c = coins[i];
      c.age += dt;
      if (c.age < 0) continue; // staggered start
      if (!targets.has(c.targetId)) targets.set(c.targetId, coinTarget(c.targetId, list));
      const target = targets.get(c.targetId);
      if (!target || c.age > 3.5) {
        coins.splice(i, 1);
        continue;
      }
      c.spin += dt * 14;
      if (c.age < COIN_DROP_S) {
        // Pop out of the fruit and fall a little, like real coins (bouncing off the floor)
        c.vy -= 18 * dt;
        c.vx *= 1 - 1.5 * dt;
        c.x += c.vx * dt;
        c.y += c.vy * dt;
        if (c.y < c.size) {
          c.y = c.size;
          c.vy = Math.abs(c.vy) * 0.4;
        }
        continue;
      }
      // Then home in on the score, faster and faster
      const pull = Math.min(1, dt * (3 + (c.age - COIN_DROP_S) * 40));
      c.x += (target.x - c.x) * pull;
      c.y += (target.y - c.y) * pull;
      if (Math.hypot(target.x - c.x, target.y - c.y) < 0.3) {
        coins.splice(i, 1);
        particles.push({ x: c.x, y: c.y, vx: 0, vy: 0.6, life: 1, decay: 4, color: '#fff3b0', size: c.size * 0.9, g: 0 });
        if (c.mine) arrived = true;
      }
    }
    if (arrived) bumpScore();
  }

  let scoreBumpTimer = null;
  function bumpScore() {
    const badge = $('hud-score').parentElement;
    badge.classList.remove('bump');
    void badge.offsetWidth; // restart the animation
    badge.classList.add('bump');
    clearTimeout(scoreBumpTimer);
    scoreBumpTimer = setTimeout(() => badge.classList.remove('bump'), 300);
  }

  function drawCoins() {
    for (const c of coins) {
      if (c.age < 0) continue;
      const px = sx(c.x);
      const py = sy(c.y);
      const r = c.size * S;
      const flip = Math.abs(Math.cos(c.spin)) * 0.85 + 0.15; // turning coin
      ctx.save();
      ctx.translate(px, py);
      ctx.scale(flip, 1);
      ctx.fillStyle = '#d99a1e';
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffd23f';
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.78, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
      ctx.beginPath();
      ctx.arc(-r * 0.3, -r * 0.3, r * 0.22, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------------------
  // Effects
  // ---------------------------------------------------------------------------
  function sliceFruit(f, pos, angle) {
    const vel = fruitVelocity(f);
    for (const side of [1, -1]) {
      const nx = Math.sin(angle) * side;
      const ny = -Math.cos(angle) * side;
      halves.push({
        type: f.type, r: f.r, x: pos.x, y: pos.y, rot: pos.rot, cut: angle, side, spin: 0,
        vx: vel.x * 0.5 + nx * 1.8, vy: vel.y * 0.5 + ny * 1.8 + 1.5, spinV: side * (2 + Math.random() * 2), life: 1,
      });
    }
    if (f.type === 'nest') {
      for (let i = 0; i < 10; i++) {
        particles.push({ x: pos.x, y: pos.y, vx: (Math.random() - 0.5) * 6, vy: (Math.random() - 0.2) * 5, life: 1, decay: 0.7, color: '#ffd23f', size: 0.09, wasp: true, g: 0 });
      }
    } else {
      sparks(pos.x, pos.y, FLESH[f.type], 14);
    }
    // White slash line along the cut
    particles.push({ x: pos.x, y: pos.y, vx: 0, vy: 0, life: 1, decay: 4, slash: angle, len: f.r * 3, g: 0 });
  }

  function fruitVelocity(f) {
    const t = serverNow();
    const a = HUB.fruitPosition(f, t);
    const b = HUB.fruitPosition(f, t + 50);
    return { x: (b.x - a.x) / 0.05, y: (b.y - a.y) / 0.05 };
  }

  function sparks(x, y, color, count) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = 2 + Math.random() * 4;
      particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v + 1.5, life: 1, decay: 1.6, color, size: 0.07 + Math.random() * 0.07, g: 14 });
    }
  }

  function puff(x, y) {
    for (let i = 0; i < 6; i++) {
      particles.push({ x, y: y + 0.05, vx: (Math.random() - 0.5) * 3, vy: Math.random() * 1.2, life: 1, decay: 2.2, color: 'rgba(255,240,220,0.7)', size: 0.12, g: 0 });
    }
  }

  function updateEffects(dt) {
    const t = serverNow();
    for (const it of items.values()) {
      if (t >= it.t0 + HUB.fruitLifetime(it)) items.delete(it.id); // floated out at the top
    }
    // Fruit that reaches the floor uncut splats.
    for (const f of fruits.values()) {
      if (t >= f.t0 + HUB.fruitLifetime(f)) {
        fruits.delete(f.id);
        const pos = HUB.fruitPosition(f, t);
        if (lavaPhase(t) === 'hot') {
          // Burned in the lava: a puff of smoke and a hiss (not too many hisses at once).
          smoke(pos.x, 0.2, 8);
          if (gameNow() - lastSizzle > 180) {
            lastSizzle = gameNow();
            SFX.sizzle(0.25);
          }
          continue;
        }
        splats.push({ x: pos.x, r: f.r, color: f.type === 'nest' ? '#8b6440' : FLESH[f.type], life: 1 });
        SFX.splat();
        sparks(pos.x, f.r * 0.5, FLESH[f.type], 6);
      }
    }
    for (let i = halves.length - 1; i >= 0; i--) {
      const h = halves[i];
      h.vy -= 14 * dt;
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      h.spin += h.spinV * dt;
      h.life -= dt * 0.75;
      if (h.life <= 0 || h.y < -1) halves.splice(i, 1);
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.vy -= (p.g ?? 14) * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt * p.decay;
      if (p.life <= 0) particles.splice(i, 1);
    }
    for (let i = splats.length - 1; i >= 0; i--) {
      splats[i].life -= dt * 0.3;
      if (splats[i].life <= 0) splats.splice(i, 1);
    }
    for (let i = popups.length - 1; i >= 0; i--) {
      popups[i].y += dt * 0.9;
      popups[i].life -= dt * 0.8;
      if (popups[i].life <= 0) popups.splice(i, 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Input: the whole dojo is the touch surface
  // ---------------------------------------------------------------------------
  const fingers = new Map(); // pointerId -> {x, y, t, fired, lastFire}

  area.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    area.setPointerCapture?.(e.pointerId);
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, t: gameNow(), sx: e.clientX, sy: e.clientY, fired: false, lastFire: 0 });
  });

  area.addEventListener('pointermove', (e) => {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    const now = gameNow();
    const dx = e.clientX - f.x;
    const dy = e.clientY - f.y;
    if (Math.hypot(dx, dy) < SWIPE_PX || now - f.lastFire < REARM_MS) return;
    // Screen y points down, world y up.
    jump(dx, -dy);
    f.fired = true;
    f.lastFire = now;
    f.x = e.clientX;
    f.y = e.clientY;
  });

  function endFinger(e) {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    fingers.delete(e.pointerId);
    const moved = Math.hypot(e.clientX - f.sx, e.clientY - f.sy);
    const now = gameNow();
    if (!f.fired && moved < TAP_PX && now - f.t < TAP_MAX_MS) {
      // Double tap with shuriken in the pocket: throw one towards the second tap.
      if (myStars > 0 && now - lastTap.t < DOUBLE_TAP_MS) {
        throwAt(e.clientX, e.clientY);
        lastTap = { t: 0 };
        return;
      }
      lastTap = { t: now };
      slash();
    } else if (!f.fired && moved >= TAP_PX) {
      jump(e.clientX - f.sx, -(e.clientY - f.sy));
    }
  }
  area.addEventListener('pointerup', endFinger);
  area.addEventListener('pointercancel', (e) => fingers.delete(e.pointerId));

  // Keyboard for desktop testing.
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    const keys = {
      ArrowUp: [0, 1], w: [0, 1], ArrowLeft: [-0.7, 0.7], a: [-0.7, 0.7],
      ArrowRight: [0.7, 0.7], d: [0.7, 0.7], ArrowDown: [0, -1], s: [0, -1],
    };
    if (keys[e.key]) jump(...keys[e.key]);
    else if (e.key === ' ') slash();
    else if (e.key === 'f' || e.key === 'F') throwStar(ninja.facing, 0.15);
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  function renderTeam(players) {
    // The own score stands top left; the chips only show the others.
    const sorted = [...players].filter((p) => p.connected && p.id !== me.id).sort((a, b) => b.score - a.score);
    $('team').replaceChildren(...sorted.map((p) => {
      const chip = document.createElement('span');
      chip.className = 'team-chip score-chip';
      chip.dataset.id = p.id;
      chip.style.setProperty('--chip-color', p.color);
      const name = document.createElement('b');
      name.textContent = p.id === me.id ? 'du' : p.name;
      const score = document.createElement('small');
      score.textContent = `⭐ ${p.score}`;
      chip.append(name, score);
      return chip;
    }));
  }

  function renderCrew(players) {
    $('crew').replaceChildren(...players.map((p, i) => {
      const li = document.createElement('li');
      li.style.setProperty('--seat-color', p.color);
      if (p.id === me.id) li.classList.add('me');
      if (!p.connected) li.classList.add('offline');
      const num = document.createElement('b');
      num.textContent = i + 1;
      const name = document.createElement('span');
      name.textContent = p.id === me.id ? `${p.name} (du)` : p.bot ? `🪵 ${p.name}` : p.name;
      if (p.bot) li.classList.add('bot');
      li.append(num, name);
      return li;
    }));
  }

  /** Buttons "aus, 1 … 5" for the number of wooden puppets; full rooms grey out the rest. */
  function renderBotPicker(players) {
    const bots = players.filter((p) => p.bot).length;
    const free = HUB.CONFIG.maxPlayersPerRoom - players.filter((p) => !p.bot).length;
    $('bot-picker').replaceChildren(...[0, 1, 2, 3, 4, 5].map((count) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = count ? count : 'aus';
      btn.setAttribute('aria-pressed', String(count === bots));
      btn.disabled = count > Math.min(free, HUB.BOT.names.length);
      btn.addEventListener('click', () => send({ type: 'bots', count }));
      return btn;
    }));
  }

  function renderResults(results) {
    $('results').hidden = !results || results.length === 0;
    if (!results) return;
    $('results-list').replaceChildren(...results.map((r, i) => {
      const li = document.createElement('li');
      if (r.id === me.id) li.classList.add('me');
      const medal = document.createElement('span');
      medal.textContent = ['🥇', '🥈', '🥉'][i] || `${i + 1}.`;
      const name = document.createElement('span');
      name.textContent = r.bot ? `🪵 ${r.name}` : r.name;
      name.style.color = r.color;
      const score = document.createElement('strong');
      score.textContent = r.record ? `🎉 ${r.score}` : r.score;
      if (r.record) score.title = 'Neuer persönlicher Rekord';
      li.append(medal, name, score);
      return li;
    }));
  }

  /**
   * Leaderboard of the personal bests of everybody in the room. After a round it also
   * shows where each round score landed: new records are marked in the list, other
   * scores get their own "this round" row at the place they would take.
   */
  function renderLeaderboard(players, results) {
    const rows = [];
    if (results && results.length) {
      for (const r of results) {
        if (r.bot) continue; // the puppets keep no personal bests
        rows.push({ id: r.id, name: r.name, color: r.color, value: r.best, record: r.record });
        if (!r.record && r.score > 0) rows.push({ id: r.id, name: r.name, color: r.color, value: r.score, round: true });
      }
    } else {
      for (const p of players) {
        if (p.connected && !p.bot) rows.push({ id: p.id, name: p.name, color: p.color, value: p.best || 0 });
      }
    }
    // Higher first; at equal value the best stands above the round score.
    rows.sort((a, b) => b.value - a.value || (a.round ? 1 : 0) - (b.round ? 1 : 0));
    $('leaderboard').hidden = rows.length === 0;
    let rank = 0;
    $('leaderboard-list').replaceChildren(...rows.map((row) => {
      const li = document.createElement('li');
      if (row.id === me.id) li.classList.add('me');
      const place = document.createElement('span');
      const name = document.createElement('span');
      const value = document.createElement('strong');
      if (row.round) {
        // Where this round's score would stand among the bests.
        const wouldBe = rows.filter((o) => !o.round && o.value > row.value).length + 1;
        li.classList.add('round');
        place.textContent = '▸';
        name.textContent = `${row.id === me.id ? 'du' : row.name} – diese Runde, Platz ${wouldBe}`;
      } else {
        rank++;
        place.textContent = `${rank}.`;
        name.textContent = row.id === me.id ? `${row.name} (du)` : row.name;
        if (row.record) {
          li.classList.add('record');
          name.textContent += ' – 🎉 neuer Rekord';
        }
      }
      name.style.color = row.color;
      value.textContent = row.value > 0 ? row.value : '–';
      li.append(place, name, value);
      return li;
    }));
  }

  function updateClocks() {
    if (!state) return;
    const now = serverNow();
    if (state.phase === 'playing') {
      const left = Math.max(0, Math.ceil((state.phaseEndsAt - now) / 1000));
      const text = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      if ($('hud-time').textContent !== text) $('hud-time').textContent = text;
      SFX.music.setIntensity(left <= 10 ? 1 : 0); // the final seconds speed up
    } else if (state.phase === 'countdown') {
      const left = String(Math.max(1, Math.ceil((state.phaseEndsAt - now) / 1000)));
      if (countdownEl.textContent !== left) {
        countdownEl.textContent = left;
        SFX.beep();
      }
    }
  }

  /** Short message right above the own ninja: where the player is looking anyway. */
  function shout(text, color) {
    // Messages arriving together stack upwards instead of overlapping.
    const fresh = popups.filter((p) => p.shout && p.life > 0.9).length;
    popups.push({ x: ninja.x, y: ninja.y + 1.7 + fresh * 0.5, life: 1.3, text, color, shout: true });
  }

  function toast(text, color) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    if (color) el.style.borderColor = color;
    toastsEl.append(el);
    setTimeout(() => el.remove(), 2700);
    while (toastsEl.children.length > 3) toastsEl.firstChild.remove();
  }

  function vibrate(pattern) {
    if (pattern && navigator.vibrate) {
      try { navigator.vibrate(pattern); } catch { /* ignore */ }
    }
  }

  const round2 = (v) => Math.round(v * 100) / 100;

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  let backdrop = null; // cached dojo scenery, see drawDojo

  function resize() {
    // More than 2× is hardly visible on a phone but costs over twice the pixels of 2×.
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    cssW = Math.max(1, rect.width);
    cssH = Math.max(1, rect.height);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    // The dojo fits the screen; extra space in portrait is sky, in landscape bamboo.
    S = Math.min(cssW / (W + 0.6), cssH / (H + 2.4));
    ox = (cssW - W * S) / 2;
    gy = cssH - S * 0.9;
    backdrop = null; // redrawn at the new size
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => setTimeout(resize, 200));

  // The dojo scenery never changes during a game, so it is drawn once per screen size
  // into an offscreen canvas (`backdrop`, reset by resize) and copied each frame.
  function drawScenery() {
    const sky = ctx.createLinearGradient(0, 0, 0, gy);
    sky.addColorStop(0, '#1b1035');
    sky.addColorStop(0.55, '#55285c');
    sky.addColorStop(1, '#ee8a5b');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, cssW, gy);

    // Moon
    const mx = sx(W * 0.74);
    const my = sy(H * 0.82);
    const glow = ctx.createRadialGradient(mx, my, S * 0.6, mx, my, S * 3);
    glow.addColorStop(0, 'rgba(255, 230, 190, 0.35)');
    glow.addColorStop(1, 'rgba(255, 230, 190, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(mx - S * 3, my - S * 3, S * 6, S * 6);
    ctx.fillStyle = '#ffe9c4';
    ctx.beginPath();
    ctx.arc(mx, my, S * 1.05, 0, Math.PI * 2);
    ctx.fill();

    // Mountains
    const ridge = (base, peaks, color) => {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      const step = cssW / peaks.length;
      peaks.forEach((h, i) => ctx.lineTo(i * step + step / 2, gy - base - h * S));
      ctx.lineTo(cssW, gy);
      ctx.closePath();
      ctx.fill();
    };
    ridge(S * 1.2, [2.2, 3.6, 1.8, 4.2, 2.6, 3.1], '#3c1f50');
    ridge(0, [1.4, 2.1, 1.0, 2.6, 1.5, 2.2, 1.2], '#2a1840');

    // Bamboo: faint stalks behind the dojo, thick ones as its walls and beyond
    const stalk = (x, width, color, alpha) => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.fillRect(x - width / 2, 0, width, gy);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.25)';
      for (let y = gy - S * 1.3; y > 0; y -= S * 1.6) ctx.fillRect(x - width / 2, y, width, Math.max(2, S * 0.07));
      ctx.globalAlpha = 1;
    };
    for (const x of [2.3, 5.1, 7.9]) stalk(sx(x), S * 0.22, '#2f6b3a', 0.35);
    for (let x = ox - S * 0.25; x > -S; x -= S * 0.7) stalk(x, S * 0.38, '#4f8f3a', 1);
    for (let x = sx(W) + S * 0.25; x < cssW + S; x += S * 0.7) stalk(x, S * 0.38, '#4f8f3a', 1);

    // Floor: wooden planks across the whole width
    ctx.fillStyle = '#6b3f22';
    ctx.fillRect(0, gy, cssW, cssH - gy);
    ctx.fillStyle = '#8a5530';
    ctx.fillRect(0, gy, cssW, Math.max(3, S * 0.1));
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
    ctx.lineWidth = 1;
    for (let x = sx(0); x < cssW; x += S * 1.4) {
      ctx.beginPath();
      ctx.moveTo(x, gy);
      ctx.lineTo(x, cssH);
      ctx.stroke();
    }

    // Bamboo platforms hanging on ropes
    for (const [l, r, h] of HUB.PLATFORMS) {
      ctx.strokeStyle = '#c9a26b';
      ctx.lineWidth = Math.max(1, S * 0.04);
      for (const x of [l + 0.2, r - 0.2]) {
        ctx.beginPath();
        ctx.moveTo(sx(x), 0);
        ctx.lineTo(sx(x), sy(h));
        ctx.stroke();
      }
      const top = sy(h);
      const thick = S * 0.2;
      ctx.fillStyle = '#7fb34a';
      roundRect(sx(l), top, (r - l) * S, thick, thick / 2);
      ctx.fill();
      ctx.fillStyle = '#5a8a32';
      for (let x = l + 0.6; x < r; x += 0.8) ctx.fillRect(sx(x), top, Math.max(2, S * 0.06), thick);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.fillRect(sx(l) + thick / 2, top + thick * 0.2, (r - l) * S - thick, Math.max(1, thick * 0.18));
    }
  }

  function drawDojo() {
    if (!backdrop) {
      backdrop = document.createElement('canvas');
      backdrop.width = canvas.width;
      backdrop.height = canvas.height;
      const main = ctx;
      ctx = backdrop.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawScenery();
      ctx = main;
    }
    ctx.drawImage(backdrop, 0, 0, cssW, cssH);

    // Splats on the floor
    for (const s of splats) {
      ctx.globalAlpha = Math.min(1, s.life * 1.5) * 0.8;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.ellipse(sx(s.x), gy + 2, s.r * S * 1.3, s.r * S * 0.3, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // --- Fruit and vegetables, drawn in world units around (0, 0), canvas y down ---
  function drawFruitBody(type, r, t) {
    const skin = SKIN[type];
    switch (type) {
      case 'apple':
      case 'golden': {
        if (type === 'golden') halo(0, 0, r * 0.6, r * 2.1, 'rgba(255, 225, 86, 0.55)');
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.arc(-r * 0.32, 0, r * 0.75, 0, Math.PI * 2);
        ctx.arc(r * 0.32, 0, r * 0.75, 0, Math.PI * 2);
        ctx.arc(0, r * 0.15, r * 0.82, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#6b3f22';
        ctx.lineWidth = r * 0.12;
        ctx.beginPath();
        ctx.moveTo(0, -r * 0.6);
        ctx.lineTo(r * 0.1, -r * 1.05);
        ctx.stroke();
        ctx.fillStyle = '#5cb85c';
        ctx.beginPath();
        ctx.ellipse(r * 0.38, -r * 0.92, r * 0.3, r * 0.13, -0.5, 0, Math.PI * 2);
        ctx.fill();
        break;
      }
      case 'orange':
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(160, 80, 0, 0.35)';
        for (let i = 0; i < 7; i++) {
          const a = i * 2.4;
          ctx.beginPath();
          ctx.arc(Math.cos(a) * r * 0.55, Math.sin(a) * r * 0.55, r * 0.05, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = '#4f8f3a';
        ctx.beginPath();
        ctx.ellipse(r * 0.15, -r * 0.95, r * 0.22, r * 0.1, -0.4, 0, Math.PI * 2);
        ctx.fill();
        break;
      case 'tomato':
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.ellipse(0, 0, r * 1.05, r * 0.88, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#3f8f3a';
        for (let i = 0; i < 5; i++) {
          const a = -Math.PI / 2 + (i - 2) * 0.55;
          ctx.beginPath();
          ctx.ellipse(Math.cos(a) * r * 0.25, -r * 0.75 + Math.sin(a + Math.PI / 2) * r * 0.05, r * 0.28, r * 0.08, a + Math.PI / 2, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      case 'carrot':
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.moveTo(-r * 0.5, -r * 0.8);
        ctx.quadraticCurveTo(0, -r * 1.0, r * 0.5, -r * 0.8);
        ctx.lineTo(r * 0.06, r * 1.4);
        ctx.lineTo(-r * 0.06, r * 1.4);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(150, 60, 0, 0.5)';
        ctx.lineWidth = r * 0.07;
        for (const y of [-0.3, 0.2, 0.7]) {
          ctx.beginPath();
          ctx.moveTo(-r * 0.3 * (1 - y * 0.4), r * y);
          ctx.lineTo(-r * 0.05, r * (y + 0.06));
          ctx.stroke();
        }
        ctx.strokeStyle = '#4f9f3a';
        ctx.lineWidth = r * 0.14;
        for (const a of [-0.5, 0, 0.5]) {
          ctx.beginPath();
          ctx.moveTo(0, -r * 0.85);
          ctx.lineTo(Math.sin(a) * r * 0.6, -r * 0.85 - Math.cos(a) * r * 0.6);
          ctx.stroke();
        }
        break;
      case 'eggplant':
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.ellipse(0, r * 0.3, r * 0.8, r * 0.95, 0, 0, Math.PI * 2);
        ctx.ellipse(0, -r * 0.4, r * 0.5, r * 0.6, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
        ctx.beginPath();
        ctx.ellipse(-r * 0.35, r * 0.2, r * 0.12, r * 0.4, 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#4f8f3a';
        ctx.beginPath();
        ctx.moveTo(-r * 0.45, -r * 0.8);
        ctx.lineTo(0, -r * 1.25);
        ctx.lineTo(r * 0.45, -r * 0.8);
        ctx.lineTo(0, -r * 0.95);
        ctx.closePath();
        ctx.fill();
        break;
      case 'banana':
        ctx.strokeStyle = skin;
        ctx.lineCap = 'round';
        ctx.lineWidth = r * 0.6;
        ctx.beginPath();
        ctx.arc(0, -r * 0.9, r * 1.2, Math.PI * 0.22, Math.PI * 0.78);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(160, 110, 0, 0.45)';
        ctx.lineWidth = r * 0.08;
        ctx.beginPath();
        ctx.arc(0, -r * 0.9, r * 1.32, Math.PI * 0.27, Math.PI * 0.73);
        ctx.stroke();
        ctx.fillStyle = '#5a3a1a';
        for (const a of [0.2, 0.8]) {
          ctx.beginPath();
          ctx.arc(Math.cos(Math.PI * a) * r * 1.2, -r * 0.9 + Math.sin(Math.PI * a) * r * 1.2, r * 0.12, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.lineCap = 'butt';
        break;
      case 'pineapple':
        ctx.fillStyle = '#3f9a3a';
        for (const a of [-0.6, -0.25, 0.1, 0.45, 0.75]) {
          ctx.beginPath();
          ctx.moveTo(-r * 0.15, -r * 0.8);
          ctx.lineTo(Math.sin(a) * r * 0.9, -r * 0.8 - Math.cos(a) * r * 0.9);
          ctx.lineTo(r * 0.15, -r * 0.8);
          ctx.closePath();
          ctx.fill();
        }
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.ellipse(0, r * 0.15, r * 0.75, r * 0.95, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = 'rgba(120, 70, 10, 0.55)';
        ctx.lineWidth = r * 0.06;
        for (let k = -3; k <= 3; k++) {
          ctx.beginPath();
          ctx.moveTo(-r + k * r * 0.35, -r);
          ctx.lineTo(r + k * r * 0.35, r * 1.3);
          ctx.moveTo(r - k * r * 0.35, -r);
          ctx.lineTo(-r - k * r * 0.35, r * 1.3);
          ctx.stroke();
        }
        ctx.restore();
        break;
      case 'watermelon':
        ctx.fillStyle = skin;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = '#1c5f29';
        ctx.lineWidth = r * 0.16;
        for (const k of [-0.6, -0.2, 0.2, 0.6]) {
          ctx.beginPath();
          ctx.ellipse(k * r, 0, r * 0.25, r * 1.1, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
        ctx.beginPath();
        ctx.ellipse(-r * 0.4, -r * 0.45, r * 0.25, r * 0.14, -0.6, 0, Math.PI * 2);
        ctx.fill();
        break;
      case 'nest': {
        const bands = ['#8b6440', '#a67c52', '#8b6440', '#b88d5f'];
        bands.forEach((c, i) => {
          ctx.fillStyle = c;
          const w = r * (1 - Math.abs(i - 1.2) * 0.22);
          ctx.beginPath();
          ctx.ellipse(0, r * (0.6 - i * 0.45), w, r * 0.32, 0, 0, Math.PI * 2);
          ctx.fill();
        });
        ctx.fillStyle = '#2a1a10';
        ctx.beginPath();
        ctx.arc(0, r * 0.35, r * 0.15, 0, Math.PI * 2);
        ctx.fill();
        // Two wasps buzzing around it
        for (let i = 0; i < 2; i++) {
          const a = t * 5 + i * Math.PI;
          const wx = Math.cos(a) * r * 1.35;
          const wy = Math.sin(a * 1.3) * r * 0.9;
          ctx.fillStyle = '#ffd23f';
          ctx.beginPath();
          ctx.ellipse(wx, wy, r * 0.16, r * 0.1, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#1b1d2e';
          ctx.fillRect(wx - r * 0.03, wy - r * 0.1, r * 0.06, r * 0.2);
        }
        break;
      }
      default:
        break;
    }
  }

  function drawFruit(f, pos, t) {
    ctx.save();
    ctx.translate(sx(pos.x), sy(pos.y));
    ctx.scale(S, S);
    ctx.rotate(-pos.rot);
    drawFruitBody(f.type, f.r, t);
    ctx.restore();
  }

  function drawHalf(h, t) {
    ctx.save();
    ctx.globalAlpha = Math.min(1, h.life * 2.5);
    ctx.translate(sx(h.x), sy(h.y));
    ctx.scale(S, S);
    ctx.rotate(-h.spin);
    ctx.rotate(-h.cut); // cut line along local x
    ctx.beginPath();
    if (h.side > 0) ctx.rect(-h.r * 2, 0, h.r * 4, h.r * 2.5);
    else ctx.rect(-h.r * 2, -h.r * 2.5, h.r * 4, h.r * 2.5);
    ctx.clip();
    ctx.save();
    ctx.rotate(h.cut - h.rot);
    drawFruitBody(h.type, h.r, t);
    ctx.restore();
    ctx.fillStyle = FLESH[h.type];
    ctx.beginPath();
    ctx.ellipse(0, 0, h.r * 0.9, h.r * 0.3, 0, 0, Math.PI * 2);
    ctx.fill();
    if (h.type === 'watermelon') {
      ctx.fillStyle = '#1b1d2e';
      for (const k of [-0.5, -0.15, 0.2, 0.5]) {
        ctx.beginPath();
        ctx.ellipse(k * h.r, h.side * h.r * 0.12, h.r * 0.05, h.r * 0.08, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // --- Ninjas ---
  function drawNinja(n, color, label, now, opts = {}) {
    const px = sx(n.x);
    const py = sy(n.y);
    const t = now / 1000;

    // Shadow on the surface below
    let surface = 0;
    for (const [l, r, h] of HUB.PLATFORMS) if (n.x >= l && n.x <= r && n.y - FOOT >= h - 0.05) surface = Math.max(surface, h);
    const height = Math.max(0, n.y - FOOT - surface);
    ctx.fillStyle = `rgba(0, 0, 0, ${Math.max(0.08, 0.3 - height * 0.04)})`;
    ctx.beginPath();
    ctx.ellipse(px, sy(surface) + 1, S * Math.max(0.15, 0.4 - height * 0.03), S * 0.08, 0, 0, Math.PI * 2);
    ctx.fill();

    const spinning = opts.spinning && !n.stun;
    const eff = opts.eff || 0;
    const giant = eff & BIT.giant;
    ctx.save();
    ctx.translate(px, py);
    ctx.scale(S, S);
    if (eff & BIT.double) {
      // Golden aura: double points
      const pulse = 0.85 + 0.15 * Math.sin(t * 8);
      const aura = ctx.createRadialGradient(0, 0, 0.2, 0, 0, 1.1 * pulse);
      aura.addColorStop(0, 'rgba(255, 210, 63, 0.55)');
      aura.addColorStop(1, 'rgba(255, 210, 63, 0)');
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(0, 0, 1.1 * pulse, 0, Math.PI * 2);
      ctx.fill();
    }
    if (spinning) {
      // Blur ring of the spinning katana
      ctx.strokeStyle = giant ? 'rgba(220, 235, 255, 0.4)' : 'rgba(220, 235, 255, 0.28)';
      ctx.lineWidth = giant ? 0.4 : 0.28;
      ctx.beginPath();
      ctx.arc(0, 0, CFG.bladeReach + (giant ? CFG.giantReach : 0) - 0.1, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.rotate(n.rot);
    ctx.scale(n.facing * NINJA_SCALE, NINJA_SCALE);
    if (n.stun) ctx.globalAlpha = 0.75;

    const tuck = n.air ? 1 : 0;
    if (opts.bot) drawPuppetFigure(color, tuck, giant, t);
    else drawNinjaFigure(color, tuck, giant, t);
    ctx.restore();
    ctx.globalAlpha = 1;
    ctx.lineCap = 'butt';

    // Shield bubble around the ninja
    if (eff & BIT.shield) {
      ctx.save();
      ctx.strokeStyle = 'rgba(77, 214, 255, 0.85)';
      ctx.fillStyle = 'rgba(77, 214, 255, 0.14)';
      ctx.lineWidth = Math.max(1.5, S * 0.06);
      ctx.beginPath();
      ctx.arc(px, py, S * 0.82, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.6)';
      ctx.beginPath();
      ctx.arc(px, py, S * 0.66, Math.PI * 1.1, Math.PI * 1.45);
      ctx.stroke();
      ctx.restore();
    }

    // Dizzy stars while stunned
    if (n.stun) {
      ctx.fillStyle = '#ffe156';
      ctx.font = `${Math.round(S * 0.3)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      for (let i = 0; i < 3; i++) {
        const a = t * 4 + (i * Math.PI * 2) / 3;
        ctx.fillText('★', px + Math.cos(a) * S * 0.35, py - S * 0.85 + Math.sin(a) * S * 0.1);
      }
    }

    // Name tag (never rotated)
    ctx.textAlign = 'center';
    ctx.font = `700 ${Math.max(10, Math.round(S * 0.32))}px system-ui, sans-serif`;
    ctx.fillStyle = opts.isMe ? '#ffffff' : color;
    outlinedText(label, px, py - S * 1.15);
    // The own active power-ups with the seconds left
    if (opts.isMe) {
      const active = Object.keys(ITEM_LOOK).filter((kind) => (kind === 'shuriken' ? myStars > 0 : effectOn(kind, now)));
      if (active.length) {
        ctx.font = `700 ${Math.max(10, Math.round(S * 0.3))}px system-ui, sans-serif`;
        ctx.fillStyle = '#ffffff';
        const text = active.map((kind) => (kind === 'shuriken'
          ? `✦ ${myStars}`
          : `${ITEM_LOOK[kind].icon} ${Math.ceil((myEffects[kind] - now) / 1000)}s`)).join('   ');
        outlinedText(text, px, py - S * 1.55);
      }
    }
  }

  /** The ninja itself, in its own units (y down, facing right). */
  function drawNinjaFigure(color, tuck, giant, t) {
    // Headband tails flutter behind the head
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.07;
    ctx.lineCap = 'round';
    for (let i = 0; i < 2; i++) {
      const wave = Math.sin(t * 14 + i) * 0.08;
      ctx.beginPath();
      ctx.moveTo(-0.2, -0.5);
      ctx.quadraticCurveTo(-0.45, -0.5 + wave + i * 0.06, -0.62, -0.4 + wave * 2 + i * 0.1);
      ctx.stroke();
    }

    // Legs
    ctx.strokeStyle = '#1d2240';
    ctx.lineWidth = 0.13;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(side * 0.1, 0.25);
      ctx.lineTo(side * 0.12 + tuck * 0.12, 0.5 - tuck * 0.18);
      ctx.stroke();
    }

    // Body
    ctx.fillStyle = '#262c52';
    ctx.beginPath();
    ctx.ellipse(0, 0.08, 0.27, 0.3, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = color; // belt
    ctx.fillRect(-0.26, 0.12, 0.52, 0.07);

    // Katana: gold guard at the hand, wrapped grip behind, curved blade ahead
    const hand = { x: 0.24, y: 0.0 };
    ctx.save();
    ctx.translate(hand.x, hand.y);
    ctx.rotate(-0.95);
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.09;
    ctx.beginPath();
    ctx.moveTo(-0.26, 0);
    ctx.lineTo(0, 0);
    ctx.stroke();
    ctx.fillStyle = '#e0b84d';
    ctx.beginPath();
    ctx.ellipse(0.02, 0, 0.04, 0.1, 0, 0, Math.PI * 2);
    ctx.fill();
    if (giant) ctx.scale(1.8, 1.3); // the giant katana: same sword, much longer
    ctx.fillStyle = '#dfe7f2';
    ctx.beginPath();
    ctx.moveTo(0.05, -0.04);
    ctx.quadraticCurveTo(0.6, -0.08, 1.05, -0.02);
    ctx.lineTo(0.05, 0.04);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 0.02;
    ctx.beginPath();
    ctx.moveTo(0.08, -0.035);
    ctx.quadraticCurveTo(0.6, -0.075, 1.0, -0.025);
    ctx.stroke();
    ctx.restore();

    // Arm to the katana
    ctx.strokeStyle = '#262c52';
    ctx.lineWidth = 0.11;
    ctx.beginPath();
    ctx.moveTo(0.05, -0.12);
    ctx.lineTo(hand.x, hand.y);
    ctx.stroke();

    // Head with eye slit and headband
    ctx.fillStyle = '#262c52';
    ctx.beginPath();
    ctx.arc(0, -0.4, 0.23, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f2c9a0';
    ctx.fillRect(-0.12, -0.45, 0.33, 0.09);
    ctx.fillStyle = '#1b1d2e';
    ctx.fillRect(0.03, -0.43, 0.04, 0.05);
    ctx.fillRect(0.13, -0.43, 0.04, 0.05);
    ctx.fillStyle = color;
    ctx.fillRect(-0.22, -0.56, 0.44, 0.07);
  }

  /**
   * A wooden training puppet (bot): pegged limbs with ball joints, a barrel body with
   * grain lines, a painted face and a wooden practice sword (bokken). Same pose and
   * units as drawNinjaFigure; the colour shows on the sash and the headband.
   */
  function drawPuppetFigure(color, tuck, giant, t) {
    const LIGHT = '#e3b47a';
    const MID = '#c48d52';
    const DARK = '#7a4b22';
    const joint = (x, y, r) => {
      ctx.fillStyle = DARK;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    };
    ctx.lineCap = 'round';

    // Headband tails
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.06;
    for (let i = 0; i < 2; i++) {
      const wave = Math.sin(t * 12 + i) * 0.07;
      ctx.beginPath();
      ctx.moveTo(-0.2, -0.52);
      ctx.quadraticCurveTo(-0.42, -0.52 + wave + i * 0.06, -0.58, -0.44 + wave * 2 + i * 0.1);
      ctx.stroke();
    }

    // Legs: two pegs each, with a knee joint
    for (const side of [-1, 1]) {
      const hip = { x: side * 0.1, y: 0.28 };
      const knee = { x: side * 0.13 + tuck * 0.1, y: 0.4 - tuck * 0.08 };
      const foot = { x: side * 0.12 + tuck * 0.14 - tuck * side * 0.02, y: 0.53 - tuck * 0.2 };
      ctx.strokeStyle = MID;
      ctx.lineWidth = 0.11;
      ctx.beginPath();
      ctx.moveTo(hip.x, hip.y);
      ctx.lineTo(knee.x, knee.y);
      ctx.lineTo(foot.x, foot.y);
      ctx.stroke();
      joint(knee.x, knee.y, 0.045);
    }

    // Barrel body with grain
    const wood = ctx.createLinearGradient(-0.26, 0, 0.26, 0);
    wood.addColorStop(0, MID);
    wood.addColorStop(0.45, LIGHT);
    wood.addColorStop(1, MID);
    ctx.fillStyle = wood;
    roundRect(-0.24, -0.2, 0.48, 0.5, 0.16);
    ctx.fill();
    ctx.strokeStyle = 'rgba(122, 75, 34, 0.55)';
    ctx.lineWidth = 0.018;
    for (const gx of [-0.1, 0.07]) {
      ctx.beginPath();
      ctx.moveTo(gx, -0.16);
      ctx.bezierCurveTo(gx + 0.05, -0.02, gx - 0.05, 0.1, gx + 0.02, 0.26);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.ellipse(-0.05, 0.02, 0.035, 0.06, 0.3, 0, Math.PI * 2); // a knot in the wood
    ctx.stroke();
    ctx.fillStyle = color; // sash
    ctx.fillRect(-0.24, 0.12, 0.48, 0.07);
    joint(0, -0.21, 0.05); // neck peg

    // Bokken: a wooden practice sword with a dark guard
    const hand = { x: 0.24, y: 0.0 };
    ctx.save();
    ctx.translate(hand.x, hand.y);
    ctx.rotate(-0.95);
    ctx.strokeStyle = color;
    ctx.lineWidth = 0.09;
    ctx.beginPath();
    ctx.moveTo(-0.26, 0);
    ctx.lineTo(0, 0);
    ctx.stroke();
    ctx.fillStyle = '#3a2412';
    ctx.beginPath();
    ctx.ellipse(0.02, 0, 0.04, 0.1, 0, 0, Math.PI * 2);
    ctx.fill();
    if (giant) ctx.scale(1.8, 1.3);
    ctx.fillStyle = '#b07a42';
    ctx.beginPath();
    ctx.moveTo(0.05, -0.045);
    ctx.quadraticCurveTo(0.6, -0.09, 1.05, -0.025);
    ctx.lineTo(1.03, 0.01);
    ctx.lineTo(0.05, 0.045);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = LIGHT;
    ctx.lineWidth = 0.02;
    ctx.beginPath();
    ctx.moveTo(0.08, -0.03);
    ctx.quadraticCurveTo(0.6, -0.07, 1.0, -0.018);
    ctx.stroke();
    ctx.restore();

    // Arm peg with a shoulder joint
    ctx.strokeStyle = MID;
    ctx.lineWidth = 0.1;
    ctx.beginPath();
    ctx.moveTo(0.08, -0.1);
    ctx.lineTo(hand.x, hand.y);
    ctx.stroke();
    joint(0.08, -0.1, 0.05);

    // Round wooden head with a painted, grim face and the headband
    const head = ctx.createRadialGradient(-0.06, -0.47, 0.02, 0, -0.4, 0.24);
    head.addColorStop(0, LIGHT);
    head.addColorStop(1, MID);
    ctx.fillStyle = head;
    ctx.beginPath();
    ctx.arc(0, -0.4, 0.22, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(122, 75, 34, 0.5)';
    ctx.lineWidth = 0.016;
    ctx.beginPath();
    ctx.arc(-0.04, -0.36, 0.1, Math.PI * 0.6, Math.PI * 1.4);
    ctx.stroke();
    ctx.strokeStyle = '#2b1a0c';
    ctx.lineWidth = 0.025;
    ctx.beginPath(); // eyebrows
    ctx.moveTo(0.0, -0.46);
    ctx.lineTo(0.08, -0.43);
    ctx.moveTo(0.18, -0.46);
    ctx.lineTo(0.11, -0.43);
    ctx.stroke();
    ctx.fillStyle = '#2b1a0c';
    ctx.beginPath(); // eyes
    ctx.arc(0.06, -0.39, 0.025, 0, Math.PI * 2);
    ctx.arc(0.14, -0.39, 0.025, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath(); // mouth
    ctx.moveTo(0.06, -0.3);
    ctx.lineTo(0.15, -0.31);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillRect(-0.21, -0.57, 0.42, 0.07);
  }

  /** A power-up bubble: glassy sphere with the item's icon. */
  function drawItem(it, pos, t) {
    const look = ITEM_LOOK[it.kind];
    const px = sx(pos.x);
    const py = sy(pos.y) + Math.sin(t * 3 + it.id) * S * 0.04;
    const r = it.r * S * (1 + 0.05 * Math.sin(t * 5 + it.id));
    const glass = ctx.createRadialGradient(px - r * 0.3, py - r * 0.3, r * 0.1, px, py, r);
    glass.addColorStop(0, 'rgba(255, 255, 255, 0.45)');
    glass.addColorStop(0.6, 'rgba(255, 255, 255, 0.12)');
    glass.addColorStop(1, 'rgba(255, 255, 255, 0.25)');
    ctx.save();
    ctx.globalAlpha = 0.5;
    halo(px, py, r * 0.8, r * 1.6, look.rim);
    ctx.globalAlpha = 1;
    ctx.fillStyle = glass;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = look.rim;
    ctx.lineWidth = Math.max(1.5, S * 0.05);
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${Math.round(r * 1.05)}px system-ui, sans-serif`;
    ctx.fillStyle = look.rim;
    if (it.kind === 'shuriken') {
      ctx.restore();
      ctx.textBaseline = 'alphabetic';
      drawStar(pos.x, pos.y + Math.sin(t * 3 + it.id) * 0.04, t * 3, look.rim);
      return;
    }
    ctx.fillText(look.icon, px, py + r * 0.05);
    ctx.restore();
    ctx.textBaseline = 'alphabetic';
  }

  /**
   * World position of a point on the katana blade (along 0 = guard, 1 = tip), using the
   * same transform as drawNinja: hand at (0.24, 0), blade angled -0.95 rad, the giant
   * katana 1.8 times as long, then facing/scale and the roll (canvas y down).
   */
  function bladePoint(n, giant, along) {
    const d = (0.06 + 0.99 * along) * (giant ? 1.8 : 1);
    const lx = (0.24 + Math.cos(-0.95) * d) * n.facing * NINJA_SCALE;
    const ly = Math.sin(-0.95) * d * NINJA_SCALE;
    const c = Math.cos(n.rot);
    const s = Math.sin(n.rot);
    return { x: n.x + lx * c - ly * s, y: n.y - (lx * s + ly * c) };
  }

  /**
   * Slash trail of the katana in the player colour: right behind the blade it is as wide
   * as the whole blade (guard to tip), older parts shrink towards the tip and fade, so
   * the spinning sword sweeps a glowing crescent.
   */
  function drawTrail(id, n, giant, color, now, turbo) {
    let trail = trails.get(id);
    if (!trail) trails.set(id, (trail = { pts: [], prev: null }));
    const { pts } = trail;
    const cur = { x: n.x, y: n.y, rot: n.rot, facing: n.facing, t: now };
    const prev = trail.prev;
    trail.prev = cur;
    const sample = (state, t) => {
      const tip = bladePoint(state, giant, 1);
      const base = bladePoint(state, giant, 0);
      return { tx: tip.x, ty: tip.y, bx: base.x, by: base.y, t };
    };
    if (!prev || Math.hypot(cur.x - prev.x, cur.y - prev.y) > 3 || Math.abs(cur.rot - prev.rot) > Math.PI * 2
      || cur.facing !== prev.facing) {
      // First frame, respawn, landing (roll reset) or a turn: start a fresh trail.
      pts.length = 0;
      pts.push(sample(cur, now));
    } else {
      // The katana turns a lot between two frames: fill in the arc in small steps so the
      // trail is a smooth crescent, not a few straight wedges.
      const steps = Math.min(24, Math.max(1, Math.ceil(Math.abs(cur.rot - prev.rot) / 0.08)));
      const last = pts[pts.length - 1];
      for (let i = 1; i <= steps; i++) {
        const k = i / steps;
        const p = sample({
          x: prev.x + (cur.x - prev.x) * k, y: prev.y + (cur.y - prev.y) * k,
          rot: prev.rot + (cur.rot - prev.rot) * k, facing: cur.facing,
        }, prev.t + (now - prev.t) * k);
        if (i === steps && last && Math.hypot(p.tx - last.tx, p.ty - last.ty) < 0.03) break; // standing still
        pts.push(p);
      }
    }
    while (pts.length && now - pts[0].t > TRAIL_MS) pts.shift();
    if (pts.length < 2) return;

    // Screen points; k = 1 right behind the blade, 0 at the end of the trail.
    const P = pts.map((p) => ({
      tx: sx(p.tx), ty: sy(p.ty), bx: sx(p.bx), by: sy(p.by), k: Math.max(0, 1 - (now - p.t) / TRAIL_MS),
    }));
    // Inner edge: at the blade the guard, further back closer to the tip. `share` is how
    // much of the blade a band covers (1 = whole blade, small = a thin edge at the tip).
    const inner = (p, share) => ({ x: p.tx + (p.bx - p.tx) * p.k * share, y: p.ty + (p.by - p.ty) * p.k * share });
    const band = (fill, share, alpha) => {
      ctx.fillStyle = fill;
      for (let i = 1; i < P.length; i++) {
        const a = P[i - 1];
        const b = P[i];
        if (b.k <= 0) continue;
        const ia = inner(a, share);
        const ib = inner(b, share);
        ctx.globalAlpha = alpha * b.k;
        ctx.beginPath();
        ctx.moveTo(a.tx, a.ty);
        ctx.lineTo(b.tx, b.ty);
        ctx.lineTo(ib.x, ib.y);
        ctx.lineTo(ia.x, ia.y);
        ctx.closePath();
        ctx.fill();
      }
    };
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    band(color, 1, 0.42);
    // A bright edge along the path of the tip; with turbo it crackles yellow.
    band(turbo ? '#ffe156' : '#ffffff', turbo ? 0.3 : 0.16, turbo ? 0.7 : 0.5);
    ctx.restore();
  }

  function drawEffects() {
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life));
      if (p.slash !== undefined) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(2, S * 0.06 * p.life);
        const dx = Math.cos(p.slash) * p.len * 0.5;
        const dy = Math.sin(p.slash) * p.len * 0.5;
        ctx.beginPath();
        ctx.moveTo(sx(p.x - dx), sy(p.y - dy));
        ctx.lineTo(sx(p.x + dx), sy(p.y + dy));
        ctx.stroke();
        continue;
      }
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(sx(p.x), sy(p.y), Math.max(1.5, p.size * S), 0, Math.PI * 2);
      ctx.fill();
      if (p.wasp) {
        ctx.fillStyle = '#1b1d2e';
        ctx.fillRect(sx(p.x) - 1, sy(p.y) - p.size * S, 2, p.size * S * 2);
      }
    }
    ctx.globalAlpha = 1;
    ctx.textAlign = 'center';
    ctx.font = `800 ${Math.max(12, Math.round(S * 0.42))}px system-ui, sans-serif`;
    for (const p of popups) {
      ctx.globalAlpha = Math.min(1, p.life * 1.5);
      ctx.fillStyle = p.color;
      // Keep the whole text on screen, also for a ninja at the wall.
      const half = ctx.measureText(p.text).width / 2 + 6;
      outlinedText(p.text, Math.min(cssW - half, Math.max(half, sx(p.x))), sy(p.y));
    }
    ctx.globalAlpha = 1;
  }

  /** Text with a dark outline: reads like a soft shadow but costs far less than shadowBlur. */
  function outlinedText(text, x, y) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.strokeText(text, x, y);
    ctx.restore();
    ctx.fillText(text, x, y);
  }

  /** Soft coloured halo behind round things, replacing a costly shadowBlur glow. */
  function halo(x, y, inner, outer, color) {
    const g = ctx.createRadialGradient(x, y, inner, x, y, outer);
    // Fade to the same colour at alpha 0 (fading to transparent black leaves a grey rim).
    const clear = color.startsWith('#')
      ? `rgba(${parseInt(color.slice(1, 3), 16)}, ${parseInt(color.slice(3, 5), 16)}, ${parseInt(color.slice(5, 7), 16)}, 0)`
      : color.replace(/,\s*[\d.]+\)$/, ', 0)');
    g.addColorStop(0, color);
    g.addColorStop(1, clear);
    ctx.fillStyle = g;
    ctx.fillRect(x - outer, y - outer, outer * 2, outer * 2);
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function draw(now, list) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const t = now / 1000;
    drawDojo();
    drawLava(now);
    const st = serverNow();
    for (const f of fruits.values()) {
      const pos = HUB.fruitPosition(f, st);
      if (pos.y - f.r > H + 3) continue;
      drawFruit(f, pos, t);
    }
    for (const it of items.values()) {
      const pos = HUB.fruitPosition(it, st);
      if (pos.y - it.r > H + 3) continue;
      drawItem(it, pos, t);
    }
    for (const h of halves) drawHalf(h, t);
    // Trails first, so every ninja is drawn on top of all of them.
    const live = new Set();
    for (const o of list) {
      live.add(o.id);
      drawTrail(o.id, o, o.eff & BIT.giant, (playerInfo.get(o.id) || {}).color || '#ccc', now, o.eff & BIT.turbo);
    }
    if (me.id) {
      live.add(me.id);
      drawTrail(me.id, ninja, effectOn('giant', now), me.color, now, effectOn('turbo', now));
    }
    for (const id of trails.keys()) if (!live.has(id)) trails.delete(id);
    for (const o of list) {
      const info = playerInfo.get(o.id) || { name: '?', color: '#ccc' };
      drawNinja(o, info.color, info.name, now, { spinning: !!o.air, eff: o.eff, bot: info.bot });
    }
    if (me.id) {
      const stun = now < ninja.stunnedUntil;
      drawNinja({ ...ninja, stun }, me.color, '▼ du', now, { isMe: true, spinning: bladeActive(now), eff: myBits(now) });
    }
    drawStars(now);
    drawCoins();
    drawEffects();
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  let last = gameNow();
  let acc = 0;
  let lastPosSent = 0;
  let lastPosKey = '';

  /**
   * Report the own ninja to the hub (throttled). Claims (cut, collect, bump) force a
   * fresh report first, so the hub never checks them against a stale position.
   */
  function sendPos(now, force) {
    if (!me.id) return;
    const key = `${round2(ninja.x)}:${round2(ninja.y)}:${round2(ninja.rot)}`;
    if (!force && key === lastPosKey && now - lastPosSent <= 500) return;
    if (force && key === lastPosKey) return;
    send({ type: 'pos', x: round2(ninja.x), y: round2(ninja.y), rot: round2(ninja.rot), air: bladeActive(now), facing: ninja.facing });
    lastPosKey = key;
    lastPosSent = now;
  }

  // Performance meter, shown with ?fps in the address: frames per second, the time the
  // game needs per frame (simulation + drawing commands) and the canvas size in pixels.
  const perf = /[?&]fps\b/.test(location.search) ? createPerfMeter() : null;

  function createPerfMeter() {
    const el = document.createElement('div');
    el.className = 'perf-meter';
    document.body.append(el);
    let frames = 0;
    let work = 0;
    let worst = 0;
    let since = performance.now();
    const stats = { fps: 0, avgMs: 0, maxMs: 0 };
    return {
      stats,
      record(ms) {
        frames++;
        work += ms;
        worst = Math.max(worst, ms);
        const t = performance.now();
        if (t - since < 1000) return;
        stats.fps = Math.round((frames * 1000) / (t - since));
        stats.avgMs = Math.round((work / frames) * 100) / 100;
        stats.maxMs = Math.round(worst * 100) / 100;
        el.textContent = `${stats.fps} fps · Ø ${stats.avgMs.toFixed(1)} ms · max ${stats.maxMs.toFixed(1)} ms · ${canvas.width}×${canvas.height} (${dpr}×)`;
        frames = 0;
        work = 0;
        worst = 0;
        since = t;
      },
    };
  }

  function frame() {
    const frameStart = performance.now();
    // During a pause the game clock stands still: dt is 0 and the picture freezes.
    const now = gameNow();
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const list = otherNinjas(now);
    if (!pausedSince) {
      acc += dt;
      while (acc >= STEP) {
        step(STEP, now);
        acc -= STEP;
      }
      checkCuts(now);
      checkCollect(now);
      checkBumps(now, list);
      updateOwnStars(now, list);

      if (now - lastPosSent >= POS_INTERVAL_MS) sendPos(now, false);

      updateEffects(dt);
      updateCoins(dt, list);
      updateLava(now, dt);
      updateSwish(now);
      updateClocks();
    }
    draw(now, list);
    if (window.__ninja && window.__ninja.onFrame) window.__ninja.onFrame(now);
    if (perf) perf.record(performance.now() - frameStart);
    requestAnimationFrame(frame);
  }

  $('hud-code').textContent = roomCode;
  $('lobby-code').textContent = roomCode;
  $('start').addEventListener('click', () => send({ type: 'start' }));

  // ---------------------------------------------------------------------------
  // Menu (top right): room, sound, music, full screen, leave. Open = paused for all.
  // ---------------------------------------------------------------------------
  const menuEl = $('menu');
  const menuBtn = $('menu-btn');
  const pauseOverlay = $('pause-overlay');
  let menuOpen = false;

  function setMenu(open) {
    if (menuOpen === open) return;
    menuOpen = open;
    menuEl.hidden = !open;
    menuBtn.textContent = open ? '✕' : '☰';
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.setAttribute('aria-label', open ? 'Menü schließen' : 'Menü öffnen');
    // In the lobby nothing runs, so there is nothing to pause.
    if (state && state.phase !== 'lobby') send({ type: 'pause', on: open });
    else if (!open) send({ type: 'pause', on: false });
    if (state) applyPause(state);
  }

  /** What the open menu says about the pause. */
  function renderMenuNote() {
    const note = $('menu-note');
    const running = state && state.phase !== 'lobby';
    note.hidden = !menuOpen || !running;
    if (note.hidden) return;
    note.textContent = state.paused && state.paused.length
      ? '⏸ Das Spiel ist für alle pausiert'
      : '▶ Die Pause ist vorbei, das Spiel läuft weiter';
  }

  menuBtn.addEventListener('click', () => setMenu(!menuOpen));
  $('menu-close').addEventListener('click', () => setMenu(false));
  menuEl.addEventListener('click', (e) => { if (e.target === menuEl) setMenu(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuOpen) setMenu(false); });

  /** One menu row with an on/off state on the right. */
  function renderToggle(btn, on, onText = 'an', offText = 'aus') {
    btn.classList.toggle('off', !on);
    btn.querySelector('em').textContent = on ? onText : offText;
  }

  // Sound on/off, remembered per device.
  const soundBtn = $('sound');
  const renderSound = () => {
    soundBtn.firstChild.textContent = SFX.muted ? '🔇 Ton ' : '🔊 Ton ';
    renderToggle(soundBtn, !SFX.muted);
  };
  soundBtn.addEventListener('click', () => {
    SFX.setMuted(!SFX.muted);
    renderSound();
  });
  renderSound();

  // Background music on/off, separate from the sound effects.
  const musicBtn = $('music');
  const renderMusic = () => renderToggle(musicBtn, !SFX.music.off);
  musicBtn.addEventListener('click', () => {
    SFX.music.setOff(!SFX.music.off);
    // While paused the music waits for the resume.
    if (!SFX.music.off && state && state.phase === 'playing' && !pausedSince) SFX.music.start();
    renderMusic();
  });
  renderMusic();

  // Full screen (hidden where the browser cannot do it, e.g. iPhone Safari).
  const fsBtn = $('fs');
  // Fallback if the script did not load (a content blocker once ate it): no full screen, no crash.
  const FS = window.PloinkFullscreen || { supported: false, standalone: false, active: false, toggle() {}, onChange() {} };
  const renderFs = () => {
    fsBtn.hidden = !FS.supported || FS.standalone;
    renderToggle(fsBtn, FS.active);
  };
  fsBtn.addEventListener('click', () => {
    FS.toggle();
    renderFs();
  });
  FS.onChange(renderFs);
  renderFs();

  // Connection panel (net-panel.js): how this phone is paired with the others.
  const netBtn = $('netinfo');
  const NetPanel = window.PloinkNetPanel;
  if (NetPanel) {
    NetPanel.onStatus((text, level) => {
      const em = netBtn.querySelector('em');
      em.textContent = text;
      em.dataset.level = level;
    });
    netBtn.addEventListener('click', () => NetPanel.open());
  } else {
    netBtn.hidden = true;
  }

  // Leaving: sign off at the hub so the ninja disappears at once, then back to the start.
  const leaveConfirm = $('leave-confirm');
  function leaveGame() {
    leaving = true;
    clearTimeout(reconnectTimer);
    send({ type: 'leave' });
    SFX.music.stop();
    setTimeout(() => { location.href = './'; }, 150); // let the message go out first
  }
  $('leave').addEventListener('click', () => {
    // Mid-round ask first (the round's points are lost); in the lobby just go.
    if (state && state.phase !== 'lobby') leaveConfirm.hidden = false;
    else leaveGame();
  });
  $('leave-yes').addEventListener('click', leaveGame);
  $('leave-no').addEventListener('click', () => {
    leaveConfirm.hidden = true;
    setMenu(false); // "Weiterspielen" means back into the game
  });
  // Rules: a menu item of the lobby, opened as their own sheet.
  const rulesEl = $('rules');
  $('rules-btn').addEventListener('click', () => { rulesEl.hidden = false; });
  $('rules-close').addEventListener('click', () => { rulesEl.hidden = true; });
  rulesEl.addEventListener('click', (e) => { if (e.target === rulesEl) rulesEl.hidden = true; });

  $('lobby-leave').addEventListener('click', (e) => {
    e.preventDefault();
    leaveGame();
  });

  resize();
  connect();
  requestAnimationFrame(frame);

  // Expose a tiny hook for automated tests.
  window.__ninja = {
    ninja,
    fruits,
    items,
    myEffects,
    trails,
    jump,
    slash,
    send,
    serverNow,
    get state() { return state; },
    get me() { return me; },
    get paused() { return !!pausedSince; },
    setMenu,
    gameNow,
    coins,
    spawnCoins,
    get perf() { return perf && perf.stats; },
    get others() { return otherNinjas(gameNow()); },
    toScreen: (x, y) => ({ x: sx(x), y: sy(y), scale: S }),
    // Average time to draw one frame (drawing is flushed via a 1-pixel readback).
    benchDraw(n = 60) {
      const list = otherNinjas(gameNow());
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        draw(gameNow(), list);
        ctx.getImageData(0, 0, 1, 1);
      }
      return (performance.now() - t0) / n;
    },
    onFrame: null, // tests can capture frames at exact animation moments
  };
})();
