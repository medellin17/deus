# PLAN: Deus V2 — role-based orchestration

> Task: 2026-11-29-deus-orchestration
> Status: ready for implementation — plan review passed
> Baseline: `6e71206`
> SPEC: [`SPEC.md`](SPEC.md)
> Дата: 2026-11-29

## 1. Результат и границы

Закрыть FR-1…FR-7 из SPEC:

1. Отдельный `stack` pipeline: `architect → spec approval → planner → reviewer →
   implementer/card → verifier → close`.
2. Машинно-валидируемые verdict и один автоматический rework на review/verify.
3. Единый model resolver: `--model` → `stepModels` → built-in/profile model →
   frontmatter → run-level fallback.
4. Профили `default` и `local`.
5. Team-run: `assignee`, model override, permission policy и resume.
6. Отдельный bounded read-only swarm.
7. Общие роли для stack и существующих пайплайнов без универсального конструктора.

Решение владельца от 2026-11-29: в эту задачу входит только маршрутизация по
`role` и read-only overlay для reviewer/verifier. `workspace.path`, `budget` и
runtime-поведение `reports_to` остаются follow-up.

Не входит: legacy V1, sandbox, DAG/joins, peer-to-peer coding swarm, автоматические
commit/push, модели в `--from-plan`/`auto`, изменение формата старых артефактов
без совместимого расширения.

## 2. Design brief

### 2.1. Seams и владельцы состояния

| Модуль | Interface | Что скрывает | Кто пишет состояние |
|---|---|---|---|
| `src/v2/model.ts` | `resolveStepModel`, `applyModelProfile`, `parseModelRef` | приоритет моделей, профили, валидация ссылок | чистая функция |
| `src/v2/roles.ts` | `rolePermissions`, `assertStackRole` | role id и permission overlay | чистая функция |
| `src/v2/verdict.ts` | `parseVerdict` | JSON extraction и schema validation | чистая функция |
| `src/v2/stack.ts` | `runStack` | state machine, approval, cards, rework, artifacts | единственный писатель `run.json` stack-состояния |
| `src/v2/swarm.ts` | `runSwarm` | handoffs, лимиты, loop detection, report | единственный писатель swarm artifacts |
| `src/v2/team.ts` | существующий `runCodingTeam` | task agent/model/policy/resume | board + team checkpoint |
| `.opencode/agents/*.md` | OpenCode agent definitions | инструкции пяти ролей | пользователь/репозиторий, не runner |

`SessionExecutor` остаётся адаптером к OpenCode. Он не знает про stack/team/swarm
переходы: получает готовый `PipelineStepDef`, prompt, workDir и deadline.

### 2.2. Stack state machine

Состояния:

```text
discover → awaiting_spec → planning → plan_review → implementing → verifying
                                                       ↑              │
                                                       └── rework ────┘
implementing(card N) → verifying(card N) → implementing(card N+1) → … → closing
```

| State | Event | Next | Effect | Guard |
|---|---|---|---|---|
| `discover` | architect success | `awaiting_spec` | сохранить `SPEC.md`, hash, вопросы | SPEC непустой |
| `awaiting_spec` | `--approve-spec --resume` | `planning` | сохранить approval timestamp/hash | пользователь явно подтвердил |
| `planning` | planner success | `plan_review` | сохранить `PLAN.md`, `plan.json`, hash | 1–8 валидных cards |
| `plan_review` | `pass` | `implementing` | зафиксировать accepted PLAN | verdict schema valid |
| `plan_review` | `changes_requested` | `planning` | передать findings planner | plan rework = 0 |
| `plan_review` | повторный `changes_requested` | `blocked` | остановить run | plan rework = 1 |
| `implementing` | gate passed | `verifying` | сохранить diff/gate evidence | карточка изменила worktree |
| `verifying` | `pass` | следующий `implementing`/`closing` | сохранить verdict | card rework = 0 |
| `verifying` | `changes_requested` | `implementing` | передать findings implementer | card rework = 0 |
| `verifying` | повторный `changes_requested` | `blocked` | остановить run | card rework = 1 |
| review/verify | `blocked` | `blocked` | сохранить причину | всегда |
| любое active | abort/error | `interrupted`/`failed` | checkpoint до выхода | без новых commit/merge/accept |
| `closing` | close success | `succeeded` | close report, затем apply | checks не красные |

