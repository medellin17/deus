# PLAN: conductor-режим в deus V2

> Task: 2026-12-20-conductor-mode
> Status: active
> SPEC: [SPEC.md](SPEC.md) (ARCH-2, active — confirmed 2026-12-20)
> Входы: [DESIGN-CONDUCTOR-MODE.md](DESIGN-CONDUCTOR-MODE.md),
> [RESEARCH-CONDUCTOR-OPENCODE.md](RESEARCH-CONDUCTOR-OPENCODE.md),
> spike 2026-12-20 (`.context/conductor-spike/VERDICT.md`, `handler.jsonl`).
> Ревизия: раунд доработки 1/1 по `.context/plan-review-report.md` (VERDICT fail,
> ARCHITECTURE needs-work: 0 Critical, 4 Major, 15 Minor).

## Подтверждённые факты и границы

- **Тул-поверхность видна всем сессиям каталога** (spike #3, ОПРОВЕРГНУТО; `.context/conductor-spike/VERDICT.md:13`, `handler.jsonl:8`). Единственный рубеж — handler, авторизующий по `ctx.sessionID` (spike #4, ПОДТВЕРЖДЕНО). Это инвариант, а не деталь.
- **Handler получает реальный `sessionID`** вызывающей сессии (`mcp.d.ts:21-24`; spike #2).
- **Аргументы MCP-клиент не валидирует** (`mcp.d.ts:17`: «Arguments are not validated here») — всё валидирует handler.
- **MCP-сервер не обещает последовательных вызовов handler'ов** — в `mcp.d.ts` гарантии нет, spike параллельность не проверял (ГИПОТЕЗА). Поэтому сериализация состояния обязательна (M1).
- **Version skew:** клиент deus `@opencode/client` 2.3.2, живой сервер 2.6.6 (`.context/conductor-spike/VERDICT.md:25`); типы в репозитории 2.3.2. Опираться на конкретику 2.6.6 нельзя.
- **Цена:** `subq/subq-savant-1.4` отсутствует в `MODEL_PRICES` (`src/v2/pricing.ts:10-24`; VERDICT:27) → с `--max-cost` preflight отвергнет модель дирижёра. Цену не выдумываем.
- **Один писатель на дерево:** параллельные change-дети в одном worktree запрещены (SPEC §6).
- **`accept` из агентской поверхности не существует** (SPEC §6, A5).

## Решения плана (то, что SPEC оставляет PLAN)

Имя режима и флага в первой версии остаётся условным из SPEC: режим `--conduct`, автономность `--autonomy strict|balanced|auto`, ответ человеку `--answer <text> --run <runId>`.

- `--run <id>` принимается как алиас существующего `--resume <id>` (одно и то же поле; оба одновременно с разными значениями — ошибка CLI). Это нужно только чтобы буквальная команда A6 `deus --answer "..." --run <id>` работала; новых семантик у флага нет.
- Модель дирижёра по умолчанию: `subq/subq-savant-1.4#max` (`CONDUCT_DEFAULT_MODEL`), ниже приоритета `--model` и `deus.json.model`. С `--max-cost` и этой моделью прогон честно падает на preflight с понятным сообщением (A8), пока цену не добавят люди.
- Состояние прогона: `RunState.conductor` в существующем `run.json` (`RunState` — `src/v2/types.ts:139`), единственный писатель — раннер через `saveRunState` (`src/v2/pipeline.ts:128`).
- Все платные ходы (дирижёр, дети) дописываются как `StepExecution` в `RunState.steps`: дирижёрский ход — `stepId: "conductor"`, ход ребёнка — `stepId: <child.id>` (например `child-1`), чтобы `executionRef = <runId>/<child.id>` резолвился `resolveTaskSession` (`src/v2/sessions.ts:648`, ищет по `stepId`). Так агрегация стоимости и resume остаются в одном месте (`totalCost` `pipeline.ts:206`, `isRunCostKnown` `pipeline.ts:216`).
- Доска: на прогон создаётся команда `conduct-<runId>` и «карточка прогона»; каждый ребёнок — карточка в ней. Финальная заметка прогона пишется в карточку прогона.
- Точные схемы аргументов тулов — таблица в `## Architecture`.

## Architecture (ARCH-2)

### Survey/fit существующего проекта (факты `path:line`)

- **Единственный писатель состояния.** `saveRunState` (`src/v2/pipeline.ts:128`) + `persistRunState` (`:140`); team-чекпоинт — `writeTeamRecord` (`src/v2/team-state.ts:278`). Новый режим обязан писаться тем же путём, а не своим файлом-дублем.
- **Замок проекта.** `RunKind = "team" | "pipeline" | "swarm" | "fanout" | "prune"` (`src/v2/lock.ts:17`), `acquireProjectLock` (`:395`), вид берётся при захвате (`src/v2/cli.ts:3147`).
- **Сессии.** Единственное `session.create` в `src/v2` — `SessionExecutor` (`src/v2/executor.ts:113`, вызов `:211`); возобновляемая доставка в живую сессию — `followUp` (`src/v2/sessions.ts:337`, `delivery: "queue"` на `:389`), `messageTask` (`:883`). Стабильный id сообщения даёт идемпотентность доставки (`sessions.ts:32`).
- **Permission.** Поллинг и ответ политикой — `executor.ts:227-288`; чистое решение — `decidePermission` (`src/v2/permissions.ts:105`). В `followUp` permission не отвечаются (это делает executor).
- **Стоимость.** `resolveCost` (`src/v2/pricing.ts:99`), `preflightCostCap` (`:61`), `totalCost`/`isRunCostKnown` (`pipeline.ts:206,216`).
- **Waiting / exit 2.** `stackExitCode` (`src/v2/cli.ts:1145`), `pipelineExitCode` (`:1151`), `missionResumeCommand` (`:1157`), `stackResumeCommand` (`:1167`); семантика — `src/v2/docs/pipelines.md:353-358`.
- **Worktree и порядок.** `prepareWorkdir` (`src/v2/worktree.ts:81`), вызов после замка и до первой сессии (`cli.ts:3147-3171`).
- **Apply/финал.** `applyRun` в `cli.ts:3322-3367`; `mergePending` `:3392`; финальный gate команды после merge — `team.ts:3595-3682` (`finalGateDecision`, `verdictOf`, `writeFinalGateReport` из `final-gate.ts:28,62,150`).
- **Доска.** `Board` (`src/v2/board.ts:148`), `openBoard` (`:1470`); статусы задач `BoardStatus` (`:14`), приёмка `accept` (`:181`), заметки `addMessage`/`addHumanMessage` (`:208,213`), `closeTeam` требует терминальных задач (`:457`).
- **Агенты.** `loadAgents` (`src/v2/agents.ts:110`), `AGENTS_DIR` (`src/v2/registry.ts:9`), образец резолва ролей `resolveStackAgents` (`src/v2/roles.ts:48`).
- **Gate.** `runGate` (`src/v2/gate.ts:80`), `applyBaseline` (`:237`).
- **MCP-поверхность.** `connectClientMcp` (`@opencode/client` `dist/mcp.d.ts:44`), ctx `sessionID` (`:21-24`), имя инструмента `<name>_<tool>` (`:4`).

### Границы и контракт

Новые модули (3, каждый с реальным потребителем):

| Модуль | Ответственность | Почему не pass-through |
|---|---|---|
| `src/v2/conduct.ts` | Фазовая машина прогона, waiting/answer/resume, доска прогона, мьютекс состояния, цикл ходов дирижёра, финализация | Владеет переходами и чекпоинтом; удаление оставило бы режим без состояния |
| `src/v2/conduct-tools.ts` | Контракт тул-поверхности: JSON-схемы, авторизация `sessionID`, валидация аргументов, handlers, интерфейс `ConductDeps` | Единственная граница доверия LLM→раннер; каждый handler вызывается MCP-сервером |
| `src/v2/session-watch.ts` | Наблюдение за сессией: ответ на permission по политике и ожидание завершения хода | Два реальных потребителя: `executor.ts` (рефакторинг ответа на permission) и conduct (wait + ходы дирижёра/детей) |

Переиспользуем: `RunState`/`saveRunState`, `acquireProjectLock`, `prepareWorkdir`, `followUp` и его turn-helpers (`findBoundary`/`answerAfter`/`terminalFailure` — экспортируются, не копируются), `decidePermission`, `runGate`/`applyBaseline`, `Board`, `loadAgents`, `MODEL_REF`/`parseModelRef`, `LEAD_DENY_RULES` (`src/v2/lead.ts:21`) как no-file-access overlay дирижёра, `connectClientMcp`, `final-gate.ts`.

Совместимость: новые поля `RunState.conductor` и `RunKind "conduct"` аддитивны; старые `run.json` без поля читаются как прежде (`loadRunState` проверяет только `version`/`workDir`/`pipeline`, `pipeline.ts:104-126`). Новых зависимостей нет.

**Направление зависимостей (без runtime-циклов):**

```
conduct.ts  ──►  conduct-tools.ts  ──►  session-watch.ts  ──►  sessions.ts / executor.ts
(цикл, фазы)     (граница доверия,        (наблюдение сессии)     (существующие)
                  ConductDeps здесь)
```

`conduct-tools.ts` не импортирует `conduct.ts`: все обратные вызовы описаны интерфейсом `ConductDeps` в `conduct-tools.ts`. `session-watch.ts` не импортирует conduct. Циклов нет; проверка — `grep` импортов в ревью (manual review), плюс `npm run typecheck`.

### Контракт тул-поверхности (точные схемы)

MCP-имя сервера `deus-conductor`, инструменты видны модели как `deus-conductor_<tool>`. Все handler'ы первым делом проверяют `ctx.sessionID === conductor.sessionID`; чужой вызов → `isError: true`, событие `refused` в журнал, без изменения состояния.

| Tool | Аргументы (валидирует handler) | Действие | Отказ (isError) |
|---|---|---|---|
| `spawn` | `title: string(1..200)`, `goal: string(1..8000)`, `done_when?: string(≤2000)`, `agent: string` (живой список), `model?: string` (`MODEL_REF`), `mode?: "read" \| "change"` (default `read`) | карточка на доске → intent в состоянии → claim/start → дочерняя сессия с overlay роли → первый промпт очередью; события `start`/`end` до и после | чужая сессия; неизвестный агент; directory сессии (workspace агента) вне worktree после `realpath`; change-ребёнок при read-only workspace; > лимитов детей; второй не-терминальный change-ребёнок; бюджет/цена |
| `send` | `child: string`, `text: string(1..8000)` | под замком: переход change-ребёнка `idle → running` (с guard'ом), затем `followUp` очередью; запомнить `promptId`; заметка на доске | чужая сессия; ребёнок не существует/терминален/lost; второй change-ребёнок running/gating; прогон в waiting |
| `wait` | `child: string`, `timeout_ms?: int(1000..600000)` (default 120000) | ждать завершения текущего хода ребёнка, отвечая на его permission по политике; вернуть статус и хвост ответа; таймаут не ошибка, а `still running` | чужая сессия; ребёнка нет; прогон в waiting |
| `observe` | `child?: string` | вернуть срез: фаза, автономность, waiting, дети (id/status/agent/board/gate), бюджет, текст `PLAN.md` (обрезан), путь `SPEC.md` | чужая сессия |
| `result` | `child: string` | если ребёнок `idle`: под замком `idle → gating` (guard: нет другого не-терминального change-ребёнка), gate один раз на fingerprint дерева, `applyBaseline`, board submit; `accept` только если gate passed; вернуть артефакт + evidence | чужая сессия; ребёнок running/gating или ещё в гонке; другой не-терминальный change-ребёнок; контракт подменён |
| `cancel` | `child: string`, `reason: string(1..500)` | `session.interrupt` с cleanup-бюджетом, карточка → cancelled/blocked, статус ребёнка | чужая сессия; ребёнок терминален |
| `needs_person` | `question: string(1..2000)`, `class: 1\|2\|3`, `options?: string[]` (≤5, по ≤200) | по таблице автономности: waiting-снимок и остановка, либо `continue` с указанием решить самому; событие с решением | чужая сессия; есть running/gating-ребёнок; невалидный class |
| `plan_update` | `markdown: string(1..100000)`, `mode?: "append" \| "replace"` (default `append`), `reason: string(1..500)` | атомарная запись только `PLAN.md` внутри worktree; обновить hash PLAN; события с hash до/после | чужая сессия; путь вне worktree/симлинк наружу; превышен размер; прогон в waiting |

`accept` и `steer` в списке отсутствуют по построению (A5, SPEC §7). Тест списка имён тулов это фиксирует.

### Конкурентность и один писатель (M1)

- `conduct.ts` владеет единым async-мьютексом состояния `withConductLock` (promise-chain, образец `mergeLock` `team.ts:3036-3044`). Он сериализует **check-then-act** всех mutating handler'ов (`spawn`, `send`, `result`, `cancel`, `needs_person`, `plan_update`) и финализации. `observe` и `wait` не держат замок на время ожидания.
- Длинные операции (ход ребёнка, gate) не держат мьютекс: под замком делается переход статуса (`running`/`gating`), поднимается `child.generation` и пишется чекпоинт; замок отпускается, а по завершении берётся снова для записи результата.
- Guard «один change-ребёнок» читает состояние под замком в `spawn`, `send` (перед постановкой в очередь) и `result` (перед gate). Для новой change-операции блокируется **любой другой не-терминальный** change-ребёнок: `starting`, `running`, `idle`, `gating`. `starting` включён намеренно: карточка, сессия и первый промпт создаются вне замка, и второй spawn иначе прошёл бы. Терминальность для guard'а = `done | failed | cancelled | lost`: idle-ребёнок сначала закрывается `result` или отменяется `cancel`, и только потом стартует следующий change-ребёнок.
- Результат долгой операции применяется только при неизменном `child.generation`: `cancel` или иной переход во время gate/доставки поднимает generation, и опоздавший результат отбрасывается с событием `stale-result` (gate-evidence отменённого ребёнка не попадает в accept).
- `wait` сериализуется по ребёнку (per-child promise в памяти), а `handledPermissionIds` восстанавливаются из состояния ребёнка на resume: два параллельных wait не отвечают на один permission дважды.
- `send` после успешной очереди переводит ребёнка в `running` (это состояние видит следующий guard); при `deliveryUnknown` статус остаётся `running` с пометкой unknown, при явной ошибке доставки — возврат в `idle` и заметка.
- Два параллельных `spawn` (MCP не обещает порядок) проходят через мьютекс: первый оставляет change-ребёнка в `starting`, второй guard это видит и получает отказ.

### Состояние и инварианты

```ts
export type ConductPhase = "active" | "waiting" | "closing" | "done" | "failed";

export type ConductChildStatus =
  | "starting" | "running" | "idle" | "gating"
  | "done" | "failed" | "cancelled" | "lost";

export interface ConductChild {
  id: string;                 // "child-1"
  boardTaskId: string;
  claimToken?: string;
  sessionID?: string;
  agent: string;
  model?: string;
  mode: "change" | "read";
  status: ConductChildStatus;
  /** Monotonic; raised on every committed status change. Long results apply only to the same generation. */
  generation: number;
  lastPromptId?: string;
  /** Cost/token snapshot at prompt admission, consumed by the matching wait. */
  turnBaseline?: { cost: number; tokens?: TokenUsage };
  /** Permission request ids already answered, bounded; restored on resume. */
  handledPermissionIds?: string[];
  gate?: GateResult;
  gateFingerprint?: string;
  summary?: string;
}

export interface ConductWaiting {
  id: string;                 // "wait-1", стабильный id ответа
  question: string;
  klass: 1 | 2 | 3;
  options?: string[];
  origin: "conductor" | "runner";
  reason?: "contract-changed";
  requestedAt: string;
  answer?: string;
  answerHash?: string;        // sha256 текста ответа
  answerPromptId?: string;
  deliveredAt?: string;
}

export interface ConductorState {
  version: 1;
  phase: ConductPhase;
  sessionID?: string;
  agent: string;
  model: string;
  autonomy: "strict" | "balanced" | "auto";
  teamId?: string;
  runCardId?: string;
  contractHashes?: { spec?: string; plan?: string };  // sha256 или "absent"
  children: ConductChild[];
  events: ConductEvent[];     // последние 500; полный журнал — conduct-events.jsonl
  eventsDropped?: number;
  waiting?: ConductWaiting;
  finalGate?: FinalGateVerdict;
  waitingSeq: number;
  childrenSeq: number;
  turns: number;
  closeAttempt: number;
  error?: string;
}
```

**Единственный писатель** — раннер (`run.json`, `conduct-events.jsonl`); модель меняет мир только через handlers. **Source of truth** — `run.json.conductor` + доска; дочерние сессии и `PLAN.md` производны. Каждый переход чекпоинтится до и после.

**Таблица переходов `ConductChild.status`:**

| From | Событие | To | Guard / эффект |
|---|---|---|---|
| — | `spawn` intent | `starting` | caps; для change — нет другого не-терминального change-ребёнка; intent (childId, boardTaskId) персистится до побочных эффектов |
| `starting` | карточка + сессия + промпт ok | `running` | `sessionID`/`lastPromptId` записаны, generation+1 |
| `starting` | карточка/сессия/промпт упали | `failed` | карточка blocked/cancelled; модель получает `isError`; generation+1 |
| `running` | `wait` увидел `outcome: succeeded` | `idle` | хвост ответа и delta cost/tokens сохранены; generation+1 |
| `running` | `wait` увидел error/length/interrupted | `failed` | evidence в `summary`; generation+1 |
| `running` | сессия недоступна на resume | `lost` | карточка blocked «no output after restart», без молчаливого retry |
| `idle` | `send` | `running` | для change — нет другого не-терминального change-ребёнка; generation+1 |
| `idle` | `result` | `gating` | нет другого не-терминального change-ребёнка; generation+1 |
| `gating` | gate passed | `done` | board submit + accept; generation+1 |
| `gating` | gate failed/skipped/crashed | `idle` | карточка review, evidence сохранён, accept нет; generation+1 |
| `running`/`gating`/`idle` | `cancel` | `cancelled` | interrupt подтверждён; карточка cancelled; generation+1 |
| `starting`/`running`/`gating` | долгая операция вернулась, generation изменился | без перехода | событие `stale-result`, результат отброшен |
| `done`/`failed`/`cancelled`/`lost` | любой mutating tool по ребёнку | отказ | терминальные состояния неизменяемы |

**Фазы прогона:**

| From | Триггер | To | Guard / эффект |
|---|---|---|---|
| — | `--conduct "<task>"` | `active` | lock `conduct`, worktree, baseline, команда/карточка прогона, сессия дирижёра с тулами |
| `active` | валидный tool call | `active` | событие start/end, чекпоинт после |
| `active` | `needs_person` и политика «wait» | `waiting` | ход завершается, exit 2 |
| `active` | `needs_person` и политика «continue» | `active` | решение в журнал |
| `waiting` | `--answer` (тот же hash) доставлен | `active` | стабильный `answerPromptId`, waiting очищается |
| `waiting` | `--answer` с другим текстом для того же waiting id | `waiting` | отказ, ничего не доставлено |
| `waiting` | `--resume` без ответа | `waiting` | печать вопроса и команды ответа, exit 2, сессии не трогаются |
| `active` | ход дирижёра без вызовов тулов и нет не-терминальных детей | `closing` | закрывающий gate (pre-merge) |
| `active`/`closing` | обнаружена внешняя правка `SPEC.md`/`PLAN.md` | `waiting` | `contract-changed`, waiting `origin: "runner"`, exit 2 |
| `active` | ход без тулов, но есть не-терминальные дети | `active` | корректирующий промпт «сначала заверши/отмени детей», счётчик |
| `closing` | gate passed/skipped, нет не-терминальных детей и нет `failed`/`lost` | `done` | дальше apply/merge (K15) |
| `closing` | gate passed, но есть `failed`/`lost` дети | `active` | корректирующий промпт: разбери failed/lost (retry или cancel) |
| `closing` | gate failed и `closeAttempt < CONDUCT_MAX_CLOSE_ATTEMPTS` | `active` | evidence уходит дирижёру очередью |
| `closing` | gate failed и `closeAttempt = CONDUCT_MAX_CLOSE_ATTEMPTS` | `failed` | checkpoint с ошибкой, exit 1 |
| `active`/`closing` | бюджет исчерпан / лимит ходов / фатальная ошибка | `failed` | checkpoint с ошибкой |
| любая | SIGINT | `interrupted` (`RunState.status`) | существующий signal-путь |

Запрещённые состояния (защищены guard'ами и тестами): `waiting` без `waiting.question`; ответ без waiting; два не-терминальных change-ребёнка; `accept` в списке тулов; вызов из чужой сессии; directory ребёнка вне worktree; `done` с не-терминальными детьми или с `failed`/`lost`; терминальный ребёнок, получивший мутацию; применение результата долгой операции при изменившемся `generation`.

**Таблица waiting × автономность** (`decideNeedsPerson`, чистая функция):

| autonomy \ class | 1 (контракт, необратимое, бюджет, scope) | 2 (маршрут/переделка) | 3 (рутина) |
|---|---|---|---|
| `strict` | wait | wait | wait |
| `balanced` | wait | wait | continue |
| `auto` (default) | wait | continue | continue |

Класс объявляет модель; раннер механически удерживает класс 1 там, где у него есть власть (SPEC не пишется, `accept` нет, бюджет проверяется, directory проверяется), и журналирует объявленный класс.

**Защита контракта (M3):** `contractHashes` снимаются на старте (`SPEC.md`, `PLAN.md`; отсутствие файла — `"absent"`). `plan_update` обновляет hash PLAN после успешной записи. Перед `result`-accept, `closing → done`, apply и финальным gate выполняется проверка: расхождение → операция отказана, событие `contract-changed` с путём и обоими hash, `phase = "waiting"`, waiting с `origin: "runner"`, `reason: "contract-changed"`; человек либо возвращает файл, либо отвечает через `--answer`, и раннер пере-базирует hash'и (человек — владелец контракта) и продолжает. Overlay дирижёра и каждого ребёнка содержит deny `edit` на `SPEC.md` и `plan.json` (defense-in-depth; настоящая защита — hash-guard, потому что shell-обход не перехватить).

**Финализация и exit-коды (M2):**

| Этап | Где | Baseline | Результат |
|---|---|---|---|
| Closing gate (приёмка маршрута) | worktree до apply | `RunState.baseline` | failed → доработка дирижёра до `CONDUCT_MAX_CLOSE_ATTEMPTS`, затем failed/exit 1 |
| apply/merge | projectDir | — | `merged` / `no-changes` / `branch` (merge pending) |
| Финальный gate | projectDir после merge | `RunState.baseline` + `RunState.baseCommit` | failed → exit 1; skipped (`head unchanged`) → 0; passed → 0 |
| branch (merge pending) | — | нет финального gate | exit 2 + точная merge-команда |

```ts
export function conductExitCode(state: RunState): number {
  if (state.status === "waiting" || state.status === "blocked") return 2;
  if (state.status !== "succeeded") return 1;                 // failed/interrupted
  if (state.worktree && state.apply?.status !== "merged" && state.apply?.status !== "no-changes") {
    return 2;                                                // branch/pending merge
  }
  if (state.conductor?.finalGate?.status === "failed") return 1;
  return 0;                                                  // merged + passed/skipped final gate, или in-place
}
```

`--no-worktree` не делает apply/merge (как pipeline) и завершается 0 после closing gate. Карточка прогона закрывается `done` только при exit 0 (merge выполнен и финальный gate не failed).

### Альтернативы и почему C

| Ось | A. Валидируемый план | B. LLM-actuator | C. Гибрид (выбран, SPEC Q8) |
|---|---|---|---|
| Actuator | код | LLM | LLM ведёт маршрут, раннер исполняет |
| Приёмка | код | код | код (gate), модель не принимает |
| Контракт | код | нет канала | человек (`needs_person`) |
| Живые сессии | нет | да | да |
| Риск | дубль Steward (`DESIGN-CONDUCTOR-MODE.md §8`) | свободный маршрут без надзора | новый слой, но власть модели — над маршрутом |

C выбран потому, что даёт живой actuator B, сохраняя приёмку A и человеческий контракт; B без канала человека и A без живых сессий не закрывают задачу. Механизмы: отдельный MCP-процесс отвергнут (SPEC Q6, in-process `connectClientMcp`); свой `opencode serve` под `bwrap` отложен (SPEC Q1); `Question`/`Permission` как канал не взяты в MVP (`Question` в 2.3.2 — только схемы, RESEARCH §4); `steer` не даётся дирижёру (SPEC §7, NG3).

### Развитие

- Следующее изменение: второй потребитель журнала вызовов (Steward-советник) читает `conductor.events`/`conduct-events.jsonl` и `RunState.steps`; локализуется в `conduct.ts` без изменения тул-контракта.
- Точка расширения: `ConductDeps` (client, followUp, waitTurn, gate, board, clock, log, turnDeadline) инжектится в тестах; второй реальный адаптер появится при Steward.
- Параллельные change-волны потребуют отдельного worktree на ребёнка — это смена модели владения, отдельная ARCH-2.
- Тесты через интерфейс: handlers вызываются напрямую с fake deps; `runConductor` с fake followUp/wait/gate/board.

### Revisit when

- Сменилась major-версия сервера или клиента, либо `connectClientMcp`/`experimental.session.wait` поменяли контракт.
- OpenCode дал session-scoped видимость инструментов — авторизацию по `sessionID` можно усилить, а не ослабить.
- Появился второй реальный потребитель состояния conduct (Steward, DAG) или запрошены параллельные change-волны.
- `subq/subq-savant-1.4` появился в `MODEL_PRICES` (тогда `--max-cost` для дефолтной модели становится доступен).
- Журнал событий в реальном прогоне упёрся в объявленный потолок.
- Решение по `steer` изменилось (NG3).

### Бюджет и проверки

- Новых зависимостей: 0. Новых модулей: 3 (обоснованы выше). Новых агентских файлов: 1. Тулов ровно 8.
- Потолки: `CONDUCT_MAX_ACTIVE_CHILDREN = 8` (как `MAX_PARALLEL`, `team.ts:95`); **активный ребёнок** = статус не из `done | failed | cancelled | lost`; `CONDUCT_MAX_CHILDREN_TOTAL = 32` (массив детей не растёт без потолка; записи терминальных детей не удаляются ради audit); `CONDUCT_MAX_TURNS = 60` (защита от бесконечного дирижёрского цикла даже без `--max-cost`); `CONDUCT_MAX_CLOSE_ATTEMPTS = 3` (исчерпание закрывающего gate → failed); один не-терминальный change-ребёнок; журнал: последние 500 событий в `run.json` по ≤ 300 символов на поле + полный append-only `.deus/runs/<runId>/conduct-events.jsonl` (audit/Q4 не теряется, run.json ограничен); `PLAN.md` ≤ 512 KiB; вывод `observe` ≤ 20 000 символов; резюме ребёнка ≤ 4 000.
- Состояние: одна `phase`-энумерация + опциональный `waiting` + массив детей; статусы детей — одна энумерация; никаких 3+ взаимодействующих флагов.
- Команды:
  - `npm run typecheck` → exit 0.
  - `npm test` → exit 0 (полный регресс).
  - `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts src/__tests__/v2/cli-conduct.test.ts src/__tests__/v2/session-watch.test.ts src/__tests__/v2/client-version.test.ts` → exit 0.
  - `manual review:` arch-линтера и проверки сложности в репозитории нет; ревьюер проверяет: (1) каждый handler начинается с авторизации по `sessionID`; (2) в списке тулов нет `accept`/`steer`; (3) один change-ребёнок; (4) `SPEC.md` недостижим для записи; (5) неизвестная цена никогда не превращается в 0; (6) `conduct-tools.ts` не импортирует `conduct.ts`.

**Перечень тестов на гонки и рестарт:** параллельные `spawn` (Promise.all → ровно один change-ребёнок, второй отказ); `send` во время `starting` другого change-ребёнка → отказ; `result` во время `starting` другого change-ребёнка → отказ; `send`-revive (A idle, B spawned → `send` A отказан); `result` при не-терминальном change-ребёнке → отказ; `cancel` во время gate → gate-evidence отброшен по `generation`; два параллельных `wait` по одному ребёнку → permission отвечен один раз; cost ребёнка delta попадает в `RunState.cost`, unknown остаётся unknown; параллельные `plan_update` → сериализованы, hash корректен; crash-window `spawn` → resume блокирует orphan-карточку; resume `starting` без сессии → child failed + карточка blocked; resume `gating` → idle (gate переиспользуется по fingerprint); restart с idle-ребёнком → `idle` (outcome succeeded), не `running`/`lost`; restart с недоступной сессией → `lost` + stop; waiting → restart → `--answer` → та же сессия; повторный `--answer` с другим текстом → отказ; внешняя подмена `SPEC.md` → accept/done/final gate отказ; closing gate pass → done, fail → active с evidence, 3 отказа → failed; финальный gate после merge pass/fail/skip; exit-коды 0/1/2 по таблице.

### Docs/ADR delta

- `ARCHITECTURE.md §0`: строки `conduct.ts`, `conduct-tools.ts`, `session-watch.ts` в таблице компонентов.
- `src/v2/docs/conductor.md` (новый) + ссылка в `src/v2/README.md`; связь с доской в `src/v2/docs/team.md`; роль в `src/v2/docs/agents.md`.
- `invariants/runtime.md`: R4 conductor tool surface (auth by sessionID, no accept, serialization, cost fail-closed).
- `invariants/team.md`: C24 conductor board (cards of children, final note, team close, one writer, contract hash).
- `SYSTEM_INVARIANTS.md`: строки доменов.
- `docs/adr/0001-conductor-mode.md` (новый): выбор C против A/B, владение процессом, in-process MCP, авторизация по сессии, сериализация состояния, отложенные части.
- `INDEX.md`: conductor.md и ADR.
- `BACKLOG.md`: строка состояния задачи (по проектной конвенции памяти).

## Ответ на ревью

| Находка | Где исправлено |
|---|---|
| M1 сериализация и guard «один change-ребёнок» | Architecture «Конкурентность и один писатель», таблица `ConductChild.status`; K4/K6/K7/K9 + тесты в Architecture |
| M2 финал прогона (apply/merge/final gate/exit) | Architecture «Финализация и exit-коды», `conductExitCode`; K2, K15 |
| M3 защита `SPEC.md`/`PLAN.md` | Architecture «Защита контракта», `contractHashes`; K4, K6, K9, K13, K14, K15 |
| M4 crash-window `spawn` | K6 (intent до побочного эффекта), K14 (реконсиляция доски); тест в K14 |
| Minor 1 K14-классификация по outcome | K14 |
| Minor 2 session-watch второй потребитель / дубль followUp | K8 (рефакторинг `executor.ts`, экспорт helpers `sessions.ts`) |
| Minor 3 цикл хода дирижёра | K2 (цикл, continuation, timeout), K4 (permission дирижёра) |
| Minor 4 `closing → done` при running-детях | Architecture «Фазы прогона», K2/K15 |
| Minor 5 `delivery` в `FollowUpInput` | K7/K8 (убрано; followUp всегда queue) |
| Minor 6 `cwd`-аргумент / read-only predicate | K5/K6 |
| Minor 7 идемпотентность `--answer` по hash | K11 |
| Minor 8 K15 failed-путь оставляет team active | K15 (матрица исходов, cancel перед closeTeam) |
| Minor 9 несуществующий `createOpenCodeRuntime` | K1 (новый seam в `client.ts`, 7 call sites не меняются) |
| Minor 10 неполный список конфликтов флагов | K2 (`--direct`, `--agent`, `--resume` чужого прогона, `--autonomy` на conduct-resume) |
| Minor 11 version-check мягче A12 | K1 (`probeResult.compatible === false` → fail) |
| Minor 12 семантика лимитов | Architecture «Бюджет и проверки» (active/total/turns, полный журнал) |
| Minor 13 `executionRef` не резолвится | Architecture «Решения плана» + K6/K12 (`stepId = child.id`) |
| Minor 14 направление зависимостей модулей | Architecture «Границы и контракт» (слои, циклов нет) |
| Minor 15 baseline в финальном gate | K15 + Architecture «Финализация» |

## Ответ на ревью 2

Все N-находки закрыты; ни одна не оставлена без решения.

| Находка | Решение | Где |
|---|---|---|
| N1 guard не видит `starting` | Guard блокирует **любого другого не-терминального** change-ребёнка (`starting`, `running`, `idle`, `gating`); `starting` включён, потому что сессия создаётся вне замка. Тесты: параллельные spawn, send и result во время `starting` | Architecture «Конкурентность», таблица `ConductChild.status`; K6/K7/K9 |
| N2 cost/tokens ходов детей | `waitForSessionTurn` возвращает delta cost/tokens от `turnBaseline` (снимок `session.get` при постановке промпта), `wait` пишет `StepExecution` с `stepId = child.id`; unknown остаётся unknown. Тест суммы и unknown | Architecture, K8, K12 |
| N3 типы deny-правил | Разделены `CONTRACT_DENY_RULES: PermissionRule[]` (overlay) и `CONTRACT_DENY_MATCHERS: PermissionRuleDecision[]` (policy, последними, last match wins) | K13 |
| N4 resume `starting` без сессии | Ветка: child `failed`, карточка `block`, заметка; тест | K14 |
| N5 resume `gating` | → `idle`; gate переиспользуется по fingerprint; тест | K14 |
| N6 гонка cancel vs долгая операция | `child.generation`; результат применяется только при совпадении, иначе `stale-result`; тест cancel во время gate | Architecture, таблица статусов, K6/K8/K9 |
| N7 exit 0 и терминальность детей | Exit 0 требует всех детей в `done` или `cancelled` (idle/failed/lost доводятся дирижёром); success-ветка закрывает team; ложного «дети терминальны» нет | Architecture «Финализация», K15 |
| N8 K15 без K13 | K13 добавлена в зависимости K15 | K15 |
| N9 A6/A12 без K16 | K16 добавлена в обе строки покрытия; в K16 есть прогоны waiting-after-restart и наблюдение версий | Таблица покрытия, K16 |
| N10 `maxAttempts` closing gate | Объявлен `CONDUCT_MAX_CLOSE_ATTEMPTS = 3`; тест исчерпания | Architecture «Бюджет», K2 |
| N11 «активные дети» | Active = статус не из `done`, `failed`, `cancelled`, `lost`; тест на границе 8/9 и total 32 | Architecture «Бюджет», K5 |
| N12 неверные метки outcome | Маппинг `succeeded → idle`, `failed`/`interrupted → failed`, busy по `time.busy`/сообщениям; тест idle после рестарта | K14 |
| N13 двойной ответ на permission | `wait` сериализуется по ребёнку + `handledPermissionIds` персистятся; тест двух параллельных wait | Architecture, K8 |
| N14 closing gate не в K2 | Явный подпункт K2: `runGate` + `applyBaseline` + переходы `closing → active` / `done` / `failed`; тест | K2 |

## Риски и открытые вопросы

1. **Таймаут MCP-вызова на сервере неизвестен** (ГИПОТЕЗА): длинные handler'ы (`wait`, gate) могут быть оборваны сервером. Митигация: у `wait` есть свой таймаут и он возвращает `still running`; `observe` восстанавливает состояние после обрыва; gate идемпотентен по fingerprint.
2. **Семантика `experimental.session.wait` с очередью и permission не проверена** (ГИПОТЕЗА). План не строит на ней обязательное поведение: wait опрашивает сообщения и отвечает на permission, как проверенный цикл `followUp`; `session.wait` может быть внедрена позже.
3. **Живёт ли сессия дирижёра после рестарта сервиса** — не проверено (RESEARCH §6). После рестарта раннера сессия живёт на сервисе (spike); после рестарта сервиса — нет гарантии. Деградация: waiting-снимок сохраняется, ошибка внятная, прогон не стартует новую сессию молча.
4. **`subq/subq-savant-1.4` без цены**: `--max-cost` с моделью по умолчанию отвергается preflight. Нужно решение человека: добавить цену или не использовать cap.
5. **Классификацию 1/2/3 объявляет модель.** Раннер удерживает класс 1 только в том, что контролирует сам; остальное — журнал и промпт. Это осознанное ограничение, не тихая дыра.
6. **Поведение LLM-дирижёра недетерминировано**; e2e-приёмка K16 может быть флаки. Критерий готовности spike/теста — журнал и run.json, а не слова модели.
7. **Ошибка `interrupt` в `cancel` не наблюдаема в реальном прогоне** (найдено на K7): адаптер `interruptSession` в `cli.ts` глушит ошибки `session.interrupt`, поэтому `isError` при неудавшейся отмене виден только на fake. Исправить в карточке, которая трогает `cli.ts` (K11/K14/K16), с тестом на проброс ошибки.
8. **Стоимость хода ребёнка учитывает только `wait`** (найдено на K12): если ребёнка отменили посреди хода или его ход не дождались, spend не попадает в агрегат, и `--max-cost` его не видит. Митигация для `cancel` — снять стоимость сессии перед interrupt; решать вместе с правкой №7 в карточке, которая трогает `cli.ts`.

## Карточки

Порядок исполнения по зависимостям (не по номеру): K1 → K2 → K3 → K4 → K5 → K6 → K7 → K8 → K13 → K9 → K10 → K11 → K12 → K14 → K15 → K16 → K17.

### K1 — Version-skew guard на старте

- Type: exploratory
- Status: done (2026-12-20; verify: client-version 8/8, typecheck 0, npm test 1670/1670)
- Read: `src/v2/client.ts`, `node_modules/@opencode/client/dist/service.d.ts`, `dist/service-probe.d.ts`, `dist/promise/service.d.ts`, `.context/conductor-spike/VERDICT.md`

#### Зачем?
A12: несовместимость клиента и сервера должна падать на старте с понятным сообщением, а не загадочной ошибкой посередине прогона. Сейчас версии нигде не проверяются.

#### Что?
1. Новый seam в `client.ts`: `createOpenCodeRuntime(signal?, timeoutMs?): Promise<{client: OpenCodeClient; endpoint: Endpoint}>` — делает `discover`/`ensure` (как сейчас `createOpenCodeClient`, порядок R2: до замка) и возвращает endpoint для `connectClientMcp`. `createOpenCodeClient` делегирует и возвращает только `client`; 7 существующих call sites не меняются (`http.test.ts` зелёный).
2. `installedClientVersion()`: версия установленного `@opencode/client` (найти entry через `createRequire(import.meta.url).resolve("@opencode/client")`, подняться до `package.json`).
3. `checkServiceVersion({server, client, compatible})` — чистая функция:
   - `compatible === false` → **ошибка** (известная несовместимость, сигнал самой библиотеки, нельзя продолжать с предупреждением);
   - обе версии парсятся и major разный → ошибка с обеими версиями;
   - major совпал → ok с логом;
   - версия не прочитана/не парсится и `compatible` не false → предупреждение, не падение.
4. На старте прочитать регистрацию сервиса (`fallback()` из `@opencode/client/service-probe`), её `version`, при возможности `probeResult(info)` для `compatible`; вызвать проверку до замка.

#### Как?
Регистрация — JSON `Info` (`service.d.ts:41-52`), версия в `version`. Не пинить конкретную пару: правило «тот же major + не доказанная несовместимость» не выдумывает версии. Ошибка: `error: OpenCode service 3.0.1 is incompatible with @opencode/client 2.3.2 (major version mismatch); ...`.

#### Зависимости и деградация
Независима. Нет файла регистрации/поля version → warn и продолжить (не доказана несовместимость). `compatible: false` → fail даже без версии.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/client-version.test.ts` → exit 0: 2.6.6/2.3.2 → ok; 3.0.0/2.3.2 → ошибка с текстом; `compatible:false` без версии → ошибка; undefined → warn.
- `node --import tsx --test src/__tests__/v2/http.test.ts` → exit 0 (7 call sites не изменились).
- `npm run typecheck` → exit 0; `npm test` → exit 0.

### K2 — Скелет режима `--conduct`: CLI, RunKind, состояние, цикл хода, resume-маршрут

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+cli-conduct 21/21, typecheck 0, npm test 1691/1691)
- Read: `src/v2/cli.ts` (parseArgs, main, printHumanResult), `src/v2/lock.ts`, `src/v2/types.ts`, `src/v2/pipeline.ts`, `src/v2/docs/pipelines.md`

#### Зачем?
A1 (начало): `--conduct` должен стать полноценным режимом рядом с pipeline/stack/team: свой вид замка, worktree, `run.json`, цикл хода, resume и exit-коды, не ломая остальные режимы.

#### Что?
1. `RunKind` += `"conduct"` (`lock.ts:17`).
2. `RunState.conductor?: ConductorState` (`types.ts:139`); `contractHashes` снимаются на старте простой sha256-функцией (сравнение/guard и deny-правила добавляет K13, исполняемая раньше K9).
3. `CliOptions`: `conduct: boolean`, `autonomy: "strict"|"balanced"|"auto"` (default `auto`), `answer?: string`; `--run` пишет в то же поле, что `--resume`.
4. В `main`: `--conduct` задаёт `pipelineName = "conduct"`; lock вид `"conduct"` (`cli.ts:3147`); worktree как обычно (`:3165`); `--resume`/`--run` с `state.pipeline === "conduct"` идёт в conduct-ветку.
5. Конфликты (все — `CliInputError` до `ensureDeusDir`): `--conduct` с `--pipeline`, `--direct`, `--agent`, `--from-plan`, `--plan-only`, `--team-run`, `--swarm`, `--board*`, `--wake*`, `--smoke`, `--prune`, `--mission`; `--resume` не-conduct прогона при `--conduct`/`--answer` → ошибка «run X is not a conduct run»; `--autonomy` без `--conduct` **допускается**, только если это conduct-resume (`--resume`/`--run` с conduct-состоянием или `--answer`), иначе ошибка; `--answer` требует conduct-чекпоинт в waiting, `--answer` с `--conduct` без run id → ошибка; `--run` и `--resume` с разными значениями → ошибка.
6. `src/v2/conduct.ts`: `runConductor(...)`, `ConductorState`, `conductExitCode` (полная таблица, реализуется как чистая функция уже здесь), `conductorResumeCommand(...)`/`conductorAnswerCommand(...)`.
7. **Цикл хода дирижёра** (владелец K2, тест здесь):
   - ход = `followUp(sessionID, prompt, {wait:true})` — существующий проверенный цикл; permission дирижёра при deny-all overlay (`LEAD_DENY_RULES` + `LEAD_POLICY`) не ожидаются, а K8 заменяет ожидание на общий `waitForSessionTurn`, который отвечает на permission, если они всё же придут;
   - после хода: `waiting` → stop (exit 2); 0 вызовов тулов и нет не-терминальных детей → `closing`; 0 вызовов тулов, но есть не-терминальные дети → корректирующий промпт «сначала заверши или отмени детей» (не `closing`); иначе continuation-промпт «Продолжай: следующий шаг маршрута или закончи ход без вызовов, если маршрут завершён»;
   - `CONDUCT_MAX_TURNS = 60` → `failed`;
   - таймаут хода (run timeout) → interrupt, `failed` с «no output/timeout», exit 1.
8. **Закрывающий gate** (владелец K2, тест здесь; N14): при входе в `closing` под замком зафиксировать `closeAttempt`, затем вне замка `runGate(checks, workDir, {timeoutMs, signal})` → `applyBaseline(state.baseline, gate)`:
   - passed/skipped, нет не-терминальных детей и нет `failed`/`lost` → `done`;
   - failed и `closeAttempt < CONDUCT_MAX_CLOSE_ATTEMPTS` → gate-evidence отправить дирижёру очередью, `active`;
   - failed и попытки исчерпаны → `failed`, exit 1;
   - дети не терминальны → не `done`, корректирующий промпт.
9. `printHumanResult` для conduct печатает фазу, waiting-вопрос (если есть), `resume:`/`answer:`-команду и artifacts.
10. Baseline прогона: если `checks` непусты и baseline включён, один раз на старте (до первой дочерней сессии) `runGate` на нетронутом worktree → `RunState.baseline`.

#### Как?
Конфликты и порядок повторяют mission/stack: валидация флагов до `ensureDeusDir`, preflight модели до замка, `createOpenCodeRuntime` до замка, lock до worktree. `run.json` пишется через `persistRunState`. `RunState.status`: `running`/`waiting`/`succeeded`/`failed`/`interrupted`.

#### Зависимости и деградация
Зависит от K1 по порядку (обе трогают `cli.ts`/`client.ts`); логически независима от версий. Деградация: если worker-цикл ещё не готов, режим не стартует сессию и возвращает exit 1 с сообщением; но карточка должна закончиться работающим стартом (A1) вместе с K3/K4.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/cli-conduct.test.ts` → exit 0: парсинг `--conduct`, каждый конфликт, `--autonomy` без conduct → ошибка, `--autonomy` на conduct-resume → ok, `--answer` без run id → ошибка, `--run` = `--resume`, чужой run → ошибка.
- `node --import tsx --test src/__tests__/v2/conduct.test.ts` → exit 0 на fake followUp/wait: ход с тулом → continuation отправлен; ход без тулов → closing; ход без тулов при не-терминальном ребёнке → остаётся active + корректирующий промпт (переход в closing запрещён); closing gate passed → done; closing gate failed → active с evidence; 3 отказа → failed/exit 1; переход в done при не-терминальном ребёнке запрещён; timeout → failed/exit 1; waiting → exit 2; `conductExitCode` для waiting/failed/no-worktree.
- `npm run typecheck` → exit 0; `npm test` → exit 0.

### K3 — Агент-роль дирижёра

- Type: mechanical
- Status: done (2026-12-20; verify: registry load deus-conductor/conductor, typecheck 0, npm test 1691/1691)
- Files: `.opencode/agents/deus-conductor.md`

#### Зачем?
Q5/A1: дирижёр — новый файл роли в deus с правилами делегирования и evidence-дисциплиной из `strong-orchestrator`, а не переработанный V1-агент.

#### Что?
Новый `.opencode/agents/deus-conductor.md`: frontmatter `description`, `role: conductor` (собственное поле deus, `registry.ts:9`), модель по умолчанию `subq/subq-savant-1.4#max` (может быть перекрыта `--model`), тело-промпт:
- роль: ведёшь маршрут через тулы `spawn/send/wait/observe/result/cancel/needs_person/plan_update`; сам код не пишешь и не запускаешь;
- dispatch-контракт ребёнку: Goal / Context / Deliverable / Constraints / Verification hints;
- приёмку не просишь: `accept` нет, gate гоняет раннер;
- `needs_person` только на настоящих развилках: класс 1 (контракт SPEC, необратимое, бюджет, scope) всегда человеку; классы 2/3 — по `--autonomy`;
- evidence-дисциплина: не заявлять «работает» без `result`/gate; застоявшийся ребёнок — `wait`/`observe`, а не догадка;
- ход без вызовов тулов = «маршрут завершён» (раннер запустит финальный gate);
- `plan_update` только для `PLAN.md`, `SPEC.md` не трогать даже через просьбу;
- 8 тулов, `accept`/`steer` не существует.

#### Как?
Повторять формат соседних ролей (frontmatter + промпт), но поведение брать из `strong-orchestrator` только в части делегирования/evidence (SPEC Q5). Не копировать V1 `orchestrator-conductor.md` целиком.

#### Зависимости и деградация
Независима от кода. Если файла нет в живом списке целевого проекта при conduct-прогоне, K2/K4 падают до первой сессии с понятным сообщением (как missing stack roles).

#### Как проверить?
- `node --import tsx -e "import('./src/v2/registry.ts').then(m=>{const r=m.loadRegistry(process.cwd()).get('deus-conductor'); if(!r) throw new Error('missing'); console.log(r.id, r.role)})"` → `deus-conductor conductor`, exit 0.
- `npm test` → exit 0.

### K4 — MCP-поверхность тулов, авторизация и журнал вызовов

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+conduct-tools 28/28, typecheck 0, npm test 1705/1705)
- Read: `node_modules/@opencode/client/dist/mcp.d.ts`, `.context/conductor-spike/spike.ts`, `handler.jsonl`, `VERDICT.md`, `src/v2/lead.ts`, `src/v2/executor.ts`, `src/v2/http.ts`

#### Зачем?
A1/A2/A5: дирижёр получает тулы через `connectClientMcp`, а единственный рубеж против чужих сессий каталога (spike #3) — отказ handler'а по `ctx.sessionID`. M1: вызовы могут быть параллельными, поэтому handlers сериализуются через `withConductLock`.

#### Что?
1. `buildConductTools(deps: ConductDeps): ClientMcpTool[]` в `conduct-tools.ts`: ровно 8 инструментов со схемами из `## Architecture`; никаких `accept`/`steer`. `ConductDeps` объявлен здесь (не в `conduct.ts`) — направление зависимостей conduct → tools.
2. Каждый handler:
   - первым делом `if (!ctx.sessionID || ctx.sessionID !== deps.conductorSessionID())` → `{content:[{type:"text",text:"not authorized"}], isError:true}` и событие `refused` (чужой id не раскрывает состояние);
   - mutating-часть через `deps.withLock(...)` (мьютекс K6);
   - событие `start` до исполнения, `end` (ok/refused/error) после; в `run.json` — последние 500, полная строка — в `.deus/runs/<runId>/conduct-events.jsonl`;
   - изменение состояния только через deps-функции `conduct.ts`, затем чекпоинт.
3. `conduct.ts` подключает `connectClientMcp({url: endpoint.url, name: "deus-conductor", directory: workDir, headers: Service.headers(endpoint), tools})`; endpoint из `createOpenCodeRuntime` (K1).
4. Overlay сессии дирижёра: `LEAD_DENY_RULES` (`lead.ts:21`) + `decidePermission` политика `LEAD_POLICY`; модель дирижёра не получает edit/read/shell.
5. AbortController хода: handlers получают `turnSignal()` и передают его в долгие операции.

#### Как?
Схемы — обычные JSON Schema, но авторитет у ручной валидации (K5). `connectClientMcp` соединение живёт весь прогон и закрывается в `finally`.

#### Зависимости и деградация
Зависит от K2 (состояние) и K3 (агент). Если WebSocket не поднялся/оборвался: `connectClientMcp` переподключается сам (mcp.js backoff), но если модель вызвала тул в разрыве, вызова просто не будет; прогон не должен считать это успехом — `observe`/таймаут хода показывают правду.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0:
  - имена тулов ровно `["spawn","send","wait","observe","result","cancel","needs_person","plan_update"]`, `accept`/`steer` отсутствуют;
  - вызов с чужим `sessionID` → `isError`, состояние не изменилось, событие `refused` записано;
  - вызов с верным `sessionID` проходит в fake deps;
  - события `start` и `end` на каждый вызов; полный журнал дописан в jsonl.
- `grep -n "conduct.ts" src/v2/conduct-tools.ts` → пусто (нет обратного импорта).
- `npm run typecheck` → exit 0; `npm test` → exit 0.

### K5 — Валидация аргументов тулов и лимиты

- Type: mechanical
- Status: done (2026-12-20; verify: conduct-tools 41/41, typecheck 0, npm test 1737/1737)
- Files: `src/v2/conduct-tools.ts`, `src/__tests__/v2/conduct-tools.test.ts`

#### Зачем?
SPEC §6: «Все аргументы тулов валидирует handler»; MCP-клиент этого не делает (`mcp.d.ts:17`). Без карточки потолок детей, directory, агент и бюджет были бы пожеланием.

#### Что?
Ручные валидаторы (без новых зависимостей): `expectString(args, key, {min,max})`, `expectInt`, `expectEnum`, `expectStringArray`, `optional`. Каждый handler:
- `child` существует и принадлежит этому прогону;
- `agent` ∈ живого списка `agent.list` (регистронезависимо, как `resolveStackAgents`);
- directory сессии ребёнка = `resolveSessionDirectory(workDir, workspace, agent)` (`workspace.ts`): после `realpath` внутри workDir; аргумента `cwd` у тулов нет — проверяется резолв, а не пользовательский ввод;
- предикат `isWriteStep`-аналог: change-ребёнок при read-only workspace → отказ; read-ребёнок всегда получает read-only overlay;
- активных детей ≤ `CONDUCT_MAX_ACTIVE_CHILDREN = 8`, всего записей ≤ `CONDUCT_MAX_CHILDREN_TOTAL = 32`;
- второй не-терминальный change-ребёнок → отказ;
- `model` проходит `MODEL_REF`; при `--max-cost` цена известна (`preflightCostCap`);
- `plan_update.markdown` ≤ 100 000, итоговый `PLAN.md` ≤ 512 KiB;
- лишний ключ игнорируется, неверный тип/граница → `isError` с перечнем ожидаемого.

#### Как?
Валидаторы — чистые функции в `conduct-tools.ts`; ошибки не содержат путей вне worktree и текстов чужих сессий.

#### Зависимости и деградация
Зависит от K4. Деградация: отказ handler'а не меняет состояние и не тратит бюджет; ошибка валидации возвращается модели как `isError`, она может исправить аргументы.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0: неверный тип, пустая строка, превышение active/total потолков (active = статус не из `done|failed|cancelled|lost`: 8 активных проходят, 9-й отказ; терминальные сверх 8 не считаются active, но упираются в total 32), агент не из списка, directory с `..`/симлинком наружу, change при read-only workspace, неизвестная цена при cap, второй change-ребёнок.
- `npm run typecheck` → exit 0.

### K6 — `spawn`: intent, дочерняя сессия с overlay роли и карточкой на доске

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+conduct-tools 67/67, typecheck 0, npm test 1744/1744)
- Read: `src/v2/executor.ts`, `src/v2/sessions.ts`, `src/v2/board.ts`, `src/v2/workspace.ts`, `src/v2/team.ts` (createTask/claim/start), `src/v2/docs/board.md`

#### Зачем?
A3/A9: spawn создаёт живую дочернюю сессию, ограниченную ролью, и карточку на доске; до и после вызова — запись в журнал. M4: crash между `board.start` и чекпоинтом не должен оставлять вечную running-карточку.

#### Что?
1. Вынести из `executor.ts:210-221` создание сессии в `createRunnerSession(client, {title, agent, model, directory, permissions, signal, deadlineAt})` (`sessions.ts`); `SessionExecutor` использует его (поведение не меняется, `executor.test.ts` зелёный).
2. Мьютекс `withConductLock` в `conduct.ts` (promise-chain, образец `team.ts:3036-3044`).
3. `spawn` handler:
   - под замком: валидация (K5), caps, guard «нет другого не-терминального change-ребёнка», `board.createTask(...)` → `boardTaskId`, persist child `{id, boardTaskId, status:"starting", generation: 0}` + чекпоинт (intent до побочных эффектов); замок отпускается;
   - `claim` → `start(taskId, token, `${runId}/${child.id}`)`;
   - `createRunnerSession` с `permissions: [...SESSION_OVERLAY, ...roleRules, ...CONTRACT_DENY_RULES]`, `location.directory` из workspace;
   - первый промпт через `followUp(queue, wait:false)`, запомнить `promptId` и `turnBaseline` (`session.get`: cost/tokens до хода);
   - под замком: child `running`, generation+1, событие `end ok`, чекпоинт.
4. Ошибка на любом шаге: под замком child `failed`, generation+1, карточка `block` с причиной, `isError` модели; частичная сессия прерывается cleanup'ом. Crash до финализации → intent `starting` восстанавливается K14.

#### Как?
Сериализация: пока есть другой не-терминальный change-ребёнок (`starting|running|idle|gating`), новый change-спавн отказ; read-дети допускаются (не пишут). Overlay: read-ребёнок получает `READ_ONLY_RULES` (`pipelines.ts`), change-ребёнок — `SESSION_OVERLAY` + правила агента + deny `edit` на `SPEC.md`/`plan.json` (`CONTRACT_DENY_RULES`). Модель ребёнка: явная → agent model из live list → ошибка (как mechanical без модели). `executionRef = <runId>/<child.id>`, а ход ребёнка пишется в `RunState.steps` с `stepId = child.id` (резолвится `resolveTaskSession`).

#### Зависимости и деградация
Зависит от K4/K5. Если `session.create` упал: карточка blocked, child failed, дирижёр получает `isError` и решает сам (retry/cancel). Если `followUp` упал с `deliveryUnknown`: child `running`/unknown, карточка остаётся, модель получает предупреждение; повтор не шлётся автоматически.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0 на fake client/board: spawn создаёт карточку и сессию, пишет intent до claim/start, события start/end, ошибка сессии блокирует карточку.
- Гонки (N1): `Promise.all([spawn(change), spawn(change)])` → ровно один ребёнок в `starting`/`running`, второй `isError` (не зависит от порядка планировщика: guard читает состояние под мьютексом); `send` в idle change-ребёнка A, пока B в `starting` → отказ; `result` A, пока B в `starting` → отказ.
- `npm test` → exit 0 (`executor.test.ts` после рефакторинга).

### K7 — `send`, `observe`, `cancel`

- Type: mechanical
- Status: done (2026-12-20; verify: conduct+conduct-tools+cli-conduct 86/86, typecheck 0, npm test 1756/1756)
- Files: `src/v2/conduct-tools.ts`, `src/v2/conduct.ts`, `src/__tests__/v2/conduct-tools.test.ts`

#### Зачем?
A4: `send` доставляет сообщение очередью в ту же живую сессию, `observe` даёт дирижёру срез состояния без файловых инструментов, `cancel` корректно гасит ребёнка. M1: `send` обязан переводить change-ребёнка в `running` и проверять других под замком.

#### Что?
- `send`: под `withConductLock` — ребёнок не терминален; для change-ребёнка `idle → running` допускается, только если нет другого не-терминального change-ребёнка (`starting|running|idle|gating`); generation+1; чекпоинт; затем `followUp({sessionID, text, wait: false, model})` (`sessions.ts:389` всегда ставит `delivery: "queue"` — поля `delivery` в `FollowUpInput` нет, не передаём); запомнить `lastPromptId` и `turnBaseline`; `board.addMessage`. При явной ошибке доставки под замком вернуть `idle` (generation+1); при `deliveryUnknown` оставить `running` с пометкой.
- `observe`: JSON-срез по `## Architecture` (фаза, autonomy, waiting, дети, бюджет, `PLAN.md` обрезан, `SPEC.md` только путь); один ребёнок при `child`. Лимит 20 000 символов, без замка (только чтение снимка).
- `cancel`: под замком пометить `cancelling` в summary; `session.interrupt` с cleanup-бюджетом по образцу `executor.ts:309-327`; под замком `cancelled`, `board.cancel(taskId, actor, claimToken)` + заметка с reason.

#### Как?
Все три уважают `turnSignal()` и пишут чекпоинт после изменения. `observe` не меняет состояние.

#### Зависимости и деградация
Зависит от K6. Если `interrupt` не удался: child остаётся running, карточка не отменяется, `isError` с причиной (не врём «отменено»).

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0: send вызывает followUp без `delivery`-аргумента и с `wait:false`, send переводит change-ребёнка в running, send-revive отказан при не-терминальном change-ребёнке B (включая `starting`), observe не пишет состояние, cancel прерывает и отменяет карточку, повторный cancel терминального ребёнка → `isError`.
- `npm run typecheck` → exit 0.

### K8 — `wait` и общий session-watch (permission + turn)

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+conduct-tools+session-watch 100/100, executor+sessions 73/73, typecheck 0, npm test 1777/1777)
- Read: `src/v2/executor.ts:227-288`, `src/v2/sessions.ts:218-325,419-645`, `src/v2/http.ts`, `src/v2/permissions.ts`, `node_modules/@opencode/client/dist/promise/generated/client.d.ts` (`experimental.session.wait`)

#### Зачем?
A4: `wait` = ожидание завершения, без него `send`-очередь нельзя отследить. Дети и сам дирижёр могут спросить permission (shell/check), и без ответа ход встанет навсегда. Minor 2: `session-watch.ts` должен иметь двух реальных потребителей, а логика `followUp` не должна копироваться.

#### Что?
1. Экспортировать из `sessions.ts` turn-helpers (`findBoundary`, `answerAfter`, `terminalFailure` или один `classifyTurn`), не копировать их.
2. `src/v2/session-watch.ts`:
   - `answerPendingPermissions(client, {sessionID, policy, handled, replyAttempts, signal, deadlineAt, httpTimeoutMs, log})` — извлечённая логика `executor.ts:227-288`; `executor.ts` переключается на неё (поведение не меняется, `executor.test.ts` зелёный).
   - `waitForSessionTurn(client, {sessionID, promptId, baseline, model, deadlineAt, signal, httpTimeoutMs, policy, onPermission, log}) → {status: "idle"|"failed"|"timeout"|"aborted", text?, cost?, tokens?, costKnown, costEstimated, permissionsAnswered}`:
     - `message.list` после boundary (`promptId`; сообщение-пользователь переиспользует id inbox — `sessions.ts:208-217`);
     - на каждой итерации `answerPendingPermissions`; `handledPermissionIds` ребёнка обновляются и персистятся (N13), поэтому повторный/параллельный wait не отвечает дважды;
     - терминал: assistant `finish: "stop"` или `terminalFailure` (`length`/`error`/`content-filter`/structured error);
     - cost/tokens — **delta от `baseline`** (снимок `session.get` на момент постановки промпта в очередь), как `finish()` (`sessions.ts:296-325`): reported delta > 0 → known; иначе `estimateCost(model, tokens)`; иначе `costKnown: false` (N2);
     - таймаут/abort → `{status: "timeout"|"aborted"}`, не ошибка тула;
     - рост токенов/новые assistant-сообщения учитываются как прогресс.
3. `wait` handler: `timeout_ms` ≤ остатка хода (`turnDeadlineAt`); per-child promise-лок: второй wait по тому же ребёнку ждёт первый и получает тот же результат (N13); по завершении под замком: если `child.generation` не изменился — обновить `child.status` (`idle`/`failed`), записать `StepExecution {stepId: child.id, cost, tokens, costKnown, costEstimated}` в `RunState.steps` (N2) и очистить `turnBaseline`; иначе `stale-result`. Вернуть `status`, хвост ответа (≤ 4 000), число отвеченных permission.
4. `experimental.session.wait` существует (`client.d.ts:39`), но не используется как обязательный механизм: при pending permission он падает (комментарий `executor.ts:329-330`), а семантика с очередью не проверена. Оставить как возможное улучшение с пометкой `shortcut: poll-based wait, upgrade when session.wait semantics proven`.

#### Как?
Boundary берётся из `lastPromptId`; без него (старый чекпоинт) wait честно отказывает `не знаю границу хода`, а не угадывает по тексту.

#### Зависимости и деградация
Зависит от K6/K7. Деградация: потерянное сообщение/сессия → `child.status = "lost"`, `isError` с причиной; прогон останавливается на решение дирижёра, без молчаливого retry. После рестарта раннера wait продолжает по `promptId` из run.json.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/session-watch.test.ts` → exit 0 на fake client: нормальный stop; finish length → failed; permission ask → reply once/reject по политике; таймаут; abort; 5 ошибок reply; сессия исчезла.
- `node --import tsx --test src/__tests__/v2/executor.test.ts src/__tests__/v2/sessions.test.ts` → exit 0 (рефакторинг без изменения поведения).
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0: wait без promptId → isError; timeout возвращает `still running`; два параллельных wait по одному ребёнку → permission отвечен один раз и оба получили один результат; cost delta записан в `RunState.steps` (`stepId = child.id`), unknown остаётся `costKnown:false`; cancel во время wait → `stale-result`.
- `npm test` → exit 0.

### K13 — `plan_update` и защита контракта `SPEC.md`/`PLAN.md`

- Type: exploratory
- Status: done (2026-12-20; verify: conduct suite 124/124, typecheck 0, npm test 1786/1786)
- Read: `src/v2/board.ts` (C16 hash guard в stack), `src/v2/stack.ts` (`assertStackDocumentsUnchanged`), `src/v2/workspace.ts`, `src/v2/permissions.ts`

#### Зачем?
A10 и M3: дирижёр правит только `PLAN.md` через тул раннера; `SPEC.md` вне write scope не только для тула, но и для детей, которые могут писать файлы, и для внешней подмены. Проект уже не полагается на «человек увидит в diff» (C16).

#### Что?
1. Два артефакта:
   - `CONTRACT_DENY_RULES: PermissionRule[]` = overlay deny `edit` на `SPEC.md`, `**/SPEC.md`, `plan.json`, `**/plan.json`; добавляются в overlay дирижёра (K4) и каждого conduct-ребёнка (K6);
   - `CONTRACT_DENY_MATCHERS: PermissionRuleDecision[]` = `{match: RegExp, decision: "deny", reason}` для `PermissionPolicy` детей (`decidePermission`), добавляются **последними** — last match wins (`permissions.ts:101-122`). Типы не смешиваются: `PermissionRule` (`types.ts:9-13`) ≠ `PermissionRuleDecision` (`permissions.ts:3-7`).
2. `hashContract(workDir): {spec: string; plan: string}` — sha256 байтов или `"absent"`; сохраняется в `conductor.contractHashes` на старте (K2).
3. `writePlanUpdate(workDir, {markdown, mode, reason})`:
   - целевой путь ровно `path.join(workDir, "PLAN.md")`; никакого аргумента-пути у тула нет;
   - `realpath` родителя внутри workDir; `PLAN.md`-симлинк наружу → отказ;
   - лимиты: markdown ≤ 100 000, итог ≤ 512 KiB, только UTF-8;
   - `append` (default) или `replace`; атомарно tmp → rename;
   - после успеха обновить `contractHashes.plan`; вернуть `{beforeHash, afterHash, bytes}`; событие start/end с hash.
4. `assertContractsUnchanged(workDir, state)` перед `result`-accept (K9), `closing → done` (K2/K15), apply и финальным gate (K15):
   - расхождение → операция отказана, событие `contract-changed {path, expected, actual}`, `phase = "waiting"`, waiting `origin: "runner"`, `reason: "contract-changed"`, exit 2;
   - `--answer` для runner-origin waiting: текст журналируется, hash'и пере-базируются на текущие, waiting очищается, прогон продолжается (человек — владелец контракта); другой ответ не доставляется дирижёру;
   - внешняя правка `PLAN.md` тоже даёт `contract-changed` (не тихо принимается), `plan_update` же обновляет hash легально.
5. `SPEC.md` не упоминается в коде как цель записи; тест проверяет байт-в-байт сохранность после серии вызовов и после попытки ребёнка.

#### Как?
Повторяет атомарную запись `writeRunBaseline`/`writeFinalGateReport`, но со scope-guard и hash-ledger. Deny-правила — defense-in-depth; настоящая защита — hash-guard, потому что shell-обход (`echo > SPEC.md`) permission-политикой не перехватить надёжно.

#### Зависимости и деградация
Зависит от K4. Если запись не удалась: `isError`, PLAN.md не меняется (tmp удаляется), событие error, hash не обновляется.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0:
  - append/replace, hash меняется, `SPEC.md` не тронут;
  - симлинк наружу отвергнут, превышение размера отвергнуто, ошибка записи не оставляет мусора;
  - permission `edit SPEC.md` от ребёнка → `decidePermission` детей с `CONTRACT_DENY_MATCHERS` последними = deny; overlay `CONTRACT_DENY_RULES` содержит те же пути;
  - внешняя запись в `SPEC.md`/`PLAN.md` → `assertContractsUnchanged` бросает, waiting ставится, accept/done отказаны;
  - `--answer` пере-базирует hash'и и продолжает.
- `npm run typecheck` → exit 0.

### K9 — `result`: gate-evidence и приёмка кодом

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+conduct-tools 106/106, typecheck 0, npm test 1796/1796)
- Read: `src/v2/gate.ts`, `src/v2/board.ts` (submit/accept), `src/v2/stack-card.ts` (fingerprint/artifacts)

#### Зачем?
A5/A9: после рабочего ребёнка gate гоняет раннер, evidence попадает в `result`; `accept` из поверхности не существует, а «принято» пишет код на доску. M1: gate не должен бежать по движущемуся дереву.

#### Что?
`result` handler:
- под замком: ребёнок `idle` (не running/gating); нет другого не-терминального change-ребёнка (`starting|running|idle|gating`); `idle → gating`, generation+1; чекпоинт;
- вне замка: fingerprint дерева (`git rev-parse HEAD` + `status --porcelain`, как `worktreeFingerprint` `pipeline.ts:190`); если `gateFingerprint` тот же и gate уже был — вернуть кэш;
- `runGate(checks, workDir, {timeoutMs, signal})` → `applyBaseline(state.baseline, gate)` (`gate.ts:237`);
- `assertContractsUnchanged` перед приёмкой (M3);
- под замком: если `child.generation` изменился (например, `cancel` во время gate) → событие `stale-result`, evidence отброшен, accept нет (N6); иначе `child.gate`, `gateFingerprint`; `board.submit(taskId, token, {status, checks: gate}, {summary, artifacts})`; если passed → `board.accept(taskId, "deus-conductor")`, child `done`; иначе child `idle`, карточка review с заметкой; generation+1;
- артефакт: `.deus/runs/<runId>/conduct/<childId>-result.md` (хвост ответа + gate) и gate JSON;
- вернуть модели короткий evidence-текст (статусы проверок, пути).

Без `checks` gate = `skipped` → приёмки нет, заметка «проверок нет».

#### Как?
Приёмка только из `result`-handler'а раннера, не из тула модели. `board.accept` вызывается кодом после `gate.status === "passed"`. Мьютекс не держится через gate, но статус `gating` держит guard для остальных.

#### Зависимости и деградация
Зависит от K8/K13. Если gate упал по таймауту/abort: `GateResult.status = "failed"` с `aborted`, не accept. Если доска упала после gate: evidence остаётся в run.json и артефакте, `isError` модели; повторный `result` идемпотентен по fingerprint.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct-tools.test.ts` → exit 0 на fake gate/board: passed → submit+accept; failed → submit без accept; повторный result не гоняет gate; running-ребёнок → isError; result при другом не-терминальном change-ребёнке (включая `starting`) → isError; cancel во время gate → `stale-result`, accept нет; baseline применяется (pre-existing failure не валит); подмена SPEC → отказ без accept.
- `npm run typecheck` → exit 0; `npm test` → exit 0.

### K10 — Политика автономности

- Type: mechanical
- Status: done (2026-12-20; verify: conduct 34/34, typecheck 0, npm test 1804/1804)
- Files: `src/v2/conduct.ts`, `src/__tests__/v2/conduct.test.ts`

#### Зачем?
A7: класс 1 всегда человеку, классы 2/3 по `--autonomy`, решение LLM журналируется.

#### Что?
- `decideNeedsPerson(autonomy, klass): "wait" | "continue"` ровно по таблице `## Architecture`.
- `needs_person` handler: валидация `question`/`class`/`options`; при `wait` — записать waiting-снимок и запретить остальные тулы до ответа; при `continue` — вернуть модели текст «класс N не развилка при автономности X: реши сам и зафиксируй решение через plan_update/заметку на доске».
- Классы 1: контракт SPEC, необратимое (удаление/merge/push/force), бюджет (увеличение cap, смена на дорогую модель), scope (выйти за worktree, новая зависимость).
- Событие: `{tool:"needs_person", klass, question (≤300), decision:"wait"|"continue", autonomy}`.

#### Как?
Чистая функция + табличный тест; handler только вызывает её и пишет состояние. Невалидный class → `isError` (модель исправляет аргумент), не тихий дефолт.

#### Зависимости и деградация
Зависит от K2/K4. Если waiting записан, но ход дирижёра не завершился (таймаут): снимок сохраняется, exit 2, ответ можно доставить на resume.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts` → exit 0: все 9 ячеек таблицы; класс 1 при `auto` → wait; невалидный class → isError; событие записано.
- `npm run typecheck` → exit 0.

### K11 — `needs_person` → waiting, exit 2 и `--answer` после рестарта

- Type: exploratory
- Status: done (2026-12-20; verify: conduct+cli-conduct 48/48, typecheck 0, npm test 1811/1811)
- Read: `src/v2/cli.ts` (printHumanResult, exit codes), `src/v2/mission.ts` (waiting), `src/v2/sessions.ts` (followUp), `src/v2/docs/pipelines.md` (mission waiting)

#### Зачем?
A6: человек должен получить вопрос, готовую команду ответа и продолжить ту же сессию, в том числе после перезапуска раннера. Minor 7: повтор `--answer` с другим текстом не должен выдаваться за доставку.

#### Что?
1. Waiting: `RunState.status = "waiting"`, `conductor.phase = "waiting"`, `waiting = {id: "wait-N", question, klass, options, origin, requestedAt}`; чекпоинт; после завершения хода `runConductor` возвращает состояние, CLI печатает:
   `answer:   node --import tsx <cli> --cwd '<project>' --answer '<ваш ответ>' --run '<runId>'`
   и exit 2.
2. `--answer <text>`: требует conduct-чекпоинт в waiting. `answerHash = sha256(text)`:
   - если `waiting.answerHash` уже есть и совпадает → идемпотентный no-op (ничего не доставляется повторно), прогон продолжается по сохранённому `deliveredAt`;
   - если есть и отличается → отказ `another answer was already delivered for <waiting.id>`, exit 1;
   - иначе доставка `followUp({sessionID, text, id: "conduct-answer-<waiting.id>", wait:true?})` очередью; стабильный id делает повтор идемпотентным (`sessions.ts:32`);
   - delivered → `waiting.answer`, `answerHash`, `answerPromptId`, `deliveredAt`, чекпоинт, затем `phase = "active"`, waiting очищается, цикл продолжается;
   - `deliveryUnknown` → waiting не очищается, exit 1 (не дублируем ход);
   - сессия не найдена → waiting не очищается, exit 1 «conductor session is gone», без новой сессии.
3. `--resume` без `--answer` в waiting → печать вопроса и команды, exit 2, ни одного вызова сессии.
4. Waiting с `origin: "runner"` (`contract-changed`) обрабатывается раннером: ответ журналируется, hash'и пере-базируются (K13), дирижёру текст не шлётся.

#### Как?
Повторяет mission `waiting`/exit 2 и `stackResumeCommand`, но команда ответа своя. Ответ доставляется в ту же сессию; после рестарта раннера сессия живёт на общем сервисе (spike ПОДТВЕРЖДЕНО для той же сессии).

#### Зависимости и деградация
Зависит от K10 (таблица), K4 (handler), K13 (contract waiting). Если сервис перезапущен и сессия потеряна: явная ошибка, waiting сохраняется, человек решает; прогон не стартует новую сессию молча.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/cli-conduct.test.ts src/__tests__/v2/conduct.test.ts` → exit 0 на fake followUp:
  - needs_person(class 1) → run.json waiting, exit 2, resume-команда напечатана;
  - `--answer` → followUp с тем же sessionID и стабильным id, waiting очищен, цикл продолжен;
  - повтор того же текста → идемпотентно; другой текст → отказ;
  - deliveryUnknown → waiting сохранён, exit 1;
  - resume без answer → exit 2 без вызова followUp;
  - runner-origin waiting → ответ не уходит дирижёру, hash'и пере-базированы.
- `npm run typecheck` → exit 0.

### K12 — Бюджет и стоимость дирижёра и детей

- Type: exploratory
- Status: done (2026-12-20; verify: conduct suite 139/139, typecheck 0, npm test 1822/1822)
- Read: `src/v2/pricing.ts`, `src/v2/pipeline.ts` (totalCost/isRunCostKnown), `src/v2/sessions.ts` (finish), `src/v2/executor.ts` (resolveCost), `src/v2/team.ts` (capDecision)

#### Зачем?
A8: стоимость дирижёра входит в общий лимит, неизвестная цена fail-closed, preflight включает модель дирижёра.

#### Что?
1. Preflight в conduct-ветке до замка: `preflightCostCap(maxCost, [conductorModel], "conductor")`; при `--max-cost` и модели без цены — понятная ошибка с именем модели и намёком «добавьте цену или уберите --max-cost».
2. После каждого платного хода дописать `StepExecution` в `RunState.steps`:
   - `stepId: "conductor"` для хода дирижёра и `stepId: child.id` для хода ребёнка (Minor 13: `resolveTaskSession` ищет ровно `stepId`; последний матч выигрывает),
   - ход дирижёра: `cost`/`tokens` из `followUp`; ход ребёнка: delta `cost`/`tokens` из `waitForSessionTurn` (baseline снят при постановке промпта, K8) — пишет `wait`-handler;
   - `costKnown = cost !== undefined` (followUp не отдаёт costKnown; неизвестность сохраняется), `costEstimated` из `estimateCost`/`resolveCost`, если применимо.
3. `checkCap(state, maxCost)` перед каждым новым ходом/спавном: known spend ≥ cap → stop; unknown при cap → fail; после операции known/unknown > cap → failed хода.
4. `RunState.cost`/`costKnown` пересчитываются `saveRunState`; resume продолжает с накопленным.
5. Дефолтная модель `subq/subq-savant-1.4#max` документируется как «требует цены или отказа от cap».

#### Как?
Не выдумывать цену `subq`; не превращать unknown в 0. Gate ребёнка не тратит модель — его длительность/статус хранится в `child.gate`, стоимость 0 не подмешивается.

#### Зависимости и деградация
Зависит от K6/K11. Если `followUp` вернул cost undefined: ход записывается с `costKnown:false`; при cap прогон останавливается (не продолжает «как будто 0»).

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/cli-conduct.test.ts` → exit 0:
  - `--max-cost` + `subq/subq-savant-1.4#max` → exit 1 до lock/worktree, сообщение с моделью;
  - `--max-cost` + известная модель: spend ≤ cap идёт, ≥ cap останавливается; unknown останавливает;
  - сумма ходов дирижёра и детей попадает в `RunState.cost`/`costKnown`; ход ребёнка без reported cost и без цены модели → `costKnown:false`, а не 0;
  - `resolveTaskSession(projectDir, "<runId>/child-1")` находит сессию ребёнка.
- `npm test` → exit 0.

### K14 — Resume после рестарта и реконсиляция доски

- Type: exploratory
- Status: done (2026-12-20; verify: conduct suite 158/158, typecheck 0, npm test 1841/1841)
- Read: `src/v2/team.ts` (resume), `src/v2/team-state.ts`, `src/v2/cli.ts` (resume), `src/v2/pipeline.ts` (loadRunState), `invariants/team.md` (C8 recovery)

#### Зачем?
A11: счётчики, сессии и waiting восстанавливаются из артефактов; нет вывода — stop, а не молчаливый повтор. M4: crash-window spawn не должен оставлять вечную running-карточку без ребёнка в состоянии.

#### Что?
`resumeConductor(state, client, deps)`:
1. Валидировать `ConductorState.version`, фазу, детей (уникальные id, sessionID/form, статусы из перечисления).
2. Классификация детей по **outcome сессии** (`SessionInfo.outcome?: "succeeded" | "failed" | "interrupted"`, `time.busy`/`time.idle`), не по «есть вывод»:
   - `session.get()` недоступна → `lost`;
   - `outcome: "succeeded"` → `idle`;
   - `outcome: "failed" | "interrupted"` → `failed`;
   - `outcome` undefined → busy: `running`, если идёт ход (растёт `time.busy`/токены/есть новые сообщения после `lastPromptId`), иначе тоже `running` (не `lost`: отсутствие вывода самого по себе не доказывает потерю); последние сообщения обновляют только summary.
3. Ветки resume по статусу:
   - `starting` без `sessionID` (crash между intent и `session.create`) → `child.status = "failed"`, карточка `block("no output after restart: session was never created")`, заметка; повторный spawn решает дирижёр (N4);
   - `starting` с `sessionID` → классифицировать по сессии, как `running`;
   - `gating` → `idle` (gate идемпотентен по fingerprint: `result` переиспользует сохранённый gate или прогонит заново) + заметка (N5).
4. Реконсиляция доски (M4): открыть `conduct-<runId>` team, взять все не-терминальные задачи; для каждой нет child с этим `boardTaskId` → `block(taskId, actor, "no output after restart: child is not in the conductor state", token?)` + заметка. Чужие команды не трогаются (team своя).
5. Сессия дирижёра: если недоступна → `phase = "failed"` с ошибкой и exit 1 (stop), waiting не подменяется.
6. Восстановить `turns`, `childrenSeq`, `waitingSeq`, `closeAttempt`, `contractHashes`; доска открыта в projectDir.
7. `waiting` + `--answer` (hash) → доставка (K11); waiting без ответа → exit 2; иначе продолжить цикл.
8. Идемпотентность: `done`-дети не перепринимаются, карточки не дублируются (boardTaskId из состояния).

#### Как?
Тот же runId, тот же worktree и run.json; новые сессии только на новый spawn.

#### Зависимости и деградация
Зависит от K6-K13. Если run.json битый/несовместимый → `error: invalid_checkpoint` exit 1 без старта сессий (как team-state).

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts` → exit 0 на смоделированном run.json и временной доске:
  - восстановление счётчиков;
  - idle-ребёнок после рестарта (`outcome: succeeded`) → `idle`, не `running`/`lost`;
  - busy (outcome undefined, растёт busy) → `running`; failed/interrupted → `failed`; недоступная сессия → `lost`;
  - `starting` без `sessionID` → `failed` + карточка blocked;
  - `gating` → `idle`, повторный `result` переиспользует gate по fingerprint;
  - orphan running-карточка без child → blocked;
  - дирижёрская сессия потеряна → failed;
  - waiting без ответа → exit 2; повторный resume не дублирует карточки.
- `npm run typecheck` → exit 0; `npm test` → exit 0.

### K15 — Финал прогона: apply/merge, финальный gate и доска

- Type: exploratory
- Status: done (2026-12-20; verify: conduct suite 180/180, typecheck 0, npm test 1850/1850)
- Read: `src/v2/cli.ts:3322-3405` (apply/exit), `src/v2/final-gate.ts`, `src/v2/team.ts:3595-3682` (C18), `src/v2/apply.ts`, `invariants/team.md` (C16/C18)

#### Зачем?
A9 и M2: conducted worktree должен быть применён и смержен, финальный gate после merge проверен, exit 0 возможен только после успешного merge; карточка прогона закрывается `done` только тогда. Minor 8/15: failed-путь не оставляет team active, финальный gate применяет baseline.

#### Что?
Порядок в `main` после `runConductor`:
1. **Closing gate** уже прошёл в worktree (K2), `state.status = "succeeded"`.
2. `applyRun` (существующий блок `cli.ts:3322-3367`): commit/merge; `state.apply`.
   - `branch`/merge pending → exit 2, точная merge-команда печатается, финального gate нет.
3. **Финальный gate после merge** (только `merged`/`no-changes`): `finalGateDecision({baseline: {head: baseCommit, gate: RunState.baseline}, head: revParse(projectDir, "HEAD"), aborted})`; если run: `runGate(checks, projectDir)` → `applyBaseline(state.baseline, gate)` → `verdictOf` → `writeFinalGateReport` → `conductor.finalGate`. `head moved during gate` → skipped с предупреждением. Ошибка gate → failed с отчётом.
4. **Доска** (матрица исходов; exit 0 требует терминальности): перед `done` все дети обязаны быть в `done` или `cancelled` — `idle`/`failed`/`lost` сначала доводятся дирижёром (result/cancel/retry) под guard'ом closing; ложного «дети терминальны» нет:
   - exit 0 (merged + final gate passed/skipped, или in-place): карточка прогона `addMessage` с итогом → `submit`+`accept` (done); `closeTeam` (все задачи терминальны); ошибка `closeTeam` логируется и не превращает exit 0 в 1 молча;
   - merge pending (exit 2): заметка «merge pending: <command>», карточка прогона `block`; team остаётся active для resume;
   - waiting (exit 2): заметка «waiting: <вопрос>», team active;
   - failed/interrupted (exit 1): заметка с ошибкой → `cancel` карточки прогона (терминальна) → отмена/приёмка детей → `closeTeam`; ошибка `closeTeam` логируется, не маскирует exit.
5. `conductExitCode(state)` (таблица Architecture, определена в K2) с учётом `apply` и `conductor.finalGate` возвращает 0/1/2; `printHumanResult` печатает финальный gate и merge-команду.

#### Как?
Повторяет финальную последовательность team (baseline из исходного дерева, финальный gate на exit-tree, отчёт `.deus/runs/<runId>/final-gate.json`) и pipeline apply. Карточка `done` только при exit 0; при final gate failed карточка прогона cancelled/blocked с отчётом.

#### Зависимости и деградация
Зависит от K9, K13 (hash-guard перед apply/final gate) и K14 (resume). Если apply упал: exit по состоянию (`apply.status`), карточка не done. Если финальный gate failed после merge: exit 1, отчёт записан, карточка прогона и карточки детей отменяются (канон C24), rollback не делается (как team).

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/cli-conduct.test.ts` → exit 0 на fake apply/gate/board:
  - merged + final gate passed → exit 0, карточка done, team закрыта;
  - exit 0 при не-терминальном или `failed`/`lost` ребёнке невозможен (closing guard);
  - `--no-merge`/branch → exit 2, merge-команда, карточка не done, team active;
  - final gate failed → exit 1, отчёт, карточка не done;
  - head unchanged → skipped → exit 0;
  - waiting → exit 2, team active;
  - failed → exit 1, карточка cancelled, team закрыта;
  - `--no-worktree` → apply не вызывается, exit 0 после closing gate;
  - baseline применяется в финальном gate.
- `npm test` → exit 0.

### K16 — Живой e2e-smoke и evidence

- Type: exploratory
- Status: done (2026-12-20; live A/B/C on OpenCode 2.6.6, targeted 173/173, typecheck 0, npm test 1851/1851; B2/B6 вынесены в follow-up)
- Read: `.context/conductor-spike/spike.ts`, `src/v2/docs/pipelines.md` (live smoke), `AGENTS.md`

#### Зачем?
A1/A3/A4/A6 требуют evidence живой сессии, а не только fake-тестов; spike доказал механизм, но не полный режим.

#### Что?
1. Одноразовый git-фикстур в `/tmp/opencode/conduct-e2e`: `deus.json` с `checks: [{name:"ok", command:"true"}]`; `SPEC.md` с мини-задачей; `.opencode/agents/deus-conductor.md` скопирован из deus (как целевые проекты копируют роли).
2. Прогон A: `node --import tsx src/v2/cli.ts --cwd /tmp/opencode/conduct-e2e --conduct --model <дешёвая живая модель> "<задача: spawn read-ребёнка, дождаться, result, затем закончить>"` → exit 0/2, run.json, доска, транскрипт.
3. Прогон B (waiting): задача просит `needs_person` с классом 1 → exit 2; повторный запуск без ответа → exit 2; `--answer "..." --run <runId>` после остановки и нового процесса раннера → доставка в тот же `sessionID` и продолжение.
4. Прогон C (version skew): в отчёте зафиксировать реальную пару версий сервера/клиента из лога K1 (`service 2.6.6, client 2.3.2`) и что несовместимость (если симулируется) даёт fail-closed с понятным сообщением; живой сервер не ломать.
5. Ошибки и итог записать в `.context/conductor-e2e/REPORT.md`; при багах — вернуть их в карточки или завести follow-up, не править SPEC.

#### Как?
Модель и цена — из живого списка (`model.list`), `--max-cost` не задавать для `subq`; проверять по логу и run.json, а не по словам модели. Долгие таймауты не спамить.

#### Зависимости и деградация
Зависит от K1–K15. Если сервиса/модели нет: карточка остаётся блокером с причиной (не выдавать fake за live). Если LLM ведёт себя нестабильно: критерий — что handler'ы и чекпоинт отработали корректно; нестабильность модели не маскируется.

#### Как проверить?
- Прогоны выше → ожидаемый exit (0 для завершённого, 2 для waiting) и наличие `run.json` с conductor-событиями, карточек на доске, waiting-снимка.
- `--answer` после рестарта процесса → exit 0/2, тот же `sessionID` доставки.
- `.context/conductor-e2e/REPORT.md` с командами, выводом и verdict по A1/A3/A4/A6.

### K17 — Docs/ADR delta

- Type: mechanical
- Status: done (2026-12-20; verify: grep conduct 6/3/1 в ARCHITECTURE/INDEX/README, conduct tests 158/158; doc-auditor отложен)
- Files: `ARCHITECTURE.md`, `src/v2/docs/conductor.md`, `src/v2/README.md`, `src/v2/docs/team.md`, `src/v2/docs/agents.md`, `invariants/runtime.md`, `invariants/team.md`, `SYSTEM_INVARIANTS.md`, `docs/adr/0001-conductor-mode.md`, `INDEX.md`, `BACKLOG.md`

#### Зачем?
A13: постоянная документация должна отражать новый режим и решение, иначе следующий прогон спланирует conductor заново по устаревшим докам.

#### Что?
- `ARCHITECTURE.md §0`: строки компонентов conduct/session-watch и их ответственностей.
- `src/v2/docs/conductor.md`: режим, 8 тулов и схемы, авторизация по сессии, таблица автономности, waiting/answer, бюджет и ценовой пробел, доска, worktree/один писатель, version skew, границы доверия и ограничения.
- `src/v2/README.md`: ссылка на conductor.md.
- `src/v2/docs/team.md`: связь conductor ↔ доска.
- `src/v2/docs/agents.md`: роль `deus-conductor`.
- `invariants/runtime.md`: R4 conductor tool surface (auth by sessionID, no accept, serialization, cost fail-closed, waiting).
- `invariants/team.md`: C24 conductor board (child cards, final note, team close, single writer, contract hash).
- `SYSTEM_INVARIANTS.md`: строки доменов (R4/C24).
- `docs/adr/0001-conductor-mode.md`: выбор C против A/B, in-process MCP, авторизация по сессии, сериализация, один писатель, защита контракта, отложенные OS-изоляция/Steward/steer/параллельные волны, Revisit when.
- `INDEX.md`: conductor.md и ADR.
- `BACKLOG.md`: проекция состояния задачи.

#### Как?
Писать по `doc-builder`-правилам: факты и ссылки, без дублей SPEC/PLAN; инварианты только проверяемые (правило + почему + проверка).

#### Зависимости и деградация
Зависит от всех карточек (факты должны быть финальными). Если код отклонился от плана, документируется реальность, а не план.

#### Как проверить?
- `grep -n "conduct" ARCHITECTURE.md INDEX.md src/v2/README.md` → ссылки на conductor.md/ADR есть.
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts` → exit 0 (доки не сломали код).
- `manual review:` все новые инварианты проверяемы (тест/греп/строка кода), в `INDEX.md` нет orphan-документа.

## Покрытие acceptance A1–A13

| ID | Критерий SPEC (кратко) | Карточки | Evidence |
|---|---|---|---|
| A1 | `--conduct` создаёт прогон: lock `conduct`, worktree, сессия дирижёра с тулами | K2, K3, K4, K16 | run.json + лог сессии |
| A2 | Handler отказывает чужой `sessionID` | K4, K5 | unit-тест + событие `refused` в журнале |
| A3 | `spawn` создаёт дочернюю сессию с overlay роли и карточкой; event log до/после | K6, K15 | run.json + доска |
| A4 | `send` = followUp очередью, `wait` = ожидание, `result` = артефакт + gate evidence | K7, K8, K9 | транскрипт + отчёт |
| A5 | Тула `accept` нет; после рабочего ребёнка gate гоняет раннер и кладёт evidence в `result` | K4, K9 | тест списка тулов + доска |
| A6 | `needs_person` → waiting, exit 2, resume-команда; `--answer ... --run <id>` доставляет в ту же сессию, в т.ч. после рестарта | K11, K14, K16 | e2e на timeout-фикстуре |
| A7 | Автономность: класс 1 всегда человек, 2/3 по флагу, решение LLM в журнале | K10 | таблица переходов + unit-тест |
| A8 | Бюджет: стоимость дирижёра в лимите, fail-closed при неизвестной цене, preflight модели | K12 | тест на `--max-cost` |
| A9 | Доска: карточки детей, статусы, заметки, финальная заметка прогона | K6, K9, K15 | доска после e2e |
| A10 | Дирижёр правит только `PLAN.md` через тул; `SPEC.md` вне write scope | K13 | тест write scope |
| A11 | Resume: счётчики, сессии, waiting из артефактов; нет вывода — stop | K14 | resume-тест |
| A12 | Version skew проверяется на старте; несовместимость fail-closed с понятной ошибкой | K1, K16 | тест + сообщение |
| A13 | Docs delta: `ARCHITECTURE.md §0`, `invariants/runtime.md`, `src/v2/docs/*`, ADR | K17 | дифф доков |
