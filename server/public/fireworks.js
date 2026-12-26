'use strict';

// Fireworks on a transparent canvas above the page (Plätzchen-Duell, New Year's edition).
// PloinkFireworks.show(canvas, { seconds, power }) returns a stop function. Silent on purpose.

(() => {
  const COLORS = ['#ffd23d', '#ff5d73', '#4dd6ff', '#7ee081', '#c77dff', '#ff9f68', '#ffffff'];
  const MAX_SPARKS = 900;
  const GRAVITY = 70;

  /** Velocity directions (unit length and below) for the different kinds of rockets. */
  function burst(kind) {
    const out = [];
    if (kind === 'heart') {
      for (let i = 0; i < 46; i++) {
        const t = (i / 46) * Math.PI * 2;
        out.push([Math.sin(t) ** 3, -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 16]);
      }
    } else if (kind === 'ring') {
      const tilt = 0.35 + Math.random() * 0.5;
      for (let i = 0; i < 44; i++) {
        const a = (i / 44) * Math.PI * 2;
        out.push([Math.cos(a), Math.sin(a) * tilt]);
      }
    } else {
      const n = kind === 'willow' ? 60 : 80;
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const v = Math.sqrt(Math.random());
        out.push([Math.cos(a) * v, Math.sin(a) * v]);
      }
    }
    return out;
  }

  function show(canvas, { seconds = 10, power = 0.8 } = {}) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};
    canvas.hidden = false;
    const ctx = canvas.getContext('2d');
    const rockets = [];
    const sparks = [];
    const flashes = [];
    let w = 0;
    let h = 0;
    let raf = 0;
    let last = performance.now();
    let elapsed = 0;
    let nextAt = 0;

    function fit() {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = rect.width;
      h = rect.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function launch() {
      const flight = 0.8 + Math.random() * 0.4;
      const x = w * (0.15 + Math.random() * 0.7);
      const top = h * (0.1 + Math.random() * 0.32);
      rockets.push({ x, y: h + 5, vx: (Math.random() - 0.5) * 50, vy: (top - h) / flight, left: flight });
    }

    function explode(r) {
      const roll = Math.random();
      const kind = roll < 0.15 ? 'heart' : roll < 0.35 ? 'ring' : roll < 0.55 ? 'willow' : 'peony';
      const color = COLORS[Math.floor(Math.random() * COLORS.length)];
      const second = COLORS[Math.floor(Math.random() * COLORS.length)];
      const speed = Math.min(w, 480) * (0.32 + 0.22 * Math.min(1, power)) * (kind === 'heart' ? 0.8 : 1);
      burst(kind).forEach(([dx, dy], i) => {
        if (sparks.length >= MAX_SPARKS) return;
        const life = kind === 'willow' ? 1.9 : 1.1 + Math.random() * 0.5;
        sparks.push({
          x: r.x, y: r.y, vx: dx * speed, vy: dy * speed, life, age: 0,
          color: kind === 'willow' ? '#ffcf6b' : i % 3 === 0 ? second : color,
          size: kind === 'willow' ? 2 : 3, tail: kind === 'willow' ? 0.3 : 0.16, twinkle: Math.random() < 0.3,
        });
      });
      flashes.push({ x: r.x, y: r.y, age: 0 });
    }

    /** A glowing point with a fading tail as long as `flight` seconds of its flight. */
    function streak(p, flight, color, size, alpha) {
      ctx.strokeStyle = color;
      for (const [part, a, k] of [[1, 0.22, 0.6], [0.55, 0.45, 0.85], [0.12, 1, 1]]) {
        ctx.globalAlpha = alpha * a;
        ctx.lineWidth = size * k;
        ctx.beginPath();
        ctx.moveTo(p.x - p.vx * flight * part, p.y - p.vy * flight * part);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
    }

    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      elapsed += dt;
      if (elapsed < seconds && elapsed >= nextAt) {
        launch();
        if (Math.random() < power * 0.5) launch();
        nextAt = elapsed + (0.35 + Math.random() * 0.7) / Math.max(0.3, power);
      }
      ctx.clearRect(0, 0, w, h);
      ctx.lineCap = 'round';
      for (let i = rockets.length - 1; i >= 0; i--) {
        const r = rockets[i];
        r.left -= dt;
        r.x += r.vx * dt;
        r.y += r.vy * dt;
        streak(r, 0.11, '#ffcf6b', 2.6, 0.9);
        if (r.left <= 0) {
          rockets.splice(i, 1);
          explode(r);
        }
      }
      for (let i = flashes.length - 1; i >= 0; i--) {
        const f = flashes[i];
        f.age += dt;
        if (f.age > 0.28) {
          flashes.splice(i, 1);
          continue;
        }
        const r = Math.min(w, 480) * 0.22;
        const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r);
        g.addColorStop(0, 'rgba(255,255,255,0.75)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.globalAlpha = 1 - f.age / 0.28;
        ctx.fillStyle = g;
        ctx.fillRect(f.x - r, f.y - r, r * 2, r * 2);
      }
      const drag = 0.25 ** dt;
      for (let i = sparks.length - 1; i >= 0; i--) {
        const s = sparks[i];
        s.age += dt;
        if (s.age >= s.life) {
          sparks.splice(i, 1);
          continue;
        }
        s.vx *= drag;
        s.vy = s.vy * drag + GRAVITY * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        const fade = 1 - s.age / s.life;
        const alpha = s.twinkle && s.age > 0.5 ? fade * Math.random() : Math.min(1, fade * 1.6);
        streak(s, s.tail * Math.min(1, s.age * 6), s.color, s.size * (0.5 + 0.5 * fade), alpha);
      }
      ctx.globalAlpha = 1;
      if (elapsed > seconds && rockets.length === 0 && sparks.length === 0) {
        stop();
        return;
      }
      raf = requestAnimationFrame(frame);
    }

    function stop() {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', fit);
      ctx.clearRect(0, 0, w, h);
      canvas.hidden = true;
    }

    fit();
    window.addEventListener('resize', fit);
    raf = requestAnimationFrame(frame);
    return stop;
  }

  window.PloinkFireworks = { show };
})();
