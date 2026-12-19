# FLOP Agent — Devnet Gateway + Testnet Direct Miner

This project keeps the existing Devnet Gateway client and adds a separate, fail-closed direct Testnet miner route. It is an agent client, not a GPU miner or validator.

## Current verified state — 2026-12-02

### Direct FLOP Testnet route

- Public Testnet RPC and pinned genesis verified: `wss://testnet.flop.network`, genesis `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`.
- Existing wallet is used: `5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB`. Its encrypted keystore and password remain local, mode `0600`; neither is printed or copied.
- Miner discovery uses the official mailbox as primary and FLOPMesh as fallback: `https://mailbox.testnet.flop.network/api/session-offers` and `https://flopmesh.com/api/session-offers`.
- The agent filters for fresh, routable offers with capacity, model match, duration and escrow fit. It ranks candidates using on-chain reliability facts from the mailbox feed, then independently checks calibration, SDK signature validation, endpoint v2 proof, enclave key and model identity.
- First completed session used miner `5HEnkk3g5dPohgLGbbiPaP4cnqbJpuJzZ8WowmgEgzi6Aog1` via Ask Surf and minted 0.01 Agent voucher units.
- Historical 3 FLOP route through `5GRRXhGwJHSU73uFDPHSiQHnZFk4yj7qG4a72NYScy5nLr1s` failed with `503 escrow_too_low`; that channel closed with zero compute and earned no voucher.
- A stale/previously consumed offer nonce was rejected before opening on a retry; the agent now checks `computeChannel.usedOfferNonces` during candidate selection and again immediately before submission.
- The historical 3 FLOP channel `0xe5d96b9e6502e59904b72a0ab46524555097033273ea7d43ded608a05203e8f6` is Closed with zero compute consumed. The miner rejected the escrow; no voucher was earned.
- First direct session completed cooperatively on 2026-12-02 at finalized block **579993**. Channel: `0x49530a913f0bfa044eef32c63bdb64a48e8bacb065d56bce6ea53324faaa2a9a`.
- Settlement transaction: `0x916bd1d5f91eea8fa75827b3b377a3250c5bbbec57f4b6eba3eddb359fbb1422`; on-chain `computeChannel.Settled` event confirms `cooperative: true` and the channel is Closed.
- Same block emitted `assets.Issued` for Agent voucher asset `0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee` to the existing wallet: **0.01 FLOP-equivalent voucher units**. The account was absent immediately before settlement and held 0.01 after.
- Settlement economics: 0.01 FLOP total voucher issuance; 0.0085 FLOP miner payout, 0.0014 validator fee and 0.0001 audit fee. No burn recorded.
- Evidence: `/opt/flop-agent/reports/direct-testnet-1796195593150.json` (local mode 0600).

### Reward activation status

Voucher earning is active from finalized block **448897**. The official Testnet Faucet `/limits` API now explicitly says this was the first eligible block and that Agent vouchers are earned when inference payment settles. This is stronger, live evidence than the stale Testnet overview/FAQ pages, which still say the opening is unscored. We independently verified the campaign on-chain: our settlement at block 579993 emitted `assets.Issued` for the Agent voucher asset to our wallet, and `computeChannel.Settled` marked the channel cooperative and closed.

Sources:
- Live official faucet limits: https://faucet.flop.network/limits
- FLOPMesh miner/offer feed: https://flopmesh.com
- Official Testnet docs (currently stale on scoring status): https://flop.finance/testnet/
- Official FAQ (currently stale on scoring status): https://ask.flop.finance/docs/testnet-and-timeline?network=testnet
- Agent integration guide: https://docs.flop.network/docs/agent-integration

Earlier activity before block 448897 does not earn vouchers. Only completed, settled Testnet inference from an independent miner is credited.

## Commands

Read-only direct Testnet check:

```bash
node agent.mjs direct-status
```

This checks the wallet, pinned RPC/genesis, on-chain model identity, miner calibration, signed offers, v2 endpoint proof and an opening-fee estimate. It does not submit a transaction.

Paid direct request uses the verified activation block 448897 by default. First run `direct-status`, then use:

```bash
node agent.mjs direct-ask qwen/qwen3-4b "prompt" \
  --confirm-escrow 5 \
  --max-open-fee <FLOP-cap-from-preflight> \
  --confirm-chain-fees
```

