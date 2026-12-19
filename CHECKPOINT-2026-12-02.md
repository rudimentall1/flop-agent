# FLOP Agent — Testnet Direct Integration Checkpoint

**Date:** 2026-12-02
**Host:** Gensyn2, Ubuntu 22.04.5
**Project:** `/opt/flop-agent`
**Remote Desktop Commander device:** `bad1f085-4eb4-4f3f-8d36-17d66a56514d`

## Objective

Use the existing agent wallet to purchase inference directly from eligible FLOP Testnet miners and earn Agent vouchers. Preserve the current Devnet route. The live official faucet and on-chain settlement prove scoring eligibility begins at block 448897.

## Verified direct Testnet path

- RPC: `wss://testnet.flop.network`
- Genesis: `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800` — exact match.
- Existing wallet: `5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB`.
- Wallet and password files are local, root-owned, mode 0600. No secrets were printed or transmitted to chat.
- Model: requested `qwen/qwen3-4b`; chain registry `Qwen/Qwen3-4B`, version 1, precision code 2 (BF16).
- First completed route: miner `5HEnkk3g5dPohgLGbbiPaP4cnqbJpuJzZ8WowmgEgzi6Aog1`, endpoint `https://s7.v7k2m9x4.flop.surf.computer`, discovered through Ask Surf. Its proof and offer were independently verified; Ask Surf is not represented as FLOP Labs.
- Current miner discovery uses the official mailbox read endpoint as primary, with FLOPMesh as fallback and endpoint-ad directory; the mailbox write endpoint is not used for discovery.
- Dynamic selector filters fresh offers by model, endpoint routability, capacity, escrow and duration; SDK verifies the miner signature; on-chain calibration and v2 endpoint proof are checked before opening.
- Historical 3 FLOP route through `5GRRXhGwJHSU73uFDPHSiQHnZFk4yj7qG4a72NYScy5nLr1s` failed with `503 escrow_too_low`; its channel is now Closed with zero compute consumed and no voucher.
- First preflight for this route: finalized block 580526; opening fee estimate 0.044446469899144925 FLOP; wallet free balance 8.885283593917944094 FLOP. A stale-nonce rejected extrinsic later cost a fee; no escrow was opened on that attempt.
- First attempt on this route was rejected with `computeChannel.OfferNonceUsed`; the extrinsic fee was charged but no channel/escrow opened. Agent now checks `usedOfferNonces` during selection and immediately before submission.
- Historical 3 FLOP channel `0xe5d96b9e6502e59904b72a0ab46524555097033273ea7d43ded608a05203e8f6` later closed with `lockedComputeConsumed=0`; the miner rejected escrow and no voucher was earned.
- First completed direct session: finalized settlement block 579993, cooperative settlement, channel Closed.
- Channel ID: `0x49530a913f0bfa044eef32c63bdb64a48e8bacb065d56bce6ea53324faaa2a9a`.
- Settlement tx: `0x916bd1d5f91eea8fa75827b3b377a3250c5bbbec57f4b6eba3eddb359fbb1422`.
- Settlement: miner paid 0.0085 FLOP; validator fee 0.0014; audit fee 0.0001; no burn.
- Agent voucher asset `0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee` emitted `assets.Issued` to the existing wallet for 0.01 FLOP-equivalent units in the same block. The account was absent at block 579992 and held 0.01 after settlement.
- Evidence file: `/opt/flop-agent/reports/direct-testnet-1796195593150.json` (mode 0600).

## Reward phase — active and verified

- Live official faucet API `https://faucet.flop.network/limits` reports `first eligible block: 448897` and says Agent vouchers accrue when inference payment settles.
- The Testnet overview and FAQ pages still contain stale unscored-opening wording. They conflict with the live faucet API and the chain state.
- Independent on-chain confirmation: our settlement at block 579993 emitted `assets.Issued` for the Agent voucher asset to our wallet, alongside a cooperative `computeChannel.Settled` event for the same channel.
- Earlier activity before block 448897 does not earn vouchers. Holding test FLOP earns none; settled independent-miner inference is the credited activity.

Official references:
- Live faucet limits: https://faucet.flop.network/limits
- Agent integration: https://docs.flop.network/docs/agent-integration
- Stale Testnet overview: https://flop.finance/testnet/
- Stale Testnet FAQ: https://ask.flop.finance/docs/testnet-and-timeline?network=testnet

## Code changes

1. `direct-testnet-guard.mjs`
   - Exact decimal parsing to raw 18-decimal FLOP units.
   - Uses verified activation block 448897 by default (live official faucet `/limits`); allows explicit environment override.
   - Requires exact escrow confirmation.
   - Selects fresh routable FLOPMesh offers and ranks by mailbox on-chain reliability facts first, then escrow, free capacity and max turns.
   - Includes a helper that only treats a Closed cooperative channel with a valid settlement tx hash as settled.
