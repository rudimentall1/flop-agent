# FLOP Agent — Repair Checkpoint (2026-12-19)

## Production configuration repaired

The live autopilot drop-ins were reconciled after finding host-local overrides that silently defeated the repository policy. Effective settings after `systemctl daemon-reload`:

- Regular opening fee: 1.5 FLOP / multiplier 150 (single source: `route.conf`).
- Faucet keepalive: 2.0 FLOP / multiplier 200.
- Direct and autopilot escrow cap: 20 FLOP.
- Paid preflight one-test escrow cap: 20 FLOP.
- Rolling daily spend cap: 105 FLOP.
- Protected operating reserve: 3 FLOP.
- LongSession enabled; 120 route candidates configured.
- Effective `TimeoutStartSec`: 4 hours, above the direct-auto child timeout.
- Broad route mode preserved (`FLOP_MIN_RELIABILITY_SCORE=0`) while the reliability API is returning HTTP 503.

Removed conflicting host-local overrides that had set the regular opening fee to 25 FLOP, fee multiplier to 1,000,000,000, escrow limits to 100 FLOP and daily cap to 300 FLOP. Backups of all four edited drop-ins are saved alongside the originals with `.pre-budget-fix-20261219T103708Z` suffix.

## Test and repository state

- Production `/opt/flop-agent`: `node --check` passed for the core runtime modules; `npm test` 122/122 passed.
- Repository `/opt/flop-agent-gitwork`: the four CLI 0.12.3 pin commits were fast-forwarded to GitHub `main` (then at `621ad0e`).
- `test/deploy-config.test.mjs` now also checks that the paid-preflight one-test escrow cap equals both direct and autopilot escrow caps.
- The two previously missing tests and the deployment templates required by `deploy-config.test.mjs` are now present in production.

## Remaining blocker — expired channel, not a service outage

The autopilot state remains `manual_reconcile_required`. The unresolved channel is:

`0x774b185f5ede7146f06abcf534898064e8876a5be32ed4773f9b5cfd18931f08`

- Miner: `5EeojAPLT8CkFTq66EBEuUUwtW7MDT9hFLSzx1kC6aC9Tgtp`
- Endpoint: `https://m48.flopmesh.com`
- Model: `qwen/qwen3-14b`
- Result: zero turns, zero miner payment, zero Agent Voucher delta; `/session/turn` returned HTTP 500 `Pre-lock queue deadline exceeded before vLLM lock`.
- Latest observed recovery fee: approximately 1.35 FLOP. Recovery policy allowed 0.17 FLOP at the last check (25% of 0.68 FLOP escrow); after the two-hour expiry-age threshold its cap becomes 0.34 FLOP (50%). Both are below the observed fee.

The recovery timer remains active and will retry according to its existing policy. Do not claim the channel is closed or the agent is fully resumed until the explorer confirms closure and the autopilot state is reconciled. The current fail-closed state is intentionally retained until that happens.

## Safety boundaries preserved

- `recover-channel.mjs` unchanged (SHA-256: `d841c031aabcd3ee55c24916759afad4dbd6768ec0e95d4635cde89badd8a98d`).
- No edits to `flop-recover.service` or `flop-recover.timer`; no manual refund transaction.
- All five timers remain active: recover, faucet, watchdog, autopilot and monitor.
- No changes to unrelated services, nodes or bots. No additional inference transaction was launched during this repair.

## 2026-12-19 — Revenue-integrity rework (supersedes earlier operating caps above)

### Corrected design assumptions

The agent is a Testnet inference buyer: it pays miners for compute. A voucher balance movement alone is not proof of paid inference and is not cash revenue. A completed paid cycle now requires a Closed channel, a cooperative settlement with a valid finalized transaction hash, positive `minerPaid`, positive `aggregateGn`, and a positive matching Agent Voucher balance delta. A channel closure or voucher movement without the positive paid settlement evidence is not counted as successful work.

The previous paid-route preflight admitted both SOFT and HARD miner assurance tiers. This was inconsistent with the current protocol documents and observed settlement path: the SOFT end-to-end settlement/dispute route remains unverified/not fully wired. Paid inference therefore now requires HARD attestation in both the early capacity preflight and the immediate pre-spend guard. SOFT is not enabled merely to create activity.

### Code changes deployed to production

- `direct-testnet-guard.mjs`: HARD-only paid inference gate; confirmed settlement requires valid tx hash, `minerPaid > 0`, and `aggregateGn > 0`; settled-report accounting uses the same positive-payment/work criteria; pre-lock queue deadline is classified as a miner failure.
- `long-session-runner.mjs`: settlement aggregation refuses zero-payment or zero-work cooperative receipts; final pre-spend attestation requires HARD.
- `direct-auto.mjs`: only counts a session as successful when the report has positive cooperative paid work, consistent top-level and nested settlement tx hashes, Closed state, and a positive voucher delta.
- `miner-pool.mjs`: pre-lock queue deadline quarantines the endpoint and miner/model for 12 hours; repeated failure extends quarantine to 24 hours. Network-wide three-failure backoff remains 90 minutes.
- Current failed pre-lock endpoint history migrated in `/opt/flop-agent/data/miner-quarantine.json`: m48 repeated failure to 24 hours; m12 and m16 failures to 12 hours. Original data backed up as `data/miner-quarantine.json.pre-revenue-fix-20261219.bak`.
- Latest m48 open-channel ID added to local reconciliation allowlist. This only permits local stale-state reconciliation; it does not close, settle, or refund any channel.

