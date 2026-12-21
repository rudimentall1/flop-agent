import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../direct-testnet.mjs', import.meta.url), 'utf8');

test('direct preflight bounds SDK RPC connection and avoids nested eight-attempt retry loops', () => {
  const connect = source.slice(source.indexOf('async function connectWithRetry'), source.indexOf('// The load-balanced public RPC may answer'));
  assert.match(connect, /attempt\s*<\s*2/);
  assert.match(connect, /timeoutMs:\s*12_000/);
  assert.doesNotMatch(connect, /attempt\s*<\s*8/);
});

test('finalized account and voucher reads use at most two attempts and one network-head reference', () => {
  const read = source.slice(source.indexOf('async function readConsistentFinalizedState'), source.indexOf('async function connectAndPreflight'));
  assert.match(read, /attempt\s*<\s*2/);
  assert.doesNotMatch(read, /attempt\s*<\s*8/);
  assert.match(read, /const reference = await networkHeadReference\(\);[\s\S]*for \(let attempt/);
  assert.match(read, /Promise\.all\(\[\s*apiAt\.query\.system\.account\(address\),\s*apiAt\.query\.assets\.account\(AGENT_VOUCHER_ASSET_ID, address\)\s*,?\s*\]\);/);
});

[executed on device: Gensyn2.play2go.cloud (bad1f085-4eb4-4f3f-8d36-17d66a56514d)]

Note: you've used 86% of this month's Desktop Commander usage. Visit https://mcp.desktopcommander.app/ to learn more about usage and resets.