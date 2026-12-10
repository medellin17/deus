# Deus: conductor-режим (LLM-дирижёр с живыми сессиями)

> Статус: **дизайн, без реализации**. Идея и сравнение подходов.
> Дата: 2026-12-04
> Контекст: обсуждение «сделать в deus V2 что-то как в CanvasTTY».
> Связанные документы: [DESIGN-BOARD-IDEAS.md](DESIGN-BOARD-IDEAS.md),
> [DESIGN-LONG-HORIZON.md](DESIGN-LONG-HORIZON.md) (Steward, DAG),
> [src/v2/README.md](src/v2/README.md), [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md).

## 1. Зачем

Сейчас deus V2 — детерминированный раннер: маршрут задаёт код (пайплайн/stack),
LLM работает внутри шагов и в валидируемых слотах (планировщик `auto`, авто-лид,
swarm). Пользователь хочет добавить к этому **«conductor»: LLM, который сам ведёт
работу и запускает живые сессии**, плюс **надзор за человеком** и **control endpoint
с OS-изоляцией** — то, что есть в CanvasTTY. Встраивать — режимом внутри deus V2.

Этот документ фиксирует развилки и сравнение вариантов. Он **не** SPEC и не план:
после выбора направления его место — за `spec-interview` → `SPEC.md`.

## 2. Что берём из CanvasTTY, а что нет

Слои независимы; «как в CanvasTTY» — это не одна фича.

| Слой CanvasTTY | Берём? | Комментарий |
|---|---|---|
| Conductor: LLM держит actuator (`spawn`/`wait`/`result`) | **Да** | Ядро запроса. В деус — в валидируемом виде (§4). |
| Живые сессии-карточки (долгоживущая сессия, к которой возвращаешься) | **Да** | У деуса уже есть адресуемые сессии (`sessions.ts`). |
| Human-in-the-loop: approval уходит человеку, а не политике | **Да** | Сейчас деус отвечает политикой; нужен канал «нужен человек». |
| Control endpoint + OS-изоляция (socket/MCP + `bubblewrap`) | **Частично** | Инструменты — да; OS-изоляция упирается в владение процессом (§4). |
| Визуальный холст (Electron spatial UI) | **Позже, и другой** | Не часть conductor-режима; отдельный слой. |
| Драйвер чужих CLI (Codex/Claude/… через PTY) | **Нет (сейчас)** | Деус говорит с OpenCode-сервисом, а не с произвольными CLI. |

## 3. Факты текущего деуса (релевантные)

- **Транспорт — общий OpenCode V2-сервис, не свой процесс.** «The service owns
  authentication, so the runner never spawns or configures a server itself» —
  `src/v2/client.ts:14–17`. `Service.discover()` / `Service.ensure()` —
  `src/v2/client.ts:25–40`. **ПОДТВЕРЖДЕНО кодом.**
- **Сессии адресуемы и «живые».** `followUp`, `messageTask`, `resolveTaskSession`,
  `recordStepSession` — `src/v2/sessions.ts:337,648,703,768`. Сессия шага пишется
  в `run.json`. **ПОДТВЕРЖДЕНО кодом.**
- **LLM уже дирижирует — но в валидируемых слотах.** Планировщик
  `--pipeline auto` (1–8 шагов, схема — `src/v2/planner.ts`); авто-лид
  `--team-auto-lead` (советник без инструментов, `rework`/`escalate` —
  `src/v2/lead.ts`, README «Авто-лид»); swarm (LLM-роутинг `continue`/`handoff`/
  `final`, read-only — `src/v2/swarm.ts`). **ПОДТВЕРЖДЕНО кодом и доком.**
- **Есть механизм плагинов/инструментов OpenCode.** `.opencode/opencode.json`
  (`"plugin": ["./plugins/orchestrator-monitor.ts"]`), `.opencode/tools/search-code.ts`,
  `.opencode/plugins/orchestrator-monitor.ts`. **ПОДТВЕРЖДЕНО существование.**
  Что раннер может регистрировать MCP/tool-поверхность на конкретную сессию —
  **ГИПОТЕЗА** (не проверял `@opencode/client` 2.x).
