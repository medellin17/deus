# STATUS: дрейф доков deus и формулировка промпта change-ребёнку

status: done
date: 2026-12-23

## Итог
- `INDEX.md` §Задачи: добавлена строка `tasks/2026-12-21-conductor-contract-edit/` и `conductor-contract-edit (2026-12-21)` в перечень закрытых задач.
- `BACKLOG.md` §Сейчас: последняя закрытая — `2026-12-21-conductor-contract-edit`; §Следующее — зафиксирован согласованный порядок работ (см. `.context/deus-next-order-2026-12-23.md`).
- `src/v2/conduct.ts:486`: промпт change-ребёнка — «контракт ведёт дирижёр под правилами раннера, дети его не правят».

## Что проверено
- `card-gate C1` PASS: `npm run typecheck && npm test` exit 0 (1964 pass, 277 suites, 0 fail), scope — 3 файла.
- `verifier` (свежая сессия): VERDICT pass по A1–A4; отчёт — `.context/conductor-docs-drift-2026-12-23/verification.md`.
- Наблюдение: `team.test.ts` «does not merge when aborted during the task gate» иногда флейкует под нагрузкой; в изоляции и в финальных прогонах зелёный.

## Артефакты
- SPEC/PLAN: рядом.
- Верификация: `.context/conductor-docs-drift-2026-12-23/verification.md`.
- Порядок следующих работ и промпт оркестратору: `.context/deus-next-order-2026-12-23.md`, `.context/prompt-deus-next-2026-12-23.md`.
- Коммит не делался (не было команды владельца).
