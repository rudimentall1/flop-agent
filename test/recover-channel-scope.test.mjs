import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('regression: openFromExplorer is available to the post-loop auto reconciliation', () => {
  const source = readFileSync(new URL('../recover-channel.mjs', import.meta.url), 'utf8');
  const autoBlock = source.indexOf('if (auto) {');
  const declaration = source.indexOf('const openFromExplorer = async () =>');
  const laterCall = source.indexOf('const remaining = await openFromExplorer();');
  assert.ok(autoBlock >= 0 && declaration >= 0 && laterCall >= 0, 'auto recovery flow must retain its explorer lookup');
  assert.ok(declaration < autoBlock, 'openFromExplorer must be declared outside and before the auto-only block');
  assert.ok(laterCall > autoBlock, 'post-loop reconciliation must be able to call the shared explorer lookup');
});