- **Остались V1-агенты** `orchestrator-conductor`, `sub-orchestrator`
  (`.opencode/agents/`). **ПОДТВЕРЖДЕНО существование**; переиспользовать ли их — открытый вопрос.
- **Изоляция деуса — git worktree, а не ОС.** Permission-политика по докам
  «не песочница» ([`src/v2/docs/permissions.md`](src/v2/docs/permissions.md), «Границы доверия» — [`src/v2/docs/operations.md`](src/v2/docs/operations.md)).
  **ПОДТВЕРЖДЕНО доком.**

Из CanvasTTY (по докам, не запускал): оркестратор владеет PTY каждого CLI и потому
может завернуть всё дерево процесса в `bubblewrap`; approvals идут человеку
(`NEEDS_PERSON`); управление — локальный сокет + MCP-тулы `canvastty_agents`.

## 4. Ключевой узел: кто владеет процессом агента

Это развилка, от которой зависит всё остальное.

- **CanvasTTY** запускает CLI сам и владеет его PTY → может изолировать процесс ОС-песочницей.
- **Deus** подключается к уже работающему OpenCode-сервису по HTTP → **процесс агента
  ему не принадлежит**, значит завернуть его в `bwrap` «как в CanvasTTY» нельзя
  без смены модели владения. Однако API это допускает: `Service.ensure({ command, env })`
  умеет поднять/заменить сервис своей командой (§12.1); цена — отказаться от общего
  сервиса пользователя.

Отсюда три позиции по изоляции:
1. **Свой процесс под прогон:** раннер поднимает отдельный `opencode serve` (под `bwrap`),
   теряя «общий сервис» (`client.ts`). Дорого, меняет инварианты.
2. **Без OS-слоя:** остаёмся на worktree + политике; изоляция — только для подпроцессов
   gate/checks. Дешево, но «как в CanvasTTY» по изоляции не получаем.
3. **Компромисс:** изолируем то, чем реально владеем (checks, git, вспомогательные
   процессы), а модельный процесс оставляем под политикой OpenCode.

Также: **actuator другой.** CanvasTTY управляет любым CLI через PTY; деус управляет
только OpenCode-агентами через API. «Живая сессия» в деусе — это OpenCode-сессия
(структурные события), а не TUI-экран. Это и ограничение, и плюс (см. §5).

## 5. Варианты подхода

### A. Валидируемый план (deus-native, минимум)
LLM возвращает маршрут одной схемой (как `--pipeline auto`), раннер исполняет и
перепланирует по ходу. Расширение планировщика/Steward. Authority — у кода.
**Ближе всего к текущему деусу; почти дублирует Steward.**

### B. LLM-actuator через сервер инструментов (CanvasTTY-style)
Сессия-кондуктор получает tools `spawn/send/wait/observe/result/cancel`. **Раннер —
это сервер инструментов**: он валидирует каждый вызов (id агента, `cwd`, профиль,
лимиты), ведёт чекпоинт, бюджет и gate. Authority — у модели, но только внутри API,
а состояние остаётся у раннера. Это перенос `canvastty_agents` на деус.

### C. Гибрид (предварительно рекомендую как направление)
Conductor (B) ведёт живые сессии, но: изменения всё равно проходят gate/чекпоинт;
принять задачу модель не может; контракт не меняет; на развилках — `needs_person`
человеку; перепланирование — через советника без инструментов (Steward).
Власть модели — над **маршрутом**, не над **приёмкой**.

## 6. Сравнение по инженерным осям

| Ось | Сейчас (деус V2) | A. Валидируемый план | B. LLM-actuator | C. Гибрид |
|---|---|---|---|---|
| Кто держит actuator | Код | Код | LLM (в API) | LLM (в API) |
| Кто держит приёмку | Код (gate) | Код (gate) | Код (gate) | Код (gate) |
| Маршрут | Пайплайн/stack/auto | LLM, схема | LLM, свободно | LLM, свободно |
| Воспроизводимость | Высокая | Средняя | Низкая | Низкая/сред. |
| Resume | Чекпоинт на шаг | Чекпоинт на шаг | Event log вызовов | Event log + gate |
| Верификация | Машинная (checks+baseline) | Машинная | Машинная, но шагов может быть мало | Машинная |
| Изоляция | worktree + политика | то же | то же | то же (OS-слой — §4) |
| Стоимость | `--max-cost`, per-agent, fail-closed | то же | то же + стоимость кондуктора | то же |
| Человек-в-цикле | Нет канала | Нет канала | Нужен `needs_person` | `needs_person` — обязателен |
| Наблюдаемость | Артефакты/чекпоинт | то же | Живые сессии + артефакты | Живые сессии + артефакты |
| Объём работы | — | Малый | Большой | Большой |