Запрещённые состояния:

- `implementing` без approved SPEC и accepted PLAN;
- `verifying` без gate evidence;
- rework без сохранённого verdict/findings;
- `succeeded` при незавершённой карточке;
- потерянном/изменённом SPEC/PLAN hash после approval;
- abort, создающий новый commit/merge/accept.

Единственный писатель — `runStack`. CLI лишь передаёт `approveSpec`/`resume` и
печатает результат. Checkpoint сохраняется атомарно после каждой платной попытки,
verdict, approval и смены карточки.

### 2.3. Инварианты

1. Старый конфиг без новых полей даёт прежнее поведение `build/fix/audit` и team.
2. `--model` отключает profile/step/frontmatter overrides для всего run.
3. Неизвестный `stepModels` id и невалидная model reference отклоняются до первой
   сессии выбранного статического pipeline.
4. Reviewer/verifier получают read-only overlay; architect/planner в stack тоже
   read-only, потому что документы пишет runner.
5. Один change-шаг пишет только в stack worktree; approve/merge выполняет CLI
   после `succeeded`.
6. SPEC/PLAN hash проверяется перед implement, verify, close и apply.
7. Невалидный verdict никогда не считается `pass`.
8. Один автоматический rework на plan review и на каждую карточку; gate retry
   остаётся отдельным существующим механизмом.
9. Unknown стоимость остаётся unknown и не превращается в ноль.
10. Swarm не меняет board, git, worktree и файлы проекта; лимиты обязательны.
11. Team resume не мержит уже завершённую задачу повторно.

### 2.4. Контракты данных

#### Model policy

```ts
type ModelProfile = "default" | "local";

interface DeusConfig {
  // существующие поля...
  modelProfile?: ModelProfile;
  stepModels?: Record<string, string>;
  pipelineAgents?: Record<string, string>;
  swarm?: {
    maxHandoffs?: number;
    maxIterations?: number;
    executionTimeoutMs?: number;
    nodeTimeoutMs?: number;
  };
}
```

Приоритет статического шага:

```text
явный --model
→ stepModels[step.id]
→ profile/built-in step model
→ frontmatter агента
→ config/run model
```

`default`:

| Role | Model |
|---|---|
| architect | `opencode-go/deepseek-v4.1-flash#max` |
| planner | `opencode-go/deepseek-v4.1-flash#high` |
| reviewer | `opencode-go/deepseek-v4.1-flash#max` |
| implementer | `opencode-go/deepseek-v4.1-flash#low` |
| verifier | `opencode-go/deepseek-v4.1-flash#high` |

`local`: все пять ролей — `bonsai/bonsai#xhigh`. Для agent id resolver берёт
`registry.role`, а при отсутствии локальной записи распознаёт один из пяти известных
role id.

`StepExecution` получает `model?: string`; artifact и summary печатают фактическую
модель. `stepModels` применяется к статическим `build/fix/audit/direct`; stack
использует profile/built-in model, чтобы не валидировать динамические card id до
первой сессии. `pipelineAgents` — только замена agent id для существующего step id,
не новый pipeline constructor.

#### Verdict

```ts
type Verdict = {
  verdict: "pass" | "changes_requested" | "blocked";
  findings: Array<{
    severity: "critical" | "major" | "minor" | "info";
    file: string;
    line?: number;
    problem: string;
    required_change: string;
  }>;
  evidence: string[];
};
```

Правила:

- принимается JSON object или одиночный fenced JSON block;
- `pass` требует пустой `findings`;
- `changes_requested` требует хотя бы один finding с непустым `required_change`;
- `blocked` требует хотя бы один finding или непустое evidence;
- неизвестные поля допустимы, недостающие/неверные типы — ошибка;
- invalid schema → failed step/phase, никогда не pass.

#### Stack documents

Architect возвращает:

```json
{"status":"ready|needs_input","spec":"# SPEC...","questions":["..."]}
```

Runner сохраняет `spec` в `SPEC.md`. Независимо от `status` run останавливается в
`awaiting_spec`: approve всегда явный. Пользователь может поправить `SPEC.md` в
worktree перед approve.

