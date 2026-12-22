// Northstar Vol-Target — pure strategy logic (no I/O), unit-tested in test.mjs.
//
// Objective: maximise MPPM(gamma=10) over a 24h paper race and, first of all,
// finish above the cash-par floor (MPPM > 0) that qualifies for a paid place.
// Gamma=10 punishes variance hard, so the book is deliberately small:
// long-only spot crypto, per-symbol and gross caps, volatility scaling,
// trend-gated entries, hard per-position stops, and tranche entries so no
// single fill decides the day. Shorting is never used (no margin, no
// liquidation path, no interest drag).

export const CONFIG = Object.freeze({
  symbols: ['BTC-USD', 'ETH-USD', 'SOL-USD'],
  // Kraken public pair names (predicted.gg's crypto feed is Kraken).
  krakenPairs: { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' },
  krakenResultKeys: { 'BTC-USD': 'XXBTZUSD', 'ETH-USD': 'XETHZUSD', 'SOL-USD': 'SOLUSD' },
  emaFast: 6, // 30 minutes of 5m candles
  emaSlow: 24, // 2 hours of 5m candles
  trendBand: 0.002, // fast/slow gap needed to call a trend (0.15%)
  overextendedAtr: 2.2, // skip entries stretched this many ATRs above slow EMA
  maxPerSymbolFrac: 0.05, // 5% of equity per symbol, hard cap
  maxGrossFrac: 0.12, // 12% of equity gross, hard cap
  trancheFrac: 0.4, // each entry order adds at most 40% of the symbol cap
  minTradeFrac: 0.005, // ignore rebalances below 0.3% of equity (spread/fees)
  stopLossFrac: 0.008, // exit a position down 0.8% from average cost
  takeProfitFrac: 0.02, // trim half above +2% unrealised
  volWindow: 48, // 4 hours of 5m returns for realised volatility
  volTarget5m: 0.0016, // scale size down when 5m vol exceeds this
  minVolScale: 0.35,
  cooldownMs: 30 * 60 * 1000, // no re-entry for 30m after a stop-out
  entrySpacingMs: 20 * 60 * 1000, // at least 8m between entry tranches/symbol
});

export function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out = values[i] * k + out * (1 - k);
  return out;
}