## 7. Сравнение с разных сторон (кого что волнует)

| Сторона | A | B | C |
|---|---|---|---|
| **Пользователь (гибкость)** | Маршрут гибкий, но ведёт код | Максимум гибкости, живое вмешательство | Гибко, но на развилках спрашивают |
| **Безопасность** | Лучшая (власть у кода) | Хуже: маршрут не проверяется, нужен надзор | Промежуточная: приёмка у кода, надзор есть |
| **Сопровождение кода** | Мало нового | Новый слой (сервер tools, протокол) | Новый слой + канал человека |
| **Экономика/бюджет** | Просто: шаги известны заранее | Сложно: стоимость кондуктора, неизвестный план | Сложно, как B |
| **Воспроизводимость/отладка** | Высокая | Низкая (свободный маршрут) | Низкая |
| **Совместимость с roadmap** | Прямо совпадает со Steward | Дополняет Steward | Дополняет, но требует канала человека |
| **Риск дублирования** | Высокий (Steward делает то же) | Низкий, но новый подсистемой | Средний |

## 8. Соответствие roadmap и риск дублирования

Roadmap (`DESIGN-LONG-HORIZON.md §10`): Кирпич 4 «Steward + drift-лог» — советник
без инструментов с решениями `continue/rework/replan/escalate`. Кирпичи 2/3/6 —
DAG-параллелизм.

- Вариант **A** во многом совпадает со Steward → делать отдельно = дублировать.
- Варианты **B/C** — это уже не «умный планировщик», а **новый actuator-слой**.
  Он может использовать Steward как «мозг» перепланирования, но управляет живыми
  сессиями, чего в roadmap пока нет.
- **Честный вопрос:** conductor-режим — это шаг к DAG/Steward или параллельная ветка,
  которая отвлекает от них. Ответ нужен до SPEC. Смежный опыт (§13) подтверждает риск:
  prompt-версия conductor **уже есть** в `gemini-skills`, а попытка превратить её в
  движок состояний заброшена именно как дубль deus.

## 9. Non-goals (для этой идеи)

- Заменять детерминированный раннер на conductor. Conduct — режим рядом, не вместо.
- Electron/визуальный холст (отдельный слой, «другой» — позже).
- Драйвер произвольных CLI (Codex/Claude) через PTY — сейчас только OpenCode-агенты.
- Параллельные change-задачи и полноценный DAG — это отдельные кирпичи roadmap.
- Полный Steward — либо переиспользуем, либо явно исключаем из объёма.

## 10. Открытые вопросы (развилки)

| # | Вопрос | Владелец | Дефолт, если не решим |
|---|---|---|---|
| Q1 | Владение процессом: свой `opencode serve` под `bwrap` или общий сервис без OS-слоя? (§4) | пользователь/архитектор | Технически возможно (`Service.ensure({command})`); решить, готовы ли к отдельному сервису |
| Q2 | Канал `needs_person`: CLI-подсказка, новый TUI-режим, что-то ещё? | пользователь | Минимум: событие + печать команды ответа |
| Q3 | Стоимость кондуктора считать как `leadCost`? | архитектор | Да, fail-closed при unknown |
| Q4 | Что персистить для resume: event log вызовов? | архитектор | Event log spawn/result в `run.json` |
| Q5 | Переиспользуем `.opencode/agents/orchestrator-conductor` и `sub-orchestrator`? | пользователь | Нет; взять как референс |
| Q6 | Tool-поверхность: MCP-сервер или in-process tool-loop? | архитектор | `connectClientMcp` есть уже в 2.3.2 → MCP-поверхность |
| Q7 | Связь со Steward: conductor использует его как мозг? | пользователь | Да, советник остаётся без инструментов |
| Q8 | Выбираем A/B/C? | пользователь | C как направление, B как механизм |