Planner возвращает:

```json
{"goal":"...","cards":[{"id":"card-id","title":"...","task":"...","checks":["test"]}]}
```

`checks` — имена уже настроенных checks, не произвольные команды. Runner сохраняет
канонический `plan.json` и детерминированно рендерит `PLAN.md`.

#### Stack checkpoint

`run.json` остаётся единым checkpoint. В `RunState` добавляются:

- `status: waiting | blocked` для stack;
- необязательный `stack` с `phase`, SPEC/PLAN hash, `currentCard`, `plan`, counters
  rework и approval metadata;
- все исполнения остаются в `state.steps`; duplicate состояния не создаётся.

Старые pipeline checkpoints без `stack` читаются как раньше.

#### Team task

`board_tasks` schema v5 добавляет `model TEXT`. CLI: `--board-model <ref>`.
Приоритет task model:

```text
явный --model → task.model → profile(role) → frontmatter → run-level model
```

Без `assignee`/`model` и без profile поведение прежнее. `--policy` становится
совместим с `--team-run` и передаётся в `SessionExecutor`.

#### Swarm

Логический handoff, без общего чата:

```json
{"action":"continue|handoff|final","to":"agent-id","report":"...","evidence":["..."]}
```

`handoff` требует `to` из allowlist; `continue` повторяет текущего агента с новым
контекстом; `final` завершает swarm. Финальный отчёт имеет схему:

```ts
type SwarmReport = {
  summary: string;
  findings: Array<{ severity: "critical" | "major" | "minor" | "info"; problem: string; recommendation: string }>;
  evidence: string[];
  openQuestions: string[];
};
```

Повтор одного и того же oriented edge `from→to` останавливает swarm; общие лимиты
остаются второй линией защиты.

Дефолты лимитов: `maxHandoffs=3`, `maxIterations=8`,
`executionTimeoutMs=900000`, `nodeTimeoutMs=120000`. Невалидные или нулевые
значения отклоняются до первой сессии.

### 2.5. Альтернативы

- **Отдельный `stack.ts` выбран** вместо расширения линейного `runPipeline`:
  approval/rework/card loop плохо выражаются массивом шагов, а отдельный модуль
  сохраняет старый runner неизменным.
- **Runner пишет SPEC/PLAN** вместо scoped write permissions агентам: меньше
  неоднозначности в permission overlay и один source of truth. Цена — агент
  возвращает структурированный документ, а не редактирует файл напрямую.
- **Логический swarm handoff** вместо peer-to-peer session bus: проще, bounded и
  проверяемо. Настоящий P2P остаётся non-goal.
- **`pipelineAgents` opt-in** вместо немедленной замены `build` на `reviewer`:
  старые пайплайны не меняют поведение без явного включения.
- **Не применяем `workspace/budget` сейчас**: SPEC acceptance не требует, а
  `session.create` не принимает `maxSteps`; попытка имитировать лимит была бы
  ложной гарантией.

### 2.6. Бюджет сложности

- Не добавляем generic pipeline engine, DAG, event bus, новый кэш или зависимости.
- `model.ts`, `roles.ts`, `verdict.ts` оправданы минимум двумя реальными
  потребителями: pipeline/team/swarm и reviewer/verifier.
- `stack.ts` — глубокий модуль с одним public `runStack`; переходы не
  распыляются по CLI.
- `swarm.ts` не переиспользует `team.ts`: разные инварианты и побочные эффекты.
- Новые функции держим около 40 строк; состояние — enum/union, не набор булевых
  флагов.

## 3. Карточки реализации

### C0. Единая model policy

**Статус:** done, 2026-11-29. Evidence: typecheck, 527/527 tests, `v2:smoke ok`.

**Зачем.** Сейчас `modelFor` зависит только от agent id, а `stepModels` не
реализован.

**Что.** Resolver из §2.4, профили, валидация до сессии, фактическая модель в
evidence. Старое поведение без новых полей сохраняется.

**Как.**
1. Создать `src/v2/model.ts`, перенести туда `parseModelRef`/model regex; оставить
   re-export в `client.ts` для совместимости.
