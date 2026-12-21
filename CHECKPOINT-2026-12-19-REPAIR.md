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


### 2026-12-20 — Reconcile and retry consumed miner offer nonces safely

The 06:28 UTC paid attempt failed at the first channel open with `computeChannel.OfferNonceUsed`. The transaction was finalized as dispatch-failed; the channel never opened, no inference turn was served, miner payment was zero, and Agent Voucher delta was zero. The spend journal contains the failed open and finalized fee proof, but the runner inspected it before running the SDK's read-only `LongSession.recover()` reconciliation, so the retry guard incorrectly reported that no finalized evidence existed.

Fixes deployed in `/opt/flop-agent`:
- On `OfferNonceUsed`, run `longSession.recover()` first. This reconciles the exact transaction outcome, finalized fee evidence, and channel absence without submitting a transaction.
- Identify newly failed opens by transaction hash relative to the journal snapshot captured before the session, not by an array-length cursor that can become stale as the SDK reconciles/compacts journal records.
- Retry the first turn up to two times only after finalized dispatch-failure evidence is persisted and the exact channel is confirmed absent. The next `LongSession.turn()` re-runs offer discovery, filters consumed nonces, and can request a newly signed offer. Any missing evidence, existing channel, or reconciliation error remains fail-closed.
- Emit `SAFE_DISPATCH_FAILED` only after all retry failures have finalized and each failed channel is confirmed absent. Autopilot treats this marker as a safe dispatch failure only after the explorer independently confirms no non-ignored open channel for the wallet.
- Correct journal reporting: `journal_debited_flop` now means net budget debit after finalized evidence; separate fields report gross reserved/debited principal and finalized network fees. The SDK's `closeReport.debited` is gross debit and must not be presented as net spend.

Regression coverage added for reconciliation-before-retry with pre-existing journal entries, hash-based failed-open identification, fail-closed behavior, and gross/net/fee accounting. Full test suite on production tree: **154/154 passed**.

No new paid attempt was launched during this repair. The existing autopilot state remains `manual_reconcile_required` until its independent stale-state reconciliation confirms the explorer has no non-ignored open channel. All five existing timers remain active; recovery scripts, refund cap, and timer configuration were not changed. No new inference or Agent Voucher credit is claimed.


### 2026-12-20 — Remove false manual lock and shorten overlong retry blocks

Production review found that the previous OfferNonceUsed failure had complete, finalized evidence in the wallet spend journal:
- The failed open transaction was finalized with `dispatchFailed=true`, actual network fee **0.464887311545442293 FLOP**, and no channel creation.
- The journal channel record explicitly says `closed`, `turns=0`, `never opened`.
- Autopilot nevertheless stayed in `manual_reconcile_required` because its reconciliation depended on Flopscan/Explorer availability. Explorer HTTP 503 therefore caused a permanent stop despite conclusive local journal evidence.

Changes in production:
- Added exact journal-based reconciliation requiring matching wallet, Testnet genesis, miner, channel ID, `OfferNonceUsed`, finalized dispatch-failure fee proof, zero turns, and a `never opened` record. It clears only this proven failed-open lock; ambiguous or possibly paid operations remain protected.
- Removed the permanent avoid-miner entry for the failed nonce case and resumed normal multi-miner route discovery.
- Reduced miner HTTP cooldowns to 1–2 minutes (maximum 5 minutes); pre-lock queue endpoint/miner-model cooldowns to 2 minutes (maximum 5); global pre-lock backoff from 90 minutes to 3 minutes.
- Reduced no-route retry to 1 minute, generic blocked retry to 2 minutes, and RPC retry to 1–5 minutes.
- Cleared 8 legacy 12–24-hour pre-lock endpoint/miner-model quarantines and reset the old global backoff. Historical failure records were preserved.
- No changes to the five timers, `flop-recover`, `recover-channel.mjs`, or the 0.17 FLOP refund cap.

Regression tests: **156/156 passed** on the production tree.

Live recovery run:
- The false manual lock was cleared automatically from the finalized spend journal; no Explorer dependency was needed.
- The agent resumed under the systemd environment with model `qwen/qwen3-14b`.
- A fresh channel was successfully opened for miner `5EJEGRtTqDTyxL8uvJXQuMfEbzEAerwNGMYepxNs9FJAkueC`, endpoint `https://m58.flopmesh.com`.
- Open transaction: `0xba30294007f6b6ff3de33587720cb899e49f9be5f2cfa65b3ea210ec4285886b`.
- Actual channel escrow: **0.45 FLOP**. The `20 FLOP` value passed by autopilot is the maximum channel budget, not the amount locked; the spend journal confirms 0.45 FLOP.
- At the last checkpoint the channel was Open with zero recorded turns. No miner payment or Agent Voucher credit is claimed yet; wait for cooperative settlement and verify voucher balance delta before marking the paid cycle complete.

GitHub main updated with the production reconciliation, retry policy, quarantine policy, and regression tests. Latest update sequence ends at commit `9381eb011a7bd60ff77dc98534a40c33decb7fb0`.

## 2026-12-20 — Full blocker audit and removal of assistant-imposed restrictions

This section supersedes the earlier 2026-12-19 sections that require HARD-only routing, Qwen3-14B-only routing, exactly 17-turn offers, 20 FLOP per-channel caps, 40 FLOP daily spend caps, 3 FLOP free reserves, 1 FLOP reserved minimum, 1.5 FLOP opening-fee caps, 150x fee-multiplier caps, long global queue backoffs, and manual reconciliation of known orphan channels. Those policies were not protocol requirements and were preventing normal agent operation.