2. `test/direct-testnet-guard.test.mjs`
   - 8 tests: exact amount parsing, invalid precision, activation validation, pre-activation refusal, settlement confirmation, FLOPMesh filtering/ranking, reliability preference/fraud exclusion, exact escrow confirmation.
3. `direct-testnet.mjs`
   - Uses installed local FLOP SDK 0.14.0 from CLI 0.10.5.
   - Uses the existing encrypted wallet; password remains local.
   - Read-only preflight verifies chain, wallet, model identity, fresh FLOPMesh offers, calibration, signatures, v2 endpoint proof, unused offer nonce and opening-fee estimate.
   - Paid mode uses activation block 448897, default 5 FLOP escrow (`FLOP_MAX_ESCROW` override), opening-fee cap and explicit acknowledgement of additional chain fees.
   - Checks `usedOfferNonces` again inside the final pre-submit hook and logs the actual nonce.
   - Reads Agent voucher asset balance before and after the run and checks on-chain channel state; reports success only if channel is Closed, settlement is cooperative and voucher balance increased.
   - Uses `via: "offer"` only; no force-open fallback. One turn, 512 tokens, 1200-second session, no automatic retry.
4. `agent.mjs`
   - Added `direct-status` and `direct-ask` commands before the Devnet credential check.
   - Existing Devnet Gateway commands are unchanged.
5. `package.json`
   - Added `npm test` using Node's built-in test runner.
6. `README.md`
   - Updated with the direct route, status, reward gate, commands and cost notes.

No new npm dependencies installed. New FLOP-specific systemd timers were enabled; no unrelated service was restarted or modified.

## Verification performed

- TDD RED: test initially failed because guard module did not yet exist.
- GREEN: `npm test` — 7/7 passed after adding FLOPMesh candidate selection and settlement verification.
- `node --check agent.mjs` — passed.
- `node --check direct-testnet.mjs` — passed.
- `node agent.mjs --help` — displays Devnet and Testnet direct commands.
- `node agent.mjs direct-status` — passed with FLOPMesh discovery; selected a fresh 3 FLOP offer, calibration and endpoint proof verified, voucher balance 0.01, fee quote returned, no transaction.
- `FLOP_TESTNET_SCORING_BLOCK=448897 node agent.mjs direct-ask ...` — completed one paid inference, cooperative settlement finalized at block 579993.
- On-chain event scan confirmed `computeChannel.Settled` and `assets.Issued` to our wallet in the same block; voucher balance changed from absent to 0.01.
- Updated `direct-testnet.mjs` to use the verified activation block by default and to verify channel closure plus voucher delta on every future run.
- A subsequent status attempt timed out during a transient endpoint/RPC response; a later dynamic FLOPMesh preflight passed at block 580526 and again at 580710.
- SDK emits non-fatal duplicate @polkadot CJS/ESM version warnings; the read-only preflight nevertheless completed successfully. Do not upgrade or dedupe dependencies without a separate compatibility test.

## Next steps

1. Second channel `0xe5d96b9e6502e59904b72a0ab46524555097033273ea7d43ded608a05203e8f6` is now Closed with zero compute consumed; miner returned `503 escrow_too_low`, so no second voucher was earned.
2. A later 5 FLOP direct session succeeded and increased Agent voucher balance to 5.01 FLOP-equivalent; see the latest section below.
3. Bounded autopilot is now implemented and enabled. It refreshes offers, prechecks nonce, allows one in-flight channel, enforces escrow/fee/daily caps and verifies settlement/voucher delta. It stops for manual reconciliation after an ambiguous result.
4. D10 signed faucet claim worker is implemented with persistent nonce/signature state, one same-nonce retry for `faucet_busy`, six-hour backoff and no claim spam. The current queue is full; no refill was transferred.
5. Keep Devnet route unchanged and avoid installing a GPU miner on Gensyn2.

## Truthful status

**Direct Testnet Agent participation is live and proven: the first 0.01 FLOP session and a later 5 FLOP session both completed cooperatively and credited a total 5.01 Agent voucher units. The separate 3 FLOP channel failed with zero compute. Bounded autopilot, D10 claim worker and read-only monitoring timers are enabled. The faucet claim queue is currently full and the wallet has 3.709934127324606952 free FLOP, below the reliable route minimum.**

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


## 2026-12-02 — Autopilot, D10 claims and second voucher (latest)

### Second successful session

