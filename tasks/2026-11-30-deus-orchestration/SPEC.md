# SPEC: Deus V2 — пятиролевой pipeline, model routing, teams и bounded swarm

> Task: 2026-11-30-deus-orchestration
> Status: done
> Дата: 2026-11-29
> Завершено: 2026-11-30
> Коммит: `5221883`
> Проект: deus V2 runner (`src/v2`)

## 1. Проблема

Текущий V2 runner умеет детерминированные `build/fix/audit`, gates, worktrees,
checkpoints и coding teams, но не реализует рабочий процесс
`SPEC → PLAN → review → build → verify → close` с раздельными ролями.

Подтверждённые ограничения:

- review использует того же агента `build`, что и implementation;
- вердикт reviewer не парсится и не управляет переходом;
- нет отдельного verifier и close-этапа;
- pipeline выбирает модель по `--model` → frontmatter агента → run-level fallback;
- team-run выполняет все задачи одним агентом и одной run-level моделью;
- `role`, `reports_to`, `workspace`, `budget` читаются, но не применяются;
- per-step `stepModels` описан, но не реализован;
- swarm отсутствует; peer-to-peer swarm явно вынесен в non-goals предыдущей дорожной карты;
- team-run не применяет custom permission policy и не поддерживает resume.

Runtime P1 и P1b реализованы, верифицированы и закоммичены в `6e71206`. Они являются
базой для долгих team/swarm-прогонов.

## 2. Пользователи и сценарии

### S1. Новый нетривиальный task

1. Пользователь запускает новый stack pipeline с размытым task.
2. Runner запускает `architect` для исследования и drafting SPEC.
3. Если требований недостаточно, runner сохраняет SPEC draft и вопросы,
   останавливается в состоянии ожидания пользователя и не запускает build.
4. Пользователь подтверждает SPEC; runner продолжает с `planner`.

### S2. SPEC подтверждён, PLAN отсутствует

1. Runner запускает `planner`.
2. Готовый PLAN отправляется `reviewer`.
3. Structured verdict `changes_requested` возвращает PLAN в `planner`.
4. `pass` разрешает transition к build.

### S3. Реализация и верификация

1. `implementer` выполняет одну карточку в отдельном worktree.
2. Gate запускает checks проекта.
3. `verifier` получает SPEC, PLAN, diff и gate evidence.
4. `failed` возвращает карточку `implementer`; `pass` разрешает следующую карточку.
5. После последней карточки `implementer` выполняет close: docs, invariants, итоговый evidence.

### S4. Локальный профиль

1. Пользователь включает local profile.
2. `architect`, `planner`, `reviewer`, `implementer`, `verifier` работают на
   `bonsai/bonsai#xhigh`.
3. Явный `--model` перекрывает profile для всех шагов.

### S5. DeepSeek profile

1. Пользователь включает default profile или не задаёт profile.
2. Runner использует DeepSeek-дефолты и варианты по ролям.
3. Поведение существующих pipeline без новой конфигурации не меняется.

### S6. Coding team с разными ролями

1. Доска содержит независимые задачи с `assignee` и model override.
2. Каждая задача выполняется указанным агентом и моделью в своём worktree.
3. Merge остаётся сериализованным.
4. При отсутствии overrides используется прежний `--agent`/run-level fallback.

### S7. Bounded swarm investigation

1. Пользователь запускает swarm для исследования с конкурирующими гипотезами.
2. Агенты работают read-only, видят общий task context и могут передавать
   управление друг другу.
3. Runner ограничивает handoffs, iterations, общее время и время одного агента.
4. Повторяющиеся handoffs останавливают swarm.
5. Результат — структурированный отчёт; код и worktree не меняются.

## 3. Текущее поведение

- `src/v2/pipelines.ts`: последовательные `build`, `fix`, `audit`.
- `src/v2/planner.ts`: линейный auto-plan из 1–8 шагов, без DAG.
- `src/v2/executor.ts`: одна сессия на шаг, permission overlay, model resolution.
- `src/v2/team.ts`: board-driven coding team, worktree на задачу, serialized merge.
- `src/v2/registry.ts`: frontmatter model и метаданные агентов.
- `src/v2/config.ts`: run-level model, checks, policy, worktree/merge/baseline.
- Swarm-механизма в `src/v2` нет.

