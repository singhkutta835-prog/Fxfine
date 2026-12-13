/* FxFine Replay site behaviour: story text, HUD, feature tiles + detail sheet, menu, copy. */
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), sm = t => (t = clamp(t, 0, 1), t * t * (3 - 2 * t));
  const cfg = window.FX_CONFIG || {};
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* config-driven links */
  $$('[data-apk]').forEach(a => { a.href = cfg.apk; a.setAttribute('download', cfg.apkName || ''); });
  $$('[data-ig]').forEach(a => { a.href = cfg.instagram; a.target = '_blank'; a.rel = 'noopener'; });
  $$('[data-v]').forEach(el => el.textContent = cfg.version);
  $$('[data-size]').forEach(el => el.textContent = cfg.sizeLabel);
  $$('[data-sha]').forEach(el => el.textContent = cfg.sha256);

  /* menu */
  const sn = $('.sheet-nav'), mb = $('.menu-btn');
  if (sn && mb) {
    const set = o => { sn.classList.toggle('open', o); mb.setAttribute('aria-expanded', o); document.body.style.overflow = o ? 'hidden' : ''; };
    mb.addEventListener('click', () => set(true));
    $$('.x, a', sn).forEach(e => e.addEventListener('click', () => set(false)));
    addEventListener('keydown', e => e.key === 'Escape' && set(false));
  }

  /* copy */
  $$('[data-copy]').forEach(b => b.addEventListener('click', async () => {
    const t = $(b.dataset.copy).textContent.trim(), old = b.textContent;
    try { await navigator.clipboard.writeText(t); b.textContent = 'Copied'; } catch (e) { const r = document.createRange(); r.selectNodeContents($(b.dataset.copy)); const s = getSelection(); s.removeAllRanges(); s.addRange(r); b.textContent = 'Selected'; }
    setTimeout(() => b.textContent = old, 1600);
  }));

  /* loader: progress eases toward 90%, then completes when the page and the 3D scene are ready */
  const loader = $('.loader');
  if (loader) {
    const bar = $('.loader .bar i'), pct = $('[data-pct]', loader);
    let shown = 0, target = 8, finishing = false, t0 = performance.now();
    const paint = () => {
      shown += (target - shown) * (reduce ? 1 : .09); if (target - shown < .15) shown = target;
      const v = Math.round(shown); pct.textContent = v; bar.style.width = shown.toFixed(1) + '%';
      if (!finishing) target = Math.min(90, 8 + (performance.now() - t0) / 38);
      if (shown >= 99.9 && finishing) return leave();
      requestAnimationFrame(paint);
    };
    const leave = () => { setTimeout(() => { loader.classList.add('done'); document.body.classList.add('ready'); }, 260); };
    const pageReady = new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true }));
    const sceneReady = new Promise(r => { if (document.documentElement.classList.contains('no-gl')) return r(); addEventListener('fx:ready', r, { once: true }); setTimeout(r, 4500); });
    const minTime = new Promise(r => setTimeout(r, reduce ? 0 : 1300));
    Promise.all([pageReady, sceneReady, minTime]).then(() => { finishing = true; target = 100; });
    setTimeout(() => { finishing = true; target = 100; }, 7000);
    requestAnimationFrame(paint);
  }

  /* story */
  const story = $('#story');
  const scenes = $$('.scene[data-from]');
  const rail = $('.rail');
  if (story && scenes.length) {
    const labels = ['Start', 'Replay', 'Trade', 'Special tools', 'Blind chart', 'Get it'];
    if (rail) scenes.forEach((s, i) => {
      const a = document.createElement('a'); a.href = '#'; a.innerHTML = `<span>${labels[i] || ''}</span>`; a.setAttribute('aria-label', labels[i] || 'Scene ' + (i + 1));
      a.addEventListener('click', e => { e.preventDefault(); const f = +s.dataset.from, t = +s.dataset.to; const p = i === 0 ? 0 : (f + t) / 2; scrollTo({ top: story.offsetTop + p * (story.offsetHeight - innerHeight), behavior: reduce ? 'auto' : 'smooth' }); });
      rail.appendChild(a);
    });
    const SCENE_COLORS = [null, '#7b8cff', '#2bd3a2', '#c58bff', '#ff5f8a', '#7b8cff'];
    scenes.forEach((sc, i) => { if (SCENE_COLORS[i]) sc.style.setProperty('--c', SCENE_COLORS[i]); });
    const dots = rail ? $$('a', rail) : [];
    let sp = 0;
    function paint() {
      const r = story.getBoundingClientRect(), span = r.height - innerHeight, p = clamp(-r.top / span, 0, 1);
      sp += (p - sp) * (reduce ? 1 : .18);
      scenes.forEach((s, i) => {
        const f = +s.dataset.from, t = +s.dataset.to, fi = i === 0 ? .0001 : .03, fo = .03;
        const inn = i === 0 ? 1 : sm((sp - f) / fi), out = sm((sp - t) / fo), a = inn * (1 - out);
        s.style.opacity = a.toFixed(3);
        s.style.transform = `translate3d(0,${((1 - inn) * 34 - out * 34).toFixed(1)}px,0)`;
        s.classList.toggle('on', a > .5);
        s.style.visibility = a < .01 ? 'hidden' : 'visible';
        if (dots[i]) dots[i].classList.toggle('on', a > .5);
        if (a > .5 && rail && SCENE_COLORS[i]) rail.style.setProperty('--rail', SCENE_COLORS[i]);
      });
      document.body.classList.toggle('after-story', r.bottom < innerHeight * .6);
    }
    addEventListener('scroll', paint, { passive: true }); addEventListener('resize', paint);
    (function loop() { paint(); requestAnimationFrame(loop); })();
  }

  /* feature data */
  const B = (document.body.dataset.base || '');
  const FEATURES = [
    { id: 'replay', c: '#7b8cff', pos: 41, g: 'core', t: 'Candle-by-candle replay', s: 'Press play and watch old prices move like they are live.', img: 'replay',
      what: 'Load a price file and the chart starts at a point in the past. Press play and new candles appear one at a time. Pause whenever you like, step forward or back by one candle, or change the speed.',
      how: ['Tap CSV and pick your price file.', 'Press play, or step forward one candle at a time.', 'Change the speed with the 1x / 2x button.'] },
    { id: 'draw', c: '#3dd9ff', pos: 52, g: 'core', t: 'Drawing tools', s: 'Mark zones and levels while the market keeps moving.', img: 'draw',
      what: 'Draw zones right on the chart and drag the corners to resize them. Lock a drawing so it stays put, change the line thickness, or delete it. Your drawings stay in place while the replay runs.',
      how: ['Open the menu and choose Drawing tools.', 'Drag across the chart to make a zone.', 'Use Lock, the line style and the bin to adjust it.'] },
    { id: 'trade', c: '#2bd3a2', pos: 72, g: 'core', t: 'Long and short trades', s: 'Place a trade and see risk against reward as you drag.', img: 'trade',
      what: 'Open a long or short position on the chart. Drag the take-profit and stop-loss handles and the risk-to-reward ratio updates as you move them. Your balance, equity and profit sit at the top of the screen.',
      how: ['Open Trade execution from the menu.', 'Drag the green and red handles to set your target and stop.', 'Tap the tick to place the trade, then let the replay run.'] },
    { id: 'csv', c: '#ffb84a', pos: 100, g: 'core', t: 'Your data, offline', s: 'Bring any market as a CSV file. Replay needs no internet.', img: 'menu',
      what: 'Replay runs from the price file on your phone, so it works without a connection. Use any market you have a CSV for. Sample files for EURUSD and XAUUSD are on the Data page.',
      how: ['Download a CSV, or use one of our samples.', 'Tap CSV in the app and choose the file.', 'Pick a timeframe and start replaying.'] },
    { id: 'blind', c: '#ff5f8a', pos: 50, g: 'special', t: 'Blind Chart', s: 'Hide the dates and prices, then trade from a random point.', img: 'blind-cut',
      what: 'Blind Chart keeps your symbol but hides the calendar dates and the price numbers, then moves you to a random slice of history. You cannot lean on what you remember, so you practise reading the chart itself.',
      how: ['Open Special Tools and turn on Blind Chart.', 'Tap the scissors button and confirm Yes, cut chart.', 'Trade the slice. Dates and prices stay hidden.'] },
    { id: 'prop', c: '#a77bff', pos: 16, g: 'special', t: 'Prop-Firm Challenge', s: 'Practise funded-account rules before you pay for a real challenge.', img: 'prop',
      what: 'Set a profit target, a daily drawdown limit and a static or trailing drawdown, plus five optional hidden rules. The app tracks them while you trade, the way a funded-account challenge would.',
      how: ['Turn on Prop-Firm Challenge in Special Tools.', 'Set your target and drawdown limits.', 'Trade, and watch the bars fill as you near a limit.'] },
    { id: 'live', c: '#ff8a4a', pos: 25, g: 'special', t: 'Live Candle', s: 'Watch each candle form tick by tick. It freezes when you pause.', img: 'live',
      what: 'Instead of a candle appearing all at once, Live Candle builds it from smaller price moves inside the candle, scaled to your replay speed. Pause the replay and it stops at once.',
      how: ['Turn on Live Candle in Special Tools.', 'Press play and watch the newest candle move.', 'Pause to freeze it exactly where it is.'] },
    { id: 'heat', c: '#e46bff', pos: 62, g: 'special', t: 'Liquidity heatmap', s: 'See likely supply and demand zones built from your own data.', img: 'toolsuite',
      what: 'Heatmap estimates supply and demand zones, and areas where liquidity may sit, using only the prices in your CSV. It is an estimate to help you study, not a trading signal.',
      how: ['Open Special Tools.', 'Tap Open next to Heatmap.', 'Compare the zones with how price actually moved.'] },
  ];
  const sheet = $('.fsheet');
  const plus = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 4v12M4 10h12"/></svg>';
  $$('[data-tiles]').forEach(host => {
    const want = host.dataset.tiles, list = FEATURES.filter(f => want === 'all' || f.g === want);
    host.innerHTML = list.map(f => `<button class="tile" type="button" data-id="${f.id}" style="--c:${f.c}" aria-label="${f.t}: open details">
      <span class="shot"><img src="${B}img/${f.img}.webp" style="object-position:50% ${f.pos}%" alt="${f.t} in the FxFine Replay app" loading="lazy" decoding="async"><span class="badge ${f.g === 'special' ? 'sp' : ''}"><i></i>${f.g === 'special' ? 'Special tool' : 'Free'}</span><span class="more">${plus}</span></span>
      <span class="meta"><h3>${f.t}</h3><p>${f.s}</p></span></button>`).join('');
  });
  let cur = null;
  function fill(f) {
    cur = f; sheet.style.setProperty('--c', f.c);
    $('.fsheet .pic img').src = `${B}img/${f.img}.webp`; $('.fsheet .pic img').alt = f.t + ' screen';
    $('.fsheet h3').textContent = f.t; $('.fsheet .what').textContent = f.what;
    $('.fsheet ol').innerHTML = f.how.map(x => `<li>${x}</li>`).join('');
    $('.fsheet .tag').textContent = f.g === 'special' ? 'Special tool. Extra feature, turned on inside the app.' : 'Free tool. Included for everyone.';
  }
  function openSheet(id, tile) {
    const f = FEATURES.find(x => x.id === id); if (!f) return;
    const go = () => { fill(f); sheet.classList.add('open'); document.body.style.overflow = 'hidden'; $('.fsheet .close').focus({ preventScroll: true }); };
    const img = tile && $('img', tile), target = $('.fsheet .pic img');
    if (document.startViewTransition && !reduce && img) {
      img.style.viewTransitionName = 'fimg';
      const vt = document.startViewTransition(() => { img.style.viewTransitionName = ''; target.style.viewTransitionName = 'fimg'; go(); });
      vt.finished.finally(() => target.style.viewTransitionName = '');
    } else go();
    sheet.dataset.from = id;
  }
  function closeSheet() {
    if (!sheet.classList.contains('open')) return;
    sheet.classList.remove('open'); document.body.style.overflow = '';
    const t = $(`.tile[data-id="${sheet.dataset.from}"]`); if (t) t.focus({ preventScroll: true });
  }
  if (sheet) {
    document.addEventListener('click', e => { const t = e.target.closest('.tile'); if (t) openSheet(t.dataset.id, t); });
    $('.fsheet .bd').addEventListener('click', closeSheet); $('.fsheet .close').addEventListener('click', closeSheet);
    addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });
    const step = d => { const i = FEATURES.findIndex(f => f.id === cur.id); fill(FEATURES[(i + d + FEATURES.length) % FEATURES.length]); sheet.dataset.from = cur.id; };
    $('.fsheet .prev').addEventListener('click', () => step(-1)); $('.fsheet .next').addEventListener('click', () => step(1));
    if (location.hash.length > 1) { const id = location.hash.slice(1); if (FEATURES.some(f => f.id === id)) setTimeout(() => openSheet(id, $(`.tile[data-id="${id}"]`)), 600); }
  }

  /* tile tilt */
  if (!reduce && matchMedia('(hover: hover)').matches) {
    document.addEventListener('pointermove', e => {
      const t = e.target.closest && e.target.closest('.tile'); if (!t) return;
      const r = t.getBoundingClientRect(), x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
      t.style.setProperty('--mx', ((x + .5) * 100).toFixed(1) + '%'); t.style.setProperty('--my', ((y + .5) * 100).toFixed(1) + '%');
      t.style.transform = `rotateY(${(x * 9).toFixed(2)}deg) rotateX(${(-y * 9).toFixed(2)}deg) translateZ(8px)`;
    });
    document.addEventListener('pointerout', e => { const t = e.target.closest && e.target.closest('.tile'); if (t && !t.contains(e.relatedTarget)) t.style.transform = ''; });
  }

  /* stats count up when they scroll into view */
  const nums = $$('.stat b[data-to]');
  if (nums.length) {
    const fmtn = (v, d, suf) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) + suf;
    const run = el => {
      const to = +el.dataset.to, d = +(el.dataset.dec || 0), suf = el.dataset.suf || '', dur = 1400, t0 = performance.now();
      if (reduce) return;
      (function f(t) { const k = clamp((t - t0) / dur, 0, 1), e = 1 - Math.pow(1 - k, 4); el.textContent = fmtn(to * e, d, suf); if (k < 1) requestAnimationFrame(f); else el.textContent = fmtn(to, d, suf); })(t0);
    };
    const io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) { run(en.target); io.unobserve(en.target); } }), { threshold: .6 });
    nums.forEach(n => io.observe(n));
  }

  /* preview builds (no APK file shipped) show a short note instead of a broken download */
  if (cfg.preview) {
    const toast = document.createElement('div'); toast.className = 'toast'; document.body.appendChild(toast); let tt;
    document.addEventListener('click', e => {
      const a = e.target.closest('[data-apk]'); if (!a || !a.hasAttribute('download')) return;
      e.preventDefault(); toast.textContent = 'This is a design preview, so the APK file is not included here. On your own site the same button downloads the app.';
      toast.classList.add('show'); clearTimeout(tt); tt = setTimeout(() => toast.classList.remove('show'), 4200);
    });
  }
})();