- Miner: `5DynedNnc9nch8jWybqbThGDEpd3TgBhGzvnmyTGYeoXK6zq`.
- Channel: `0xa11c0717a9c7435165aa7ac7819a044cfdf455f347a43be01ea81784704487ab`.
- Cooperative settlement tx: `0x4d0524fa745cc9554e7d9d8266ed1936c608e2033d94ed955c52e719baac6723`.
- Escrow 5 FLOP; miner paid 4.25 FLOP; 4346 gN; 512 completion tokens; latency 32614 ms.
- Voucher asset balance: 0.01 before, 5.01 after; delta **5 Agent voucher units**.
- Channel Closed. Evidence `/opt/flop-agent/reports/direct-testnet-1796199229691.json` (mode 0600).
- The generated response was malformed numeric text. Voucher earning is proven, commercial inference quality is not.

### Current wallet and claim state

- Free balance: `3.709934127324606952 FLOP`; reserved: `1 FLOP`; Agent voucher asset: `5.01`.
- Reliable routes currently require 5 FLOP effective escrow. The wallet cannot safely open another reliable session until refill or a cheaper route with reliability score at least 0.55 appears.
- Faucet D10 claim attempt returned HTTP 503 `faucet_busy`: claim queue full, request did not reach faucet. Same nonce retried once and was refused again. No grant, no transfer.
- State `/root/.flop/agent-claim-state.json` mode 0600; after two `faucet_busy` responses the worker waits six hours before one fresh-nonce attempt. It will not generate repeated claims.

### Code and automation changes

- `direct-testnet.mjs`: mailbox-primary discovery, FLOPMesh fallback on transient 5xx/network errors before submission; dynamic exact escrow up to 5 FLOP; read-only preflight reports insufficient balance; reliability threshold defaults to 0.55.
- `direct-testnet-guard.mjs`: transient indexer error classifier, D10 faucet readiness and nonce state machine, daily spend guard, cooperative-settlement report validation, dynamic effective escrow, minimum reliability filtering.
- `faucet-agent-claim.mjs`: SDK 0.14.1 D10 signed claim, pinned genesis, mode-600 encrypted wallet, durable nonce/signature, one same-nonce retry and backoff.
- `direct-auto.mjs`: one session per timer cycle; max effective escrow5, opening-fee cap0.09, free reserve0.5, rolling24h settled spend cap10; no automatic retry after ambiguous result.
- `monitor.mjs`: read-only faucet + direct preflight snapshots in `/opt/flop-agent/reports/monitor-latest.json` and timestamped reports.
- Updated `faucet-auto.sh` to call the D10 worker instead of the legacy CLI 0.10.0 path.
- Enabled timers: autopilot every15m, faucet claim check every1h, monitor every30m. No unrelated service restarted.
- Tests 24/24 pass; syntax checks pass for all new/modified JS entrypoints.

### Latest read-only route check

- Checked `2026-12-02T08:29:23Z` at finalized block 584181; official mailbox returned 468 signed-offer rows and FLOPMesh reported 119 ready endpoint ads.
- Reliability floor 0.55 selected miner `5Cg17ZSAZtGm93SsgYJyTns5NEKeVkuZHqfZHDvWsQVCoaZx`, endpoint `https://m8.mn.brilliantnodes.com`. History: 180 settled, 30 timeouts, 11 failed offer opens, zero disputes/fraud upheld; v2 proof verified.
- Effective escrow 5 FLOP; open-fee estimate 0.067563651973642714 FLOP; offer expiry block 584685.
- Wallet free balance 3.709934127324606952 FLOP, reserved 1 FLOP, Agent voucher balance 5.01. `sufficient_balance=false`; no transaction submitted.
- Runtime exposes `hasStation.openAssetEscrow`, `satisfyAssetEscrow` and `refundAssetEscrow`; the asset enum supports `Registered(H256)`, so the voucher asset can be placed in a registered-asset HTLC. `assetEscrowCounter=0` and the explorer has no `/api/asset-escrows` index; no asset-escrow trade has yet been executed or observed. This is a potential OTC route, not proven sale liquidity. `agentWallet.agentTransfer` is unrelated native agent-wallet transfer. FLOPMesh endpoint ads can temporarily return zero rows; the agent fails closed.

### Automation guardrails

- Autopilot only executes if a fresh verified route exists, reliability score >=0.55, wallet covers effective escrow + current opening fee + 0.5 FLOP reserve, opening fee <=0.09 FLOP, and rolling24h settled spend remains <=10 FLOP.
- Escrow is dynamically computed as the maximum of signed-offer minimum, endpoint minimum and endpoint recommended escrow; maximum is 5 FLOP.
- A paid session is considered successful only after Closed cooperative settlement and positive on-chain voucher delta.
- No automatic retry after unknown channel-open outcome or incomplete settlement; state switches to `manual_reconcile_required`.
- Faucet claim worker checks health, limits and pinned Testnet identity; pending/unknown claims retain the same nonce/signature. No new nonce is generated while an outcome is ambiguous.

