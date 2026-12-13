/* FxFine Replay site: "Try a replay" demo.
   Replays real EURUSD 5-minute candles (from the sample file) on a canvas, with a simple buy/sell practice.
   Each candle forms tick by tick, the same idea as the app's Live Candle. */
(() => {
  'use strict';
  const root = document.querySelector('[data-demo]'), D = window.FX_DEMO;
  if (!root || !D) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cv = root.querySelector('canvas'), ctx = cv.getContext('2d');
  const $ = s => root.querySelector(s);
  const css = getComputedStyle(root), col = n => css.getPropertyValue(n).trim();
  const bars = D.c, N = bars.length, P = 1e5, VIS = 84, START = 110, SPEEDS = [1, 2, 4, 8];
  const T0 = Date.parse(D.from + ':00Z');

  let idx = START, u = 0, playing = false, speed = 1, pos = null, balance = 5000;
  let W = 0, H = 0, lo = 0, hi = 0, inView = false, last = 0, raf = 0, dirty = true, started = false;

  const money = v => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const price = v => (v / P).toFixed(5);
  const hhmm = i => { const t = new Date(T0 + i * 300000); return String(t.getUTCHours()).padStart(2, '0') + ':' + String(t.getUTCMinutes()).padStart(2, '0'); };

  /* the price path inside one candle: open, then the first extreme, the second extreme, close */
  const path = b => (b[3] >= b[0] ? [b[0], b[2], b[1], b[3]] : [b[0], b[1], b[2], b[3]]);
  function live(i, k) {
    const b = bars[i], w = path(b), s = Math.min(2.999, k * 3), a = Math.floor(s), f = s - a;
    const cur = w[a] + (w[a + 1] - w[a]) * f;
    let h = Math.max(w[0], cur), l = Math.min(w[0], cur);
    for (let j = 1; j <= a; j++) { h = Math.max(h, w[j]); l = Math.min(l, w[j]); }
    return [b[0], h, l, cur];
  }
  const now = () => live(idx, u)[3];

  function size() {
    const r = cv.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(10, r.width); H = Math.max(10, r.height);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); dirty = true;
  }

  function targetRange() {
    let l = Infinity, h = -Infinity;
    for (let i = Math.max(0, idx - VIS); i <= idx; i++) { const b = i === idx ? live(idx, u) : bars[i]; h = Math.max(h, b[1]); l = Math.min(l, b[2]); }
    if (pos) { h = Math.max(h, pos.entry); l = Math.min(l, pos.entry); }
    const pad = (h - l) * .12 + 6; return [l - pad, h + pad];
  }

  function draw() {
    const up = col('--up') || '#2bd3a2', dn = col('--down') || '#ff5468', mute = col('--mute') || '#9b9bbd';
    ctx.clearRect(0, 0, W, H);
    const axisW = W < 520 ? 56 : 68, padT = 14, padB = 26, cw = W - axisW, ch = H - padT - padB;
    const step = cw / (VIS * 1.16), xNow = cw - VIS * .16 * step - step / 2;
    const xOf = i => xNow - (idx - i) * step, y = p => padT + (hi - p) / (hi - lo) * ch;
    ctx.font = '500 11px ui-monospace, "SF Mono", Menlo, Consolas, monospace'; ctx.textBaseline = 'middle';

    /* grid and price axis */
    ctx.lineWidth = 1;
    for (let k = 0; k <= 5; k++) {
      const p = hi - (hi - lo) * k / 5, yy = Math.round(y(p)) + .5;
      ctx.strokeStyle = 'rgba(255,255,255,.055)'; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(cw, yy); ctx.stroke();
      ctx.fillStyle = mute; ctx.textAlign = 'left'; ctx.fillText(price(p), cw + 8, yy);
    }
    ctx.textAlign = 'center';
    for (let i = Math.max(0, idx - VIS); i <= idx + 12; i++) {
      if (i % 16) continue; const x = xOf(i); if (x < 20 || x > cw - 20) continue;
      ctx.strokeStyle = 'rgba(255,255,255,.04)'; ctx.beginPath(); ctx.moveTo(Math.round(x) + .5, padT); ctx.lineTo(Math.round(x) + .5, H - padB); ctx.stroke();
      ctx.fillStyle = mute; ctx.fillText(hhmm(i), x, H - 11);
    }

    /* trade overlay (under the candles) */
    const cur = now();
    if (pos) {
      const yE = y(pos.entry), yC = y(cur), win = pos.side * (cur - pos.entry) >= 0;
      ctx.fillStyle = win ? 'rgba(43,211,162,.12)' : 'rgba(255,84,104,.12)';
      ctx.fillRect(xOf(pos.at) - step / 2, Math.min(yE, yC), cw - (xOf(pos.at) - step / 2), Math.abs(yC - yE));
    }

    /* candles */
    const bw = Math.max(1.6, step * .66);
    for (let i = Math.max(0, idx - VIS); i <= idx; i++) {
      const b = i === idx ? live(idx, u) : bars[i], x = Math.round(xOf(i)) + .5, upc = b[3] >= b[0], c = upc ? up : dn;
      ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x, y(b[1])); ctx.lineTo(x, y(b[2])); ctx.stroke();
      const t = y(Math.max(b[0], b[3])), h = Math.max(1.2, Math.abs(y(b[0]) - y(b[3])));
      ctx.fillRect(x - bw / 2, t, bw, h);
    }

    /* replay cursor */
    ctx.setLineDash([4, 5]); ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,84,104,.55)'; ctx.beginPath(); ctx.moveTo(Math.round(xNow) + .5, padT); ctx.lineTo(Math.round(xNow) + .5, H - padB); ctx.stroke();
    const upNow = cur >= bars[idx][0], pc = upNow ? up : dn, yP = Math.round(y(cur)) + .5;
    ctx.strokeStyle = pc; ctx.globalAlpha = .55; ctx.beginPath(); ctx.moveTo(0, yP); ctx.lineTo(cw, yP); ctx.stroke(); ctx.globalAlpha = 1;
    if (pos) {
      const yE = Math.round(y(pos.entry)) + .5; ctx.strokeStyle = 'rgba(167,123,255,.9)'; ctx.beginPath(); ctx.moveTo(0, yE); ctx.lineTo(cw, yE); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = 'rgba(167,123,255,.95)'; ctx.textAlign = 'left';
      ctx.fillText((pos.side > 0 ? 'Buy ' : 'Sell ') + '0.10 at ' + price(pos.entry), 10, yE - 9);
    }
    ctx.setLineDash([]);

    /* price tag */
    ctx.fillStyle = pc; ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(cw + 2, yP - 10, axisW - 4, 20, 5); else ctx.rect(cw + 2, yP - 10, axisW - 4, 20);
    ctx.fill(); ctx.fillStyle = '#04120d'; ctx.textAlign = 'center'; ctx.font = '600 11px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
    ctx.fillText(price(cur), cw + axisW / 2, yP + .5);
  }

  /* interface */
  const el = { pnl: $('[data-pnl]'), bal: $('[data-bal]'), cnt: $('[data-count]'), play: $('[data-act="play"]'), spd: $('[data-act="speed"]'),
    buy: $('[data-act="buy"]'), sell: $('[data-act="sell"]'), close: $('[data-act="close"]'), note: $('[data-note]') };
  const ICON_PLAY = '<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor"><path d="M6 3.8v12.4a.8.8 0 001.2.7l10-6.2a.8.8 0 000-1.4l-10-6.2A.8.8 0 006 3.8z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor"><rect x="4.5" y="3.5" width="4" height="13" rx="1.2"/><rect x="11.5" y="3.5" width="4" height="13" rx="1.2"/></svg>';
  function ui() {
    const p = pos ? pos.side * (now() - pos.entry) / 10 : 0;
    el.pnl.textContent = money(p); el.pnl.className = p > 0.004 ? 'up' : p < -0.004 ? 'down' : '';
    el.bal.textContent = money(balance); el.cnt.textContent = (idx + 1) + ' / ' + N;
    el.buy.hidden = el.sell.hidden = !!pos; el.close.hidden = !pos;
    el.play.innerHTML = playing ? ICON_PAUSE : ICON_PLAY; el.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    el.spd.textContent = speed + 'x';
  }
  const say = t => { if (el.note) el.note.textContent = t; };

  function setPlaying(v) { playing = v && idx < N - 1; dirty = true; ui(); }
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return; const a = b.dataset.act; started = true;
    if (a === 'play') { if (idx >= N - 1) { idx = START; u = 0; pos = null; } setPlaying(!playing); }
    if (a === 'fwd') { setPlaying(false); if (idx < N - 1) { idx++; u = 0; } }
    if (a === 'back') { setPlaying(false); if (u > 0) u = 0; else if (idx > 30) idx--; }
    if (a === 'speed') speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    if (a === 'buy' || a === 'sell') { pos = { side: a === 'buy' ? 1 : -1, entry: now(), at: idx }; say('Trade open. Press play and watch the result move.'); }
    if (a === 'close' && pos) { const p = pos.side * (now() - pos.entry) / 10; balance += p; pos = null; say('Closed with ' + money(p) + '. Balance is now ' + money(balance) + '.'); }
    dirty = true; ui(); if (!raf && inView) raf = requestAnimationFrame(tick);
  });

  function tick(t) {
    raf = requestAnimationFrame(tick); const dt = Math.min(.05, (t - last) / 1000); last = t;
    if (playing) {
      u += dt * speed * 1.7;
      while (u >= 1) { u -= 1; idx++; if (idx >= N - 1) { idx = N - 1; u = 1; setPlaying(false); say('End of the sample. Press play to start again.'); break; } }
      dirty = true;
    }
    const [tl, th] = targetRange(), k = 1 - Math.exp(-dt * 7);
    if (Math.abs(tl - lo) > .4 || Math.abs(th - hi) > .4) { lo += (tl - lo) * k; hi += (th - hi) * k; dirty = true; }
    if (dirty) { draw(); ui(); dirty = false; }
  }

  const range = targetRange(); lo = range[0]; hi = range[1];
  new ResizeObserver(size).observe(cv); size(); ui();
  new IntersectionObserver(es => {
    inView = es[0].isIntersecting;
    if (inView) { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } if (!started && !reduce) { started = true; setTimeout(() => setPlaying(true), 500); } }
    else if (raf) { cancelAnimationFrame(raf); raf = 0; if (playing) setPlaying(false); }
  }, { threshold: .35 }).observe(root);
})();