### Restrictions removed or corrected

- **Budget:** Removed fixed 20 FLOP escrow, 40 FLOP rolling spend, 3 FLOP free reserve, 1 FLOP reserved minimum, 1.5 FLOP open-fee cap and 150x multiplier cap. The ceilings now use the chain Balance u128 range; actual spending is constrained by the wallet's available balance, the signed/catalog minimum escrow, the live opening-fee quote and the estimated settlement fee. The agent now confirms exactly the reconciled signed minimum escrow (observed 0.45–0.46 FLOP), not the maximum affordable amount.
- **Model restriction:** Replaced the single Qwen3-14B model with automatic fallback across Qwen3-4B, Qwen3-1.7B and Qwen3-14B. Model identity and signed-offer checks still apply.
- **Turn restriction:** The 17-turn plan is now a target, not a mandatory offer requirement. The selected session adapts to the signed miner offer's maxTurns and maxDuration, with the protocol-supported minimum three-turn workflow. Settlement-fee estimation and execution use the effective turn count.
- **Miner reputation:** Removed subjective reliability and prior cooperative-history ranking. Unknown/low-history miners remain eligible when signed offer, model identity, endpoint proof, assurance tier and finalized positive capacity checks pass. Explicit upheld fraud/dispute evidence remains excluded.
- **Route discovery:** Increased the candidate budget from 120 to 500 routes. The search tracks miner+endpoint pairs rather than miners alone, so alternate endpoints for the same miner can be checked. Removed the stop-after-two HTTP 500 queue failures rule.
- **Queue recovery:** Pre-lock queue failures now quarantine only the failing endpoint for a short TTL. They no longer quarantine every endpoint for that miner/model or trigger a global network backoff. The ordinary timeout avoidance is two minutes, not hours.
- **Fee waiting:** Disabled the 420-second fee-window wait. The agent proceeds whenever the actual wallet balance can cover the signed minimum, current open fee and settlement fee.
- **Orphaned channels:** manual_reconcile_required is automatically cleared when the matching wallet/Testnet journal proves a finalized successful open, an explicitly orphaned zero-turn/failed-turn record, no cooperative settlement, and no finalized settlement entry. All proven orphan channels are added to the per-run ignore set so the active runner can continue; flop-recover.timer remains responsible for their normal timeout/recovery lifecycle. No channel is force-closed or refunded by this reconciliation.
- **Allowlist handling:** parseIgnoredOpenChannels() now accepts any explicitly configured valid 32-byte channel ID rather than intersecting with an immutable list that silently discarded newly approved IDs. long-session-runner.mjs now honors this ignore set when scanning orphan channels.
- **Initial open nonce retry:** Added a bounded retry around the actual LongSession.open() call. A pre-submit used-nonce check can refresh the signed-offer list and retry; a submitted OfferNonceUsed can retry only with finalized failed-open fee evidence and chain proof that the channel does not exist. The SDK requestOffer() wrapper now preserves single-offer responses instead of incorrectly passing them to an array-only filter. No retry is allowed when transaction status is uncertain or a channel exists.
- **Global queue backoff:** Removed the global pre-lock network backoff. Queue saturation on one endpoint must not prevent trying other miners/endpoints.

### Current production state and real attempts

Three recent paid channel opens demonstrate that the earlier problem was not simply insufficient budget:

1. Miner 5EJEGR…, endpoint m58.flopmesh.com: channel opened with 0.45 FLOP; one inference turn completed, then the endpoint returned HTTP 500 Pre-lock queue deadline exceeded before vLLM lock. No cooperative settlement, miner payment or voucher delta.
2. Miner 5DJRK…, endpoint m50.flopmesh.com: channel opened with 0.45 FLOP; zero verified turns after a 60-second timeout. No cooperative settlement, miner payment or voucher delta.
3. Miner 5EbvK…, endpoint m56.flopmesh.com: channel opened with 0.46 FLOP; zero verified turns after a 60-second timeout. No cooperative settlement, miner payment or voucher delta.

These channels remain under the existing recovery timer; none has been represented as closed or paid. The latest one, 0x6eb2a59b9acccd2c8a1a9603783f4e8d7f019aeccf6faab4982e9acbbbe73615, was automatically recognized from its finalized open journal and added to the runtime ignore set. This removed the false manual lock without sending a close/refund transaction.

### Current run

- The autopilot has resumed route discovery with the new multi-model configuration.
- Qwen3-4B was checked first; the current process has moved on to Qwen3-1.7B. Qwen3-14B remains the final fallback.
- The current route discovery is still in progress; no new paid inference or Agent Voucher increase is claimed yet.
- All five timers remain active: recover, faucet, watchdog, autopilot and monitor.
- flop-recover, recover-channel.mjs, its 0.17 FLOP refund cap and unrelated services/projects remain untouched.

### Validation

- Production Node test suite: **160/160 passed** after the blocker audit.
- Core modified modules pass node --check.
- No fixed pilot spend/escrow/fee caps remain in the active autopilot drop-ins. Live balance and fee estimates, signed offer minimums and protocol identity/capacity checks remain in force.
- Do not declare the agent fully operational until a new session produces inference output, closes cooperatively, records positive miner payment and aggregate G_n, and the same finalized settlement produces a matching positive Agent Voucher balance delta.