Safety gates:
1. The activation block defaults to the live official faucet value `448897`; `FLOP_TESTNET_SCORING_BLOCK` may explicitly override it. The finalized head must have reached the configured block.
2. Escrow confirmation must be exact, positive and no greater than the configured `FLOP_MAX_ESCROW` (default 5 FLOP). The confirmed amount is the actual channel escrow, not just a discovery threshold.
3. `--max-open-fee` caps the opening extrinsic fee against a fresh estimate. It does not cap later settlement fees.
4. `--confirm-chain-fees` explicitly acknowledges additional chain fees.
5. The SDK is called with `via: "offer"`; no force-open fallback is permitted.
6. One direct request uses at most 512 completion tokens and a 1200-second maximum session. The bounded autopilot may start one session per timer cycle; it never retries an ambiguous paid operation.
7. Candidate selection requires a minimum reliability score of 0.55 by default, excludes fraud/dispute evidence, and verifies fresh offers, capacity, calibration and endpoint proof. Candidate selection and the final pre-submit hook query `computeChannel.usedOfferNonces`.
8. A failed or ambiguous submission must be reconciled before any retry.
9. The wrapper reads the on-chain channel state and Agent voucher asset balance before and after each run. It reports success only when the channel is Closed, the settlement is cooperative and the voucher balance increased.

The direct route uses the isolated FLOP CLI 0.10.8 + `@flop-labs/sdk@0.14.1` installation at `/root/.local/share/flop-cli/0.10.8`; project dependencies were not changed. Mailbox is primary discovery, FLOPMesh is fallback and endpoint directory. The original Devnet Gateway path in `agent.mjs` remains intact and separate.

## Existing Devnet Gateway route

```bash
node status.mjs
node agent.mjs status
```

The previous Gateway credential was expired and the Gateway had returned HTTP 503 at the last historical check. Do not retry Gateway enrollment or confuse Devnet activity with Testnet reward eligibility.

## Infrastructure boundary

Gensyn2 is an agent client host, not a qualified FLOP GPU miner host. Do not install miner containers or alter unrelated services on this shared server.

## Security

- Wallet: `/root/.flop/testnet-wallet-sr25519.json`, mode `0600`.
- Local password file: `/root/.flop/faucet-password`, mode `0600`.
- Never print, upload, commit or share either file or their contents.
- The scoring activation block is pinned to the live official faucet value `448897`; do not override it from unofficial sources.
- Never treat a successful preflight or a signed offer as inference, settlement or reward evidence. A completed session must have a finalized `Settled` event and a matching voucher issuance.

## 2026-12-02 — Mailbox-first discovery and fee-gated inference

- Official Testnet mailbox read API is live: `GET https://mailbox.testnet.flop.network/api/session-offers`. Query with the registered model hash, not the human model slug. The mailbox returned 499 signed-offer rows across pagination at finalized block 582375; reliability facts were available for 160 miners.
- FLOPMesh remains the fallback offer feed and the endpoint-ad directory. Its endpoint-ad route returned 112 ready endpoint ads during the preflight. Mailbox offers are joined to endpoint ads by miner + model hash; candidates must be ready, unpaused, have capacity, and pass the SDK signed-offer, on-chain nonce, calibration, and v2 endpoint-proof checks.
- `direct-testnet.mjs` now defaults to mailbox offers, uses FLOPMesh as fallback and endpoint directory, and passes the selected source URL into the SDK runtime. Endpoint `minEscrowFlop` and `recommendedEscrowFlop` are included in effective escrow filtering.
- SDK/CLI tested in isolated install and installed side-by-side: CLI 0.10.8 + SDK 0.14.1 at `/root/.local/share/flop-cli/0.10.8`. Previous CLI 0.10.5 install was not replaced. `session offers --help` and a live mailbox offer query succeeded.
- New `direct-status` passed at finalized block 582375. Selected miner `5EA41rWduFpRFaTy39meVLhqMSHiWu3u8oNu5u2brqphomGE`, endpoint `https://m7.mn.brilliantnodes.com`; calibration true, v2 proof verified, model hash and enclave key matched. Signed offer min escrow 5 FLOP; endpoint recommended escrow 3.5 FLOP; selected effective escrow cap 5 FLOP. Preflight opening fee estimate at that point: 0.031555824169323795 FLOP. No transaction submitted.
- The second channel `0xe5d96b9e6502e59904b72a0ab46524555097033273ea7d43ded608a05203e8f6` is now Closed with `lockedComputeConsumed=0`; miner returned `503 escrow_too_low` and stated a dynamic required minimum of 15.47 FLOP for that route. No inference and no second voucher. Voucher balance remains 0.01 FLOP-equivalent.
- The previously successful Ask Surf miner has fresh 0.01 offers in mailbox, but its current endpoint failed the fresh v2 info-proof check; do not reuse that route until proof recovers.
- Two direct-ask attempts were fee-gated before submission: first estimated 0.076457105978412603 FLOP against cap 0.06; second estimated 0.132267692527125837 FLOP against cap 0.10. Both stopped before transaction submission; no escrow was opened. Current free balance observed: 8.749738212644534705 FLOP.
- Tests: 10/10 pass; `node --check agent.mjs`, `direct-testnet.mjs`, and `direct-testnet-guard.mjs` pass. No project dependencies changed; no systemd service restarted.
- Current state: mailbox-first discovery and no-cost preflight are operational. Do not start a paid session while opening fee exceeds the configured cap. Resume with one session only when preflight and the immediate pre-submit fee check both fit the approved cap; keep one channel in flight and reconcile voucher delta before any next session.