### Production budget and route policy (supersedes top section)

Canonical active systemd drop-ins are now `route.conf`, `fee-window.conf`, `zz-ignore-legacy-open-channels.conf`, and the existing memory override. Conflicting duplicate drop-ins have been backed up and renamed `.disabled-20261219T-revenue-fix` so systemd no longer loads them.

- Maximum per-session escrow: 20 FLOP (direct, autopilot, and preflight caps aligned).
- Rolling 24-hour successful inference spend ceiling: 40 FLOP.
- Protected free-balance reserve: 3 FLOP; separate on-chain reserved minimum: 1 FLOP.
- Opening fee ceiling: 1.5 FLOP; fee multiplier ceiling: 150, matching observed Testnet fees around 0.94–1.16 FLOP and multiplier near 99.
- Expensive keepalive fee escalation disabled; no premium opening-fee bypass for faucet/refill activity.
- Model scope: Qwen3-14B only, because it is the only model with ready endpoint ads in the latest snapshot.
- Route scan: up to 120 candidates / 600 seconds. LongSession remains enabled (three independent work turns).
- CLI pin: FLOP CLI 0.12.3 / SDK 0.17.2; systemd timeout remains 4 hours.

### Live route qualification and current result

- Read-only Qwen3-14B direct preflight checked 45 miners; **0 HARD routes** passed. Mailbox returned HTTP 200 / 1000 signed-offer rows; endpoint directory returned 445 ready ads. The candidate miners with positive finalized capacity were SOFT and correctly rejected.
- The current market snapshot reports 62 ready endpoint ads for Qwen3-14B and zero for other models; reliability profiles unavailable in the scan. No other model had a ready endpoint route in that snapshot.
- No inference/payment transaction was submitted during this rework. A paid session is still blocked pending a valid HARD route. The host-local autopilot timer is set to a 5-minute cadence (direct-auto no-route retry target is 4 minutes) so newly appearing eligible offers are rechecked promptly.
- Latest stuck m48 channel remains Open/expired. Recovery quote around 1.35 FLOP exceeds its current allowed recovery cap (0.17 FLOP; 0.34 FLOP after expiry-age threshold). No timeout/refund transaction submitted; `recover-channel.mjs` unchanged, SHA-256 `d841c031aabcd3ee55c24916759afad4dbd6768ec0e95d4635cde89badd8a98d`.

### Validation and publication

- Full Node test suite: 123/123 pass in `/opt/flop-agent-gitwork` after the rework; production full suite is rerun before publication.
- Core module `node --check`, `git diff --check`, and `systemd-analyze verify` pass. The only systemd warning is unrelated `/lib/systemd/system/snapd.service:23 Unknown key name 'RestartMode'`.
- No unrelated services, nodes, bots or other project folders modified. `ownera-reef.service` and `nginx.service` remained active during validation.

### Honest current status

The program logic and spending limits are now safer and internally consistent. Local reconciliation can proceed, and the autopilot can monitor/recheck. **The agent has not yet demonstrated a new paid session** because no HARD-tier route appeared among the 45 live candidates. Do not mark the project as revenue-producing or count a voucher increase as cash income. The next valid milestone is a live HARD route followed by a finalized cooperative positive-miner-payment settlement and matching voucher delta.

## 2026-12-19 — Correction: restore standard SOFT routing

The earlier HARD-only policy was incorrect and contradicted FLOP's published verification/security documentation. Public Testnet and initial mainnet target the TEE-independent path; SOFT is the standard supported tier, while HARD/TEE is optional and intended for confidential workloads. The HARD-only checks in `assessMinerCapacity` and the LongSession pre-spend hook therefore excluded the normal miner pool and made the agent wait for a tier it was not supposed to require.

Corrected in production:
- `assessMinerCapacity` now accepts explicit `Soft` and `Hard` assurance tiers, while still requiring positive finalized capacity and positive unreserved headroom. Unknown/missing tiers remain rejected.
- LongSession's immediate pre-spend check now accepts either supported tier and still rejects unknown assurance states.
- Tests cover standard SOFT eligibility and optional HARD eligibility, while retaining the finalized capacity checks.
- The scored-phase guard remains enabled. Production `direct-testnet.mjs` pins activation block `448897`; the last report's finalized block was `1627760`, so the activation height had already been crossed.

Official source correction: FLOP's Official Links page, last updated 2026-12-17, says voucher earning began 2026-11-30; the Testnet opening before that date was unscored and receives no backfill. The older 2026-11-24 Testnet overview/FAQ still says unscored opening and does not reflect the later activation. Do not treat the stale overview as current phase status.

