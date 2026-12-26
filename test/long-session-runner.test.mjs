import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLongSessionMessages, aggregateLongSessionSettlements, assertLongSessionSupport, captureLockedJournalSnapshot, assertBareOpenMatchesVerifiedRoute, assertOfferOpenMatchesVerifiedRoute, matchesVerifiedOfferIdentity, prefetchedOfferCanBeReused, LONG_SESSION_TARGET_TURNS, LONG_SESSION_TURN_TIMEOUT_SECONDS, LONG_SESSION_MIN_OFFER_WINDOW_SECONDS, validateLongSessionPlan, longSessionRequestId, refreshLongSessionChainState, filterUnusedSignedOffers, turnWithOfferNonceRetry, openWithOfferNonceRetry, summarizeJournalAccounting, findOrphanedOpenChannelCandidate, adoptOrphanedOpenChannel, mergeOrphanJournalSnapshots, loadRecentPriorJournalSnapshots, orphanChannelHasTimeRemaining, assertExpectedOrphanChannel, precisionMatches, isDecodeTempError, createPreLockQueueAwareFetch, withPreLockQueueRetries, isPreLockQueueRefusal } from '../long-session-runner.mjs';
import { settlementIsConfirmed } from '../direct-testnet-guard.mjs';

test('long-session workflow carries previous assistant output into the next turn', () => {
  const first = buildLongSessionMessages('Research the requested topic.', [], 1, 17);
  const second = buildLongSessionMessages('Research the requested topic.', ['Initial analysis'], 2, 17);
  assert.deepEqual(first.map(message => message.role), ['system', 'user', 'user']);
  assert.deepEqual(second.map(message => message.role), ['system', 'user', 'user', 'assistant', 'user']);
  assert.equal(second.at(-2).content, 'Initial analysis');
  assert.match(second.at(-1).content, /turn 2 of 17/i);
});

test('settlement aggregation requires every used channel to be closed and have a cooperative receipt', () => {
  const records = [
    { channel: '0x' + '11'.repeat(32), state: 'closed', turns: 2, escrow: '200' },
    { channel: '0x' + '22'.repeat(32), state: 'closed', turns: 1, escrow: '300' },
  ];
  const captured = records.map((r, i) => ({
    channelId: r.channel,
    settled: { cooperative: true, txHash: '0x' + String(i + 1).padStart(64, '0'), minerPaid: String((i + 1) * 100), burned: '0', aggregateGn: String((i + 1) * 10) },
  }));
  const result = aggregateLongSessionSettlements(records, captured);
  assert.equal(result.cooperative, true);
  assert.equal(result.minerPaid, '300');
  assert.equal(result.escrow, '500');
  assert.equal(result.txHashes.length, 2);

  const missing = aggregateLongSessionSettlements(records, captured.slice(0, 1));
  assert.equal(missing.cooperative, false);
  assert.equal(missing.minerPaid, '100');
});

test('verified inference without cooperative=true and a finalized settlement tx is not a completed paid cycle', () => {
  const channel = '0x' + '44'.repeat(32);
  const records = [{ channel, state: 'closed', turns: 3, escrow: '680' }];

  // Reproduces m33: inference receipts exist and chain channel is Closed,
  // but there is no verified cooperative settlement response/transaction.
  const nonCooperative = aggregateLongSessionSettlements(records, [{
    channelId: channel,
    settled: { cooperative: false, txHash: null, minerPaid: '0', burned: '0' },
  }]);
  assert.equal(nonCooperative.cooperative, false);
  assert.equal(nonCooperative.txHash, null);
  assert.equal(nonCooperative.minerPaid, '0');
  assert.equal(settlementIsConfirmed('Closed', { cooperative: false, txHash: null }), false);

  // Neither a missing tx nor a tx without cooperative=true is enough.
  assert.equal(settlementIsConfirmed('Closed', { cooperative: true, txHash: null }), false);
  assert.equal(settlementIsConfirmed('Closed', { cooperative: false, txHash: '0x' + '55'.repeat(32) }), false);
  assert.equal(settlementIsConfirmed('Closed', { cooperative: true, txHash: '0x' + '66'.repeat(32), minerPaid: '1', aggregateGn: '1' }), true);
  assert.equal(settlementIsConfirmed('Closed', { cooperative: true, txHash: '0x' + '66'.repeat(32), minerPaid: '0', aggregateGn: '1' }), false);
});

test('orphaned or unused channels cannot be reported as a successful cooperative session', () => {
  const records = [
    { channel: '0x' + '11'.repeat(32), state: 'orphaned', turns: 1, escrow: '200' },
  ];
  const captured = [{ channelId: records[0].channel, settled: { cooperative: true, txHash: '0x' + '33'.repeat(32), minerPaid: '200', burned: '0', aggregateGn: '20' } }];
  assert.equal(aggregateLongSessionSettlements(records, captured).cooperative, false);
  assert.equal(aggregateLongSessionSettlements([{ ...records[0], turns: 0 }], []).cooperative, false);
});


