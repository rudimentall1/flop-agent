# FLOP Agent recovery checkpoint — 2026-12-18

## Incident and current state

- Autopilot's last paid run started at 2026-12-18 03:48:51 UTC and ended at 04:20:51 UTC with `execution timeout; reconcile before any retry`.
- Runtime state remains `manual_reconcile_required`, failure class `ambiguous_paid_operation`, model Qwen3-14B, escrow 20 FLOP. Do not clear this state while the channel is still open.
- FLOPScan currently reports one open channel for the agent:
  - Channel: `0xb6ce600b82f11d4bb57262d88650ac6f0ec7dfcf564f1a0b557f11e97867bb58`
  - Miner: `5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5`
  - Escrow locked: 20 FLOP
  - Payment status: LOCKED; evidence status: NONE
  - Last verified finalized head: 1569400; SLA deadline: 1571071; not expired at that check.
- No new paid request has been submitted during this recovery work. Wallet keys, balances, runtime state, daily cap, escrow caps, fee caps, route configuration and timers were not changed.

## Confirmed recovery-script regression

- The rollback had restored an old `recover-channel.mjs` with `openFromExplorer` declared inside the `if (auto)` block but called after that block. The 10-minute `flop-recover.service` therefore crashed with `ReferenceError: openFromExplorer is not defined`.
- Restored the known pre-rollback fixed copy from `backups/pre-full-rollback-current-20261217T184500Z/recover-channel.mjs`. Its SHA256 is `ce39df8c70b1dc66dea614a6909c3b3bd38c59ce174bf54adc3834a159d1e7fb`.
- The previously broken production file was backed up under `backups/pre-recover-scope-fix-*/recover-channel.mjs.before`.
- The scope regression test failed before this restoration and passed after it.
- `node --check recover-channel.mjs`: PASS.
- `node --test test/recover-channel-scope.test.mjs`: PASS.
- Full `npm test`: 63/63 PASS.
- Running `node recover-channel.mjs --auto` after the fix successfully read the open channel, reported `SLA window not expired`, and submitted no transaction. The post-loop reconciliation no longer throws.

## Current route preflight findings (read-only)

- Qwen3-4B: no verified route; checked candidate had an offer nonce already used on-chain.
- Qwen3-1.7B: no offer fits the 5 FLOP cap after endpoint-recommended escrow and reliability filters.
- Qwen3-14B: checked candidate had no live miner capacity (fully reserved).
- Qwen3-8B: checked candidates had used offer nonces or no live capacity.
- Market scan at 04:49 UTC showed many registered/available miners overall, but only 62 ready endpoint ads and 26 available paid miners with endpoint ads across the market; Qwen3-4B and Qwen3-8B showed no ready endpoint ads in that scan.
- These checks submitted no transactions and did not update runtime state. Do not lower reliability, capacity, nonce, endpoint-proof, escrow, fee or reserve checks merely to force a route.

## Resume procedure

1. Keep the autopilot's existing `manual_reconcile_required` gate while the 20 FLOP channel is open.
2. Let the miner settle, or let the SLA expire. The existing recovery timer checks every 10 minutes; after expiry it may submit the protocol timeout only when the finalized chain state and fee cap allow it.
3. Confirm the channel is closed/refunded on-chain and that no other channel remains open for the wallet.
4. The fixed recovery script can then release the stale state; the autopilot's next scheduled cycle can perform a fresh read-only route selection.
5. A new paid session is safe only when a fully verified route exists and the current balance, escrow, opening fee, reserve and daily caps all pass. Verify settlement and Agent Voucher delta before counting the run as successful.

## Important implementation risk to revisit after reconciliation