### Economic limitation

Agent vouchers are Testnet activity records, not cash. Runtime exposes registered-asset HTLC calls, but `assetEscrowCounter=0`, no asset-escrow listings/trades are indexed, and the official status page still says Testnet trading is disabled. Do not treat voucher sale as an active income path; no sale or escrow was attempted. External dollar-paid broker orders are not open on Testnet; the faucet UI says future Mainnet rewards require separate terms. Voucher conversion is not guaranteed. The automation maximizes bounded Testnet participation; it does not promise financial profit.


## 2026-12-02 08:46 UTC — Full market scan and expanded reliability cache

- Added `market-scan.mjs` and `market-scan-guard.mjs`. The scanner queries the official FLOPScan miner registry, official miner reliability API, model catalog, 24h model usage, mining capacity/stats and FLOPMesh ready endpoint ads.
- Correct pagination: `/api/miners` returns 1000-row pages; `/api/miner-reliability` caps at 100 rows/page. Scanner follows the returned pagination limit and deduplicates by miner address.
- Latest full scan: 3,426 registered miners; 2,565 active calibrated; 986 available; 232 with paid jobs in the last 24h; 126 ready endpoint ads; 74 available+recently-paid miners matched to ready endpoint ads; 2,869 reliability profiles.
- Top model demand over 24h: Qwen3-8B 19,009 channels / 233 distinct miners; Qwen3-14B 15,053 / 150; Qwen3-4B 7,896 / 124; Qwen3-1.7B 4,338 / 58.
- Read-only model route checks: Qwen3-8B and Qwen3-14B had no verified route within 5 FLOP max escrow and 0.55 reliability floor. Qwen3-1.7B had a 5 FLOP route but fee estimate 0.087 FLOP, above the 0.08 fee cap. Qwen3-4B remains the best verified route under current caps.
- Latest Qwen3-4B preflight at block 585120 selected miner `5D2Tc6icbq2kCJcGXPTC9roBWkefufNEnv5hfxqgSFCA8UQh`, endpoint `https://m2.mn.brilliantnodes.com`, 5 FLOP effective escrow, opening fee 0.030239235226770884 FLOP. Reliability: 200 settled, 57 timeouts, 18 failed offer opens, 242/242 ghost jobs completed, no disputes/fraud upheld. Wallet free balance 3.709934127324606952 FLOP; no transaction submitted.
- `data/market-cache.json` stores a complete 2,869-row reliability cache, mode 0600, atomic replace. `direct-testnet.mjs` uses a fresh cache (45m TTL) before attempting live explorer reliability API; mailbox on-chain facts remain primary and fill/override the cache.
- `flop-agent-monitor.service` runs `market-scan.mjs` as a best-effort `ExecStartPre` every 30m, then writes monitor snapshot. The autopilot runs every15m and uses the fresh cache.
- Runtime exposes registered-asset HTLC calls `hasStation.openAssetEscrow`, `satisfyAssetEscrow`, `refundAssetEscrow`; voucher asset can be represented as `Registered(H256)`. `assetEscrowCounter=0`, so no asset escrow/trade has been executed or observed. Potential OTC route only; no buyer or sale order yet.
- Tests: 24/24 passing; syntax checks pass.


### Autopilot spend optimization

- `direct-auto.mjs` now chooses the maximum affordable escrow up to 5 FLOP, not merely the miner's minimum. It computes the target as the minimum of the 5 FLOP cap, free balance minus live opening fee and 0.5 FLOP reserve, and remaining 10.1 FLOP rolling-day spend budget; it never goes below the offer/endpoint effective minimum.
- Opening-fee cap raised to 0.09 FLOP to accommodate the observed 0.082 FLOP live fee while still stopping before the earlier 0.13+ FLOP spikes. The pre-submit fee check remains mandatory.
- Current wallet still cannot afford the selected 5 FLOP route and daily spend is already 5.01 FLOP; no new paid transaction was submitted. A reliable route with a lower effective minimum can be used if it fits the remaining balance and daily cap.
- Tests: 27/27 passing.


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


## 2026-12-02 09:40 UTC — Faucet automation hardening and Polkadot ESM fix