test('resolves LongSession from the imported SDK module namespace, not the SDK path descriptor', () => {
  const namespace = { LongSession: { open: async () => ({}) }, createLongSessionRuntime: async () => ({}) };
  assert.equal(assertLongSessionSupport({ computeChannel: namespace }), namespace);
  assert.throws(() => assertLongSessionSupport({}), /PRE_SUBMIT: installed SDK does not expose computeChannel\.LongSession/);
});


test('acquires the payer spend-journal lock before reading state or budget debit', async () => {
  let locked = false;
  const journal = {
    async acquire() { locked = true; },
    async release() { locked = false; },
    state() { assert.equal(locked, true, 'state read must happen under the journal lock'); return { channels: [{ channel: '0x' + '11'.repeat(32) }] }; },
    budgetDebit() { assert.equal(locked, true, 'budget read must happen under the journal lock'); return 123n; },
  };
  const snapshot = await captureLockedJournalSnapshot(journal);
  assert.equal(locked, true, 'lock remains held for LongSession.open and the work session');
  assert.equal(snapshot.debit, 123n);
  assert.equal(snapshot.channels.length, 1);
  await journal.release();
  assert.equal(locked, false);
});


test('bare open is accepted only when pinned to the preflight-signed miner, model and enclave within the lock window', () => {
  
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const modelHash = bytes(1), measuredRoot = bytes(2), decodePolicyHash = bytes(3), enclaveKey = bytes(4), agentKey = bytes(5);
  const miner = '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC';
  const minerBytes = bytes(6);
  const state = {
    miner, pair: { publicKey: minerBytes },
    identity: { modelHash, measuredRoot, decodePolicyHash, precision: 16 },
    selectedOffer: { offer: { miner: minerBytes, nonce: 777n, modelHash, precision: 16, enclaveKey, min_escrow: 400000000000000000n } },
    report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { nonce: '777', enclave_matches_v2_proof: true } },
  };
  const args = [miner, modelHash, measuredRoot, decodePolicyHash, 16, enclaveKey, agentKey,
    { max_turns: 3, max_duration: 1020n, reattest_every: 1 }, 410000000000000000n, 123456n, 'Standard'];
  const accepted = assertBareOpenMatchesVerifiedRoute({ args, state, minChannelPlanck: 400000000000000000n, maxEscrow: 20000000000000000000n });
  assert.equal(accepted.escrow, 410000000000000000n);
  assert.equal(accepted.signedMinEscrow, 400000000000000000n);
  assert.throws(() => assertBareOpenMatchesVerifiedRoute({ args: [...args.slice(0, 7), { max_turns: 16, max_duration: 900n, reattest_every: 1 }, ...args.slice(8)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n, minTurns: 17 }), /17-turn/);
  assert.equal(assertBareOpenMatchesVerifiedRoute({ args: [...args.slice(0, 7), { max_turns: 13, max_duration: 1160n, reattest_every: 1 }, ...args.slice(8)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n, minTurns: 13, turnTimeoutSeconds: 80 }).escrow, 410000000000000000n, 'bare open must use the configured 80-second turn timeout');
  const refreshedBareArgs = [...args.slice(0, 9), 987654321n, args[10]];
  assert.equal(assertBareOpenMatchesVerifiedRoute({ args: refreshedBareArgs, state, minChannelPlanck: 400000000000000000n, maxEscrow: 20000000000000000000n }).nonce, '987654321');
  assert.equal(assertBareOpenMatchesVerifiedRoute({ args: [...args.slice(0, 9), 777n, args[10]], state, minChannelPlanck: 400000000000000000n, maxEscrow: 20000000000000000000n }).nonce, '777');
  assert.throws(() => assertBareOpenMatchesVerifiedRoute({ args: [...args.slice(0, 5), bytes(9), ...args.slice(6)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n }), /enclave key/);
  assert.throws(() => assertBareOpenMatchesVerifiedRoute({ args: [...args.slice(0, 8), 21000000000000000000n, ...args.slice(9)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n }), /escrow/);
});


test('accepts a fresh miner-signed offer only when its miner, model and enclave match the preflight route', () => {
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const modelHash = bytes(1), measuredRoot = bytes(2), decodePolicyHash = bytes(3), enclaveKey = bytes(4), agentKey = bytes(5);
  const signature = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
  const miner = '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC';
  const minerBytes = bytes(6);
  const state = {
    miner, pair: { publicKey: minerBytes }, catalogMinEscrowFlop: '0.4',
    identity: { modelHash, measuredRoot, decodePolicyHash, precision: 16 },
    selectedOffer: { offer: { miner: minerBytes, nonce: 777n, modelHash, precision: 16, enclaveKey } },
    report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { nonce: '777', enclave_matches_v2_proof: true } },
  };
  const freshOffer = { miner: minerBytes, model_hash: modelHash, precision: 16, enclave_key: enclaveKey,
    sla: { max_turns: 1024, max_duration: 1800n, reattest_every: 1 }, nonce: 999n, min_escrow: 400000000000000000n, forward: null };
  const args = [freshOffer, signature, measuredRoot, decodePolicyHash, agentKey, 410000000000000000n, signature, 'Standard'];
  const accepted = assertOfferOpenMatchesVerifiedRoute({ args, state, minChannelPlanck: 400000000000000000n, maxEscrow: 20000000000000000000n });
  assert.equal(accepted.nonce, '999', 'fresh signed offer nonce may differ from the listing nonce');
  assert.equal(accepted.escrow, 410000000000000000n);
  assert.equal(accepted.signedMinEscrow, 400000000000000000n);
  const sixSecondBlockOffer = { ...freshOffer, sla: { max_turns: 3, max_duration: 45n, reattest_every: 1 } };
  assert.doesNotThrow(() => assertOfferOpenMatchesVerifiedRoute({
    args: [sixSecondBlockOffer, ...args.slice(1)], state, minChannelPlanck: 1n,
    maxEscrow: 20000000000000000000n, minTurns: 3, turnTimeoutSeconds: 90, blockMs: 6000n,
  }), 'three 90-second turns require 45 six-second blocks');
  assert.throws(() => assertOfferOpenMatchesVerifiedRoute({
    args: [{ ...sixSecondBlockOffer, sla: { ...sixSecondBlockOffer.sla, max_duration: 44n } }, ...args.slice(1)],
    state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n,
    minTurns: 3, turnTimeoutSeconds: 90, blockMs: 6000n,
  }), /SLA cannot support/);
  assert.throws(() => assertOfferOpenMatchesVerifiedRoute({ args: [{ ...freshOffer, sla: { ...freshOffer.sla, max_turns: 16 } }, ...args.slice(1)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n, minTurns: 17 }), /17-turn workflow/);
  const adaptiveOffer = { ...freshOffer, sla: { max_turns: 13, max_duration: 1160n, reattest_every: 1 } };
  assert.equal(assertOfferOpenMatchesVerifiedRoute({ args: [adaptiveOffer, ...args.slice(1)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n, minTurns: 13, turnTimeoutSeconds: 80 }).nonce, '999', '13 turns at 80 seconds must fit a 1,160-second signed SLA');
  assert.throws(() => assertOfferOpenMatchesVerifiedRoute({ args: [{ ...freshOffer, enclave_key: bytes(9) }, ...args.slice(1)], state, minChannelPlanck: 1n, maxEscrow: 20000000000000000000n }), /enclave key/);
});


test('fresh offers are selected by verified identity and turn limit, not the preflight nonce', () => {
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const minerBytes = bytes(6), modelHash = bytes(1), enclaveKey = bytes(4);
  const state = { miner: '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC', pair: { publicKey: minerBytes },
    identity: { modelHash, measuredRoot: bytes(2), decodePolicyHash: bytes(3), precision: 16 }, selectedOffer: { offer: { enclaveKey } }, report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { enclave_matches_v2_proof: true } } };
  const fresh = { miner: minerBytes, nonce: 999n, modelHash, precision: 16, enclaveKey, maxTurns: 3 };
  assert.equal(matchesVerifiedOfferIdentity(fresh, state), true);
  assert.equal(matchesVerifiedOfferIdentity({ ...fresh, nonce: 1000n, maxTurns: 2 }, state), true);
  assert.equal(matchesVerifiedOfferIdentity({ ...fresh, nonce: 1000n, maxTurns: 2 }, state, { minTurns: 3 }), false);
  assert.equal(matchesVerifiedOfferIdentity({ ...fresh, modelHash: bytes(20) }, state), false);
  assert.equal(matchesVerifiedOfferIdentity({ ...fresh, enclaveKey: bytes(30) }, state), false);
  assert.equal(matchesVerifiedOfferIdentity({ ...fresh, miner: bytes(40) }, state), false);
});


test('reuses the preflight-fetched signed offer only while its identity, expiry, nonce and SLA remain valid', () => {
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const minerBytes = bytes(6), modelHash = bytes(1), enclaveKey = bytes(4);
  const state = { miner: '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC', pair: { publicKey: minerBytes },
    identity: { modelHash, measuredRoot: bytes(2), decodePolicyHash: bytes(3), precision: 16 },
    selectedOffer: { offer: { enclaveKey } },
    report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { enclave_matches_v2_proof: true } } };
  const signedOffer = { offer: { miner: minerBytes, modelHash, precision: 16, enclaveKey, maxTurns: 3,
    maxDuration: 240n, expiry: 1000n, minEscrow: 10n, nonce: 900n } };
  const base = { signedOffer, state, finalizedBlock: 900n, nonceUsed: false, blockMs: 5000n, maxEscrow: 100n, minTurns: 3 };
  assert.equal(prefetchedOfferCanBeReused(base), true);
  assert.equal(prefetchedOfferCanBeReused({ ...base, nonceUsed: true }), true, 'used-nonce metadata no longer vetoes a signed offer');
  assert.equal(prefetchedOfferCanBeReused({ ...base, finalizedBlock: 996n }), false);
  assert.equal(prefetchedOfferCanBeReused({ ...base, maxEscrow: 5n }), false);
  assert.equal(prefetchedOfferCanBeReused({ ...base, signedOffer: { offer: { ...signedOffer.offer, maxTurns: 2 } } }), false);
  assert.equal(prefetchedOfferCanBeReused({ ...base, minTurns: 17 }), false, 'a 3-turn offer cannot be reused for a 17-turn run');
});


test('temperature fallback is limited to explicit decode-policy or temperature rejection', () => {
  assert.equal(isDecodeTempError(new Error('HTTP 400: bad request')), false);
  assert.equal(isDecodeTempError(new Error('HTTP 503: service unavailable')), false);
  assert.equal(isDecodeTempError(new Error('HTTP 400: temperature 0.1 conflicts with the pinned decode policy (serves 0.7)')), true);
  assert.equal(isDecodeTempError(new Error('invalid or unsupported temperature value')), true);
  assert.equal(isDecodeTempError(new Error('decode policy mismatch for temperature')), true);
});

test('long-session workflow continues beyond the original 17 phases without a hard stop', () => {
  const prompt = 'Design a reliable autonomous inference marketplace';
  const outputs = [];
  let previousLength = 0;
  for (let step = 1; step <= 19; step += 1) {
    const messages = buildLongSessionMessages(prompt, outputs, step, 19);
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[1].role, 'user');
    assert.equal(messages[1].content, prompt);
    assert.ok(messages.length > previousLength || step === 1);
    assert.equal(messages.filter(message => message.role === 'assistant').length, step - 1);
    for (let i = 0; i < outputs.length; i += 1) assert.ok(messages.some(message => message.role === 'assistant' && message.content === outputs[i]));
    assert.match(messages.at(-1).content, new RegExp(`turn ${step} of 19`, 'i'));
    outputs.push(`verified result from turn ${step}`);
    previousLength = messages.length;
  }
  assert.equal(outputs.length, 19);
});

test('multi-turn workflow rejects missing or empty prior assistant results instead of fabricating context', () => {
  assert.throws(() => buildLongSessionMessages('task', [''], 2, 17), /non-empty/);
  assert.throws(() => buildLongSessionMessages('task', [], 2, 17), /history/);
  assert.throws(() => buildLongSessionMessages('task', [], 18, 17), /step/);
});


test('LongSession accepts the protocol turn ceiling; the signed SLA determines the executable count', () => {
  assert.equal(LONG_SESSION_TARGET_TURNS, 1024);
  assert.equal(LONG_SESSION_TURN_TIMEOUT_SECONDS, 90);
  
  assert.deepEqual(validateLongSessionPlan(), { maxTurns: 1024, maxTokens: 512, turnTimeoutSeconds: 90 });
  assert.equal(validateLongSessionPlan({ maxTurns: 1024, turnTimeoutSeconds: 120 }).maxTurns, 1024);
  assert.equal(validateLongSessionPlan({ maxTurns: 1 }).maxTurns, 1);
  assert.throws(() => validateLongSessionPlan({ maxTurns: 1025 }), /between 1 and 1024/);
  assert.throws(() => validateLongSessionPlan({ maxTurns: 1024, turnTimeoutSeconds: 121 }), /15-120 seconds/);
});


test('request IDs are unique per session run but stable for replay within the same run', () => {
  const taskHash = 'ab'.repeat(32);
  const runA = '12345678-1234-4234-8234-123456789abc';
  const runB = '22345678-1234-4234-8234-123456789abc';
  assert.equal(longSessionRequestId(taskHash, runA, 4), longSessionRequestId(taskHash, runA, 4));
  assert.notEqual(longSessionRequestId(taskHash, runA, 4), longSessionRequestId(taskHash, runB, 4));
  assert.equal(longSessionRequestId(taskHash, runA, 1024).endsWith('step-1024'), true);
  assert.throws(() => longSessionRequestId(taskHash, runA, 1025), /identity/);
});

test('LongSession refreshes a live write RPC and separate read RPC before meter verification', async () => {
  const disconnected = [];
  const oldApi = { disconnect: async () => disconnected.push('old') };
  const writeApi = {
    rpc: { chain: { getFinalizedHead: async () => '0xfinal', getHeader: async () => ({ number: { toString: () => '1234' } }) } },
    at: async () => ({ query: { timestamp: { now: async () => ({ toString: () => String(Date.now()) }) } } }),
    query: {
      system: { account: async () => ({ data: { free: { toString: () => '9000000000000000000' }, reserved: { toString: () => '1000000000000000000' } } }) },
      assets: { account: async () => ({ isSome: true, unwrap: () => ({ balance: { toString: () => '1230000000000000000' } }) }) },
    },
    disconnect: async () => disconnected.push('write'),
  };
  const readApi = { disconnect: async () => disconnected.push('read') };
  const calls = [];
  const sdkModule = { connectFlopApi: async (url, rpc, options) => { calls.push({ url, rpc, options }); return url.startsWith('wss:') ? writeApi : readApi; } };
  const state = { api: oldApi, pair: { address: '5Agent' }, identity: { modelHash: '0xmodel' }, report: {} };
  const result = await refreshLongSessionChainState({
    state, sdkModule, model: 'qwen/qwen3-14b', computeChannel: {}, u8aToHex: value => value,
    readRpc: 'https://read.test', writeRpc: 'wss://write.test',
    loadMeter: async ({ api, modelHash }) => { assert.equal(api, readApi); assert.equal(modelHash, '0xmodel'); return { archHash: '0xarch' }; },
  });
  assert.equal(result.api, writeApi);
  assert.equal(result.meter.archHash, '0xarch');
  assert.equal(state.api, writeApi);
  assert.equal(state.finalizedBlock, 1234n);
  assert.equal(state.voucherBalance, 1230000000000000000n);
  assert.equal(state.report.free_balance_flop, '9');
  assert.equal(state.report.reserved_balance_flop, '1');
  assert.equal(state.report.agent_voucher_balance_flop, '1.23');
  assert.deepEqual(calls.map(call => call.url), ['wss://write.test', 'https://read.test']);
  assert.deepEqual(disconnected.sort(), ['old', 'read']);
});

test('LongSession RPC refresh fails closed before spend when fresh meter verification fails', async () => {
  const disconnected = [];
  const oldApi = { disconnect: async () => disconnected.push('old') };
  const writeApi = {
    rpc: { chain: { getFinalizedHead: async () => '0xfinal', getHeader: async () => ({ number: { toString: () => '1234' } }) } },
    at: async () => ({ query: { timestamp: { now: async () => ({ toString: () => String(Date.now()) }) } } }),
    query: {
      system: { account: async () => ({ data: { free: { toString: () => '1' }, reserved: { toString: () => '0' } } }) },
      assets: { account: async () => ({ isSome: false }) },
    },
    disconnect: async () => disconnected.push('write'),
  };
  const readApi = { disconnect: async () => disconnected.push('read') };
  const state = { api: oldApi, pair: { address: '5Agent' }, identity: { modelHash: '0xmodel' }, report: {} };
  await assert.rejects(() => refreshLongSessionChainState({
    state,
    sdkModule: { connectFlopApi: async url => url.startsWith('wss:') ? writeApi : readApi },
    model: 'qwen/qwen3-14b', computeChannel: {}, u8aToHex: value => value,
    loadMeter: async () => { throw new Error('meter mismatch'); },
  }), /PRE_SUBMIT: fresh Testnet RPC\/model-meter verification failed/);
  assert.equal(state.api, oldApi);
  assert.deepEqual(disconnected.sort(), ['old', 'read', 'write']);
});


test('LongSession does not hang when the preflight RPC has already idle-disconnected', async () => {
  const writeApi = {
    rpc: { chain: { getFinalizedHead: async () => '0xfinal', getHeader: async () => ({ number: { toString: () => '1234' } }) } },
    at: async () => ({ query: { timestamp: { now: async () => ({ toString: () => String(Date.now()) }) } } }),
    query: {
      system: { account: async () => ({ data: { free: { toString: () => '9000000000000000000' }, reserved: { toString: () => '0' } } }) },
      assets: { account: async () => ({ isSome: false }) },
    },
    disconnect: async () => {},
  };
  const readApi = { disconnect: async () => {} };
  const state = { api: { disconnect: () => new Promise(() => {}) }, pair: { address: '5Agent' }, identity: { modelHash: '0xmodel' }, report: {} };
  const result = await refreshLongSessionChainState({
    state, sdkModule: { connectFlopApi: async url => url.startsWith('wss:') ? writeApi : readApi },
    model: 'qwen/qwen3-14b', computeChannel: {}, u8aToHex: value => value,
    loadMeter: async () => ({ archHash: '0xarch' }), disconnectTimeoutMs: 20,
  });
  assert.equal(result.api, writeApi);
  assert.equal(state.api, writeApi);
});

test('LongSession offer selection does not query or filter used offer nonces', async () => {
  const offers = [
    { offer: { nonce: 71n }, minerSignature: new Uint8Array([1]) },
    { offer: { nonce: 72n }, minerSignature: new Uint8Array([2]) },
  ];
  const result = await filterUnusedSignedOffers(offers, {
    runtime: { offerNonceUsed: async () => { throw new Error('must not query usedOfferNonces'); } },
    miner: '5Miner',
    matchesOffer: () => true,
  });
  assert.deepEqual(result, offers);
});

test('LongSession turn wrapper does not retry or gate an OfferNonceUsed response', async () => {
  let attempts = 0;
  await assert.rejects(() => turnWithOfferNonceRetry({
    turn: async () => { attempts += 1; throw new Error('OfferNonceUsed'); },
  }), /OfferNonceUsed/);
  assert.equal(attempts, 1);
});

test('journal accounting separates gross reserved escrow, net budget debit and finalized network fees', () => {
  const summary = summarizeJournalAccounting({
    grossDebit: 450000000000000000n,
    debit: 0n,
    entries: [{ amount: '450000000000000000', finalizedFee: { actualFee: '464887311545442293', retainedDust: '0' } }],
  });
  assert.deepEqual(summary, {
    grossDebitFlop: '0.45',
    netBudgetDebitFlop: '0',
    finalizedNetworkFeesFlop: '0.464887311545442293',
  });
});

test('orphaned open zero-compute channel is selected only when wallet, model, miner and verified endpoint all match', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-resume-'));
  const channelId = `0x${'ef'.repeat(32)}`;
  const miner = '5Miner';
  const wallet = '5Agent';
  const escrow = '460000000000000000';
  const bytes = new Uint8Array([1, 2, 3]);
  const rawChannel = {
    state: { type: 'Open' }, agent: { toString: () => wallet }, miner: { toString: () => miner },
    modelHash: bytes, lockedComputeConsumed: { toString: () => '0' }, transcriptRef: { isNone: true },
    sla: { maxTurns: { toString: () => '1024' } }, escrow: { toString: () => escrow },
  };
  const record = { channel: channelId, miner, escrow, sessionSeed: `0x${'11'.repeat(32)}`, state: 'orphaned', turns: 0, endBlock: '2000' };
  const oldChannelId = `0x${'aa'.repeat(32)}`;
  const oldRecord = { ...record, channel: oldChannelId, miner: '5OldMiner', escrow: '680000000000000000' };
  const oldRawChannel = { ...rawChannel, miner: { toString: () => '5OldMiner' }, escrow: { toString: () => '680000000000000000' }, sla: { maxTurns: { toString: () => '3' } } };
  fs.writeFileSync(path.join(reportDir, 'direct-testnet-100.json'), JSON.stringify({ channel_id: channelId, miner, endpoint: 'https://m62.flopmesh.com', model: 'qwen/qwen3-14b' }));
  const journalSnapshot = { channels: [oldRecord, record], entries: [{ kind: 'open', status: 'succeeded', channel: oldChannelId }, { kind: 'open', status: 'succeeded', channel: channelId }], requests: {} };
  const state = { pair: { address: wallet }, miner, endpoint: 'https://m62.flopmesh.com', identity: { modelHash: bytes } };
  const api = { rpc: { chain: { getFinalizedHead: async () => '0xhead', getHeader: async () => ({ number: { toString: () => '1000' } }) } }, query: { computeChannel: { channels: async id => ({ isSome: true, unwrap: () => id === oldChannelId ? oldRawChannel : rawChannel }) } } };
  const candidate = await findOrphanedOpenChannelCandidate({ journalSnapshot, api, state, reportDir, model: 'qwen/qwen3-14b', maxTurns: 17 });
  assert.equal(candidate.record, record);
  assert.equal(candidate.report.endpoint, state.endpoint);
  await assert.rejects(() => findOrphanedOpenChannelCandidate({ journalSnapshot, api, state: { ...state, endpoint: 'https://m13.flopmesh.com' }, reportDir, model: 'qwen/qwen3-14b', maxTurns: 17 }), /refusing to lock additional escrow/);
  const ignoredCandidate = await findOrphanedOpenChannelCandidate({ journalSnapshot, api, state: { ...state, miner: '5NewMiner' }, reportDir, model: 'qwen/qwen3-14b', maxTurns: 17, ignoredOpenChannelIds: [channelId] });
  assert.equal(ignoredCandidate, null);
  fs.rmSync(reportDir, { recursive: true, force: true });
});

