// Refund an OPEN channel whose SLA window has expired (computeChannel.timeout).
// Usage: node recover-channel.mjs <channelId> [--execute]   (one channel)
//        node recover-channel.mjs --auto                      (channels left open by the autopilot, from its state)
// Without --execute/--auto it only prints the checks (read-only). Secrets are never printed.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { rpcEndpointCandidates } from './rpc-failover.mjs';

const CLI_DIR = process.env.FLOP_CLI_DIR ?? '/root/.local/share/flop-cli/0.11.1';
const WALLET_FILE = '/root/.flop/testnet-wallet-sr25519.json';
const PASSWORD_FILE = '/root/.flop/faucet-password';
const WALLET_ADDRESS = '5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const RPC = process.env.FLOP_TESTNET_WRITE_RPC ?? 'wss://testnet.flop.network';
const RPC_ENDPOINTS = rpcEndpointCandidates(RPC);
const MAX_FEE_FLOP = Number(process.env.FLOP_RECOVER_MAX_FEE ?? '340282366920938463463.374607431768211455');
const STATE_FILE = process.env.FLOP_AUTO_STATE ?? '/root/.flop/direct-auto-state.json';
const MAX_HEAD_AGE_MS = 60_000;

const auto = process.argv.includes('--auto');
const execute = auto || process.argv.includes('--execute');
const EXPLORER_API = 'https://testnet.flopscan.io';
let state = null;
let channelIds = [];
const openFromExplorer = async () => fetch(`${EXPLORER_API}/api/compute-channels?agent=${encodeURIComponent(WALLET_ADDRESS)}`, { signal: AbortSignal.timeout(15000) })
    .then(r => r.ok ? r.json() : null).then(j => (Array.isArray(j?.data) ? j.data : null))
    .then(rows => rows ? rows.filter(r => /open|pending/i.test(String(r?.status ?? r?.state ?? '')) && r?.channelId).map(r => String(r.channelId).toLowerCase()) : null)
    .catch(() => null);
if (auto) {
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { process.exit(0); }
  if (!['manual_reconcile_required', 'running', 'blocked'].includes(state?.status)) process.exit(0);
  const { channelIdsFromState, parseIgnoredOpenChannels } = await import('./direct-testnet-guard.mjs');
  // The autopilot state is not always enough: when a run is killed by its timeout the channel id never
  // reaches the state (seen 2026-12-16, 20 FLOP stuck). Also ask the explorer for this wallet's open channels.
  // Fail closed: if the explorer cannot be read, never conclude that nothing is open.
  const discovered = await openFromExplorer();
  const ignored = new Set(parseIgnoredOpenChannels().map(id => id.toLowerCase()));
  channelIds = [...new Set([...channelIdsFromState(state), ...(discovered ?? [])])]
    .filter(id => !ignored.has(String(id).toLowerCase()));
  if (channelIds.length === 0) {
    // Nothing open per the explorer: release a state frozen on an ambiguous operation so the autopilot resumes.
    if (discovered !== null && state?.status === 'manual_reconcile_required' && state?.failureClass === 'ambiguous_paid_operation') {
      const next = { ...state, status: 'blocked', failureClass: 'channel_recovered', reconciledAt: Date.now(), lastAttemptAt: Date.now() - 3600e3 };
      delete next.retryAt;
      const temp = `${STATE_FILE}.rc-${process.pid}`;
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, STATE_FILE);
      console.log(JSON.stringify({ stateReleased: true, reason: 'no open channel for the wallet' }));
    }
    process.exit(0);
  }
} else {
  channelIds = [process.argv[2]];
}
if (!channelIds.every(id => /^0x[0-9a-f]{64}$/i.test(id ?? ''))) {
  console.error('usage: node recover-channel.mjs <0x channel id> [--execute] | --auto');
  process.exit(2);
}
for (const file of [WALLET_FILE, PASSWORD_FILE]) {
  if ((fs.statSync(file).mode & 0o077) !== 0) throw new Error(`${file} must not be accessible by group/others`);
}

const sdkPkg = path.join(CLI_DIR, 'node_modules/@flop-labs/sdk/package.json');
const req = createRequire(sdkPkg);
const sdkRoot = path.dirname(sdkPkg);
const imp = specifier => import(pathToFileURL(req.resolve(specifier)).href);
const { ApiPromise, WsProvider } = await imp('@polkadot/api');
const { Keyring } = await imp('@polkadot/keyring');
const { cryptoWaitReady } = await imp('@polkadot/util-crypto');
const { ComputeChannelChainClient } = await import(pathToFileURL(path.join(sdkRoot, 'dist/compute-channel/chain.js')).href);
const { FlopChainSubmitter } = await import(pathToFileURL(path.join(sdkRoot, 'dist/compute-channel/flop-submitter.js')).href);