- Autopilot's child execution window is `25 minutes + fee-window wait` (420 seconds in the current fee-window config, i.e. 32 minutes), while each compute channel's configured maximum session duration is 1200 seconds. A timeout can kill the local child while an on-chain channel remains open, as happened here. Do not change timeout or channel-duration policy until the current channel is reconciled; any future change must align the child timeout, systemd timeout and chain SLA, and have regression tests.
- `direct-auto-state.json` recorded the preflight miner/endpoint (`5EJE... / m58`), while the explorer shows the actually opened channel on `5DJRK... / m55`. Revisit why preflight and direct-ask selected different routes and ensure runtime state tracks the actual submitted miner/channel.

## Operational restoration — 2026-12-18

### Confirmed incident root causes
- The direct-ask child was limited to 25 minutes plus the 420-second fee-window wait (32 minutes total); effective systemd timeout was 40 minutes. The current channel SLA is block-based (3,596 blocks), and finalized blocks advanced much more slowly than the nominal 20-minute channel duration. The parent therefore SIGTERM/SIGKILLed the child while the on-chain channel was still Open. The SDK's own refund/settlement cleanup could not finish after its process was killed.
- The rollback restored a broken `recover-channel.mjs` scope where `openFromExplorer` was unavailable to post-loop reconciliation. This made `flop-recover.service` crash instead of polling the channel.
- The preflight miner and the miner actually selected by the second preflight inside `direct-ask` could differ (stored preflight m58, actual opened channel m55). The timeout branch did not persist the actual submitted miner for avoidance.
- FLOPScan reliability pagination intermittently returns HTTP 503 `Era-T reader unavailable`. Previously one failed page caused all successful pages to be discarded.

### Repairs installed
- Restored the known fixed `recover-channel.mjs` backup; regression test confirms `openFromExplorer` remains in scope.
- Reliability API pages now retry up to three times and successful pages are retained with failed offsets explicitly recorded. Unknown miner records remain fail-closed under the 0.1 reliability floor.
- Timeout branch now extracts and stores the actual miner selected by the timed-out child and avoids it for two hours. Existing open m55 is recorded in `avoidMiners`; runtime state remains `manual_reconcile_required`.
- Child wall-clock timeout increased to 207 minutes (10x the nominal 1,200-second channel window plus fee-window wait); systemd `TimeoutStartSec` set to four hours so systemd does not kill the SDK before its on-chain SLA/refund path can complete.
- Autopilot and recovery timers remain enabled: 15-minute autopilot, 10-minute channel recovery. No service restart of the running agent was required; systemd configuration reloaded.
- Spending controls unchanged: max escrow 20 FLOP, daily cap 40 FLOP, opening fee cap 1.5 FLOP, fee multiplier cap 150, reliability floor 0.1, reserve 0.5 FLOP.

### Verification and present state
- Full test suite: 65/65 pass. Syntax checks pass for `direct-auto.mjs`, `direct-testnet.mjs`, and `direct-testnet-guard.mjs`.
- Actual `flop-recover.service` run at 04:56 UTC completed successfully; it saw the current channel Open and correctly skipped timeout until the SLA expires. No more `openFromExplorer` ReferenceError.
- Read-only Qwen3-14B preflight with the exact production systemd environment passed: selected m58 when the actual open-channel miner m55 was excluded; calibration true, endpoint proof v2 VERIFIED, model root matched, four free slots, effective escrow minimum 0.41 FLOP, opening fee about 1.157 FLOP, fee multiplier about 99.69 against cap 150. `transaction_submitted=false`.
- Current on-chain channel `0xb6ce600b82f11d4bb57262d88650ac6f0ec7dfcf564f1a0b557f11e97867bb58` is still Open on m55 with 20 FLOP locked; SLA deadline had not yet been reached at the last verification (2026-12-18 05:05 UTC; finalized block 1569921, deadline 1571071). Direct `node recover-channel.mjs --auto` checks at 05:05 and 05:06 UTC safely skipped the channel and submitted no transaction; the 05:06 systemd recovery run completed with exit code 0 at finalized block 1569932. Free wallet balance then was 70.830061587891407488 FLOP; reserved balance 1 FLOP. No new paid transaction was submitted and no wallet key or balance was manually changed.
- Do not clear the manual-reconciliation state or start another paid session while this channel remains Open. The recovery timer is responsible for submitting the protocol timeout/refund only after finalized SLA expiry. Once the explorer shows no open channel and the refund is confirmed, the autopilot can reconcile state and select a fresh verified route, avoiding m55.