test('adopts an orphaned open channel using its original session seed without opening another channel', async () => {
  const channelId = `0x${'fa'.repeat(32)}`;
  const miner = '5Miner';
  const wallet = '5Agent';
  const agentKey = new Uint8Array([1, 2]);
  const enclaveKey = new Uint8Array([3, 4]);
  const modelHash = new Uint8Array([5, 6]);
  const measuredRoot = new Uint8Array([7, 8]);
  const decodePolicyHash = new Uint8Array([9, 10]);
  const escrow = 460000000000000000n;
  const record = { channel: channelId, miner, escrow: escrow.toString(), sessionSeed: `0x${'11'.repeat(32)}`, state: 'orphaned', turns: 0 };
  const opened = { state: 'Open', agent: wallet, miner, agentKey, enclaveKey, modelHash, measuredRoot, decodePolicyHash, precision: 'BF16', escrow, lockedComputeConsumed: 0n, transcriptRef: null, maxTurns: 1024, openedAt: 1000n, maxDuration: 1800n, pricePerGn: 5n };
  const state = { pair: { address: wallet }, miner, endpoint: 'https://m62.flopmesh.com', selectedOffer: { offer: { enclaveKey } }, identity: { modelHash, measuredRoot, decodePolicyHash, precision: 2 } };
  const key = { publicKey: agentKey };
  const channelSession = { turnsVerified: () => 0, aggregateGn: () => 0n };
  const computeChannel = {
    SessionKey: { fromSeed: () => key },
    ChannelSession: { fromOpenChannel: args => { assert.equal(args.agentKey, key); return channelSession; } },
  };
  const calls = [];
  const runtime = {
    channel: async id => { calls.push(['channel', id]); return { channel: opened }; },
    finalizedBlock: async () => 1100n,
    infoProof: async () => ({ minerAddress: miner, enclaveKey, maxUnackedGn: 100n }),
    connect: async (id, receivedKey, info, onFrame) => { calls.push(['connect', id, receivedKey, info, typeof onFrame]); return { transport: true }; },
    basePerTurn: 2n,
  };
  const longSession = { chain: { chain: true }, frame: () => {}, windowBlocks: 100n, live: null };
  const journal = { putChannel: async next => { Object.assign(record, next); } };
  const result = await adoptOrphanedOpenChannel({
    candidate: { record }, longSession, journal, runtime, computeChannel, state,
    modelIdentity: { registryModel: 'qwen/qwen3-14b' }, hexToU8a: () => new Uint8Array([11]), maxTurns: 17,
  });
  assert.equal(result.channelId, channelId);
  assert.equal(result.escrowFlop, '0.46');
  assert.equal(longSession.live.session, channelSession);
  assert.equal(longSession.live.escrow, escrow);
  assert.equal(longSession.live.record.state, 'open');
  assert.equal(record.note.includes('zero compute'), true);
  assert.equal(calls.filter(call => call[0] === 'connect').length, 1);
});

