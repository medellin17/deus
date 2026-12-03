# deus: что дальше (состояние на 2026-11-30)

> Точка входа для продолжения работы. Baseline commit: `5221883` (C0–C11 запушены);
> Runtime P1/P1b — `6e71206`. Текущие тесты: 663, `typecheck` 0, `v2:smoke` ok
> на Hy4 Free и DeepSeek V4.1 Flash `high`, live same-id probe OpenCode 2.4.2 —
> один durable admission.

## Где мы сейчас

Закрыты кирпичи C0–C11, аудит и два runtime-усиления:

| Кирпич | Коммит |
|---|---|
| Реестр агентов, доска, адресные сессии, wake, пилот | `a8f38fe` … `edfdc02` |
| Мутации доски из CLI | `3d455f9` |
| Кодинговая команда (worktree/gate/merge) | `5cd2974` |
| Цикл доработки (rework → новая попытка → gate) | `a0041c0` |
| Авто-лид (советник без инструментов) | `3814168` |
| Целостность состояния (лок, восстановление, откат) | `0422c7e` |
| Runtime P1 | done, `6e71206` |
| Runtime P1b | done, `6e71206` |
| Orchestration C0–C2 | done, `a493850` |
| Orchestration C3 | done, `0641c23`; discover/SPEC approval |
| Orchestration C4 | done, `497dcc9`; planner/plan review/rework |
| Orchestration C5 | done, `eddbd3c`; cards/gate/verify/close |
| Orchestration C6 | done, `f7cab87`; CLI/artifacts/safe apply, live Hy4 + DeepSeek |
| Orchestration C7 | done, `320dd9c`; schema v5 task model, agent/policy routing |
| Orchestration C8 | done, `512ebe1`; team resume, team.json, безопасный retry |
| Orchestration C9 | done, `512ebe1`; bounded read-only swarm, fingerprint, partial report |
| Orchestration C10 | done, `301285e`; opt-in pipelineAgents, live agent check, docs delta |
| Orchestration C11 | done, 2026-11-30; полная верификация и controlled stack/team/swarm smoke |

Аудит: `.context/deep-audit-report.md` (4 направления, TOP-3 угрозы).
Планы P1: `.context/plan-06…09-*.md`. Дорожная карта:
`.context/team-roadmap-deus-2026-11-22.md`.

**Решение по модели угроз (принято):** личный инструмент, агенты доверенные. Поэтому доска и
гейт не считаются границей безопасности; граница записана в `src/v2/README.md` → «Границы
доверия». Изоляция процесса (контейнер/uid) остаётся единственным настоящим путём, если это
изменится.

---

## Runtime P1: завершён

Артефакты: `tasks/2026-11-28-deus-runtime-p1/`.

- async gate и abort boundaries;
- абсолютные HTTP/service/cleanup deadlines и `deliveryUnknown`;
- трёхзначная стоимость, legacy checkpoints и сохранение unknown через retries;
- hard cost cap, `--no-max-cost`, `cost=unknown` и сохранение team evidence при early stop;
- real socket/subprocess smoke и live team smoke на `hungerg-free` (2/2 done, lock отсутствует).

## Runtime P1b: завершён

Артефакты: `tasks/2026-11-29-deus-runtime-p1b/`.

- schema v4 и `wake_batches`;
- устойчивый `prompt_id`, точный текст и baseline сохраняются до prompt;
- crash/unknown retry использует тот же id; live probe подтвердил один durable admission;
- `pending/known/unknown` cost states, unknown warning и known soft cap;
- read-only v3 status, миграция/backfill и prune orphan batches;
- claim-lost race не включает kill-switch.

## Завершённая задача

`SPEC.md + PLAN.md`: пятиролевый pipeline, model routing, teams и
bounded swarm. Архив: `tasks/2026-11-30-deus-orchestration/` (`STATUS.md: done`,
commit `5221883`). Там же лежат `SPEC.md`, `PLAN.md`, `plan-review-report.md`,
`code-verification-report.md` и `c11-smoke/`.

