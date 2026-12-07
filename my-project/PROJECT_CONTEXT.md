# FLOP Agent — Project Context

## Цель
Подготовить существующего FLOP Agent к легитимному участию в testnet inference и scored activity, если она доступна по официальным правилам.

Не является целью:
- запуск валидатора;
- запуск майнера;
- обход faucet-ограничений;
- создание множества кошельков ради дополнительных начислений.

## Окружение
- Сервер: Gensyn2.play2go.cloud
- ОС: Ubuntu 22.04.5 LTS (последняя известная информация)
- Основной проект: /opt/flop-agent
- Контекст проекта: /opt/flop-agent/my-project
- Существующий Agent и кошелёк сохраняются.
- Сервер использует другие ноды и боты. Изменения должны быть минимальными.

## Faucet — подтверждённый снимок
Источник: JSON, предоставленный пользователем.
Время: 2026-11-27T09:22:12.732Z
Network: testnet
stale: false

- Faucet status: daily_cap_reached
- Faucet funded: true
- Общий rolling 24h cap: 11,000,000 FLOP
- Использовано: 11,000,000 FLOP
- Остаток: 0
- nextFreeAt: 2026-11-27T14:35:51.831Z UTC
- Agent grant: 10 FLOP
- Agent claim path: /v1/testnet/agent-claims
- Agent rolling 24h cap: 10 FLOP
- Agent cooldown: 86400 секунд
- Rollover requires spend: true
- Per-client IP grants/day: 3
- IP range grants/day: 20
- pendingGrants: 0

Это исторический снимок, а не текущее состояние Faucet.

## Ранее известное состояние
- Существующий Agent ранее получил 10 FLOP.
- Ранее наблюдался health HTTP 503.
- Ранее упоминались модели qwen2.5-0.5b, qwen3-14b, qwen3-coder-30b.
- Актуальность этих сведений требует повторной проверки.
- Статус scored phase и inference gateway требует проверки по официальным источникам.

## Важные ограничения
- Faucet grant сам по себе не подтверждает участие в airdrop.
- Не считать регистрацию, баланс и переводы доказательством scored inference.
- Не обещать гарантированное вознаграждение.
- Не выдумывать API endpoint, HTTP method, payload или авторизацию.

## Следующие действия
1. Провести read-only аудит /opt/flop-agent.
2. Проверить официальную документацию FLOP.
3. Установить актуальные правила Agent/wallet.
4. Проверить scored phase и inference gateway.
5. Подготовить безопасный faucet-клиент после проверки API.
6. Подготовить inference-клиент после проверки API.
7. Протестировать и обновить документацию.

## PRIMARY OBJECTIVE: FLOP AGENT AIRDROP

**Project priority:** qualify the existing FLOP Agent for the FLOP Agent Airdrop and accumulate eligible paid Testnet inference volume.

This is the primary product and engineering objective. It must remain visible in future sessions and must not be displaced by generic diagnostics or unrelated infrastructure work.

### Target workflow

Existing Agent identity and wallet
→ supported Testnet access
→ real inference request
→ completed execution by a Testnet provider
→ verifiable session receipt
→ confirmed payment/settlement
→ evidence and accounting of eligible inference volume.

### Eligibility boundary

As of the information verified on 2026-11-27, the official Testnet overview states that voucher earning starts only from a publicly announced finalized block of a future upgrade. Earlier activity is not eligible and will not be backfilled.

The exact activation block, final reward formula and final eligibility rules must be taken from official announcements. Do not invent or promise an airdrop allocation.

### Current technical position (2026-11-27)

- Existing Agent wallet and identity must be preserved.
- Testnet RPC is reachable; observed genesis matches the official Testnet genesis.
- Observed runtime specVersion: 1014039.
- Installed `@flop-labs/client`: 0.2.1.
- Testnet Gateway model catalog and estimate endpoint were reachable, but a completion request without a funded API key returned HTTP 402.
- The available official Direct Session integration guide is Devnet-oriented; its Testnet compatibility must not be assumed.
- No successful Testnet inference, receipt or settlement has been verified.
- Faucet availability and grants are not evidence of Airdrop eligibility.
- `/opt/flop-agent` is not currently a Git repository. Do not initialize Git or claim commits exist without explicit authorization.

