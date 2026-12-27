import assert from "node:assert/strict";
import { test } from "node:test";
import { base32Lower, bindNonce } from "../src/bind.ts";
import {
  COINS,
  DEFAULT_CONFIG,
  mppm,
  rebalanceDeltas,
  targetWeights,
  type CoinInput,
} from "../src/strategy.ts";

function syntheticInputs(): CoinInput[] {
  // Deterministic pseudo-random walks with different drifts and vols.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 - 0.5;
  };
  return COINS.map((coin, k) => {
    let price = 100 * (k + 1);
    const closes: number[] = [];
    for (let i = 0; i < 220; i++) {
      price *= 1 + rand() * 0.01 + (k - 3) * 0.0002;
      closes.push(price);
    }
    return { coin, closes, funding8h: (k - 3) * 0.00005 };
  });
}

test("target weights are dollar-neutral, capped and near gross target", () => {
  const rows = targetWeights(syntheticInputs());
  const net = rows.reduce((a, r) => a + r.targetWeight, 0);
  const gross = rows.reduce((a, r) => a + Math.abs(r.targetWeight), 0);
  assert.ok(Math.abs(net) < 0.03, `net ${net}`);
  assert.ok(gross > 0.15 && gross <= DEFAULT_CONFIG.grossExposure + 1e-9, `gross ${gross}`);
  for (const row of rows) {
    assert.ok(Math.abs(row.targetWeight) <= DEFAULT_CONFIG.perNameCap + 1e-9);
  }
});

test("gross scale shrinks the whole book", () => {
  const full = targetWeights(syntheticInputs(), DEFAULT_CONFIG, 1);
  const half = targetWeights(syntheticInputs(), DEFAULT_CONFIG, 0.5);
  const gross = (rows: typeof full) =>
    rows.reduce((a, r) => a + Math.abs(r.targetWeight), 0);
  assert.ok(Math.abs(gross(half) - gross(full) / 2) < 0.02);
});

test("rebalance deltas move half-way and skip dust", () => {
  const targets = targetWeights(syntheticInputs());
  const deltas = rebalanceDeltas(new Map(), targets);
  for (const [coin, delta] of deltas) {
    const target = targets.find((t) => t.coin === coin)!;
    assert.ok(Math.abs(delta - target.targetWeight / 2) < 1e-9);
    assert.ok(Math.abs(delta) >= 0.004);
  }
});

test("mppm rewards steady gains and punishes a bad day", () => {
  const steady = mppm(Array(8).fill(0.001));
  const oneBadDay = mppm([0.008, 0, 0, 0, 0, 0, 0, -0.004]);
  const flat = mppm(Array(8).fill(0));
  assert.ok(steady > 0.3 && steady < 0.4, `steady ${steady}`);
  assert.ok(Math.abs(flat) < 1e-12);
  assert.ok(oneBadDay < steady, `${oneBadDay} !< ${steady}`);
});

test("bind nonce format and base32", () => {
  const nonce = bindNonce("account-123", "agt_example");
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(bindNonce("account-123", "agt_example"), nonce);
  assert.notEqual(bindNonce("account-124", "agt_example"), nonce);
  // RFC 4648 test vectors, lowercased and unpadded.
  assert.equal(base32Lower(Buffer.from("f")), "my");
  assert.equal(base32Lower(Buffer.from("fo")), "mzxq");
  assert.equal(base32Lower(Buffer.from("foo")), "mzxw6");
  assert.equal(base32Lower(Buffer.from("foobar")), "mzxw6ytboi");
});