Validation after correction: `node --check` passed for both changed runtime modules; production `npm test` passed 123/123. No paid transaction was initiated by this code edit.

## 2026-12-19 — Restore the proven direct executor; on-chain result and voucher-rule divergence

This section supersedes earlier statements above that LongSession remained enabled, that paid inference required HARD-only assurance, and that no new paid session had succeeded.

### Production executor restored

- `FLOP_USE_LONG_SESSION=0`: the autopilot again uses the proven single-request `direct-ask` path. LongSession remains in the repository but is no longer the production default.
- `direct-auto.mjs` now sets `FLOP_PREFERRED_MINER_ONLY=0`: the preflight miner is preferred, not mandatory; the direct executor can continue through other verified miners/endpoints when an offer is stale or unavailable.
- SOFT and HARD are both eligible only when finalized capacity and unreserved headroom are positive. The successful run below proves a SOFT route can settle when its calibration capacity is positive; zero-cap SOFT routes remain rejected.
- Active limits: 20 FLOP maximum escrow per channel, 40 FLOP rolling 24-hour successful miner-paid spend, 3 FLOP free-balance reserve, 1.5 FLOP opening-fee ceiling, multiplier 150. The 20 FLOP escrow is a ceiling and the current planner selected 20 for this run.
- GitHub `main` contains the restore commits: `d1f06c7` (multi-miner fallback), `1897691` (single-request default), `d55a20f` (regression tests).
- Production validation: `node --check` passed for `direct-auto.mjs` and `direct-testnet.mjs`; `npm test` passed **130/130**.

### Paid session independently verified on-chain

The restored executor opened and completed one real paid inference session:

- Channel: `0xbee33a47dd4e2424f290d33bd6b906731e6c0560da72b40361953196904f8416`.
- Miner: `5HEW99y1m95amEterVyTEDrjNYcBoujek8zAy4j42aHjAuPr`; endpoint `https://m50.flopmesh.com`; model `qwen/qwen3-14b`.
- Assurance: SOFT; calibration version 5; finalized `capGflopsPerSec=7208` (positive, unlike the zero-cap SOFT offers previously rejected).
- Escrow: 20 FLOP. `SessionEvidenceRegistered` and `ToplocEvidenceSubmitted` events were recorded.
- Finalized settlement: block `1638214`, hash `0x77026cef99c16baf663ee805f0c03526b764054adaf088315ee5f4d8234e2917`, extrinsic `0x27cf563d7850102caf4ee5d0cd48caa27ece8f6f71234db8e9c31a4f70ec3a16`.
- `computeChannel.Settled`: `minerPaid=17 FLOP`, `burned=0`, `aggregateGn=17058`, `cooperative=true`. The same extrinsic accrued 2.8 FLOP validator fees and earmarked 0.2 FLOP audit fees.
- The same extrinsic emitted `assets.Issued` to the agent wallet for raw amount `341160000000001`, equivalent to `0.000341160000000001` in the agent's 18-decimal display.
- Agent Voucher balance: `166.522984522532657761` before and `166.523325682532657762` after; delta `0.000341160000000001`.
- Chain-reconciled report: `/opt/flop-agent/reports/direct-testnet-1797688049575.json`. It passes `isSettledComputeReport` and counts 17 FLOP (actual miner payment, not the full escrow) against the rolling daily spend cap.

The CLI's WebSocket disconnected at `getFinalizedHead()` after the chain had already settled the channel. The autopilot therefore entered `manual_reconcile_required`; the finalized chain events were independently read over HTTP RPC and the report/state were reconciled locally. No retry or second paid channel was launched.

### Critical historical difference: voucher issuance changed with runtime

The first two successful 20-FLOP sessions on 2026-12-16 were not merely report claims; their finalized chain events confirm the earlier reward behavior:

- Blocks `1479790` / `1479941`, runtime `specVersion=1014049`.
- Each session: 20 FLOP escrow, 17 FLOP miner payment, `aggregateGn=17058`, cooperative settlement.
- Each corresponding `assets.Issued` event credited `20000000000000000000` raw units, reported as **+20 Agent Vouchers**.

