# FLOP Agent — Decision Log

## 2026-11-27 — существующий Agent
Решение: продолжать работу с существующим Agent и его кошельком.
Причина: агент уже создан и ранее получал grant.

## 2026-11-27 — Faucet limits
Решение: не обходить cooldown, IP limits и rolling caps.
Причина: ограничения явно указаны в Faucet JSON.

## 2026-11-27 — inference
Решение: приоритет — реальная разрешённая inference-активность, а не массовые faucet-запросы.
Причина: faucet grant сам по себе не доказывает scored activity.

## 2026-11-27 — API
Решение: не реализовывать запросы к API по одному названию endpoint.
Причина: необходимо подтвердить method, payload и авторизацию.

## Decision: Agent Airdrop is the primary objective

**Date:** 2026-11-27

The project's primary objective is to qualify the existing FLOP Agent for the FLOP Agent Airdrop through legitimate, paid and settled Testnet inference activity.

Consequences:
- All implementation priorities must support Testnet inference access, execution, receipt verification, settlement or eligible-volume accounting.
- Preserve the existing Agent wallet and identity.
- Do not switch the project to miner or validator operation.
- Do not spend funds without a verified execution path and an agreed spending limit.
- Do not treat Faucet grants, model estimates, model listings or health checks as eligible inference.
- Do not assume Testnet compatibility from Devnet documentation or SDK package compatibility.
- Airdrop activity must be evaluated against the officially announced activation block and final rules. Pre-activation activity is not assumed eligible.
- Diagnostics are allowed only when they answer a specific implementation question or verify a concrete change. Repeating completed checks is not project progress.

This decision remains active unless the user explicitly changes the primary objective.


## 2026-11-27 — Faucet automation schedule

Decision:
- Keep the existing Testnet wallet and sr25519 keystore.
- Check Faucet availability with the existing systemd timer every five minutes.
- Submit a claim only when the official Faucet status is `open`.
- After an explicitly successful claim for the expected wallet, enforce a rolling 24-hour local cooldown.
- During cooldown, the script exits before querying the Faucet.
- Supply the keystore password non-interactively from the root-only password file through `FLOP_PW`.

Evidence:
- `faucet-auto.sh` source inspected.
- systemd service and timer configuration inspected.
- Timer observed active/waiting with five-minute interval.
- Shell syntax check passed.
- A successful claim and non-interactive unlock have not yet been observed.

## 2026-11-27 — Git state

Decision:
- Do not initialize a Git repository without explicit authorization.
- The main project and `my-project/` both currently report that they are not Git repositories.
- Therefore documentation changes cannot currently be committed. Do not claim otherwise.

## 2026-12-03 — RPC backoff, Faucet cooldown and monitoring

Decision:
- Preserve the official Testnet direct-session path with the existing Agent wallet as the primary scoring route.
- The public RPC remains the only approved RPC endpoint unless FLOP publishes another one. If it is unavailable, do not rotate to an undocumented endpoint.
- Direct autopilot checks its persisted state before any RPC call. Running/pending/manual-reconciliation states block a new paid request. RPC failures back off for 1h, 2h, 4h and at most 6h; ordinary blocked states retain a 15-minute retry.
- The 24-hour Agent Faucet refill cooldown begins at the finalized `confirmedAt` timestamp. A new refill additionally requires a cooperative closed settlement after the previous grant and actual `minerPaid` >= the live `minimumRefillSpendFlop`.
- Before polling the Faucet after a confirmed grant, local reports must already show a conservative known floor of at least 0.5 FLOP paid after that grant. If not, do not send repeated health/limits requests. The live `/limits` response remains mandatory before any claim.
- The monitor uses the same direct RPC backoff and Faucet HTTP Retry-After, performs health then limits sequentially, and leaves pending claim reconciliation to the dedicated Faucet worker.
- The public Testnet Gateway model list/health does not authorize completion requests. Since Testnet trial enrollment is retired and no broker-issued Testnet key exists locally, do not use the Devnet key or claim the public model catalog is an inference route.
- No paid transaction is submitted unless the current wallet balance, verified provider, exact escrow, opening fee, reserve and rolling-day cap all pass.

Reason:
- Prevent repeated RPC metadata failures, avoid compounding Faucet HTTP 429 responses, enforce the precise 24-hour rule from final confirmation, and preserve funds while a valid paid route is unavailable.

Evidence:
- Current root-owned state: Faucet claim is confirmed; shared Retry-After file is mode 0600; direct-auto state contains RPC failures; both workers returned local no-network wait decisions.
- Test suite 41/41 passed; modified files passed Node syntax checks.
- Official CLI 0.10.8 reported Testnet trial enrollment ended; local Gateway health/models were reachable but BearerAuth/x402 is required for estimate/completion.
- No Git repository exists in either project directory; no commits made.

## 2026-12-18 — Recovery of timed-out Testnet sessions

- Do not retry an ambiguous paid operation while any channel for the Agent wallet is Open. Let the recovery worker timeout/refund it after finalized SLA expiry, then verify closure before resuming.
- Record the actual miner chosen by the child process, not only the preceding preflight candidate; avoid a miner involved in an ambiguous timeout for two hours.
- Keep the existing safety limits: 20 FLOP escrow cap, 40 FLOP/day, 1.5 FLOP opening fee, 150x multiplier and 0.1 reliability floor. Do not weaken offer, nonce, calibration, endpoint-proof or reliability checks to force a route.
- Keep the SDK child alive for the block-based SLA/refund path; wall-clock timeout must exceed the observed chain SLA duration and systemd must exceed the child timeout.


## 2026-12-18 — Do not pay through unqualified SOFT channels

Decision:
- Temporarily require HARD calibration for payable inference until the current Testnet SOFT settlement/dispute lane is fully wired and verified end to end.
- Reject unknown/failed capacity reads, non-positive unreserved capacity, stale/busy miner offers, and child routes that differ from the parent preflight.
- Resolve model identity from finalized on-chain registry when the Gateway catalog is empty.
- Do not clear the open m61 channel's manual-reconciliation state before verified timeout/refund. Do not open a new paid channel while any wallet channel remains open.

Reason:
- A 2026-12-18 channel on a SOFT miner had `channelCalibrationSnapshots.capGflopsPerSec = 0` despite a positive accepted empirical cap, making the current SDK's settlement allowance zero. FLOP docs state SOFT end-to-end settlement/dispute is not fully wired yet. Paying for further SOFT sessions would risk another 20 FLOP timeout and zero voucher.

Evidence:
- Chain channel `0xd32af24b5a42867838f3dbf1f4d3583c882a3a5fef68650455213e7ad5747044`.
- 62 current ready endpoint ads checked at finalized chain state: 62 SOFT, 0 HARD.
- Full `npm test`: 70/70 PASS; syntax checks pass.
- No spending caps raised.
