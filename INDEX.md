# INDEX — документация deus

Единственная таблица навигации. Читай только то, что нужно по триггеру.
Активный раннер — V2 (`src/v2/`); всё, что помечено V1, — legacy.

## Текущее: V2

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| [AGENTS.md](AGENTS.md) | Вход: стек, команды, структура, правила проекта | Старт любой работы в репозитории |
| [README.md](README.md) | Обзор репозитория и два раннера (V2 / legacy V1), quick start | Нужен внешний обзор или установка |
| [src/v2/README.md](src/v2/README.md) | Обзор V2: требования, quick start; детальные разделы — в подразделе ниже | Начинаешь с раннера V2 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | §0 — компоненты, границы и потоки V2; §1–9 — legacy V1 SDK (история) | Понять устройство раннера перед правкой |
| [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md) | Индекс табу: правило + почему + проверка; домены — в `invariants/` | Перед изменением поведения, при ревью и верификации |

### V2 — детальные разделы

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| [src/v2/docs/config.md](src/v2/docs/config.md) | `deus.json`: модель, `stepModels`, `pipelineAgents`, `fanout`, `checks`, policy | Настраиваешь проект, модель или таймауты |
| [src/v2/docs/pipelines.md](src/v2/docs/pipelines.md) | Пайплайны `build/fix/audit`, stack pipeline, планировщик, gate, apply, resume, worktree | Запускаешь или отлаживаешь прогон |
| [src/v2/docs/fanout.md](src/v2/docs/fanout.md) | Fan-out режимы A, B, C1: config, раскладка, fan-in, кандидаты/судья (B), adapter план → доска (C1), артефакты, `n=1`, P10/P11 | Работаешь с параллельным review/verify, best-of-N планом или созданием задач из плана |
| [src/v2/docs/permissions.md](src/v2/docs/permissions.md) | Permission-политика и границы доверия (не песочница) | Настраиваешь права агентов |
| [src/v2/docs/agents.md](src/v2/docs/agents.md) | Реестр агентов: frontmatter, `workspace`, `budget`, пять ролей stack | Правишь агентов или роли |
| [src/v2/docs/board.md](src/v2/docs/board.md) | Доска задач: статусы, CLI, stack-карточки, `--board-graph` | Работаешь с доской или карточками |
| [src/v2/docs/team.md](src/v2/docs/team.md) | Команда: worktree/gate/merge, resume, цикл доработки, авто-лид, очистка `--prune` | Запускаешь team или решаешь `review`/`blocked` |
| [src/v2/docs/conductor.md](src/v2/docs/conductor.md) | Conductor-режим `--conduct`: восемь тулов и схемы, авторизация по сессии, автономность, waiting/answer, бюджет и ценовой пробел, доска, worktree, version skew, ограничения | Запускаешь или разбираешь conduct-прогон |
| [src/v2/docs/swarm.md](src/v2/docs/swarm.md) | Swarm: bounded read-only investigation, лимиты, артефакты | Запускаешь исследование без правок |
| [src/v2/docs/wake.md](src/v2/docs/wake.md) | Пробуждения и сообщения в сессию: outbox, стоимость, доставка | Настраиваешь wake или follow-up |
| [src/v2/docs/operations.md](src/v2/docs/operations.md) | Чекпоинты/артефакты, модель и стоимость, границы доверия, ограничения, тесты | Разбираешь артефакты, стоимость или ограничения |
| [src/v2/docs/files.md](src/v2/docs/files.md) | Карта исходников `src/v2/*.ts` | Ищешь модуль по функции |
| [invariants/runtime.md](invariants/runtime.md) | Runtime-табу: R1–R3b, P1b | Меняешь runtime, gate, cost или wake |
| [invariants/stack.md](invariants/stack.md) | Stack-orchestration табу C0–C6, C12–C14, C22 | Меняешь stack, планировщик или карточки |
| [invariants/team.md](invariants/team.md) | Team/board табу C7, C8, C15, C16, C18 (финальный гейт), C21 (crash-guard partial-набора), C23 (prune) | Меняешь team или доску |
| [invariants/swarm.md](invariants/swarm.md) | Swarm-табу C9 | Меняешь swarm |
| [invariants/pipelines.md](invariants/pipelines.md) | Pipeline agents, verification gate и mission contract (auto) C10–C12 | Меняешь `pipelineAgents`, gate-контракт или mission-контракт/auto-гейт |
| [invariants/fanout.md](invariants/fanout.md) | Fan-out-табу C17/C19/C20 | Меняешь fan-out |