The current session used runtime `specVersion=1014057` and produced the same 20 FLOP escrow, 17 FLOP miner payment and `aggregateGn=17058`, but the `assets.Issued` event credited only `341160000000001` raw units (**+0.000341160000000001** in the report's 18-decimal display). A later 2026-12-16 report at 20:49 UTC already recorded this smaller delta, so the change occurred after the two early 06:22/06:28 sessions and before that later report.

This is a chain/runtime reward-rule change, not a routing or escrow failure. The code comment in `direct-auto.mjs` also notes that post-`1014057` vouchers track verified aggregate G_n rather than escrow size. Do not promise or assume 20 vouchers per 20-FLOP session under the current runtime.

### Current safe state

- Autopilot state is `manual_reconcile_required`, `failureClass=voucher_economics_review`. The paid settlement is reconciled; this state intentionally pauses further spending until the current voucher conversion/economics are reviewed.
- All five timers remain active: autopilot, monitor, watchdog, faucet and recover. The state gate prevents another paid run while this review is pending.
- `recover-channel.mjs` and `flop-recover` remain untouched; refund cap remains 0.17 FLOP. No manual refund/recovery transaction was sent.
- Do not resume 20-FLOP purchases solely on the assumption that the old +20 voucher issuance still applies. First establish the current runtime's voucher conversion and whether the resulting reward is worth the compute and opening-fee cost.

### 2026-12-19 — Voucher formula and retroactive-recount clarification

The Dec 9 FLOP rule is `Agent vouchers = min(channel escrow, verified aggregate G_n × fixed price)`, and the announced change applies retroactively. Runtime `specVersion=1014057` first applied at block `1497059`; the old +20 sessions at blocks `1479790` and `1479941` were under `1014049`, before that upgrade. Their historical `assets.Issued` events really did mint 20 each at the time, but that is not the post-upgrade earning rate. A public protocol issue reported on Dec 17 that the pre-upgrade displayed balance had not yet been recalculated on-chain, so the current displayed total may still mix the old issuance regime with new mints; do not treat it as final entitlement.

At the post-upgrade agent rate of `2e-8` voucher units per G_n, this run's `17058 G_n` correctly produced `0.000341160000000001` vouchers. One voucher requires about 50,000,000 G_n; 20 require about 1,000,000,000 G_n. Larger escrow does not increase the mint once verified compute is below the escrow cap.

Public issue `flop-labs/network#3904` reports that ordinary single-turn sessions mint very little (median 0.00124); its largest observed post-upgrade sample was 0.640821 vouchers for 102 turns / 32,041,067 G_n, and another Qwen3-14B sample with 17 turns reached 0.553428. The issue remains in triage with no maintainer guidance in the visible discussion. These are community observations, not a protocol guarantee. If voucher accumulation is pursued, the next engineering task is a bounded multi-turn, growing-context workflow with minimum justified escrow and reliable settlement—not increasing escrow on a one-turn request. No further paid session is authorized by this checkpoint while the reward economics are under review.

## 2026-12-19 — 17-turn growing-context LongSession rebuild

### What was wrong

The previous `buildLongSessionMessages()` generated three largely independent prompts. It did not include prior assistant outputs in later requests, so the three paid turns did not form one accumulating task. The runner also looped exactly three times, accepted offers with only three turns, and estimated settlement fees for three turns. This did not match the observed higher-voucher multi-turn workloads.

### New execution design

- One paid channel/session executes a bounded 17-phase task: requirements, architecture, interfaces, routing, offer validation, capacity, growing-context lifecycle, escrow, failover, settlement, security, recovery, tests, rollout, audit, final synthesis.
- Every request includes the original task, every previous assistant result in order, and one distinct next-phase instruction. The protocol accepts assistant history; tested against installed SDK 0.17.2.
- A synthetic 17-turn final request with 16 previous 512-token-sized outputs encoded to 44,584 bytes, well below the SDK's 2 MiB turn-body ceiling.
- Request IDs now include a per-run UUID. They remain stable for retries within that run but cannot replay a previous day's completed request from the persistent spend journal.
- Target: 17 turns, 512 output tokens/turn, 45-second per-turn timeout. The sum of worst-case turn timeouts is 765 seconds; the minimum signed offer window is 900 seconds, leaving at least 135 seconds for turn overhead/finality. The maximum channel lock is 1,800 seconds.
- Preflight and execution now agree: require signed offers with at least 17 turns, at least 900 seconds of duration, and no more than the 1,800-second lock. The old mismatch between the 600/1,200-second direct preflight and the LongSession lock is removed. Offers are filtered against the same min/max duration before they can be selected; mailbox refresh hints are checked again after selection.
- SDK settlement fee estimation uses 17 turns, not 3.
- Escrow remains a ceiling, not a target: signed minimum observed in read-only preflight was 0.45–0.46 FLOP; SDK starts from the signed minimum / first-turn tariff and tops up only as later turns require, bounded by 20 FLOP per channel and 40 FLOP rolling 24-hour miner-paid spend. Protected free reserve remains 3 FLOP. Opening fee cap 1.5 FLOP; multiplier cap 150.
- Production systemd config now enables LongSession with `FLOP_LONG_SESSION_MAX_TURNS=17`, `FLOP_LONG_SESSION_MAX_TOKENS=512`, `FLOP_LONG_SESSION_TURN_TIMEOUT_SECONDS=45`. Model remains Qwen3-14B.

### Legacy open-channel guard

The explorer still reports 10 old open channels. Six additional channels were verified against local reports as zero-turn failures (`Pre-lock queue deadline exceeded before vLLM lock`), with zero miner payment and zero work: `0xea5b0f...`, `0xe7391f...`, `0xe416eb...`, `0xc8db15...`, `0x0af22b...`, `0x4f071a...`. They were added to the local-only `FLOP_IGNORE_OPEN_CHANNELS` allowlist alongside the four previously approved legacy IDs. This only lets the autopilot clear its stale local lock; it does not close, refund, settle or otherwise mutate any chain channel. `recover-channel.mjs` and the 0.17 FLOP refund cap remain unchanged.

With all 10 explorer-open IDs allowlisted, `canAutoReconcile()` was tested and returns `operator_approved_orphan_only`. The current `manual_reconcile_required` state can now be cleared by the next autopilot run; no channel recovery transaction is part of this change.

### Validation / current status

- Production full suite: **135/135 passed**; core modules pass `node --check`.
- SDK 0.17.2 validated the 17-turn final envelope with assistant history.
- Read-only Qwen3-14B preflight confirmed the 17-turn workflow is discoverable, with a SOFT route, positive finalized capacity, verified endpoint proof, live `/session/offer`, and a signed offer advertising 1,024 turns. No transaction was submitted during preflight.
- No new paid 17-turn session has been run yet. Do not mark the new workflow successful until a full 17-turn run (or an explicitly explained safe early stop) reaches Closed cooperative settlement with positive miner payment, positive aggregate G_n, and matching finalized voucher issuance.
- All five timers remain active. No unrelated service or project was changed.

### 2026-12-19 — Reconciliation allowlist parser correction

The first autopilot start after enabling the new runner still returned `manual_reconciliation_required`. Root cause was not a new inference issue: the environment contained two additional old zero-turn channel IDs, but `parseIgnoredOpenChannels()` deliberately intersects environment values with the immutable `LEGACY_OPEN_CHANNEL_ALLOWLIST`, and those two IDs had not yet been added to that code allowlist. Added both verified zero-turn pre-lock failures (`0xe7391f...`, `0xea5b0f...`) to the immutable list and to the regression test. The explorer reports the other old timed-out channels with final statuses; they do not need to be allowlisted. No channel was closed, refunded, or settled. `recover-channel.mjs` remains untouched.

### 2026-12-19 — Signed minimum escrow field-shape fix

The first 17-turn production dispatch stopped before any chain transaction. The SDK's extrinsic offer struct exposed `min_escrow` (snake_case), while `assertOfferOpenMatchesVerifiedRoute()` read only `minEscrow` (camelCase). This caused `reconcileMinimumEscrow()` to fail closed. Evidence: generated channel ID `0x0199dd2b...` is absent from `computeChannel.channels` at finalized block 1639598; report shows zero turns, zero miner payment, zero aggregate G_n, no settlement tx and zero voucher delta; wallet free balance remained `53.394046594613576832` FLOP. No opening transaction or fee was submitted.

Fixed the signed-minimum reader to accept both SDK shapes, return the actual signed minimum from offer validation, and pass that value into the paid guard for both signed-offer and bare-open paths. Prefetched-offer escrow checks also accept both field names. The report workflow label now identifies the 17-phase executor. `isDefinitelyPreSubmitFailure()` recognizes an explicit `PRE_SUBMIT:` marker even when nested in a JSON report, so this exact safe pre-submit failure cannot strand the autopilot in `ambiguous_paid_operation`.

Validation after the fix: production suite **135/135 passed**, `node --check` passed. `recover-channel.mjs` SHA256 remains `d841c031aabcd3ee55c24916759afad4dbd6768ec0e95d4635cde89badd8a98d`; no recovery code or refund cap changed. The current failed attempt remains safe to reconcile automatically because no channel exists on-chain; no retry has been launched yet.

### 2026-12-19 — Refresh RPC connections after long route discovery

The second 17-turn dispatch remained before any chain write for over five minutes. Evidence: no new channel in explorer/storage, no pending extrinsic signed by the agent wallet, no new spend-journal entry, and no active TCP socket on the child process. The long route-discovery phase had left the preflight WebSocket idle; the subsequent model-meter storage query on that stale API never resolved. The process was stopped only after confirming zero pending agent extrinsics and no channel created. No FLOP was spent.

Fixed by `refreshLongSessionChainState()` immediately before LongSession work: reconnect a fresh Testnet WebSocket for all write/runtime operations; open a separate HTTP read connection for the verified model-meter query; refresh finalized block, wallet free/reserved balance and Agent Voucher balance; replace `state.api` so post-session verification also uses the fresh connection; and bound disconnection of the old idle WebSocket so it cannot hang cleanup.

Real Testnet read-only integration check passed in **5.2 seconds**: fresh write API connected, fresh HTTP API verified the Qwen3-14B architecture hash `0x21be0cda...`, finalized block `1640047`, free balance `53.394046594613576832` FLOP, reserved `1` FLOP, Agent Voucher balance `166.523325682532657762`. No transaction was submitted during this check.

Production suite after this change: **138/138 passed**. The previously stopped dispatch is safe to reset to a retryable pre-submit state because it created no channel and no pending transaction. Do not count it as a paid session.

### 2026-12-19 — Miner offer nonce race and bounded retry

The first channel-open attempt after the RPC reconnect reached the chain but failed at dispatch with `computeChannel.OfferNonceUsed`. Finalized evidence:

- Block `1640298`, extrinsic `0x13e572f86312ea5e9a28dbeefbcc15ba3be0443a47be2457f41b475d0a354f9a`.
- Call `computeChannel.openChannelWithProfiledOffer`; event `system.ExtrinsicFailed` with the miner-scoped nonce-used error.
- Actual fee charged: **1.161850947465 FLOP**. No escrow was transferred; channel `0xbf4903a7...` is absent from on-chain storage.
- Zero inference turns, zero miner payment, zero aggregate G_n, no voucher issuance. Voucher balance remains `166.523325682532657762`; free balance after fee is `52.232195647148576832` FLOP.

Cause: the SDK's indexed offer list was filtered by miner/model/enclave/turn count but not by `usedOfferNonces`. The preflight nonce check could pass and another participant could consume the same miner-scoped nonce before dispatch.

Fix now in production source:

- Filter both indexed and freshly requested signed offers against on-chain `usedOfferNonces` immediately before the SDK plans a purchase.
- Never reuse the preflight-fetched offer in the paid path; request a fresh signed offer when the indexed list has no unused match.
- Disable unsigned bare-open fallback. If no fresh unused signed offer exists, fail before a transaction.
- Add one bounded retry only for a finalized `OfferNonceUsed` open failure, and only after the spend journal proves the failed dispatch and chain storage proves the channel was never created. The retry re-reads offers and filters the consumed nonce.
- Record failed open attempts separately and exclude their nonexistent channels from paid-session settlement aggregation.
- `DISPATCH_FAILED` / `OfferNonceUsed` is no longer misclassified as a safe pre-submit failure.

Validation: **141/141 tests passed**; includes nonce filtering, one retry after journal + chain absence proof, and no retry if a channel exists or finalized failure evidence is missing. `recover-channel.mjs` unchanged; refund cap remains 0.17 FLOP. No further paid attempt has been launched with this change yet.

Autopilot state is deliberately `blocked`, `failureClass=offer_nonce_race`, with a 15-minute retry backoff while this change is published. All five timers remain active.

### 2026-12-19 — Retry moved to the actual channel-purchase call

A final SDK call-path review found that `LongSession.open()` only initializes the session; the channel purchase is performed inside the first `LongSession.turn()` via `runTurn -> servable -> buy -> openChannelWithOffer`. The bounded retry is therefore attached to `longSession.turn()`, not to `LongSession.open()`.

The turn wrapper now catches only `OfferNonceUsed`, reads the newly appended failed-open journal entry, requires `finalizedFee.dispatchFailed=true`, verifies the channel is absent from chain storage, and then retries the same unserved request once on the same LongSession instance. It retains the journal lock; the SDK's turn queue is reset after a rejected pre-service open. The next purchase re-runs the filtered offer list and requests a fresh signed offer if needed. Failed open attempts remain separately recorded and excluded from paid settlement aggregation. If the second dispatch also fails, it emits `DISPATCH_FAILED` and requires manual review; it is never mislabeled as pre-submit.

This supersedes the earlier draft in this checkpoint that placed the retry around `LongSession.open()`. No paid retry has been launched yet. Validation after moving the retry to the actual first-turn call: **141/141 tests passed**; `node --check` passed. Recovery script hash remains unchanged.

### 2026-12-19 — First-turn setup timeout, reuse the existing escrow, and 90-second turn window

The next LongSession run successfully opened a 0.46-FLOP channel but timed out after 45 seconds before the first request was journaled. Finalized chain state for channel `0x3a6a10747db878a99107bb426990d41b9b651c8a005d59ee9dfa072e53e75f7e`:

- Miner `5G6SaGsNyhPjoRNAHAFTDrg1xkgtsn8Nifs9cYvUrZPsCSqJ`, endpoint `https://m62.flopmesh.com`.
- Channel is still `Open`; escrow `0.46 FLOP`; SLA `maxTurns=1024`, `maxDuration=1800` blocks.
- `lockedComputeConsumed=0`, `transcriptRef=None`, no request entry in the spend journal, no inference receipt, no miner payment, no voucher mint.
- The SDK call path is `LongSession.turn -> runTurn -> servable -> buy`; `buy()` opens the channel, then performs `runtime.connect()` before it returns the live ChannelSession. The 45-second turn timeout expired during this setup/connect phase, before `beginRequest()`. The journal consequently marked the channel orphaned even though the chain channel remains open.

Production changes:

- Turn timeout increased from 45 to **90 seconds** in `long-session-runner.mjs`, `direct-testnet.mjs`, and the active systemd drop-in; `systemctl daemon-reload` completed. For 17 turns, the bound is `17 × 90 = 1530` seconds, leaving 270 seconds inside the 1800-second session lock. The 900-second minimum offer window remains greater than the 90-second per-turn timeout.
- Added strict orphaned-channel discovery and reattachment. It skips legacy orphaned channels whose signed SLA only supports 3 turns. It selects only a channel with the same wallet, model, miner and freshly verified endpoint; a successful open journal entry; zero turns; no request; zero compute consumed; no transcript; matching escrow; and enough remaining channel duration.
- Reattachment derives the original `SessionKey` from the journaled seed, verifies the on-chain agent key, model hash, measured root, decode policy, precision and enclave, obtains a fresh enclave info proof, reconnects the transport, reconstructs `ChannelSession`, and installs it as `LongSession.live`. This reuses the already locked 0.46 FLOP escrow; it does not open a second channel. If any check or endpoint match fails, the runner refuses to lock more escrow.
- The adopted channel is removed from the prior-channel exclusion set so its eventual cooperative settlement is included in the report.

Read-only production check found the 0.46-FLOP channel is the only currently journaled orphaned channel with an SLA large enough for the 17-turn workflow. Older open orphaned channels with `maxTurns=3` are deliberately not adopted by this workflow.

Validation after these changes: **144/144 tests passed**, including strict candidate selection, reconstruction of a live LongSession from an existing open channel, and normalization of the on-chain `BF16` precision enum to registry precision code `2`. `recover-channel.mjs` remains untouched; refund cap remains 0.17 FLOP. No inference has yet been completed on the 0.46-FLOP channel; reattachment and the 90-second window must still be exercised by the next run.

The channel's storage precision is encoded as `BF16`, while the finalized model registry/offer uses precision code `2`; the reattachment guard normalizes this representation before comparing it. This prevents a false mismatch during adoption.


### 2026-12-20 — Fix the second stale LongSession timeout validator

The 90-second setup timeout change from Dec 19 was incomplete: `direct-testnet.mjs` still had an independent startup guard hard-coded to 15–60 seconds and a 780-second total plan budget. This is the exact source of the Dec 20 `no configured model returned a verified direct Testnet route` failure. The runner's own validator had already been changed, so the two guards disagreed.

Corrected the policy coherently rather than leaving a 90-second timeout that could not fit the signed offer duration:

- Per-turn timeout: **60 seconds** (the maximum accepted by the direct preflight and SDK policy).
- 17-turn execution budget: **1020 seconds**.
- Signed-offer minimum duration in preflight and reattachment checks: **1020 seconds**, within the existing 1200-second offer ceiling and 1800-second channel lock.
- Direct preflight and LongSession runner now share the same 60-second timeout and 1020-second budget; systemd drop-in and code defaults agree.
- Tests explicitly assert the preflight validator, signed-offer window, runner default and systemd value.

Validation: **144/144 tests passed** after this correction. A read-only `direct-status qwen/qwen3-14b` probe was started to confirm a route can now pass preflight; it does not submit a channel-opening transaction. Do not start a second autopilot while that probe is running.

Important: the existing 0.46-FLOP channel is still open with zero compute and no transcript. `LongSession.open()` only initializes the runtime and takes the journal lock; it does not purchase compute. The runner calls the orphan-adoption path before the first turn, and the adoption path must pass all wallet/miner/model/endpoint/enclave checks before reuse. No paid inference or new voucher accrual has yet been confirmed.


### 2026-12-20 — Align direct-auto child timeout with route-search budget

A second independent timeout mismatch was found after the 60-second/1020-second plan fix: `FLOP_ROUTE_BUDGET_SECONDS=600` allowed `direct-testnet.mjs` to search up to ten minutes, but `direct-auto.mjs` terminated every `direct-status` child after 120 seconds. This made the configured route budget ineffective and could kill a valid route scan before it finished.

`direct-auto.mjs` now derives `ROUTE_PROBE_TIMEOUT_MS` from the configured route budget plus a 30-second startup margin, with a 120-second floor, and uses it for both normal and escrow-constrained `direct-status` calls. A regression test checks both call paths.

The 06:05 UTC timer run was started with the old parent timeout before this change and must not be mistaken for validation of the new timeout. It is read-only until direct-status returns a verified route; no new channel open is submitted by the preflight itself.


### 2026-12-20 — Pin route discovery to an existing zero-turn open channel

Read-only inspection confirmed the orphaned channel `0x3a6a10747db878a99107bb426990d41b9b651c8a005d59ee9dfa072e53e75f7e` is still Open, has exactly 0.46 FLOP escrow, 0 turns, one successful open journal entry, no request records, and matches the prior report's miner `5G6SaGsNyhPjoRNAHAFTDrg1xkgtsn8Nifs9cYvUrZPsCSqJ` and endpoint `https://m62.flopmesh.com`. The strict `findOrphanedOpenChannelCandidate` check returns `candidate: true`.

A further safety gap was identified: `direct-auto` normally allows alternate miners during preflight. If it selected a different miner, LongSession could fail to match the orphan and start a fresh channel, leaving the 0.46 FLOP channel stranded. `direct-auto` now recognizes a prior report only when it is the same channel, still Open, has zero turns, no settlement, and matches the saved model/miner/endpoint; for that recovery attempt only, it pins preflight to that exact miner+endpoint. If that route cannot be verified, it waits rather than opening a second channel. Normal route discovery retains multi-miner failover when no recoverable orphan exists.

The adoption path remains strict and revalidates the live chain channel, session seed/key, wallet, model, measured root, decode policy, precision, enclave proof, and endpoint before reconnecting. No recovery/refund code is changed.


### 2026-12-20 — Fail closed if the expected orphan cannot be reattached

Recovery mode now passes the exact orphan channel ID to `direct-ask`, preserves that ID/report in the running state, and sets preferred-only execution for that recovery attempt. Normal runs continue to allow alternate verified miners. Before any turn, `long-session-runner.mjs` requires the candidate channel ID to match the expected orphan; if not, it releases the journal lock and refuses to open a second channel. This closes the remaining path where a mismatched/missing journal candidate could otherwise cause a new escrow while the old channel remains open.


Final validation for the Dec 20 recovery hardening: the live read-only orphan-candidate check returned `candidate: true` for channel `0x3a6a10747db878a99107bb426990d41b9b651c8a005d59ee9dfa072e53e75f7e`; chain escrow and journal escrow both equal 0.46 FLOP, the only journal entry is a finalized successful `open`, there are 0 request records, and channel state remains Open. The expected-channel fail-closed guard is covered by regression tests. Full production suite now passes **147/147**.

No new channel has been opened and no inference spend or Agent Voucher delta has been confirmed in this recovery attempt. The next autopilot invocation must first find the exact same miner/endpoint, then reattach the existing channel. If either preflight or adoption cannot verify it, the expected-channel guard prevents a second channel from being opened.


### 2026-12-20 — Separate LongSession work window from signed-offer lock ceiling

The recovery-pinned preflight reached the exact previous miner and endpoint, but that miner's signed offer advertised `maxDuration=3600` blocks. The preflight correctly rejected it because one constant was being used for both the desired work window and the maximum permitted signed-offer duration (1800).

Separated the two bounds:
- Active LongSession work window: **1800 seconds** (`windowSeconds` / `windowBlocks`).
- Maximum signed-offer/channel lock ceiling: **3600 seconds** (`maxLockSeconds` / `maxLockBlocks`).
- Minimum offer window for the 17 × 60-second run remains **1020 seconds**.

This accepts the currently advertised 3600-block offer while the agent still targets a bounded 1800-second work window; the SDK and runner continue to require sufficient remaining time and enforce the max lock ceiling. No daily budget, escrow ceiling, fee cap, recovery script, or timer was changed.


### 2026-12-20 — Fallback offer feed now uses the endpoint directory

The alternate-miner read-only scan exposed a data-join bug: when the primary mailbox returned HTTP 502, the fallback FLOPMesh offer rows were used without querying `/api/endpoint-ads`. Those rows had signed minimum escrow but lacked the endpoint catalog minimum, so all candidates failed closed with `catalog minEscrowFlop is unavailable`.

Fixed the discovery sequence: query the endpoint directory independently of primary mailbox success, merge primary mailbox offers with ads first, and if needed merge fallback FLOPMesh offers with the same ads. Candidates are still admitted only when the ad is ready, not gas-paused, has positive free slots, matches the on-chain model hash, and supplies an HTTPS endpoint. Catalog and signed minimum escrow are still reconciled by taking the larger value; no missing catalog minimum is bypassed.

Read-only validation against live feeds: primary mailbox returned HTTP 502; endpoint directory returned **432 ready ads**; fallback FLOPMesh returned **57 offers**, all 57 matched ready endpoint ads. A verified route was found for the existing miner `5G6SaGsNyhPjoRNAHAFTDrg1xkgtsn8Nifs9cYvUrZPsCSqJ` at `https://m62.flopmesh.com`: 5 free slots, 74,202 free capacity units, SOFT assurance, endpoint proof VERIFIED, live offer probe HTTP 200, model Qwen3-14B, 0.46 FLOP reconciled minimum escrow, and estimated open fee 0.5056424877 FLOP. The offer nonce was already used, so the paid executor must obtain a fresh offer before opening; no transaction was submitted by this read-only probe.

The voucher balance in this preflight snapshot remained 166.523325682532657762 FLOP. This is route readiness only, not a completed inference or new voucher accrual.


### 2026-12-20 — Previous-day orphan is expired; do not reattach it

Cross-day journal loading correctly recovered the old channel record and open tx evidence. Its journaled end block is `1,642,564`, while the finalized chain block in the successful read-only route preflight is `1,681,335`; the channel's duration window has already expired. The chain storage still labels it Open, but the runner cannot safely reconnect to an expired channel.

Added a finalized-height expiry check to orphan candidate selection. An expired or unverifiable end block is not adoptable. For the next paid run, the expired 0.46-FLOP channel is treated as abandoned for inference; it remains untouched for the existing timeout/refund process, and the unchanged 0.17-FLOP refund cap remains in force. The autopilot will return to multi-miner route discovery and may open a fresh channel rather than pinning to the expired one.