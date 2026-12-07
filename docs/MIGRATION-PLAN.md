# Production-to-GitHub migration plan

## Objective

Import the exact current FLOP Agent implementation from /opt/flop-agent into this repository without changing the running production instance.

## Current status

- [x] Confirm target repository exists and has write access.
- [x] Confirm repository is currently public and initially contained only its safety/documentation commit.
- [x] Obtain live access to Gensyn2.
- [x] Inventory /opt/flop-agent, including source, tests, lockfiles, scripts, timer state, and operational documentation.
- [x] Create and hash a full timestamped server-side backup before copying anything.
- [x] Review candidate files; exclude runtime state, generated reports, dependencies, separate Technocore data, and private wallet material.
- [x] Import source and tests without refactoring or intentional behavior changes.
- [x] Record source inventory, backup hash, and timer/service observations in docs/PRODUCTION-INVENTORY.md.
- [x] Run isolated npm ci, unit tests, syntax checks, and read-only connectivity check; results are documented.
- [x] Add test-only CI for Node.js 24; no deployment credentials or workflow.
- [x] Publish the imported baseline to GitHub main (commit 28dcf36); create a local production-import-2026-12-07 tag on the server.

## Import rules

1. Production is read-only during the migration.
2. Preserve the existing file layout and package lockfile.
3. Do not copy .env, key material, wallet files, live databases, session state, logs, or unredacted reports.
4. Keep sanitized configuration examples only; values must be placeholders.
5. Do not silently omit source files. Record every excluded path and its reason.
6. Do not upgrade dependencies, reformat the codebase, rename modules, or change business logic during import.
7. Do not deploy from GitHub Actions. CI is test-only.
8. Do not run paid inference, escrow, faucet claims, or blockchain transactions as migration tests.

## Production deployment gate

A later deployment requires all of the following:

- reviewed commit and explicit approval;
- verified backup;
- passing tests and checks;
- documented environment/configuration compatibility;
- rollback command and rollback verification plan;
- post-deployment service and on-chain read-only verification.

No deployment is part of the migration itself.

## Post-import development — 2026-12-07

The exact-source import is complete. Subsequent fixes were developed in /opt/flop-agent-gitwork and published as commit 61ad2fa:

- Correct signed-offer verification source and fallback candidate handling.
- Allow multiple offer nonces per miner to be checked.
- Add the currently qualified Qwen3-14B model to the autopilot default order.
- Clamp autopilot escrow to the direct-session hard cap to prevent a pre-submit policy mismatch.
- Patch transitive ws to 8.23.1 and verify npm audit reports zero vulnerabilities.

These changes are not part of the original import commit and are not deployed. GitHub Actions run 47811947057 passed. Production deployment remains gated by explicit approval and a separate rollback plan.