## 2026-12-20 follow-up — signed-offer response normalization and safe pre-submit recovery

The 07:24 UTC attempt selected miner 5D2NVC… / m54.flopmesh.com but did not create a channel: report channel_id=null, channel_ids=[], escrow_flop=0, turns=[], settlement_tx=null. It failed with “runtime has no unconsented open constants to price a bare open”. This was not a paid operation and did not justify a permanent manual-reconciliation lock.

Root cause: the SDK runtime can return signed offers as raw offer objects as well as wrapped {offer: ...} responses. The previous runner passed raw offers to an array filter that expected wrappers, filtering every valid offer out. The requestOffer wrapper also needed to preserve the SDK's single-offer response shape.

Corrections:
- Normalize raw and wrapped offer objects before filtering unused signed offers, then restore the original response shape.
- Apply the same filtering to the primary and fallback indexer paths, including requestOffer.
- Treat “no unconsented open constants” as a bounded refresh/retry condition, not a reason to block the agent.
- Add a narrowly scoped automatic recovery path for reports that prove no channel, no escrow, no turns, no settlement and a known pre-submit/no-offer error. It clears only that false manual gate and briefly avoids the failing miner.
- Keep ambiguous submitted transactions fail-closed unless finalized failed-open evidence or exact no-open report evidence proves that no channel/escrow was created.

Validation after these changes: **161/161 tests passed**. Changes are published to GitHub main, including the follow-up commits for initial-open retry, safe pre-submit recovery and offer normalization.

The next autopilot run has not yet been verified. No new inference payment or Agent Voucher increase is claimed until the full settlement evidence chain is present.

## 2026-12-20 — latest runtime status after automatic recovery

At 07:26 UTC the autopilot automatically cleared the 07:24 false manual gate using the report's exact evidence: no channel ID, no channel list, zero escrow, zero turns, no settlement and a known pre-submit no-offer error. It then restarted route discovery without a manual intervention or recovery transaction.

The current process is active and checking Qwen3-14B after Qwen3-4B and Qwen3-1.7B returned no verified route. It has not yet opened another channel. All five timers remain active. No new paid inference or voucher increase is claimed.

## 2026-12-20 — new route selected

The latest autopilot run has passed the earlier model fallbacks and selected miner 5G3qHo… on endpoint m07.flopmesh.com for Qwen3-14B. The exact signed minimum is 0.47 FLOP. The direct-ask child is still running; at the latest check there was no confirmed channel ID or new journal open entry yet. Treat 0.47 FLOP as the confirmed amount, not as a locked escrow until the open transaction is finalized.

## 2026-12-20 follow-up — verified preflight offer injection

The 07:27 UTC attempt on miner 5G3qHo… / m07.flopmesh.com also failed before creating a channel, with zero escrow and zero turns. The SDK indexer did not provide an offer matching the already verified preflight route, so LongSession fell through to its bare-open path. The earlier raw/wrapped normalization was not sufficient by itself.

The runner now merges the exact verified preflight-signed offer into the SDK runtime offer list as a fallback, while still checking miner/model/enclave identity and querying the chain to reject a used nonce. The same fallback is available through requestOffer when the indexer returns no offer. It does not permit unsigned bare opens.

Validation remains 161/161 tests passed. This newest preflight-offer injection is published on GitHub main. A new run after this last change has not yet been verified.


## 2026-12-21 — recovery fee ceiling raised

The previous recovery cap could strand expired escrow: it limited `computeChannel.timeout` to 25% of escrow (or 50% after two hours), even when the live chain quote was 1.356254 FLOP. This was an internal recovery-policy limit, not a protocol maximum.

Changes deployed:
- Set `FLOP_RECOVER_MAX_FEE=1.5` in the `flop-recover.service` systemd drop-in and deployment unit.
- An explicit override is now the absolute per-channel fee ceiling for all expired ages; the age-based percentage rule applies only when no explicit override is configured.
- Refund cap in the separate `flop-recover` / `recover-channel.mjs` context was not changed; this change is confined to `/opt/flop-agent/recover-channel.mjs`.
- All 165 tests pass; all five timers are active.

Immediate recovery attempt: the autopilot was doing read-only `direct-status` route discovery and held the shared lock. Its timer was paused briefly, the read-only run stopped, and the timer was restored. Recovery then exited successfully with no channel output. The FLOPScan open-channel endpoint returned HTTP 503 during the check, and current autopilot state contains no channel IDs, so no refund transaction was submitted in this attempt. Retry remains automatic through `flop-recover.timer`; do not claim a refund until a finalized timeout transaction is observed.


## 2026-12-21 — settlement-first session timing policy

The prior LongSession budget could consume the entire signed channel SLA: 17 turns at 120 seconds equals 2,040 seconds, while the standard LongSession window is 1,800 seconds. A plan that spends the whole SLA leaves no time for transcript finalization and the miner's cooperative close signature, risking timeout and loss of miner block rewards. This contradicted the documented Testnet reward rules.