## 4. Целевое поведение

### FR-1. Пятиролевой stack pipeline

Добавить pipeline со следующими фазами:

```text
architect/discover → spec_approval → planner → plan_review
→ implementer/card → verifier → next card → close
```

- Роли: `architect`, `planner`, `reviewer`, `implementer`, `verifier`.
- Close использует `implementer` с отдельным close-prompt.
- Review и verify — read-only.
- Build работает по одной карточке.
- SPEC approval реализуется как checkpoint и явный вход пользователя, а не
  блокирующий prompt внутри агента.

### FR-2. Structured verdicts

Reviewer и verifier возвращают машинно-валидируемый результат:

```text
verdict: pass | changes_requested | blocked
findings: [{severity, file, line, problem, required_change}]
evidence: [...]
```

- Невалидный JSON/schema — failed step, а не молчаливый pass.
- `changes_requested` запускает planner rework для plan review или implementer
  rework для verification.
- Один автоматический rework; повтор без нового результата останавливает run.

### FR-3. Per-step model routing

Реализовать ранее одобренный контракт:

- `PipelineStepDef.model?: string`;
- `deus.json.stepModels?: Record<string, string>`;
- приоритет: явный `--model` → `stepModels[step.id]` → built-in step model →
  frontmatter агента → run-level model;
- неизвестный step id и невалидная model reference — ошибка до первой сессии;
- фактическая модель шага сохраняется в evidence и используется для cost estimate;
- `--from-plan` и `--pipeline auto` не получают `stepModels` на первом этапе.

### FR-4. Model profiles

- `default`: DeepSeek-дефолты по ролям.
- `local`: пять ролей на `bonsai/bonsai#xhigh`.
- Profile не заставляет агента угадывать модель; это детерминированная карта runner'а.
- Явный `--model` всегда старше profile.

### FR-5. Coding teams

- `assignee` задачи используется как agent ID.
- Добавить необязательный model override на задачу.
- Сохранить backward compatibility: без overrides — прежние `--agent` и run-level model.
- Применить custom permission policy в team-run.
- Сохранить отдельные worktree, CAS lease, dependencies и serialized merge.
- Resume team-run переводит потерянные runner-owned running-задачи в `blocked` и
  поддерживает явный retry без повторного merge.

### FR-6. Bounded swarm

- Добавить отдельный read-only swarm runner, не смешивая его с coding team.
- Entry point, allowlist агентов, общий context и structured final report.
- Лимиты: `maxHandoffs`, `maxIterations`, `executionTimeout`, `nodeTimeout`.
- Repetitive handoff detection с явной остановкой.
- swarm не пишет код, не коммитит, не мержит и не меняет board.
- swarm используется для investigation/review, не для реализации.

### FR-7. Общие роли и совместимость текущих пайплайнов

- Определения `architect`, `planner`, `reviewer`, `implementer` и `verifier`
  переиспользуются stack pipeline и текущими `build/fix/audit`; промпты ролей не
  дублируются в коде.
- Шаги пайплайна привязываются к роли через `agent` id. Review/verify-шаги могут
  использовать `reviewer`/`verifier` без изменения step id, checkpoint и artifact
  формата.
- Переход существующих пайплайнов постепенный: сначала включается обработка
  structured verdicts, затем built-in шаги переводятся на новые роли. До явного
  включения профиля сохраняется прежнее поведение.
- Универсальный config-driven конструктор произвольных пайплайнов в первый этап не
  входит; добавляются готовые stack-шаблоны и точечные привязки ролей.

## 5. Non-goals

- Legacy V1 orchestrator.
- Sandbox/container или гарантия изоляции от злонамеренного агента.
- Самостоятельный выбор model ID агентом по каталогу.
- Peer-to-peer swarm с правкой кода.
- DAG и произвольные joins в stack pipeline.
- Модели в `--from-plan` и `--pipeline auto` на первом этапе.
- Изменение формата существующих run artifacts без миграции.
- Автоматический commit/push без явной команды пользователя.
- Применение `workspace.path` и `budget` агента в этой задаче; `role` используется
  для маршрутизации, а read-only роли закрепляются permission overlay. `reports_to`
  остаётся валидируемой метадатой. Эти ограничения — follow-up.

## 6. Ограничения

