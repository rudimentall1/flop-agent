# FLOP Agent Checkpoint — 2026-12-08

## Status at this checkpoint

- Agent Voucher balance: 37.63 (was 27.44; +10.19 earned this session)
- Native balance: ~0.5 FLOP (faucet claim eligible, one 10 FLOP grant pending)
- Chain: runtime 1014049; `transactionPayment.nextFeeMultiplier` back to ~1.0 after Dec 4–7 spike
- Production host: /opt/flop-agent (Node, systemd; not git-managed on host)

## Changes made in this session (backups in /opt/flop-agent/backups/pre-route-*, pre-capacity-*)

### direct-testnet.mjs

**Route fix (capacity + miner deduplication):**
- Switched candidate deduplication from per-miner (`seenMiners`) to per-(miner,nonce) pair
  (`seenCandidates`): allows trying a different nonce for the same miner if one nonce is used
  or fails, while still skipping miners that are capacity-blocked or error-blocked.
- Added `capacityBlocked` set: a miner that fails `readMinerCapacity`, `minerCalibrated`,
  `fetchProvenSessionInfo` / identity proof check, or throws an exception is excluded from
  all further candidate iterations.
- Switched indexer URL to `offerVerificationIndexer(candidate.indexerUrl, OFFICIAL_OFFER_INDEXER)`
  so SDK signed-offer verification is always pinned to the official Testnet mailbox; discovery
  mirrors are used only for candidate listing and endpoint metadata.
- `u8aToHex` import added to `runDirectTestnetCli` scope (fixes a crash after settlement where
  the hash comparison threw `ReferenceError: u8aToHex is not defined` and stalled the autopilot
  loop, even though vouchers had been earned).

**Other:**
- `FLOP_CLI_DIR` path support: CLI/SDK 0.11.1/0.16.0 is loaded from an env-configurable directory
  (default `/root/.local/share/flop-cli/0.11.1`).
- `connectWithRetry`: WS RPC with automatic reconnect on initial failure (HTTP RPC returns 429 from
  Cloudflare and breaks all subsequent queries).
- `readMinerCapacity` guard before open: runtime 1014049 introduced per-miner capacity reservations
  (`computeChannel.MinerCapacityFullyReserved`); a full miner now costs the opening fee before
  failing. Pre-flight capacity check avoids spending the fee on a miner that cannot accept a
  channel.
- `FLOP_AVOID_MINERS` env: comma-separated miner addresses the autopilot will not route to;
  populated at runtime by the guard after a confirmed capacity failure.
- `ROUTE_MAX_CANDIDATES` / `ROUTE_BUDGET_MS`: cap the route-search loop to prevent long hangs
  when many miners report stale offers.

### direct-testnet-guard.mjs

- `projectOpenFee(multiplier, baseFee)`: computes expected opening fee before submitting.
- `feeWindowDecision(params)` / `budgetedOpenFee(params)`: autopilot decides whether to wait
  for a cheap fee window and how much escrow is safe after reserving the opening fee.
- `canAutoReconcile(state, channelList)`: clears a stale `running`/`manual_reconcile_required`
  state only when flopscan confirms no open channel for the wallet.
- `isRpcUnavailableText(msg)`: classifies Cloudflare 429 / connection errors so the autopilot
  does not backoff for the full 15 minutes on a transient RPC failure.
- `classifyFaucetClaimResult(response)`: maps every faucet API response to a typed action
  (`wait_retry`, `wait_nextFreeAt`, `accepted`, `daily_cap`, etc.) aligned with flop.network/llms.txt.
- `latestFaucetGrant(state)`: reads the most recent confirmed grant timestamp from local state.
- `activeAvoidMiners(state)` / `parseAvoidMiners(env)`: read/write the runtime avoid list.
- Retry classification for autopilot:
  - `fee_window_missed` → retry immediately (no 15-min backoff).
  - `capacity_race` (MinerCapacityFullyReserved) → 60 s.
  - `dispatch_rejected` / `no_verified_route` → 5 min.
  - all others → 15 min (unchanged).

