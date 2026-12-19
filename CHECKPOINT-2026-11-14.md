# FLOP recovery checkpoint

**Created:** 2026-11-14 (UTC)
**Server:** Gensyn2, Ubuntu 22.04.5
**Project:** `/opt/flop-agent`
**Purpose:** Resume from this exact point in a new ChatGPT conversation. Read this file first.

## User's explicit instruction / priority

Do NOT keep retrying the FLOP Gateway when it returns HTTP 503. The user explicitly instructed: search for other miners and connect directly to an available alternative. No further developer/support requests or public posts. Do not ask the user to repeat this.

Priority is to find a genuinely reachable, eligible miner/session endpoint and establish a direct session if the protocol permits it. A miner's presence in the explorer is NOT proof it accepts work. Do not claim inference, mining, or earnings without a successful output plus verifiable receipt/settlement.

## Environment and safety constraints

- Remote device ID: `f2a306d7-d954-4e01-8103-74d693015d55`.
- Working directory: `/opt/flop-agent`.
- Existing wallet address: `5CwFhhZoS2LP5tWAzurDznL949zEemjePH1XBdw6grgyrEPB`.
- Existing credential file: `/root/.flop/devnet-gateway-key`, mode `0600`, root-owned. It is expired; preserve it until a replacement is actually issued and validated. Never print or copy its value into logs/chat.
- Never request or expose wallet mnemonic/private key/API key in chat. Any signing must happen locally in a hidden terminal prompt.
- Do not create a new wallet/identity to bypass the existing wallet's allowance.
- Do not stop/restart unrelated processes or services. Server hosts multiple agents/nodes/bots.
- `agent_supervisor.py --observe` was running (PIDs 2569957/2569962) and was deliberately left untouched.
- No FLOP inference `agent.mjs` or enrollment poller was running at last check.
- Avoid launching `enroll-poller.mjs`: it retries every minute and would spam a known unavailable endpoint.
- Desktop Commander monthly quota was reported at 93%; use calls sparingly.

## Gateway and enrollment status (verified 2026-11-14)

- `https://api.flop.network/health` -> HTTP 503; `connected:false`, `syncing:false`, backing service `http_503`.
- Existing key `/v1/keys/me` -> HTTP 401 `api_key_expired`.
- `/api/v1/enroll/wallet/offer?purpose=hermes-tools-v1` and `/v1/...` -> HTTP 503 `wallet_enrollment_unavailable`.
- `/api/v1/enroll/wallet/challenge?address=<wallet>` can return HTTP 200, but this is only a signature challenge; it does not issue a credential and expires in five minutes.
- Official docs previously checked: wallet enrollment allowance is 24 hours; key rotation does not renew expired allowance; no verified self-service same-wallet restoration route.
- `enroll-existing-wallet.mjs` refuses to run while the existing key file exists. Do not remove/overwrite old key before a new key has been obtained and validated.
- No more repeated enrollment attempts while offer endpoint remains 503.

## Direct-miner discovery: latest verified findings

Checked from server against the Devnet explorer API:

- `https://explorer.devnet.flop.network/api/miners?limit=100` -> HTTP 200, 100 miner records.
- 94 records were `isActive:true` and `blacklisted:false`.
- Miner schema fields: `address`, `blacklisted`, `calibration`, `commission`, `declaredGpuInventory`, `delegatedStake`, `delegatorsCount`, `isActive`, `registeredBlock`, `selfStake`, `sponsoredStake`, `strikes`, `totalRewards`, `totalSlashed`, `workerBuild`.
- There are no session endpoint URLs or connection addresses in these records.
- Calibration grouping: 95 records have `calibration.phase="Unknown"` and `leaseState="unknown"`; 5 have missing calibration. Zero records show a confirmed calibrated/active lease state.
- Worker build: 80 reported, 20 not reported. A reported build version is self-reported metadata, not proof a miner accepts work.
- Some records declare GPU hardware (e.g. A100/H200), but GPU declaration is self-reported and not proof of availability.
- `https://explorer.devnet.flop.network/api/session-offers?limit=100` -> HTTP 200, `data:[]`, `pagination.total=0`.
- `https://explorer.devnet.flop.network/api/health` -> HTTP 503 at latest check, although it reported connected=true, phase=live, indexed head 3,720,885 vs chain head 3,720,909 (lag 24), with writer failure `Native read worker could not be stopped`.
- Earlier model estimate endpoint reported `available_miners:19`; this is only an estimate/catalog signal, not evidence of direct reachability or session availability.
- Earlier miner list showed 100 records; no public HTTPS session endpoints were discoverable.
- No direct miner endpoint has yet been verified. No session offer exists in the public offers API at the latest check.

