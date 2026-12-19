import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateWorstCaseTurnGn, remainingSessionBudget, budgetLimitForJournaledSdk } from '../long-session-metering.mjs';

test('worst-case metering counts the full UTF-8 chat history and reserves a safety margin', () => {
  let measured;
  const envelope = {
    model: 'qwen/qwen3-14b',
    max_tokens: 64,
    messages: [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Привет' },
      { role: 'assistant', content: [{ type: 'text', text: 'Plan' }] },
    ],
  };
  const result = estimateWorstCaseTurnGn({}, envelope, (arch, promptTokens, completionTokens) => {
    measured = { arch, promptTokens, completionTokens };
    return promptTokens + completionTokens;
  });
  const expectedPromptBytes = Buffer.byteLength('System', 'utf8') + Buffer.byteLength('Привет', 'utf8') + Buffer.byteLength('Plan', 'utf8') + 64 * 3 + 64;
  assert.deepEqual(measured, { arch: {}, promptTokens: BigInt(expectedPromptBytes), completionTokens: 64n });
  assert.equal(result, 2n * (BigInt(expectedPromptBytes) + 64n));
});

test('worst-case metering rejects non-text messages and invalid token bounds', () => {
  assert.throws(() => estimateWorstCaseTurnGn({}, {
    model: 'qwen/qwen3-14b', max_tokens: 64,
    messages: [{ role: 'user', content: [{ type: 'image', image_url: 'https://invalid' }] }],
  }, () => 1n), /text-only/);
  assert.throws(() => estimateWorstCaseTurnGn({}, {
    model: 'qwen/qwen3-14b', max_tokens: 0, messages: [{ role: 'user', content: 'x' }],
  }, () => 1n), /max_tokens/);
});

test('daily session budget is bounded by both reported miner spend and journal debit', () => {
  assert.equal(remainingSessionBudget(40n, 7n, 12n), 28n);
  assert.equal(remainingSessionBudget(40n, 35n, 12n), 5n);
  assert.equal(remainingSessionBudget(40n, 45n, 0n), 0n);
});


test('SDK receives an absolute budget limit and deducts the journal debit exactly once', () => {
  const cap = 5_000_000_000_000_000_000n;
  const spent = 0n;
  const journalDebit = 3_140_000_000_000_000_000n;
  const remaining = remainingSessionBudget(cap, spent, journalDebit);
  const sdkLimit = budgetLimitForJournaledSdk(cap, spent, journalDebit);
  assert.equal(remaining, 1_860_000_000_000_000_000n);
  assert.equal(sdkLimit, 5_000_000_000_000_000_000n);
  assert.equal(sdkLimit - journalDebit, remaining);
});