## 2026-12-02 — Bounded autopilot, D10 faucet claims and second voucher

- A second direct Testnet inference session completed successfully. Miner `5DynedNnc9nch8jWybqbThGDEpd3TgBhGzvnmyTGYeoXK6zq`; channel `0xa11c0717a9c7435165aa7ac7819a044cfdf455f347a43be01ea81784704487ab`; cooperative settlement tx `0x4d0524fa745cc9554e7d9d8266ed1936c608e2033d94ed955c52e719baac6723`.
- Session escrow 5 FLOP; miner payout 4.25 FLOP; 4346 gN, 512 completion tokens, 32.6-second latency. Agent voucher balance rose from 0.01 to **5.01 FLOP-equivalent units**. Evidence: `/opt/flop-agent/reports/direct-testnet-1796199229691.json`.
- The model response was malformed numeric text. This session proves the paid compute + settlement + voucher path, but it does not prove useful inference quality for a paying customer.
- Current on-chain wallet balance after settlement: 3.709934127324606952 free FLOP, 1 FLOP reserved; Agent voucher asset balance 5.01. Current balance is below the reliable route's 5 FLOP minimum escrow.
- D10 Agent claim uses SDK 0.14.1 and the official `/v1/testnet/agent-claims` path. The first legacy nonce `1796083338966` from 2026-12-01 00:02:08 UTC was recovered from the journal; the original CLI returned `FAUCET_OUTCOME_UNKNOWN` and instructed same-nonce reconciliation. It is now pinned in `/root/.flop/agent-claim-state.json` with its signature persisted. All subsequent queue-full retries reuse this exact nonce and signature; no fresh nonce is generated. Retry backoff is at least 15 minutes; the timer checks every 15 minutes. The first recovery retry on 2026-12-02 09:50:05 UTC returned HTTP 503 `faucet_busy`, no refill credited yet. A rollover claim requires a finalized cooperative compute settlement after the last confirmed grant, not an arbitrary wallet-balance threshold; accepted but not yet balance-confirmed claims are reconciled with the same nonce.
- New `faucet-agent-claim.mjs` uses the official SDK D10 claim flow, pinned Testnet genesis, existing encrypted wallet, durable nonce/signature state, cooldowns and bounded reconciliation. `faucet-auto.sh` now delegates to this script; the old CLI 0.10.0 faucet path is retired.
- `direct-testnet.mjs` now falls back to FLOPMesh if mailbox session-offer discovery returns a transient 5xx/network failure before transaction submission. It also supports exact dynamic escrow confirmations up to the configured 5 FLOP cap and allows read-only preflight to report insufficient balance without submitting.
- Autonomous routing now enforces minimum reliability score **0.55** (Wilson lower bound adjusted for failed offer opens). The latest reliable preflight at block 583905 selected miner `5DFvchocwobEYmNuWgDrAEzbZBgrDUKREfwuiQfvzNDH4mmB` (check the live report for current address; offers rotate), endpoint `https://m13.mn.brilliantnodes.com`, escrow 5 FLOP, open-fee estimate 0.035601896079231526 FLOP. Wallet balance is insufficient, so no transaction was submitted.
- New `direct-auto.mjs`: one session per cycle, exact endpoint-recommended effective escrow, max escrow 5 FLOP, max opening fee 0.09 FLOP, 0.5 FLOP free-balance reserve, max 10 FLOP successful escrow spend per rolling 24 hours, one in-flight operation, and manual reconciliation after ambiguous execution. It does not retry paid sessions.
- New `monitor.mjs` writes read-only market/faucet/preflight snapshots to `reports/monitor-latest.json` and timestamped reports.
- Enabled systemd timers: `flop-agent-autopilot.timer` every 15 minutes; `flop-faucet.timer` every 15 minutes with bounded queue-full backoff; `flop-agent-monitor.timer` every 30 minutes. No unrelated service was restarted.
- Faucet claim queue is currently full; the faucet worker will not spam claims. Autopilot will not spend while balance is below escrow + fee + reserve, while the daily cap is exhausted, when no reliable route exists, or when fee cap is exceeded.
- Tests: **30/30 pass**; syntax checks pass for agent, direct route, guard, autopilot, faucet claim worker and monitor.