C11 (полная верификация) завершён 2026-11-30: typecheck 0, 663/663 тестов,
`v2:smoke` на Hy4 Free и DeepSeek V4.1 Flash `high`, `git diff --check` чистый.
Controlled smoke в temp git-репозиториях подтвердил:

- stack: discover → SPEC approval → resume → plan review → card → gate → verify →
  close → merge; успешный run `run-20261130T092551607Z`, apply `merged`;
- team: `assignee=implementer`, task model `deepseek-v4.1-flash#high`, custom policy,
  gate/merge и `done`; resume не переиграл готовую задачу;
- swarm: `architect → reviewer` handoff и strict final, exit 0; отдельный
  `maxIterations=1` без final дал ожидаемый exit 1 и partial report;
- git fingerprint swarm неизменён; собрано 13 session traces.

Evidence: `tasks/2026-11-30-deus-orchestration/code-verification-report.md` и
`tasks/2026-11-30-deus-orchestration/c11-smoke/`.

## Prompt hardening: завершён

Planner prompt явно исключает runner-owned `SPEC.md`, `PLAN.md`, `plan.json` из diff
карточек и критериев чистоты git. Публичный контракт не менялся.

- typecheck 0, полный suite 663/663, stack suite 36/36;
- controlled stack `run-20261130T102121902Z` на Hy4 Free: plan review `pass` с первой
  попытки, rework 0/1, gate/verify/close успешны;
- 6 session traces подтверждают новый prompt в реальной planner-сессии;
- evidence: `.context/code-verification-report.md`, `.context/planner-hardening-smoke/`.

## Defect class in verify: реализован

- `SPEC.md` / `PLAN.md` в корне `deus`: classify `code|plan|spec|environment|none`.
- Plan review: `.context/plan-review-report.md` — готов после внесённых правок.
- C1–C6 реализованы; typecheck 0, full suite 678/678, stack/verdict/block 57/57.
- Evidence: `.context/code-verification-report-defect-class.md`.
- Live provider-прогон не выполнялся: сценарии покрыты детерминированным executor.

## Implementer split: реализован

- `kind: mechanical|exploratory` в StackPlan; legacy-планы без поля читаются
  байт-в-байт.
- `implementer-local` — опциональный исполнитель mechanical-карточек; маршрут
  считает `agentFor`, `state.plan` — зеркало.
- Любой BLOCKED локала эскалирует карточку платному `implementer` один раз без
  траты `cardRework`/`cardPlanRework`; `gateAttempt` и `requireChanges`
  сбрасываются, `escalationFeedback` уходит в промпт.
- A4 (нет агента/модели локала) падает до reviewer и до сессии на всех входах.
- Модель локала берётся из live-списка и кладётся в `step.model`; `bonsai/bonsai`
  считается free model.
- Проверки: typecheck 0, full suite 695/695, stack 57/57.
- Evidence: `.context/code-verification-report-implementer-split.md`.
- Отчёты review: `tasks/2026-12-01-implementer-split/plan-review-report*.md`.
- Live-прогон локальной модели не выполнялся; сценарии покрыты `FakeExecutor`.
- Архив задачи: `tasks/2026-12-01-implementer-split/` (`STATUS.md: done`,
  commit `5ad032a`); корневые `SPEC.md`/`PLAN.md` освобождены под следующую задачу.

Следующая отдельная SPEC — `workspace.path`, `budget` и runtime `reports_to`
(сейчас это только разобранные и провалидированные поля реестра).
## Миссии (multi-plan) — запрос на будущее

Запрос пользователя 2026-12-01: большая задача на несколько дней не помещается в один
план из 8 карточек. Хочется несколько последовательных планов/фаз с общим контекстом
и resume.

- Сейчас: один прогон = один линейный план ≤ 8 карточек; цепочка прогонов делается
  вручную, а `SPEC.md`/`PLAN.md` пишутся в корень рабочей директории и перезаписывают
  предыдущие.