test('precision matching normalizes the on-chain BF16 enum to the registry precision code', () => {
  assert.equal(precisionMatches('BF16', 2), true);
  assert.equal(precisionMatches('BFLOAT16', '2'), true);
  assert.equal(precisionMatches('FP8', 2), false);
});


test('recovery mode refuses to open a second channel when the expected orphan is not safely identified', () => {
  const id = `0x${'ab'.repeat(32)}`;
  assert.equal(assertExpectedOrphanChannel({ channelId: id }, id), true);
  assert.equal(assertExpectedOrphanChannel(null, ''), true);
  assert.throws(() => assertExpectedOrphanChannel(null, id), /refusing to open another channel/);
  assert.throws(() => assertExpectedOrphanChannel({ channelId: `0x${'cd'.repeat(32)}` }, id), /refusing to open another channel/);
});


test('accepts signed SLA durations above 3600 blocks without an arbitrary ceiling', () => {
  
  const bytes = seed => Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 255);
  const minerBytes = bytes(6), modelHash = bytes(1), enclaveKey = bytes(4);
  const state = { miner: '5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC', pair: { publicKey: minerBytes },
    identity: { modelHash, measuredRoot: bytes(2), decodePolicyHash: bytes(3), precision: 16 },
    selectedOffer: { offer: { enclaveKey } },
    report: { endpoint_proof_v2: 'VERIFIED', live_session_offer_probe: 'HTTP 200', selected_offer: { enclave_matches_v2_proof: true } } };
  const signedOffer = { offer: { miner: minerBytes, modelHash, precision: 16, enclaveKey, maxTurns: 17,
    maxDuration: 7200n, expiry: 5000n, minEscrow: 10n, nonce: 901n } };
  assert.equal(prefetchedOfferCanBeReused({ signedOffer, state, finalizedBlock: 900n, nonceUsed: false,
    blockMs: 1000n, minWindowSeconds: 1020, maxEscrow: 100n, minTurns: 17 }), true);
});