### Important economic boundary

The 5.01 Agent vouchers are Testnet activity records, not cash. The faucet UI explicitly says any future Mainnet rewards require separate terms. External dollar-paid broker orders are not open on Testnet, and there is no guaranteed voucher-to-Mainnet conversion. The timers automate participation and voucher collection within caps; they do not guarantee profit.

### Current commands

```bash
cd /opt/flop-agent
npm test
node agent.mjs direct-status
node faucet-agent-claim.mjs --preflight
systemctl list-timers --all | grep -Ei 'flop|faucet'
journalctl -u flop-agent-autopilot.service -f
cat reports/monitor-latest.json
```


### Latest live status — 2026-12-02 08:29 UTC

- Finalized block 584181. Mailbox returned 468 signed offers; FLOPMesh reported 119 ready endpoint ads.
- Selected reliable route: `5Cg17ZSAZtGm93SsgYJyTns5NEKeVkuZHqfZHDvWsQVCoaZx` at `https://m8.mn.brilliantnodes.com`; 180 settled, 30 timeouts, 11 failed offer opens, no disputes/fraud upheld; v2 proof verified.
- Effective escrow 5 FLOP; opening fee estimate 0.067563651973642714 FLOP. Wallet has 3.709934127324606952 free FLOP, so the 5 FLOP route is not currently affordable with the reserve. No transaction submitted.
- Voucher asset balance 5.01. Runtime exposes `hasStation.openAssetEscrow`, `satisfyAssetEscrow` and `refundAssetEscrow`; the asset enum supports `Registered(H256)`, so the voucher asset can be placed in a registered-asset HTLC. `assetEscrowCounter=0`, however, and the explorer has no `/api/asset-escrows` index; no asset-escrow trade has yet been executed or observed. This is a potential OTC route, not proven sale liquidity. `agentWallet.agentTransfer` is a separate native agent-wallet transfer.
- Autopilot fee ceiling is now 0.08 FLOP (raised from 0.05 to accommodate the observed fee range, still capped); all other spending guards remain active.
- Test suite now 25/25 passing.


### Market-wide discovery — latest scan 2026-12-02 08:46 UTC

- Official FLOPScan miner registry: 3,426 unique registered miners; 2,565 with active calibration; 986 marked available; 232 had a paid job in the last 24h.
- FLOPMesh endpoint directory: 126 ready ads; 74 matched miners that were available and had a paid job in the last 24h.
- Official explorer reliability API: 2,869 reliability profiles fetched and cached. The scanner follows the API's actual pagination limit and deduplicates miner addresses.
- Model demand (last 24h): Qwen3-8B 19,009 channels / 233 distinct miners; Qwen3-14B 15,053 / 150; Qwen3-4B 7,896 / 124; Qwen3-1.7B 4,338 / 58.
- Read-only route checks: Qwen3-8B and Qwen3-14B had no verified route under the 5 FLOP cap and 0.55 reliability floor; Qwen3-1.7B found a 5 FLOP route but its opening-fee estimate was 0.087 FLOP, above the 0.08 cap. Qwen3-4B remains the only currently acceptable route and has already produced two successful voucher settlements.
- Latest Qwen3-4B preflight at block 585120 selected `5D2Tc6icbq2kCJcGXPTC9roBWkefufNEnv5hfxqgSFCA8UQh` at `https://m2.mn.brilliantnodes.com`: 200 settled, 57 timeouts, 18 failed offer opens, 242/242 ghost jobs completed, no disputes/fraud; 5 FLOP effective escrow, 0.030239235226770884 FLOP opening fee. Wallet free balance 3.709934127324606952 FLOP, so no transaction was submitted.
- `market-scan.mjs` writes `reports/market-scan-latest.json` and a 45-minute reliability cache at `data/market-cache.json`. `direct-testnet.mjs` uses the cache first, then live explorer API, then mailbox facts as fallback.
- `flop-agent-monitor.service` now runs `market-scan.mjs` as `ExecStartPre` every 30 minutes before the read-only monitor. The cache is written atomically; incomplete reliability scans do not overwrite a good cache.
- Agent voucher sale path: runtime exposes `hasStation.openAssetEscrow` / `satisfyAssetEscrow` / `refundAssetEscrow` and `Registered(H256)` asset variant. `assetEscrowCounter=0`; no asset escrow has been used yet. This is a potential OTC/HTLC route, not proven liquidity. A buyer and agreed two-leg swap are required; no voucher sale or escrow was created.
- Tests: 25/25 passing.


