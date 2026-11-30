# Plan review — Deus V2 orchestration

> Дата: 2026-11-29
> SPEC: `SPEC.md`
> PLAN: `PLAN.md`
> Метод: ручной review в основном контексте по `plan-reviewer`; субагенты не вызывались.

## Вердикт

**План готов к реализации.** Оставшихся `[Critical]`/`[Major]` нет.

До вердикта в PLAN внесены исправления по нижеперечисленным находкам. Ревью не
подменяет будущую сверку реализации с SPEC/PLAN.

## Проход 0 — соответствие SPEC

- FR-1…FR-7 покрыты карточками C0–C10; A1–A16 покрыты C0–C11.
- Non-goals сохранены: нет generic pipeline constructor, DAG, sandbox, coding swarm,
  автоматических commit/push и моделей в `auto/from-plan`.
- Решение владельца о `workspace/budget/reports_to` явно внесено в SPEC и PLAN.
- Scope creep не найден. `pipelineAgents` — минимальная opt-in реализация FR-7, а
  новая оркестрационная архитектура.

## A — первичный обзор и поверхность атаки

Новые входы: `deus.json.modelProfile`, `stepModels`, `pipelineAgents`, `swarm`, CLI
`--approve-spec`, `--board-model`, `--swarm*`, model/agent id из ответов агентов.
Все они валидируются до первой сессии или на границе parser.

Новые привилегии не добавляются: implementer использует прежний overlay, reviewer и
verifier получают read-only overlay, swarm read-only. Team custom policy теперь
применяется, а не игнорируется. Новых HTTP endpoints/sockets и зависимостей нет.

## B — зависимости и деградация

- Внешние зависимости: OpenCode service, git, SQLite board, файловая система.
- Service/git/check ошибки дают явный failed/interrupted checkpoint; молчаливой
  деградации нет.
- Schema v5 additive; read-only old DB не мигрируется; automatic backup остаётся
  follow-up.
- ×10: stack остаётся последовательным, team ограничен `maxParallel=8`, swarm
  ограничен iterations/handoffs/timeouts. Новых неограниченных циклов нет.

## C — конкуренция

- Stack использует существующий project lock; checkpoint пишет только `runStack`.
- Team сохраняет board CAS, lease, dependency checks и serialized merge.
- Resume не повторяет `done`/merge; retry создаёт новую попытку.
- Swarm не пишет board/git и не участвует в merge.
- Abort проверяется до commit/merge/accept.

## D — деплой и кросс-домен

Изменения локальные, opt-in. Schema migration выполняется атомарно и не требует
downtime. Rollback кода возможен; автоматический downgrade DB не делается.
Наблюдаемость: `run.json`, `run.md`, stack/team/swarm artifacts, session trace,
модель и cost state в evidence.

## E1 — верификация

Достаточно разнообразие: unit/integration tests, TypeScript typecheck, CLI tests,
`v2:smoke`, controlled live smoke в temp repo, `git diff --check`. Live smoke не
заменяется mocks; при недоступности service задача не закрывается verified.

## E2 — scope

- Стек, модели, team, swarm и совместимость прямо перечислены в SPEC.
- `workspace/budget/reports_to` не сделаны; вынесены в follow-up по решению владельца.
- План разбит на 12 атомарных карточек; можно остановиться после stack/team/swarm,
  но acceptance A16 требует всех трёх controlled smoke.

## E3 — дизайн и сложность

State machine, forbidden states, single writer, hash guards, rework counters и
seams описаны. `stack.ts` и `swarm.ts` разделены по инвариантам. Generic engine,
event bus, кэш и новые зависимости не добавляются.

## Исправленные находки

| Severity | Часть PLAN | Находка | Исправление |
|---|---|---|---|
| Major | §4 | Review был нужен только перед C3, хотя C0–C2 уже меняют код | Гейт перенесён перед C0 |
| Major | C5 | Runner-owned SPEC/PLAN могли сделать `requireChanges` ложно успешным | Добавлен pre-card fingerprint и тест idle implementer |
| Major | C1 | Требование локальных role files ломало target projects | Preflight использует live `agent.list`; локальная role metadata опциональна |
| Major | C0 | Не был явно добавлен `PipelineStepDef.model`; preflight мог пропустить overrides | Поле, clone steps и единый effective-model preflight добавлены |
| Major | C7 | Не были явно предусмотрены `modelExplicit`, policy option и assignee validation | Все три контракта добавлены |
| Major | C9 | Не хватало defaults, `continue` semantics и final report schema | Контракты и defaults добавлены |
| Major | C10 | `pipelineAgents` мог молча игнорироваться в `auto/from-plan` | Mapping для этих режимов отклоняется, mapped agent проверяется live |
| Minor | C11 | Live smoke мог случайно включить платную profile model | Для controlled live явно зафиксирован free `--model` |

## Архитектурные допущения

1. OpenCode service предоставляет пять role id глобально либо они установлены в
   проекте; иначе stack завершается понятной ошибкой до первой сессии.
2. Permission overlay — предохранитель от ошибки, не sandbox.
3. Runner writes SPEC/PLAN; пользователь редактирует SPEC перед approve.
4. `stepModels` не применяется к динамическим stack card id в первой версии.
5. Controlled live smoke использует доступный service и free model; иначе остаётся
   blocked, а не объявляется пройденным.
