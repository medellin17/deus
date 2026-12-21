# Файлы

| Файл | Назначение |
|---|---|
| `src/v2/client.ts` | Подключение к общему V2-сервису, разбор `provider/model#variant` |
| `src/v2/executor.ts` | Одна сессия: prompt, permission, ожидание, финальный ответ |
| `src/v2/pipeline.ts` | Шаги, gate-retry, чекпоинты, resume, артефакты, стоимость |
| `src/v2/pipelines.ts` | Определения `build`, `fix`, `audit` |
| `src/v2/planner.ts` | Промпт планировщика, валидация плана, `--plan-only` |
| `src/v2/gate.ts` | Запуск проверок, baseline и сравнение падений |
| `src/v2/preflight.ts` | Preflight stack-пайплайна: разбор gate-команд в executable и резолв до платной сессии (парсер сегментов, подтверждённые команды) |
| `src/v2/config.ts` | `deus.json` и автоопределение проверок |
| `src/v2/apply.ts` | Коммит worktree, авто-мерж и разрешение конфликтов |
| `src/v2/permissions.ts` | Политика разрешений |
| `src/v2/registry.ts` | Реестр агентов: чтение шапки `.opencode/agents/*.md`, роли, бюджеты, модель на агента |
| `src/v2/board.ts` | Доска задач: SQLite, статусы, flow/stack_run, CAS-аренда, зависимости, события |
| `src/v2/board-graph.ts` | Чистый построитель графа team-задач для `--board-graph`: узлы, слои, ready/waiting, циклы |
| `src/v2/board-ready.ts` | Единый предикат готовности задачи для `selectReadyTasks` и графа доски |
| `src/v2/card-checkpoint.ts` | Единственный writer `card.json`: атомарная запись, CAS, валидация фаз/status/usage |
| `src/v2/card-stack.ts` | Mini-stack phase 2b: discover, approval/hash, planning, plan review, implementing/verifying/closing |
| `src/v2/stack-card.ts` | Чистые helpers mini-stack: fingerprint/diff worktree, роутинг и модель карточки, артефакты |
| `src/v2/team.ts` | Coding team: claim, worktree, gate, serialized merge, auto-lead, stack-маршрут и recovery |
| `src/v2/team-state.ts` | Team checkpoint `.deus/runs/<runId>/team.json`: resume и audit |
| `src/v2/conduct.ts` | Conduct-режим (`--conduct`): цикл дирижёра, checkpoint, resume, оверлей прав и решение `allow/deny/ask`, waiting `shell-ask`/`spec-approval`, снимок и защита контракта, атрибуция правок, финальный gate и exit-коды |
| `src/v2/conduct-tools.ts` | Восемь тулов дирижёра: схемы, валидация аргументов, жизненный цикл детей |
| `src/v2/session-watch.ts` | Ожидание хода живой сессии и ответы на permission по политике или по трёхзначному gate дирижёра (общий для executor и conductor) |
| `src/v2/swarm.ts` | Bounded read-only swarm: handoffs, лимиты, loop detection, отчёт |
| `src/v2/fanout.ts` | Mode A: раскладка пула, манифест и слоты чекпоинта, детерминированный code fan-in, progress и блок `## Fan-out` в `run.md` |
| `src/v2/plan-fanout.ts` | Mode B: чистые функции — акценты кандидатов, судейская схема/rubric, детерминированный выбор, assert'ы манифеста, progress/рендер `## Plan fan-out` |
| `src/v2/plan-board-core.ts` | Режим C1 (чистое ядро): слои, полные serial-рёбра по `files[]`, kind, снимки задач, маркеры, mapping план → доска |
| `src/v2/plan-board.ts` | Режим C1 (shell): project lock, состояния набора (`created`/`recover`/`stale-*`), создание задач и mapping последним |
| `src/v2/plan-board-guard.ts` | Crash-guard `--team-run`: чистый вердикт по marker-группам и mapping, отказ `partial_set` до claim |
| `src/v2/store.ts` | Владелец `board.db`: WAL, busy timeout, идемпотентные миграции |
| `src/v2/wake.ts` | Outbox пробуждений: dedup, аренда, волна, потолки, kill-switch |
| `src/v2/sessions.ts` | Адрес сессии, follow-up, резолв задачи доски в сессию |
| `src/v2/pricing.ts` | Оценка стоимости по токенам |
| `src/v2/worktree.ts` | Создание/удаление worktree, линк `node_modules` и подготовка `<workDir>/.context` conduct-прогона (создание раннером, `lstat`, per-worktree exclude) |
| `src/v2/prune.ts` | `--prune`: чистый селектор кандидатов, перечисление снимка (worktree/ветки `deus/*`, живость по доске readonly), удаление только перечисленных по токену dry-run worktree и смерженных в `master` веток (`branch -d`) |
| `src/v2/stack.ts` | Stack-пайплайн: роли architect→verifier, SPEC/PLAN, gate, стоимость |
| `src/v2/stack-plan.ts` | `PLAN.md`/`plan.json`: разбор и валидация карточек, лимит карточек |
| `src/v2/roles.ts` | Пять фиксированных stack-ролей и mechanical executor, их права |
| `src/v2/model.ts` | Разбор `provider/model#variant`, профили моделей, валидация |
| `src/v2/agents.ts` | Живой `agent.list` → PlanAgent/AgentRef для моделей и assignee |
| `src/v2/block.ts` | Machine-readable `BLOCKED`-отчёт реализатора: defect, evidence, fix |
| `src/v2/verdict.ts` | Типы verdict/findings, разбор JSON-вердикта |
| `src/v2/workspace.ts` | Read-only/write overlay шага, cwd сессии, `WorkspaceError` |
| `src/v2/lead.ts` | Auto-lead: заметки, решения, deny-правила сессии, merge/gate из вердикта |
| `src/v2/gitflow.ts` | Git plumbing: коммит worktree в ветку и безопасный merge |
| `src/v2/lock.ts` | Один прогон на проект: advisory lock |
| `src/v2/http.ts` | Дедлайны HTTP-запросов, `RequestTimeoutError` |
| `src/v2/types.ts` | Общие типы: `PermissionRule`, `PipelineStepDef` и др. |
| `src/v2/cli.ts` | CLI |

---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