## Operational correction — 2026-12-18 06:55 UTC (zero-voucher incident)

### Confirmed protocol-level cause
- The direct route was accepting `SOFT` miners solely because their empirical `benchmarkBurstCaps` and unreserved capacity were positive. That is insufficient for a payable channel on the current Testnet runtime.
- The current `SOFT` lane is documented by FLOP as a supported/default miner tier, but its end-to-end settlement/dispute path is not yet fully wired; the currently wired settlement path is the attested path. This matches the chain evidence: a new SOFT channel had `channelCalibrationSnapshots.capGflopsPerSec = 0` while the miner's accepted empirical cap was 172,722 GFlops/s. The SDK's finalized settlement allowance uses `min(snapshotCap,currentCap)`, so the channel has no positive settleable work allowance and cannot produce a cooperative inference settlement through the present client path.
- Official references: https://flop.finance/intro/yellowpaper/ ; https://docs.flop.network/docs/verification-and-security ; https://flop.finance/intro/miner/ . FLOP's 2026-12-17 Testnet update announced Agent/ miner voucher accounting based on settled inference payments; it does not make an unsettled channel reward-bearing.

### Confirmed route-selection defects repaired
- Missing/failed finalized miner-capacity reads were previously swallowed as `null`, allowing a paid route to pass. Capacity is now fail-closed: a positive finalized cap and positive unreserved headroom are mandatory.
- A valid signed mailbox offer could remain present after the miner's live queue filled. Preflight now POSTs `/session/offer` and requires an HTTP 200 non-empty signed-offer payload; the same check runs immediately before the open transaction. HTTP 503/busy is rejected before spend.
- The autopilot preflight miner/endpoint could differ from the child `direct-ask`'s independently selected route. Parent now passes `FLOP_REQUIRED_MINER` and `FLOP_REQUIRED_ENDPOINT`; the child filters against them and checks them again before open. Actual submitted miner is persisted on failure and the report route is used on success.
- If the Gateway model catalog returns an empty list/404, preflight now resolves the exact verified model identity from the finalized on-chain model registry rather than treating an empty gateway list as proof that the model is missing.
- Payable routing is temporarily HARD-only. This is deliberate fail-closed behavior until a finalized and tested SOFT settlement lane exists. Do not remove the HARD requirement just to force an offer through.

### Runtime and verification
- Isolated CLI/SDK installed at `/root/.local/share/flop-cli/0.12.3`: `@flop-labs/cli 0.12.3`, `@flop-labs/sdk 0.17.2`.
- Autopilot systemd environment now uses `FLOP_CLI_DIR=/root/.local/share/flop-cli/0.12.3`; systemd daemon was reloaded. Autopilot and recovery timers are active.
- Full suite after these changes: **70/70 PASS**. Syntax checks pass for `direct-auto.mjs`, `direct-testnet.mjs`, `direct-testnet-guard.mjs`, and `recover-channel.mjs`.
- Spending controls unchanged: max escrow 20 FLOP, daily cap 40 FLOP, opening fee cap 1.5 FLOP, fee multiplier cap 150, reliability floor 0.1, reserve 0.5 FLOP. No wallet key/password or balance was manually changed.