## 11. Черновик целевого поведения (без реализации)

```
deus ... --conduct   (имя условное, режим внутри V2)
  Раннер владеет: project lock, worktree, бюджет, чекпоинт, gate, политика, изоляция
  ├── сервер инструментов conductor'а: spawn / send / wait / observe / result / cancel
  │     каждый вызов -> валидация + запись в event log + стоимость
  ├── сессия-кондуктор (LLM): строит маршрут, ведёт живые сессии, читает результаты
  └── канал человека: needs_person -> человек отвечает (CLI/TUI), кондуктор ждёт
  Приёмка остаётся у кода: изменения не принимаются без gate; контракт не меняется
```

Инварианты, которые conductor **не** нарушает: gate перед `done`, стоимость
fail-closed, чекпоинт/резюм, запрет accept из агентской поверхности, policy-надзор.

## 12. Материалы к разбору (первоисточники)

Собрано 2026-12-04 из установленного пакета и репозитория CanvasTTY. Отмечено, что
проверено лично, а что — гипотеза.

### 12.1. Что уже даёт OpenCode 2.x (пакет `@opencode/client` 2.3.2 в `node_modules`)

| Примитив | Файл | Что даёт conductor'у | Статус |
|---|---|---|---|
| `connectClientMcp` | `client/dist/mcp.d.ts` | Раннер отдаёт модели свои тулы по WebSocket `/api/experimental/client-mcp`; сервер — MCP-клиент; тулы видны как `<name>_<tool>`; обработчик получает `sessionID` вызвавшей сессии | ПОДТВЕРЖДЕНО (API пакета) |
| `Service.ensure({ command, env, onStart })` | `client/dist/service.d.ts` | Поднять/заменить локальный сервис своей командой (по умолчанию `opencode serve --service`) — путь к своему процессу под изоляцией | ПОДТВЕРЖДЕНО (API) |
| `Service.stop({ pty: "handoff" })`, `PtyHandoff`, `PersistentPty` | `client/dist/pty-handoff.d.ts`, `schema/dist/persistent-pty.d.ts` | Постоянные PTY переживают замену сервиса (тикет: directory/instanceID/ticket/expiresAt) | ПОДТВЕРЖДЕНО (API) |
| `Goal` (`objective/status/reason/rounds/maxRounds/stalls/boot`) | `schema/dist/goal.d.ts` | Встроенный loop «цель → продолжения» с детекцией застоя; RPC `opencode.goal` (`get`/`changed`) | ПОДТВЕРЖДЕНО (схема) |
| `Question` (`question/header/options/multiple`, `Answer[]`) | `schema/dist/question.d.ts` | Структурный вопрос человеку — готовый канал `needs_person` | ПОДТВЕРЖДЕНО (схема) |
| `Permission` (`Request{action,resources,save}`, `Reply=once\|always\|reject`, события `Asked`/`Replied`) | `schema/dist/permission.d.ts` | Тот же механизм, что сегодня гасит политика deus; можно не отвечать и пробросить человеку | ПОДТВЕРЖДЕНО (схема) |
| `SessionInbox` (`Delivery = steer\|queue`, payload text+files) | `schema/dist/session-inbox.d.ts` | «Живое вмешательство»: `steer` в текущий ход или `queue` в очередь | ПОДТВЕРЖДЕНО (схема) |
| `SessionFork` / `SessionRevert` / `SessionTransfer` | `schema/dist/session-fork.d.ts` и рядом | Ветвление/откат/перенос сессии | ПОДТВЕРЖДЕНО (схема) |
| `Mcp` (local/remote, `codemode`, timeouts), `Automation`, `Artifact`, `EventLog`, `DurableEventManifest`, `UsageLimits`, `Worktree/Workspace/Vcs`, `Credential/Connection/Integration` | `schema/dist/*.d.ts` | Тул-поверхность, планировщик, артефакты, durable-лог, лимиты, worktree, креды | ПОДТВЕРЖДЕНО (наличие модулей) |

