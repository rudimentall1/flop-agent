# FLOP Agent — Session Checkpoint

**Checkpoint date:** 2026-12-07 11:05 UTC
**Repository:** rudimentall1/flop-agent
**Migration status:** Source import validated and published to GitHub main in commit 28dcf36; production remains untouched.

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

## Known technical issue to investigate after migration

The route-discovery path has previously reported:

offer not returned as a valid signed offer by SDK

The current code path compares a discovered candidate nonce against SDK-returned eligible offers after model identity, on-chain nonce, and miner calibration checks. The exact reason for SDK exclusion is not yet established.

A separate previously identified concern: FLOPMesh fallback discovery may only run when the primary merged candidate list is empty, rather than when primary candidates exist but all fail later validation. Confirm against imported source and add regression tests before changing behavior.

## Non-negotiable safety constraints

- Do not bypass miner signature validation.
- Do not reuse an on-chain offer nonce.
- Do not weaken endpoint proof, model identity, fraud, or dispute checks to force a route.
- Do not initiate paid sessions or escrow during diagnostics.
- Do not modify the live production installation during repository migration.
- Never commit secrets, wallet material, or live runtime state.
- Do not deploy from GitHub Actions.

## Next steps

1. Run isolated npm ci, npm test, syntax checks, and the read-only connectivity check.
2. Review the complete Git diff and secret-scan results.
3. Continue development from GitHub main; the production-import-2026-12-07 tag is local to the Gensyn2 development clone.
4. Keep production unchanged until a separate reviewed fix is ready with a tested rollback plan.

## Migration validation results

- Isolated npm ci: PASS.
- Unit tests: 56 passed, 0 failed.
- Syntax check for all imported .mjs files: PASS.
- git diff --check: PASS after correcting trailing whitespace.
- Read-only Devnet API connectivity: PASS; two model catalog entries returned. No inference was sent. This is not proof of a currently available Testnet route or voucher earnings.
- Secret/runtime file-class scan: no prohibited file classes found. The remaining source-pattern matches are code identifiers/logic, not private key material.
- npm audit: one high-severity transitive ws@8.22.2 advisory (GHSA-37g9-w4hg-h9qr); fix available at ws 8.23.0 or later. Dependency update deferred to a separate reviewed change to preserve the production lockfile during import.

## Current migration state

Source import and validation are complete in /opt/flop-agent-gitwork and published to GitHub main as commit 28dcf36. A local production-import-2026-12-07 tag marks the imported baseline. Production /opt/flop-agent remains untouched.