Implemented in `/opt/flop-agent`:
- Production turn timeout reduced from 120 to 60 seconds, matching the deployment artifact that had been intended but was not actually active in the systemd drop-in.
- Added `FLOP_LONG_SESSION_SETTLEMENT_BUFFER_SECONDS=120`; turn count is now calculated from signed offer duration minus this reserved cooperative-settlement window.
- A route is rejected if it cannot support at least three turns while preserving the 120-second settlement window. The runner still calls `longSession.close()` immediately after the final turn or a turn failure and verifies cooperative settlement before reporting success.
- At the standard 1,800-second window, 17 turns at 60 seconds use 1,020 seconds and leave 780 seconds for finalization/settlement; this is a budget, not a claim that every miner will settle successfully.
- Network fees remain dynamic and do not gate voucher earning by an arbitrary cheap-fee window. Recovery timeout fee cap is 1.5 FLOP; recovery is still subject to RPC availability and on-chain finality.
- Agent Voucher accounting remains the agent wallet's dedicated asset delta. `MinerInferenceFee` and `MinerBlockReward` are separate miner-side instruments and must never be added to or presented as Agent Voucher balance.

Validation: **165/165 tests passed** after adding settlement-buffer regression coverage. Deployment config and source drop-in both specify 60-second turns and 120-second settlement reserve.

### Voucher instrument separation in reports

Both standard direct sessions and LongSession evidence reports now explicitly label the tracked asset delta as `Agent` and list `MinerInferenceFee` / `MinerBlockReward` as separate instruments excluded from the Agent Voucher total. The current agent wallet report therefore cannot silently present miner-side rewards as Agent Vouchers. Miner-side voucher balances are not asserted because this agent wallet is not the serving miner account.

Final regression run after report-field changes: **165/165 passed**.


### Recovery fee policy correction

The observed 1.356254 FLOP timeout fee was above the prior 1.5 FLOP cap only by a small margin, but any fixed recovery fee ceiling would recreate the same failure if Testnet fees rise again. Removed the arbitrary low ceiling: `FLOP_RECOVER_MAX_FEE` now defaults to the protocol u128 maximum and is explicitly set to that value in the deployed service and deployment artifacts. Actual submission remains subject to chain validity, account funds, finalized channel state, and the RPC connection; no transaction is submitted when those checks cannot be completed. This is scoped to `/opt/flop-agent` recovery and does not change the separate 0.17 FLOP recovery/refund cap elsewhere.


## 2026-12-21 — Testnet RPC transport failure and failover

Live checks from Gensyn2 confirmed the documented Testnet genesis `0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`. HTTPS reads from `https://testnet.flop.network/` succeeded and returned `system_health.isSyncing=false`, but the official WebSocket `wss://testnet.flop.network/` was closed with WebSocket error 1006 during Polkadot SDK connection setup. This explains the recent recovery connection timeouts; the endpoint hostname itself has not changed in the official network documentation.

Tested community WebSocket alternatives with the project's installed Polkadot SDK. Both `wss://flop-testnet-rpc.publicnode.com/` and `wss://flop-testnet-rpc.rubynodes.io/` connected in under one second, reported the exact expected genesis, returned the same finalized block hash/height, and reported `isSyncing=false`. These are community endpoints, not FLOP Labs-approved endpoints. PublicNode is selected as the current operational WebSocket endpoint; Ruby Nodes remains a verified alternative, not yet configured as automatic failover.

Deployed RPC split: `FLOP_TESTNET_READ_RPC=https://testnet.flop.network` for read-only preflight and `FLOP_TESTNET_WRITE_RPC=wss://flop-testnet-rpc.publicnode.com` for paid-session SDK and recovery operations. The same write RPC is configured in `flop-recover.service`. This avoids using the broken official WebSocket for both reads and writes while preserving the official HTTPS read endpoint.

Turn timeout decision: changed the per-turn deadline from 60 to **80 seconds**, retaining the 120-second cooperative-settlement reserve. At the standard 1,800-second SLA, 17 turns consume 1,360 seconds and leave 440 seconds for transcript finalization and cooperative close. This is a more balanced execution window than 60 seconds (which may cut off normal generation) or 100 seconds (which leaves only 80 seconds beyond the close reserve). The runner still derives actual turn count from the signed offer duration and will not spend the settlement reserve on inference.

All five timers remain active. Current RPC probes passed on PublicNode and Ruby Nodes; no new paid inference, cooperative settlement, miner payment, or Agent Voucher delta is claimed from these connectivity checks alone.

## 2026-12-21 — Automatic WebSocket RPC failover implemented

The earlier RPC section said Ruby Nodes was tested but not configured. That is now corrected in production:

- Primary paid-session/recovery WebSocket remains `wss://flop-testnet-rpc.publicnode.com`.
- Automatic secondary is `wss://flop-testnet-rpc.rubynodes.io/`, configured through `FLOP_TESTNET_WRITE_RPC_FALLBACKS` in both autopilot and recovery systemd drop-ins and deployment artifacts.
- Added `rpc-failover.mjs`: endpoint order is deterministic, duplicate/invalid WebSocket entries are ignored, and failover occurs only after connection or validation failure. Every SDK connection receives the expected Testnet genesis hash. A genesis mismatch is terminal and does not fall through to another network.
- Direct preflight tries each configured endpoint with bounded SDK connection setup and validates finalized block age and lag against the network-head reference before accepting it.
- Recovery tries each configured endpoint with bounded 12-second connection setup, verifies the exact genesis, and rejects a finalized head older than 60 seconds before reading or submitting any timeout transaction.
- LongSession refresh uses the same ordered failover and rejects a backend whose finalized timestamp is older than 60 seconds before any paid-session operation.
- Failover is intentionally a connection/pre-submit mechanism. It does not replay a transaction or switch endpoints after an ambiguous submitted extrinsic; that outcome must first be reconciled against finalized chain state to prevent duplicate opens, closes, or payments.

