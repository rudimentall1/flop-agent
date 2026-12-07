# Production-to-GitHub migration plan

## Objective

Import the exact current FLOP Agent implementation from `/opt/flop-agent` into this repository without changing the running production instance.

## Current status

- [x] Confirm target repository exists and has write access.
- [x] Confirm repository is currently public and empty.
- [x] Add initial repository safety rules and migration documentation.
- [ ] Obtain live access to Gensyn2.
- [ ] Inventory `/opt/flop-agent`, including source, tests, lockfiles, scripts, service/timer definitions, and operational documentation.
- [ ] Create a timestamped server-side backup before copying anything.
- [ ] Review all candidate files for secrets, credentials, wallet material, personal data, and runtime state.
- [ ] Import source and tests without refactoring or behavior changes.
- [ ] Record source revision/hash and production service state.
- [ ] Run the existing test suite and project checks in an isolated environment.
- [ ] Add CI matching the actual package scripts and runtime version.
- [ ] Review migration diff before any production deployment.

## Import rules

1. Production is read-only during the migration.
2. Preserve the existing file layout and package lockfile.
3. Do not copy `.env`, key material, wallet files, live databases, session state, logs, or unredacted reports.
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
