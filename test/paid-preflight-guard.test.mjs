import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPaidPreflight, hasConfirmedCooperativeHistory, paidGuardConfig, resolvePreflightGuardEscrow } from '../paid-preflight-guard.mjs';
const X = value => BigInt(Math.round(value * 1e6)) * 10n ** 12n;
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-paid-guard-'));
  fs.writeFileSync(path.join(dir, 'direct-testnet-1.json'), JSON.stringify({ miner: 'm-good', settlement: { cooperative: true }, settlement_tx: '0x' + 'a'.repeat(64) }));
  return dir;
}
test('allows miners without local cooperative history and checks the live settlement fee', () => {
  const dir = fixture();
  assert.equal(hasConfirmedCooperativeHistory(dir, 'm-good'), true);
  assert.equal(hasConfirmedCooperativeHistory(dir, 'unknown'), false);
  const base = { miner: 'unknown', escrow: X(3), freeBalance: X(10), reservedBalance: X(1), openFee: X(1), feeMultiplierRaw: X(100), reportDir: dir };
  const result = assertPaidPreflight(base);
  assert.equal(result.historyConfirmed, false);
  assert.equal(result.historyBypassed, true);
  assert.doesNotThrow(() => assertPaidPreflight({ ...base, reservedBalance: X(0) }));
  assert.throws(() => assertPaidPreflight({ ...base, freeBalance: X(5) }), /settlement fee reserve/);
  assert.doesNotThrow(() => assertPaidPreflight({ ...base, escrow: X(20.1), freeBalance: X(30) }));
  fs.rmSync(dir, { recursive: true, force: true });
});
test('fee multiplier ceiling defaults to the production ceiling and remains configurable', () => {
  assert.equal(paidGuardConfig({}).feeMultiplierMax, (1n << 128n) - 1n);
  assert.equal(paidGuardConfig({ FLOP_MAX_FEE_MULTIPLIER: '2000000' }).feeMultiplierMax, X(2000000));
});

test('live settlement fee estimator reports live source and falls back explicitly', async () => {
  const { estimateSettlementFee } = await import('../paid-preflight-guard.mjs');
  let encodedTurns = 0;
  const api = { registry: { createType: (type, value) => { encodedTurns = value.merklePath.length; return { type, value }; } }, tx: { computeChannel: { settle: (...args) => ({ args, paymentInfo: async () => ({ partialFee: { toString: () => '1234567890000000000' } }) }) } } };
  const live = await estimateSettlementFee({ api, pair: {}, turnCount: 3, fallbackFee: X(2.15) });
  assert.equal(live.source, 'live');
  assert.equal(api.tx.computeChannel.settle ? true : false, true);
  assert.equal(encodedTurns, 2, 'three-turn estimate includes two Merkle proof levels');
  assert.equal(live.fee, 1234567890000000000n);
  const fallback = await estimateSettlementFee({ api: {}, pair: {}, fallbackFee: X(2.15) });
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.fee, X(2.15));
});

test('escrow ceiling defaults to the protocol u128 range and remains explicitly configurable', () => {
  assert.equal(paidGuardConfig({}).maxTestEscrow, (1n << 128n) - 1n);
  assert.equal(paidGuardConfig({ FLOP_MAX_TEST_ESCROW_FLOP: '0.5' }).maxTestEscrow, X(0.5));
});

test('signed offer minimum is authoritative when catalog metadata is absent or stale', async () => {
  const { reconcileMinimumEscrow } = await import('../paid-preflight-guard.mjs');
  const staleCatalog = reconcileMinimumEscrow('0.68', 480000000000000000n);
  assert.equal(staleCatalog.requiredRaw, 480000000000000000n);
  assert.equal(staleCatalog.catalogRaw, X(0.68));
  assert.equal(staleCatalog.mismatch, true);
  const signedHigher = reconcileMinimumEscrow('0.45', 680000000000000000n);
  assert.equal(signedHigher.requiredRaw, 680000000000000000n);
  assert.equal(signedHigher.mismatch, true);
  const noCatalog = reconcileMinimumEscrow(null, 480000000000000000n);
  assert.equal(noCatalog.requiredRaw, 480000000000000000n);
  assert.equal(noCatalog.catalogRaw, null);
  assert.throws(() => reconcileMinimumEscrow('0.68', null), /signed min_escrow is unavailable/);
});

test('paid guard enforces the signed offer minimum without letting stale catalog metadata veto it', () => {
  const dir = fixture();
  const base = { miner: 'm-good', escrow: X(0.6), freeBalance: X(10), reservedBalance: X(1), openFee: X(1), feeMultiplierRaw: X(98), reportDir: dir, catalogMinEscrowFlop: '0.68', signedMinEscrow: X(0.45), settleFeeEstimate: { fee: X(0.5), source: 'live' } };
  assert.doesNotThrow(() => assertPaidPreflight(base), 'catalog metadata above the signed minimum is advisory and must not block a valid signed offer');
  assert.throws(() => assertPaidPreflight({ ...base, escrow: X(0.4) }), /below signed offer minimum/);
  assert.doesNotThrow(() => assertPaidPreflight({ ...base, catalogMinEscrowFlop: null, escrow: X(0.6) }));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('preflight guard uses the reconciled offer minimum, never the route-search escrow ceiling', () => {
  const required = X(0.43);
  assert.equal(resolvePreflightGuardEscrow({ requiredMinEscrow: required, escrowCap: (1n << 128n) - 1n }), required);
  assert.throws(() => resolvePreflightGuardEscrow({ requiredMinEscrow: null, escrowCap: X(10) }), /required signed\/catalog minimum escrow/);
});