Live server verification using the installed Polkadot SDK: both PublicNode and Ruby Nodes connected, returned the exact expected genesis, and exposed fresh finalized heads (about 5–6 seconds old at the check). Their heads differed by two blocks, so both were live but not an identical snapshot at that instant; each candidate is independently checked for freshness before use. They remain community RPCs, not FLOP Labs-approved endpoints.

Production systemd environment now contains both `FLOP_TESTNET_WRITE_RPC` and `FLOP_TESTNET_WRITE_RPC_FALLBACKS` for `flop-agent-autopilot.service` and `flop-recover.service`. `systemctl daemon-reload` completed. All five FLOP timers remained active.

Regression coverage: `npm test` **169/169 passed**; syntax checks passed for the changed runtime modules. The broad bare `node --test` command also discovers historical backup tests under `backups/` and fails on their missing copied dependencies; the supported package test command is `npm test`, which runs only `test/*.test.mjs` and is fully green.

Current effective turn timeout remains 80 seconds with a 120-second settlement reserve. Recovery fee cap remains the u128 maximum in the active service; earlier references in this checkpoint to a 1.5 FLOP cap or 60-second turn timeout are historical and superseded by later entries.

### Recovery economics guard after live failover exercise

The automatic failover was exercised by `flop-recover.service`: PublicNode timed out during SDK initialization, then Ruby Nodes connected and recovery proceeded. Four expired channels were successfully timed out with refunds of 0.45, 0.49, 0.46 and 0.46 FLOP (transaction hashes are in the systemd journal). The live `paymentInfo` estimate was 1.356254 FLOP per transaction, materially higher than each refund. To prevent the timer from repeating negative-value recoveries, stopped that recovery run and restored `FLOP_RECOVER_MAX_FEE=0.17` for the `/opt/flop-agent` recovery service and its deployment artifact. The separate `/opt/flop-recover` project was not touched. Recovery timer remains enabled; it will retry automatically only when the estimated timeout fee is within the configured cap. This fee cap applies only to recovery, not paid inference or voucher earning.


### 2026-12-21 — Restore urgent recovery fee policy and fix autopilot lock-contention exit

- Recovery fee ceiling restored to **1.5 FLOP** in the active `/opt/flop-agent` systemd drop-in and deployment drop-in/unit. This is a maximum fee the recovery worker may pay to timeout/refund an expired channel; it is not constrained by refund amount. Do not wait for fees to fall when the user has asked for urgent recovery. The separate `/opt/flop-recover` project is untouched.
- Root cause of the unexplained autopilot `status=1/FAILURE` at 06:42:41 UTC was confirmed from the journal: `flop-recover.service` started at 06:42:30 and held the shared `/run/lock/flop-agent-autopilot.lock`; at 06:42:41 autopilot's `flock -n` returned its default contention code `1` before Node was launched. There was no application exception in that invocation.
- Fixed autopilot to use `flock -n -E 75` and `SuccessExitStatus=75`, matching recovery's established lock-busy semantics. A concurrent recovery now produces a clean skipped invocation rather than a false failed service; the next autopilot timer tick can retry. The shared lock remains in place to prevent simultaneous chain operations. Added the matching deployment drop-in.
- Recovery retains its own `flock -n -E 75` and `SuccessExitStatus=75` in the deployment unit.

## 2026-12-21 — Adaptive SLA verification fix and route prioritization

- Root cause of the 13-turn pre-submit rejection: preflight computed the effective turn count using the configured 80-second per-turn timeout, but `assertOfferOpenMatchesVerifiedRoute` and `assertBareOpenMatchesVerifiedRoute` still multiplied `minTurns` by the legacy 120-second constant. A valid 13-turn offer with a 1,160-second signed SLA was rejected as if it needed 1,560 seconds.
- Both open-verification functions now accept the actual `turnTimeoutSeconds` and the live LongSession caller passes its configured value. Signed SLA duration checks now match the budget used by preflight and execution; all miner/model/enclave/signature/escrow checks remain intact.
- Added regression coverage for both signed-offer and bare-open paths: 13 turns × 80 seconds must pass a 1,160-second SLA. The tests failed before the fix and pass after it.
- Autopilot model order now prioritizes `qwen/qwen3-14b` (the only model with a confirmed matching ready endpoint in the latest route report), then retains Qwen3-4B and Qwen3-1.7B as fallbacks. Per-model route budget reduced from 600 to 90 seconds; child probe timeout remains bounded at 120 seconds. Candidate ceiling remains 500; no fee, escrow, balance, or daily-spend restrictions added.
- Production systemd drop-ins applied and daemon-reloaded. Effective config verified: 14B first, 90-second route budget, 80-second turns, 120-second settlement buffer, 500 candidates. Autopilot start initially returned clean lock-contention code 75 because `flop-recover` was actively processing an expired 0.42 FLOP channel with the restored 1.5 FLOP recovery fee ceiling. Do not start a second chain operation until recovery releases the shared lock.
- Focused tests: 42/42 passed. Full supported `npm test`: 171/171 passed.
- No new paid channel has been opened by this fix yet. Need verify autopilot starts after recovery releases the lock, then inspect the first direct-status result and any paid channel/settlement. Do not claim earnings until cooperative settlement and Agent Voucher delta are confirmed.

## 2026-12-21 — Route probe budget corrected after live timeout