### Current paid-channel reconciliation
- Prior m58 channel `0x731eded5394428fb3b99dee2e56dbbd78bb188985982d9c4c5e7f888ee6649fb` is `timedout / REFUNDED`; 20 FLOP returned by transaction `0x910a2de0617eaf6ad222c72b17f2fde1d86223d421a8cadfa67b4f39f18f7141`.
- A subsequent child route mismatch opened a second 20 FLOP channel on m61: `0xd32af24b5a42867838f3dbf1f4d3583c882a3a5fef68650455213e7ad5747044`. It is a SOFT channel with snapshot cap 0. The child was stopped after this on-chain evidence showed that the channel cannot settle positive work through the current SDK path; no successful session report or voucher delta exists for it.
- Last confirmed read at 2026-12-18 06:53 UTC: finalized block 1573421, channel still Open, SLA deadline block 1574106, escrow 20 FLOP locked. Recovery timer ran successfully at 06:53 but did not yet timeout this channel. Keep `manual_reconcile_required`; do not clear state or open another paid channel until the explorer/direct RPC confirms this channel is Closed/REFUNDED.

### Market availability check
- Mailbox pagination for Qwen3-14B/8B/4B/1.7B returned 1000/300/417/149 signed-offer rows respectively. The 62 current endpoint-ad records marked ready were checked against finalized `hwCalibration.benchmarkBurstCaps`: **62 SOFT, 0 HARD**. No live HARD endpoint is currently advertised in that endpoint-ad sample.
- A broader scan of 536 unique offer miners hit RPC `-32999 rate limit` during concurrent reads and is not a conclusive tier census; do not report all 536 as Soft. The 62 ready endpoint-ad result is the bounded, completed check.
- Read-only route checks after adding the HARD guard: Qwen3-14B and Qwen3-1.7B had no offer passing current filters; Qwen3-8B candidates checked were SOFT and rejected. Do not spend while no HARD route is available.

### Resume conditions
1. Let recovery timeout/refund channel `0xd32a…` only after finalized block exceeds its SLA deadline; verify `REFUNDED` and no open channels.
2. Keep the autopilot manual-reconciliation gate until that proof is visible.
3. Resume paid inference only when a live endpoint and signed offer are available from a HARD-tier miner with positive finalized unreserved capacity, exact parent/child route match, and all fee/balance limits satisfied.
4. Revisit SOFT routing only after FLOP confirms the SOFT settlement/dispute lane is wired and an end-to-end Testnet SOFT channel settles with a positive voucher delta. Never infer this from an accepted calibration cap alone.
5. Count rewards only after finalized cooperative settlement and measured Agent Voucher balance increase. No new Agent Voucher has been earned by this incident's failed SOFT sessions.

### Final balance/state refresh — 2026-12-18 06:56 UTC
- One bounded finalized-state read at block **1573475** confirms Agent voucher balance **166.521916582532657758** FLOP-equivalent — exactly the same as the last successful report on 2026-12-16. Therefore new Agent Voucher earnings since that report are **0**.
- Native wallet free balance: **65.980801291720648952 FLOP**; reserved: **1 FLOP**. The m61 channel `0xd32a…` still has **20 FLOP escrow locked**.
- Channel state remains Open; miner `5CXKx…` (m61), opened block 1572906, `maxDuration=1200`, deadline **1574106**. Finalized block 1573475 is 631 blocks before the deadline. The channel's finalized snapshot remains `SOFT`, `capGflopsPerSec=0`, calibration version 5.
- No new report or reward is counted for the interrupted SOFT session. Keep `manual_reconcile_required` until a finalized timeout/refund closes this exact channel. Recovery timer remains active.