## Legacy V1

> **V1 заморожен (2026-12-06):** не развиваем, время на него не тратим. Файлы сохранены целиком как исторический референс; удаление — отдельным решением.

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| [V1-ORCHESTRATOR.md](V1-ORCHESTRATOR.md) | Справочник V1: 18 агентов, пайплайны, Knowledge Base, DAG, state | Только задача по V1-оркестратору |
| [ORCHESTRATOR-PIPELINE.md](ORCHESTRATOR-PIPELINE.md) | Детальный V1-пайплайн и правила dispatch (исторический) | Разбор или правка V1-пайплайна |
| [SUBAGENT-GUIDE.md](SUBAGENT-GUIDE.md) | Как в OpenCode агент вызывает суб-агентов | Настройка subagent-вызовов в агентах |

> `.opencode/context/*.md` и `data/tasks/*.md` — исторические V1-артефакты, не руководство.

## Решения и планы

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| [DESIGN-DECISIONS.md](DESIGN-DECISIONS.md) | Решения по длинным задачам, approval и границам доверия | Проектируешь длинный прогон или approval |
| [DESIGN-LONG-HORIZON.md](DESIGN-LONG-HORIZON.md) | Дизайн задач на часы и сотни часов | Планируешь long-horizon режим |
| [DESIGN-BOARD-IDEAS.md](DESIGN-BOARD-IDEAS.md) | Идеи на доску → спека → параллельная реализация; зазор board↔stack, место DAG, порядок шагов (шаги 1–4 реализованы; DAG-кирпичи 2–3 не начаты) | Планируешь поток задач или вид графа доски |
| [DESIGN-CONDUCTOR-MODE.md](DESIGN-CONDUCTOR-MODE.md) | Conductor-режим внутри V2: LLM-дирижёр с живыми сессиями, надзор человека, control endpoint/изоляция; варианты A/B/C, сравнение и развилки (дизайн, без реализации) | Обсуждаешь conductor, надзор или владение процессом |
| [docs/adr/0001-conductor-mode.md](docs/adr/0001-conductor-mode.md) | ADR: conductor-режим — гибрид C (LLM ведёт маршрут, приёмка у gate, контракт у человека; аммендирован 0002: правку дирижёра принимает раннер в balanced/auto, strict подтверждает SPEC), in-process MCP, авторизация по сессии, сериализация, один писатель, hash-guard; отложенные OS-изоляция/Steward/steer/параллельные волны | Проектируешь conductor или меняешь его границы |
| [docs/adr/0002-conductor-contract-edit.md](docs/adr/0002-conductor-contract-edit.md) | ADR: смена владельца контракта conduct (amends 0001) — прямой edit SPEC/PLAN/.context, deny > allow и одиночная read-only git-команда, трёхзначный shell-профиль с waiting/reject, hash-атрибуция на границе completed-хода, strict-подтверждение SPEC со снимком/откатом, `.context` вне worktree; альтернативы, R1–R3, Revisit when | Проектируешь conduct или меняешь границы контракта/permission |
| [DESIGN-PEER-SHARING.md](DESIGN-PEER-SHARING.md) | Агент, читающий чужие ветки (peer-контекст команды), по третьему закону ширины из autoresearch-scaling (Zhou и др., 16.12.2026); что встроить, чего не делать; что мешает сделать deus универсальным (checks, worktree, роли, метрика вместо pass/fail); §6 — разбор SwarmEvolve (arXiv 2611.08483): что из латентных роёв переносится (архив со счётом, фокусы, дедуп кодом), а что нет (латентный обмен, масштаб 450 агентов); §7 — SmolSwarm-9B (blog HF Swarms): промпт команды как условие кооперации (share early / verify independently / avoid blind agreement), канал «постить», метрика молчащих | Проектируешь обмен находками между воркерами или не-кодовый режим deus |
| [DESIGN-FANOUT.md](DESIGN-FANOUT.md) | Параллельный fan-out: A — read-only review/verify ×N в stack — реализовано (C17, [src/v2/docs/fanout.md](src/v2/docs/fanout.md)), B — реализовано (C19), C — параллельная реализация через доску — дизайн; code fan-in, C12, миксование как handoff | Проектируешь параллельный прогон, best-of-N план или ускорение реализации |
| [DESIGN-REVIEW-ROUND.md](DESIGN-REVIEW-ROUND.md) | Пакет ревью: пиннинг ревизии + квитанции раундов (`freeze → packet → verify → record`), адресное закрытие замечаний `LANE#INDEX`; реализован 2026-12-25 — V2 CLI `freeze/packet/verify/record`, инвариант C27; `stats`/`--deliver` не реализованы (решение владельца, не-цели SPEC) | Проектируешь evidence/квитанции ревью или правишь review-round |
| [DESIGN-ORCHESTRATOR-PARITY.md](DESIGN-ORCHESTRATOR-PARITY.md) | Что slim-оркестратор `gemini-skills` перенимает у deus (fan-out read-only, gate, вывод состояния) и что сознательно не берёт | Синхронизируешь правила `gemini-skills` с поведением deus |
| [PILOT-LONG-HORIZON.md](PILOT-LONG-HORIZON.md) | Пилот `--prune` (выполнен 2026-12-14–15; решение §10 CONFIRMED), гипотезы и контракт | Проверяешь гипотезы long-horizon |
| [REPAIR-PLAN.md](REPAIR-PLAN.md) | Исторический план ремонта V1 | Только как история, не руководство |
| [SCALING-PLAN.md](SCALING-PLAN.md) | Исторический план масштабирования | Только как история, не руководство |

