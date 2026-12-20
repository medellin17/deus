# Отчёт живого e2e (K16)

- Дата: 2026-12-20
- Фикстур: `/tmp/opencode/conduct-e2e` — одноразовый git-проект: `deus.json` с
  `{"checks":{"ok":"true"}}` (реальный формат конфига — объект name→command, не
  массив, как shorthand в карточке), мини `SPEC.md`, `greet.ts`, `README.md`,
  `.opencode/agents/deus-conductor.md` скопирован из deus.
- Модель: `subq/subq-savant-1.4#max` (согласована). `--max-cost` не задавался:
  цены subq нет в `MODEL_PRICES`.
- Версии: сервис OpenCode **2.6.6** (`opencode --version` → `opencode v2.6.6`),
  клиент `@opencode/client` **2.3.2** (пин в `package.json`). Каждый прогон
  печатает: `OpenCode service 2.6.6 matches @opencode/client 2.3.2 (major 2)`.
- Node 26.13.1, `@opencode/client` 2.3.2, сервис живой весь прогон.

## Команды и результаты

Базовый вызов (из корня deus):

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/conduct-e2e --conduct \
  --model subq/subq-savant-1.4#max "<задача>"
```

| # | Прогон | Exit | Ключевой вывод | Где смотреть |
|---|---|---|---|---|
| A-1 | первая попытка на свежем каталоге | 1 | `error: no agents available for /tmp/opencode/conduct-e2e: the server returned an empty agent list` | `/tmp/opencode/conduct-e2e-A.log` |
| A-2 | повтор | 2 | `spawn` трижды упал: `Expected a string starting with "msg_" at ["id"]`; waiting-снимок (вопрос класс 1) | `.deus/runs/run-20261220T194308345Z/` |
| A-3 | после фикса B1 | **0** | `spawn → wait → result`, ребёнок `done`, gate passed, `apply: no changes` | `.deus/runs/run-20261220T195112280Z/` |
| B-1 | `needs_person klass=1` | 2 | waiting, вопрос `Продолжать разведку SPEC.md?`, напечатаны resume/answer команды | `.deus/runs/run-20261220T195208461Z/` |
| B-2 | повтор `--conduct --resume <id>` без ответа | 2 | тот же waiting-снимок, сессия не трогалась, новой работы нет | stdout |
| B-3 | `--answer "..." --run <id>` отдельным процессом | **0** | ответ доставлен в тот же `sessionID`, `phase: active → closing → done`; два conductor-шага в одной сессии | `.deus/runs/run-20261220T195208461Z/run.json` |
| D | после фикса B1, до фикса B5 | 2 | `child-1 failed: Prompt message ID conflicts with an existing durable record: msg_conduct-child-1-1` | `.deus/runs/run-20261220T195439602Z/` |
| E | после фикса B5 | **0** | чисто: ребёнок `done`, gate passed, доска закрыта без warning'ов | `.deus/runs/run-20261220T195721215Z/` |

Проверки кода:

| Команда | Exit | Результат |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test` | 0 | `tests 1851`, `pass 1851`, `fail 0` |
| `node --import tsx --test src/__tests__/v2/client-version.test.ts` | 0 | 8 pass (прогон C) |
| `node --import tsx --test src/__tests__/v2/{conduct,conduct-tools,cli-conduct}.test.ts` | 0 | 167 pass |
| `node --import tsx --test src/__tests__/v2/agents.test.ts` | 0 | 6 pass |

## Найденные баги

### B1 (блокирующий, исправлен): сервер отклоняет id промпта

- Evidence: `run-20261220T194308345Z/conduct-events.jsonl` — `spawn` → `end detail:"error"`
  три раза; summary детей в `run.json`: `Expected a string starting with "msg_" at ["id"]`.
- Причина: `src/v2/conduct.ts` передавал в `followUp` смысловые id
  (`conduct-<child>-1`, `conduct-answer-<waiting.id>`), а `sessions.ts` шлёт их как
  id пользовательского сообщения `session.prompt`; сервер требует сервисный id
  (`msg_…`). Падал и первый промпт ребёнка, и ответ человека.
- Фикс: `serviceMessageId()` в `conduct.ts` — стабильные id с префиксом `msg_`.
- Live-проверка: `msg_conduct-test-1` принят сервером и лёг в user-сообщение.

### B5 (блокирующий, исправлен): id не уникален между прогонами

- Evidence: прогон D, `child-1.summary`: `Prompt message ID conflicts with an existing
  durable record: msg_conduct-child-1-1` (тот же id уже использован в прогоне A-3).
- Фикс: id включает `runId`: `msg_conduct-<runId>-<childId>-1`,
  `msg_conduct-answer-<runId>-<waiting.id>`.
- Live-проверка: прогон E (второй успешный прогон в том же проекте) — exit 0,
  `lastPromptId: msg_conduct-run-20261220T195721215Z-child-1-1`.

### B4 (исправлен): общий execution-ref карточки прогона на доске

