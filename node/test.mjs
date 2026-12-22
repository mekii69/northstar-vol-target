// Self-tests for strategy.mjs and the bind nonce. Run: node node/test.mjs
import assert from 'node:assert/strict';
import { computeBindNonce } from './bind.mjs';
import {
  CONFIG, applyGrossCap, computeSignal, decideOrder, ema, mppm, orderTag, targetNotional,
} from './strategy.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

function candlesFromCloses(closes) {
  return closes.map((close, i) => ({
    time: i * 300, open: close, high: close * 1.001, low: close * 0.999, close,
  }));
}

check('ema of a constant series is the constant', () => {
  assert.equal(ema([10, 10, 10, 10], 6), 10);
});

check('steady uptrend gives a positive signal', () => {
  const closes = Array.from({ length: 80 }, (_, i) => 100 * (1.0015 ** i));
  const { signal, reason } = computeSignal(candlesFromCloses(closes));
  assert.ok(signal > 0.4, `signal ${signal}`);
  assert.equal(reason, 'uptrend');
});

check('steady downtrend gives -1', () => {
  const closes = Array.from({ length: 80 }, (_, i) => 100 * (0.9985 ** i));
  assert.equal(computeSignal(candlesFromCloses(closes)).signal, -1);
});

check('flat market gives 0 (no probe)', () => {
  const closes = Array.from({ length: 80 }, () => 100);
  assert.equal(computeSignal(candlesFromCloses(closes)).signal, 0);
});

check('short history gives 0', () => {
  assert.equal(computeSignal(candlesFromCloses([100, 101, 102])).signal, 0);
});

check('target respects per-symbol cap and long-only', () => {
  const equity = 100000;
  const calm = Array.from({ length: 80 }, () => 100);
  assert.equal(targetNotional({ equity, signal: -1, closes: calm }), 0);
  assert.equal(targetNotional({ equity, signal: 0, closes: calm }), 0);
  const full = targetNotional({ equity, signal: 1, closes: calm });
  assert.ok(full <= equity * CONFIG.maxPerSymbolFrac);
  assert.equal(full, equity * CONFIG.maxPerSymbolFrac);
});

check('high volatility scales the target down', () => {
  const equity = 100000;
  const wild = Array.from({ length: 80 }, (_, i) => 100 * (i % 2 ? 1.01 : 0.99));
  const calm = Array.from({ length: 80 }, () => 100);
  assert.ok(
    targetNotional({ equity, signal: 1, closes: wild })
      < targetNotional({ equity, signal: 1, closes: calm }),
  );
});

check('gross cap scales proportionally', () => {
  const equity = 100000;
  const capped = applyGrossCap({ 'BTC-USD': 5000, 'ETH-USD': 5000, 'SOL-USD': 5000 }, equity);
  const gross = Object.values(capped).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(gross - equity * CONFIG.maxGrossFrac) < 1e-6);
});

check('stop-loss exits the whole position immediately', () => {
  const order = decideOrder({
    equity: 100000, price: 99, positionQty: 0.05, avgCost: 100,
    targetUsd: 5000, signal: 1, nowMs: 10000000,
  });
  assert.deepEqual(order, { side: 'sell', qty: 0.05, reason: 'stop-loss' });
});

check('downtrend exits even above the stop', () => {
  const order = decideOrder({
    equity: 100000, price: 101, positionQty: 0.05, avgCost: 100,
    targetUsd: 0, signal: -1, nowMs: 10000000,
  });
  assert.equal(order.reason, 'downtrend-exit');
  assert.equal(order.qty, 0.05);
});

check('entry is tranched, not all at once', () => {
  const order = decideOrder({
    equity: 100000, price: 100, positionQty: 0, avgCost: 0,
    targetUsd: 5000, signal: 1, nowMs: 10000000,
  });
  assert.equal(order.side, 'buy');
  assert.equal(order.notionalUsd, 100000 * CONFIG.maxPerSymbolFrac * CONFIG.trancheFrac);
});

check('entry spacing blocks a second tranche too soon', () => {
  const nowMs = 10000000;
  const order = decideOrder({
    equity: 100000, price: 100, positionQty: 10, avgCost: 100,
    targetUsd: 5000, signal: 1, nowMs, lastEntryMs: nowMs - 60000,
  });
  assert.equal(order, null);
});

check('cooldown blocks re-entry after a stop', () => {
  const nowMs = 10000000;
  const order = decideOrder({
    equity: 100000, price: 100, positionQty: 0, avgCost: 0,
    targetUsd: 5000, signal: 1, nowMs, cooldownUntilMs: nowMs + 60000,
  });
  assert.equal(order, null);
});

check('small deltas are ignored (spread/fees)', () => {
  const order = decideOrder({
    equity: 100000, price: 100, positionQty: 10, avgCost: 100,
    targetUsd: 1100, signal: 0.2, nowMs: 10000000,
  });
  assert.equal(order, null);
});

check('order tag format', () => {
  assert.equal(orderTag('0123abcd', 7), 'mf1.0123abcd.7');
  assert.throws(() => orderTag('xyz', 1));
  assert.throws(() => orderTag('0123abcd', 0));
});

check('bind nonce format and determinism', () => {
  const nonce = computeBindNonce('predicted-crypto-race-02', 'acct-1', 'agt_example');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-crypto-race-02', 'acct-1', 'agt_example'));
  assert.notEqual(nonce, computeBindNonce('predicted-crypto-race-02', 'acct-2', 'agt_example'));
});

check('mppm: cash par is 0, steady gains beat volatile gains', () => {
  assert.ok(Math.abs(mppm([0, 0])) < 1e-12);
  const steady = mppm([0.001, 0.001]);
  const volatile = mppm([0.01, -0.008]);
  assert.ok(steady > 0);
  assert.ok(steady > volatile, `steady ${steady} vs volatile ${volatile}`);
  assert.equal(mppm([-1, 0.5]), -100);
});

console.log(`\n${passed} tests passed`);
