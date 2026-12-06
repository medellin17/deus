# deus: что дальше (обновлено 2026-12-06)

> Хронологический журнал состояния; актуальная навигация — [`INDEX.md`](../INDEX.md).
> Текущий HEAD: `08b08b3`; задача workspace/budget закрыта и лежит в
> `tasks/2026-12-01-agent-policy-runtime/`. Тесты: 748/748, `typecheck` 0.
> Последний live smoke — 2026-12-02 (~$0.082), не перепроверялся в этой сессии.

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

- **V1 заморожен (2026-12-06):** не развиваем, время не тратим; файлы сохранены целиком; удаление — отдельным решением.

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

Задача `workspace.path` и `budget` закрыта: `tasks/2026-12-01-agent-policy-runtime/`
(`STATUS.md: done`); `reports_to` остаётся метаданными без runtime-маршрута.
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

## Идеи на доску → спека → параллельная реализация (2026-12-03)

Сценарий «накидываю идеи, они берутся и реализовываются» и место под DAG описаны
отдельно: [`DESIGN-BOARD-IDEAS.md`](../DESIGN-BOARD-IDEAS.md). Там разобрано, что уже
есть в коде, чего нет, что из DAG уже в планах (`DESIGN-LONG-HORIZON.md` §8, кирпичи
2 и 3), чего нет (визуализация, уровень «фича»), и порядок четырёх шагов:
`--board-graph` → статус спеки на доске → карточка как мини-стек → проверка связки
после мержа. Кода нет.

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
11. `--approve-spec` не меняет `SPEC.md` — **закрыто 2026-12-03** в задаче
    `2026-12-03-reliability`: approval переписывает `Status:` на `confirmed`, хеширует
    итоговые байты, печатает вопросы и передаёт их planner как принятые допущения;
    `questions.md` лежит в run dir. Team `--max-cost` на resume тоже переносится.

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