### direct-auto.mjs

- Env-driven limits: `FLOP_MAX_OPEN_FEE`, `FLOP_AUTO_MAX_ESCROW`, `FLOP_DAILY_CAP`.
- Auto-reconcile: stale running/manual_reconcile_required state cleared against flopscan.
- Faucet keepalive: if more than `FLOP_KEEPALIVE_AFTER_HOURS` have passed since the last
  confirmed grant with no settled session, that run uses the keepalive fee cap so the next
  faucet refill can be unlocked.
- `avoidMiners` passed to route selection after a capacity failure.
- `capacity_race` / `dispatch_rejected` classified from CLI output and routed to the correct
  backoff window.

### faucet-agent-claim.mjs

- `FLOP_CLI_DIR` path support (matches direct-testnet.mjs).
- `classifyFaucetClaimResult(response)`: unified response classification (from guard module).
- `reconcileGrantFromChain(wallet, state)`: fallback settlement check against the flopscan
  compute-channels API when the local direct-session JSON report is absent; validates channel
  ownership, cooperative settlement, minerPaid ≥ threshold, block hash cross-checked against
  the Testnet RPC, and settlement timestamp after the last confirmed grant. Fixes the original
  root cause: sessions settled on-chain but not recorded locally no longer prevent faucet claims.
- `FAUCET_SENDER` constant: the known faucet sender address is used to verify incoming grants
  against the chain rather than trusting local state alone.

### test/direct-testnet-guard.test.mjs

- 67 tests (was 50): added coverage for
  - capacity-blocked miner deduplication
  - `feeWindowDecision` / `budgetedOpenFee` parameter combinations
  - `classifyFaucetClaimResult` for every documented response type (faucet_busy, daily_cap,
    transfer_failed, agent_daily_cap, agent_spend_missing, accepted, unknown)
  - `canAutoReconcile` stale-state detection
  - `u8aToHex` import regression (reads direct-testnet.mjs source and verifies the import)

## Verification

- `node --check` on all five changed files: PASS
- `node --test` (Node 24): 67/67 PASS, 0 fail
- Read-only server preflight (sliced copy in /tmp, not /opt/flop-agent):
  - qwen/qwen3-4b: exit 0, ROUTE OK, miner 5EcfXcmvyjTL (66 s)
  - qwen/qwen3-8b: exit 0, ROUTE OK, miner 5HEW99y1m95a (43 s)
- Temporary copy removed; /opt/flop-agent unchanged.

## Systemd configuration (see deploy/systemd/)

Deploy the drop-in files to match the production host:

```
/etc/systemd/system/flop-agent-autopilot.service.d/fee-window.conf
/etc/systemd/system/flop-agent-autopilot.service.d/route.conf
/etc/systemd/system/flop-agent-autopilot.timer.d/frequency.conf
```

Base units are in `deploy/systemd/units/`; override drop-ins are in `deploy/systemd/dropin/`.

## Production deployment

The source changes are committed to the repository only. /opt/flop-agent was **not** modified.
To deploy: copy the five .mjs files to /opt/flop-agent and reload the timer.

```sh
cp direct-auto.mjs direct-testnet.mjs direct-testnet-guard.mjs faucet-agent-claim.mjs /opt/flop-agent/
cp test/direct-testnet-guard.test.mjs /opt/flop-agent/test/
# verify on the host:
cd /opt/flop-agent && node --test
systemctl restart flop-agent-autopilot.timer flop-faucet.timer
```

Confirm /opt/flop-agent/node_modules is current (`npm ci` if needed after a fresh checkout).

---
## 2026-12-11 update: async faucet lane

