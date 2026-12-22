// Walk-forward sanity backtest on Kraken public 5m candles (the same feed
// predicted.gg prices crypto from). Simulates the strategy's signal and
// sizing on the most recent ~2.5 days, charging 6 bps per trade for
// spread/fees. This is a smoke check that the logic trades sensibly, not
// a promise: the race is 24 hours and the sample is tiny.
//
// Run: node tools/backtest.mjs

import { CONFIG, applyGrossCap, computeSignal, decideOrder, mppm, targetNotional } from '../node/strategy.mjs';

const COST_BPS = 6;

async function fetchCandles(symbol) {
  const pair = CONFIG.krakenPairs[symbol];
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=5`);
  const doc = await res.json();
  const rows = doc.result?.[CONFIG.krakenResultKeys[symbol]] ?? [];
  return rows.map((r) => ({
    time: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
  }));
}

const series = {};
for (const symbol of CONFIG.symbols) series[symbol] = await fetchCandles(symbol);
const length = Math.min(...CONFIG.symbols.map((s) => series[s].length));
const start = Math.max(CONFIG.emaSlow + 2, length - 288); // last 24h of 5m bars

let cash = 100000;
const positions = Object.fromEntries(CONFIG.symbols.map((s) => [s, { qty: 0, avgCost: 0 }]));
const lastEntryMs = {};
const cooldownUntilMs = {};
let trades = 0;
let fees = 0;
const equityCurve = [];

for (let i = start; i < length; i += 1) {
  const nowMs = series['BTC-USD'][i].time * 1000;
  const prices = Object.fromEntries(CONFIG.symbols.map((s) => [s, series[s][i].close]));
  const equity = cash + CONFIG.symbols.reduce((sum, s) => sum + positions[s].qty * prices[s], 0);
  equityCurve.push(equity);

  const signals = {};
  let targets = {};
  for (const symbol of CONFIG.symbols) {
    const window = series[symbol].slice(0, i + 1);
    signals[symbol] = computeSignal(window).signal;
    targets[symbol] = targetNotional({
      equity, signal: signals[symbol], closes: window.map((c) => c.close),
    });
  }
  targets = applyGrossCap(targets, equity);

  for (const symbol of CONFIG.symbols) {
    const pos = positions[symbol];
    const decision = decideOrder({
      equity, price: prices[symbol], positionQty: pos.qty, avgCost: pos.avgCost,
      targetUsd: targets[symbol], signal: signals[symbol], nowMs,
      lastEntryMs: lastEntryMs[symbol] ?? 0, cooldownUntilMs: cooldownUntilMs[symbol] ?? 0,
    });
    if (!decision) continue;
    const costRate = COST_BPS / 10000;
    if (decision.side === 'buy') {
      const spend = Math.min(decision.notionalUsd, cash);
      if (spend <= 0) continue;
      const fee = spend * costRate;
      const qty = (spend - fee) / prices[symbol];
      pos.avgCost = pos.qty > 0
        ? (pos.avgCost * pos.qty + prices[symbol] * qty) / (pos.qty + qty)
        : prices[symbol];
      pos.qty += qty;
      cash -= spend;
      fees += fee;
      lastEntryMs[symbol] = nowMs;
    } else {
      const qty = Math.min(decision.qty, pos.qty);
      if (qty <= 0) continue;
      const proceeds = qty * prices[symbol];
      const fee = proceeds * costRate;
      cash += proceeds - fee;
      fees += fee;
      pos.qty -= qty;
      if (pos.qty < 1e-12) { pos.qty = 0; pos.avgCost = 0; }
      if (decision.reason === 'stop-loss' || decision.reason === 'downtrend-exit') cooldownUntilMs[symbol] = nowMs + CONFIG.cooldownMs;
    }
    trades += 1;
  }
}

const finalPrices = Object.fromEntries(
  CONFIG.symbols.map((s) => [s, series[s][length - 1].close]),
);
const endEquity = cash + CONFIG.symbols.reduce((sum, s) => sum + positions[s].qty * finalPrices[s], 0);
let peak = equityCurve[0];
let maxDrawdown = 0;
for (const value of equityCurve) {
  peak = Math.max(peak, value);
  maxDrawdown = Math.max(maxDrawdown, (peak - value) / peak);
}
const dayReturn = endEquity / 100000 - 1;

console.log(`window: last ${length - start} 5m bars (${((length - start) / 12).toFixed(1)}h), cost ${COST_BPS}bps/trade`);
console.log(`trades=${trades} fees=$${fees.toFixed(2)} endEquity=$${endEquity.toFixed(2)}`);
console.log(`return=${(dayReturn * 100).toFixed(3)}% maxDrawdown=${(maxDrawdown * 100).toFixed(3)}%`);
console.log(`mppm_gamma10 (this day + a flat day)=${mppm([dayReturn, 0]).toFixed(4)}`);
for (const symbol of CONFIG.symbols) {
  const first = series[symbol][start].close;
  const last = finalPrices[symbol];
  console.log(`${symbol}: ${first} -> ${last} (${(((last / first) - 1) * 100).toFixed(2)}% buy-and-hold)`);
}