These are dated observations, not permanent guarantees. Update them only when new evidence is obtained.

### Definition of success

The Agent is considered operational for the Airdrop objective only when it can:
1. Access a supported Testnet inference route using the existing identity.
2. Submit a real inference request to an actual provider.
3. Receive and validate the execution result and session receipt.
4. Verify successful settlement/payment.
5. Persist auditable evidence and eligible-volume accounting.
6. Operate within the officially announced earning period and rules.

A successful health check, model listing, estimate, enrollment attempt or wallet balance check does not satisfy these criteria.


## Latest verified audit — 2026-11-27

Evidence: command output supplied from Gensyn2 during the 2026-11-27 session.
This section records observed configuration, not a guarantee of future availability.

### Repository and project structure
- Main project: `/opt/flop-agent`.
- Persistent project documentation: `/opt/flop-agent/my-project`.
- Neither directory is currently a Git repository (`git status` and `git log` report not a git repository).
- Do not claim commits exist. Do not initialize Git without authorization.
- Main Node.js package: `flop-agent-preflight` 0.1.0.
- Installed direct dependencies passed `npm ls --depth=0`.
- No dedicated source test/spec files were found in the inspected project tree.
- `my-project/package.json` provides `npm run check:docs`.

### Existing Devnet client
- `agent.mjs` and `status.mjs` use `https://api.flop.network`.
- `agent.mjs` checks credential, quota, expiry, model availability, model allowlist and gateway health before paid inference.
- The client polls the receipt ledger and writes request evidence under `reports/`.
- The existing Devnet gateway credential was previously recorded as expired in the 2026-11-14 README/checkpoint.
- Do not infer that the Devnet client provides Testnet inference access.

### Testnet Faucet automation — observed configuration
- Script: `/opt/flop-agent/faucet-auto.sh`.
- Existing wallet keystore: `/root/.flop/testnet-wallet-sr25519.json`.
- Expected wallet address: `[WALLET_ADDRESS_REDACTED]`.
- Password file: `/root/.flop/faucet-password`, observed permissions `0600`, root-owned.
- Script reads the password into `FLOP_PW` and passes `--password-env FLOP_PW` to `@flop-labs/cli@0.10.0`.
- Do not print the password or keystore contents.
- Script checks official `https://faucet.flop.network/limits` before submitting a claim.
- If faucet status is not `open`, it exits without submitting a claim.
- After a successful CLI response for the expected wallet, it records the Unix timestamp in `/root/.flop/faucet-last-success`.
- The script checks the 86400-second cooldown before making a network request. During cooldown, timer activations exit without querying the Faucet.
- Systemd service: `flop-faucet.service`, Type=oneshot, runs the script as root.
- Systemd timer: `flop-faucet.timer`, configured with `OnBootSec=2min`, `OnUnitActiveSec=5min`, `AccuracySec=30s`, `Persistent=true`.
- `bash -n /opt/flop-agent/faucet-auto.sh` passed during this audit.
- Timer configuration was observed as active/waiting. A five-minute interval was shown by `systemctl list-timers`.
- Last supplied service log showed `daily_cap_reached`; no claim was submitted in that run.
- `/root/.flop/faucet-last-success` was absent at the last explicit check. No successful automated claim is verified in this audit.
- The CLI password flow has not yet been verified by an actual successful claim attempt. The script is configured for non-interactive password delivery, but this is not proof that the CLI will accept it successfully.

### Testnet inference and Airdrop
- Faucet automation is separate from inference execution.
- No successful Testnet inference, receipt or settlement is verified.
- Faucet grants and wallet balance do not by themselves prove Airdrop eligibility.
- The primary objective remains legitimate, settled Testnet inference using the existing Agent identity.

## Current verified status — 2026-12-03 04:46 UTC

This section supersedes operational assumptions in the dated 2026-11-27 audit above. That older audit is retained as history.

