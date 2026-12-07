import { minerReliabilityScore } from './direct-testnet-guard.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

export function isActiveCalibratedMiner(miner) {
  return miner?.isActive === true && miner?.blacklisted !== true &&
    miner?.calibration?.phase === 'Active' && miner?.calibration?.leaseState === 'active';
}

export function summarizeMarket({ miners = [], reliabilityRows = [], models = [], usageRows = [], endpointAds = [], nowMs = Date.now() }) {
  const minerByAddress = new Map(miners.map(miner => [miner.address, miner]));
  const reliabilityByMiner = new Map(reliabilityRows.map(row => [row.miner, row]));
  const usageByHash = new Map(usageRows.map(row => [row.modelHash, row]));
  const readyAds = endpointAds.filter(ad => ad?.ready === true && ad?.gasPaused !== true);
  const readyAdsByMiner = new Map(readyAds.map(ad => [ad.miner, ad]));
  const paidRecently = miner => miner?.lastJob?.kind === 'paid' && Number(miner.lastJob.at ?? 0) >= nowMs - DAY_MS;
  const activeCalibrated = miners.filter(isActiveCalibratedMiner);
  const available = activeCalibrated.filter(miner => miner.availability === 'available');
  const paidLast24h = available.filter(paidRecently);
  const matchedPaidLast24h = paidLast24h.filter(miner => readyAdsByMiner.has(miner.address));

  const modelSummaries = models.map(model => {
    const modelHash = model.modelHash;
    const servedEntries = model.lifecycle?.served ?? [];
    const servedAddresses = servedEntries.map(entry => typeof entry === 'string' ? entry : entry?.address).filter(Boolean);
    const servedMiners = servedAddresses.map(address => minerByAddress.get(address)).filter(Boolean);
    const servedActive = servedMiners.filter(miner => isActiveCalibratedMiner(miner) && miner.availability === 'available');
    const servedPaid24h = servedActive.filter(paidRecently);
    const modelAds = readyAds.filter(ad => ad.modelHash === modelHash);
    const modelReliability = servedAddresses.map(address => reliabilityByMiner.get(address)).filter(Boolean).map(minerReliabilityScore).filter(score => score >= 0).sort((a, b) => a - b);
    const medianReliability = modelReliability.length
      ? modelReliability[Math.floor(modelReliability.length / 2)]
      : null;
    const usage = usageByHash.get(modelHash) ?? {};
    return {
      name: model.metadata?.name ?? modelHash,
      modelHash,
      lifecycle: model.lifecycle?.weights?.state ?? 'unknown',
      servedMiners: servedAddresses.length,
      activeAvailableServed: servedActive.length,
      paidLast24hServed: servedPaid24h.length,
      readyEndpointAds: modelAds.length,
      paidLast24hWithEndpoint: servedPaid24h.filter(miner => readyAdsByMiner.has(miner.address)).length,
      channels24h: Number(usage.channels ?? 0),
      workGn24h: String(usage.workGn ?? '0'),
      distinctMiners24h: Number(usage.distinctMiners ?? 0),
      distinctAgents24h: Number(usage.distinctAgents ?? 0),
      medianReliabilityScore: medianReliability,
    };
  }).sort((a, b) => b.channels24h - a.channels24h || b.distinctMiners24h - a.distinctMiners24h);

  const topMiners = matchedPaidLast24h.map(miner => {
    const ad = readyAdsByMiner.get(miner.address);
    const reliability = reliabilityByMiner.get(miner.address);
    return {
      miner: miner.address,
      gpu: miner.declaredGpuInventory?.gpus ?? [],
      lastPaidAt: miner.lastJob?.at ?? null,
      lastPaidBlock: miner.lastJob?.blockNumber ?? null,
      workerVersion: miner.workerBuild?.version ?? null,
      reliabilityScore: reliability ? minerReliabilityScore(reliability) : null,
      settledCount: reliability?.settledCount ?? null,
      timeoutCount: reliability?.timeoutCount ?? null,
      endpoint: ad?.endpoint ?? null,
      modelHash: ad?.modelHash ?? null,
      minEscrowFlop: ad?.minEscrowFlop ?? null,
      recommendedEscrowFlop: ad?.recommendedEscrowFlop ?? null,
      freeSlots: ad?.capacity_free_slots ?? null,
      latencyMs: ad?.latencyMs ?? null,
    };
  }).sort((a, b) => (b.reliabilityScore ?? -1) - (a.reliabilityScore ?? -1) || Number(a.minEscrowFlop ?? 999) - Number(b.minEscrowFlop ?? 999)).slice(0, 50);

  return {
    counts: {
      registered: miners.length,
      activeCalibrated: activeCalibrated.length,
      available: available.length,
      paidLast24h: paidLast24h.length,
      readyEndpointAds: readyAds.length,
      availablePaidLast24hWithEndpoint: matchedPaidLast24h.length,
      reliabilityProfiles: reliabilityRows.length,
      models: models.length,
    },
    topModels: modelSummaries.slice(0, 10),
    topMiners,
  };
}