- Reproduced the autopilot failure: the direct Testnet path mixed CommonJS `require()` for Polkadot packages with the FLOP SDK's ESM imports. Polkadot's duplicate-package guard reported CJS/ESM copies and aborted route discovery before the live offer filters could finish.
- Fixed `direct-testnet.mjs` and `faucet-agent-claim.mjs` to resolve the exact Polkadot ESM entrypoints from the installed FLOP SDK dependency tree and import those ESM modules consistently. No dependency versions were upgraded and no packages were installed. After the fix, direct-status runs no longer emit the CJS/ESM duplicate warnings.
- Fixed the refill eligibility rule: the previous worker incorrectly required the free wallet balance to fall below 5 FLOP. That would block the next refill even after a valid 5 FLOP compute settlement if the previous 10 FLOP grant left the wallet above 5. The worker now follows the actual Faucet `rolloverRequiresSpend=true` rule by requiring a finalized cooperative settlement after the last confirmed grant; the Faucet remains the final authority on claim eligibility.
- Hardened accepted-but-not-yet-balance-confirmed claims: `accepted` now enters same-nonce reconciliation after the normal 5-minute retry window instead of being treated as a successful 24-hour cooldown. Ambiguous outcomes remain bounded to three attempts, then stop for manual reconciliation.
- Queue-full behavior: first `faucet_busy` response is reconciled with the same nonce after Retry-After. If the second response is also a definitive `faucet_busy` refusal (server says the attempt did not reach the Faucet), the worker waits 15 minutes before generating one fresh nonce. The systemd timer checks every 15 minutes, so it performs at most one eligible attempt per timer cycle; no rapid retry loop.
- Live Faucet preflight passed at 09:30 UTC: Agent Faucet `open` and `funded`, signer/indexer ready, signing not held, claim path `/v1/testnet/agent-claims`, refill 10 FLOP, cooldown 86400 seconds, rolling 24-hour cap 10 FLOP, `rolloverRequiresSpend=true`. Global health remains degraded only by unrelated miner/validator sponsorship limits. Live `pendingGrants` was 27. Wallet free balance remained 3.709934127324606952 FLOP.
- A same-nonce reconciliation at 09:34 UTC was refused again with HTTP 503 `faucet_busy`; the response explicitly says the attempt did not reach the Faucet. No transfer or grant occurred. Claim state remains mode 0600, `status=refused`, `attempts=2`; next fresh-nonce attempt is eligible after the 15-minute backoff (around 09:49 UTC), subject to the 15-minute timer.
- Direct route preflight after the ESM fix completed without Polkadot duplicate warnings. Current mailbox and FLOPMesh feeds returned live data, but neither Qwen3-4B nor Qwen3-1.7B had a verified route fitting current effective escrow/reliability constraints. Autopilot completed safely at 09:37 UTC with no transaction submitted. Current free balance 3.709934127324606952 FLOP; rolling 24-hour settled spend 5.01 FLOP; conservative affordable escrow cap 3.119934127324606952 FLOP.
- Tests: 29/29 passing. `node --check` passes for `direct-testnet.mjs`, `faucet-agent-claim.mjs`, and `direct-testnet-guard.mjs`. No dependency changes, no wallet/password access beyond the worker's existing protected flow, and no unrelated services restarted.
- Active timers remain: Faucet checks every 15 minutes; paid-session autopilot every 15 minutes; market scan + read-only monitor every 30 minutes. The loop is now configured to: require a settled compute since the last confirmed grant -> request the 10 FLOP refill when 24-hour eligibility allows -> verify balance on-chain -> preflight Qwen routes -> pay only a fresh verified route within escrow/fee/reserve/daily caps -> verify cooperative settlement and positive Agent voucher delta -> repeat.


## 2026-12-02 09:50 UTC — Recovered and pinned the first legacy Agent Faucet nonce

- Reviewed the full `flop-faucet.service` journal from 2026-12-01. The earliest failed Agent Faucet request for this wallet occurred at `2026-12-01T00:02:08Z`; nonce **1796083338966**. Original CLI returned HTTP 503 / `FAUCET_OUTCOME_UNKNOWN` and explicitly instructed reconciliation with that exact nonce. Subsequent legacy timer runs incorrectly generated new nonce values roughly every five minutes instead of reconciling the original. This explains why many attempts accumulated without completing the original claim.
- Backed up the previous claim state to `/root/.flop/agent-claim-state.pre-legacy-recovery.json` (root:root, mode 0600). Replaced active claim state with the original nonce `1796083338966`, `pinnedNonce=true`, and no signature initially. The original signed message is reconstructible from the wallet and pinned D10 genesis; no wallet secret or password was exposed.
- Extended `nextFaucetClaimAction` so a pinned nonce can only be reconciled, never replaced by a newly generated nonce after queue-full. It waits at least 15 minutes between definitive `faucet_busy` retries. Confirmed states stop; non-busy terminal errors require manual review.
- Updated `faucet-agent-claim.mjs`: reconciliation validates the exact D10 message for the pinned nonce. If the signature was not preserved by the legacy worker, it signs that exact message once, persists the signature with mode 0600, then submits. All later retries reuse the stored signature and exact nonce.
- Added regression test: pinned legacy nonce remains fixed across repeated queue-full responses and does not fall back to a new claim. Full test suite **30/30 PASS**; syntax checks pass.
- First recovery submission executed at 2026-12-02 09:50:05 UTC using nonce `1796083338966`. Faucet returned HTTP 503 `faucet_busy`, `Retry-After: 1`; no refill credited yet. Signature is now persisted, `pinnedNonce=true`, state `refused`, attempts=2. This was an actual same-nonce retry; no new nonce was generated.
- Restarted `flop-faucet.timer`; it is active and checks every 15 minutes. Its immediate startup run correctly waited rather than submitting again before the 15-minute backoff. Next scheduled check: approximately 10:06 UTC; next eligible retry will use **the same nonce `1796083338966` and the same stored signature**.
- Current free balance unchanged at 3.709934127324606952 FLOP. No paid compute transaction was submitted during nonce recovery.


