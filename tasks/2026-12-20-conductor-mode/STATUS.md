# STATUS: conductor-режим в deus V2

status: done
date: 2026-12-20

## Итог

Режим `--conduct` реализован: LLM-дирижёр ведёт живые сессии детей через
тул-поверхность раннера, приёмка остаётся у кода (gate), контракт меняет только
человек. 17 из 17 карточек PLAN закрыты, живой e2e выполнен на сервисе
OpenCode 2.6.6 с клиентом `@opencode/client` 2.3.2.

## Что проверено

- conduct-набор: 178/178; typecheck 0; полный `npm test`: 1862/1862.
- Живой e2e: полный цикл `spawn → wait → result` (exit 0), waiting +
  `--answer` после рестарта (тот же sessionID), фиксация пары версий.
- Живой прогон нашёл и закрыл 4 бага (id промпта, уникальность id между
  прогонами, execution-ref карточки, пустой agent-list на свежем каталоге) и
  два дизайн-дефекта (B2 revive-once, B6 baseCommit).

## Решения «не делать» (в первой версии)

- OS-изоляция (свой `opencode serve` под bubblewrap): остаётся worktree +
  permission-политика.
- Steward-советник: добавить позже поверх журнала вызовов.
- `steer` от дирижёра: только `queue`; живое вмешательство остаётся человеку.
- Параллельные change-волны и полноценный DAG: отдельные кирпичи roadmap.
- Workflow-подобный скриптовый слой в deus: идея дальнего горизонта
  (`DESIGN-LONG-HORIZON.md §10.8`).

## Следующий шаг

Нет. При новом запросе по conductor-режиму: вход через `INDEX.md`, факты —
`src/v2/docs/conductor.md` и ADR `docs/adr/0001-conductor-mode.md`.

## Постревью-фиксы (2026-12-21)

Независимое ревью `716384e` нашло 8 Major и 10 Minor; исправлены:
стоимость ходов при рестарте, `--autonomy` на waiting-resume, waiting-guard
под мьютексом, generation-guard `cancel`, один in-flight оплачиваемый ребёнок
при `--max-cost`, персист `sessionID` до первого промпта, различение
«session not found» и транзиентной ошибки, realpath-проверка `observe` для
`PLAN.md`; остальные Minors — в коде/доках. Type-only цикл `types ↔ conduct`
оставлен как архитектурная заметка. Проверки: typecheck 0, conduct-набор
210/210, полный `npm test` 1873/1873.

## Артефакты

- SPEC/PLAN: `SPEC.md`, `PLAN.md` рядом.
- Ревью плана: `reports/plan-review-report.md`, `reports/plan-review-report-2.md`.
- Spike: `reports/conductor-spike/` (`VERDICT.md`, `handler.jsonl`, `evidence.json`, скрипты).
- Живой e2e: `reports/conductor-e2e/REPORT.md`.
- Docs delta: `reports/doc-update-report.md`.