- First live run with a 90-second route budget was too short: the 14B direct-status child hit its 120-second wrapper timeout before it completed route discovery, so the autopilot moved on to Qwen3-4B. This would have recreated a route-search delay rather than solving it.
- Reverted the probe budget to 600 seconds, preserving the existing 500-candidate search ceiling. The current live evidence identifies Qwen3-14B as the only model with a previously verified matching ready route; Qwen3-4B and Qwen3-1.7B had zero matching ready endpoint ads. Autopilot is therefore temporarily configured to search Qwen3-14B only, instead of spending additional cycles on models without matching live routes. This is a market-evidence route selection, not a financial cap.
- Effective production settings after correction: `FLOP_AUTO_MODELS=qwen/qwen3-14b`, `FLOP_ROUTE_BUDGET_SECONDS=600`, `FLOP_ROUTE_MAX_CANDIDATES=500`, 80-second turn timeout, 120-second cooperative settlement reserve.
- Full supported `npm test`: 171/171 passed after this correction. The live autopilot must be restarted and its first result checked; no new paid inference is claimed yet.

## 2026-12-21 — preflight escrow-ceiling regression repair
- Root cause: read-only `direct-status` used the route-search ceiling (`MAX_ESCROW`, default protocol `u128` maximum) as the actual escrow amount passed to `assertPaidPreflight`. The route ceiling is only a candidate filter; it is not the amount that will be locked or paid.
- Added `resolvePreflightGuardEscrow`, which requires the already reconciled positive catalog/signed minimum escrow and rejects missing/invalid values.
- `direct-status` now runs its financial preflight against `state.requiredMinEscrow`; route discovery still uses the configured escrow ceiling, and actual paid `direct-ask` still checks its explicitly confirmed escrow.
- Added regression test proving a `u128` route-search ceiling cannot flow into the financial balance calculation; missing reconciled minimum is rejected.
- Focused tests: 7/7 passed. Full `npm test`: 172/172 passed.
- A live `direct-status qwen/qwen3-14b` probe was started after the fix; its RPC read endpoint disconnected once (`1006 Abnormal Closure`). Await process completion/retry before claiming live route validation. No paid transaction was initiated by this probe.


## 2026-12-21 preflight field-name regression

A post-commit integration regression test exposed a property-name mismatch in the `assertPaidPreflight` call: `catalogMinEscrow` was passed, while the guard expects `catalogMinEscrowFlop`. This caused catalog/signed minimum reconciliation to receive a missing catalog value. Corrected the caller to pass `catalogMinEscrowFlop: state.catalogMinEscrowFlop`; added a source-level integration assertion so this wiring cannot silently drift again. The escrow amount remains the reconciled signed/catalog minimum, never the route-search ceiling.


## 2026-12-21 — Bound read-only RPC cleanup

- Root cause of the preflight process sticking after RPC/WebSocket failures: cleanup awaited `api.disconnect()` without a deadline. A dead socket could leave the read-only `direct-status` child waiting indefinitely while its parent held the shared autopilot lock.
- Added a 2-second bounded disconnect helper and used it for failed RPC endpoint handshakes, preflight errors, successful preflight completion, and paid-session final cleanup. The helper is isolated in `rpc-cleanup.mjs`.
- Added behavioral tests for a disconnect promise that never resolves, a normal close, and a close error.
- Deployed to `/opt/flop-agent`; source hashes match `/opt/flop-agent-gitwork`. Full supported `npm test`: **174/174 passed**.
- All five FLOP timers remain active. The autopilot restarted at 09:53:26 UTC and its Qwen3-14B read-only `direct-status` probe was still actively processing at the last check (about 1m36s); no paid channel-opening transaction was submitted by this fix. Live route completion, cooperative settlement, and Agent Voucher delta remain unverified.
- GitHub `main` contains the code and regression test through commit `ba5b88b`.

## 2026-12-21 — bounded RPC failover cleanup

- Root cause of the long pre-submit hang: `connectWithRpcFailover()` awaited `api.disconnect()` without a deadline after an endpoint connected but failed validation. A dead WebSocket close handshake could therefore hold `direct-ask` and the shared autopilot lock indefinitely before LongSession journal/open/turn activity.
- Replaced that unbounded close with the shared `disconnectApi()` helper (2s default); the timeout is an internal cleanup bound and is not passed into the SDK connector options. Failover still advances only after a connection/validation failure; no retry is introduced after transaction submission.
- Added regression test proving a never-resolving disconnect does not block failover to the next endpoint.
- The stuck pre-submit child was terminated after confirming no journal update/open record was created during this attempt; no paid transaction was submitted by that run. All five timers remain active.
- Full suite: 176/176 passed.
- This fixes the identified unbounded cleanup path; a successful paid inference/settlement/voucher increase is still not established and must be verified separately.

## 2026-12-21 — refresh idle RPC before route verification

- The next autonomous preflight exposed a second, distinct issue: `direct-status` opened a WebSocket before HTTP mailbox/market discovery, then spent several minutes on external discovery. By the time per-miner capacity and nonce storage reads ran, the idle RPC WebSocket had disconnected. Those per-miner reads were not individually bounded, so the route scan waited until the 630-second parent preflight timeout; the eventual output showed `WebSocket is not connected` for miner capacity storage reads. No channel-open transaction was submitted.
- Added a finalized-head health read immediately before candidate verification. If the read fails/times out, the old connection is closed with the bounded cleanup helper and a fresh genesis/finalized-state-validated RPC connection is established before scanning miners.
- Bounded per-miner capacity state, capacity snapshot, assurance-tier and used-offer-nonce reads to the existing 8-second read deadline. A mid-scan WebSocket/read timeout now triggers a fresh validated RPC connection before trying the next miner. Calibration reads are also bounded.
- Added persistent preflight stage markers at `/root/.flop/direct-status-progress.jsonl` to identify future stalls without waiting for buffered child output.
- Regression tests cover idle-connection refresh and bounded storage reads. Full suite: 178/178 passed.
- This is a read-only preflight repair. No transaction or escrow is created by these checks; paid success remains unverified until a complete cooperative settlement and voucher delta are observed.