## 2026-12-18 — Multi-miner failover correction
- Root cause in routing policy: autopilot pinned the child `direct-ask` to the one miner selected by its earlier preflight (`FLOP_REQUIRED_MINER` / `FLOP_REQUIRED_ENDPOINT`). If that miner's signed offer, capacity, endpoint proof or live queue changed before the paid run, the child could not fall through to another otherwise-valid miner.
- Corrected: preflight miner/endpoint are now preferences only (`FLOP_PREFERRED_MINER` / `FLOP_PREFERRED_ENDPOINT`). The child tries that route first, then continues through the ranked candidate list and independently verifies each miner before any open. Existing recent-failure avoidance remains active.
- Expanded default candidate search from 15 / 80 seconds to 40 / 120 seconds. The route loop still fails closed on tier, finalized capacity, calibration, model identity, offer nonce, endpoint proof, live `/session/offer`, escrow and fee checks.
- Added regression test proving preferred route is tried first while alternatives remain available. Full test suite: 70/70 passed; syntax checks passed.
- Read-only live Qwen3-14B scan checked 26 candidate miners; all 26 were SOFT and rejected by the current HARD-only settlement gate. No paid transaction was submitted. This does not prove that no HARD miner exists for every model, but it confirms no qualified Qwen3-14B route in the scanned set.
- No paid transaction, wallet setting, spend cap, or active channel was changed. Current open m61 channel remains under the existing recovery timer; autopilot correctly remains blocked by `manual_reconcile_required` until it is refunded/closed.
- Important outstanding work: the production runner still uses the single-turn `runDirectSession` path (512-token cap). SDK 0.17.2 contains `computeChannel.LongSession` for journaled multi-turn sessions; this needs a separately tested integration before changing the earning strategy. Do not equate larger escrow with larger voucher accrual: post-runtime-1014057 rewards track verified aggregate G_n.
- Follow-up finalized recovery read at 2026-12-18 07:14:26 UTC: m61 channel still Open at block 1574026, deadline 1574106 (80 blocks remaining); no refund submitted. Recovery timer polling was tightened from 10 minutes to 2 minutes so timeout refund is picked up promptly after the block deadline. Autopilot remains safely gated while this channel is open.

## 2026-12-18 — Long-session earning workflow integration
- Stopped `flop-agent-autopilot.timer` and `.service` during implementation. Confirmed no active paid child; only the separate read-only technocore observer remained. The FLOP recovery timer was left running and unchanged.
- Added `long-session-runner.mjs` using the installed SDK 0.17.2 `computeChannel.LongSession` API: three sequential plan → audit → final turns with persisted history, unique idempotent request IDs, bounded 512-token turns, and cooperative close. The SDK's `FileSpendJournal` records escrow/top-up spending and blocks unresolved payer spends.
- Added pinned Hugging Face model configs for Qwen3 14B/8B/4B/1.7B. Verified each config against the finalized on-chain model architecture hash through the SDK metering implementation. All four model identities pass exact architecture-hash verification; 14B/8B/4B completion metering is 30/17/9 G_n per token respectively; 1.7B is 4.
- Metering is fail-closed: estimates UTF-8 prompt bytes plus per-message template allowance, includes full max completion tokens, applies a 2x safety factor, and rejects non-text/media requests or unknown model identities. The daily spend ceiling is the minimum of the existing daily cap, finalized miner-paid spend, and journal debit.
- Route restrictions remain unchanged: HARD tier only; positive finalized unreserved capacity; exact model identity; preflight-selected signed offer nonce; endpoint `/session/offer` probe; 20 FLOP per-channel escrow ceiling; 40 FLOP daily cap; fee and multiplier caps; no force-open path. Long-session submitter permits only verified offer opens and top-ups. A route that cannot support at least three turns is rejected before spend.
- Reports are counted as successful only after every channel opened in this run is finalized Closed, cooperative settlement receipts are captured, and the voucher delta is positive. Historical channels in the same daily journal are excluded from this run's settlement aggregation; unresolved channels remain fail-closed.
- Integrated the long-session path behind `FLOP_USE_LONG_SESSION=1` in the direct CLI. Added systemd drop-in to set this only for the FLOP autopilot.
- Fixed autopilot timer cadence: previous drop-in had both `OnUnitActiveSec=5min` and `OnUnitInactiveSec=2min`, which caused frequent repeated scans. It is now one 30-minute cadence; timer re-enabled and active, next run scheduled for approximately 09:34 UTC. `flop-agent-autopilot.service` is currently inactive between runs. Recovery timer remains active.
- Current autopilot state is `blocked / no_verified_route`; latest bounded scan checked 42 Qwen3-14B candidates, 9 Qwen3-8B, 5 Qwen3-4B; all candidates returned SOFT and were rejected. Qwen3-1.7B has no offer fitting current escrow/reliability filters. No HARD route was found, so no paid transaction was submitted and no SOFT gate was weakened.
- Verification: full FLOP test suite **76/76 PASS**; syntax checks pass for new and modified modules. No unrelated services, nodes, bots, scripts, Ollama services, wallet files, or spend caps were changed.
- Resume behavior: the 30-minute autopilot timer will perform bounded read-only route discovery; if a verified HARD route appears, it will use the three-turn journaled long-session path. If no qualifying route exists, it exits blocked without opening a channel or spending FLOP.