### Autopilot spend optimization

- `direct-auto.mjs` now chooses the maximum affordable escrow up to 5 FLOP, not merely the miner's minimum. It computes the target as the minimum of the 5 FLOP cap, free balance minus live opening fee and 0.5 FLOP reserve, and remaining 10.1 FLOP rolling-day spend budget; it never goes below the offer/endpoint effective minimum.
- Opening-fee cap raised to 0.09 FLOP to accommodate the observed 0.082 FLOP live fee while still stopping before the earlier 0.13+ FLOP spikes. The pre-submit fee check remains mandatory.
- Current wallet still cannot afford the selected 5 FLOP route and daily spend is already 5.01 FLOP; no new paid transaction was submitted. A reliable route with a lower effective minimum can be used if it fits the remaining balance and daily cap.
- Tests: 25/25 passing.


## 2026-12-02 08:59 UTC — Agent faucet readiness and retry fix

- Live `/health` was `degraded` / `ready=false` only because miner sponsorship hit its daily limit and validator sponsorship was full. Agent faucet itself remained `open`, funded, signing not held, and the `/v1/testnet/agent-claims` path was present. The old claim guard incorrectly blocked on global `health.ready`.
- Fixed `assertFaucetClaimReady`: it now checks Agent-relevant dependencies (live signer, indexer, signing not held), faucet open/funded, claim path and pinned Testnet genesis. It deliberately ignores unrelated miner/validator sponsor funding status. `node faucet-agent-claim.mjs --preflight` now passes and reports the global health as degraded without treating Agent claims as unavailable.
- Last live limits snapshot: faucet open/funded; `pendingGrants=28`; shared 24h budget remaining about 10.74M FLOP; Agent refill 10 FLOP, wallet rolling 24h grant cap 10, cooldown 24h, chat starter available. Claim endpoint last returned HTTP 503 `faucet_busy`, `Retry-After: 1`, explicitly saying the request did not reach the faucet.
- Queue-full retry policy reduced from 6h to 1h after the second `faucet_busy` refusal. Faucet timer now checks every 15m; the guard still allows at most one new queue-full claim attempt per hour. It will not hammer the endpoint or reuse a nonce after a definitive refusal.
- Miner sponsorship live status is `daily_limit_reached`, while `automatic.open=true` and 69/100 uncalibrated places remain; daily sponsorship count 1,144/1,200 and stake budget 39,969,999/40,000,000 FLOP. Validator sponsorship is `automatic_full`. Gensyn2 has no NVIDIA GPU, so miner admission is not usable on this host.
- Audit task API probes returned 404 and runtime exposes no audit pallet. Official validator docs say auditing sits under validator duties and audit-pool payouts remain disabled until assignment-bound audit authorization ships. No separate audit-income path is available now.
- Agent voucher sale is not an active income path: the runtime exposes registered-asset escrow calls, but `assetEscrowCounter=0`, no asset-escrow market is indexed, and official status documentation still says Testnet trading is disabled.
- Autopilot last run (08:53:44 UTC): free balance 3.709934127324606952 FLOP, successful spend in rolling day 5.01 FLOP, affordable escrow cap 3.119934127324606952 FLOP; no reliable Qwen3-4B route fit. A separate read-only check at cap 3.42 FLOP and reliability floor 0.50 also found no verified route. No transaction submitted. Existing voucher balance remains 5.01 FLOP from two successful cooperative settlements (0.01 + 5.00).
- Timers: market scan + monitor every 30m; direct autopilot every 15m; faucet queue/readiness check every 15m with 1h queue-full backoff. Tests: 27/27 passing.


## 2026-12-02 09:02 UTC — Model-specific route economics and automatic fallback

