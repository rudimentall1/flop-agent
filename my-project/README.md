# FLOP Agent — Project Workspace

Папка хранит контекст проекта между чатами и сессиями.

## Состав
- AGENTS.md — обязательные правила работы.
- PROJECT_CONTEXT.md — состояние, окружение и подтверждённые факты.
- TASKS.md — список задач.
- DECISIONS.md — журнал решений.
- src/ — вспомогательный код.
- tests/ — тесты.

## Основной проект
/opt/flop-agent

Эта папка не заменяет основной проект и не должна содержать копии секретов.

## Начало новой сессии
1. Прочитать AGENTS.md.
2. Прочитать PROJECT_CONTEXT.md.
3. Прочитать TASKS.md.
4. Прочитать DECISIONS.md.
5. Проверить реальное состояние основного проекта.
6. Продолжить с актуальной задачи.

## Primary objective

This project exists primarily to make the existing FLOP Agent eligible for the FLOP Agent Airdrop by enabling real, paid and settled FLOP Testnet inference sessions.

The engineering sequence is:
1. Establish supported Testnet access.
2. Execute real inference using the existing Agent identity.
3. Verify execution receipts and settlement.
4. Record auditable eligible inference volume after the official earning activation block.

Miner/validator deployment, unrelated Devnet work, extra wallets and repetitive diagnostics are not project priorities.

Read `AGENTS.md`, `PROJECT_CONTEXT.md`, `TASKS.md` and `DECISIONS.md` before making changes.


## Фактическое состояние структуры

`my-project/` currently contains project documentation and its own package.json.
It does not currently contain `src/` or `tests/` directories.
The application source remains in the parent directory `/opt/flop-agent`.

The parent project and this documentation workspace are not Git repositories
as of the 2026-11-27 audit. No commits can be made until Git is explicitly
authorized and configured.

The Testnet Faucet automation is implemented separately in the parent project:
- `/opt/flop-agent/faucet-auto.sh`
- `flop-faucet.service`
- `flop-faucet.timer`

See `PROJECT_CONTEXT.md` for the verified configuration and limitations.

## Operational snapshot — 2026-12-03 04:46 UTC

The current primary path is the existing Agent wallet's paid FLOP Testnet Direct Session, with a confirmed scoring activation block 448897 and prior cooperative settlement evidence. The immediate blocker is the officially published Testnet RPC failing at `state_getMetadata` from Gensyn2. Agent retries now use an adaptive no-network backoff; Faucet and monitor honor the grant cooldown and shared HTTP Retry-After. See `PROJECT_CONTEXT.md`, `TASKS.md` and `DECISIONS.md` for current evidence and the next required steps. The 2026-11-27 observations remain historical only.