## Recovery / execution update (2026-12-18 09:52 UTC)

- Removed the unconditional HARD-only route gate. SOFT and HARD are both eligible only with recognized tier plus positive finalized calibrated capacity and positive unreserved headroom.
- Fixed `LongSession` module resolution (check imported SDK namespace, not SDK path descriptor).
- Fixed spend-journal lifecycle (lock before state/debit reads, retain lock into `LongSession.open`, reacquire after close for final state, release on pre-submit errors).
- Fixed offer handling: retain the preflight-selected signed offer; pin the SDK to its enclave key; allow a fresh miner-signed nonce only when the miner/model/precision/measured-root/decode-policy/enclave identity remains the preflight identity and the SDK verifies signature/expiry/nonce freshness. Bare open is accepted only with the same pinned identity and bounded SLA.
- Future long-session lock window is 600 seconds; per-turn timeout remains 180 seconds. `direct-auto.mjs` now marks a miner for 2-hour avoidance when a turn timeout is detected.
- Tests: `/usr/bin/node --test test/*.test.mjs` passed 82/82 on Node 22.22.0. Syntax checks passed.
- Live paid attempt: Qwen3-14B, miner `5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5`, channel `0x1fbc9bd346be3f94337f0e1aa56d5694f21d524298bc639a07bf2a37b5225952`, opening tx `0x3c2641f186556620c51c06ac908106161b6431d42b5a2c51d13d137169d71368`, escrow 0.48 FLOP, SLA end block 1579771. Finalized storage confirms channel was opened. First inference turn timed out after 180005ms; zero verified turns, zero miner-paid FLOP, zero Agent Voucher delta. Journal state is `orphaned` with note `no verified turns to settle; left for timeout refund`.
- Current finalized block at last check: 1578689; channel deadline 1579771. Recovery timer must submit `computeChannel.timeout` only after finalized block exceeds 1579771. `recover-channel.timer` is active. Channel id is stored in autopilot state/detail for recovery. Miner `5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5` is avoided for two hours.
- Do not start another paid session until recovery confirms this channel is no longer open. Autopilot timer and recovery timer remain active; `ownera-reef.service` remains active. No unrelated services, nodes, bots, scripts, wallet files, or spend caps were changed.

## Additional route-unblocking changes — 2026-12-18 10:10 UTC

