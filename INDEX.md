# INDEX — документация deus

Единственная таблица навигации. Читай только то, что нужно по триггеру.
Активный раннер — V2 (`src/v2/`); всё, что помечено V1, — legacy.

## Текущее: V2

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| [AGENTS.md](AGENTS.md) | Вход: стек, команды, структура, правила проекта | Старт любой работы в репозитории |
| [README.md](README.md) | Обзор репозитория и два раннера (V2 / legacy V1), quick start | Нужен внешний обзор или установка |
| [src/v2/README.md](src/v2/README.md) | Канон поведения V2: CLI, пайплайны, stack, team, registry, артефакты, resume | Любая работа с раннером V2 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | §0 — компоненты, границы и потоки V2; §1–9 — legacy V1 SDK (история) | Понять устройство раннера перед правкой |
| [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md) | Табу: правило + почему + проверка | Перед изменением поведения, при ревью и верификации |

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
| [DESIGN-BOARD-IDEAS.md](DESIGN-BOARD-IDEAS.md) | Идеи на доску → спека → параллельная реализация; зазор board↔stack, место DAG, порядок шагов | Планируешь поток задач или вид графа доски |
| [DESIGN-CONDUCTOR-MODE.md](DESIGN-CONDUCTOR-MODE.md) | Conductor-режим внутри V2: LLM-дирижёр с живыми сессиями, надзор человека, control endpoint/изоляция; варианты A/B/C, сравнение и развилки (дизайн, без реализации) | Обсуждаешь conductor, надзор или владение процессом |
| [DESIGN-FANOUT.md](DESIGN-FANOUT.md) | Параллельный fan-out: A — read-only review/verify ×N в stack — реализовано (C17, `src/v2/README.md` §«Fan-out режим A»), B — best-of-N план и C — параллельная реализация через доску — дизайн; code fan-in, C12, миксование как handoff | Проектируешь параллельный прогон, best-of-N план или ускорение реализации |
| [DESIGN-ORCHESTRATOR-PARITY.md](DESIGN-ORCHESTRATOR-PARITY.md) | Что slim-оркестратор `gemini-skills` перенимает у deus (fan-out read-only, gate, вывод состояния) и что сознательно не берёт | Синхронизируешь правила `gemini-skills` с поведением deus |
| [PILOT-LONG-HORIZON.md](PILOT-LONG-HORIZON.md) | Пилот `--prune` (draft), гипотезы и контракт | Проверяешь гипотезы long-horizon |
| [REPAIR-PLAN.md](REPAIR-PLAN.md) | Исторический план ремонта V1 | Только как история, не руководство |
| [SCALING-PLAN.md](SCALING-PLAN.md) | Исторический план масштабирования | Только как история, не руководство |

## Задачи

| Документ | Назначение / Содержание | Когда читать агенту (Триггер) |
|---|---|---|
| `SPEC.md`, `PLAN.md` в корне | Активной задачи нет: доска (phase 1 → 2a → 2b → 2c), follow-ups и fan-out режим A закрыты и архивированы; следующий кандидат не выбран | Перед новой задачей |
| [tasks/2026-12-07-board-phase1/](tasks/2026-12-07-board-phase1/) | Закрытая phase 1 board core: граф, заметки, awaiting_spec, schema v6, C9 evidence | История решений по доске |
| [tasks/2026-12-07-board-phase2a/](tasks/2026-12-07-board-phase2a/) | Закрытый этап 2a: schema v7, card.json, planning, staging; evidence C1–C12 | История решений по mini-stack |
| [tasks/2026-12-07-board-phase2b/](tasks/2026-12-07-board-phase2b/) | Закрытый этап 2b: lock+CAS, implementing, resume, cancel, external merge; evidence C1–C13 | История решений по mini-stack |
| [tasks/2026-12-08-board-phase2c/](tasks/2026-12-08-board-phase2c/) | Закрытый этап 2c: card cost ledger, reconciliation, `--max-cost` cap, live CLI + live evidence | История решений по mini-stack |
| [tasks/2026-12-09-board-phase2c-followups/](tasks/2026-12-09-board-phase2c-followups/) | Закрытые follow-ups S1–S5: preflight↔stepModels, required `modelFor`, cold-start retry, README, mid-run fail-closed e2e | История follow-up фиксов 2c |
| [tasks/2026-12-10-fanout-modeA/](tasks/2026-12-10-fanout-modeA/) | Закрытая задача fan-out режим A: read-only `plan_review`/`verify` ×N, code fan-in; SPEC/PLAN, ревью 4 прохода, карточки C1–C10, evidence верификаций | История решений по fan-out |
| [tasks/2026-12-03-reliability/](tasks/2026-12-03-reliability/) | Закрытая задача reliability: team cost on resume + SPEC approval; SPEC/PLAN, review, verification, live matrix | История решений по надёжности |
| [tasks/2026-12-06-doc-cleanup/](tasks/2026-12-06-doc-cleanup/) | Чистка доков: V1 frozen, drift, архивная гигиена; отчёт верификации | История doc-cleanup |
| [tasks/](tasks/) | Архив задач: `STATUS.md`, SPEC/PLAN и отчёты | Ищешь причину прошлого решения или «не делать» |