- Дешёвый предшественник (предпочтительно): хранить runner-owned `SPEC.md`/`PLAN.md`
  в `.deus/runs/<runId>/` или автоматически архивировать, чтобы цепочка прогонов не
  конфликтовала. Миссии/фазы при этом не нужны.
- Полные миссии (фазы, общий checkpoint, бюджеты на фазу, apply по фазам) — отдельная
  SPEC, только после live smoke и team parity и только при реальном сценарии на 2–3 дня.

## Мост board ↔ stack: зазор (записано 2026-12-03, кода нет)

Сценарий: идеи приходят пачкой, каждую надо разобрать (часто с человеком, иногда хватает
докинутого примера или доков), затем спека, план, ревью, исполнение, и несколько фич
параллельно, потом merge и общая перепроверка.

Чего не хватает сейчас, по коду:

- `stack` не знает про доску: `board` в `src/v2/stack.ts` не упоминается ни разу. Он
  линейный, `MAX_CARDS = 8` (`stack-plan.ts`), `SPEC.md`/`PLAN.md` пишутся в корень.
- Карточка команды — одна сессия одного агента (`runTask` в `team.ts`); вложить
  `discover → spec → plan → cards` в карточку нельзя.
- На доске нет состояния «ждём спеку / обсуждаем». Статусы фиксированы:
  `backlog|claimed|running|review|done|blocked|cancelled`, поэтому идея либо карточка в
  бэклоге, либо ничего. `awaiting_spec` существует только внутри стек-прогона.
- Один прогон на проект (`lock.ts`: «One run per project, whatever kind it is»), поэтому
  «несколько фич параллельно» возможно только внутри одного `--team-run`, двумя
  командами — нет.
- Вход требует чистого дерева (`dirty_worktree`), это спотыкание при потоке идей.

Что уже есть и переиспользуется: `selectReadyTasks` (`team.ts:403`) — ровно «кто готов»
по `depends_on`; `mergeLock` + post-merge gate с откатом (`team.ts:891–975`);
параллель `DEFAULT_MAX_PARALLEL = 3`, `MAX_PARALLEL = 8`.

Порядок работ, если брать: (1) статус «спека» на доске — миграция схемы v6, ветки в
`board.ts`; (2) карточка → мини-стек, то есть `--team-run` умеет выполнять задачу не
одной сессией; (3) пост-мерж проверка связки N фич на итоговом дереве. (2) — главная,
без неё остальное не собирается в сценарий.

Не проверено: держит ли `--team-parallel 8` лимиты OpenCode; оценка работ по (2) не
считалась (`team.ts` 63 КБ, `stack.ts` 95 КБ, `board.ts` 33 КБ).

## DAG поверх доски: что уже в планах, чего нет (2026-12-03)

`DESIGN-LONG-HORIZON.md` §8.1 уже описывает два слоя DAG: pipeline DAG (только
read-only recon/options/audit, `plan.json` + `pipeline.ts`, кирпич 2) и board DAG
(change-задачи, свой worktree на задачу, serial merge, `board.db` + `team.ts`,
кирпич 3). В дорожной карте §10 это кирпичи 3 («Hierarchical plan + board DAG»,
4–6 дней) и 6 («Parallel change via board», 5+ дней). Кирпич 1 (mission contract v1)
тоже не начат: в `src/` нет ни `mission.json`, ни `missions/`. То есть исполнение
через board DAG в планах есть, а кода нет ни для одного из кирпичей 1–6.

Чего в планах нет: **визуализация** графа. Слов «mermaid», «graphviz», «граф нарисуй»
в `DESIGN-LONG-HORIZON.md` ноль совпадений. `--board` печатает плоский список.

