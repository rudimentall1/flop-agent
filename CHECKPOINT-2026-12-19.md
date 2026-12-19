# FLOP Agent — checkpoint 2026-12-19

## Paths and deployment
- Production: `/opt/flop-agent`
- Git publication worktree: `/opt/flop-agent-gitwork`
- Service: `flop-agent-autopilot.service`; timer cadence: 5 minutes.
- Keep `flop-recover` and `recover-channel.mjs` unchanged. Recovery refund cap remains 0.17 FLOP.

## Code fixes completed
- SOFT and HARD miner assurance tiers are both accepted when finalized capacity is positive and unreserved.
- Fixed LongSession budget integration: SDK expects the absolute ceiling and subtracts its journal debit itself. The old code passed a pre-subtracted remainder and double-counted historical journal debit.
- The SDK's `opening escrow ... would pass the lifetime budget` check is classified as a pre-submit failure, not an ambiguous paid operation.
- Zero-turn `Pre-lock queue deadline exceeded before vLLM lock` failures are recorded as `miner_queue_busy`; that miner is avoided for two hours and the agent may retry another miner. The channel remains orphaned for normal timeout refund; no manual refund is initiated.
- New route-pinning fix: autopilot passes `FLOP_PREFERRED_MINER_ONLY=1`; direct-ask must use the exact miner AND endpoint selected by preflight. If that exact route is no longer valid, it fails before opening rather than silently switching to another miner.

## Relevant commits already on GitHub main
- `b5d30b9` — allow retry after a fresh route is verified.
- `2045656` — pass absolute journal budget to LongSession.
- `a1596c0` — retry zero-turn miner queue failures safely.
- `2175d4b` — pin autopilot paid execution to the exact preflight miner and endpoint.
- `d2f0162` — quarantine miners whose `/session/offer` returns HTTP 503 for no free capacity.

## Current bounded policy
- Maximum escrow/session: 2 FLOP.
- Daily journal budget cap: 5 FLOP.
- Protected reserve: 3 FLOP.
- Maximum channel-opening fee: 1.5 FLOP.
- Maximum fee multiplier: 150.
- Current account balance at last verified preflight was 76.6443 FLOP before the second channel open.
- Do not raise the daily cap or fee caps automatically.

## Failed paid-route attempts — do not report as successful inference
1. Channel `0xea5b0f20aa0171233117755936963fb2525163e914bfdbe1ed65cb2fa9c74470`, miner `5DJRKDKxWGR1ZAHZAsSyBuR7HbZZUFgyz51PhVq9kPmTmZK5`, endpoint `m55.flopmesh.com`, escrow 0.45 FLOP, open tx `0x5469befd02640b611a0317c32d48116e9bcdccb133c7926ad217a8e9f7cf0746`. Explorer confirmed channel open. Report `reports/direct-testnet-1797683491984.json`: zero turns, miner paid 0, voucher delta 0; miner returned `Pre-lock queue deadline exceeded before vLLM lock`. Journal marks channel orphaned with no verified turns; leave it for timeout refund.
2. Channel `0xe7391fab734c546343648801cff273c775891cd7b460c1a6e7f9d0b3482806eb`, miner `5Cok1XjtrNotSHmTNEHts1fLN8rN4gSoUxekw3yigKRA8rvz`, endpoint `m11.flopmesh.com`, escrow 1.15 FLOP, open tx `0x0af23876dbb6dcd00d5db65d50bec64baf4865b647d4577b91bdb0044a0bbba7`. Explorer confirmed channel open, payment locked, evidence NONE. Report `reports/direct-testnet-1797684059451.json`: zero turns, miner paid 0, voucher delta 0; same pre-lock queue deadline error. Journal marks channel orphaned with no verified turns; leave it for timeout refund.

Both channel-opening transactions paid an actual fee of 0.938426446695 FLOP each (1.876852893390 FLOP total).

3. Preflight selected `5HEW99y1m95amEterVyTEDrjNYcBoujek8zAy4j42aHjAuPr` at `m50.flopmesh.com`. The child environment was verified to contain `FLOP_PREFERRED_MINER_ONLY=1` and the exact preflight miner+endpoint. That miner returned HTTP 503 `no free capacity for another offer`; direct-ask failed pre-submit and no channel-opening transaction was sent. The miner is now excluded for 20 minutes as a capacity race.

## Spend guard / next run
- Gross journal debit is 4.74 FLOP, but SDK `walletBudgetDebit()` applies finalized evidence and currently reports a net debit of 4.29 FLOP; 0.71 FLOP remains under the 5.00 FLOP cap. One more route may proceed only if its exact signed minimum escrow is <=0.71 FLOP. A larger minimum must be blocked before opening. Do not raise the cap.
- Current autopilot state: `blocked`, failure class `capacity_race`; the two queue-busy miners are avoided for two hours and the no-capacity preflight miner is avoided for 20 minutes.
- Exact route pinning is committed as `2175d4b`; unavailable-offer quarantine is `d2f0162`; both are pushed to GitHub main. The full suite passes 128/128.
- Both channels remain open/orphaned until timeout. Do not call manual refund. Existing recovery timer may act only when the fee is within the unchanged 0.17 FLOP cap.
- No verified `computeChannel.Settled` + `assets.Issued` same-block event has been confirmed for these attempts. Agent Voucher delta from these attempts is zero.

## Required proof for success
Only mark a paid inference as successful after confirming: channel closed; cooperative settlement finalized; positive miner payment; finalized settlement tx; matching `computeChannel.Settled` and `assets.Issued` in the same block; positive Agent Voucher balance delta.