2. Добавить `PipelineStepDef.model?: string`; профили применяются к копии steps,
   глобальный `PIPELINES` не мутируется.
3. Расширить `DeusConfig` и `loadConfig`: `modelProfile`, `stepModels`.
4. Изменить `SessionExecutor.modelFor` на callback от `PipelineStepDef`; добавить
   `model` в `StepExecution`.
5. Подключить resolver в pipeline CLI и stack/team/swarm call sites.
6. Preflight всех effective models, включая `stepModels` и profile overrides, до
   первой сессии; оба существующих preflight места в CLI используют один список.

**Альтернативы.** Оставить agent-only callback и добавить второй step callback —
двойной источник истины; отклонено.

**Зависимости и деградация.** Нет внешних зависимостей. Неизвестная цена при
`maxCost` — hard fail до сессии. Без cap resolver работает, стоимость может быть
unknown. Откат — revert карточки; формат checkpoint дополнен необязательным полем.

**Как проверить.**
- `src/__tests__/v2/model.test.ts`: матрица приоритета, оба профиля, invalid refs.
- `config.test.ts`: новые поля, старый config неизменён.
- `executor.test.ts`: session.create получает expected model; artifact содержит model.
- A1–A4, A12: unit tests; unknown step id → session count 0.

### C1. Пять ролей и permission overlay

**Статус:** done, 2026-11-29. Evidence: typecheck, 532/532 tests, `v2:smoke ok`.

**Зачем.** Stack не должен гадать, какой агент отвечает за фазу.

**Что.** Появляются `architect`, `planner`, `reviewer`, `implementer`, `verifier`.
Reviewer/verifier всегда read-only. Старые `build/fix/audit` продолжают использовать
прежние агенты.

**Как.**
1. Добавить пять `.opencode/agents/*.md` с `mode: all`, адаптировав инструкции
   `gemini-skills`; не дублировать prompt тексты в TypeScript.
2. Создать `src/v2/roles.ts` с role ids, `rolePermissions`, `assertStackRole`.
3. Stack preflight проверяет agent id по live `agent.list`; если агент есть в
   локальном registry, дополнительно проверяется его `role`. Известные stack role
   id работают и через глобальные agent definitions, поэтому target project не
   обязан содержать локальные копии.
4. Architect/planner stack-шаги read-only; документы пишет runner. Implementer/close
   получают обычный overlay. Reviewer/verifier — `READ_ONLY_RULES`.

**Альтернативы.** Полагаться только на frontmatter agent permissions — недостаточно,
потому что custom policy/сервер могут изменить поведение; overlay остаётся явным.

**Зависимости и деградация.** Зависит от C0 только для model metadata. Отсутствующая
role definition/неверная role — hard fail с именем агента. `workspace/budget` не
применяются согласно решению владельца.

**Как проверить.**
- `registry.test.ts`: role metadata и missing/unknown role.
- `roles.test.ts`: reviewer/verifier запрещают edit/shell/subagent; implementer нет.
- `stack.test.ts`: неверная роль → 0 executor calls.

### C2. Structured verdict parser

**Статус:** done, 2026-11-29. Evidence: typecheck, 538/538 tests.

**Зачем.** Текстовый «approve» не должен управлять переходами.

**Что.** Контракт §2.4, fail-closed parsing, normalized findings для rework.

**Как.**
1. Создать `src/v2/verdict.ts`: JSON extraction, schema validation, formatting.
2. Не менять старые review prompts до явного `pipelineAgents` opt-in.
3. Использовать parser в stack plan review и card verify.

**Альтернативы.** Regex по markdown verdict — хрупко и не валидирует findings;
отклонено.

**Зависимости и деградация.** Нет внешних зависимостей. Invalid output сохраняется
в artifact как failed, run не продолжает change.

**Как проверить.**
- `verdict.test.ts`: pass/changes/blocked, fenced JSON, missing fields, wrong types,
  pass с findings, changes без required_change.
- A7: invalid verdict не pass.

### C3. Stack checkpoint, discover и SPEC approval

**Статус:** done, 2026-11-29. Evidence: typecheck, 557/557 tests, `v2:smoke ok`.
Approval сохраняет фазу `planning`; её выполнение начинается в C4.