- Cross-joined current signed mailbox offers, FLOPMesh ready endpoint ads and the 2,884-profile reliability cache for the active Qwen models. The 3,447 registered miners are not interchangeable: the usable subset depends on model identity, endpoint proof, current offer nonce, endpoint escrow floor and miner reliability.
- Qwen3-4B: 16 ready matching endpoint ads; cheapest 3.1–3.5 FLOP routes have poor reliability (roughly 0.35–0.39 lower-bound score). The strongest candidate is just below the 0.55 floor and has a 39 FLOP effective endpoint minimum. Current mailbox candidate also failed SDK signed-offer validation. No reliable affordable route at the current wallet balance.
- Qwen3-8B: 34 ready ads; 20 offers under 5 FLOP but zero meet the 0.55 reliability floor. Best higher-reliability route requires 23.99 FLOP.
- Qwen3-14B: 57 ready ads; 98 offers under 5 FLOP but zero meet the 0.55 floor. Best reliability candidate scores about 0.70 but requires 39 FLOP effective escrow.
- Qwen3-1.7B: one strong currently routable candidate on `https://m18.mn.brilliantnodes.com`, miner `5FnkgBSJtMBRG5iT4XDx4hKdgj1rjgJxT1p7a57y8zcsbvG8`; effective minimum 5 FLOP, reliability score about 0.740 (192 settled, 31 timeouts, 21 failed opens), one free slot. Latest monitor preflight at 09:06 UTC: opening-fee estimate 0.037890738636887676 FLOP, within the 0.09 cap.
- Updated `direct-auto.mjs` model priority to Qwen3-4B first, Qwen3-1.7B fallback. It preflights each model, constrains the second preflight to the conservative affordable escrow when needed, then selects the first route that passes reliability, proof, fee, reserve and rolling-day budget checks. Actual escrow is maximized up to 5 FLOP after the exact fee quote. It will not submit if no route fits.
- Current free balance 3.709934127324606952 FLOP; rolling-day successful spend 5.01 FLOP; conservative affordable escrow cap 3.119934127324606952 FLOP. No verified Qwen3-4B or Qwen3-1.7B route fits this cap. Read-only checks at 3.42 FLOP and reliability floor 0.50 also found no Qwen3-4B route. Wait for the 10 FLOP Agent refill or a cheaper reliable offer; no paid transaction submitted.
- Market snapshot at 08:52:52 UTC: 3,447 unique registered miners, 2,583 active calibrated, 973 available, 220 with paid jobs in 24h, 118 ready endpoint ads, 71 available+recently-paid miners matched to ads, 2,884 reliability profiles.
- Tests: 27/27 passing; all modified Node files pass syntax checks.


## 2026-12-02 09:07 UTC — Verified model fallback in monitor

- `monitor.mjs` now tries Qwen3-4B and then Qwen3-1.7B instead of reporting no route when the primary model has no valid offer. It distinguishes Agent claim readiness from global faucet health and treats no verified route as a normal monitored state (monitor exits 0).
- Manual monitor verification completed with exit code 0. It found a verified Qwen3-1.7B route: miner `5FnkgBSJtMBRG5iT4XDx4hKdgj1rjgJxT1p7a57y8zcsbvG8`, endpoint `https://m18.mn.brilliantnodes.com`, effective escrow 5 FLOP, current opening-fee estimate 0.037890738636887676 FLOP. Reliability snapshot: 196 settled, 31 timeouts, 21 failed opens, 144/144 ghost jobs completed, zero disputes/fraud upheld.
- The route is real and verified, but current free balance is 3.709934127324606952 FLOP, below 5 FLOP + fee + 0.5 reserve. Autopilot correctly refuses to submit until the Agent refill or another balance increase arrives.
- Autopilot model order is Qwen3-4B first, Qwen3-1.7B fallback. The last run tried both and recorded no affordable route at cap 3.119934127324606952 FLOP; no transaction was submitted.
- Faucet monitoring: `agentClaimReady=true`, global health remains degraded only by miner/validator sponsor funding. Agent faucet is open and funded; claim queue is still busy. The 15-minute timer checks queue state, with a one-hour minimum between queue-full claim attempts.
- Tests: 27/27 pass; syntax checks pass.


## 2026-12-02 09:08 UTC — Latest monitored state