test('orphan recovery merges previous-day channel evidence without charging its debit to today', () => {
  const channelId = `0x${'ab'.repeat(32)}`;
  const current = { channels: [], entries: [], requests: {}, debit: 0n };
  const previous = { channels: [{ channel: channelId, state: 'orphaned', turns: 0 }],
    entries: [{ kind: 'open', status: 'succeeded', channel: channelId }],
    requests: { [channelId]: { channel: channelId } }, debit: 990000000000000000n };
  const merged = mergeOrphanJournalSnapshots(current, [previous]);
  assert.equal(merged.channels[0].channel, channelId);
  assert.equal(merged.entries[0].status, 'succeeded');
  assert.equal(merged.requests[channelId].channel, channelId);
  assert.equal(merged.debit, 0n, 'previous-day debit must not reduce the current-day spend budget');
});


test('loads only recent prior-day spend journals for the same owner and Testnet genesis', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-prior-journals-'));
  const genesis = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
  const write = (day, name, owner, chain = genesis) => {
    const dir = path.join(root, day); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify({ version: 1, genesis: chain, owner, channels: [{ channel: day }], entries: [], requests: {} }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  };
  write('2026-12-19', 'spend-a.json', '5Agent');
  write('2026-12-18', 'spend-b.json', '5Agent');
  write('2026-12-17', 'spend-c.json', '5Agent');
  write('2026-12-19', 'spend-wrong-owner.json', '5Other');
  write('2026-12-19', 'spend-wrong-genesis.json', '5Agent', `0x${'aa'.repeat(32)}`);
  write('2026-12-20', 'spend-today.json', '5Agent');
  const snapshots = loadRecentPriorJournalSnapshots(root, new Date('2026-12-20T06:00:00.000Z'), '5Agent');
  assert.deepEqual(snapshots.map(x => x.channels[0].channel).sort(), ['2026-12-18', '2026-12-19']);
  fs.rmSync(root, { recursive: true, force: true });
});


