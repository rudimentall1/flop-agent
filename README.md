# FLOP Agent

Controlled development repository for the FLOP Testnet agent currently deployed separately on the Gensyn2 server.

## Repository status

**Migration in progress — production source has not yet been imported.**

This repository is the development and audit boundary. It is not connected to the running production service, and no deployment is performed by commits to this repository.

## Safety rules

- Never commit wallet seeds, private keys, credentials, API tokens, `.env` files, or live runtime state.
- Keep production and development isolated. Do not edit the live installation as part of routine development.
- Preserve the existing production behavior until a change is reviewed, tested, and explicitly deployed.
- Do not weaken signature verification, nonce checks, endpoint proof validation, fraud/dispute exclusions, or on-chain settlement verification to make a route appear eligible.
- No paid session, escrow, faucet claim, or other transaction may be initiated by CI.
- Every production change must have a backup, a tested rollback path, and a documented verification result.

## Planned layout

- `src/` — agent implementation (to be imported from the production source)
- `test/` — automated tests
- `scripts/` — read-only diagnostics and controlled maintenance
- `docs/` — architecture, operational checkpoints, and migration records
- `.github/workflows/` — non-production CI

The actual source layout will be preserved during migration rather than rewritten to match this proposed layout.

## Current migration blocker

The Gensyn2 host was offline during the initial repository setup. The production files therefore have not been copied or modified. See [the migration plan](docs/MIGRATION-PLAN.md) and [session checkpoint](docs/SESSION-CHECKPOINT.md).

## Development

Do not assume commands or scripts until the production `package.json`, lockfile, source, and tests have been imported and reviewed.
