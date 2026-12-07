# FLOP Agent production import inventory

**Captured:** 2026-12-07 (UTC)
**Source:** /opt/flop-agent on Gensyn2.play2go.cloud
**Destination:** rudimentall1/flop-agent
**Migration type:** source/documentation import only; no production deployment.

## Safety backup

A full archive of the original directory was created before import:

- Archive: /opt/backups/flop-agent-full-pre-git-20261207T110051Z.tar.gz
- SHA-256: 5e4e20936d726449fe888b056762ecc64ca6191766975abce072a87678fb79b8
- Archive permissions: 0600

The archive includes the original directory contents, including generated reports, local cache, dependencies, backups, and the separate technocore/ directory. It is stored outside the public repository.

## Imported

- Root JavaScript modules (*.mjs) and shell script (*.sh).
- package.json and package-lock.json.
- Current test files (test/*.mjs).
- Root README and historical checkpoint documents.
- Project governance documents from my-project/.
- Existing repository migration plan and session checkpoint.
- The original file layout is preserved; no source refactoring or dependency upgrade was performed.

## Deliberately not committed

| Path / class | Reason |
|---|---|
| node_modules/ | Reproducible dependencies; restore with npm ci. |
| reports/ | Generated operational reports; may contain prompts, wallet-linked activity, and live network evidence. Retained in the server backup. |
| data/market-cache.json | Volatile market/reliability cache, not source. |
| backups/ and *.bak* | Historical snapshots and runtime state are preserved in the full server archive; not treated as active source. |
| technocore/ | Separate Technocore project, not part of FLOP Agent; contains encrypted identity backup material and private operational state. |
| Runtime state under /root/.flop/ | Wallet keystore, password, claim/autopilot state and other private runtime data are outside the project directory and were not copied. |
| Systemd unit/drop-in files | Live host configuration; not part of the application source import and not changed. |

## Production boundary

- /opt/flop-agent remains the production working directory and was not edited.
- No systemd service or timer was restarted, stopped, or modified.
- No wallet file, password, seed, private key, or signing material was copied.
- No paid inference, escrow, faucet claim, or blockchain transaction was initiated.
- The public wallet address is a public chain identifier, not a signing secret; existing source constants were preserved to avoid changing runtime behavior during a source-only migration.

## Repository model

The repository is the development/source-of-truth candidate. Production deployment remains a separate, manually approved operation. Commits and CI do not deploy to Gensyn2.

## Validation and dependency finding

- Isolated npm ci completed successfully from the committed lockfile.
- Unit tests: 56 passed, 0 failed.
- node --check passed for all imported .mjs files.
- git diff --check passed after removing trailing whitespace.
- The read-only Devnet API connectivity check succeeded and returned two model catalog entries. No inference request was sent because FLOP_API_KEY is not configured in the isolated worktree. This check does not establish a working Testnet miner route or reward accrual.
- npm audit reports one high-severity transitive issue: ws 8.22.2, pulled through @polkadot/api -> @polkadot/rpc-provider -> @polkadot/x-ws. Advisory: GHSA-37g9-w4hg-h9qr; affected versions are below 8.23.0. A fix is available. The dependency graph was not upgraded during this exact-source migration; handle it as a separate reviewed dependency-security change and rerun the full test suite.

## Post-import development follow-up — 2026-12-07

The following changes were developed in /opt/flop-agent-gitwork and published to GitHub main in commit 61ad2fa after the source-only import. They are not deployed to /opt/flop-agent:

- Pin SDK signed-offer verification to the official Testnet mailbox; use mirrors only for candidate discovery and endpoint metadata.
- Merge primary and fallback candidates, attach mirror endpoint metadata only to matching official signed offers, and try multiple nonces for one miner.
- Add Qwen3-14B to the autopilot default model order after a live read-only scan found a qualified route.
- Clamp the autopilot escrow cap to the direct-session hard cap. The current host has FLOP_AUTO_MAX_ESCROW=20 and FLOP_MAX_ESCROW=20; the effective autopilot cap is 20 FLOP, subject to fee-adjusted balance, reserve and daily limits.
- Update the lockfile's transitive ws dependency from 8.22.2 to 8.23.1 within the existing semver range. npm audit now reports zero vulnerabilities.
- Follow-up tests: 61 passed, 0 failed. Project check and syntax checks pass.
- Live Qwen3-14B preflight: calibrated miner, SDK-verified signed offer, endpoint proof v2 VERIFIED, reliability score 0.7182, effective minimum escrow 1.25 FLOP. Opening fee was 6.77789379860645894 FLOP while configured caps were 0.7 FLOP / multiplier 65; no transaction was submitted. The offer expired at block 1008202; a later fee check at block 1008273 returned multiplier 1036.142387764421413528, above normal and keepalive caps. A fresh route is not yet confirmed.

Production /opt/flop-agent, its node_modules, lockfile, systemd units, timers, wallet and runtime state remain unchanged.
