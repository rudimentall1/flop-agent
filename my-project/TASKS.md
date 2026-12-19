# FLOP Agent — Tasks

## Current state (2026-11-27)

### Completed / present
- [x] Inspect main project structure and documentation.
- [x] Confirm main project and `my-project/` are not Git repositories.
- [x] Confirm installed Node.js dependencies with `npm ls --depth=0`.
- [x] Create Testnet Faucet automation script `faucet-auto.sh`.
- [x] Configure systemd oneshot service `flop-faucet.service`.
- [x] Configure systemd timer for five-minute checks.
- [x] Add a 24-hour cooldown after a successful claim.
- [x] Configure password delivery through `FLOP_PW` and `--password-env`.
- [x] Validate shell syntax with `bash -n`.

### Not yet verified
- [ ] Observe a successful Faucet claim using the existing sr25519 wallet.
- [ ] Confirm the CLI unlocks the keystore non-interactively during an actual claim.
- [ ] Verify the resulting grant/balance using an authoritative Testnet source.
- [ ] Verify timer behavior after a successful claim and through the full 24-hour cooldown.

## P0 — Primary objective: Agent Airdrop

### Testnet inference access
- [ ] Identify an officially supported Testnet Agent authentication/access path.
- [ ] Establish whether Direct Sessions are supported by the live Testnet runtime.
- [ ] Identify an actually reachable Testnet provider or supported Gateway route.
- [ ] Preserve the existing Agent wallet, identity and credentials.
- [ ] Do not spend funds until route, cost and spending limit are clear.

### Real inference and settlement
- [ ] Implement the smallest supported Testnet inference flow.
- [ ] Validate provider identity and execution response.
- [ ] Verify session receipt and settlement using protocol-supported evidence.
- [ ] Prevent duplicate paid requests after ambiguous failures.
- [ ] Persist auditable evidence without exposing secrets.

### Airdrop eligibility
- [ ] Track the official voucher-earning activation block and final rules.
- [ ] Count only sessions that satisfy official eligibility requirements.
- [ ] Maintain auditable session IDs, timestamps, eligible volume and settlement evidence.
- [ ] Do not assume pre-activation activity qualifies or will be backfilled.

## Engineering and documentation
- [ ] Add focused tests when implementing inference/receipt/accounting logic.
- [ ] Keep PROJECT_CONTEXT.md aligned with observed implementation and configuration.
- [ ] Update DECISIONS.md when an architectural or operational decision is made.
- [ ] Keep README.md accurate about Devnet versus Testnet capabilities.
- [ ] If Git is later authorized and initialized, commit documentation with corresponding code changes.

## Constraints
- Do not run a miner or validator.
- Do not create another wallet or Agent identity.
- Do not bypass Faucet cooldown, IP limits or rolling caps.
- Do not expose passwords, mnemonics, private keys or API credentials.
- Do not restart unrelated services on the shared server.
- Do not add dependencies or infrastructure without demonstrated need.
- Do not repeat diagnostics unless they answer a specific engineering question.

## Current state — 2026-12-03 04:46 UTC (supersedes 2026-11-27 snapshot)

### Completed and verified
- [x] Preserve the existing Agent wallet and identity; no additional wallet created.
- [x] Verify scored earning activation block 448897 from official Faucet limits and on-chain settlement evidence.
- [x] Establish the supported Testnet direct-session path for the existing wallet.
- [x] Execute real Testnet inference and preserve cooperative closed settlement reports.
- [x] Verify settlement transaction hashes and record actual miner-paid amount separately from escrow/voucher delta.
- [x] Add spending guards for fee, reserve, escrow, rolling-day cap and reliability/offer verification.
- [x] Prevent automatic duplicate submissions after ambiguous paid operations.
- [x] Implement the Agent Faucet with persistent nonce state, Retry-After handling and post-grant spend eligibility.
- [x] Keep Faucet, direct autopilot and monitor systemd timers enabled.
- [x] Add tests for RPC backoff, no-network skips, Faucet cooldown and monitor polling; latest suite passes 41/41.