Предложение (отдельно от кирпича 3, чтобы не смешивать исполнение и вид): одна
read-only команда `--board-graph`, которая читает `depends_on` из `board.db` и печатает
слои — текстовая раскладка по глубине плюс блок `mermaid`/`flowchart TD` для вставки в
markdown. Ноль нового состояния, ноль записи в базу, работает и без `--team-run`.
Отдельно полезно: очередь `waiting` и циклы (`_has_cycle`-аналог для диагностики битых
`depends_on`). Критерий готовности: граф из `depends_on` совпадает с тем, что берёт
`selectReadyTasks`, и на доске с циклом команда говорит, где цикл, а не падает.

## Отложенные follow-up

1. Оптимизация/pagination followUp transcript polling после замера нагрузки.
2. `--prune`: уборка старых деревьев/веток/сессий, `--prune --older-than`.
3. Пагинация вместо `limit: 1000` в `selectReadyTasks`/`waiting`.
4. Индекс `wake_events(board_task_id, status)` и профилирование `stats()`.
5. Автоматический backup перед миграциями; rollback P1b — backup/restore.
6. Санитайз всех заметок (CLI/БД/wake), не только авто-лида.
7. Разрезать `cli.ts` и `team.ts` до второго раннера.
8. Логи с `runId`/`taskId`; `--board` печатает lease/blocked reason/ветки.
9. `workspace`/`budget` в team — сделано 2026-12-01: workspace ставит cwd внутри
   worktree задачи, budget проверяется до claim и блокирует только задачи этого
   агента, `agentUsage` живёт в `team.json` и переживает resume. Legacy-бюджет
   (старый `--max-cost` без per-agent) — по-прежнему только общий потолок.
10. Runtime-маршрут `reports_to` — когда в прогоне появятся суб-оркестраторы.
11. `--approve-spec` не меняет `SPEC.md`: файл остаётся `Status: draft`, и живой reviewer
    дважды отклонил план из-за этого. Варианты: при approval переписывать строку статуса
    в SPEC.md или передавать reviewer'у approval явно как факт, а не выводить из файла.

## Agent policy runtime: реализован

- `workspace` → cwd сессии с проверкой `realpath` и вложенности в `workDir`;
  ошибка до `session.create`, стоимость 0.
- `workspace: read-only` на write-шаге — fail-fast; apply-resolver идёт с
  `workspace: inherit`.
- `budget.maxCost`/`maxSteps` — stack и team, накопленно по агенту, clamp к
  `--max-cost`, мягкий лимит; `state.stack.agentUsage` пишется до перезаписи шага,
  `team.json.agentUsage` — после каждой задачи и переживает resume.
- Общие хелперы бюджета — `registry.ts` (`agentBudgetError`, `addAgentUsage`,
  `readAgentUsage`), чтобы stack и team не расходились в сообщениях и подсчёте.
- Live smoke 2026-12-02: stack succeeded (2 mechanical карточки, `agentUsage` с реальными
  ценами), team — read-only `blocked` без сессии, workspace-задача влита из `services/api`.
  Evidence: `.context/live-smoke-team-parity.md`; суммарно ~$0.082.
- `reports_to` остаётся метаданными.
- Evidence: `.context/code-verification-report-agent-policy-runtime.md`.

## Осознанно не чиним (при выбранной модели угроз)

- доска подделываема (`submit --board-gate passed`, актор — строка);
- гейт исполняет код агента (`npm test` из его worktree, `deus.json` из влитой ветки);
- `.deus`/`.git/hooks` доступны агенту, shell не изолирован;
- фильтр секретов — эвристика по именам;
- `node_modules` линкуется симлинками в проект (проверки должны быть read-only);
- сетевые ФС и несколько хостов не поддерживаются.

## Рабочие правила

- коммит и push — только по явной команде; решение по каждому коммиту спрашивать отдельно;
- субагенты не вызываются по текущему ограничению пользователя;
- живая проверка обязательна: unit-тесты не видят семантику реального сервиса;
- статусы в отчётах: ПОДТВЕРЖДЕНО / ГИПОТЕЗА / ОПРОВЕРГНУТО.