test('expired orphan channels are not selected for reattachment', () => {
  assert.equal(orphanChannelHasTimeRemaining({ endBlock: '1642564' }, 1681335n), false);
  assert.equal(orphanChannelHasTimeRemaining({ endBlock: '1682000' }, 1681335n), true);
  assert.equal(orphanChannelHasTimeRemaining({ endBlock: 'invalid' }, 1681335n), false);
});




test('initial LongSession.open does not retry or gate on offer nonce errors', async () => {
  let opens = 0;
  await assert.rejects(() => openWithOfferNonceRetry({
    open: async () => { opens += 1; throw new Error('OfferNonceUsed'); },
    refreshOffers: async () => { throw new Error('must not refresh based on nonce'); },
  }), /OfferNonceUsed/);
  assert.equal(opens, 1);
});

test('normalizes only the explicit pre-vLLM-lock queue HTTP 500 into a safe pre-serve refusal', async () => {
  const body = JSON.stringify({ error: 'AbortError: Pre-lock queue deadline exceeded before vLLM lock' });
  const awareFetch = createPreLockQueueAwareFetch(async () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } }));
  const response = await awareFetch('https://m58.flopmesh.com/session/turn', { method: 'POST' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'AbortError: Pre-lock queue deadline exceeded before vLLM lock' });
});