**Зачем.** Нужен возобновляемый процесс, который не пишет код до явного approve.

**Что.** `runStack` skeleton, `run.json` stack metadata, architect phase,
`awaiting_spec`, `--approve-spec --resume`.

**Как.**
1. Расширить `RunState`/`StepExecution` совместимыми полями из §2.4.
2. Создать `src/v2/stack.ts` с discriminated phase state и atomic checkpoint.
3. Реализовать architect prompt/parser, сохранение `SPEC.md`, вопросов и hash.
4. Добавить CLI `--pipeline stack`, `--approve-spec`; exit code 2 для waiting.
   Stack использует существующий project lock на время прогона/approval resume.
5. Resume повторяет только незавершённую фазу; approve пересчитывает hash текущего
   `SPEC.md`.

**Альтернативы.** Блокировать prompt внутри агента до ответа пользователя — плохо
для non-interactive/resume; отклонено.

**Зависимости и деградация.** Зависит от C0–C2. Нет SPEC/approval → implement не
стартует. Abort сохраняет interrupted checkpoint. Откат не требует DB migration.

**Как проверить.**
- `stack.test.ts`: discover → waiting, 0 planner calls; approve → planning; resume
  не повторяет architect; изменённый SPEC до approve получает новый hash.
- `cli-stack.test.ts`: waiting exit 2 и печатает команду resume.

### C4. Planner, plan review и один rework

**Статус:** done, 2026-11-29. Evidence: typecheck, 572/572 tests, `v2:smoke ok`.
Reviewer `pass` переводит в `implementing`; выполнение карточек начинается в C5.

**Зачем.** План должен быть проверен до реализации.

**Что.** StackPlan schema, `PLAN.md`, reviewer verdict, один planner rework.

**Как.**
1. Реализовать planner prompt/parser и deterministic `PLAN.md` renderer.
2. Сохранять `plan.json`, plan hash и reviewer artifact.
3. `pass` → implementing; `changes_requested` → planner с findings; повтор → blocked.
4. Перед implement проверять plan hash.

**Альтернативы.** Планировать по одному шагу на лету — теряет review до кода;
отклонено.

**Зависимости и деградация.** Зависит от C3. Invalid plan/verdict → failed, change
не стартует. Rework counter хранится в checkpoint, не в prompt.

**Как проверить.**
- `stack.test.ts`: pass transition; changes → planner → review; второй changes →
  blocked; invalid JSON → failed; plan hash mismatch → fail before implement.
- A5–A7.

### C5. Карточки implement → gate → verify, close

**Статус:** done, 2026-11-29. Evidence: typecheck, 584/584 tests, `v2:smoke ok`.
Controlled live stack smoke остаётся A16/C11.

**Зачем.** Основной цикл реализации и независимая приёмка.

**Что.** Одна карточка за implement, существующий gate, verifier, один rework,
close и итоговый evidence.

**Как.**
1. Для карточки формировать implement step с approved SPEC/PLAN/card context и
   сохранять pre-card fingerprint; `requireChanges` сравнивается с этим snapshot,
   а не с общими изменениями от runner-owned SPEC/PLAN.
2. После implement запускать существующий `runGate`/baseline; сохранять diff/gate.
3. Verifier получает SPEC, PLAN, diff, gate и verdict contract.
4. `changes_requested` → implementer с findings один раз; повтор → blocked.
5. После последней карточки close prompt обновляет docs/invariants; runner пишет
   close report. Successful stack возвращается в CLI для существующего `applyRun`.

**Альтернативы.** Не делать gate до verifier — verifier получит непроверенный diff;
отклонено. Требовать обязательный diff в close — ложный fail, если docs уже
актуальны; close report пишет runner.

**Зависимости и деградация.** Зависит от C4. Gate retry сохраняется как отдельный
механизм. Abort не вызывает apply/commit/merge. Unknown cost действует по Runtime P1.

**Как проверить.**
- `stack.test.ts`: card order, gate before verify, pass → next card, changes → one
  rework, blocked, close после последней карточки, no apply до succeeded; idle
  implementer не проходит `requireChanges` только из-за уже созданных SPEC/PLAN.
- Artifact test: model, verdict, findings, gate, diff evidence.
- A5–A7, A16 (вместе с C11).