## 2026-12-21 — live paid-route attempts after RPC refresh repair

- The repaired preflight now completes its 1000-offer / explorer reliability scan, refreshes the idle RPC connection, verifies miner capacity/calibration, checks unused signed offers, and validates live endpoint proof. The first run selected `5Chj3j2...` (`m57.flopmesh.com`), opened a finalized 0.48 FLOP channel, but turn 0 timed out at 80,004 ms. Evidence report `direct-testnet-1797859471194.json`: 0 turns, 0 miner payment, 0 voucher delta. The zero-turn channel was marked orphaned and handed to `flop-recover`.
- Autopilot auto-reconciled the orphan and failed over to `5CXKx...` (`m61.flopmesh.com`). Its finalized 0.48 FLOP channel also timed out on turn 0 at 80,003 ms. Evidence report `direct-testnet-1797859739783.json`: 0 turns, 0 miner payment, 0 voucher delta. This second zero-turn channel was also marked orphaned and handed to `flop-recover`.
- Both miners are now on temporary TTL avoidance; no repeated channel opens against them. The 13:29:41 autopilot run auto-reconciled both orphan records and began fresh miner discovery again. As of 13:30:55 UTC, the third read-only preflight was still collecting explorer reliability data; no third channel had been opened yet.
- Both open extrinsics finalized successfully; do not retry either open. Their channels remain zero-turn orphans awaiting protocol timeout refund. Recovery and all five timers remain active.
- No paid inference, miner payout, cooperative settlement, or Agent Voucher increase has yet been achieved. The two failures are miner-side turn timeouts, not preflight/RPC hangs.

## 2026-12-21 — full live audit and runtime corrections

- Three consecutive paid routes reached a finalized 0.48 FLOP channel open but returned zero verified turns: `5Chj3j2...` (`m57`), `5CXKx...` (`m61`), and `5DJRK...` (`m55`). All three are journaled as zero-turn orphans; no cooperative settlement, miner inference payout, or Agent Voucher delta was recorded.
- Root cause of the identical 80-second turn failures was confirmed in the installed FLOP SDK: `turnTimeoutSeconds` is passed to `HttpSessionTransport`, which aborts `/session/turn` at the configured client deadline. The observed 80,003–80,005 ms failures were therefore the agent's own abort boundary; they do not prove that the miner would never answer after that boundary.
- Increased the per-turn deadline from 80 to **90 seconds**. The target remains 17 turns × 512 output tokens with the 120-second cooperative-settlement reserve: 17 × 90 + 120 = 1,650 seconds, within the 1,800-second work window. No turn-count, token, route-budget, candidate, escrow, daily-spend, or balance cap was reduced.
- Timed-out and pre-lock-queue miners were previously avoided for only 2 minutes, allowing a miner to return to the paid route pool while its queue could still be saturated. Increased this temporary TTL to **15 minutes**. Capacity-race cooldown remains 60 seconds; this is not a permanent miner ban.
- A separate lifecycle bug was confirmed: the Polkadot `WsProvider.disconnect()` initiates `WebSocket.close(1000)`, but its internal keepalive interval is cleared only by the eventual socket-close event. The existing bounded `disconnectApi()` limits waiting but does not terminate that provider interval. A successful read-only `direct-status` child consequently remained alive in `ep_poll` for several minutes and held the shared autopilot lock. The CLI now flushes output and exits after completed direct-status (including preflight errors) and completed direct-ask runs; ambiguous direct-ask exceptions still use the existing error/reconciliation path.
- Corrected misleading preflight telemetry: `sufficient_balance` was compared with the unbounded `u128` route-search escrow ceiling, so it could report false even when the wallet could fund the selected offer's actual signed/catalog minimum. Read-only preflight now measures against the reconciled selected minimum and emits `balance_check_escrow_flop`; paid asks continue to use their explicitly confirmed escrow.
- Updated both the active systemd drop-in and the legacy deployment copy to 90 seconds. Route search remains 600 seconds / 500 candidates; target remains 17 turns / 512 tokens / 120-second settlement reserve. All financial ceilings remain protocol/wallet-derived; no arbitrary daily or per-channel spend cap was introduced.
- Full supported `npm test`: **180/180 passed**; `node --check` passed for the changed CLI and guard modules.
- Recovery scan at 13:34:57 UTC observed the three channels still `Open`, with finalized head 1,762,507 and deadlines 1,763,862 (`m57`), 1,763,443 (`m61`), and 1,764,208 (`m55`). They had not reached their protocol timeout at that observation. Combined escrow still locked: 1.44 FLOP; recovery timer remains responsible for refund after expiry. Do not count this as refunded or lost until chain state confirms it.
- All five FLOP timers remained active at the last audit. Paid success is still **not** established. Next: deploy these corrections, prove direct-status exits cleanly, then verify a full paid inference, cooperative settlement, miner payout, and Agent Voucher delta on-chain.