### P0 — current blocker
- [ ] Restore a usable connection from Gensyn2 to the officially published Testnet RPC `wss://testnet.flop.network`. The current failure is at WebSocket / `state_getMetadata`; do not replace it with an undocumented endpoint.
- [ ] At the next recorded backoff deadline, run one bounded preflight and inspect whether the public RPC has recovered. If it has not, retain exponential backoff and investigate official FLOP status/communications rather than increasing polling frequency.
- [ ] After RPC recovery, refresh current wallet balance, voucher balance, finalized head, and signed offers. Previous route and balance quotes are stale until re-read.
- [ ] Execute one post-grant paid inference session with a fresh verified route, under existing reserve, fee and daily spend limits.
- [ ] Verify a finalized cooperative settlement with actual miner payment >=0.5 FLOP after the 2026-12-02 17:37:12.106 UTC grant.
- [ ] Once both the post-grant spend and 24-hour cooldown have elapsed, re-read live Faucet limits and request the 10 FLOP refill only if Agent claim eligibility remains open.

### P1 — gateway alternative (not currently usable)
- [ ] Obtain an official broker-issued Testnet key only if FLOP provides one through a supported broker process and confirms that this paid path counts for the project's objective.
- [ ] Do not use the Devnet gateway key, retired Testnet trial enrollment, public `/models` catalog, unscored/free inference, or unsigned local receipts as proof of scored Testnet activity.

### Operating constraints
- No miner/validator deployment, no additional wallet, no Faucet bypass, no undocumented RPC endpoint, no speculative spend.
- Keep the 5-minute Faucet, 15-minute direct-autopilot and 30-minute monitor timers enabled; local backoff gates decide when external requests are permitted.
- Root project and context directories are not Git repositories. Do not initialize Git or claim commits exist.

## 2026-12-18 — Recovery status

- [x] Restore `openFromExplorer` scope in `recover-channel.mjs`; recovery service no longer crashes.
- [x] Preserve successful reliability API pages across transient 503s, with retry and explicit partial status.
- [x] Capture the actual miner from timed-out child output and add a temporary avoidance entry.
- [x] Extend child/systemd wall-clock limits so the SDK can reach the on-chain SLA/refund path.
- [x] Run full test suite: 65/65 passing; verify a read-only Qwen3-14B alternate route through m58.
- [ ] Reconcile the still-Open m55 channel (20 FLOP escrow) after finalized SLA expiry; verify the refund/closure on explorer.
- [ ] Confirm autopilot's next run after reconciliation completes a paid inference, cooperative settlement and positive Agent Voucher delta.


## 2026-12-18 06:55 UTC — Current blocker after route repair

### Completed
- [x] Make miner-capacity reads fail closed and reject non-positive unreserved capacity.
- [x] Require live miner `/session/offer` HTTP 200 before an open and repeat the check immediately before transaction submission.
- [x] Pin direct-ask child to the exact miner/endpoint approved by the parent autopilot preflight.
- [x] Temporarily require HARD tier for payable inference because the current SOFT settlement/dispute lane is not yet fully wired and a new SOFT channel snapshot cap was zero.
- [x] Fall back to the finalized on-chain model registry when the Gateway catalog is empty.
- [x] Upgrade isolated CLI/SDK to 0.12.3/0.17.2 and configure autopilot to use it.
- [x] Full tests 70/70; syntax checks pass.

### P0 — external protocol/market dependency
- [ ] Reconcile/refund the open SOFT channel `0xd32af24b5a42867838f3dbf1f4d3583c882a3a5fef68650455213e7ad5747044` (20 FLOP escrow; last confirmed finalized block 1573421; SLA deadline 1574106) before any new paid request.
- [ ] Wait for a live HARD-tier miner offer with a positive finalized unreserved cap and live endpoint `/session/offer` proof. Last endpoint-ad sample: 62 ready endpoints, all SOFT, zero HARD.
- [ ] Resume after FLOP confirms SOFT settlement/dispute is implemented, OR a HARD provider is advertised and passes every guard; verify finalized cooperative settlement and positive Agent Voucher delta.

### Guardrails
- Do not weaken the HARD, live-offer, capacity, nonce, reliability, model proof, escrow, opening-fee, reserve or daily-cap rules to force a paid transaction.
- No new wallet, no miner/validator installation, no unrelated service restart.

### Balance snapshot — 2026-12-18 06:56 UTC
- Agent Voucher balance 166.521916582532657758 FLOP-equivalent, unchanged from Dec 16; incremental rewards since the last successful report: 0.
- Free wallet balance 65.980801291720648952 FLOP; reserved 1 FLOP; current SOFT channel escrow 20 FLOP remains locked until SLA timeout/refund at deadline block 1574106.