test('does not reclassify unrelated 500s or non-turn endpoints', async () => {
  const body = JSON.stringify({ error: 'AbortError: Pre-lock queue deadline exceeded before vLLM lock' });
  const awareFetch = createPreLockQueueAwareFetch(async () => new Response(body, { status: 500 }));
  assert.equal((await awareFetch('https://m58.flopmesh.com/session/close', { method: 'POST' })).status, 500);
  const unrelated = createPreLockQueueAwareFetch(async () => new Response(JSON.stringify({ error: 'backend crashed' }), { status: 500 }));
  assert.equal((await unrelated('https://m58.flopmesh.com/session/turn', { method: 'POST' })).status, 500);
});

test('recognizes the explicit queue refusal and retries only safe pre-lock rejections', async () => {
  const refusal = Object.assign(new Error('miner rejected the turn before serving it (HTTP 400): AbortError: Pre-lock queue deadline exceeded before vLLM lock'), { name: 'MinerTurnRejectedError', status: 400, reason: 'AbortError: Pre-lock queue deadline exceeded before vLLM lock' });
  assert.equal(isPreLockQueueRefusal(refusal), true);
  assert.equal(isPreLockQueueRefusal(new Error('Pre-lock queue deadline exceeded before vLLM lock')), false);
  let calls = 0; let waits = 0;
  const result = await withPreLockQueueRetries(async () => { calls += 1; if (calls < 3) throw refusal; return 'receipt'; }, { maxRetries: 2, delayMs: 5000, sleep: async ms => { assert.equal(ms, 5000); waits += 1; } });
  assert.equal(result, 'receipt'); assert.equal(calls, 3); assert.equal(waits, 2);
});
