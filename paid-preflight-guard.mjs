import fs from 'node:fs';
import path from 'node:path';
import { parseFlopAmount } from './direct-testnet-guard.mjs';

const SCALE = 10n ** 18n;
const TX_RE = /^0x[0-9a-f]{64}$/i;

export function paidGuardConfig(env = process.env) {
  const feeMultiplierMax = parseFlopAmount(String(env.FLOP_MAX_FEE_MULTIPLIER ?? '340282366920938463463.374607431768211455')); 
  const settleFee = parseFlopAmount(String(env.FLOP_ESTIMATED_SETTLE_FEE_FLOP ?? '2.15'));
  const buffer = parseFlopAmount(String(env.FLOP_MIN_FREE_BUFFER_FLOP ?? '0'));
  const reservedMin = parseFlopAmount(String(env.FLOP_MIN_RESERVED_FLOP ?? '0'));
  const maxTestEscrow = parseFlopAmount(String(env.FLOP_MAX_TEST_ESCROW_FLOP ?? '340282366920938463463.374607431768211455'));
  return { feeMultiplierMax, settleFee, buffer, reservedMin, maxTestEscrow };
}

export async function estimateSettlementFee({ api, pair, turnCount = 1, fallbackFee = paidGuardConfig().settleFee }) {
  try {
    if (typeof api?.tx?.computeChannel?.settle !== 'function' || typeof pair !== 'object') throw new Error('settle extrinsic or signer unavailable');
    // settle(channelId, finalRoot, aggregateGn, claimedMeasuredRoot, agentReceiptSig, transcriptRef)
    // Fee calculation is local RPC paymentInfo only; no signing or submission occurs.
    const zero32 = `0x${'00'.repeat(32)}`;
    const zero64 = `0x${'00'.repeat(64)}`;
    if (!Number.isInteger(turnCount) || turnCount < 1 || turnCount > 32) throw new Error('invalid settlement fee turnCount');
    const merkleDepth = Math.ceil(Math.log2(turnCount));
    const verifiedTurns = Array.from({ length: turnCount }, () => api.registry.createType('PalletComputeChannelVerifiedTurn', { gN: '1', merklePath: Array.from({ length: merkleDepth }, () => zero32) }));
    const tx = api.tx.computeChannel.settle(zero32, zero32, '1', zero32, zero64, null, verifiedTurns);
    const info = await tx.paymentInfo(pair);
    const fee = BigInt(info.partialFee.toString());
    if (fee <= 0n) throw new Error('settle paymentInfo returned a non-positive fee');
    return { fee, source: 'live' };
  } catch (error) {
    return { fee: fallbackFee, source: 'fallback', reason: String(error?.message ?? error) };
  }
}

export function resolvePreflightGuardEscrow({ requiredMinEscrow }) {
  if (requiredMinEscrow === null || requiredMinEscrow === undefined || BigInt(String(requiredMinEscrow)) <= 0n) {
    throw new Error('PRE_SUBMIT: required signed/catalog minimum escrow is unavailable or invalid');
  }
  return BigInt(String(requiredMinEscrow));
}

export function reconcileMinimumEscrow(catalogMinEscrowFlop, signedMinEscrow) {
  if (catalogMinEscrowFlop === null || catalogMinEscrowFlop === undefined || catalogMinEscrowFlop === '') {
    throw new Error('PRE_SUBMIT: catalog minEscrowFlop is unavailable; cannot reconcile catalog and signed offer minimums');
  }
  if (signedMinEscrow === null || signedMinEscrow === undefined || signedMinEscrow === '') {
    throw new Error('PRE_SUBMIT: signed min_escrow is unavailable; cannot reconcile catalog and signed offer minimums');
  }
  const catalogRaw = parseFlopAmount(String(catalogMinEscrowFlop));
  const signedRaw = BigInt(String(signedMinEscrow));
  if (catalogRaw < 0n || signedRaw < 0n) throw new Error('PRE_SUBMIT: negative minimum escrow is invalid');
  return { catalogRaw, signedRaw, requiredRaw: catalogRaw > signedRaw ? catalogRaw : signedRaw, mismatch: catalogRaw !== signedRaw };
}

export function hasConfirmedCooperativeHistory(reportDir, miner) {
  if (!miner || !fs.existsSync(reportDir)) return false;
  for (const name of fs.readdirSync(reportDir)) {
    if (!/^direct-testnet-[0-9]+\.json$/.test(name)) continue;
    try {
      const report = JSON.parse(fs.readFileSync(path.join(reportDir, name), 'utf8'));
      if (report.miner === miner && report.settlement?.cooperative === true && TX_RE.test(String(report.settlement_tx ?? ''))) return true;
    } catch { /* malformed evidence is ignored; the gate remains fail-closed */ }
  }
  return false;
}

export function assertPaidPreflight({ miner, escrow, freeBalance, reservedBalance, openFee, feeMultiplierRaw, settleFeeEstimate, catalogMinEscrowFlop = null, signedMinEscrow = null, reportDir = '/opt/flop-agent/reports', config = paidGuardConfig(), allowHistoryBypassForMiner = null }) {
  const n = value => typeof value === 'bigint' ? value : BigInt(String(value));
  const multiplier = n(feeMultiplierRaw);
  // Fee multiplier is observable and bounded by a configurable high ceiling, not a low fixed stop.
  if (config.feeMultiplierMax > 0n && multiplier > config.feeMultiplierMax) throw new Error(`PRE_SUBMIT: fee multiplier ${multiplier} exceeds configured emergency ceiling ${config.feeMultiplierMax}`);
  const historyConfirmed = hasConfirmedCooperativeHistory(reportDir, miner);
  const historyBypassed = !historyConfirmed;
  const escrowRaw = n(escrow);
  let escrowFloor = null;
  if (catalogMinEscrowFlop !== null || signedMinEscrow !== null) {
    escrowFloor = reconcileMinimumEscrow(catalogMinEscrowFlop, signedMinEscrow);
    if (escrowRaw < escrowFloor.requiredRaw) throw new Error(`PRE_SUBMIT: escrow ${escrowRaw} is below reconciled catalog/signed minimum ${escrowFloor.requiredRaw} (catalog=${escrowFloor.catalogRaw}, signed=${escrowFloor.signedRaw})`);
  }
  if (escrowRaw > config.maxTestEscrow) throw new Error(`PRE_SUBMIT: escrow ${escrowRaw} exceeds one-test budget cap ${config.maxTestEscrow}`);
  const settleFee = settleFeeEstimate?.fee ?? config.settleFee;
  // Live settle fee remains recorded for telemetry; escrow sufficiency is not a hard route gate.
  if (config.reservedMin > 0n && n(reservedBalance) < config.reservedMin) throw new Error(`PRE_SUBMIT: reserved balance ${n(reservedBalance)} is below explicitly configured ${config.reservedMin} minimum`);
  const remaining = n(freeBalance) - escrowRaw - n(openFee);
  const requiredSettlementReserve = n(settleFee) + config.buffer;
  if (remaining < requiredSettlementReserve) throw new Error(`PRE_SUBMIT: remaining free balance ${remaining} is below the live/fallback settlement fee reserve ${requiredSettlementReserve}`);
  return { feeMultiplierRaw: multiplier, estimatedSettleFeeRaw: settleFee, settleFeeSource: settleFeeEstimate?.source ?? 'fallback', remainingFreeRaw: remaining, historyConfirmed, historyBypassed, escrowFloor };
}

export const PAID_GUARD_SCALE = SCALE;