## Client/project files inspected

Files present include `agent.mjs`, `status.mjs`, `check.mjs`, `enroll-existing-wallet.mjs`, `enroll-poller.mjs`, `verify-wallet.mjs`, and `technocore/`.

`package.json` identifies this as `flop-agent-preflight` v0.1.0 and depends on `@flop-labs/client` 0.2.1, `@polkadot/api`, `@polkadot/keyring`, `@polkadot/util`, and `@polkadot/util-crypto`. It has only an npm `check` script. A previous attempt to inspect the package via `require()` failed because the command ran outside the project directory; repeat correctly with `cd /opt/flop-agent` and inspect package exports/source files directly if needed.

The FLOP README was previously updated to record the blocked status and strict paid-request gates. No source-code changes were made during this recovery work. `/opt/flop-agent` was previously found not to be a git repository; do not assume git operations are available.

## Prior work / non-FLOP artifacts

- `/opt/flop-agent/technocore/identity-backup.json` and `.previous.json` are encrypted Technocore identity backups, not directly usable FLOP mnemonic files. Do not attempt to treat them as plaintext wallet credentials.
- Technocore weekly heartbeat cron entries are separate from FLOP inference/earning; do not confuse them with a live FLOP miner/session.
- A public comment was already posted to FLOP GitHub issue #6 asking for same-wallet restoration/direct endpoint details: `https://github.com/flop-labs/network/issues/6#issuecomment-6875661939`. User explicitly said no more support requests. Do not post again.
- One read-only estimate was submitted earlier: estimated 14 tokens, 28 GFLOPs, 0.084 FLOP. No inference was run, no spend was confirmed, and no receipt/output/settlement exists.

## Exact next actions

1. Continue alternative-miner discovery, not Gateway enrollment.
2. Inspect installed `@flop-labs/client` 0.2.1 source/types/docs for the supported direct-session protocol and expected miner connection fields. Do not guess CLI commands or invent API paths.
3. Inspect public explorer frontend JS bundles and API route references for miner adverts, worker endpoints, peer discovery, session offers, or direct connection metadata. Query only documented/public read endpoints; no scanning or high-volume probing.
4. Check official FLOP docs/release notes for Direct Session requirements and the supported `session run --miner ... --via auto` invocation. Confirm actual schema/options before execution.
5. If endpoint discovery reveals candidate miners, test only documented health/handshake endpoints with short timeouts and no payment. Validate chain/network and model compatibility.
6. Only when a miner is confirmed reachable, eligible, calibrated, and offers a session: prepare one minimal, low-cost test within the user's existing authorized budget. Confirm cost/allowance before any paid action. Capture request ID, output, receipt, and settlement proof.
7. If no endpoint/offer can be discovered, report precisely that the explorer lists miners but currently exposes no usable direct-session endpoint/offer. Do not return to Gateway retry loops.
8. Preserve old key and all unrelated processes throughout.

## Truthful current status

**Not connected to a usable alternative miner. Not currently performing inference. No verified FLOP earnings.** We have discovered 94 active/unblacklisted miner records, but zero public session offers, zero confirmed calibrated/leased miners, and no endpoint field in the public miner records. This is the exact stopping point.