- Evidence: прогон B-3, warning'и `conduct board accept run card failed:
  execution reference is already attached: conduct/run` и `close team failed:
  team has 1 non-terminal task(s)`; карточка прогона осталась `claimed`, команда active.
- Причина: `driveConductCardToDone` использовал константу `conduct/run`, а в
  `board_tasks.execution_ref` стоит UNIQUE; предыдущий успешный прогон (A-3) уже
  занял её.
- Фикс: `conduct/<runId>` (передаётся параметром). Live-проверка: прогон E
  закрыл карточку и команду без warning'ов.

### B3 (исправлен): первый `agent.list` на свежем каталоге пуст

- Evidence: A-1 (exit 1), затем та же команда сразу работает. Пробы на новых
  каталогах: первый вызов `count 0`, следующий `count 16`; `scoped 0 → default 16
  → scoped-again 7`. Сервис лениво инициализирует location.
- Фикс: в `fetchAgents` (`src/v2/agents.ts`) после пустых scoped и default — один
  bounded retry (750 ms) scoped-списка, затем прежняя ошибка. Тест: «retries once
  when a fresh location is still initializing».

### B2 (design gap, НЕ исправлен): failed-ребёнок терминален, а закрытие требует rework

- Evidence: прогоны A-2 и D. После failed-спавнов дирижёр получает отказы
  `cancel`/`send`/`wait`/`result` → `terminal children are immutable`, но
  `decideClosing` (`src/v2/conduct.ts:729`) возвращает `rework`, пока есть
  `failed`/`lost`. Прогон с одним failed-ребёнком не может дойти до `done`:
  только waiting или failure. Оба прогона повисли в waiting с вопросом человеку.
- Нужно решение: разрешить `cancel`/retry failed-детей или считать failed
  закрываемым с фиксацией провала. Возвращено в план (follow-up).

### B6 (НЕ исправлен): conduct не сохраняет `baseCommit`

- Evidence: `run.json` conduct-прогонов: `baseCommit: null`; `cli.ts` передаёт
  `baseCommit` в `runPipeline`/`runStack`, но не в `runConductor`; `runConductor`
  его не пишет в state.
- Следствия: `runConductFinalGate` всегда `skipped (no run baseline)` (видно в
  каждом прогоне), т.е. финальный gate conduct живьём не работает; `applyRun`
  без `baseCommit` не мержит, а отдаёт branch («base commit is unknown»,
  `apply.ts:391`) — ГИПОТЕЗА по коду, живым change-прогоном не проверялась.
- Рекомендация: follow-up карточка (K15/K11), проверить change-прогоном.

## Вердикт по acceptance

| ID | Вердикт | Evidence |
|---|---|---|
| A1 (`--conduct` создаёт прогон: lock conduct, worktree, сессия с тулами) | **ПОДТВЕРЖДЕНО** | `run.lock` во время прогона: `{"pid":…,"runId":"run-20261220T195439602Z","kind":"conduct"}`; `worktree: …/worktrees/<runId> (base d37e09d)`; `conductor session: ses_…`; `run.json` с `conductor.sessionID` |
| A3 (`spawn` → дочерняя сессия, карточка, event log до/после) | **ПОДТВЕРЖДЕНО** | A-3/E: `conduct-events.jsonl` `start/end` для `spawn`; `children[0].sessionID`, `boardTaskId`; доска `task/created→claimed→started→submitted→accepted` |
| A4 (`send`=queue, `wait`, `result`=артефакт+gate) | **ПОДТВЕРЖДЕНО частично** | A-3/E: первый промпт доставлен через `followUp` (`delivery: queue`), `wait` ok, `result` ok; артефакты `conduct/child-1-result.md`, `child-1-gate.json` (gate passed). Отдельный `send` живым не проверен — отказывал только терминальным детям; тот же runtime-путь `sessions.followUp` |
| A6 (`needs_person` → waiting, exit 2, resume; `--answer` в ту же сессию после рестарта) | **ПОДТВЕРЖДЕНО** | B-1 exit 2; B-2 повтор exit 2 без сессии; B-3 новый процесс → `--answer` → тот же `ses_d6afd0badffe1f0qGNeWNzHfqt` в двух шагах `run.json`, `answer delivered for wait-1`, финал exit 0 |
| A9 (доска) | **ПОДТВЕРЖДЕНО** | A-3/E: карточки детей и прогона `done`, команда `done`; waiting-прогоны оставляют заметки и активную команду |
| A12 (version skew) | **ПОДТВЕРЖДЕНО для live-пары** | 2.6.6/2.3.2 → `ok (major 2)`; несовместимость симулирована unit-тестом: major mismatch → `error` с обеими версиями, `compatible:false` → `error`; живой сервис не ломался |

## Ограничения и риски

- Нестабильность LLM: все выводы выше сделаны по `run.json`, `conduct-events.jsonl`,
  доске и exit-кодам, не по словам модели.
- `send`, change-ребёнок и реальный merge живыми не проверены (read-разведка).
- Waiting-прогоны A-2 и D остались в фикстуре как evidence; lock'ов не держат.
  Доска фикстуры хранит историю всех прогонов.
- B2 и B6 требуют решения планировщика, не молчаливого фикса.

## Изменённые файлы (фиксы)

- `src/v2/conduct.ts` — `serviceMessageId`, id с `runId`, `conduct/<runId>` execution-ref.
- `src/v2/agents.ts` — bounded retry пустого agent-list.
- `src/__tests__/v2/conduct.test.ts`, `cli-conduct.test.ts`, `agents.test.ts` — ожидания под новые id и тесты retry/execution-ref.
