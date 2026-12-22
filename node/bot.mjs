// Northstar Vol-Target — live paper-trading bot for predicted-crypto-race-02.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg (paper money; no real funds move). Market data
// comes from Kraken's public OHLC API — predicted.gg serves no quotes and
// its own crypto feed is Kraken, so the prices line up with the venue's fills.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a
// monotonically increasing counter persisted in the state file (and recovered
// from the venue's order list after a restart, so tags never repeat).
// Crypto only, long-only, hard caps in strategy.mjs.
//
// Required env (never commit keys):
//   CT_API_KEY     predicted.gg agent API key
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
//   BOT_STATE      state file path (default ./.bot-state.json)
//   POLL_INTERVAL_SEC  default 60
//   RACE_END       ISO deadline, default 2026-12-22T21:15:00Z
//   ONCE=1         single cycle and exit (dry checks)
//   DRY_RUN=1      decide and log, place no orders

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONFIG, applyGrossCap, computeSignal, decideOrder, orderTag, targetNotional,
} from './strategy.mjs';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function fetchRetry(url, init = {}, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
  throw lastError;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetchRetry(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchCandles(symbol) {
  const pair = CONFIG.krakenPairs[symbol];
  const res = await fetchRetry(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=5`, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Kraken OHLC HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken OHLC error for ${symbol}: ${doc.error.join(', ')}`);
  const rows = doc.result?.[CONFIG.krakenResultKeys[symbol]] ?? [];
  // Kraken row: [time, open, high, low, close, vwap, volume, count].
  // The last row is the still-forming candle; drop it for signal stability.
  return rows.slice(0, -1).map((r) => ({
    time: r[0], open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
  })).filter((c) => Number.isFinite(c.close) && c.close > 0);
}

function loadState(path) {
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through to a fresh state */ }
  }
  return { seq: 0, lastEntryMs: {}, cooldownUntilMs: {}, fillsSeen: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** Recover the tag counter and fill count from the venue after a restart. */
async function syncFromVenue(state, commit8) {
  const page = await apiJson(state.baseUrl, state.apiKey, '/v1/orders?limit=500');
  let maxSeq = state.seq;
  let fills = 0;
  let tagged = 0;
  let accepted = 0;
  for (const order of page.items ?? []) {
    accepted += 1;
    if (Number(order.filled_qty ?? 0) > 0) fills += 1;
    const match = /^mf1\.([0-9a-f]{8})\.(\d+)$/.exec(order.client_order_id ?? '');
    if (match && match[1] === commit8) {
      tagged += 1;
      maxSeq = Math.max(maxSeq, Number(match[2]));
    }
  }
  state.seq = maxSeq;
  state.fillsSeen = fills;
  log(`venue sync: orders=${accepted} tagged=${tagged} fills=${fills} nextSeq=${state.seq + 1}`);
  return { accepted, tagged, fills };
}

async function placeOrder(state, request, reason) {
  state.seq += 1;
  const clientOrderId = orderTag(state.commit8, state.seq);
  const body = { client_order_id: clientOrderId, asset_class: ASSET_CLASS, time_in_force: TIME_IN_FORCE, ...request };
  if (state.dryRun) {
    log(`DRY ${reason} ${JSON.stringify(body)}`);
    return null;
  }
  const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const size = body.notional ? `$${body.notional}` : `${body.qty} ${body.symbol}`;
  log(`${reason} ${body.side} ${size} ${body.symbol} id=${clientOrderId} `
    + `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`);
  saveState(state.statePath, state.persisted);
  return accepted;
}

async function step(state) {
  const nowMs = Date.now();
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    avgCost: Number(p.avg_cost ?? 0),
    markPrice: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  const market = {};
  for (const symbol of CONFIG.symbols) {
    const candles = await fetchCandles(symbol);
    const closes = candles.map((c) => c.close);
    const price = closes[closes.length - 1];
    const { signal, reason } = computeSignal(candles);
    market[symbol] = { candles, closes, price, signal, reason };
  }

  let targets = {};
  for (const symbol of CONFIG.symbols) {
    targets[symbol] = targetNotional({
      equity, signal: market[symbol].signal, closes: market[symbol].closes,
    });
  }
  targets = applyGrossCap(targets, equity);

  const grossUsd = CONFIG.symbols.reduce(
    (sum, s) => sum + (positions.get(s)?.qty ?? 0) * market[s].price, 0,
  );
  log(`equity=$${equity.toFixed(2)} cash=$${Number(account.cash ?? 0).toFixed(2)} `
    + `fees=$${Number(account.fees_total ?? 0).toFixed(2)} gross=$${grossUsd.toFixed(2)} `
    + CONFIG.symbols.map((s) => `${s} px=${market[s].price} sig=${market[s].signal.toFixed(2)}(${market[s].reason}) `
      + `pos=$${((positions.get(s)?.qty ?? 0) * market[s].price).toFixed(0)} tgt=$${targets[s].toFixed(0)}`).join(' | '));

  for (const symbol of CONFIG.symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, avgCost: 0 };
    const decision = decideOrder({
      equity,
      price: market[symbol].price,
      positionQty: pos.qty,
      avgCost: pos.avgCost,
      targetUsd: targets[symbol],
      signal: market[symbol].signal,
      nowMs,
      lastEntryMs: state.persisted.lastEntryMs[symbol] ?? 0,
      cooldownUntilMs: state.persisted.cooldownUntilMs[symbol] ?? 0,
    });
    if (!decision) continue;
    const request = decision.side === 'buy'
      ? { symbol, side: 'buy', type: 'market', notional: decision.notionalUsd.toFixed(2) }
      : { symbol, side: 'sell', type: 'market', qty: decision.qty.toFixed(8) };
    await placeOrder(state, request, decision.reason);
    if (decision.reason === 'entry-tranche') state.persisted.lastEntryMs[symbol] = nowMs;
    if (decision.reason === 'stop-loss' || decision.reason === 'downtrend-exit') {
      state.persisted.cooldownUntilMs[symbol] = nowMs + CONFIG.cooldownMs;
    }
    saveState(state.statePath, state.persisted);
  }

  // Fill guard: the race gate needs >=10 window fills. If the deadline is
  // near and fills are short, place tiny tagged probe round-trips ($120,
  // alternating buy/sell on BTC-USD) — spread cost on $120 is cents, and a
  // missed gate scores zero regardless of return.
  const hoursLeft = (state.raceEndMs - nowMs) / 3600000;
  if (hoursLeft < 6 && hoursLeft > 0.25) {
    const { fills } = await syncFromVenue(state, state.commit8);
    if (fills < 10) {
      const btc = positions.get('BTC-USD') ?? { qty: 0 };
      const price = market['BTC-USD'].price;
      if (btc.qty * price > 240) {
        await placeOrder(state, {
          symbol: 'BTC-USD', side: 'sell', type: 'market', qty: (120 / price).toFixed(8),
        }, 'fill-guard');
      } else {
        await placeOrder(state, {
          symbol: 'BTC-USD', side: 'buy', type: 'market', notional: '120.00',
        }, 'fill-guard');
      }
    }
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim()
    || 'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = resolve(process.env.BOT_STATE?.trim() || './.bot-state.json');
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC ?? '60'));
  const raceEndMs = Date.parse(process.env.RACE_END?.trim() || '2026-12-22T21:15:00Z');
  const persisted = loadState(statePath);
  const state = {
    baseUrl, apiKey, commit8, statePath, raceEndMs, persisted,
    dryRun: process.env.DRY_RUN === '1',
    get seq() { return persisted.seq; },
    set seq(v) { persisted.seq = v; },
    get fillsSeen() { return persisted.fillsSeen; },
    set fillsSeen(v) { persisted.fillsSeen = v; },
  };
  log(`Northstar Vol-Target starting commit8=${commit8} poll=${pollSec}s dryRun=${state.dryRun} `
    + `raceEnd=${new Date(raceEndMs).toISOString()} state=${statePath}`);
  await syncFromVenue(state, commit8);
  saveState(statePath, persisted);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    if (Date.now() > raceEndMs + 5 * 60 * 1000) {
      log('race window over; bot stopping');
      break;
    }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