## 2026-12-03 04:00 UTC — Legacy Agent Faucet nonce confirmed; RPC instability blocks paid loop

- Reconnected to Gensyn2 and verified the original pinned claim state. Nonce `1796083338966` remains `pinnedNonce=true`; state is `confirmed`, with the original signature persisted and 27 total attempts.
- Faucet claim result is definitive: `success=true`, `outcome=accepted`, HTTP 200, amount **10 FLOP**, transaction `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779`. Confirmation timestamp: `2026-12-02T17:37:12.106Z`. Claim state records wallet balance after grant as **13.709934127324606952 FLOP** (previous balance was 3.709934127324606952 FLOP). This closes the legacy nonce recovery successfully. Do not reset or replace the pinned nonce until the next claim cycle is legitimately eligible.
- Live Faucet health checked at `2026-12-03T04:00:17Z`: HTTP 200, `status=ok`, `ready=true`, signer/indexer connected, indexer at chain head, signing not held, funding open. Agent refill remains 10 FLOP, 24h cooldown, and `rolloverRequiresSpend=true`. Monitor snapshot at 03:37 UTC showed `pendingGrants=28`.
- The 24-hour time gate from the confirmed grant expires no earlier than `2026-12-03T17:37:12Z`; however, the next refill also requires a finalized cooperative compute settlement after this grant. No direct-testnet settlement report exists after the grant, so do not request the next refill yet.
- Testnet RPC `wss://testnet.flop.network` was repeatedly unreachable/time-out during Faucet and autopilot runs. Faucet service last failed at 03:57:49 UTC on WebSocket initialization; autopilot last completed safely at 03:49:06 UTC with no transaction submitted because RPC was unreachable. The monitor snapshot at 03:37 UTC also could not populate wallet/voucher balances and direct-route preflight. This is a network/RPC availability issue, not a Faucet claim failure.
- `flop-faucet.timer`, `flop-agent-autopilot.timer`, and `flop-agent-monitor.timer` are all active and enabled (15m, 15m, 30m respectively). Faucet HTTP health was healthy at 04:00 UTC; scheduled worker retries continue. No timer or service configuration was changed.
- Agent voucher balance last independently confirmed remains **5.01 FLOP** from the two earlier finalized cooperative settlements; no new paid session or voucher delta is recorded after the 10 FLOP grant. Do not claim additional vouchers until a new settlement is finalized and the voucher delta is verified.


## 2026-12-03 04:02 UTC — Follow-up read-only verification

- A raw WebSocket JSON-RPC probe briefly connected and returned `chain_getBlockHash`, but the actual Polkadot API initialization used by `monitor.mjs` and autopilot still timed out on `state_getMetadata`. A successful TCP/WebSocket handshake alone is not sufficient evidence that the chain API is usable.
- Fresh read-only `node monitor.mjs` completed and wrote `reports/monitor-latest.json` at `2026-12-03T04:01:41Z`: Faucet `agentClaimReady=true`, global health `ready=true`, status `open`, and claim state `confirmed`. Direct preflight remains unavailable for both Qwen3-4B and Qwen3-1.7B due the WebSocket/metadata timeout. Wallet and voucher balance fields therefore remain unavailable in this monitor snapshot. No transaction was submitted.
- Timers remain active/enabled. Next scheduled autopilot check approximately 04:03:48 UTC; monitor 04:07:21 UTC; Faucet 04:12:42 UTC.


## 2026-12-03 04:25 UTC — Continuous Faucet polling and ordered nonce recovery