**Вывод.** Conductor не нужно строить с нуля: тул-поверхность, живой PTY, вопрос
человеку, permission, loop целей и durable-лог уже есть в OpenCode. Вопрос — в
**композиции** и в том, **кто владеет** этими примитивами (раннер или сервис).

**Оговорка.** Клиент и схема — 2.3.2, а в доке deus о wake упоминается сервер 2.4.2.
Перед опорой на конкретику — сверить версию сервера. **ГИПОТЕЗА** (расхождение версий
не проверял).

### 12.2. Как устроен control-слой CanvasTTY (по исходникам и ADR)

Источник: `docs/adr/ADR-20260921-orchestration-mcp-rides-agent-bridge.md`,
`native/canvastty-helper/orchestration.go`, `src/main/services/agent-control/*`,
`src/main/services/isolation/*`.

- Свой демон/TCP-порт и renderer-IPC **отвергнуты**: поверхность — это **вторая
  тул-поверхность** на той же схеме «agent bridge».
- Схема: stdio MCP-хелпер (Go) ⇄ авторизованный user-local socket/pipe ⇄
  main-process gateway; одноразовая bootstrap-способность → session-scoped;
  heartbeat; ограничение размера payload; отзыв при завершении PTY.
- Тулы: `list_agents`, `spawn_agent`, `send_to_agent`, `observe_agent`,
  `get_agent_result`, `cancel_agent`.
- **Гейт по роли**: только сессии с `role=orchestrator` получают поверхность.
- **Скоуп по соединению**: вызовы ограничены `terminalSessionId`; `spawn_agent`
  родится к нему, остальные видят только его потомков; ни один тул не называет
  чужую сессию.
- **Лимиты — в `AgentControlService`** (16 детей на родителя сегодня), MCP-слой
  своих лимитов не добавляет.
- Инъекция MCP-конфига на провайдера: CLI-аргументы (Claude/Codex/Qwen),
  **inline config (OpenCode)**, временные entries (Kimi/Hermes).
- Изоляция: `src/main/services/isolation/bubblewrap.ts` (Linux),
  `seatbelt.ts` (macOS), `gitAudit.ts`.

Это и есть «вариант B» на практике: actuator у LLM, но **единственный писатель —
main-process gateway**, а поверхность появляется только у роли-оркестратора.

### 12.3. Что в deus уже переиспользуемо

| Модуль | Роль в conductor-режиме |
|---|---|
| `src/v2/sessions.ts` (`followUp`, `messageTask`) | Доставка сообщений в сессию (сейчас `queue`) |
| `src/v2/lead.ts` | Советник без инструментов → заготовка «мозга» Steward |
| `src/v2/swarm.ts` | LLM-роутинг `continue/handoff/final` — референс |
| `src/v2/permissions.ts` | Ответы на permission; для `needs_person` — просто не отвечать |
| `src/v2/gate.ts`, `team.ts`, `board.ts`, `pipeline.ts` | Приёмка, чекпоинт, стоимость, доска |
| `.opencode/agents/orchestrator-conductor.md`, `sub-orchestrator.md` | V1-наследие, референс |

**Оговорка.** Текущие `.opencode/tools/search-code.ts` и
`.opencode/plugins/orchestrator-monitor.ts` используют **V1 API**
(`@opencode-ai/plugin`, `@opencode-ai/sdk`). Для V2-поверхности нужен
`connectClientMcp`/MCP, а не V1 `tool()`. **ПОДТВЕРЖДЕНО** импортами.

### 12.4. Как это ложится на развилки

| Развилка | Что теперь известно |
|---|---|
| Q1 владение процессом | Есть `Service.ensure({ command, env })` — свой сервис под обёрткой возможен; цена — два сервиса/contention (`service-contender.ts`) |
| Q2 канал человека | Есть готовые `Question` и `Permission` — не нужно изобретать `needs_person` |
| Q4 resume | `PersistentPty` + `EventLog`/`DurableEventManifest` — персистентность даётся платформой |
| Q6 тул-поверхность | `connectClientMcp` (WebSocket) — родной механизм; MCP-сервер не обязателен |

### 12.5. Новые вопросы, всплывшие при сборе

