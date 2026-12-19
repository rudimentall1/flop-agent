import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDecodePolicyUnchanged, clearTemperatureCache, getCachedTemperature,
  parseDecodePolicy400, parseTemperatureHints, setCachedTemperature,
} from '../adaptive-temperature.mjs';
import { assertOfferOpenMatchesVerifiedRoute, isDecodeTempError } from '../long-session-runner.mjs';

const identity = { minerId: '5Miner', model: 'qwen3-14b', decodePolicyHash: '0x' + 'ab'.repeat(32) };

test('parses nested HTTP 400 decode-policy response and supported temperature hints', () => {
  const error = new Error('HTTP 400: decode policy rejected requested temperature');
  error.status = 400;
  error.response = { status: 400, data: { error: 'temperature 0.1 conflicts with decode policy; serves 0.7', capabilities: { supportedTemperatures: [0.7, 0.4] } } };
  const parsed = parseDecodePolicy400(error);
  assert.equal(parsed.isHttp400, true);
  assert.equal(parsed.isDecodePolicyError, true);
  assert.deepEqual(parsed.temperatures.sort(), [0.4, 0.7]);
  assert.equal(isDecodeTempError(error), true);
  assert.deepEqual(parseTemperatureHints({ capabilities: { defaultTemperature: 0.7, temperatureOptions: ['0.2', 0.8] } }), [0.7, 0.2, 0.8]);
});

test('temperature cache is keyed by miner, model and decodePolicyHash and expires at TTL', () => {
  clearTemperatureCache();
  setCachedTemperature(identity, 0.7, { now: 1000, ttlMs: 500 });
  assert.equal(getCachedTemperature(identity, { now: 1200, ttlMs: 1000 }), 0.7);
  assert.equal(getCachedTemperature({ ...identity, minerId: 'another' }, { now: 1200 }), null);
  assert.equal(getCachedTemperature({ ...identity, decodePolicyHash: '0x' + 'cd'.repeat(32) }, { now: 1200 }), null);
  assert.equal(getCachedTemperature(identity, { now: 1500 }), null);
});

test('refuses a changed or missing decodePolicyHash instead of silently substituting it', () => {
  assert.equal(assertDecodePolicyUnchanged(identity.decodePolicyHash, identity.decodePolicyHash), true);
  assert.throws(() => assertDecodePolicyUnchanged(identity.decodePolicyHash, '0x' + 'cd'.repeat(32)), error => error.code === 'FLOP_REPREFLIGHT_REQUIRED');
  assert.throws(() => assertDecodePolicyUnchanged(identity.decodePolicyHash, null), error => error.code === 'FLOP_REPREFLIGHT_REQUIRED');
  assert.throws(() => assertDecodePolicyUnchanged(identity.decodePolicyHash, '0x' + 'cd'.repeat(32)), error => error.code === 'FLOP_REPREFLIGHT_REQUIRED');
});

test('decodePolicyHash mismatch surfaced by an HTTP 400 is a re-preflight boundary', () => {
  const changed = '0x' + 'cd'.repeat(32);
  const error = new Error(`HTTP 400: decode policy hash: ${changed}`);
  error.status = 400;
  const parsed = parseDecodePolicy400(error);
  assert.equal(parsed.isDecodePolicyError, true);
  assert.equal(parsed.decodePolicyHash, changed);
  assert.throws(() => assertDecodePolicyUnchanged(identity.decodePolicyHash, parsed.decodePolicyHash), /complete route preflight.*new offer-acceptance signature/i);
});


test('integration guard rejects a changed decodePolicyHash before acceptance can open a channel', () => {
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const modelHash = bytes(1), measuredRoot = bytes(2), decodePolicyHash = bytes(3), enclaveKey = bytes(4), minerKey = bytes(5);
  const state = {
    miner: '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC', pair: { publicKey: minerKey },
    identity: { modelHash, measuredRoot, decodePolicyHash, precision: 16 },
    selectedOffer: { offer: { modelHash, enclaveKey, precision: 16 } },
    report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { enclave_matches_v2_proof: true } },
  };
  const offer = { miner: minerKey, modelHash, enclaveKey, precision: 16, nonce: 99n,
    sla: { max_turns: 3, max_duration: 600n, reattest_every: 1 } };
  const sig = new Uint8Array(64).fill(1);
  const args = [offer, sig, measuredRoot, bytes(33), minerKey, 400000000000000000n, sig];
  assert.throws(() => assertOfferOpenMatchesVerifiedRoute({ args, state, minChannelPlanck: 1n, maxEscrow: 1000000000000000000n }), /decode policy differs from the preflight-verified identity/i);
});