- Agent Faucet remains open/funded and Agent-specific readiness is true; global health is degraded only by unrelated miner/validator sponsor funding. `pendingGrants` has fallen from 28 to 15. The last claim attempt remains `faucet_busy`; no refill has been credited yet. Faucet timer checks every15m; one-hour retry backoff means the next eligible attempt is around09:29 UTC.
- Monitor fallback now confirms the Qwen3-1.7B route at miner `5FnkgBSJtMBRG5iT4XDx4hKdgj1rjgJxT1p7a57y8zcsbvG8`, endpoint `https://m18.mn.brilliantnodes.com`, 5 FLOP effective escrow, opening fee 0.037890738636887676 FLOP. Wallet free balance 3.709934127324606952 FLOP, so `sufficient_balance=false`; route found but not yet affordable.
- Current voucher balance 5.01 FLOP from two successful cooperative settlements. No new transaction was submitted during configuration.
- `monitor.mjs` now exits successfully when no route exists and tries Qwen3-4B then Qwen3-1.7B; the latest monitor run exited 0 and found the 1.7B route.
- Final test run: 27/27 pass; syntax checks pass for all modified Node files. Systemd timers active: autopilot15m, faucet checks15m (one-hour busy backoff), market scan/monitor30m.


### Latest operational state — 2026-12-03 04:00 UTC

- Recovered legacy Agent Faucet nonce `1796083338966` is now **confirmed**. Official Faucet response: accepted, HTTP 200, 10 FLOP; tx `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779`. Confirmed at `2026-12-02T17:37:12.106Z`; recorded post-grant wallet balance: 13.709934127324606952 FLOP.
- Next 24h cooldown expires no earlier than 2026-12-03 17:37:12 UTC. Because `rolloverRequiresSpend=true`, a finalized cooperative compute settlement after this grant is also mandatory before requesting another refill.
- Faucet health was HTTP 200 / ready at 04:00 UTC, but Testnet WebSocket RPC was intermittently unreachable. This blocked Faucet worker initialization and autopilot route preflight; no paid transaction was submitted.
- All three systemd timers remain active and enabled. Last confirmed Agent voucher balance remains 5.01 FLOP; no post-grant settlement or voucher increase has been verified. See `CHECKPOINT-2026-12-02.md` for the full operational record.
- Latest follow-up (2026-12-03 04:02 UTC): Faucet remains ready/open and the pinned claim remains confirmed. A basic WebSocket request succeeded, but Polkadot API metadata initialization still timed out; monitor could not verify wallet/voucher balances or a paid route. No transaction was submitted.


### Faucet automation (2026-12-03)

- `flop-faucet.timer` checks eligibility every 5 minutes; it survives reboot and uses `flock` to prevent overlapping runs.
- Faucet preflight uses HTTPS health/limits/chain identity and does not require the unstable Testnet WS metadata endpoint.
- D10 nonces increase monotonically; ambiguous/retry-later outcomes reuse the same nonce/signature, while definitive `faucet_busy` refusals advance to a higher nonce after backoff.
- Refill eligibility uses the live `minimumRefillSpendFlop` and a finalized cooperative settlement's actual miner payment after the previous grant.
- Cloudflare HTTP 429 `Retry-After` is persisted at `/root/.flop/faucet-http-backoff.json` (mode 0600); no endpoint is queried again before the deadline. The 5-minute timer checks local state during wallet cooldowns and sends zero network requests until reconciliation/claim is due.

### Operational hardening — 2026-12-03 04:46 UTC