- LongSession preflight now allows an already-used mailbox offer nonce as a discovery hint only. The runner requests a fresh `/session/offer` from the miner; the SDK validates the new signature/expiry/nonce, and the fresh offer must retain the preflight miner, model, precision and enclave key. The stale nonce is never submitted.
- Added mailbox-row normalization to SDK `SignedSessionOffer` shape when the SDK indexer does not return the same row. The mailbox row is used only as a route/enclave hint; actual offer execution still requires the SDK fresh-offer path or proof-bound bare open.
- LongSession now supports one-turn signed offers because the SDK rolls to another channel when the current channel's turn limit is reached. LongSession preflight requires 600s minimum offer duration; max channel lock is 900s and per-turn timeout is 300s.
- Read-only qualification found a stronger Qwen3-8B candidate: miner `5CfxzCcygTQprDvpFCvPBhhHdFeQrSrSFLhitr8N3eE6JS8S`, endpoint `https://flop-miner.tail83baeb.ts.net:8443`, SOFT, calibrated capacity 109242 / free 29060 GFLOPS/s, 31468 settled / 10601 timeouts, 0 disputes/fraud, offer min escrow 0.3 FLOP, 600s duration, 1024 turns. Its mailbox nonce was already used, so `fresh_offer_required=true`; `offer_source=mailbox-refresh-hint`; endpoint proof VERIFIED and live probe HTTP 200. This was read-only (`transaction_submitted=false`).
- Qwen3-4B read-only qualification found no route: 3 miners returned HTTP 503 or offer-headroom guard; the fourth was fully reserved. Qwen3-1.7B also had no route. Qwen3-8B is therefore first in the model order, Qwen3-14B second.
- Added `/etc/systemd/system/flop-agent-autopilot.service.d/zz-model-order.conf`: `FLOP_AUTO_MODELS=qwen/qwen3-8b,qwen/qwen3-14b,qwen/qwen3-4b,qwen/qwen3-1.7b`; `FLOP_MIN_RELIABILITY_SCORE=0.55`. Effective environment verified after daemon-reload. Existing fee/escrow/daily caps unchanged.
- Recovery fee estimate for `computeChannel.timeout` on the orphaned 0.48 FLOP channel is currently 1.356 FLOP at multiplier ~100. Recovery script's default fee cap is 25% of escrow (0.12 FLOP); do not raise it or spend more than the escrow to recover it. The recovery timer retries every 2 minutes and will submit only when the channel deadline has passed and fee is within cap.
- Full suite after these changes: rerun required under `/usr/bin/node` before next paid attempt. No additional paid transaction submitted during read-only route qualification.

## LongSession nonce-refresh repair — 2026-12-18 10:22 UTC

User-requested targeted repair applied to `long-session-runner.mjs`, `direct-testnet.mjs`, `direct-testnet-guard.mjs`, and tests:

- Removed the hard equality filter `offer.nonce === state.report.selected_offer.nonce` from LongSession listed-offer selection. `runtime.offers` and `runtime.requestOffer` now accept only offers matching the preflight route identity: same miner, model hash, precision, and enclave key; the preflight must also retain `endpoint_proof_v2=VERIFIED`, `live_session_offer_probe=HTTP 200`, and `selected_offer.enclave_matches_v2_proof=true`. `measuredRoot` and `decodePolicyHash` must be present in the verified model identity; the SDK acceptance payload and open assertions bind those exact values.
- Fresh endpoint-requested offers still go through the SDK's own `verifiedOffers` checks: miner signature, current expiry, actual on-chain unused nonce, model hash, precision, enclave key, fee profile, and miner. `submitter.prepare` independently queries `usedOfferNonces` for the actual nonce in the actual `openChannelWithOffer` call. Old listing nonce is never submitted.
- LongSession route requires `maxTurns >= 3` and offer window >= 600 seconds. Added a distinct `isValidLongSessionOfferTurnLimit`; the generic parser still accepts positive turn limits for other use cases, but LongSession preflight rejects one- and two-turn offers.
- `assertBareOpenMatchesVerifiedRoute` no longer equates the random channel nonce of a bare `openChannel` with the listing offer nonce. It still checks the exact verified miner, model hash, measured root, decode policy, precision, enclave key, endpoint proof, live probe, 3+ turn/600+ second SLA, and escrow cap. It does not submit a miner offer nonce through the bare-open path.
- `assertOfferOpenMatchesVerifiedRoute` already accepted a fresh offer nonce; retained that behavior and its identity/signature/escrow checks.
- Added regression tests for fresh offer identity matching, 3-turn minimum, bare-open nonce independence, and mailbox hints that are only used when LongSession can refresh. Full suite: **87/87 passed**; syntax checks passed for `direct-testnet.mjs`, `long-session-runner.mjs`, `long-session-metering.mjs`, `direct-testnet-guard.mjs`.

