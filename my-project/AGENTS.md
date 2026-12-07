# AGENTS.md — обязательные правила

## Перед началом работы
1. Изучить документацию и структуру проекта.
2. Прочитать README.md, PROJECT_CONTEXT.md, TASKS.md и DECISIONS.md.
3. Проверить существующий код, зависимости, конфигурацию и Git status.
4. Не создавать дублирующую функциональность без необходимости.

## Обязательные правила
- Перед началом работы изучать документацию и структуру проекта.
- После значимых изменений обновлять документацию.
- Не записывать неподтверждённые предположения как факты.
- Перед завершением задачи проверять актуальность документации.
- Все изменения документации коммитить вместе с соответствующим изменением кода.

## Безопасность
- Не раскрывать приватные ключи, токены, пароли и .env.
- Не менять существующий кошелёк и credentials без согласования.
- Не обходить ограничения Faucet, cooldown и сетевые правила.
- Не создавать дополнительные кошельки для обхода лимитов.
- Сначала выполнять read-only диагностику.
- Учитывать нагрузку на сервер и работающие ноды.
- Не добавлять зависимости и инфраструктуру без необходимости.

## Проверка результата
- Запускать релевантные тесты.
- Не заявлять об успешной проверке без фактического запуска.
- Фиксировать ошибки, ограничения и неподтверждённые данные.
- Перед завершением сверять документацию с фактическим состоянием кода.

## Отчёт
В конце указывать:
1. Что изменено.
2. Какие файлы затронуты.
3. Что проверено.
4. Какие проблемы остались.
5. Следующий шаг.

## Primary project objective — FLOP Agent Airdrop

The primary objective is to qualify the existing FLOP Agent for the FLOP Agent Airdrop by establishing legitimate Testnet inference activity and accumulating eligible paid, settled inference sessions.

This objective takes priority over secondary engineering work.

Mandatory priorities:
- Use the existing Agent identity and wallet. Do not create replacement wallets.
- Establish a supported way to access and pay for actual FLOP Testnet inference.
- Implement real inference execution and verification of session receipts and settlement.
- Accumulate eligible activity only after the officially announced voucher-earning activation block.
- Preserve evidence of completed sessions and their eligible volume.
- Do not confuse model catalog access, cost estimates, wallet balance, Faucet grants or unsigned requests with completed inference.
- Do not assume pre-activation activity qualifies or will be backfilled.
- Do not invent reward formulas, eligibility guarantees or activation dates. Verify official announcements.

Out of scope unless explicitly requested:
- Miner or validator operation.
- Devnet work unrelated to enabling the existing Testnet Agent.
- Creating additional wallets or identities.
- Faucet cooldown/limit circumvention.
- Repeated health, balance or connectivity checks without a concrete engineering reason.
- Unnecessary dependencies, infrastructure or background processes.

Engineering work must move toward the primary objective. Do not substitute endless diagnostics, reports or scaffolding for implementation.