## Задачи

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| `SPEC.md`, `PLAN.md` в корне | Пакет ревью и квитанции раундов закрыт 2026-12-25: SPEC/PLAN пока в корне (не архивированы), STATUS — `tasks/2026-12-25-review-round/`, `npm test` 2187 pass, typecheck 0. Все закрытые задачи архивированы в `tasks/` — доска (phase 1 → 2a → 2b → 2c), follow-ups, fan-out A/B/C1, доска шаг 4, stack scope + preflight, mission contract v1, long-horizon пилот `--prune`, mission-гейт на реальных change-волнах (2026-12-18, `run-20261218T202811200Z`), conductor-режим (2026-12-20, 17/17 карточек, живой e2e), conductor-contract-edit (2026-12-21), Pipeline DAG — кирпич 2 (2026-12-23), peer-sharing 2.1 (2026-12-23/24); следующий шаг — пункт 5 очереди 2026-12-23: универсальный deus под не-кодовые задачи | Перед новой задачей |
| [tasks/2026-12-23-pipeline-dag/](tasks/2026-12-23-pipeline-dag/) | Закрытая задача: Pipeline DAG (кирпич 2) — read-only параллельный fan-out анализа в pipeline, join concat/synthesize, change-соло, resume по id | История решений по pipeline DAG |
| [tasks/2026-12-23-peer-sharing-2-1/](tasks/2026-12-23-peer-sharing-2-1/) | Закрытая задача: Peer-sharing 2.1 — `team.peerContext: off|summary|full`, сводка соседних веток того же прогона + 3 правила + раннер-заметка, C26, A/B на 6 карточках (round2 6/6 у обоих, неотличимо) | История решений по peer-контексту |
| [tasks/2026-12-20-conductor-mode/](tasks/2026-12-20-conductor-mode/) | Закрытая задача conductor-режима `--conduct`: SPEC/PLAN, STATUS, ревью плана ×2, spike, живой e2e-отчёт, docs delta | История решений по conductor |
| [tasks/2026-12-21-conductor-contract-edit/](tasks/2026-12-21-conductor-contract-edit/) | Закрытая задача: дирижёр правит контракт под правилами раннера — edit `SPEC.md`/`PLAN.md`/`.context/*` (секреты deny), shell-ask с allow-листом read-only git и deny опасных опций, hash-атрибуция на границе completed-хода, strict-подтверждение SPEC со снимком/откатом, `.context` вне worktree | История решений по контракту conduct |
| [BACKLOG.md](BACKLOG.md) | Текущее состояние и планы (проекция из tasks/) | «Что сейчас в работе», старт задачи |
| [knowledge/INDEX.md](knowledge/INDEX.md) | Разобранные уроки и грабли | Странное поведение, «почему так» |
| [tasks/2026-12-07-board-phase1/](tasks/2026-12-07-board-phase1/) | Закрытая phase 1 board core: граф, заметки, awaiting_spec, schema v6, C9 evidence | История решений по доске |
| [tasks/2026-12-07-board-phase2a/](tasks/2026-12-07-board-phase2a/) | Закрытый этап 2a: schema v7, card.json, planning, staging; evidence C1–C12 | История решений по mini-stack |
| [tasks/2026-12-07-board-phase2b/](tasks/2026-12-07-board-phase2b/) | Закрытый этап 2b: lock+CAS, implementing, resume, cancel, external merge; evidence C1–C13 | История решений по mini-stack |
| [tasks/2026-12-08-board-phase2c/](tasks/2026-12-08-board-phase2c/) | Закрытый этап 2c: card cost ledger, reconciliation, `--max-cost` cap, live CLI + live evidence | История решений по mini-stack |
| [tasks/2026-12-09-board-phase2c-followups/](tasks/2026-12-09-board-phase2c-followups/) | Закрытые follow-ups S1–S5: preflight↔stepModels, required `modelFor`, cold-start retry, README, mid-run fail-closed e2e | История follow-up фиксов 2c |
| [tasks/2026-12-10-fanout-modeA/](tasks/2026-12-10-fanout-modeA/) | Закрытая задача fan-out режим A: read-only `plan_review`/`verify` ×N, code fan-in; SPEC/PLAN, ревью 4 прохода, карточки C1–C10, evidence верификаций | История решений по fan-out |
| [tasks/2026-12-10-board-step4-final-gate/](tasks/2026-12-10-board-step4-final-gate/) | Закрытая задача доски шаг 4 (финальный гейт): гейт на выходе team-прогона, отчёт и заметки на карточках; SPEC/PLAN, ревью, верификации C1–C6, live-smoke | История решений по финальному гейту |
| [tasks/2026-12-11-fanout-modeB/](tasks/2026-12-11-fanout-modeB/) | Закрытая задача fan-out режим B: best-of-N план (`planning` ×N, rubric); SPEC/PLAN, ревью плана, верификации C1–C8, C19, docsfix | История решений по fan-out B |
| [tasks/2026-12-12-fanout-modeC1/](tasks/2026-12-12-fanout-modeC1/) | Закрытая задача fan-out режим C1: adapter «план → доска» (слои, serial-рёбра, crash-guard `--team-run`); SPEC/PLAN, ревью плана, верификации C1–C9/C5a, final gate | История решений по fan-out C1 |
| [tasks/2026-12-13-stack-scope-preflight/](tasks/2026-12-13-stack-scope-preflight/) | Закрытая задача stack scope + preflight проверок: enforced write scope карточек, checks preflight, C22; CARD/SPEC/PLAN | История решений по scope и preflight |
| [tasks/2026-12-14-mission-contract-v1/](tasks/2026-12-14-mission-contract-v1/) | Закрытая задача mission contract v1 (кирпич 1 long-horizon): `mission.json`, auto-run mission gate, `waiting`/exit 2, load-bearing блокер; K1–K6 | История решений по mission-контракту |
| [tasks/2026-12-14-pilot-prune/](tasks/2026-12-14-pilot-prune/) | Закрытый long-horizon пилот `deus --prune` (кирпич 5): SPEC/PLAN и статус; evidence — `.context/pilot-prune-2026-12-14/` (`retro.md` §10) | История решений по пилоту и `--prune` |
| [tasks/2026-12-18-mission-gate-real-waves/](tasks/2026-12-18-mission-gate-real-waves/) | Закрытая задача mission-гейт на реальных change-волнах (кирпич 1 после пилота): реальная auto-волна в копии satella2, 4 пункта PASS, C6-фиксы `modelExplicit`/`model` у failed-шага; evidence — `.context/mission-gate-real-waves-2026-12-18/` | История решений по mission-гейту |
| [tasks/2026-12-03-reliability/](tasks/2026-12-03-reliability/) | Закрытая задача reliability: team cost on resume + SPEC approval; SPEC/PLAN, review, verification, live matrix | История решений по надёжности |
| [tasks/2026-12-06-doc-cleanup/](tasks/2026-12-06-doc-cleanup/) | Чистка доков: V1 frozen, drift, архивная гигиена; отчёт верификации | История doc-cleanup |
| [tasks/](tasks/) | Архив задач: `STATUS.md`, SPEC/PLAN и отчёты | Ищешь причину прошлого решения или «не делать» |
