import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('LongSession refresh uses LongSessionRuntime, not DirectSessionRuntime', async () => {
  const source = await readFile(new URL('../direct-testnet.mjs', import.meta.url), 'utf8');
  assert.match(source, /createLongSessionRuntime/);
  assert.match(source, /await createLongSessionRuntime\(\{/);
  assert.match(source, /longSessionRuntime\.requestOffer\(\)/);
  assert.doesNotMatch(source, /typeof runtime\.requestOffer/);
  assert.match(source, /const MIN_LONG_SESSION_TURNS = process\.env\.FLOP_USE_LONG_SESSION === '1' \? 13 : 1/);
  assert.match(source, /const requiredOfferDurationSeconds = MAX_DURATION_SECONDS/);
});