export function atr(candles, period = 14) {
  if (candles.length < 2) return null;
  const ranges = [];
  for (let i = 1; i < candles.length; i += 1) {
    const { high, low } = candles[i];
    const prevClose = candles[i - 1].close;
    ranges.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
  }
  const tail = ranges.slice(-period);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

export function realisedVol(closes, window = CONFIG.volWindow) {
  const tail = closes.slice(-(window + 1));
  if (tail.length < 8) return null;
  const rets = [];
  for (let i = 1; i < tail.length; i += 1) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Signal in [-1, 1]: sign is the trend call, magnitude is conviction.
 * Positive only when the fast EMA is above the slow EMA by the band and
 * price is not overextended; negative on a clear downtrend; else 0.
 */
export function computeSignal(candles, cfg = CONFIG) {
  if (!candles || candles.length < cfg.emaSlow + 2) {
    return { signal: 0, reason: 'insufficient-history' };
  }
  const closes = candles.map((c) => c.close);
  const price = closes[closes.length - 1];
  const fast = ema(closes, cfg.emaFast);
  const slow = ema(closes, cfg.emaSlow);
  const gap = (fast - slow) / slow;
  const range = atr(candles) ?? price * 0.002;
  // Overextension is measured from the fast EMA: in a steady trend price
  // legitimately sits far above the slow EMA, but a spike far above the
  // fast EMA is the move that mean-reverts into the entry.
  const stretch = (price - fast) / range;
  if (gap < -cfg.trendBand) return { signal: -1, reason: 'downtrend', gap, stretch };
  if (gap < 0) return { signal: -0.01, reason: 'soft-downtrend', gap, stretch };
  if (gap <= cfg.trendBand) return { signal: 0, reason: 'no-trend', gap, stretch };
  if (stretch > cfg.overextendedAtr) return { signal: 0, reason: 'overextended', gap, stretch };
  // Conviction grows with the EMA gap, capped: 0.45 at the band, 1.0 by 0.8%.
  const conviction = Math.min(1, 0.45 + (gap - cfg.trendBand) / 0.0065 * 0.55);
  return { signal: conviction, reason: 'uptrend', gap, stretch };
}

export function volScale(closes, cfg = CONFIG) {
  const vol = realisedVol(closes, cfg.volWindow);
  if (vol === null || vol <= 0) return 1;
  return Math.max(cfg.minVolScale, Math.min(1, cfg.volTarget5m / vol));
}

/**
 * Target notional (USD) for one symbol. Never negative (long-only),
 * never above the per-symbol cap. No position is held without a formed
 * uptrend: probe entries in chop were pure spread/fee churn in backtest.
 */
export function targetNotional({ equity, signal, closes }, cfg = CONFIG) {
  const cap = equity * cfg.maxPerSymbolFrac;
  if (signal < 0) return 0;
  if (signal === 0) return 0; // no probe: chop entries were pure churn in backtest
  return Math.min(cap, cap * signal * volScale(closes, cfg));
}

/** Scale a set of targets down proportionally if they breach the gross cap. */
export function applyGrossCap(targets, equity, cfg = CONFIG) {
  const gross = Object.values(targets).reduce((a, b) => a + b, 0);
  const cap = equity * cfg.maxGrossFrac;
  if (gross <= cap || gross === 0) return { ...targets };
  const scale = cap / gross;
  return Object.fromEntries(Object.entries(targets).map(([k, v]) => [k, v * scale]));
}

/**
 * Decide one order for a symbol, or null. Risk exits (stop, downtrend)
 * are immediate and full-size; entries are tranched and spaced;
 * profit trims halve the position. Returns {side, notionalUsd} for buys
 * or {side, qty} for sells.
 */
export function decideOrder({
  equity, price, positionQty, avgCost, targetUsd, signal, nowMs,
  lastEntryMs = 0, cooldownUntilMs = 0,
}, cfg = CONFIG) {
  const currentUsd = positionQty * price;
  const minTrade = equity * cfg.minTradeFrac;

  if (positionQty > 0 && avgCost > 0 && price <= avgCost * (1 - cfg.stopLossFrac)) {
    return { side: 'sell', qty: positionQty, reason: 'stop-loss' };
  }
  if (positionQty > 0 && signal < 0) {
    return { side: 'sell', qty: positionQty, reason: 'downtrend-exit' };
  }
  if (positionQty > 0 && avgCost > 0 && price >= avgCost * (1 + cfg.takeProfitFrac)
      && currentUsd > targetUsd * 1.2) {
    return { side: 'sell', qty: positionQty / 2, reason: 'take-profit-trim' };
  }

  const delta = targetUsd - currentUsd;
  if (delta > minTrade) {
    if (nowMs < cooldownUntilMs) return null;
    if (nowMs - lastEntryMs < cfg.entrySpacingMs && currentUsd > 0) return null;
    const tranche = equity * cfg.maxPerSymbolFrac * cfg.trancheFrac;
    return { side: 'buy', notionalUsd: Math.min(delta, tranche), reason: 'entry-tranche' };
  }
  if (delta < -minTrade && positionQty > 0) {
    const sellUsd = Math.min(currentUsd, -delta);
    return { side: 'sell', qty: sellUsd / price, reason: 'rebalance-down' };
  }
  return null;
}

export function orderTag(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('commit8 must be 8 lowercase hex chars');
  if (!Number.isInteger(n) || n < 1) throw new Error('order counter must be a positive integer');
  return `mf1.${commit8}.${n}`;
}

/** MPPM(gamma) over daily returns, exactly as the race scorer defines it. */
export function mppm(dailyReturns, gamma = 10, periodsPerYear = 365) {
  const t = dailyReturns.length;
  if (!t) return 0;
  let sum = 0;
  for (const r of dailyReturns) {
    if (1 + r <= 0) return -100;
    sum += (1 + r) ** (1 - gamma);
  }
  return (periodsPerYear / (1 - gamma)) * Math.log(sum / t);
}