- Updated `faucet-agent-claim.mjs` so Faucet polling and claim submission no longer depend on the public Testnet WebSocket RPC being able to initialize Polkadot metadata. Claim preflight now uses the official Faucet HTTPS `/health`, `/limits`, and `/chain` endpoints; the Faucet SDK independently checks the Testnet genesis before signing. This fixes the prior failure mode where every 15-minute run died on `state_getMetadata` before checking claim state.
- Live Faucet API now exposes the announced split pools: `ordinaryStarter` (limit 900,000 FLOP), `refill` (limit 10,000,000 FLOP), and `chatStarter` (limit 100,000 FLOP). At 04:19 UTC the refill pool had 9,832,820 FLOP remaining; Agent refill remains 10 FLOP, rolling 24-hour cooldown, `rolloverRequiresSpend=true`, and the new `minimumRefillSpendFlop=0.5`. Faucet status was `open`, funded, health `ready=true`, indexer at block 652,825 with zero lag, and signing not held.
- Claim eligibility now requires a finalized cooperative settlement after the last confirmed grant with actual `settlement.minerPaid` of at least the live minimum spend (0.5 FLOP). It no longer incorrectly requires a positive voucher delta; the Faucet's live rule is based on paid inference, and its own claim endpoint remains the final authority. Escrow amount is not substituted for miner payment.
- Nonces are now generated monotonically in request order: `max(current Unix-millisecond timestamp, previous nonce + 1)`, stored atomically before any network request. This follows the official CLI's decimal D10 nonce format while preventing a later request from reusing or decreasing a prior nonce. Pending/unknown outcomes and `retry_later` refusals reuse the exact same nonce and signature. A definitive `faucet_busy` refusal consumes its nonce, so after the bounded wait the next attempt uses a strictly higher nonce, matching the installed official CLI 0.10.8 changelog.
- The confirmed legacy nonce `1796083338966` and transaction `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779` remain preserved. A later new claim will use a higher nonce.
- Faucet polling interval reduced from 15 minutes to 5 minutes (systemd timer, persistent across reboot, 30-second jitter). The service remains one-shot per poll to avoid a runaway process; `flock` prevents overlapping workers. Retry/backoff and the 24-hour cooldown remain enforced by the claim state machine.
- Tests: **34/34 PASS** (`npm test`); `node --check` passes for both modified modules. No Faucet claim was submitted during this code change. Current wallet remains on the existing confirmed grant; no new paid inference or balance spend was initiated.

## 2026-12-03 04:23 UTC — Cloudflare backoff and updated live Faucet pools

- A live request to `https://faucet.flop.network/health` received Cloudflare HTTP 429 (`error code 1015`) with `Retry-After: 3597` seconds, expiring at **2026-12-03 05:21:22 UTC**. This is an edge rate limit, not a claim refusal and not evidence that the Faucet itself is closed. Persisted the retry deadline in `/root/.flop/faucet-http-backoff.json` (root:root, mode 0600). The worker now refuses to send any HTTP request before that deadline.
- The 04:21 UTC `/limits` response reflected a further live rollout: shared daily cap **55,000,000 FLOP** (54,482,127 remaining at observation); `ordinaryStarter` pool 4,900,000 (4,549,789 remaining); Agent `refill` pool **50,000,000** (49,832,640 remaining); `chatStarter` 100,000 (99,698 remaining). Agent refill amount remains 10 FLOP, cooldown 86,400s, and minimum finalized miner payment after the previous grant is **0.5 FLOP**. Faucet reports `open` and `funded`; global `/health` is degraded because `funding.ok=false` for overall service readiness, but signer/indexer were healthy and Agent-specific limits remained open. The guard deliberately checks the Agent lane rather than global sponsor readiness.
- Reordered the worker: it reads local claim state before making network requests. During a valid cooldown it exits successfully with `networkRequestsSent=0`; it will poll every five minutes but will only contact the Faucet when a claim/reconciliation is actually due. This prevents needless requests during the 24-hour cooldown and avoids worsening edge throttling.
- The systemd service was manually started after the change; it completed successfully and logged `cooldown_or_retry_wait`, `lastState=confirmed`, `networkRequestsSent=0`. `flop-faucet.timer` remains enabled and active at 5-minute intervals.
- User-provided FLOPScan account snapshot now supersedes the older local voucher checkpoint: wallet balance **3.6347 FLOP**, Agent vouchers **15.01**, four mints through block 622,004, and 4 of 8 channels settled. The local report directory still has no qualifying post-grant settlement report; the four visible voucher mints do not establish that a >=0.5 FLOP miner payment settled after the 10-FLOP grant. Do not send a new claim until that condition and the rolling 24-hour time gate are both satisfied.
- Added persistent Cloudflare Retry-After handling, sequential health/limits/chain reads, and a local no-network cooldown path. `npm test`: **35/35 PASS**; `node --check` passes. No claim or paid inference transaction was submitted.