// Bound connection setup: ApiPromise.create can otherwise wait indefinitely for a WS backend
// and hold the shared autopilot lock. Each provider request is also bounded.
const RECOVERY_RPC_CONNECT_TIMEOUT_MS = 12_000;
let api = null;
for (const endpoint of RPC_ENDPOINTS) {
  const provider = new WsProvider(endpoint, 1000, {}, 8_000);
  const createApiPromise = ApiPromise.create({ provider, noInitWarn: true });
  let timer;
  try {
    const candidate = await Promise.race([
      createApiPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('RPC connection setup timed out')), RECOVERY_RPC_CONNECT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (candidate.genesisHash.toHex().toLowerCase() !== GENESIS) {
      await candidate.disconnect().catch(() => {});
      throw new Error(`genesis mismatch from ${endpoint}`);
    }
    const finalizedHash = await candidate.rpc.chain.getFinalizedHead();
    const header = await candidate.rpc.chain.getHeader(finalizedHash);
    const timestamp = Number((await (await candidate.at(finalizedHash)).query.timestamp.now()).toString());
    if (Date.now() - timestamp > MAX_HEAD_AGE_MS) {
      await candidate.disconnect().catch(() => {});
      throw new Error(`stale finalized head from ${endpoint}`);
    }
    api = candidate;
    console.log(JSON.stringify({ rpcConnected: endpoint, finalizedBlock: header.number.toString() }));
    break;
  } catch (error) {
    createApiPromise.catch(() => {});
    await provider.disconnect().catch(() => {});
    console.warn(JSON.stringify({ rpcEndpoint: endpoint, error: error.message, tryingNext: endpoint !== RPC_ENDPOINTS.at(-1) }));
    if (/genesis mismatch/i.test(error.message)) throw error;
  } finally {
    clearTimeout(timer);
  }
}

if (!api) throw new Error('no fresh RPC backend found across configured endpoints; nothing was submitted');

const skip = (channelId, why) => { console.log(JSON.stringify({ channelId, skipped: why })); };
try {
  if (api.genesisHash.toHex().toLowerCase() !== GENESIS) throw new Error('genesis mismatch');
  await cryptoWaitReady();
  const json = JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8'));
  const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(json);
  pair.decodePkcs8(fs.readFileSync(PASSWORD_FILE, 'utf8').trim());
  if (pair.address !== WALLET_ADDRESS || pair.address !== json.address) throw new Error('wallet identity mismatch; refusing to sign');

  // One immutable finalized snapshot for the whole batch avoids repeated head/header round-trips.
  const finalizedHash = await api.rpc.chain.getFinalizedHead();
  const finalizedAt = await api.at(finalizedHash);
  const finalizedBlock = BigInt((await api.rpc.chain.getHeader(finalizedHash)).number.toString());
  const finalizedTimestamp = Number((await finalizedAt.query.timestamp.now()).toString());
  for (const channelId of channelIds) {
    // Every channel check uses the same finalized snapshot; a failed check never submits anything.
    const raw = await finalizedAt.query.computeChannel.channels(channelId);
    if (raw.isNone) { skip(channelId, 'not found at the finalized head'); continue; }
    const decoded = raw.unwrap ? raw.unwrap() : raw;
    const channel = { ...decoded.toJSON(), state: String(decoded.state?.type ?? decoded.toHuman().state) };
    const deadline = BigInt(channel.openedAt) + BigInt(channel.sla.maxDuration);
    console.log(JSON.stringify({ channelId, state: channel.state, agentIsUs: channel.agent === WALLET_ADDRESS, finalizedBlock: finalizedBlock.toString(), deadline: deadline.toString(), expired: finalizedBlock > deadline, escrow: String(channel.escrow) }));
    if (channel.agent !== WALLET_ADDRESS) { skip(channelId, 'not this wallet'); continue; }
    if (channel.state !== 'Open') { skip(channelId, `state ${channel.state}`); continue; }
    if (!(finalizedBlock > deadline)) { skip(channelId, 'SLA window not expired'); continue; }

    // No waiting for a cheap block: idle escrow costs more than the fee difference.
    // An explicit FLOP_RECOVER_MAX_FEE is the absolute cap for every expired channel,
    // including channels expired for over two hours; otherwise use the conservative dynamic cap.
    const escrowFlop = Number(BigInt(channel.escrow) / 10n ** 12n) / 1e6;
    let expiredAgeMs = 0;
    try {
      const deadlineHash = await api.rpc.chain.getBlockHash(Number(deadline));
      const deadlineTs = Number((await (await api.at(deadlineHash)).query.timestamp.now()).toString());
      if (deadlineTs > 0 && finalizedTimestamp > deadlineTs) expiredAgeMs = finalizedTimestamp - deadlineTs;
    } catch { /* unknown age: use the first cap */ }
    const cap = process.env.FLOP_RECOVER_MAX_FEE
      ? MAX_FEE_FLOP
      : (expiredAgeMs > 2 * 3_600_000 ? escrowFlop * 0.5 : Math.min(escrowFlop * 0.25, 5));
    const info = await api.tx.computeChannel.timeout(channelId).paymentInfo(pair);
    const feeFlop = Number(BigInt(info.partialFee.toString()) / 10n ** 12n) / 1e6;
    console.log(JSON.stringify({ estimatedFeeFlop: feeFlop, maxFeeFlop: Number(cap.toFixed(3)), escrowFlop, expiredAgeMinutes: Math.round(expiredAgeMs / 60000), execute }));
    if (feeFlop > cap) { skip(channelId, 'fee above the cap; will retry on the next run'); continue; }
    if (!execute) { console.log('dry run only: pass --execute to submit'); continue; }
    const client = new ComputeChannelChainClient(new FlopChainSubmitter(api, pair, true));
    const result = await client.timeout(channelId);
    console.log(JSON.stringify({ channelId, refunded: String(result.refunded), txHash: result.txHash }));
  }
  // Release a state stuck on an ambiguous paid operation once no open channel is left for the wallet.
  if (auto && state?.status === 'manual_reconcile_required' && state?.failureClass === 'ambiguous_paid_operation') {
    const remaining = await openFromExplorer();
    if (remaining !== null && remaining.length === 0) {
      const next = { ...state, status: 'blocked', failureClass: 'channel_recovered', reconciledAt: Date.now(), lastAttemptAt: Date.now() - 3600e3 };
      delete next.retryAt;
      const temp = `${STATE_FILE}.rc-${process.pid}`;
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, STATE_FILE);
      console.log(JSON.stringify({ stateReleased: true }));
    }
  }
} finally {
  await api.disconnect().catch(() => {});
}
process.exit(process.exitCode ?? 0);
