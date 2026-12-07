# FLOP Agent — Session Checkpoint

**Checkpoint date:** 2026-12-07  
**Repository:** `rudimentall1/flop-agent`  
**Migration status:** Initial repository setup only; production source not imported.

## Production environment

- Host: `Gensyn2.play2go.cloud`
- Installation: `/opt/flop-agent`
- Runtime: Node.js 24.x (previously observed as v24.18.0)
- Production autopilot service: `flop-agent-autopilot.service`
- Remote Desktop Commander reported the host offline at checkpoint time.

The values above are historical observations from prior sessions, not a live health check.

## Known project characteristics

- Package previously observed as `flop-agent-preflight@0.1.0`.
- Existing scripts previously observed:
  - `npm test` → `node --test test/*.test.mjs`
  - `npm run check` → `node check.mjs`
- Existing implementation includes direct Testnet route discovery, offer validation, endpoint proof checks, escrow/fee budgeting, and autopilot state handling.
- These observations must be revalidated against the actual files after server access is restored.

## Known issue to investigate after import

The route-discovery path has previously reported:

`offer not returned as a valid signed offer by SDK`

The current code path compares the candidate offer nonce against SDK-returned eligible offers after model identity, on-chain nonce, and miner calibration checks. The exact reason for SDK exclusion is not yet established.

A separate previously identified concern: FLOPMesh fallback discovery may only run when the primary merged candidate list is empty, rather than when primary candidates exist but all fail later validation. This must be confirmed against imported source and tested before any change.

## Non-negotiable safety constraints

- Do not bypass miner signature validation.
- Do not reuse an on-chain offer nonce.
- Do not weaken endpoint proof, model identity, fraud, or dispute checks to force a route.
- Do not initiate paid sessions or escrow during diagnostics.
- Do not modify the live production installation during repository migration.
- Never commit secrets, wallet material, or live runtime state.

## Next action

Reconnect to Gensyn2, create and verify a timestamped backup of `/opt/flop-agent`, then perform a read-only inventory and secret scan before importing source files.