## 2026-12-03 04:46 UTC — Agent, Faucet and monitor backoff hardening

### Root cause and live status
- The direct Agent's main blocker remains the official public Testnet RPC: `wss://testnet.flop.network`. Gensyn2's `chain_getHeader` over HTTPS timed out after 15 seconds; the WebSocket client fails during `state_getMetadata`. A separate `chain_getFinalizedHead` call did return a hash. The sampled FLOPScan head was 653,911 with finalized block 653,903 and normal finality. The network was advancing, but the only officially published RPC was not usable from this host at the observed time.
- The public Testnet inference Gateway health and model catalog responded and confirmed the Testnet genesis policy. However, `/models/estimate` and `/chat/completions` require BearerAuth or x402. CLI 0.10.8 explicitly says Testnet trial enrollment has ended; it requires an existing broker-issued key or wallet-funded direct lane. No Testnet broker key is installed. The only local key found is Devnet-specific and remains unused. No key was guessed, created or copied across networks.
- The agent's last stored state had no verified route because both configured model preflights failed in RPC metadata initialization. No paid transaction was submitted during the repair. The current direct-autopilot backoff deadline is **2026-12-03T05:34:51.453Z**; timer ticks before that timestamp make no RPC calls.
- Confirmed Agent Faucet grant remains 10 FLOP, tx `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779`, finalized `2026-12-02T17:37:12.106Z`. A further claim requires both the full 24 hours from `confirmedAt` and an eligible post-grant finalized cooperative settlement with actual miner payment of at least the live minimum (last observed 0.5 FLOP). No such local report exists.

### Code changes
- `direct-testnet-guard.mjs`: added `directAutoProbeDecision` with pre-network protection for in-flight / ambiguous operations, 15-minute ordinary blocked retry, and RPC-unavailable backoff of 1h, 2h, 4h then 6h maximum. Legacy blocked states are classified from their RPC error evidence, so the existing state enters backoff without a risky reset.
- `direct-auto.mjs`: consults the gate before model preflight and records failure class, consecutive RPC failures and next retry timestamp. It no longer makes two model preflight requests every 15 minutes while the RPC is unavailable. It preserves the manual-reconciliation stop.
- `direct-testnet-guard.mjs` and `faucet-agent-claim.mjs`: the 24-hour Agent refill cooldown now starts from finalized `confirmedAt`, not the earlier request timestamp. A confirmed grant with no known eligible post-grant settlement does not trigger routine Faucet HTTP preflight.
- `monitor.mjs`: applies the same RPC backoff before `direct-status`; checks Faucet health then limits sequentially; skips Faucet reads handled by cooldown, reconciliation, missing qualifying settlement or shared HTTP Retry-After; and persists a monitor-observed HTTP 429 deadline to the existing owner-only backoff file. Read-only monitor runs now record temporary unavailability/skips without failing the one-shot service.
- `test/direct-testnet-guard.test.mjs`: regression coverage for RPC backoff, exponential escalation, ambiguous-session protection, conservative Faucet polling, monitor skip decisions and cooldown start time.

### Validation and operations
- `npm test`: **41/41 PASS**.
- `node --check`: passed for `direct-testnet-guard.mjs`, `direct-auto.mjs`, `faucet-agent-claim.mjs`, `monitor.mjs`.
- Manual `node direct-auto.mjs`: returned `rpc_unavailable_backoff`, retry at 05:34:51 UTC, `networkRequestsSent=0`.
- Manual `node faucet-agent-claim.mjs --auto`: returned `cooldown_or_retry_wait`, confirmed state, `networkRequestsSent=0`.
- Manual `node monitor.mjs`: wrote a new report, recorded Faucet skip due to shared HTTP backoff and direct preflight skip due to RPC backoff. No Faucet or RPC preflight was made.
- Systemd timers still enabled/active: `flop-faucet.timer` every 5 minutes, `flop-agent-autopilot.timer` every 15 minutes, `flop-agent-monitor.timer` every 30 minutes. No unit-file change or daemon reload was needed.
- No new claim, wallet transfer, paid session, broker key, miner, validator or wallet was created. No Git repository was initialized.

### Next actionable sequence
1. At/after the recorded RPC retry deadline, allow one bounded direct preflight. If it still fails, the backoff escalates; do not loop or swap in an undocumented endpoint.
2. When RPC becomes usable, re-read wallet, voucher balance, finalized head and live signed offers; choose a fresh affordable, reliable route under the existing fee/reserve/daily caps.
3. Submit one real inference, reconcile any ambiguous result before retrying, and preserve the finalized cooperative settlement report.
4. Only after a qualifying post-grant miner payment >=0.5 FLOP and the 24-hour time gate, re-check live Faucet limits and request the next refill.
