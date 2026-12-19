# FLOP Agent Checkpoint — 2026-12-05

## Wallet
- Network: FLOP Testnet
- Address: 5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB
- Last confirmed faucet grant: 10 FLOP
- Grant tx: 0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779
- Local grant confirmedAt: 2026-12-02T17:37:12.106Z
- Latest observed native balance: 3.634771945618745038 FLOP (explorer account API, 2026-12-05)
- Existing Agent Voucher balance last user screenshot: 15.01

## Root cause found
The Faucet worker only searched local direct-testnet JSON reports. It missed qualifying post-grant sessions present in finalized Testnet chain/indexer data but absent from local direct-session reports. Therefore it falsely returned waiting_for_qualifying_settlement and sent zero claim requests for days.

## Verified qualifying post-grant settlements
Both are for this wallet, finalized, cooperative, paid to independent miners, and exceed the live 0.5 FLOP refill threshold. Their settlement block hashes were cross-checked against chain_getBlockHash on the official Testnet RPC.

1. Channel 0x69b00e5b4a2acf77a21df1e0dcb6d17f857ad38091b724c5ccd66a007e9fa9f9
   - Miner: 5EA41rWduFpRFaTy39meVLhqMSHiWu3u8oNu5u2brqphomGE
   - Miner paid: 4.25 FLOP
   - Settlement block: 619154
   - Block hash: 0xc5b6be0c8bbd47cfb3e1bdd69216df38480d0cb4b6f59f889d26a622f0cb04ab
   - Settlement extrinsic: 0xc6b5ac6e089626f956c7d941f8e9510e764ef30b1a00e6c1e2f6c324ce21a008
   - Timestamp: 2026-12-02T18:46:44Z
2. Channel 0xe79409b1d8a7a8ce8880d544e1e6c0043829aa7c14bcf121b28ba47f92d7fbbc
   - Miner: 5EC1T7kDZUnDGTLwFJ1AwUHnZmFM6HEY4yTsGusD8n8NLrAW
   - Miner paid: 4.25 FLOP
   - Settlement block: 622004
   - Block hash: 0x60d956b3375129c0daf1f78c0f1e57d4acd921b95f002fe138a39597c05f6a7a
   - Settlement extrinsic: 0x857f519c65015246a3f2e9bc8e806d3bc2248ca7755fd7c77c4a73e5ba39733c
   - Timestamp: 2026-12-02T19:35:43Z

These settlement blocks match the user's explorer voucher mints of 5 Agent Voucher each at blocks 619154 and 622004.

## Changes made
- faucet-agent-claim.mjs
  - Preserves local-report detection.
  - Adds fallback reconciliation against https://testnet.flopscan.io/api/compute-channels?agent=<wallet>.
  - Fetches channel detail and requires exact wallet ownership, independent miner, settled/PAID state, finalized observation, cooperative settlement, settlement timestamp after last grant, minimum minerPaid, valid block hash and extrinsic hash.
  - Cross-checks settlement block hash with https://testnet.flop.network JSON-RPC chain_getBlockHash before treating it as qualifying.
  - Persists Cloudflare HTTP 429 Retry-After from the signed claim endpoint to the shared backoff file.
- direct-testnet-guard.mjs
  - Reduces the faucet_busy retry floor from 15 minutes to 60 seconds while still honoring server Retry-After.
  - Handles signed-claim HTTP 429 with its Retry-After rather than treating it as a 24-hour cooldown.
- test/direct-testnet-guard.test.mjs
  - Added coverage for faucet_busy and signed-claim 429 retry windows.

## Verification
- node --check faucet-agent-claim.mjs: PASS
- node --check direct-testnet-guard.mjs: PASS
- npm test: PASS, 50/50
- node faucet-agent-claim.mjs --preflight: ready=true; Testnet Faucet open; refill=10 FLOP; minimum qualifying spend=0.5 FLOP; signingHeld=false.
- node faucet-agent-claim.mjs --auto passed settlement eligibility and submitted a signed claim, but Faucet returned HTTP 503 faucet_busy with Retry-After 27 seconds. The response said the attempt did not reach the Faucet.
- One retry after the server wait returned Cloudflare HTTP 429 / error 1015 with Retry-After 3598 seconds. No grant amount or transaction hash was returned.
- Backoff persisted to /root/.flop/faucet-http-backoff.json, retryAt 2026-12-05T06:21:37Z.
- A subsequent --auto check returned wait with networkRequestsSent: 0.
- Latest explorer native balance remained 3.634771945618745038 FLOP; no new grant is confirmed.

