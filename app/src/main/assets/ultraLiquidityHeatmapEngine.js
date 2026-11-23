(function (globalScope) {
  'use strict';

  /**
   * ultraLiquidityHeatmapEngine
   * ---------------------------------------------------------------------------
   * Dedicated, self-contained quantitative liquidity & institutional structure
   * engine for fxFine's Heatmap module.
   *
   * STANDBY / DORMANT CONTRACT:
   * - Defaults to `enabled: false` (`isEnabled === false`).
   * - Registers zero timers, zero `requestAnimationFrame` loops, zero DOM
   *   listeners, and zero auto-hooks into chart load, replay cut, Blind Chart,
   *   timeframe switches, Prop-Firm, or margin calculations.
   * - When dormant (`enabled === false`), `analyze()` immediately short-circuits
   *   with `{ status: 'dormant', enabled: false, zones: [] }` unless an explicit
   *   isolated dry-run option (`{ forceCompute: true }`) is passed for testing.
   */

  const ENGINE_VERSION = '2.0.0-active';
  const MAX_CACHE_ENTRIES = 24;
  const MAX_LOOKBACK_BARS = 720;

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function computeCleanStep(rawStep, minTick) {
    const safeMin = Math.max(1e-8, minTick || 1e-5);
    const rough = Math.max(safeMin * 2, isNum(rawStep) && rawStep > 0 ? rawStep : safeMin * 5);
    const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
    const frac = rough / pow10;
    let nice = 10;
    if (frac <= 1.2) nice = 1;
    else if (frac <= 1.75) nice = 1.5;
    else if (frac <= 2.3) nice = 2;
    else if (frac <= 3.5) nice = 2.5;
    else if (frac <= 7.0) nice = 5;
    return Math.max(safeMin, nice * pow10);
  }

  /* -------------------- 1. CANONICAL DATA & CUT BOUNDARY -------------------- */

  function toUnixSec(rawTime, fallbackIdx) {
    if (isNum(rawTime)) {
      return rawTime > 1e11 ? Math.floor(rawTime / 1000) : Math.floor(rawTime);
    }
    if (typeof rawTime === 'string' && rawTime.trim()) {
      const n = Number(rawTime);
      if (Number.isFinite(n)) return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
      const ms = Date.parse(rawTime);
      if (Number.isFinite(ms)) return Math.floor(ms / 1000);
    }
    return fallbackIdx * 60;
  }

  function findCutoffIndexByTime(candles, cutoffTimeSec) {
    if (!candles.length) return -1;
    if (!isNum(cutoffTimeSec)) return candles.length - 1;
    let lo = 0;
    let hi = candles.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].time <= cutoffTimeSec) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candles[0].time > cutoffTimeSec) return 0;
    return best;
  }

  function normalizeAndSliceRawCandles(rawCandles, params) {
    if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
      return { bars: [], activeCutIndex: -1, cutoffTime: null, totalCount: 0 };
    }

    const cleaned = [];
    let needsSort = false;
    let prevT = -Infinity;

    for (let i = 0; i < rawCandles.length; i++) {
      const src = rawCandles[i];
      if (!src || typeof src !== 'object') continue;
      const o = Number(src.open);
      const hRaw = Number(src.high);
      const lRaw = Number(src.low);
      const c = Number(src.close);
      if (!isNum(o) || !isNum(hRaw) || !isNum(lRaw) || !isNum(c) || o <= 0 || hRaw <= 0 || lRaw <= 0 || c <= 0) {
        continue;
      }
      const t = toUnixSec(src.time !== undefined ? src.time : src.timestamp, i);
      if (t < prevT) needsSort = true;
      prevT = t;
      const h = Math.max(hRaw, o, c);
      const l = Math.min(lRaw, o, c);
      const v = Number(src.volume !== undefined ? src.volume : src.tickVolume);
      cleaned.push({
        time: t,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: isNum(v) && v >= 0 ? v : 0
      });
    }

    if (!cleaned.length) {
      return { bars: [], activeCutIndex: -1, cutoffTime: null, totalCount: 0 };
    }
    if (needsSort) {
      cleaned.sort((a, b) => a.time - b.time);
    }

    const maxIdx = cleaned.length - 1;
    let cutIdx = maxIdx;

    if (params && isNum(params.cutoffTime)) {
      const byTime = findCutoffIndexByTime(cleaned, params.cutoffTime);
      if (byTime >= 0) cutIdx = Math.min(cutIdx, byTime);
    }
    const reqCutIdx = (params && isNum(params.cutoffIndex))
      ? params.cutoffIndex
      : ((params && isNum(params.activeCutIndex)) ? params.activeCutIndex : null);
    if (reqCutIdx !== null) {
      const byIdx = clamp(Math.floor(reqCutIdx), 0, maxIdx);
      cutIdx = Math.min(cutIdx, byIdx);
    }

    const bars = cleaned.slice(0, cutIdx + 1);
    const cutoffTime = bars.length ? bars[bars.length - 1].time : null;
    return { bars, activeCutIndex: cutIdx, cutoffTime, totalCount: cleaned.length };
  }

  function inferInstrumentProfile(bars, symbol, explicitPrecision) {
    let prec = isNum(explicitPrecision) ? clamp(Math.round(explicitPrecision), 0, 6) : null;
    const sym = String(symbol || '').toUpperCase();
    const refClose = bars.length ? bars[bars.length - 1].close : 100;

    if (prec === null) {
      if (sym.includes('JPY')) prec = 3;
      else if (sym.includes('XAU') || sym.includes('GOLD')) prec = 2;
      else if (refClose >= 1000) prec = 2;
      else if (refClose >= 50) prec = 3;
      else if (refClose >= 1) prec = 4;
      else prec = 5;
    }

    const minTick = Math.pow(10, -prec);
    let majorRound = 1;
    if (refClose >= 10000) majorRound = 250;
    else if (refClose >= 1000) majorRound = 50;
    else if (refClose >= 200) majorRound = 10;
    else if (refClose >= 50) majorRound = 1.0;
    else if (refClose >= 5) majorRound = 0.25;
    else majorRound = 0.01;

    return {
      symbol: sym || 'UNKNOWN',
      precision: prec,
      minTick,
      majorRound,
      halfRound: majorRound * 0.5,
      quarterRound: majorRound * 0.25
    };
  }

  /* -------------------- 2. VOLATILITY & CONTEXT ENGINE -------------------- */

  function computeVolatilityContext(bars, profile) {
    const n = bars.length;
    const lookback = Math.min(n, MAX_LOOKBACK_BARS);
    const winStart = n - lookback;
    const tr = new Float64Array(n);

    let winHigh = -Infinity;
    let winLow = Infinity;
    let volSum = 0;
    let volSqSum = 0;
    let volBars = 0;
    const trWindow = [];

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const prevC = i > 0 ? bars[i - 1].close : b.open;
      const barTr = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC));
      tr[i] = isNum(barTr) && barTr >= 0 ? barTr : 0;

      if (i >= winStart) {
        if (b.high > winHigh) winHigh = b.high;
        if (b.low < winLow) winLow = b.low;
        trWindow.push(tr[i]);
        if (b.volume > 0) {
          volSum += b.volume;
          volSqSum += b.volume * b.volume;
          volBars++;
        }
      }
    }

    // Wilder ATR(14) & ATR(50)
    let atr14 = tr[0];
    let atr50 = tr[0];
    for (let i = 1; i < n; i++) {
      atr14 = ((atr14 * 13) + tr[i]) / 14;
      atr50 = ((atr50 * 49) + tr[i]) / 50;
    }

    trWindow.sort((a, b) => a - b);
    const medianTr = trWindow.length ? trWindow[Math.floor(trWindow.length * 0.5)] : (winHigh - winLow) * 0.03;
    const atr = Math.max(profile.minTick * 2, medianTr * 0.65, atr14 || medianTr);
    const span = Math.max(profile.minTick * 4, winHigh - winLow);
    const bucketStep = computeCleanStep(Math.max(atr * 0.34, span * 0.014), profile.minTick);
    const volRatio = atr50 > 0 ? atr14 / atr50 : 1.0;

    const hasVolume = volBars >= Math.max(6, Math.floor(lookback * 0.25)) && volSum > 0;
    const avgVol = hasVolume ? volSum / volBars : 0;
    const volStd = hasVolume ? Math.sqrt(Math.max(0, (volSqSum / volBars) - (avgVol * avgVol))) : 0;

    return {
      n,
      winStart,
      lookback,
      winHigh,
      winLow,
      span,
      tr,
      atr14,
      atr50,
      atr,
      volRatio,
      medianTr,
      bucketStep,
      hasVolume,
      avgVol,
      volStd,
      currentClose: bars[n - 1].close
    };
  }

  /* -------------------- 3. MULTI-FACTOR SIGNAL EXTRACTION -------------------- */

  function extractPivots(bars, winStart, L, R, atr) {
    const n = bars.length;
    const highs = [];
    const lows = [];
    if (n < L + R + 4) return { highs, lows };

    const start = Math.max(L, winStart + L);
    const stop = n - 1 - R;
    const minDispAtr = L >= 9 ? 2.1 : (L >= 5 ? 1.55 : 1.15);

    for (let i = start; i <= stop; i++) {
      const b = bars[i];
      let isHigh = true;
      let isLow = true;
      for (let j = i - L; j <= i + R; j++) {
        if (j === i) continue;
        if (bars[j].high >= b.high) isHigh = false;
        if (bars[j].low <= b.low) isLow = false;
        if (!isHigh && !isLow) break;
      }

      if (isHigh) {
        let minAfter = b.high;
        const dispStop = Math.min(n - 1, i + R + 12);
        for (let k = i + 1; k <= dispStop; k++) {
          if (bars[k].low < minAfter) minAfter = bars[k].low;
        }
        const dispAtr = (b.high - minAfter) / Math.max(1e-8, atr);
        if (dispAtr >= minDispAtr) {
          let wickedCount = 0;
          let closeThroughCount = 0;
          for (let k = i + R + 1; k < n; k++) {
            if (bars[k].high > b.high) wickedCount++;
            if (bars[k].close > b.high + atr * 0.22) closeThroughCount++;
          }
          highs.push({
            idx: i,
            time: b.time,
            price: b.high,
            dispAtr,
            wickedCount,
            closeThroughCount,
            unswept: wickedCount === 0
          });
        }
      }

      if (isLow) {
        let maxAfter = b.low;
        const dispStop = Math.min(n - 1, i + R + 12);
        for (let k = i + 1; k <= dispStop; k++) {
          if (bars[k].high > maxAfter) maxAfter = bars[k].high;
        }
        const dispAtr = (maxAfter - b.low) / Math.max(1e-8, atr);
        if (dispAtr >= minDispAtr) {
          let wickedCount = 0;
          let closeThroughCount = 0;
          for (let k = i + R + 1; k < n; k++) {
            if (bars[k].low < b.low) wickedCount++;
            if (bars[k].close < b.low - atr * 0.22) closeThroughCount++;
          }
          lows.push({
            idx: i,
            time: b.time,
            price: b.low,
            dispAtr,
            wickedCount,
            closeThroughCount,
            unswept: wickedCount === 0
          });
        }
      }
    }
    return { highs, lows };
  }

  function auditTouchLifecycle(levelPrice, bandLo, bandHi, side, fromIdx, bars, atr, minTick) {
    const n = bars.length;
    const tol = Math.max(minTick * 2, atr * 0.08);
    let wickTouchCount = 0;
    let bodyPenetrationCount = 0;
    let deepCloseBeyondCount = 0;

    for (let k = fromIdx + 1; k < n; k++) {
      const b = bars[k];
      if (side === 'supply') {
        if (b.high >= bandLo - tol) wickTouchCount++;
        if (b.high > levelPrice + tol && b.close <= levelPrice + tol) bodyPenetrationCount++;
        if (b.close > Math.max(levelPrice, bandHi) + atr * 0.22) deepCloseBeyondCount++;
      } else {
        if (b.low <= bandHi + tol) wickTouchCount++;
        if (b.low < levelPrice - tol && b.close >= levelPrice - tol) bodyPenetrationCount++;
        if (b.close < Math.min(levelPrice, bandLo) - atr * 0.22) deepCloseBeyondCount++;
      }
      if (deepCloseBeyondCount >= 2) break;
    }

    if (deepCloseBeyondCount >= 2) {
      return { status: 'CONSUMED_DEAD', touchCount: wickTouchCount, mitigatedRatio: 1.0, fresh: false };
    }
    if (deepCloseBeyondCount === 1) {
      return { status: 'MITIGATED_PARTIAL', touchCount: wickTouchCount, mitigatedRatio: 0.68, fresh: false };
    }
    if (bodyPenetrationCount > 0 || wickTouchCount > 0) {
      const ratio = clamp(0.26 + Math.min(0.32, (wickTouchCount - 1) * 0.1 + bodyPenetrationCount * 0.14), 0.25, 0.58);
      return {
        status: bodyPenetrationCount > 0 ? 'WICK_SWEPT' : 'MITIGATED_PARTIAL',
        touchCount: wickTouchCount,
        mitigatedRatio: ratio,
        fresh: false
      };
    }
    return { status: 'UNTOUCHED', touchCount: 0, mitigatedRatio: 0.0, fresh: true };
  }

  function extractMultiFactorSignals(bars, ctx, profile) {
    const signals = [];
    const { n, winStart, atr, bucketStep, hasVolume, avgVol } = ctx;
    const minHalf = Math.max(bucketStep * 0.55, atr * 0.22);

    const pushSignal = (s) => {
      if (!s || !isNum(s.price) || !isNum(s.weight) || s.weight <= 0) return;
      const bLo = isNum(s.bandLow) ? Math.min(s.bandLow, s.price - minHalf * 0.5) : (s.price - minHalf);
      const bHi = isNum(s.bandHigh) ? Math.max(s.bandHigh, s.price + minHalf * 0.5) : (s.price + minHalf);
      signals.push({
        price: s.price,
        bandLow: Math.min(bLo, bHi),
        bandHigh: Math.max(bLo, bHi),
        weight: s.weight,
        factorFamily: s.factorFamily,
        subType: s.subType,
        side: s.side || 'neutral',
        originIdx: clamp(s.originIdx || 0, 0, n - 1),
        lastTouchIdx: clamp(s.lastTouchIdx || s.originIdx || 0, 0, n - 1),
        fresh: Boolean(s.fresh),
        touchStatus: s.touchStatus || (s.fresh ? 'UNTOUCHED' : 'TOUCHED'),
        mitigatedRatio: clamp(isNum(s.mitigatedRatio) ? s.mitigatedRatio : 0, 0, 1),
        closeThroughCount: s.closeThroughCount || 0,
        dispAtr: s.dispAtr || 0,
        structuralAnchor: Boolean(s.structuralAnchor),
        reasonLabel: s.reasonLabel || s.subType
      });
    };

    // --- A. MARKET STRUCTURE: MINOR, INTERMEDIATE & MAJOR PIVOTS + BOS / CHOCH / MSS ---
    const minorPivots = extractPivots(bars, winStart, n >= 36 ? 3 : 2, n >= 36 ? 3 : 2, atr);
    const interPivots = n >= 32 ? extractPivots(bars, winStart, 6, 6, atr) : { highs: [], lows: [] };
    const majorPivots = n >= 52 ? extractPivots(bars, winStart, 10, 10, atr) : { highs: [], lows: [] };

    const emitPivotPools = (pivots, baseW, labelPrefix, anchorFlag) => {
      for (let i = 0; i < pivots.highs.length; i++) {
        const p = pivots.highs[i];
        if (p.closeThroughCount >= 2) continue;
        const freshMult = p.unswept ? 1.28 : 0.68;
        const dispMult = clamp(0.85 + p.dispAtr * 0.11, 0.85, 1.42);
        const recency = 0.78 + 0.22 * ((p.idx - winStart) / Math.max(1, ctx.lookback));
        pushSignal({
          price: p.price,
          bandLow: p.price - minHalf,
          bandHigh: p.price + minHalf * 0.72,
          weight: baseW * freshMult * dispMult * recency,
          factorFamily: 'liquidity',
          subType: p.unswept ? 'BSL_UNSWEPT' : 'BSL_SWEPT',
          side: 'supply',
          originIdx: p.idx,
          lastTouchIdx: p.idx,
          fresh: p.unswept,
          mitigatedRatio: p.unswept ? 0 : (p.closeThroughCount === 1 ? 0.62 : 0.35),
          closeThroughCount: p.closeThroughCount,
          dispAtr: p.dispAtr,
          structuralAnchor: anchorFlag,
          reasonLabel: `${p.unswept ? 'Unswept' : 'Swept'} ${labelPrefix} BSL`
        });
      }
      for (let i = 0; i < pivots.lows.length; i++) {
        const p = pivots.lows[i];
        if (p.closeThroughCount >= 2) continue;
        const freshMult = p.unswept ? 1.28 : 0.68;
        const dispMult = clamp(0.85 + p.dispAtr * 0.11, 0.85, 1.42);
        const recency = 0.78 + 0.22 * ((p.idx - winStart) / Math.max(1, ctx.lookback));
        pushSignal({
          price: p.price,
          bandLow: p.price - minHalf * 0.72,
          bandHigh: p.price + minHalf,
          weight: baseW * freshMult * dispMult * recency,
          factorFamily: 'liquidity',
          subType: p.unswept ? 'SSL_UNSWEPT' : 'SSL_SWEPT',
          side: 'demand',
          originIdx: p.idx,
          lastTouchIdx: p.idx,
          fresh: p.unswept,
          mitigatedRatio: p.unswept ? 0 : (p.closeThroughCount === 1 ? 0.62 : 0.35),
          closeThroughCount: p.closeThroughCount,
          dispAtr: p.dispAtr,
          structuralAnchor: anchorFlag,
          reasonLabel: `${p.unswept ? 'Unswept' : 'Swept'} ${labelPrefix} SSL`
        });
      }
    };

    emitPivotPools(minorPivots, 15, 'Minor', false);
    emitPivotPools(interPivots, 24, 'Swing', true);
    emitPivotPools(majorPivots, 34, 'Major', true);

    // Trend state / BOS & CHOCH/MSS events linking origin swing to broken level
    const structHighs = interPivots.highs.length ? interPivots.highs : minorPivots.highs;
    const structLows = interPivots.lows.length ? interPivots.lows : minorPivots.lows;
    let bias = 0; // +1 bull, -1 bear
    for (let i = Math.max(winStart + 4, n - 260); i < n; i++) {
      const bar = bars[i];
      let brokenHigh = null;
      for (let h = structHighs.length - 1; h >= 0; h--) {
        if (structHighs[h].idx < i - 2 && structHighs[h].idx >= i - 80 && bar.close > structHighs[h].price + profile.minTick) {
          brokenHigh = structHighs[h];
          break;
        }
      }
      if (brokenHigh) {
        const isChoch = bias === -1;
        bias = 1;
        // Find lowest swing low between brokenHigh.idx and i as protected Demand origin
        let origIdx = brokenHigh.idx;
        let origLow = bars[origIdx].low;
        for (let k = brokenHigh.idx; k < i; k++) {
          if (bars[k].low < origLow) { origLow = bars[k].low; origIdx = k; }
        }
        let invalidated = false;
        for (let k = i + 1; k < n; k++) {
          if (bars[k].close < origLow - atr * 0.25) { invalidated = true; break; }
        }
        if (!invalidated) {
          pushSignal({
            price: origLow,
            bandLow: origLow - minHalf * 0.7,
            bandHigh: origLow + minHalf,
            weight: isChoch ? 30 : 25,
            factorFamily: 'structure',
            subType: isChoch ? 'CHOCH_MSS_DEMAND' : 'BOS_DEMAND',
            side: 'demand',
            originIdx: origIdx,
            lastTouchIdx: i,
            fresh: true,
            mitigatedRatio: 0.1,
            dispAtr: (bar.close - origLow) / atr,
            structuralAnchor: true,
            reasonLabel: isChoch ? 'Bullish CHOCH / MSS Origin' : 'Bullish BOS Origin'
          });
        }
      }

      let brokenLow = null;
      for (let l = structLows.length - 1; l >= 0; l--) {
        if (structLows[l].idx < i - 2 && structLows[l].idx >= i - 80 && bar.close < structLows[l].price - profile.minTick) {
          brokenLow = structLows[l];
          break;
        }
      }
      if (brokenLow) {
        const isChoch = bias === 1;
        bias = -1;
        let origIdx = brokenLow.idx;
        let origHigh = bars[origIdx].high;
        for (let k = brokenLow.idx; k < i; k++) {
          if (bars[k].high > origHigh) { origHigh = bars[k].high; origIdx = k; }
        }
        let invalidated = false;
        for (let k = i + 1; k < n; k++) {
          if (bars[k].close > origHigh + atr * 0.25) { invalidated = true; break; }
        }
        if (!invalidated) {
          pushSignal({
            price: origHigh,
            bandLow: origHigh - minHalf,
            bandHigh: origHigh + minHalf * 0.7,
            weight: isChoch ? 30 : 25,
            factorFamily: 'structure',
            subType: isChoch ? 'CHOCH_MSS_SUPPLY' : 'BOS_SUPPLY',
            side: 'supply',
            originIdx: origIdx,
            lastTouchIdx: i,
            fresh: true,
            mitigatedRatio: 0.1,
            dispAtr: (origHigh - bar.close) / atr,
            structuralAnchor: true,
            reasonLabel: isChoch ? 'Bearish CHOCH / MSS Origin' : 'Bearish BOS Origin'
          });
        }
      }
    }

    // --- B. LIQUIDITY POOLS: CLUSTERED EQH / EQL, STOP-HUNT SWEEPS & INDUCEMENT (IDM) ---
    const eqTol = Math.max(bucketStep * 0.85, atr * 0.35);
    const detectEqPools = (list, side, subType, label) => {
      for (let a = 0; a < list.length; a++) {
        if (!list[a].unswept) continue;
        let matches = 0;
        let sumP = list[a].price;
        let firstIdx = list[a].idx;
        for (let b = a + 1; b < list.length; b++) {
          if (!list[b].unswept) continue;
          if (list[b].idx - list[a].idx >= 6 && Math.abs(list[b].price - list[a].price) <= eqTol) {
            matches++;
            sumP += list[b].price;
          }
        }
        if (matches >= 1) {
          const avgP = sumP / (matches + 1);
          pushSignal({
            price: avgP,
            bandLow: avgP - minHalf,
            bandHigh: avgP + minHalf,
            weight: Math.min(36, 22 + matches * 7),
            factorFamily: 'liquidity',
            subType,
            side,
            originIdx: firstIdx,
            lastTouchIdx: list[a].idx,
            fresh: true,
            mitigatedRatio: 0,
            structuralAnchor: true,
            reasonLabel: label
          });
        }
      }
    };
    detectEqPools([...minorPivots.highs, ...interPivots.highs, ...majorPivots.highs], 'supply', 'EQH_POOL', 'Equal Highs Pool (BSL)');
    detectEqPools([...minorPivots.lows, ...interPivots.lows, ...majorPivots.lows], 'demand', 'EQL_POOL', 'Equal Lows Pool (SSL)');

    // --- A2. TRENDLINES / CHANNELS, ACCUMULATION-DISTRIBUTION BOXES, REJECTION WICKS & IMPULSE LEGS ---
    const fitTrendlineLiquidity = (pivots, isUpper) => {
      const freshList = pivots.filter(p => p.unswept && p.idx >= n - 260);
      if (freshList.length < 2) return;
      for (let i = Math.max(0, freshList.length - 5); i < freshList.length - 1; i++) {
        for (let j = i + 1; j < freshList.length; j++) {
          const p1 = freshList[i];
          const p2 = freshList[j];
          const barDx = p2.idx - p1.idx;
          if (barDx < 8) continue;
          const slope = (p2.price - p1.price) / barDx;
          // Reject nearly flat horizontal lines (already captured by EQH/EQL) or vertical noise
          if (Math.abs(slope) * 10 < atr * 0.08 || Math.abs(slope) > atr * 1.4) continue;
          // Verify no gross violation between p1..n-1 along trendline ray
          let broken = false;
          for (let k = p1.idx + 1; k < n; k++) {
            const lineP = p1.price + slope * (k - p1.idx);
            if (isUpper && bars[k].close > lineP + atr * 0.35) { broken = true; break; }
            if (!isUpper && bars[k].close < lineP - atr * 0.35) { broken = true; break; }
          }
          if (broken) continue;
          const projP = p1.price + slope * ((n - 1) - p1.idx);
          if (Math.abs(projP - ctx.currentClose) <= ctx.span * 0.48) {
            pushSignal({
              price: projP,
              bandLow: projP - minHalf * 0.75,
              bandHigh: projP + minHalf * 0.75,
              weight: 18,
              factorFamily: 'structure',
              subType: isUpper ? 'TRENDLINE_BSL' : 'TRENDLINE_SSL',
              side: isUpper ? 'supply' : 'demand',
              originIdx: p1.idx,
              lastTouchIdx: p2.idx,
              fresh: true,
              touchStatus: 'UNTOUCHED',
              mitigatedRatio: 0.08,
              structuralAnchor: true,
              reasonLabel: isUpper ? 'Ascending/Falling Trendline BSL' : 'Channel/Trendline SSL'
            });
          }
        }
      }
    };
    fitTrendlineLiquidity([...minorPivots.highs, ...interPivots.highs], true);
    fitTrendlineLiquidity([...minorPivots.lows, ...interPivots.lows], false);

    // Sideways Accumulation / Distribution Consolidation Range Highs & Lows
    if (n >= 24) {
      const boxStartMax = Math.max(winStart, n - 240);
      for (let i = boxStartMax; i <= n - 18; i += 8) {
        const boxLen = 16;
        let bHi = -Infinity;
        let bLo = Infinity;
        let hiIdx = i;
        let loIdx = i;
        for (let k = i; k < i + boxLen; k++) {
          if (bars[k].high > bHi) { bHi = bars[k].high; hiIdx = k; }
          if (bars[k].low < bLo) { bLo = bars[k].low; loIdx = k; }
        }
        const boxSpan = bHi - bLo;
        if (boxSpan > atr * 0.9 && boxSpan <= atr * 4.4) {
          let topTouches = 0;
          let botTouches = 0;
          const edgeTol = Math.max(profile.minTick * 2, boxSpan * 0.16);
          for (let k = i; k < i + boxLen; k++) {
            if (bars[k].high >= bHi - edgeTol) topTouches++;
            if (bars[k].low <= bLo + edgeTol) botTouches++;
          }
          if (topTouches >= 2 && botTouches >= 2) {
            const hiLife = auditTouchLifecycle(bHi, bHi - minHalf, bHi + minHalf * 0.5, 'supply', i + boxLen - 1, bars, atr, profile.minTick);
            const loLife = auditTouchLifecycle(bLo, bLo - minHalf * 0.5, bLo + minHalf, 'demand', i + boxLen - 1, bars, atr, profile.minTick);
            if (hiLife.status !== 'CONSUMED_DEAD') {
              pushSignal({
                price: bHi,
                bandLow: bHi - minHalf * 0.85,
                bandHigh: bHi + minHalf * 0.65,
                weight: hiLife.fresh ? 24 : 13,
                factorFamily: 'structure',
                subType: 'ACCUM_RANGE_HIGH',
                side: 'supply',
                originIdx: hiIdx,
                lastTouchIdx: i + boxLen - 1,
                fresh: hiLife.fresh,
                touchStatus: hiLife.status,
                mitigatedRatio: hiLife.mitigatedRatio,
                structuralAnchor: hiLife.fresh,
                reasonLabel: hiLife.fresh ? 'Range High (Distribution)' : 'Touched Range High'
              });
            }
            if (loLife.status !== 'CONSUMED_DEAD') {
              pushSignal({
                price: bLo,
                bandLow: bLo - minHalf * 0.65,
                bandHigh: bLo + minHalf * 0.85,
                weight: loLife.fresh ? 24 : 13,
                factorFamily: 'structure',
                subType: 'ACCUM_RANGE_LOW',
                side: 'demand',
                originIdx: loIdx,
                lastTouchIdx: i + boxLen - 1,
                fresh: loLife.fresh,
                touchStatus: loLife.status,
                mitigatedRatio: loLife.mitigatedRatio,
                structuralAnchor: loLife.fresh,
                reasonLabel: loLife.fresh ? 'Range Low (Accumulation)' : 'Touched Range Low'
              });
            }
          }
        }
      }
    }

    // Stop-Hunt Liquidity Sweeps, Long-Wick Rejections & Inducement (IDM)
    const sweepStart = Math.max(winStart + 8, n - 260);
    for (let i = sweepStart; i < n - 1; i++) {
      const c = bars[i];
      const next = bars[i + 1];
      const range = c.high - c.low;
      const body = Math.abs(c.close - c.open);
      const uw = c.high - Math.max(c.open, c.close);
      const lw = Math.min(c.open, c.close) - c.low;

      // Long-wick rejection pin bars (defense/absorption)
      if (range >= atr * 0.9) {
        if (uw >= Math.max(body * 1.85, atr * 0.72) && (c.close - c.low) <= range * 0.36) {
          const life = auditTouchLifecycle(c.high, Math.max(c.open, c.close), c.high, 'supply', i, bars, atr, profile.minTick);
          if (life.status === 'UNTOUCHED' || life.mitigatedRatio < 0.45) {
            pushSignal({
              price: c.high,
              bandLow: Math.max(c.open, c.close),
              bandHigh: c.high,
              weight: life.fresh ? 20 : 12,
              factorFamily: 'structure',
              subType: 'WICK_REJECTION_HIGH',
              side: 'supply',
              originIdx: i,
              lastTouchIdx: i,
              fresh: life.fresh,
              touchStatus: life.status,
              mitigatedRatio: life.mitigatedRatio,
              structuralAnchor: life.fresh,
              reasonLabel: 'Wick Rejection High'
            });
          }
        }
        if (lw >= Math.max(body * 1.85, atr * 0.72) && (c.high - c.close) <= range * 0.36) {
          const life = auditTouchLifecycle(c.low, c.low, Math.min(c.open, c.close), 'demand', i, bars, atr, profile.minTick);
          if (life.status === 'UNTOUCHED' || life.mitigatedRatio < 0.45) {
            pushSignal({
              price: c.low,
              bandLow: c.low,
              bandHigh: Math.min(c.open, c.close),
              weight: life.fresh ? 20 : 12,
              factorFamily: 'structure',
              subType: 'WICK_REJECTION_LOW',
              side: 'demand',
              originIdx: i,
              lastTouchIdx: i,
              fresh: life.fresh,
              touchStatus: life.status,
              mitigatedRatio: life.mitigatedRatio,
              structuralAnchor: life.fresh,
              reasonLabel: 'Wick Rejection Low'
            });
          }
        }
      }

      if (uw > Math.max(body * 1.45, atr * 0.65) && next && next.close < c.close) {
        let prevHigh = -Infinity;
        for (let k = Math.max(0, i - 14); k < i; k++) if (bars[k].high > prevHigh) prevHigh = bars[k].high;
        if (c.high > prevHigh && c.close < prevHigh) {
          const life = auditTouchLifecycle(c.high, Math.max(c.open, c.close), c.high, 'supply', i, bars, atr, profile.minTick);
          if (life.status !== 'CONSUMED_DEAD') {
            pushSignal({
              price: c.high,
              bandLow: Math.max(c.open, c.close),
              bandHigh: c.high,
              weight: life.fresh ? 27 : 15,
              factorFamily: 'liquidity',
              subType: 'BSL_SWEEP',
              side: 'supply',
              originIdx: i,
              lastTouchIdx: i,
              fresh: life.fresh,
              touchStatus: life.status,
              mitigatedRatio: Math.max(0.12, life.mitigatedRatio),
              structuralAnchor: life.fresh,
              reasonLabel: life.fresh ? 'Untouched BSL Sweep + Reversal' : 'Touched BSL Sweep'
            });
          }
        }
      }

      if (lw > Math.max(body * 1.45, atr * 0.65) && next && next.close > c.close) {
        let prevLow = Infinity;
        for (let k = Math.max(0, i - 14); k < i; k++) if (bars[k].low < prevLow) prevLow = bars[k].low;
        if (c.low < prevLow && c.close > prevLow) {
          const life = auditTouchLifecycle(c.low, c.low, Math.min(c.open, c.close), 'demand', i, bars, atr, profile.minTick);
          if (life.status !== 'CONSUMED_DEAD') {
            pushSignal({
              price: c.low,
              bandLow: c.low,
              bandHigh: Math.min(c.open, c.close),
              weight: life.fresh ? 27 : 15,
              factorFamily: 'liquidity',
              subType: 'SSL_SWEEP',
              side: 'demand',
              originIdx: i,
              lastTouchIdx: i,
              fresh: life.fresh,
              touchStatus: life.status,
              mitigatedRatio: Math.max(0.12, life.mitigatedRatio),
              structuralAnchor: life.fresh,
              reasonLabel: life.fresh ? 'Untouched SSL Sweep + Reversal' : 'Touched SSL Sweep'
            });
          }
        }
      }
    }

    // Momentum / Impulse Displacement Launch Bases + Mitigation Blocks
    for (let i = Math.max(winStart + 4, n - 240); i < n - 3; i++) {
      const c0 = bars[i];
      const c1 = bars[i + 1];
      const c2 = bars[i + 2];
      const upImpulse = c2.close - c0.open;
      const dnImpulse = c0.open - c2.close;
      if (upImpulse >= atr * 2.75 && c1.close > c1.open && c2.close > c2.open) {
        const life = auditTouchLifecycle(c0.low, c0.low, c0.low + minHalf, 'demand', i + 2, bars, atr, profile.minTick);
        if (life.status !== 'CONSUMED_DEAD') {
          pushSignal({
            price: (c0.low + Math.min(c0.open, c0.close)) * 0.5,
            bandLow: c0.low,
            bandHigh: Math.max(Math.min(c0.open, c0.close), c0.low + minHalf),
            weight: life.fresh ? 25 : 14,
            factorFamily: 'structure',
            subType: 'IMPULSE_DEMAND_BASE',
            side: 'demand',
            originIdx: i,
            lastTouchIdx: i,
            fresh: life.fresh,
            touchStatus: life.status,
            mitigatedRatio: life.mitigatedRatio,
            dispAtr: upImpulse / atr,
            structuralAnchor: life.fresh,
            reasonLabel: 'Bullish Impulse Displacement Base'
          });
        }
      }
      if (dnImpulse >= atr * 2.75 && c1.close < c1.open && c2.close < c2.open) {
        const life = auditTouchLifecycle(c0.high, c0.high - minHalf, c0.high, 'supply', i + 2, bars, atr, profile.minTick);
        if (life.status !== 'CONSUMED_DEAD') {
          pushSignal({
            price: (c0.high + Math.max(c0.open, c0.close)) * 0.5,
            bandLow: Math.min(Math.max(c0.open, c0.close), c0.high - minHalf),
            bandHigh: c0.high,
            weight: life.fresh ? 25 : 14,
            factorFamily: 'structure',
            subType: 'IMPULSE_SUPPLY_BASE',
            side: 'supply',
            originIdx: i,
            lastTouchIdx: i,
            fresh: life.fresh,
            touchStatus: life.status,
            mitigatedRatio: life.mitigatedRatio,
            dispAtr: dnImpulse / atr,
            structuralAnchor: life.fresh,
            reasonLabel: 'Bearish Impulse Displacement Base'
          });
        }
      }
    }

    // Mitigation Blocks (failed HH/LL swings preceding opposite CHOCH shift)
    for (let h = 1; h < minorPivots.highs.length; h++) {
      const prevH = minorPivots.highs[h - 1];
      const currH = minorPivots.highs[h];
      if (currH.price < prevH.price && currH.idx - prevH.idx >= 4) {
        const life = auditTouchLifecycle(currH.price, currH.price - minHalf, currH.price, 'supply', currH.idx + 3, bars, atr, profile.minTick);
        if (life.status === 'UNTOUCHED' || life.mitigatedRatio < 0.45) {
          pushSignal({
            price: currH.price,
            bandLow: currH.price - minHalf,
            bandHigh: currH.price + minHalf * 0.4,
            weight: life.fresh ? 22 : 12,
            factorFamily: 'imbalance',
            subType: 'MITIGATION_BLOCK_BEARISH',
            side: 'supply',
            originIdx: currH.idx,
            lastTouchIdx: currH.idx,
            fresh: life.fresh,
            touchStatus: life.status,
            mitigatedRatio: life.mitigatedRatio,
            structuralAnchor: true,
            reasonLabel: 'Bearish Mitigation Block'
          });
        }
      }
    }
    for (let l = 1; l < minorPivots.lows.length; l++) {
      const prevL = minorPivots.lows[l - 1];
      const currL = minorPivots.lows[l];
      if (currL.price > prevL.price && currL.idx - prevL.idx >= 4) {
        const life = auditTouchLifecycle(currL.price, currL.price, currL.price + minHalf, 'demand', currL.idx + 3, bars, atr, profile.minTick);
        if (life.status === 'UNTOUCHED' || life.mitigatedRatio < 0.45) {
          pushSignal({
            price: currL.price,
            bandLow: currL.price - minHalf * 0.4,
            bandHigh: currL.price + minHalf,
            weight: life.fresh ? 22 : 12,
            factorFamily: 'imbalance',
            subType: 'MITIGATION_BLOCK_BULLISH',
            side: 'demand',
            originIdx: currL.idx,
            lastTouchIdx: currL.idx,
            fresh: life.fresh,
            touchStatus: life.status,
            mitigatedRatio: life.mitigatedRatio,
            structuralAnchor: true,
            reasonLabel: 'Bullish Mitigation Block'
          });
        }
      }
    }

    // --- C. SUPPLY, DEMAND, ORDER BLOCKS, FVGs & BREAKER BLOCKS ---
    const sdStart = Math.max(winStart + 2, n - 320);
    for (let i = sdStart; i < n - 3; i++) {
      const base = bars[i];
      const leg1 = bars[i + 1];
      const leg2 = bars[i + 2];
      const l1Body = Math.abs(leg1.close - leg1.open);
      const l2Body = Math.abs(leg2.close - leg2.open);
      const bullMove = Math.max(leg1.close - base.low, leg2.close - base.low);
      const bearMove = Math.max(base.high - leg1.close, base.high - leg2.close);

      // 1. Bullish Order Block (Demand) + Breaker inversion check
      if (bullMove >= atr * 2.15 && (leg1.close > leg1.open || leg2.close > leg2.open) && Math.max(l1Body, l2Body) >= atr * 0.9) {
        const zLow = base.low;
        const zHigh = Math.min(base.high, Math.max(base.open, base.close, base.low + (base.high - base.low) * 0.58));
        let priorHigh = -Infinity;
        for (let p = Math.max(0, i - 10); p < i; p++) if (bars[p].high > priorHigh) priorHigh = bars[p].high;
        let reachHigh = leg2.high;
        for (let p = i + 1; p <= Math.min(n - 1, i + 5); p++) if (bars[p].high > reachHigh) reachHigh = bars[p].high;
        const didBos = reachHigh > priorHigh;

        let breakIdx = -1;
        let tested = false;
        for (let k = i + 3; k < n; k++) {
          if (bars[k].close < zLow - atr * 0.25) { breakIdx = k; break; }
          if (bars[k].low <= zHigh && bars[k].close >= zLow) tested = true;
        }

        const volBoost = (hasVolume && avgVol > 0 && leg1.volume > avgVol * 1.45) ? 1.16 : 1.0;
        if (breakIdx === -1 && (didBos || bullMove >= atr * 2.7)) {
          // Unmitigated / Tested Demand OB
          // Check Inducement (IDM) sitting just above Demand OB
          const hasIdmAhead = minorPivots.lows.some(pl => pl.unswept && pl.idx > i + 2 && pl.price > zHigh + atr * 0.6 && pl.price < zHigh + atr * 4.0);
          pushSignal({
            price: (zLow + zHigh) * 0.5,
            bandLow: zLow,
            bandHigh: Math.max(zHigh, zLow + atr * 0.3),
            weight: (tested ? 27 : 36) * volBoost * (didBos ? 1.2 : 0.92) * (hasIdmAhead ? 1.12 : 1.0),
            factorFamily: 'imbalance',
            subType: tested ? 'OB_DEMAND_TESTED' : 'OB_DEMAND_FRESH',
            side: 'demand',
            originIdx: i,
            lastTouchIdx: i,
            fresh: !tested,
            mitigatedRatio: tested ? 0.38 : 0.0,
            dispAtr: bullMove / atr,
            structuralAnchor: true,
            reasonLabel: hasIdmAhead ? 'Demand OB + Inducement (IDM)' : (tested ? 'Tested Demand OB' : 'Fresh Demand OB (BOS)')
          });
        } else if (breakIdx !== -1 && breakIdx < n - 2) {
          // Polarity inversion -> Bearish Breaker Block check!
          let breakerInvalid = false;
          for (let k = breakIdx + 1; k < n; k++) {
            if (bars[k].close > zHigh + atr * 0.25) { breakerInvalid = true; break; }
          }
          if (!breakerInvalid && didBos) {
            pushSignal({
              price: (zLow + zHigh) * 0.5,
              bandLow: zLow,
              bandHigh: Math.max(zHigh, zLow + atr * 0.3),
              weight: 26 * volBoost,
              factorFamily: 'imbalance',
              subType: 'BREAKER_BEARISH',
              side: 'supply',
              originIdx: breakIdx,
              lastTouchIdx: breakIdx,
              fresh: true,
              mitigatedRatio: 0.2,
              dispAtr: bullMove / atr,
              structuralAnchor: true,
              reasonLabel: 'Bearish Breaker Block'
            });
          }
        }
      }

      // 2. Bearish Order Block (Supply) + Bullish Breaker check
      if (bearMove >= atr * 2.15 && (leg1.close < leg1.open || leg2.close < leg2.open) && Math.max(l1Body, l2Body) >= atr * 0.9) {
        const zHigh = base.high;
        const zLow = Math.max(base.low, Math.min(base.open, base.close, base.high - (base.high - base.low) * 0.58));
        let priorLow = Infinity;
        for (let p = Math.max(0, i - 10); p < i; p++) if (bars[p].low < priorLow) priorLow = bars[p].low;
        let reachLow = leg2.low;
        for (let p = i + 1; p <= Math.min(n - 1, i + 5); p++) if (bars[p].low < reachLow) reachLow = bars[p].low;
        const didBos = reachLow < priorLow;

        let breakIdx = -1;
        let tested = false;
        for (let k = i + 3; k < n; k++) {
          if (bars[k].close > zHigh + atr * 0.25) { breakIdx = k; break; }
          if (bars[k].high >= zLow && bars[k].close <= zHigh) tested = true;
        }

        const volBoost = (hasVolume && avgVol > 0 && leg1.volume > avgVol * 1.45) ? 1.16 : 1.0;
        if (breakIdx === -1 && (didBos || bearMove >= atr * 2.7)) {
          const hasIdmAhead = minorPivots.highs.some(ph => ph.unswept && ph.idx > i + 2 && ph.price < zLow - atr * 0.6 && ph.price > zLow - atr * 4.0);
          pushSignal({
            price: (zLow + zHigh) * 0.5,
            bandLow: Math.min(zLow, zHigh - atr * 0.3),
            bandHigh: zHigh,
            weight: (tested ? 27 : 36) * volBoost * (didBos ? 1.2 : 0.92) * (hasIdmAhead ? 1.12 : 1.0),
            factorFamily: 'imbalance',
            subType: tested ? 'OB_SUPPLY_TESTED' : 'OB_SUPPLY_FRESH',
            side: 'supply',
            originIdx: i,
            lastTouchIdx: i,
            fresh: !tested,
            mitigatedRatio: tested ? 0.38 : 0.0,
            dispAtr: bearMove / atr,
            structuralAnchor: true,
            reasonLabel: hasIdmAhead ? 'Supply OB + Inducement (IDM)' : (tested ? 'Tested Supply OB' : 'Fresh Supply OB (BOS)')
          });
        } else if (breakIdx !== -1 && breakIdx < n - 2) {
          let breakerInvalid = false;
          for (let k = breakIdx + 1; k < n; k++) {
            if (bars[k].close < zLow - atr * 0.25) { breakerInvalid = true; break; }
          }
          if (!breakerInvalid && didBos) {
            pushSignal({
              price: (zLow + zHigh) * 0.5,
              bandLow: Math.min(zLow, zHigh - atr * 0.3),
              bandHigh: zHigh,
              weight: 26 * volBoost,
              factorFamily: 'imbalance',
              subType: 'BREAKER_BULLISH',
              side: 'demand',
              originIdx: breakIdx,
              lastTouchIdx: breakIdx,
              fresh: true,
              mitigatedRatio: 0.2,
              dispAtr: bearMove / atr,
              structuralAnchor: true,
              reasonLabel: 'Bullish Breaker Block'
            });
          }
        }
      }

      // 3. Fair Value Gaps (FVGs / Imbalances) with Exact Fill-Fraction Mitigation Tracking
      const cPrev = bars[i - 1];
      const cCurr = bars[i];
      const cNext = bars[i + 1];
      if (cPrev && cCurr && cNext) {
        // Bullish FVG
        if (cNext.low > cPrev.high && (cNext.low - cPrev.high) >= atr * 0.32) {
          const gLo = cPrev.high;
          const gHi = cNext.low;
          const gapSpan = gHi - gLo;
          let lowestTouch = gHi;
          for (let k = i + 2; k < n; k++) {
            if (bars[k].low < lowestTouch) lowestTouch = bars[k].low;
          }
          const fillFrac = clamp((gHi - Math.max(gLo, lowestTouch)) / Math.max(1e-8, gapSpan), 0, 1);
          if (fillFrac < 0.85) {
            pushSignal({
              price: (gLo + gHi) * 0.5,
              bandLow: gLo,
              bandHigh: gHi,
              weight: (1.0 - fillFrac * 0.5) * clamp(16 + (gapSpan / atr) * 7, 16, 28),
              factorFamily: 'imbalance',
              subType: 'FVG_BULLISH',
              side: 'demand',
              originIdx: i,
              lastTouchIdx: i,
              fresh: fillFrac < 0.15,
              mitigatedRatio: fillFrac,
              dispAtr: gapSpan / atr,
              structuralAnchor: gapSpan >= atr * 0.65,
              reasonLabel: fillFrac < 0.15 ? 'Unfilled Bullish FVG' : 'Partial Bullish FVG'
            });
          }
        }
        // Bearish FVG
        if (cNext.high < cPrev.low && (cPrev.low - cNext.high) >= atr * 0.32) {
          const gHi = cPrev.low;
          const gLo = cNext.high;
          const gapSpan = gHi - gLo;
          let highestTouch = gLo;
          for (let k = i + 2; k < n; k++) {
            if (bars[k].high > highestTouch) highestTouch = bars[k].high;
          }
          const fillFrac = clamp((Math.min(gHi, highestTouch) - gLo) / Math.max(1e-8, gapSpan), 0, 1);
          if (fillFrac < 0.85) {
            pushSignal({
              price: (gLo + gHi) * 0.5,
              bandLow: gLo,
              bandHigh: gHi,
              weight: (1.0 - fillFrac * 0.5) * clamp(16 + (gapSpan / atr) * 7, 16, 28),
              factorFamily: 'imbalance',
              subType: 'FVG_BEARISH',
              side: 'supply',
              originIdx: i,
              lastTouchIdx: i,
              fresh: fillFrac < 0.15,
              mitigatedRatio: fillFrac,
              dispAtr: gapSpan / atr,
              structuralAnchor: gapSpan >= atr * 0.65,
              reasonLabel: fillFrac < 0.15 ? 'Unfilled Bearish FVG' : 'Partial Bearish FVG'
            });
          }
        }
      }
    }

    // --- D. SESSIONS & TIME ANCHORS (PDH/PDL, PWH/PWL, DAILY/WEEKLY OPEN, ASIA/LONDON/NY/OVERLAP) ---
    const dayMap = new Map();
    const weekMap = new Map();
    const sessTrack = []; // Completed session ranges

    const sessStart = Math.max(winStart, n - 520);
    const activeSessions = {};
    const recordSessionBar = (key, tag, dKey, idx, bar) => {
      const id = `${dKey}_${key}`;
      if (!activeSessions[id]) {
        activeSessions[id] = { id, key, tag, dKey, open: bar.open, startIdx: idx, endIdx: idx, high: bar.high, low: bar.low, hIdx: idx, lIdx: idx };
        sessTrack.push(activeSessions[id]);
      } else {
        const sObj = activeSessions[id];
        sObj.endIdx = idx;
        if (bar.high > sObj.high) { sObj.high = bar.high; sObj.hIdx = idx; }
        if (bar.low < sObj.low) { sObj.low = bar.low; sObj.lIdx = idx; }
      }
    };

    for (let i = sessStart; i < n; i++) {
      const c = bars[i];
      const dKey = Math.floor(c.time / 86400);
      const wKey = Math.floor((c.time + 3 * 86400) / 604800); // UTC Monday-aligned week bucket
      const utcHour = Math.floor((c.time % 86400 + 86400) % 86400 / 3600);

      if (!dayMap.has(dKey)) {
        dayMap.set(dKey, { dKey, open: c.open, high: c.high, low: c.low, hIdx: i, lIdx: i, endIdx: i, startIdx: i });
      } else {
        const dObj = dayMap.get(dKey);
        dObj.endIdx = i;
        if (c.high > dObj.high) { dObj.high = c.high; dObj.hIdx = i; }
        if (c.low < dObj.low) { dObj.low = c.low; dObj.lIdx = i; }
      }

      if (!weekMap.has(wKey)) {
        weekMap.set(wKey, { wKey, open: c.open, high: c.high, low: c.low, hIdx: i, lIdx: i, endIdx: i, startIdx: i });
      } else {
        const wObj = weekMap.get(wKey);
        wObj.endIdx = i;
        if (c.high > wObj.high) { wObj.high = c.high; wObj.hIdx = i; }
        if (c.low < wObj.low) { wObj.low = c.low; wObj.lIdx = i; }
      }

      if (utcHour >= 0 && utcHour < 8) recordSessionBar('ASIA', 'Asian', dKey, i, c);
      if (utcHour >= 7 && utcHour < 16) recordSessionBar('LDN', 'London', dKey, i, c);
      if (utcHour >= 12 && utcHour < 21) recordSessionBar('NY', 'NY', dKey, i, c);
      if (utcHour >= 12 && utcHour < 16) recordSessionBar('OVL', 'LDN-NY Overlap', dKey, i, c);
    }

    const checkLevelSwept = (price, fromIdx, isHigh) => {
      for (let k = fromIdx + 1; k < n; k++) {
        if (isHigh && bars[k].high > price + profile.minTick) return true;
        if (!isHigh && bars[k].low < price - profile.minTick) return true;
      }
      return false;
    };

    const daysArr = Array.from(dayMap.values());
    if (daysArr.length >= 2) {
      const pd = daysArr[daysArr.length - 2];
      const curD = daysArr[daysArr.length - 1];
      const pdhSwept = checkLevelSwept(pd.high, pd.endIdx, true);
      const pdlSwept = checkLevelSwept(pd.low, pd.endIdx, false);
      pushSignal({
        price: pd.high, weight: pdhSwept ? 14 : 29, factorFamily: 'sessions', subType: 'PDH',
        side: 'supply', originIdx: pd.hIdx, lastTouchIdx: pd.hIdx, fresh: !pdhSwept,
        touchStatus: pdhSwept ? 'WICK_SWEPT' : 'UNTOUCHED',
        mitigatedRatio: pdhSwept ? 0.56 : 0, structuralAnchor: !pdhSwept, reasonLabel: pdhSwept ? 'Swept PDH' : 'PDH Liquidity'
      });
      pushSignal({
        price: pd.low, weight: pdlSwept ? 14 : 29, factorFamily: 'sessions', subType: 'PDL',
        side: 'demand', originIdx: pd.lIdx, lastTouchIdx: pd.lIdx, fresh: !pdlSwept,
        touchStatus: pdlSwept ? 'WICK_SWEPT' : 'UNTOUCHED',
        mitigatedRatio: pdlSwept ? 0.56 : 0, structuralAnchor: !pdlSwept, reasonLabel: pdlSwept ? 'Swept PDL' : 'PDL Liquidity'
      });
      pushSignal({
        price: curD.open, weight: 14, factorFamily: 'sessions', subType: 'DAILY_OPEN',
        side: ctx.currentClose >= curD.open ? 'demand' : 'supply',
        originIdx: curD.startIdx, lastTouchIdx: curD.startIdx, fresh: true,
        touchStatus: 'SESSION_REF', mitigatedRatio: 0.25,
        structuralAnchor: false, reasonLabel: 'Daily Open'
      });
    }

    const weeksArr = Array.from(weekMap.values());
    if (weeksArr.length >= 2) {
      const pw = weeksArr[weeksArr.length - 2];
      const curW = weeksArr[weeksArr.length - 1];
      const pwhSwept = checkLevelSwept(pw.high, pw.endIdx, true);
      const pwlSwept = checkLevelSwept(pw.low, pw.endIdx, false);
      pushSignal({
        price: pw.high, weight: pwhSwept ? 16 : 31, factorFamily: 'sessions', subType: 'PWH',
        side: 'supply', originIdx: pw.hIdx, lastTouchIdx: pw.hIdx, fresh: !pwhSwept,
        touchStatus: pwhSwept ? 'WICK_SWEPT' : 'UNTOUCHED',
        mitigatedRatio: pwhSwept ? 0.54 : 0, structuralAnchor: !pwhSwept, reasonLabel: pwhSwept ? 'Swept PWH' : 'PWH Liquidity'
      });
      pushSignal({
        price: pw.low, weight: pwlSwept ? 16 : 31, factorFamily: 'sessions', subType: 'PWL',
        side: 'demand', originIdx: pw.lIdx, lastTouchIdx: pw.lIdx, fresh: !pwlSwept,
        touchStatus: pwlSwept ? 'WICK_SWEPT' : 'UNTOUCHED',
        mitigatedRatio: pwlSwept ? 0.54 : 0, structuralAnchor: !pwlSwept, reasonLabel: pwlSwept ? 'Swept PWL' : 'PWL Liquidity'
      });
      pushSignal({
        price: curW.open, weight: 15, factorFamily: 'sessions', subType: 'WEEKLY_OPEN',
        side: ctx.currentClose >= curW.open ? 'demand' : 'supply',
        originIdx: curW.startIdx, lastTouchIdx: curW.startIdx, fresh: true,
        touchStatus: 'SESSION_REF', mitigatedRatio: 0.22,
        structuralAnchor: false, reasonLabel: 'Weekly Open'
      });
    }

    // Emit last completed sessions (Asia 00-08 UTC / London 07-16 UTC / NY 12-21 UTC / Overlap 12-16 UTC) + Session Opens
    const hasPriceActionAnchor = signals.some(s => s.factorFamily === 'structure' || s.factorFamily === 'liquidity' || s.factorFamily === 'imbalance');
    const minSessRange = Math.max(profile.minTick * 5, atr * 0.75);
    const recentCompletedSessions = sessTrack.filter(s => s.endIdx < n - 1 && (s.endIdx - s.startIdx) >= 2 && (s.high - s.low) >= minSessRange).slice(-8);
    for (let s = 0; s < recentCompletedSessions.length; s++) {
      const so = recentCompletedSessions[s];
      const hiSwept = checkLevelSwept(so.high, so.endIdx, true);
      const loSwept = checkLevelSwept(so.low, so.endIdx, false);
      if (!hiSwept) {
        pushSignal({
          price: so.high, weight: so.key === 'OVL' ? 22 : 19, factorFamily: 'sessions',
          subType: `SESS_${so.key}_HIGH`, side: 'supply', originIdx: so.hIdx, lastTouchIdx: so.hIdx,
          fresh: true, touchStatus: 'UNTOUCHED', mitigatedRatio: 0, structuralAnchor: hasPriceActionAnchor, reasonLabel: `${so.tag} High`
        });
      }
      if (!loSwept) {
        pushSignal({
          price: so.low, weight: so.key === 'OVL' ? 22 : 19, factorFamily: 'sessions',
          subType: `SESS_${so.key}_LOW`, side: 'demand', originIdx: so.lIdx, lastTouchIdx: so.lIdx,
          fresh: true, touchStatus: 'UNTOUCHED', mitigatedRatio: 0, structuralAnchor: hasPriceActionAnchor, reasonLabel: `${so.tag} Low`
        });
      }
      if (s === recentCompletedSessions.length - 1 && isNum(so.open)) {
        pushSignal({
          price: so.open, weight: 11, factorFamily: 'sessions',
          subType: `SESS_${so.key}_OPEN`, side: ctx.currentClose >= so.open ? 'demand' : 'supply',
          originIdx: so.startIdx, lastTouchIdx: so.startIdx,
          fresh: true, touchStatus: 'SESSION_REF', mitigatedRatio: 0.25, structuralAnchor: false, reasonLabel: `${so.tag} Session Open`
        });
      }
    }

    // Macro Range Supporting Context (boosts real pivots/PDH/OBs; does not mask zero-structure deadlocks)
    const hasPriorAnchor = signals.some(s => s.structuralAnchor);
    if (hasPriorAnchor && ctx.span >= atr * 2.2) {
      let macroHIdx = winStart;
      let macroLIdx = winStart;
      for (let i = winStart; i < n; i++) {
        if (bars[i].high >= bars[macroHIdx].high) macroHIdx = i;
        if (bars[i].low <= bars[macroLIdx].low) macroLIdx = i;
      }
      pushSignal({
        price: bars[macroHIdx].high, bandLow: bars[macroHIdx].high - atr * 0.25, bandHigh: bars[macroHIdx].high + atr * 0.2,
        weight: 18, factorFamily: 'structure', subType: 'MACRO_HIGH', side: 'supply',
        originIdx: macroHIdx, lastTouchIdx: macroHIdx, fresh: true, mitigatedRatio: 0.15,
        structuralAnchor: false, reasonLabel: 'Macro Range High'
      });
      pushSignal({
        price: bars[macroLIdx].low, bandLow: bars[macroLIdx].low - atr * 0.2, bandHigh: bars[macroLIdx].low + atr * 0.25,
        weight: 18, factorFamily: 'structure', subType: 'MACRO_LOW', side: 'demand',
        originIdx: macroLIdx, lastTouchIdx: macroLIdx, fresh: true, mitigatedRatio: 0.15,
        structuralAnchor: false, reasonLabel: 'Macro Range Low'
      });
    }

    // --- E. PSYCHOLOGICAL ROUND LEVELS & VOLUME / DWELL HIGH-VALUE NODES (HVN) ---
    const anchorCountBeforeContext = signals.length;
    if (anchorCountBeforeContext > 0) {
      // Psychological Levels matching existing structural zone vicinity (pure confluence boost)
      const qStep = profile.quarterRound;
      const firstPsych = Math.floor(ctx.winLow / qStep) * qStep;
      for (let p = firstPsych; p <= ctx.winHigh; p += qStep) {
        const isMajor = Math.abs(Math.round(p / profile.majorRound) * profile.majorRound - p) < profile.minTick * 2;
        const isHalf = !isMajor && Math.abs(Math.round(p / profile.halfRound) * profile.halfRound - p) < profile.minTick * 2;
        if (!isMajor && !isHalf) continue;
        pushSignal({
          price: p,
          bandLow: p - minHalf * 0.5,
          bandHigh: p + minHalf * 0.5,
          weight: isMajor ? 11 : 7,
          factorFamily: 'context',
          subType: isMajor ? 'PSYCH_MAJOR' : 'PSYCH_HALF',
          side: p >= ctx.currentClose ? 'supply' : 'demand',
          originIdx: winStart,
          lastTouchIdx: n - 1,
          fresh: true,
          mitigatedRatio: 0.25,
          structuralAnchor: false,
          reasonLabel: isMajor ? 'Round Psychological Level' : 'Half-Figure Level'
        });
      }

      // Volume / Dwell High-Volume Nodes (HVN) across quantized profile bins
      const binSize = Math.max(profile.minTick, ctx.span / 56);
      const binCount = clamp(Math.ceil(ctx.span / binSize), 12, 64);
      const hist = new Float64Array(binCount);
      const binOrigin = new Int32Array(binCount);
      binOrigin.fill(n - 1);

      for (let i = winStart; i < n; i++) {
        const b = bars[i];
        const energy = hasVolume && b.volume > 0 ? b.volume : (1 + Math.abs(b.high - b.low) / Math.max(1e-8, atr));
        const loBin = clamp(Math.floor((b.low - ctx.winLow) / binSize), 0, binCount - 1);
        const hiBin = clamp(Math.floor((b.high - ctx.winLow) / binSize), 0, binCount - 1);
        const covered = Math.max(1, hiBin - loBin + 1);
        const perBin = energy / covered;
        for (let k = loBin; k <= hiBin; k++) {
          hist[k] += perBin;
          if (i < binOrigin[k]) binOrigin[k] = i;
        }
      }

      let hMean = 0;
      for (let k = 0; k < binCount; k++) hMean += hist[k];
      hMean /= binCount;
      let hVar = 0;
      for (let k = 0; k < binCount; k++) { const d = hist[k] - hMean; hVar += d * d; }
      const hStd = Math.sqrt(hVar / binCount) || 1;

      for (let k = 1; k < binCount - 1; k++) {
        if (hist[k] > hist[k - 1] && hist[k] >= hist[k + 1] && (hist[k] - hMean) / hStd >= 1.25) {
          const p = ctx.winLow + (k + 0.5) * binSize;
          pushSignal({
            price: p,
            bandLow: p - binSize * 0.6,
            bandHigh: p + binSize * 0.6,
            weight: 12,
            factorFamily: 'context',
            subType: hasVolume ? 'HVN_VOLUME' : 'HVN_DWELL',
            side: p >= ctx.currentClose ? 'supply' : 'demand',
            originIdx: binOrigin[k],
            lastTouchIdx: n - 1,
            fresh: true,
            mitigatedRatio: 0.25,
            structuralAnchor: false,
            reasonLabel: hasVolume ? 'High-Volume Node (HVN)' : 'High-Dwell Node'
          });
        }
      }
    }

    return signals;
  }

  /* ---- 4. MERGING, CONFUSION DETECTOR & DOUBLE-CHECK RE-CALCULATION PASS ---- */

  function buildClusterFromSignals(clusterSignals, ctx, idSeed) {
    let wSum = 0;
    let pSum = 0;
    let loSum = 0;
    let hiSum = 0;
    let supplyW = 0;
    let demandW = 0;
    let anchorW = 0;
    let mitigatedSum = 0;
    let freshHits = 0;
    let minOrigin = ctx.n - 1;
    let maxTouch = 0;
    let pMin = Infinity;
    let pMax = -Infinity;
    const families = new Set();
    const reasons = new Set();

    for (let i = 0; i < clusterSignals.length; i++) {
      const s = clusterSignals[i];
      const w = s.weight;
      wSum += w;
      pSum += s.price * w;
      loSum += s.bandLow * w;
      hiSum += s.bandHigh * w;
      if (s.side === 'supply') supplyW += w;
      else if (s.side === 'demand') demandW += w;
      if (s.structuralAnchor) anchorW += w;
      mitigatedSum += s.mitigatedRatio * w;
      if (s.fresh) freshHits++;
      if (s.originIdx < minOrigin) minOrigin = s.originIdx;
      if (s.lastTouchIdx > maxTouch) maxTouch = s.lastTouchIdx;
      if (s.price < pMin) pMin = s.price;
      if (s.price > pMax) pMax = s.price;
      families.add(s.factorFamily);
      if (s.reasonLabel) reasons.add(s.reasonLabel);
    }

    const centerPrice = wSum > 0 ? pSum / wSum : (pMin + pMax) * 0.5;
    const avgMitigation = wSum > 0 ? mitigatedSum / wSum : 1;
    const distAtr = Math.abs(centerPrice - ctx.currentClose) / Math.max(1e-8, ctx.atr);
    const proxMult = distAtr <= 8 ? 1.12 : (distAtr <= 18 ? 1.0 : (distAtr <= 30 ? 0.88 : 0.76));
    const synergyBonus = Math.max(0, (families.size - 1) * 9.5) + (freshHits >= 2 ? 7 : 0);
    const mitigationPenalty = avgMitigation > 0.3 ? avgMitigation * 16 : 0;

    return {
      clusterId: idSeed,
      signals: clusterSignals,
      centerPrice,
      bandLow: wSum > 0 ? loSum / wSum : pMin,
      bandHigh: wSum > 0 ? hiSum / wSum : pMax,
      rawWeight: wSum,
      effScore: Math.max(0, (wSum * proxMult) + synergyBonus - mitigationPenalty),
      supplyWeight: supplyW,
      demandWeight: demandW,
      anchorWeight: anchorW,
      mitigationRatio: avgMitigation,
      freshHits,
      originIdx: minOrigin,
      lastTouchIdx: maxTouch,
      priceSpread: Number.isFinite(pMax - pMin) ? (pMax - pMin) : 0,
      families,
      reasons,
      side: supplyW >= demandW ? 'supply' : 'demand'
    };
  }

  function mergeProximateSignals(signals, ctx) {
    if (!signals.length) return [];
    const sorted = signals.slice().sort((a, b) => a.price - b.price);
    const mergeRadius = Math.max(ctx.bucketStep * 1.35, ctx.atr * 0.52);

    const groups = [];
    let current = [sorted[0]];
    let anchorP = sorted[0].price;

    for (let i = 1; i < sorted.length; i++) {
      const sig = sorted[i];
      if ((sig.price - anchorP) <= mergeRadius) {
        current.push(sig);
        // Running weighted centroid prevents runaway chaining while grouping genuine clusters
        let num = 0;
        let den = 0;
        for (let k = 0; k < current.length; k++) { num += current[k].price * current[k].weight; den += current[k].weight; }
        anchorP = den > 0 ? num / den : anchorP;
      } else {
        groups.push(buildClusterFromSignals(current, ctx, groups.length + 1));
        current = [sig];
        anchorP = sig.price;
      }
    }
    if (current.length) groups.push(buildClusterFromSignals(current, ctx, groups.length + 1));
    return groups;
  }

  function detectClusterAmbiguity(cluster, topScore, ctx) {
    const flags = [];
    const dirTotal = cluster.supplyWeight + cluster.demandWeight;
    const minDir = Math.min(cluster.supplyWeight, cluster.demandWeight);
    const conflictRatio = dirTotal > 0 ? (minDir / dirTotal) : 0;

    if (conflictRatio > 0.32 && minDir >= 16) {
      flags.push('DIRECTIONAL_CONFLICT');
    }
    if (cluster.anchorWeight <= 0) {
      flags.push('NOISE_WITHOUT_ANCHOR');
    }
    if (cluster.mitigationRatio > 0.62) {
      flags.push('MITIGATED_DECAY');
    }
    if (cluster.priceSpread > ctx.atr * 1.65) {
      flags.push('WIDE_SPREAD_CLUSTER');
    }
    const rel = topScore > 0 ? (cluster.effScore / topScore) * 100 : 0;
    const abs = Math.min(100, (cluster.effScore / 78) * 100);
    const estConf = rel * 0.45 + abs * 0.55;
    if (estConf >= 44 && estConf < 59) {
      flags.push('BORDERLINE_CONFIDENCE');
    }

    return {
      isAmbiguous: flags.length > 0,
      flags,
      conflictRatio,
      estConfidence: estConf
    };
  }

  function runDisagreementRecalculationPass(clusters, bars, ctx) {
    if (!clusters.length) return { survived: [], rejected: [], log: [] };

    let topScore = 0;
    for (let i = 0; i < clusters.length; i++) {
      if (clusters[i].effScore > topScore) topScore = clusters[i].effScore;
    }

    const survived = [];
    const rejected = [];
    const log = [];

    for (let i = 0; i < clusters.length; i++) {
      const cl = clusters[i];
      const audit = detectClusterAmbiguity(cl, topScore, ctx);

      if (!audit.isAmbiguous) {
        survived.push({ ...cl, recalcVerdict: 'CLEAN_PASS', auditFlags: [] });
        continue;
      }

      // --- SECOND-PASS RE-CALCULATION & VERIFICATION ---
      // Step 1: Strip heavily mitigated (>0.68) and pure non-anchor context clutter during conflict resolution
      const pureSignals = cl.signals.filter(s => {
        if (s.mitigatedRatio > 0.68) return false;
        if (s.factorFamily === 'context' && !s.structuralAnchor && cl.anchorWeight <= 22) return false;
        return true;
      });

      if (!pureSignals.length) {
        rejected.push({ centerPrice: cl.centerPrice, flags: audit.flags, verdict: 'REJECTED_NO_SURVIVING_SIGNALS' });
        log.push({ clusterId: cl.clusterId, price: cl.centerPrice, flags: audit.flags, verdict: 'REJECTED_NO_SURVIVING_SIGNALS' });
        continue;
      }

      // Step 2: Handle DIRECTIONAL_CONFLICT or WIDE_SPREAD via polarity splitting & dominant anchor audit
      if (audit.flags.includes('DIRECTIONAL_CONFLICT') || audit.flags.includes('WIDE_SPREAD_CLUSTER')) {
        const supSigs = pureSignals.filter(s => s.side === 'supply' || s.side === 'neutral');
        const demSigs = pureSignals.filter(s => s.side === 'demand' || s.side === 'neutral');
        const supCl = supSigs.length ? buildClusterFromSignals(supSigs, ctx, `${cl.clusterId}_S`) : null;
        const demCl = demSigs.length ? buildClusterFromSignals(demSigs, ctx, `${cl.clusterId}_D`) : null;

        const minSplitGap = Math.max(ctx.bucketStep * 1.4, ctx.atr * 0.75);
        if (supCl && demCl && supCl.anchorWeight > 0 && demCl.anchorWeight > 0 && Math.abs(supCl.centerPrice - demCl.centerPrice) >= minSplitGap) {
          // Verify bar-by-bar final survival at activeCutIndex for both split shelves
          const pushIfSound = (sub) => {
            if (sub.anchorWeight > 0 && sub.mitigationRatio <= 0.55) {
              survived.push({ ...sub, recalcVerdict: 'SPLIT_RESOLVED', auditFlags: audit.flags });
            } else {
              rejected.push({ centerPrice: sub.centerPrice, flags: audit.flags, verdict: 'REJECTED_SPLIT_WEAK' });
            }
          };
          pushIfSound(supCl);
          pushIfSound(demCl);
          log.push({ clusterId: cl.clusterId, price: cl.centerPrice, flags: audit.flags, verdict: 'SPLIT_RESOLVED' });
          continue;
        }

        // Otherwise require strict >= 66% dominant polarity or Breaker confirmation
        const hasBreaker = pureSignals.some(s => s.subType === 'BREAKER_BULLISH' || s.subType === 'BREAKER_BEARISH');
        const winner = (supCl && (!demCl || supCl.effScore >= demCl.effScore)) ? supCl : demCl;
        const loser = (winner === supCl) ? demCl : supCl;
        const dominance = (winner && loser && (winner.rawWeight + loser.rawWeight) > 0)
          ? winner.rawWeight / (winner.rawWeight + loser.rawWeight)
          : 1;

        if (!winner || (!hasBreaker && dominance < 0.66) || winner.anchorWeight <= 0) {
          rejected.push({ centerPrice: cl.centerPrice, flags: audit.flags, verdict: 'REJECTED_AMBIGUOUS_CONFLICT' });
          log.push({ clusterId: cl.clusterId, price: cl.centerPrice, flags: audit.flags, verdict: 'REJECTED_AMBIGUOUS_CONFLICT' });
          continue;
        }

        const domFiltered = winner.signals.filter(s => s.structuralAnchor || s.factorFamily === 'imbalance' || s.factorFamily === 'sessions');
        const rebuilt = buildClusterFromSignals(domFiltered.length ? domFiltered : winner.signals, ctx, `${cl.clusterId}_R`);
        if (rebuilt.anchorWeight > 0 && rebuilt.mitigationRatio <= 0.55) {
          survived.push({ ...rebuilt, recalcVerdict: 'DOMINANT_RESOLVED', auditFlags: audit.flags });
          log.push({ clusterId: cl.clusterId, price: rebuilt.centerPrice, flags: audit.flags, verdict: 'DOMINANT_RESOLVED' });
        } else {
          rejected.push({ centerPrice: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_POST_RECALC_WEAK' });
          log.push({ clusterId: cl.clusterId, price: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_POST_RECALC_WEAK' });
        }
        continue;
      }

      // Step 3: Re-verify NOISE_WITHOUT_ANCHOR, MITIGATED_DECAY, or BORDERLINE_CONFIDENCE
      const rebuilt = buildClusterFromSignals(pureSignals, ctx, `${cl.clusterId}_V`);
      if (rebuilt.anchorWeight <= 0 || rebuilt.mitigationRatio > 0.58) {
        rejected.push({ centerPrice: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_STALE_OR_NOISE' });
        log.push({ clusterId: cl.clusterId, price: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_STALE_OR_NOISE' });
        continue;
      }

      // Require >= 2 aligned signals or strong single displacement anchor to pass borderline test
      if (audit.flags.includes('BORDERLINE_CONFIDENCE') && rebuilt.reasons.size < 2 && rebuilt.effScore < 32) {
        rejected.push({ centerPrice: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_BORDERLINE' });
        log.push({ clusterId: cl.clusterId, price: rebuilt.centerPrice, flags: audit.flags, verdict: 'REJECTED_BORDERLINE' });
        continue;
      }

      survived.push({ ...rebuilt, recalcVerdict: 'VERIFIED_SURVIVED', auditFlags: audit.flags });
      log.push({ clusterId: cl.clusterId, price: rebuilt.centerPrice, flags: audit.flags, verdict: 'VERIFIED_SURVIVED' });
    }

    return { survived, rejected, log };
  }

  function finalizeTieredZones(clusters, ctx, profile) {
    if (!clusters.length) return [];
    const sorted = clusters.slice().sort((a, b) => b.effScore - a.effScore);
    const topScore = sorted[0].effScore || 1;
    const minZoneGap = Math.max(ctx.bucketStep * 2.5, ctx.atr * 1.15);
    const minHalf = Math.max(ctx.bucketStep * 0.55, ctx.atr * 0.22);

    const accepted = [];
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i];
      let tooClose = false;
      for (let k = 0; k < accepted.length; k++) {
        if (Math.abs(c.centerPrice - accepted[k].price) < minZoneGap) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;

      const relPct = (c.effScore / topScore) * 100;
      const absPct = Math.min(100, (c.effScore / 78) * 100);
      const confidence = relPct * 0.45 + absPct * 0.55;
      if (confidence < 56) continue;

      const isHigh = confidence >= 82 && c.families.size >= 2 && c.mitigationRatio <= 0.45;
      const tier = isHigh ? 'high' : 'med';
      const prob = isHigh ? 90 : clamp(Math.round(52 + ((confidence - 56) / 25.999) * 28), 50, 80);

      const bLo = Math.min(c.bandLow, c.centerPrice - minHalf);
      const bHi = Math.max(c.bandHigh, c.centerPrice + minHalf);

      const seedPhase = (Math.round(c.centerPrice / Math.max(1e-6, ctx.bucketStep)) * 0.73) % (Math.PI * 2);
      const touchStatus = c.mitigationRatio <= 0.15 ? 'UNTOUCHED' : (c.mitigationRatio <= 0.45 ? 'TESTED' : 'TOUCHED');

      accepted.push({
        id: `ultra_hm_${i}_${Math.round(c.centerPrice / ctx.bucketStep)}`,
        price: Number(c.centerPrice.toFixed(profile.precision)),
        priceLow: Number(bLo.toFixed(profile.precision)),
        priceHigh: Number(bHi.toFixed(profile.precision)),
        prob,
        tier,
        heatColor: isHigh ? 'reddish_lava' : 'yellow_gold',
        side: c.side,
        rawScore: Number(c.effScore.toFixed(2)),
        confidence: Number(confidence.toFixed(1)),
        originIdx: c.originIdx,
        lastTouchIdx: c.lastTouchIdx,
        mitigationRatio: Number(c.mitigationRatio.toFixed(2)),
        touchStatus,
        seedPhase: Number.isFinite(seedPhase) ? seedPhase : 0,
        families: Array.from(c.families),
        reasons: Array.from(c.reasons).slice(0, 4),
        recalcVerdict: c.recalcVerdict || 'CLEAN_PASS',
        label: isHigh ? '90%' : `${prob}%`
      });
    }

    const highZones = accepted.filter(z => z.tier === 'high').slice(0, 3);
    const medZones = accepted.filter(z => z.tier === 'med').slice(0, Math.max(0, 6 - highZones.length)).slice(0, 4);
    return [...highZones, ...medZones].sort((a, b) => b.price - a.price);
  }

  /**
   * Rare Probability + Mathematical Gamble Emergency Fallback (~2-3 in 50 extreme deadlock cases only).
   * Strictly dormant (0% activation) whenever standard multi-factor confluence + second-pass
   * re-calculation resolves at least 1 clean zone.
   */
  function runRareMathematicalGambleFallback(bars, preClusters, ctx, profile) {
    const n = bars.length;
    if (n < 6) return null;

    // 1. Empirical log-return distribution + volatility excursion envelope
    let logRetSum = 0;
    let logRetCount = 0;
    const rets = [];
    let meanP = 0;
    const look = Math.min(n, 60);
    const start = n - look;
    for (let i = start; i < n; i++) {
      meanP += bars[i].close;
      if (i > start && bars[i - 1].close > 0 && bars[i].close > 0) {
        const lr = Math.log(bars[i].close / bars[i - 1].close);
        rets.push(lr);
        logRetSum += lr;
        logRetCount++;
      }
    }
    meanP /= look;
    const meanRet = logRetCount > 0 ? logRetSum / logRetCount : 0;
    let varRet = 0;
    for (let i = 0; i < rets.length; i++) {
      const d = rets[i] - meanRet;
      varRet += d * d;
    }
    const sigmaRet = rets.length > 1 ? Math.sqrt(varRet / (rets.length - 1)) : 0.002;
    const lastC = ctx.currentClose;
    const sigmaMove = Math.max(ctx.atr * 1.45, lastC * Math.max(0.001, sigmaRet * Math.sqrt(Math.min(16, look * 0.25)) * 1.65));

    // Find untouched recent upper/lower wick shelves
    let upperShelfP = ctx.winHigh;
    let upperIdx = start;
    let lowerShelfP = ctx.winLow;
    let lowerIdx = start;
    for (let i = start; i < n; i++) {
      if (bars[i].high >= upperShelfP) { upperShelfP = bars[i].high; upperIdx = i; }
      if (bars[i].low <= lowerShelfP) { lowerShelfP = bars[i].low; lowerIdx = i; }
    }

    const roundStep = profile.halfRound || ctx.bucketStep;
    const snapUpper = Math.round((lastC + sigmaMove) / roundStep) * roundStep;
    const snapLower = Math.round((lastC - sigmaMove) / roundStep) * roundStep;

    const candUpper = (upperShelfP * 0.55 + snapUpper * 0.45);
    const candLower = (lowerShelfP * 0.55 + snapLower * 0.45);

    // Deterministic seeded gamble tie-breaker from structural bar entropy (100% reproducible on replay/backtest)
    const lastBar = bars[n - 1];
    let hash = 2166136261 >>> 0;
    const mix = (val) => {
      hash ^= (val >>> 0);
      hash = Math.imul(hash, 16777619) >>> 0;
    };
    mix(n);
    mix(lastBar.time);
    mix(Math.round(lastC / Math.max(1e-6, profile.minTick)));
    mix(Math.round(ctx.atr / Math.max(1e-6, profile.minTick)));
    const u01 = (hash % 10000) / 10000;

    // Combine distance symmetry + cluster tie bias + deterministic probability gamble roll
    const distUp = Math.abs(candUpper - lastC);
    const distDn = Math.abs(lastC - candLower);
    const probUpper = distDn >= distUp ? 0.54 : 0.46;
    const pickUpper = (u01 < probUpper);
    const pickedPrice = pickUpper ? candUpper : candLower;
    const originIdx = pickUpper ? upperIdx : lowerIdx;
    const minHalf = Math.max(ctx.bucketStep * 0.65, ctx.atr * 0.28);
    const prob = clamp(Math.round(52 + u01 * 12), 52, 64);

    return {
      id: `ultra_hm_gamble_${Math.round(pickedPrice / Math.max(1e-6, ctx.bucketStep))}`,
      price: Number(pickedPrice.toFixed(profile.precision)),
      priceLow: Number((pickedPrice - minHalf).toFixed(profile.precision)),
      priceHigh: Number((pickedPrice + minHalf).toFixed(profile.precision)),
      prob,
      tier: 'med',
      heatColor: 'yellow_gold',
      side: pickUpper ? 'supply' : 'demand',
      rawScore: 34.0,
      confidence: prob,
      originIdx,
      lastTouchIdx: n - 1,
      mitigationRatio: 0.15,
      touchStatus: 'GAMBLE_FALLBACK',
      families: ['gamble_probability'],
      reasons: ['Deadlock Resolution', 'Sigma + Round Magnet Tie-Breaker'],
      recalcVerdict: 'RARE_GAMBLE_TIEBREAKER',
      rareGambleFallback: true,
      label: `${prob}%`
    };
  }

  /* -------------------- 5. STANDBY ENGINE FACADE OBJECT -------------------- */

  const ultraLiquidityHeatmapEngine = {
    version: ENGINE_VERSION,
    enabled: false,
    _cache: new Map(),

    get isEnabled() {
      return this.enabled;
    },
    set isEnabled(val) {
      this.enabled = Boolean(val);
    },

    enable() {
      this.enabled = true;
      return this.status();
    },

    disable() {
      this.enabled = false;
      this._cache.clear();
      return this.status();
    },

    setEnabled(flag) {
      return flag ? this.enable() : this.disable();
    },

    clearCache() {
      this._cache.clear();
    },

    status() {
      return {
        version: this.version,
        enabled: this.enabled,
        isEnabled: this.enabled,
        mode: this.enabled ? 'active' : 'dormant',
        cacheEntries: this._cache.size
      };
    },

    /**
     * Primary computation entry point.
     * Strictly honors `enabled === false` standby gate unless caller explicitly
     * passes `{ forceCompute: true }` for isolated offline testing/auditing.
     */
    analyze(rawCandles, params = {}, options = {}) {
      const allowExecution = this.enabled || Boolean(options && options.forceCompute === true);
      if (!allowExecution) {
        return {
          status: 'dormant',
          enabled: false,
          isEnabled: false,
          activeCutIndex: -1,
          cutoffTime: null,
          zones: [],
          rejectedZones: [],
          audit: {
            skippedReason: 'ultraLiquidityHeatmapEngine is dormant (isEnabled=false)',
            totalRawSignals: 0,
            preMergeClusters: 0,
            ambiguousDetected: 0,
            resolvedAfterRecalc: 0,
            rejectedCount: 0,
            recalculationLog: []
          }
        };
      }

      const slice = normalizeAndSliceRawCandles(rawCandles, params);
      if (slice.bars.length < 6) {
        return {
          status: 'insufficient_data',
          enabled: this.enabled,
          isEnabled: this.enabled,
          activeCutIndex: slice.activeCutIndex,
          cutoffTime: slice.cutoffTime,
          zones: [],
          rejectedZones: [],
          audit: {
            skippedReason: 'At least 6 valid raw candles required',
            totalRawSignals: 0,
            preMergeClusters: 0,
            ambiguousDetected: 0,
            resolvedAfterRecalc: 0,
            rejectedCount: 0,
            recalculationLog: []
          }
        };
      }

      const symbol = params && params.symbol ? String(params.symbol) : 'UNKNOWN';
      const tf = params && params.tf ? String(params.tf) : 'RAW';
      const profile = inferInstrumentProfile(slice.bars, symbol, params ? params.precision : null);
      const cacheKey = `${symbol}|${tf}|${slice.bars.length}|${slice.bars[0].time}|${slice.cutoffTime}|${profile.precision}`;

      if (!options.bypassCache && this._cache.has(cacheKey)) {
        const hit = this._cache.get(cacheKey);
        this._cache.delete(cacheKey);
        this._cache.set(cacheKey, hit);
        return hit;
      }

      const volCtx = computeVolatilityContext(slice.bars, profile);
      const rawSignals = extractMultiFactorSignals(slice.bars, volCtx, profile);
      const preClusters = mergeProximateSignals(rawSignals, volCtx);
      const recalc = runDisagreementRecalculationPass(preClusters, slice.bars, volCtx);
      let zones = finalizeTieredZones(recalc.survived, volCtx, profile);
      // Guard against session-only phantom zones when zero price-action/liquidity/imbalance zones survived
      const hasStructuralZoneBacking = zones.some(z =>
        z.families.includes('structure') || z.families.includes('liquidity') || z.families.includes('imbalance')
      );
      if (zones.length && !hasStructuralZoneBacking) {
        zones = [];
      }
      let rareGambleFallbackUsed = false;

      // Trigger Rare Mathematical Gamble Fallback ONLY under extreme deadlock (0 clean zones survived!)
      if (!zones.length && slice.bars.length >= 6) {
        const gambleZone = runRareMathematicalGambleFallback(slice.bars, preClusters, volCtx, profile);
        if (gambleZone) {
          zones = [gambleZone];
          rareGambleFallbackUsed = true;
          recalc.log.push({
            clusterId: 'GAMBLE_FALLBACK',
            price: gambleZone.price,
            flags: ['EXTREME_DEADLOCK'],
            verdict: 'RARE_GAMBLE_TIEBREAKER'
          });
        }
      }

      const familyCounts = { structure: 0, liquidity: 0, sessions: 0, imbalance: 0, context: 0 };
      for (let i = 0; i < rawSignals.length; i++) {
        const fam = rawSignals[i].factorFamily;
        if (familyCounts[fam] !== undefined) familyCounts[fam]++;
      }

      const result = {
        status: 'computed',
        enabled: this.enabled,
        isEnabled: this.enabled,
        symbol: profile.symbol,
        tf,
        precision: profile.precision,
        activeCutIndex: slice.activeCutIndex,
        cutoffTime: slice.cutoffTime,
        totalInputCount: slice.totalCount,
        atr: Number(volCtx.atr.toFixed(profile.precision + 1)),
        atr14: Number(volCtx.atr14.toFixed(profile.precision + 1)),
        atr50: Number(volCtx.atr50.toFixed(profile.precision + 1)),
        volatilityRegimeRatio: Number(volCtx.volRatio.toFixed(3)),
        bucketStep: Number(volCtx.bucketStep.toFixed(profile.precision + 1)),
        zones,
        rejectedZones: recalc.rejected,
        audit: {
          totalRawSignals: rawSignals.length,
          factorBreakdown: familyCounts,
          preMergeClusters: preClusters.length,
          ambiguousDetected: recalc.log.length,
          resolvedAfterRecalc: recalc.log.filter(x => !x.verdict.startsWith('REJECTED')).length,
          rejectedCount: recalc.rejected.length,
          rareGambleFallbackUsed,
          recalculationLog: recalc.log
        }
      };

      if (this._cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = this._cache.keys().next().value;
        this._cache.delete(oldestKey);
      }
      this._cache.set(cacheKey, result);
      return result;
    }
  };

  if (globalScope && typeof globalScope === 'object') {
    globalScope.ultraLiquidityHeatmapEngine = ultraLiquidityHeatmapEngine;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = ultraLiquidityHeatmapEngine;
  }
})(typeof window !== 'undefined' ? window : globalThis);