### Scored inference and evidence
- The earning activation block is **448897**. It is pinned in `direct-testnet.mjs` and verified against the official Faucet limits plus on-chain settlement evidence.
- The existing Agent has produced at least two local, verified Testnet inference reports. Both are cooperative, closed settlements with transaction hashes; the local report files record miner payments of 0.0085 FLOP and 4.25 FLOP. These are pre-latest-grant records.
- Latest user-supplied FLOPScan snapshot: wallet balance 3.6347 FLOP, Agent vouchers 15.01, 4 of 8 channels settled. Local report count and explorer channel count are different evidence sources; do not merge them as if they were the same count.
- A 10 FLOP Agent refill was confirmed at 2026-12-02 17:37:12.106 UTC (transaction `0x69cb904a5e43076934f08e006f8b0c8077fe50fc7ebe3f1c300a755c56f01779`). The 24-hour gate runs from this finalized confirmation time and expires no earlier than 2026-12-03 17:37:12.106 UTC. Because `rolloverRequiresSpend=true`, a new finalized cooperative settlement after that grant with actual `minerPaid` >= the last live minimum 0.5 FLOP is also mandatory. No qualifying local report exists yet.

### Current runtime behavior
- `flop-faucet.timer`: active, enabled, 5-minute local eligibility checks. During confirmed cooldown or HTTP Retry-After it exits successfully with zero Faucet HTTP requests. It uses monotonic decimal D10 nonces, exact-nonce reconciliation for ambiguous responses, and advances to a higher nonce only after definitive queue-full refusal.
- `flop-agent-autopilot.timer`: active, enabled, 15-minute cadence. Before any RPC access, the runner refuses to start a new operation if a prior paid operation is running, pending or requires manual reconciliation. RPC failure now uses 1h initial backoff, then 2h/4h, maximum 6h. The existing timer remains at 15 minutes; intervening runs are local no-network decisions.
- `flop-agent-monitor.timer`: active, enabled, 30-minute cadence. The monitor shares the autopilot RPC backoff, does not repeat Faucet reads during cooldown/backoff/reconciliation, and performs health/limits sequentially. Temporary read unavailability is recorded rather than treated as a failed oneshot service.
- Private claim, backoff and autopilot state files remain root-owned mode 0600. No wallet key/password was printed or changed.

### Current blocker and access boundary
- The official published Testnet RPC is `wss://testnet.flop.network`. At the latest Gensyn2 check, HTTP `chain_getHeader` timed out after 15 seconds and the Polkadot client failed during `state_getMetadata`. `chain_getFinalizedHead` did return a hash and FLOPScan showed block 653911 / finalized 653903 with normal finality at the sampled time. Thus the chain was progressing, but the published RPC path was not usable from this host.
- The Testnet Gateway health and public model catalog were reachable and reported the pinned Testnet genesis. Estimate and completion endpoints require BearerAuth or x402. The installed official FLOP CLI 0.10.8 states that Testnet trial enrollment has ended and requires an existing broker-issued key or wallet-funded direct lane. No Testnet broker key is available on this server. The locally found gateway key is Devnet-scoped and must not be used on Testnet.
- The public model catalog, an estimate, Gateway health, or a broker receipt is not a substitute for a finalized on-chain paid session. Do not switch to a non-scored/free lane and claim Airdrop eligibility without official proof.
- No officially published alternate Testnet RPC was found in the project documentation; do not guess an endpoint or use an undocumented public node.

### Current next actions
1. Wait for the bounded retry deadline already recorded in the root-owned direct-autopilot state; at/after it, one direct preflight is allowed. If RPC remains unavailable, allow exponential backoff rather than hammering the endpoint.
2. Once RPC is healthy, refresh finalized block, existing wallet balance, voucher balance, and fresh signed offers; preserve the 0.5 FLOP reserve, 0.09 FLOP opening-fee cap and 10.1 FLOP rolling-day spend cap.
3. Produce and persist one real paid inference with cooperative finalized settlement after the latest grant and miner payment >=0.5 FLOP.
4. After both the post-grant spend and 24-hour gate are satisfied, read current Faucet limits and request a refill only if the official Agent lane remains open.
5. Keep all status, evidence, changes and tests in this context, task and decision files. The project directories remain non-Git; do not initialize Git without authorization.