## Current status / next action
- The original false-negative settlement gate is fixed.
- The claim is eligible on chain, but Cloudflare currently blocks further POSTs from the server for about one hour.
- Do not use proxies, IP rotation or alternate identities. Do not retry before 2026-12-05T06:21:37Z.
- The 5-minute systemd timer remains enabled; it should observe the persisted backoff and skip network requests until eligible.
- After Retry-After expires, run node /opt/flop-agent/faucet-agent-claim.mjs --auto once, then verify the finalized faucet tx and wallet balance before declaring success.

---
## 06:30 UTC update: fee-window autopilot (Claude)

### Why the agent earned nothing for ~3 days
1. Dec 3: FLOP_MAX_FEE_MULTIPLIER default 2.5 was below the normal pre-upgrade multiplier (3-5x; the Dec 2 sessions settled at 3.15x/3.60x). The agent blocked itself on a healthy chain.
2. Faucet worker false negative (fixed earlier today, see above).
3. From Dec 4 ~07:00 UTC (runtime 1014047, ComputeChannel), nextFeeMultiplier runs 30-900x (flop-labs/network #2787, #2852, #2454).
   It moves in a ~100-block sawtooth (block ~1.05 s): falls 5-8 %/block in empty blocks and rises ~2.5 %/block under load.
   A single check every 15 min almost never lands in a trough.

### Measured
- Opening fee is linear: ~0.0111 FLOP per 1x (0.014 @1.23x, 0.035 @3.15x, 3.4 @306x). Real on-chain TransactionFeePaid values.
- Vouchers = escrow of a settled session (5 FLOP escrow -> 5 Agent Voucher; minerPaid 4.25).
- Signed offers expire ~480 blocks (~8 min) ahead.

### Changes (backups in backups/pre-feewindow-*)
- direct-testnet.mjs: `FLOP_FEE_WINDOW_WAIT_SECONDS`. direct-ask keeps the verified route, watches every block and submits only when
  the projected open fee is <= --max-open-fee and the multiplier is <= cap. It stops 90 blocks before the offer expires. On a miss it throws
  `PRE_SUBMIT: FEE_WINDOW_MISSED ...; nothing was submitted`. beforeOpen still does the exact paymentInfo check as the final guard.
- direct-auto.mjs:
  - FLOP_MAX_OPEN_FEE is now from env (default 0.09 unchanged).
  - A high multiplier is not a blocker when waiting is on.
  - Escrow is budgeted with the capped fee.
  - fee_window_missed retries with no 15-min backoff.
  - TIMEOUT includes the wait.
  - Auto-reconcile: a running/manual_reconcile_required state older than 45 min is cleared only if flopscan shows no open channel for the wallet.
  - Faucet keepalive (FLOP_KEEPALIVE_*): 6 h after a grant with no settled session, that run accepts the keepalive fee cap so the next refill is unlocked.
- direct-testnet-guard.mjs: projectOpenFee, feeWindowDecision, budgetedOpenFee, canAutoReconcile, fee_window_missed retry. Tests: 55/55.
- systemd: flop-agent-autopilot.service.d/fee-window.conf has the wait (420 s), max fee 0.7 (~63x), cap 65x, TimeoutStartSec 2400, keepalive 2.0 FLOP / 200x / 6 h.
  flop-agent-autopilot.timer.d/frequency.conf runs every 5 min.

### Rollback
rm -r /etc/systemd/system/flop-agent-autopilot.{service,timer}.d && systemctl daemon-reload && systemctl restart flop-agent-autopilot.timer
cp backups/pre-feewindow-*/direct-*.mjs . && cp backups/pre-feewindow-*/direct-testnet-guard.test.mjs test/

### State at 06:25 UTC
- Balance 3.63 FLOP is too low for min escrow 3 + fee 0.7 + reserve 0.5, so the autopilot waits for the faucet.
- Faucet: eligible (settled spend after the Dec 2 grant). At 06:24 it returned 503 faucet_busy (Retry-After 35 s); the 5-min timer keeps retrying.
- When Flop Labs ships the lower-fee runtime, multipliers return to ~1-5x. Every run then opens immediately at ~0.03 FLOP fee, with no config change.

---
## Faucet nonce rules aligned with official docs (flop.network/llms.txt)
- faucet_busy -> wait retryAfterSeconds (min 60 s), then a higher nonce. Already correct; unchanged.
- unknown/pending/accepted -> same nonce and same signature. Already correct; unchanged.
- daily_cap -> previously a 24 h wait + new nonce. NOW: wait until max(retryAfter, details.nextFreeAt), then the SAME nonce (reconcile).
- transfer_failed -> previously a 24 h wait. NOW: higher nonce after retryAfter (min 60 s).
- agent_daily_cap -> previously max(lastAttempt+24h, nextEligibleAt). NOW: exactly nextEligibleAt.
- agent_spend_missing -> previously a 24 h wait. NOW: re-poll every 5 min. The worker re-checks qualifying settlement before signing, so no requests are sent until spend exists.
- The docs do not specify any "failed nonces in queue order" rule.
- Tests: 56/56. Backup: backups/pre-nonce-*.

---
## 2026-12-08: agent working again (Claude). First session after the fix: +10.19 Agent Voucher (27.44 -> 37.63)
Channel 0x2fde336d... escrow 10.189, minerPaid 8.661, settled/PAID at block 1076890. 15% of escrow is NOT refunded (it is the protocol cut), so only vouchers == escrow count.

### Root causes found today
1. The public RPC (https://testnet.flop.network over HTTP) answers 429 from Cloudflare -> autopilot reported "no_verified_route" without ever reaching a miner. Fix: FLOP_TESTNET_READ_RPC=wss://..., connect retries (connectWithRetry), 429 classified as rpc_unavailable.
2. Reliability filter 0.55 left 1-2 candidates. Fix: FLOP_MIN_RELIABILITY_SCORE=0.1 (still sorted best-first, every candidate fully verified), route search limited to 15 miners / 80 s.
3. Fee multiplier is back to 1.0 (runtime 1014049), opening fee ~0.012 FLOP; caps tightened to 0.2 FLOP / 15x (keepalive 1.0 / 90x).
4. Runtime 1014049 reserves miner capacity per channel: opening on a miner with full capacity fails with computeChannel.MinerCapacityFullyReserved (D-0542), fee spent, no channel. Fix: readMinerCapacity() check in route selection AND in beforeOpen; if it still fails, the miner is avoided for 20 min (state.avoidMiners / FLOP_AVOID_MINERS) and the retry is immediate (failureClass capacity_race), after the explorer confirms that no channel was opened.
5. direct-testnet.mjs crashed after every settled session with "u8aToHex is not defined" -> no evidence report, autopilot stuck in manual_reconcile_required (also happened on Dec 5). Fixed + regression test.
6. Faucet worker: "fetch failed" before signing was stored as a refusal (24h wait) and the real grants (Dec 5 07:07, Dec 6 13:49 UTC, 10 FLOP each) were unknown to it. Now reconcileGrantFromChain() reads faucet batchAll transfers from the explorer; a lost response counts as unknown (same nonce).
7. no_verified_route is rechecked after 5 min instead of 15.

### Config
- /etc/systemd/system/flop-agent-autopilot.service.d/route.conf (new): FLOP_CLI_DIR=0.11.1 (SDK 0.16.0), WS read RPC, reliability 0.1, models 4b,8b,1.7b, caps. fee-window.conf unchanged. Faucet worker still uses CLI 0.10.8 on purpose.
- Rollback: rm /etc/systemd/system/flop-agent-autopilot.service.d/route.conf && systemctl daemon-reload; code: backups/pre-route-*, backups/pre-capacity-*.
- Tests 62/62.

### State
- free FLOP 0.50 (reserve), Agent voucher 37.63. Next refill: faucet worker retries (503 faucet_busy = Flop Labs queue); after a grant the autopilot opens the next session automatically.