- TypeScript, Node.js 20+, OpenCode V2.
- Runtime P1 и P1b должны быть приняты/закоммичены до production team/swarm.
- Новые зависимости не добавляются без отдельного обоснования.
- По умолчанию поведение существующих pipeline и team-run сохраняется.
- Permission policy остаётся предохранителем, а не sandbox.
- Один писатель на worktree; параллельная реализация — через отдельные worktree.

## 7. Данные и состояние

Источники истины:

- SPEC/PLAN и их approval checkpoints;
- run artifacts в `.deus/runs/<runId>/`;
- board для командных задач;
- `deus.json` и frontmatter агентов для model policy;
- structured review/verify verdicts.

Инварианты:

1. Без подтверждённого SPEC и принятого PLAN change-шаг не запускается.
2. Reviewer и verifier не меняют файлы проекта.
3. Один change-шаг пишет только в свой worktree.
4. Явный `--model` перекрывает все profile/step/frontmatter значения.
5. Unknown стоимость не превращается в известный ноль.
6. Abort не создаёт новых commit/merge/accept side effects.
7. Swarm всегда read-only и bounded.
8. Старый конфиг без новых полей даёт прежнее поведение.

## 8. Критерии приёмки

| ID | Критерий | Evidence |
|---|---|---|
| A1 | `stepModels` применяется к нужному шагу | unit tests |
| A2 | `--model` перекрывает `stepModels` | unit test |
| A3 | Frontmatter и run-level fallback сохраняются | unit tests |
| A4 | Невалидная модель/неизвестный step id — отказ до сессии | unit test + session count 0 |
| A5 | Stack pipeline идёт по фазам и умеет ждать SPEC approval | fake executor tests |
| A6 | `changes_requested` возвращает plan/implementation на rework | pipeline tests |
| A7 | Невалидный verdict не считается pass | schema tests |
| A8 | Team task использует свой agent/model | executor/team tests |
| A9 | Team-run применяет custom policy | policy test |
| A10 | Team resume корректно блокирует/повторяет потерянные задачи | team tests |
| A11 | Swarm соблюдает лимиты и не меняет файлы | swarm tests + diff check |
| A12 | Local/default profiles выбирают ожидаемые модели | config/effective session tests |
| A13 | `npm run typecheck` | exit 0 |
| A14 | `npm test` | все тесты зелёные |
| A15 | `npm run v2:smoke` | ok |
| A16 | Controlled stack/team/swarm smoke в temp repo | artifacts + session trace |

## 9. Риски и открытые вопросы

- **Дрейф model policy:** `deus.json`, frontmatter и profile могут противоречить.
  Нужен единый resolver и понятный приоритет.
- **Ложная независимость:** reviewer и implementer на одной модели дают только
  разделение контекста, не другое семейство.
- **Swarm loops:** нужны жёсткие лимиты и repetitive handoff detection.
- **Team file conflicts:** parallel changes допустимы только в разных worktree;
  конфликтующие файлы должны сериализоваться.
- **SPEC approval в non-interactive runner:** нужен checkpoint/resume, а не
  блокирующее ожидание внутри модели.
- **Runtime dependency:** до принятия P1/P1b team/swarm считаются экспериментальными.

Открытых вопросов по целевому поведению нет. Точные поля конфига и схема verdict
будут зафиксированы в PLAN.md после активации SPEC.

## 10. Решения и альтернативы

- **Runner как orchestrator** выбран вместо LLM-orchestrator внутри deus: переходы
  проверяемы и возобновляемы.
- **Отдельный stack pipeline** выбран вместо ручной композиции `--from-plan`.
- **Structured verdicts** нужны, чтобы review/verify влияли на переходы.
- **Bounded read-only swarm** выбран вместо peer-to-peer coding swarm.
- **Model profiles + per-step overrides** выбраны вместо самостоятельного выбора
  модели агентом.

## 11. Активация

SPEC активирован в корне `deus/SPEC.md` после коммита Runtime P1/P1b `6e71206`.
Для задачи создан `PLAN.md`; plan review завершён без `[Critical]`/`[Major]`.
Runtime P1/P1b архивированы со статусом `done` в `tasks/`.

Задача завершена и архивирована в `tasks/2026-11-30-deus-orchestration/`.
Итоговый commit C11: `5221883`; evidence — `code-verification-report.md` и
`c11-smoke/` в этом каталоге.