### C6. Stack CLI, artifacts и apply integration

**Статус:** done, 2026-11-29. Evidence: typecheck, 592/592 tests, `v2:smoke ok`;
контролируемые stack-циклы Hy4 Free и DeepSeek V4.1 Flash `high` прошли end-to-end
(approval → plan review → card → gate → verify → close → merge). HungerG исключён
пользователем; team/swarm smoke остаётся C11.

**Зачем.** Пользователь должен управлять approval/resume и видеть доказательства.

**Что.** Понятные флаги, progress, exit codes, `run.md`, безопасный apply.

**Как.**
1. Добавить help/options и маршрутизацию stack в `cli.ts`.
2. Печатать waiting/blocked/succeeded и точную resume-команду.
3. Расширить summary stack-фазой, SPEC/PLAN hash, текущей карточкой и verdict.
4. Вызывать `applyRun` только для succeeded; waiting/blocked/interrupted → без apply.
5. Обновить `src/v2/README.md` и `ARCHITECTURE.md`.

**Альтернативы.** Скрыть stack за `auto` — смешает два разных контракта; отклонено.

**Зависимости и деградация.** Зависит от C3–C5. Apply использует уже существующие
abort/rollback инварианты. Откат — отключить новый CLI entry, старые pipelines не
затронуты.

**Как проверить.**
- `cli-stack.test.ts`: help, waiting/succeeded exit codes, resume/approve validation.
- `pipeline.test.ts`/новый artifact test: старые summaries читаются.
- A5, A16.

### C7. Team task agent/model и policy

**Статус:** done, 2026-11-29. Schema v5 `board_tasks.model`, `--board-model`,
assignee → agent, приоритет `--model` → task model → agent model → run model,
`--policy` в team-run, preflight эффективных моделей до сессии. 607 тестов,
typecheck 0. Evidence: `.context/code-verification-report.md`.

**Зачем.** Сейчас team-run игнорирует `assignee`, task model и custom policy.

**Что.** Schema v5 `model`, `--board-model`, per-task resolver, policy в team.

**Как.**
1. Атомарно добавить `board_tasks.model` в schema v5; старые строки → NULL.
2. Расширить `BoardTask`/`CreateTaskInput`, CLI add и вывод board.
3. В `runTask` выбирать `task.assignee ?? --agent`; assignee проверять по live
   `agent.list` до первого task session.
4. Построить task model map и передать step-aware `modelFor` в `SessionExecutor`;
   добавить `modelExplicit` в team options, чтобы явный `--model` отключал overrides.
5. Добавить `policy?: PermissionPolicy` в `CodingTeamOptions`; разрешить
   `--team-run --policy` и `config.policy`, загружать policy в CLI и передавать в runner.
6. Preflight effective task/agent models при `maxCost`.

**Альтернативы.** Хранить model override в artifacts — теряет типизированный фильтр
и migration; отклонено.

**Зависимости и деградация.** Зависит от C0. Migration additive, идемпотентна;
read-only old DB не мигрируется. Невалидный model ref/unknown assignee → до сессии.
Откат кода возможен; DB downgrade не автоматический.

**Как проверить.**
- `store`/`board.test.ts`: v4 → v5, NULL old rows, round-trip model.
- `team.test.ts`: assignee/model used, fallback preserved, explicit run model wins,
  policy reaches executor.
- `cli-team.test.ts`: `--board-model`, `--policy`, effective model preflight.
- A8–A9, A12.

### C8. Team resume и безопасный retry

**Статус:** done, 2026-11-29. `--team-run --resume <runId>` переиспользует run id и
`.deus/runs/<runId>/team.json`; recovery покрывает только свои runner-owned `running`,
`done` не повторяется, retry после `blocked` берёт diff прошлой ветки из git.
Evidence: `.context/code-verification-report.md`.

**Зачем.** После crash runner-owned `running` задачи не должны зависать или
повторно мержиться.

**Что.** `--team-run --resume <runId>`, reuse run id, recovery и явный retry.

**Как.**
1. Разрешить `--resume` с `--team-run`; валидировать run id и team.
2. Добавить `.deus/runs/<runId>/team.json` с teamId, model, checks, task ids и
   terminal summary; board остаётся source of truth для task status.