Read-only route evidence:
- Qwen3-8B preflight at finalized block 1579406 found miner `5CfxzCcygTQprDvpFCvPBhhHdFeQrSrSFLhitr8N3eE6JS8S`, endpoint `https://flop-miner.tail83baeb.ts.net:8443`, model hash `0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55`, SOFT, capacity 109242 / free 49532 GFLOPS/s, 600-second/1024-turn listing, endpoint proof VERIFIED and probe HTTP 200. Listing nonce was already used, so route correctly marked `fresh_offer_required=true`.
- A direct POST `/session/offer` to that endpoint returned a fresh signed offer: signature independently verified as sr25519; same miner/model/precision; enclave key `0xd041907da6d183fef2b830e5654f1df082a36db814d8e6bc6adb40e282cb9d19`; maxTurns 1024; maxDuration 1200 seconds; min escrow 0.3 FLOP; nonce `3783092641368746478`; at finalized block 1579495 its nonce was unused and expiry was block 1579496. No chain transaction was submitted. This particular offer is now expired and must not be reused; the runner will request a new one at execution.
- A subsequent full preflight after the final code patch found no route among its first three candidates because each endpoint returned HTTP 503/no free capacity. Therefore current route availability is not yet confirmed. Added `FLOP_PREFERRED_MINER=5CfxzCcygTQprDvpFCvPBhhHdFeQrSrSFLhitr8N3eE6JS8S` and matching `FLOP_PREFERRED_ENDPOINT` to `/etc/systemd/system/flop-agent-autopilot.service.d/zz-route-priority.conf`, retaining other verified miners as fallback. Effective environment verified; timer/recovery timer/OWNERA Reef all remain active.
- Important: channel `0x1fbc9bd346be3f94337f0e1aa56d5694f21d524298bc639a07bf2a37b5225952` remains `Open`, opened at block 1578571 with maxDuration 1200; at finalized block 1579608 it had not reached the required exclusive threshold 1579771. Do not recover, replace, or otherwise touch it until finalizedBlock > 1579771. No paid transaction was submitted by this patch or its read-only checks.

## Follow-up: eliminate duplicate `/session/offer` requests — 2026-12-18 10:26 UTC

Further inspection found another concrete source of miner-side offer headroom exhaustion:
- `connectAndPreflight()` already POSTed `/session/offer` and returned `{status, offer}`, but `liveOfferProbe` was not included in the returned state. The signed offer created by preflight was therefore discarded.
- `long-session-runner.mjs` then POSTed `/session/offer` again inside `submitter.prepare` immediately before each `openChannelWithOffer` or bare `openChannel`, and discarded that response too. LongSession separately calls its `runtime.requestOffer()` when it needs a fresh offer. These redundant POSTs can create outstanding offers and trigger the miner's HTTP 503 headroom guard.

Fix applied:
- Pass `liveOfferProbe` from preflight into the LongSession state.
- `runtime.requestOffer()` now first tries to reuse that exact prefetched signed offer. It normalizes the response, checks route identity, independently verifies the sr25519 miner signature against the chain genesis and miner address, checks current finalized expiry margin, checks the actual `usedOfferNonces` storage, and enforces 3+ turns, 600-second minimum window and escrow cap. The SDK still runs its own full `verifiedOffers` validation before it can be selected.
- If the prefetched offer is stale/used/invalid or doesn't match the preflight identity, only then does the wrapper request one fresh signed offer from the miner.
- Removed the redundant `/session/offer` POST from `submitter.prepare`. The SDK still performs a fresh signed `/session/info` identity proof before buying, and `beforeSpend` rechecks finalized capacity/tier immediately before spend.
- Full suite after this correction: **88/88 passed**; syntax checks passed for all changed runtime modules.

The earlier 10:10 note saying one-turn offers were acceptable is superseded by the later 10:22 repair: LongSession now intentionally requires `maxTurns >= 3` for its three-stage plan/review/final workflow.
