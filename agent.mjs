import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = 'https://api.flop.network';
const KEY_FILE = '/root/.flop/devnet-gateway-key';
const REPORT_DIR = '/opt/flop-agent/reports';
const MAX_TOKENS = 64;

function fail(message) { throw new Error(message); }
function readKey() {
  if (!fs.existsSync(KEY_FILE)) fail(`Gateway credential missing: ${KEY_FILE}`);
  const stat = fs.statSync(KEY_FILE);
  if ((stat.mode & 0o777) !== 0o600) fail('Gateway credential permissions must be 600.');
  const key = fs.readFileSync(KEY_FILE, 'utf8').trim();
  if (!key.startsWith('flop_')) fail('Gateway credential has an unexpected format.');
  return key;
}
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}
async function checkReadiness(key, model) {
  const me = await request(`${BASE}/v1/keys/me`, { headers: { Authorization: `Bearer ${key}` } });
  if (!me.response.ok) fail(`Credential check failed (HTTP ${me.response.status}): ${me.body?.error ?? me.body?.message ?? 'unknown'}`);
  const quota = Number(me.body?.remaining_quota);
  if (!Number.isFinite(quota) || quota <= 0) fail('Gateway allowance is empty or unavailable. No inference was submitted.');
  if (me.body?.expires_at && Number(me.body.expires_at) <= Date.now()) fail('Gateway credential is expired. No inference was submitted.');

  const catalog = await request(`${BASE}/v1/models`);
  if (!catalog.response.ok) fail(`Live model catalog unavailable (HTTP ${catalog.response.status}). No inference was submitted.`);
  const models = Array.isArray(catalog.body?.data) ? catalog.body.data : [];
  const selected = models.find(item => item.id?.toLowerCase() === model.toLowerCase());
  if (!selected) fail(`Model is not currently advertised as live: ${model}. No inference was submitted.`);

  const allowlist = Array.isArray(me.body?.model_allowlist) ? me.body.model_allowlist : [];
  const registryModel = selected?.['x-flop']?.registry_model;
  if (allowlist.length === 0) {
    fail('Credential has no explicit model_allowlist. Refusing inference. No inference was submitted.');
  }
  const allowedByCredential = allowlist.some(item =>
    typeof item === 'string' &&
    (item.toLowerCase() === model.toLowerCase() ||
     (typeof registryModel === 'string' && item.toLowerCase() === registryModel.toLowerCase()))
  );
  if (!allowedByCredential) {
    fail(`Model is outside this credential's model_allowlist: ${model}. Allowed models: ${allowlist.join(', ')}. No inference was submitted.`);
  }

  const scoped = me.body?.scope?.models;
  if (Array.isArray(scoped) && scoped.length) {
    const allowed = scoped.some(item => {
      const value = typeof item === 'string' ? item : item.requested_slug ?? item.model ?? item.id;
      return typeof value === 'string' &&
        (value.toLowerCase() === model.toLowerCase() ||
         (typeof registryModel === 'string' && value.toLowerCase() === registryModel.toLowerCase()));
    });
    if (!allowed) fail(`Model is outside this credential's scope: ${model}. No inference was submitted.`);
  }

  const health = await request(`${BASE}/health`);
  if (!health.response.ok || health.body?.status !== 'ok') {
    const backing = health.body?.dependencies?.backing_service;
    const reason = backing?.error ?? health.body?.status ?? 'unknown';
    fail(`Gateway health is not ready (HTTP ${health.response.status}; backing_service: ${reason}). No inference was submitted.`);
  }

  return { quota, expires_at: me.body?.expires_at ?? null, selected, model_allowlist: allowlist };
}
async function waitForReceipt(key, requestId) {
  const url = `${BASE}/v1/keys/me/receipts/${encodeURIComponent(requestId)}`;
  const deadline = Date.now() + 10 * 60 * 1000;
  let last = null;
  while (Date.now() < deadline) {
    const result = await request(url, { headers: { Authorization: `Bearer ${key}` } });
    if (result.response.ok) {
      last = result.body;
      if (['settled', 'released'].includes(last?.state)) return last;
    } else if ([400, 401, 403, 404].includes(result.response.status)) {
      return { state: 'unverified', http: result.response.status, error: result.body?.error ?? result.body?.message ?? null };
    }
    await sleep(15000);
  }
  return last ? { ...last, observation: 'poll_timeout_pending' } : { state: 'not_observed', observation: 'poll_timeout' };
}
async function main() {
  const [command, model, ...promptParts] = process.argv.slice(2);
  if (command === '--help' || command === 'help' || !command) {
    console.log('FLOP agent: Devnet Gateway + direct Testnet miner route');
    console.log('Devnet status: node agent.mjs status');
    console.log('Devnet request: node agent.mjs ask <exact-live-model-id> "prompt"');
    console.log('Testnet direct preflight: node agent.mjs direct-status [model] [--max-escrow FLOP]');
    console.log('Testnet direct request (scoring active from block 448897): node agent.mjs direct-ask <model> "prompt" --confirm-escrow 5 --max-open-fee <FLOP> --confirm-chain-fees');
    console.log('Miner discovery combines the official mailbox, FLOPScan registry/reliability cache and FLOPMesh endpoint ads. Paid routes never auto-retry; every settlement and Agent voucher delta is verified on-chain.');
    return;
  }
  if (command === 'direct-status') {
    const { runDirectTestnetCli } = await import('./direct-testnet.mjs');
    try {
      await runDirectTestnetCli(['preflight', ...(model ? [model] : []), ...promptParts]);
    } catch (error) {
      console.error('DIRECT TESTNET PREFLIGHT STOP:', error.message);
      process.exitCode = 1;
    }
    // Preflight is read-only. Polkadot WsProvider.close() can leave its keepalive
    // interval alive when the peer never completes the WebSocket close handshake.
    await new Promise(resolve => process.stdout.write('', resolve));
    process.exit(process.exitCode ?? 0);
  }
  if (command === 'direct-ask') {
    const { runDirectTestnetCli } = await import('./direct-testnet.mjs');
    await runDirectTestnetCli(['ask', ...(model ? [model] : []), ...promptParts]);
    // The completed session and its evidence report are persisted before this point.
    await new Promise(resolve => process.stdout.write('', resolve));
    process.exit(process.exitCode ?? 0);
  }
  const key = readKey();
  if (command === 'status') {
    const health = await request(`${BASE}/health`);
    const me = await request(`${BASE}/v1/keys/me`, { headers: { Authorization: `Bearer ${key}` } });
    const catalog = await request(`${BASE}/v1/models`);
    console.log(JSON.stringify({
      health: { http: health.response.status, status: health.body?.status ?? 'unknown' },
      credential: { http: me.response.status, credential: me.body?.credential, remaining_quota: me.body?.remaining_quota, expires_at: me.body?.expires_at, scope: me.body?.scope ?? null },
      live_models: { http: catalog.response.status, models: (catalog.body?.data ?? []).map(x => ({ id: x.id, name: x.name })) },
    }, null, 2));
    if (!health.response.ok || !me.response.ok || !catalog.response.ok) process.exitCode = 1;
    return;
  }
  if (command !== 'ask') fail('Unknown command. Use --help.');
  if (!model || promptParts.length === 0) fail('Usage: node agent.mjs ask <exact-live-model-id> "prompt"');
  const prompt = promptParts.join(' ').trim();
  if (!prompt) fail('Prompt is empty.');

  const ready = await checkReadiness(key, model);
  const requestId = crypto.randomUUID();
  fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
  const checkpoint = `${REPORT_DIR}/pending-${requestId}.json`;
  fs.writeFileSync(checkpoint, JSON.stringify({
    request_id: requestId, model, created_at: new Date().toISOString(),
    status: 'submitting', max_tokens: MAX_TOKENS,
  }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  let completion;
  try {
    const result = await request(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': requestId,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: MAX_TOKENS,
      }),
    });
    if (!result.response.ok) {
      fs.writeFileSync(checkpoint, JSON.stringify({
        request_id: requestId, model, status: 'submission_rejected',
        http: result.response.status, error: result.body?.error ?? result.body?.message ?? 'unknown',
        observed_at: new Date().toISOString(),
      }, null, 2) + '\n', { mode: 0o600 });
      fail(`Inference request rejected (HTTP ${result.response.status}). No automatic retry was made.`);
    }
    completion = result.body;
  } catch (error) {
    fs.writeFileSync(checkpoint, JSON.stringify({
      request_id: requestId, model, status: 'submission_outcome_unknown',
      note: 'Check this exact request_id in the gateway receipt ledger before any retry.',
      error: error.message, observed_at: new Date().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
    throw error;
  }

  const text = completion?.choices?.[0]?.message?.content ?? '';
  const initialReceipt = completion?.x_flop_receipt ?? completion?.metadata?.flop_receipt ?? null;
  fs.writeFileSync(checkpoint, JSON.stringify({
    request_id: requestId, model, status: 'response_received',
    response_received_at: new Date().toISOString(),
    response_text: text,
    x_flop_receipt: initialReceipt,
    usage: completion?.usage ?? null,
  }, null, 2) + '\n', { mode: 0o600 });

  console.log('MODEL RESPONSE:');
  console.log(text || '[empty response body]');
  console.log('INITIAL RECEIPT:');
  console.log(JSON.stringify(initialReceipt, null, 2));

  console.log('Checking settlement receipt for up to 10 minutes...');
  const receipt = await waitForReceipt(key, requestId);
  const evidence = {
    request_id: requestId,
    model,
    response_text: text,
    initial_receipt: initialReceipt,
    ledger_receipt: receipt,
    initial_quota: ready.quota,
    checked_at: new Date().toISOString(),
  };
  const evidencePath = `${REPORT_DIR}/inference-${requestId}.json`;
  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('FINAL RECEIPT:');
  console.log(JSON.stringify(receipt, null, 2));
  console.log(`Evidence saved: ${evidencePath}`);
  if (!['settled', 'released'].includes(receipt?.state)) {
    console.log('Settlement is not confirmed. Do not submit a replacement request.');
    process.exitCode = 2;
  }
}

main().catch(error => {
  console.error('STOP:', error.message);
  process.exitCode = 1;
});