3. На resume использовать сохранённый run id и существующий `recoverRunningTasks`.
4. Не повторять accept/merge для `done`; retry создаёт новую попытку и читает diff
   предыдущей ветки.
5. Печатать resume-команду и recovery reasons.

**Альтернативы.** Новый run id при resume — ломает связь с worktree/branch и
затрудняет audit; отклонено.

**Зависимости и деградация.** Зависит от C7. Lock/CAS/serialized merge сохраняются.
Если checkpoint отсутствует, но run id валиден — resume работает по board с
предупреждением. Abort не принимает новые merge.

**Как проверить.**
- `team.test.ts`: stale running → blocked; resume тем же run id; done task не
  повторяется; retry после blocked использует новую attempt; already-merged branch
  не мержится заново.
- `cli-team.test.ts`: resume validation и run id reuse.
- A10.

### C9. Bounded read-only swarm

**Статус:** done, 2026-11-29. `--swarm` с allowlist, `continue/handoff/final`,
лимитами, loop detection, partial/final `swarm.json`/`swarm.md` и git fingerprint;
board/worktree/git не трогаются. Controlled smoke на Hy4 Free: 1 узел, `final`,
exit 0, дерево unchanged. Evidence: `.context/code-verification-report.md`.

**Зачем.** Нужно исследовать конкурирующие гипотезы без coding swarm и циклов.

**Что.** Отдельный `runSwarm`, allowlist, handoffs, лимиты, structured report.

**Как.**
1. Добавить `swarm` config и CLI `--swarm`, `--swarm-agents`, лимиты.
2. Создать `src/v2/swarm.ts`: общий context, session per node, read-only overlay,
   deadline, cost aggregation; preflight effective models allowlist при `maxCost`.
3. Валидировать `continue/handoff/final`; allowlist и repetitive edge detection.
4. Сохранять partial/final report и session trace; не открывать board на запись.
5. Fingerprint git status/diff до и после; изменение → failed с warning.

**Альтернативы.** Использовать `team.ts` с read-only флагом — смешает board/merge
инварианты; отклонено.

**Зависимости и деградация.** Зависит от C0–C2. Неизвестная модель с cap — hard fail.
Любой лимит без final → failed с partial report, не success. Abort прерывает активную
сессию и сохраняет evidence.

**Как проверить.**
- `swarm.test.ts`: allowlist, handoff, final, maxHandoffs/maxIterations/node/global
  timeout, repeated edge, invalid action, unknown cost, no file/board changes.
- `cli-swarm.test.ts`: flags/config/defaults.
- A11–A12, A16.

### C10. Совместимость текущих пайплайнов и документация

**Статус:** done, 2026-11-29. `deus.json.pipelineAgents` с валидацией step id и live
`agent.list`; mapping применяется после `getPipeline` и до model resolver; built-ins
не переключены. 663 теста, typecheck 0; живой build-прогон на Hy4 Free: `review`
выполнил `reviewer`, `plan`/`implement` остались прежними; live-отказ на `ghost` — до
worktree, ветки и сессии. Evidence: `.context/code-verification-report.md`.

**Зачем.** Роли должны быть доступны старым `build/fix/audit`, но без неожиданной
смены поведения.

**Что.** Opt-in `pipelineAgents`, общие role definitions, docs delta.

**Как.**
1. Добавить `deus.json.pipelineAgents` и валидацию: только существующие step ids
   выбранного static pipeline, agent id непустой; для `auto`/`from-plan` mapping
   отклоняется, а не игнорируется.
2. Применять mapping после `getPipeline`, до model resolver и первой сессии;
   mapped agent проверять по live `agent.list`.
3. Не переводить built-ins на reviewer/verifier автоматически; structured verdict
   управляет stack, а старые review шаги остаются advisory до отдельного включения.
4. Обновить `src/v2/README.md`, `ARCHITECTURE.md`, `SYSTEM_INVARIANTS.md`,
   `.context/next-steps-deus.md`, workspace `Project-Systems/INDEX.md`.

**Альтернативы.** Сразу хардкодить reviewer/verifier в built-ins — ломает backward
compatibility и вводит verdict без transition contract; отклонено.

