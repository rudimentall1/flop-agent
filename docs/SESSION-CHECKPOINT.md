# FLOP Agent — Session Checkpoint

**Checkpoint date:** 2026-12-07 12:00 UTC
**Repository:** rudimentall1/flop-agent
**Migration status:** Source import and follow-up fixes are published to GitHub main in commit 61ad2fa; CI passed. Production remains untouched.

## Production environment

- Host: Gensyn2.play2go.cloud
- Production installation: /opt/flop-agent
- Runtime: Node.js 24.x (previously observed as v24.18.0)
- Autopilot timer: flop-agent-autopilot.timer
- Monitor timer: flop-agent-monitor.timer
- Faucet timer: flop-faucet.timer

The three timers were visible in systemctl list-timers --all during migration. The flop-agent-autopilot.service oneshot unit itself reported inactive between timer runs; this is not by itself evidence that the timer is disabled.

## Repository and import

- GitHub repository: https://github.com/rudimentall1/flop-agent
- Repository visibility: public.
- The repository already contained an initial safety/documentation commit.
- The original /opt/flop-agent directory was not a Git repository; no previous local Git history existed to preserve.
- Production source files, tests, package manifests/lockfile, README, historical checkpoints, and my-project/ governance docs were copied to /opt/flop-agent-gitwork.
- Existing file layout and runtime code were preserved; no business logic was intentionally changed.
- The full original directory was archived before import. See docs/PRODUCTION-INVENTORY.md for archive path and SHA-256.

## Exclusions

Generated reports, market cache, dependencies, backup snapshots, the separate technocore/ project, private wallet/runtime state, and live systemd configuration were not committed. They remain outside the public repository; the full pre-import archive preserves the original directory tree.

## 2026-12-07 follow-up — routing, autopilot and security

### Resolved routing defects

- FLOP_INDEXER_URL was set to https://flopmesh.com in the shell environment. The old code treated that mirror as the SDK verification indexer. The SDK's miner-filtered /api/session-offers query returned an empty list from this mirror even though the same signed offer existed in the official mailbox.
- SDK signature and nonce verification are now pinned to https://mailbox.testnet.flop.network regardless of discovery mirror configuration.
- Primary and mirror discovery candidates are merged instead of consulting fallback only when the primary joined list is empty.
- When a mirror has a ready endpoint but the official offer has a newer nonce, the route metadata can be paired with the official mailbox offer. The mirror's offer and signature are discarded; the SDK verifies the official signed offer, on-chain nonce, model identity, calibration and endpoint proof.
- Candidate iteration now deduplicates by miner + nonce, not miner alone. A used/invalid nonce no longer prevents trying another fresh offer from the same miner.
- Regression tests cover source merging, official signature-source pinning, fallback endpoint pairing and route safety checks.

### Live Testnet market snapshot

- Read-only finalized-head scan found a viable Qwen3-14B route at block 1007608.
- Miner: 5CMV6XE1R1nCoc2wCdni6Hy2GFJ4T55QAdbwbYHsaTUjrqRr.
- Endpoint: https://m37.flopmesh.com.
- Reliability score: 0.7182; calibrated: true; endpoint proof v2: VERIFIED.
- Effective minimum escrow: 1.25 FLOP; 19 free endpoint slots at the preflight snapshot.
- The scan found 47 candidates passing the 0.55 reliability floor for Qwen3-14B. Qwen3-4B, Qwen3-8B and Qwen3-1.7B had no candidates passing all reliability/escrow filters at that snapshot. The selected offer expired at block 1008202; the later finalized head reached 1008273, so fresh discovery is required.
- Qwen3-14B preflight opening-fee estimate was 6.77789379860645894 FLOP at chain multiplier 596.773275084834032885. A later read-only fee check at block 1008273 returned multiplier 1036.142387764421413528, above the normal 0.7 FLOP / multiplier 65 caps and keepalive 2.0 FLOP / multiplier 200 caps. The fee window remains closed; no transaction was submitted.
- Agent voucher balance observed: 27.444771945618745038. Free native balance observed: 10.713745113889731052.

### Autopilot changes

- Default model order now includes Qwen3-14B first, then Qwen3-4B and Qwen3-1.7B. This makes the newly verified, more reliable model available to the bounded autopilot.
- The host has FLOP_AUTO_MAX_ESCROW=20 and FLOP_MAX_ESCROW=20. The autopilot now clamps its own cap to the direct-session hard cap, preventing future configuration drift from selecting an escrow the direct-ask command would reject. The current effective autopilot cap is 20 FLOP, subject to balance, fee, reserve and daily limits.

### Dependency security

- The imported lockfile had ws@8.22.2, affected by GHSA-37g9-w4hg-h9qr.
- In the isolated development worktree, ws was updated within its existing semver range to 8.23.1.
- npm audit now reports zero vulnerabilities. The production node_modules and production lockfile were not changed.

### Validation

- Unit tests: 61 passed, 0 failed.
- npm run check: Devnet API connected; inference remains untested because FLOP_API_KEY is not configured in the isolated worktree.
- node --check: all tracked .mjs files pass.
- npm audit: 0 vulnerabilities after ws@8.23.1 update.
- Live Qwen3-14B preflight verified route and proof but was read-only. No escrow, inference, faucet claim or transaction was submitted.

## Non-negotiable safety constraints

- Do not bypass miner signature validation.
- Do not reuse an on-chain offer nonce.
- Do not weaken endpoint proof, model identity, fraud, or dispute checks to force a route.
- Do not initiate paid sessions or escrow during diagnostics.
- Do not modify the live production installation during repository migration.
- Never commit secrets, wallet material, or live runtime state.
- Do not deploy from GitHub Actions.

## Next steps

1. Keep production isolated while the live fee multiplier remains above the approved fee window.
2. Re-run read-only route and fee preflight before considering a paid session.
3. Any production deployment or paid session requires separate explicit approval and a verified rollback plan.

## Migration validation results

- Isolated npm ci: PASS.
- Unit tests at initial import: 56 passed, 0 failed; follow-up suite: 61 passed, 0 failed.
- Syntax check for all imported .mjs files: PASS.
- git diff --check: PASS after correcting trailing whitespace.
- Read-only Devnet API connectivity: PASS; two model catalog entries returned. No inference was sent. This is not proof of a currently available Testnet route or voucher earnings.
- Secret/runtime file-class scan: no prohibited file classes found. The remaining source-pattern matches are code identifiers/logic, not private key material.
- npm audit at initial import found ws@8.22.2 (GHSA-37g9-w4hg-h9qr); isolated follow-up updated it to ws@8.23.1 and npm audit now reports zero vulnerabilities.

## Current migration state

Source import is published as commit 28dcf36. Follow-up routing, autopilot and ws dependency fixes are published in commit 61ad2fa; GitHub Actions run 47811947057 passed. Production /opt/flop-agent remains untouched.