- Flop Labs (Dec 10): agents get their own faucet lane via asynchronous claims (`"async": true`, `202` + receipt, poll `GET /v1/testnet/agent-claims/status`).
- No code change needed in `faucet-agent-claim.mjs`: it calls `claimTestnetAgentFunds` from the SDK, and SDK 0.17.1 (CLI 0.12.1) implements async + receipt polling. The faucet worker now loads CLI 0.12.1 via `deploy/systemd/dropin/flop-faucet.service.d/cli.conf`. Autopilot stays on CLI 0.11.1.
- Preflight with 0.12.1: ready, minimum refill spend 0.425 FLOP.
- Last grant confirmed 2026-12-11 00:04 UTC (balance ~10.49 FLOP). Autopilot waiting on infrastructure: public RPC 429/WS drops and official mailbox HTTP 503; it backs off and retries (rpc_unavailable class).
- Voucher rule announced (Dec 9): vouchers = min(escrow, G_n processed x fixed price). Not yet visible: the last two mints were 1:1 to escrow.

---
## 2026-12-13: why the agent idled for 2 days, and the fix

- Market was healthy (Qwen3-14B: ~215k channels and ~167k distinct agents in 24 h). Our runs failed to find a route.
- Root cause 1 (ours): the official mailbox read used `minExpiry = finalized block + 1`, which changes every block, so every request missed the 9 s Cloudflare cache and hit an origin that answers 502/503/504 under load. The read had no retry and one failed page (of up to 10) discarded the whole mailbox result, leaving only the small fallback list. Fix: `fetchOfferPage` retries 429/5xx four times with backoff, and `minExpiry` is rounded DOWN to a 25-block bucket (`bucketMinExpiry`); expired offers are still filtered later by `expiry > finalizedBlock`.
- Root cause 2 (ours): the autopilot model list had only 4B/8B/1.7B. Qwen3-4B has 0 ready endpoints; 14B has 43 and 8B 18. Order is now 14B, 8B, 4B, 1.7B (`route.conf`). Vouchers do not depend on the model.
- Root cause 3 (ours, 12-12): `STOP: PRE_SUBMIT:` output froze the state; fixed and covered by the watchdog.
- Result after the fix on the server: routes found for 14B and 8B, session settled, +9.9488 vouchers (open fee 0.039 FLOP). Faucet answered `faucet_busy` (capacity full, nothing paid); the worker retries by the llms.txt rules.
- Tests: 70/70 (`node --test test/` only; plain `node --test` on the server also picks up copies under backups/ and shows false failures).

---
## 2026-12-13 (later): stale RPC backends

Found with 4 consecutive connections to `wss://testnet.flop.network`: one landed on a backend stuck ~1000 blocks behind (finalized 1341899, balance 0.499 instead of 19.499, tx submit rejected with `1010: Invalid Transaction: Transaction has a bad signature`). The load-balanced public RPC is per-connection; the explorer used as a reference is itself flaky (`Era-T reader unavailable`).

Changes (tests 73/73, deployed to the server with backups `backups/pre-timestamp-*`, `pre-stale-*`, `pre-pinned.*`, `pre-freshstatus.*`, `pre-budget.*`):
- `connectWithRetry`: reject and reconnect when the best block's on-chain timestamp is older than 90 s (self-contained, no external reference), plus the explorer-head comparison when available; up to 8 attempts.
- `readConsistentFinalizedState`: balances/vouchers are read at one finalized hash; a finalized block older than 300 s or trailing the network is retried.
- `direct-auto`: `runFreshStatus` re-runs the read-only status if its finalized block trails the network.
- `rpc_rejected` class: `1010: Invalid Transaction` at submit means the node refused the extrinsic at pool validation (nothing included, no fee). Handled as a safe failure and retried after 60 s instead of freezing the state as `manual_reconcile_required`. Verified on chain first (nonce unchanged, balance intact, no channel).
- `budget_exhausted` retries after 60 s (was 15 min) so a faucet grant is used immediately.
- Faucet worker: `retryBusy: true` (SDK 0.17.1 repeats the same signed request once on `queue: busy`), CLI 0.12.1 via drop-in, timer every 2 min. Result: faucet granted 19 FLOP (grant grows with spend).