**Зависимости и деградация.** Зависит от C0–C6. Unknown step id → до первой сессии.
Отсутствующий mapping → прежний pipeline. Откат — удалить поле конфига.

**Как проверить.**
- `config.test.ts`/`cli-team.test.ts` или новый `cli-pipeline.test.ts`: mapping,
  unknown step id, old config unchanged.
- Regression: существующие pipeline/team tests остаются зелёными.
- FR-7 и docs delta.

### C11. Полная верификация и controlled smoke

**Статус:** done, 2026-11-30. A13–A16 подтверждены: typecheck 0, 663/663 тестов,
`v2:smoke` на Hy4 Free и DeepSeek V4.1 Flash `high`, controlled stack/team/swarm
в temp git-репозиториях, artifacts и 13 session traces. Evidence:
`.context/code-verification-report.md`, `.context/c11-smoke/`.

**Зачем.** Нельзя объявлять orchestration готовой по unit-тестам одного модуля.

**Что.** Сквозная проверка stack/team/swarm и evidence.

**Как.**
1. `npm run typecheck`.
2. `npm test -- --test-reporter=dot`.
3. `npm run v2:smoke`.
4. `git diff --check`.
5. В temp git repo выполнить controlled stack с approve/resume, team с
   assignee/model/policy и swarm с handoff/limit; для live прогонов использовать
   явно одобренные модели `opencode-go/hy4-flash-free#high` и
   `opencode-go/deepseek-v4.1-flash#high`; HungerG исключён пользователем.
   Собрать artifacts/session trace.
6. Записать `.context/code-verification-report.md` с командами, exit codes и
   ограничениями live smoke.

**Альтернативы.** Ограничиться mocks — не проверит CLI, artifacts, permissions и
resume; отклонено.

**Зависимости и деградация.** Зависит от C0–C10. Если live service недоступен,
controlled smoke помечается blocked, а задача не закрывается как verified.

**Как проверить.**
- A13–A16; отчёт содержит реальный вывод, не «должно работать».
- Ни один новый тест не пропущен; legacy 510+ тестов зелёные.

## 4. Порядок и гейты

```text
C0 → C1 → C2 → C3 → C4 → C5 → C6
                └→ C7 → C8
C0 + C1 + C2 → C9
C6 + C8 + C9 → C10 → C11
```

После каждой карточки:

- отметить карточку выполненной в этом PLAN;
- запустить указанные точечные тесты и `npm run typecheck`;
- не переходить к следующей при красной проверке;
- не делать commit/push без явной команды.

Перед C0 требуется plan review без `[Critical]`/`[Major]`. Субагенты в этой задаче
не используются; review выполняется вручную по `plan-reviewer` и фиксируется в
`.context/plan-review-report.md`.

## 5. Traceability

| FR | Карточки | Acceptance |
|---|---|---|
| FR-1 stack | C3–C6 | A5, A16 |
| FR-2 verdicts | C2, C4, C5 | A6–A7 |
| FR-3 model routing | C0, C7 | A1–A4, A8 |
| FR-4 profiles | C0, C7, C9 | A12 |
| FR-5 teams | C7–C8 | A8–A10 |
| FR-6 swarm | C9 | A11, A16 |
| FR-7 shared roles | C1, C10 | regression + A16 |
| Runtime quality | C0–C11 | A13–A15 |

## 6. Rollout и rollback

- Все новые CLI/config поля opt-in; `stack` и `swarm` запускаются явно.
- Schema v5 additive; automatic backup/downgrade не делается.
- Старые checkpoints читаются без новых полей.
- Ошибка model/role/step mapping обнаруживается до первой сессии.
- Apply/merge остаётся после успешного stack/team gate и не выполняется при
  waiting/blocked/interrupted.
- Откат отдельной карточки — revert её diff; данные board не удаляются.

## 7. Follow-up

- `workspace.path` и `budget.maxCost/maxSteps` агента.
- Runtime-поведение `reports_to`.
- Автоматический перевод built-in review/verify на structured verdict transitions.
- `stepModels` для динамических stack card id.
- Pruning/pagination и followUp polling optimization.
- Автоматические migration backups.