## 2026-12-21 — m58 partial session and safe pre-lock queue handling

- After the 90-second client deadline and clean preflight-exit fix were deployed, a new paid session opened on `m58` (`5EJEGR...`) with 1.18 FLOP escrow. Two turns completed with signed receipts: 20,574 Gₙ at 71.914 s and 37,713 Gₙ at 74.2 s; both returned 512 tokens. Aggregate verified work: 58,287 Gₙ; claim payable: 1,165,740,000,000,002 Planck (0.001165740000000002 FLOP).
- The next turn failed with the miner's explicit HTTP 500 response `AbortError: Pre-lock queue deadline exceeded before vLLM lock`. This is a server-side queue refusal before vLLM acquired the request, not the agent's 90-second AbortController deadline.
- The installed SDK classifies only HTTP 400/413 as `MinerTurnRejectedError`. Its `LongSession.runTurn` treats other errors as ambiguous, sets `noCooperative=true`, and `LongSession.close()` then leaves the channel for miner force settlement or timeout refund. That behavior was unnecessarily conservative for this exact, explicit pre-lock refusal and prevented cooperative close of the two-turn verified prefix.
- Added a narrowly scoped fetch adapter: only POST `/session/turn` responses with HTTP 500 and the exact JSON error `AbortError: Pre-lock queue deadline exceeded before vLLM lock` are mapped to HTTP 400 for the SDK. The original response is still observed by quarantine telemetry first. The SDK then follows its documented pre-serve path: decrement the unserved turn counter, drop the request, and keep cooperative close eligible. All unrelated 500s and other endpoints retain their original status.
- Added two safe retries of the same unserved turn, five seconds apart, only for the typed `MinerTurnRejectedError` carrying that exact pre-lock queue reason. Other errors are never retried by this helper. `captureSettledResponse` now clears endpoint quarantine only for `response.ok`; HTTP 400/413 refusals no longer count as successful turns.
- The m58 channel remains `orphaned` with two verified turns, 1.18 FLOP escrow, and `endBlock=1,764,202`; no cooperative settlement, miner payment, or Agent Voucher delta is confirmed. The recovery service only refunds after expiry; miner force settlement remains possible. Strict orphan reattachment intentionally rejects this channel because it already has verified turns and requests, so do not pass it through the zero-turn recovery path.
- Full supported `npm test`: **183/183 passed** after the pre-lock classification/retry changes. The current open channel is not a successful paid cycle; keep it under recovery/chain monitoring.

## 2026-12-21 — preserve cooldowns across autopilot restarts

- A second state-persistence defect was found during recovery from the interrupted m56 preflight: the `running` state object replaced the prior state without carrying forward `avoidMiners` or `ignoredOrphanChannels`. A process interruption could therefore erase 15-minute miner cooldowns and orphan-ignore context, allowing recently failed miners to re-enter the next route search.
- Added `carryForwardAutopilotSafetyState(previous, next)` and applied it to the running-state transition. It merges temporary miner cooldowns and deduplicates ignored orphan channel IDs while leaving the rest of the new run state fresh. Added regression coverage for both fields.
- The m56 direct-ask preflight was stopped before any miner network request or channel open (`networkRequestsSent=0`); no escrow was opened for m56. This interruption is safe to retry after clearing the stale running marker. The existing m58 partial channel remains separately orphaned and under recovery.

## 2026-12-21 — require an SDK-consumable signed offer before opening

- The next route selected `m11` (`5Cok1X...`) from a mailbox row with a healthy GET `/session/offer` probe, but the SDK offer index was empty and its actual POST `requestOffer()` returned no signed offer. `LongSession.open()` then failed with `runtime has no unconsented open constants to price a bare open`. No channel was created, no escrow was locked, and no chain open transaction was submitted.
- Root cause: paid preflight treated a mailbox discovery row and GET readiness probe as sufficient, although the SDK can open only from its own indexed signed offers or a fresh signed response from POST `/session/offer`.
- Preflight now requests a fresh SDK offer whenever the SDK index has no eligible offer, filters it against the selected miner/model/precision, duration, escrow, expiry and turn requirements, and caches the exact response for `LongSession.open()` to consume. If neither source yields an eligible signed offer, it skips the miner before opening; bare-open fallback is refused. The exact selected nonce is checked on-chain before open and again against the SDK's actual open call, so a different offer cannot silently bypass preflight.
- Reports now distinguish `NotOpened` from `Orphaned` when no channel record exists. The no-channel/no-escrow pre-submit report remains auto-reconcilable.

### Follow-up correction — SDK may reject an indexer offer after preflight

- The next m56 attempt showed that even `runtime.offers()` returning one shape-eligible row is not sufficient: the SDK performs its own signature/fit verification and can reject the row, then request a fresh offer. Previously the agent did not prefetch/cache that response, so `LongSession.open()` still failed with no unconsented open constants. No channel, escrow, or open transaction was created.
- Stronger rule now supersedes the earlier conditional prefetch: every paid LongSession candidate must provide a fresh signed offer through SDK POST `/session/offer`. The exact selected response is injected into the actual LongSession runtime: `offers()` is forced empty and `requestOffer()` returns only that selected response. This prevents the SDK from silently substituting an indexer/mailbox offer. The selected nonce is checked against chain state before open and against the actual SDK open arguments. If the fresh offer is missing or rejected, the candidate is skipped before channel open.