- **NG1.** Conductor — отдельный агент (`.opencode/agents/orchestrator-conductor.md`)
  или обычная сессия с тул-поверхностью, выданной по роли (как в CanvasTTY)?
- **NG2.** Использовать встроенный `Goal`-loop OpenCode или свой цикл в раннере?
- **NG3.** `steer` против `queue`: где граница «живого вмешательства» — только
  человек, или и conductor тоже может steer?
- **NG4.** Свой сервис под `bwrap` рядом с общим сервисом пользователя: как решать
  version contention и не мешать обычным сессиям?
- **NG5.** Version skew клиент 2.3.2 / сервер 2.4.2 — зафиксировать целевую пару
  до опоры на схему.

## 13. Смежный опыт: conductor уже есть в `gemini-skills` (OpenCode V2)

Проверено по репозиторию `gemini-skills` (2026-12-04). Это тот же стек OpenCode,
поэтому опыт переносится почти напрямую.

### Что уже работает
- Скилл `agentic-orchestrator/SKILL.md` — фазовый цикл **S0–S11**, dispatch-контракт
  из пяти полей (**Goal / Context / Deliverable / Constraints / Verification hints**),
  rework-счётчики, ветки блокера, стоп-условия.
- Primary-агент `opencode/agents/orchestrator.md`: `deny edit/shell/execute/automation`
  и `deny subagent build/plan/general`; роли `architect/planner/reviewer/implementer/
  implementer-local/verifier/explore`.
- `opencode/README.md`: 7 агентов + 6 команд; границы ролей — **prompt-level** (у ролей
  полные права), жёсткий гейт только на прямых правах оркестратора. Обход через
  `explore` (`printf > file`, `python3 -c`) признан осознанным компромиссом.
- `evals/orchestrator`: сценарии + baseline-матрица модель × сценарий + **хеш промптов**
  для сравнения прогонов (OpenCode `v2.4.2`/`v2.4.3`).

### Главный урок — заброшенный full-engine
Задача `tasks/2026-11-29-opencode-orchestrator` (**Status: abandoned**): conductor
вырос в мини workflow-engine — durable state, ревизии, snapshots/hashes, cascade,
cancel/cleanup, baseline, JSON-валидаторы, 22 acceptance. Причина остановки:
«ревью генерировало новые требования быстрее, чем закрывались старые; подход
**дублирует возможности `deus V2`**». Решение «не делать»: prompt-level workflow
engine; snapshots/hashes/cascade/cancel/baseline в оркестратор.

Это прямо подтверждает §8 и разводит варианты:
- prompt-level conductor (S0–S11) — **уже сделан** и работает, но без машинных гарантий;
- durable state / чекпоинт / gate — **территория deus**; повторять их в промпт-слое =
  повторить ошибку, за которую уже заплатили (abandoned task).

### Что переиспользовать в deus conductor
- Dispatch-контракт из 5 полей — как формат вызова `spawn_agent`.
- Таблицу фаз S0–S11 и ветки блокера (`impossible|plan-defect|spec-defect`,
  `Defect class: plan|spec`) — как reference-разметку состояний.
- Разметку `Type: mechanical|exploratory` — основание выбирать локал/платную модель
  (у deus уже есть `implementer-local`).
- Формат evals (scenario + prompt-hash + model × scenario) — для приёмки conductor-режима.

### Что это меняет в разборе
- Появляется развилка **«где живёт conductor»**: prompt-агент в `gemini-skills`/OpenCode
  **или** режим в `deus V2`. Второе — осознанный шаг от промпт-энфорсмента к машинному.
- Если deus добавляет conductor, он обязан давать то, чего нет у prompt-версии:
  машинный gate, чекпоинт/resume, бюджет — иначе выходит дубль `gemini-skills`,
  за который тоже уже заплатили (abandoned task).

### Новые вопросы
- **NG6.** Conductor для `gemini-skills` и для `deus V2` — один и тот же или разные?
  Если разные — где граница (prompt-цикл vs code-раннер)?
- **NG7.** Целевая версия: evals гонялись на сервере `2.4.2`/`2.4.3`, в `node_modules`
  клиент `2.3.2`. Зафиксировать пару клиент/сервер до опоры на схему (§12.1).