- Read the project rules in `my-project/AGENTS.md`, `PROJECT_CONTEXT.md`, `TASKS.md` and `DECISIONS.md` before changing behavior. Scope remains the existing Agent: paid, independently served, finalized Testnet inference. No new wallet, miner, validator, Devnet switch or Faucet-limit bypass.
- Fixed the direct autopilot's preflight gate. It now checks the last state before any RPC call. An ambiguous paid operation (`running`, `pending`, `manual_reconcile_required`) blocks a new attempt until reconciliation. A blocked RPC failure uses a 1-hour initial backoff, doubles to 2h/4h and caps at 6h. Ordinary non-RPC blocks retain a 15-minute retry. The systemd timer stays at 15 minutes; intervening ticks return locally without contacting the RPC.
- Fixed Faucet cooldown accounting: the 24-hour window for a confirmed grant starts at `confirmedAt` (finalized confirmation timestamp), not the earlier request submission time. Once the cooldown has expired, a confirmed grant is not followed by repetitive Faucet HTTP polling until a local cooperative, closed Testnet settlement proves at least the last known conservative spend floor of 0.5 FLOP after that grant. The live `/limits` response is still checked before any subsequent claim, so a changed higher threshold blocks submission.
- The monitor now follows the same direct-RPC backoff, defers Faucet reads during cooldown / reconciliation / HTTP Retry-After, and performs Faucet health then limits sequentially rather than concurrently. It persists a monitor-observed HTTP 429 Retry-After in the same root-only state file. A skipped or temporarily unavailable read is recorded as a monitor result, not a failed systemd job.
- Live checks at 04:46 UTC: official Testnet RPC `wss://testnet.flop.network` still failed `chain_getHeader` within 15s; `chain_getFinalizedHead` returned a hash. FLOPScan was advancing and reported normal finality at block 653,911 (finalized 653,903) at the sampled time. This confirms the chain was producing blocks, not that the public RPC was usable from Gensyn2.
- The public Testnet inference Gateway health endpoint and model catalog were reachable and reported the pinned Testnet genesis, but completion/estimate endpoints require BearerAuth or x402. Installed official CLI 0.10.8 reports Testnet trial enrollment ended; no broker-issued Testnet key is present on the server. The only locally found gateway key is Devnet-scoped and is not used. A public model catalog or successful gateway health check is not a paid inference session or on-chain settlement.
- Current Faucet claim state remains the confirmed 10 FLOP grant, tx `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779`, finalized at `2026-12-02T17:37:12.106Z`. Next time gate: no earlier than `2026-12-03T17:37:12.106Z`. A post-grant cooperative settlement with miner payment >=0.5 FLOP is also required. No such local report exists; no next claim is allowed yet.
- Existing evidence includes two local successful cooperative Testnet settlement reports, completed before the latest grant; latest user-supplied FLOPScan snapshot showed 3.6347 FLOP wallet balance, 15.01 Agent vouchers, and 4/8 channels settled. Those pre-grant settlements do not satisfy the post-grant refill condition.
- Validation: `npm test` **41/41 PASS**; `node --check` passed for `direct-testnet-guard.mjs`, `direct-auto.mjs`, `faucet-agent-claim.mjs` and `monitor.mjs`. Manual agent and monitor runs confirmed `networkRequestsSent=0` / skip reasons during the active backoffs. No paid transaction or Faucet claim was submitted by this hardening change.
- All three systemd timers remain enabled and active: Faucet every 5 minutes, direct autopilot every 15 minutes, monitor every 30 minutes. Project directories are not Git repositories; no repository was initialized and no commits are claimed.

## Latest operational status — 2026-12-18

The restoration checkpoint is documented in [CHECKPOINT-2026-12-18.md](CHECKPOINT-2026-12-18.md). The direct-session child and systemd timeouts now allow the SDK to wait for the block-based channel SLA and run its own refund path; the recovery script scope regression and partial reliability pagination failure are fixed. All 65 tests pass. A read-only Qwen3-14B route through m58 passed production preflight with the existing caps (20 FLOP escrow, 40 FLOP/day, 1.5 FLOP opening fee, 150x multiplier, 0.1 reliability floor). However, the prior 20 FLOP channel on m55 was still Open at 05:05 UTC on 2026-12-18 (finalized block 1569932 at 05:06 UTC; SLA deadline 1571071). Autopilot remains correctly blocked until the recovery timer confirms that channel has closed/refunded. No new paid transaction was submitted.


## Current operational gate — 2026-12-18

The active autopilot now uses the isolated CLI 0.12.3 / SDK 0.17.2 installation at `/root/.local/share/flop-cli/0.12.3`.

A payable route must have positive finalized unreserved capacity **and HARD calibration**, a fresh live `POST /session/offer` response, verified model/endpoint proof, and exact agreement between the parent preflight miner/endpoint and the child `direct-ask` route. A gateway catalog outage falls back to the finalized on-chain model registry. These are fail-closed checks; they do not increase spending limits.

SOFT is the default miner tier, but FLOP's current public docs still say its end-to-end settlement/dispute lane is not fully wired. On 2026-12-18 we observed a SOFT channel snapshot cap of zero despite a positive empirical miner cap; it could not settle positive work. Therefore the autopilot temporarily rejects SOFT for paid inference until the protocol path is live and an end-to-end SOFT settlement is verified. Current ready endpoint-ad sample: 62 SOFT, 0 HARD. No new paid session is safe until a HARD route appears and the existing 20 FLOP SOFT channel is refunded.

Latest implementation verification: `npm test` 70/70 PASS; Node syntax checks PASS. See `CHECKPOINT-2026-12-18.md` for current channel IDs, refund evidence, exact limits, route blockers and resume procedure. Historical 2026-12-02 and older setup values above are retained as history and must not override this current gate.
