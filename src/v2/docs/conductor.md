# Conductor (`--conduct`)

Режим, в котором LLM-дирижёр ведёт маршрут открытой задачи живыми дочерними
сессиями, а раннер владеет состоянием, бюджетом, политикой, gate, worktree и
доской. Дирижёр действует через восемь тулов раннера, а также читает проект,
правит контракт и `.context` и запускает ограниченный shell по permission-профилю
(ниже). Код по-прежнему пишут только дети; приёмка остаётся у кода.

Режим стоит рядом с pipeline/stack/team, а не вместо них. Контракт задачи —
[SPEC.md](../../../SPEC.md) и [PLAN.md](../../../PLAN.md); решения с альтернативами —
[ADR 0001](../../../docs/adr/0001-conductor-mode.md) и
[ADR 0002](../../../docs/adr/0002-conductor-contract-edit.md) (аммендирует 0001).

## CLI

```bash
deus --cwd <project> --conduct "<task>"
deus --cwd <project> --conduct --resume <runId>
deus --cwd <project> --answer "<text>" --run <runId>
deus --cwd <project> --conduct --resume <runId> --autonomy balanced
```

- `--run <id>` — алиас `--resume` (одно поле; оба флага с разными значениями —
  ошибка).
- `--autonomy strict|balanced|auto` (default `auto`) принимается с `--conduct`
  или на conduct-resume; явный флаг на resume перезаписывает сохранённый уровень.
- `--answer` требует waiting-checkpoint и `--run`/`--resume`; на не-conduct
  прогоне и на прогоне, который не ждёт ответа, отказ до создания `.deus` и
  сессий.
- `--conduct` не комбинируется с другими режимами и флагами прогона
  (`--pipeline`, `--direct`, `--agent`, `--from-plan`, `--plan-only`,
  `--team-run`, `--team-add`, `--swarm`, `--board*`, `--wake*`, `--smoke`,
  `--prune`, `--mission`).
- Голый `--resume` conduct-прогона работает: режим берётся из checkpoint'а.

## Владение и границы доверия

- **Единственный писатель состояния — раннер.** Модель меняет мир через
  handlers восьми тулов и через permission-профиль своей сессии (`edit`
  контракта и `.context`, ограниченный `shell`); `run.json.conductor` и доска
  принадлежат раннеру, дочерние сессии производны.
- **Тул-поверхность MCP видна всем сессиям каталога** (spike 2026-12-20).
  Поэтому каждый handler первым делом проверяет
  `ctx.sessionID === conductor.sessionID`: чужой вызов получает `isError`,
  событие `refused` в журнал и не меняет состояние. Это единственный рубеж
  авторизации тулов.
- **Аргументы валидирует handler.** MCP-клиент их не проверяет: схемы тулов,
  длины строк, потолки детей, живой список агентов, `cwd`/workspace и бюджет
  проверяются на границе (`conduct-tools.ts`).
- **Оверлей дирижёра** (`CONDUCTOR_SESSION_PERMISSIONS`): `read` разрешён, кроме
  секретов (`.env*`, ключи, `.ssh/.aws/.gnupg`); `edit` только `SPEC.md`,
  `PLAN.md` в корне workDir и нормализованный `.context/**`; `shell` по
  умолчанию `ask`, `allow` только одиночная read-only git-команда
  (`status|diff|log|show`) без метасимволов и опасных git-опций; разрушительные
  команды и секреты `deny`; `subagent`, сеть, `skill`, `external_directory`,
  `execute`, `automation` `deny` (собственные MCP-тулы `deus-conductor_*`
  разрешены по имени). Сервер применяет последнее совпадение, поэтому широкие
  правила идут первыми; локальная `decideConductorPermission` — второй рубеж с
  precedence deny > allow > ask и нормализацией путей (`..`-traversal,
  абсолютный путь вне `workDir`, symlink → deny).
- **Контракт больше не только у человека.** `SPEC.md`/`PLAN.md` правит дирижёр
  прямым `edit`; на границе завершённого хода без активного change-ребёнка
  раннер принимает правку (`contract-edited`, approval `direct`): `PLAN.md`
  всегда, `SPEC.md` в `balanced`/`auto`. В `strict` правка `SPEC.md` уходит в
  waiting `spec-approval`: хэш не двигается, пока человек не ответит `принять`
  (хэш фактического файла + снимок) или `отклонить` (файл восстанавливается из
  снимка последней принятой версии). Внешняя или детская правка между ходами
  по-прежнему даёт `contract-changed` runner-waiting с пере-базой хэшей по
  `--answer`.
- **`.context` создаёт раннер**, не модель: реальный каталог до первой сессии,
  `lstat` отвергает symlink или не-каталог. Каталог не контракт (не
  хэшируется) и исключён из worktree per-worktree exclude; общий
  `.git/info/exclude` не меняется.
- **Дочерние оверлеи не меняются.** Read-ребёнок получает `READ_ONLY_RULES` (и
  те же read-only матчеры в policy-loop его `wait`); change-ребёнок — обычный
  `SESSION_OVERLAY` плюс contract deny (`SPEC.md`, `PLAN.md`, `plan.json` —
  только чтение). `PermissionPolicy` deus остаётся `allow|deny`.
- `observe` читает `PLAN.md` через ту же realpath-проверку, что и `plan_update`:
  симлинк наружу не отдаёт содержимое цели.
- Это **не песочница**: shell матчится по тексту команды, а не по argv;
  allow-лист узкий, но обход через обёртки (`xargs`, `base64 -d | sh`) не ловится
  permission'ом. Настоящая защита контракта — hash-guard (принятый хэш), кода —
  change-ребёнок и gate.

## Состояние и артефакты

- `RunState.conductor` (`ConductorState`, version 1) в
  `.deus/runs/<runId>/run.json`: `phase` (`active|waiting|closing|done|failed`),
  `sessionID`, `agent`, `model`, `autonomy`, `teamId`, `runCardId`,
  `contractHashes` (принятый контракт), `children`, `events`, `waiting`,
  `finalGate`, `handledConductorPermissionIds` (bounded 50),
  `pendingTurn` (`{promptId, baseline?}`), `turnBaseline`/`turnInFlight`,
  счётчики (`turns` инкрементится и при уходе в `shell-ask`: приостановленный
  ход остаётся ходом).
- `waiting` получает `reason` (`contract-changed|shell-ask|spec-approval`),
  `requestId`/`command` (shell-ask), `file`/`hashBefore`/`hashAfter`
  (spec-approval). Новые события журнала: `contract-edited`,
  `contract-edit-rejected`, `spec-edit-pending`, `spec-approval-answer`,
  `shell-answer`, `shell-ask-denied`, `shell-denied`, `shell-ask-expired`.
- `<runDir>/contract/{SPEC,PLAN}.md` — снимок последней принятой версии
  (отсутствие файла = `absent`) для strict-отката: хэш и снимок берутся из
  одного чтения, и каждый путь, двигающий принятый хэш, пере-стейджит снимок.
- `.deus/runs/<runId>/conduct-events.jsonl` — полный append-only журнал; в
  `run.json` хранятся последние 500 событий (поля ≤ 300 символов), поэтому
  audit не теряется, а checkpoint остаётся ограниченным.
- Доска: команда `conduct-<runId>`, карточка прогона и карточки детей.
- `ConductChild.status` — одна энумерация: `starting`, `running`, `idle`,
  `gating`, `done`, `failed`, `cancelled`, `lost`; таблица переходов
  `CONDUCT_CHILD_TRANSITIONS` в `conduct-tools.ts`. `failed` оживает один раз
  через `send` (rework, вторая попытка), `lost` не оживает; `cancel` закрывает
  `failed`/`lost` и освобождает слот.

## Восемь тулов

Точные JSON-схемы — `CONDUCT_TOOL_DEFINITIONS` в
[`src/v2/conduct-tools.ts`](../conduct-tools.ts). MCP-сервер называется
`deus-conductor`, инструменты видны модели как `deus-conductor_<tool>`.

| Тул | Аргументы | Что делает |
|---|---|---|
| `spawn` | `title` 1..200, `goal` 1..8000, `done_when?` ≤ 2000, `agent` (живой список), `model?` (`provider/model[#variant]`), `mode?` `read`\|`change` (default `read`) | Карточка на доске → intent в состоянии → claim/start → дочерняя сессия с overlay роли → `sessionID`, baseline и `pendingPromptId` персистятся до первого промпта → первый промпт очередью. Change-ребёнок занимает единственный слот. |
| `send` | `child`, `text` 1..8000 | `idle → running` под замком и `followUp` очередью. `failed` оживает так один раз (вторая попытка); после неё отказ. Второй не-терминальный change-ребёнок блокирует. |
| `wait` | `child`, `timeout_ms?` 1000..600000 (default 120000) | Ждёт завершения текущего хода ребёнка, отвечая на его permission по политике. Таймаут — не ошибка: `still running`. |
| `observe` | `child?` | Срез: фаза, автономность, waiting, дети (id/status/agent/mode/board/gate/summary), бюджет, текст `PLAN.md` (обрезан) и путь `SPEC.md`. Мир не меняет. |
| `result` | `child` | `idle → gating`, gate по fingerprint дерева (кэш повторного gate), `applyBaseline`, board submit. `accept` делает код и только при `passed`; failed/skipped оставляют ребёнка в `idle`, карточку в `review`. |
| `cancel` | `child`, `reason` 1..500 | `session.interrupt`, карточка → cancelled, статус ребёнка → `cancelled`. Записывает стоимость прерванного хода, если её удалось снять. |
| `needs_person` | `question` 1..2000, `class` 1\|2\|3, `options?` ≤ 5 по ≤ 200 | По таблице автономности: waiting-снимок и остановка либо указание решить самому. Объявленный класс и решение пишутся в журнал. |
| `plan_update` | `markdown` 1..100000, `mode?` `append`\|`replace` (default `append`), `reason` 1..500 | Точечная правка `PLAN.md`: `<workDir>/PLAN.md`, атомарно, с hash до/после; остаётся, но больше не единственная легальная запись — прямой `edit` контракта разрешён оверлеем. |

`accept` и `steer` отсутствуют по построению: приёмка у gate, живое
вмешательство в середину хода остаётся человеку. Прямой `edit`
`SPEC.md`/`PLAN.md`/`.context/**` и `shell` идут не тулом, а permission-профилем
сессии дирижёра.

## Авторизация, сериализация, один change-ребёнок

- Все mutating check-then-act секции сериализуются одним async-мьютексом
  (`withConductLock`, promise-chain как team merge lock). Валидация mutating
  вызова повторяется под замком: между первым чеком и захватом состояние могло
  измениться.
- Длинные операции (ход ребёнка, gate, доставка) замок не держат: под ним
  делается переход статуса и checkpoint, результат применяется только при
  неизменившемся `child.generation`. Отмена или другой переход поднимает
  generation, и опоздавший результат отбрасывается событием `stale-result`.
- В дереве одновременно работает **один не-терминальный change-ребёнок**:
  `spawn`, `send` и `result` отказывают, пока есть другой change-ребёнок в
  `starting`, `running`, `idle` или `gating`. `starting` включён намеренно:
  карточка и сессия создаются вне замка.
- `cancel` не применяет результат долгой операции к изменившемуся ребёнку:
  при гонке с `send` старт хода фиксируется, а стоимость отменённого хода
  пишется как unknown, не теряется.
- `wait` сериализуется по ребёнку; уже отвеченные permission-id хранятся в
  `handledPermissionIds` (последние 50) и восстанавливаются на resume, поэтому
  два параллельных wait не отвечают на один запрос дважды.

## Автономность

Класс объявляет модель; раннер механически удерживает класс 1 там, где у него
есть власть (`SPEC.md` в `strict` ждёт подтверждения человека, `accept` нет,
бюджет проверяется, directory проверяется), и журналирует объявленный класс.
Таблица `decideNeedsPerson`:

| autonomy \ class | 1 (контракт, необратимое, бюджет, scope) | 2 (маршрут/переделка) | 3 (рутина) |
|---|---|---|---|
| `strict` | wait | wait | wait |
| `balanced` | wait | wait | continue |
| `auto` (default) | wait | continue | continue |

## Waiting и ответ

- `needs_person`, который таблица переводит в `wait`, и `shell-ask`/
  `spec-approval` пишут снимок `waiting` (`id` вида `wait-N`, вопрос, класс,
  options, `origin`, `reason`), заканчивают ход и дают exit 2. Печатаются точные
  resume- и answer-команды.
- `--resume` без ответа только печатает вопрос и команды: сессия не трогается.
- Для waiting `origin: "conductor"` `--answer` доставляется в ту же сессию
  очередью со стабильным сервисным id `msg_…`; после доставки снимок очищается.
- Для runner-waiting ответ интерпретирует раннер, а не модель:
  - `contract-changed` (внешняя/детская правка): пере-база обоих хэшей и
    пере-стейдж снимка; текст дирижёру не доставляется;
  - `shell-ask`: `разрешить|allow|да` → ровно один `permission.reply once`,
    любой другой текст → `reject`. Перед ответом раннер проверяет, что запрос
    ещё pending: authoritative «нет запроса» → `shell-ask-expired`, шаг хода и
    продолжение; timeout/5xx → waiting сохраняется, ответ не применяется,
    повтор безопасен. После ответа приостановленный ход дожидается под новым
    turn-контекстом с новым deadline; новый ask в том же ходе снова даёт
    `shell-ask` без второго инкремента `turns`;
  - `spec-approval`: `принять` берёт фактический файл, двигает хэш и
    пере-стейджит снимок; `отклонить` восстанавливает файл из снимка (или
    удаляет при `absent`), хэш прежний; вопрос предупреждает, что `отклонить`
    откатит файл к последней принятой версии; прочий ответ — отказ без
    изменения состояния.
- Идемпотентность по sha256 текста: повтор с тем же текстом не шлёт второе
  сообщение/reply, другой текст для того же waiting id получает отказ.
  Исчезнувший permission-запрос не подвешивает прогон; ошибки чтения списка или
  reply не считаются «запроса нет».
- Пока прогон ждёт, все тулы кроме `observe` отказывают (проверка в
  `checkConductCall` под мьютексом, поэтому параллельный вызов не проскакивает).

## Бюджет и ценовой пробел

- Каждый платный ход пишется `StepExecution` в `RunState.steps`: ход дирижёра —
  `stepId: "conductor"`, ход ребёнка — `stepId: <child.id>`. Поэтому
  `totalCost`/`isRunCostKnown` видят и дирижёра, и детей, а
  `resolveTaskSession` находит сессию по `executionRef`.
- Неизвестная стоимость никогда не превращается в ноль. С `--max-cost`
  неизвестная цена модели или неизвестная потраченная сумма отказывают до
  платной работы; ход, завершившийся сверх потолка, валит прогон (в том числе
  сразу после `wait`, записавшего стоимость ребёнка). С `--max-cost`
  одновременно допускается один оплачиваемый ход ребёнка: остальные `spawn`/`send`
  отказывают, пока он `starting`/`running`.
- Ход, переживший рестарт раннера, атрибутируется по персистентному baseline
  (`turnBaseline` ребёнка и дирижёра) и `session.get`; если стоимость снять нельзя,
  пишется шаг с `costKnown: false`, а не ноль.
- Ход, приостановленный `shell-ask`, сохраняет baseline в `pendingTurn`: на
  ответе/expired/orphan-разборе пишется один шаг по baseline и `sessionInfo`
  (или unknown, никогда 0), waiting и `pendingTurn` очищаются одной
  персистенцией. Timeout пост-ответного ожидания прерывает сессию, чтобы
  поздняя стоимость не уехала в следующий baseline.
- Модель дирижёра: `--model` → `deus.json.model` →
  `subq/subq-savant-1.4#max` (`CONDUCT_DEFAULT_MODEL`). У `subq` нет записи в
  `MODEL_PRICES`, поэтому `--max-cost` с моделью по умолчанию честно падает на
  preflight: нужна цена или отказ от cap; цена не выдумывается.
- Потолки: 8 активных детей, 32 всего, 60 ходов дирижёра, 3 попытки
  закрывающего gate. «Активный» = статус не из `done|failed|cancelled|lost`.

## Доска

- Команда прогона — `conduct-<runId>`; карточка прогона (`runCardId`) и по
  карточке на ребёнка. Все карточки создаёт и двигает раннер.
- `execution_ref` уникален в `board_tasks`: карточка прогона — `conduct/<runId>`,
  ребёнок — `<runId>/<childId>`.
- `result` кладёт gate-evidence на карточку ребёнка; `accept` возможен только
  после `passed`. Заметки о spawn/send/cancel/rework идут на карточку.
- Карточка прогона: `done` и закрытие команды только при exit 0; при exit 2 с
  непринятым merge — `blocked` и команда остаётся active; при waiting — только
  заметка; при exit 1 — отмена карточки и закрытие команды, если нет живой
  дочерней сессии и ожидающего вопроса.

## Worktree, финал и exit-коды

- Прогон берёт общий project lock с видом `conduct`, затем обычный worktree
  (или работает in-place с `--no-worktree`). Один change-ребёнок пишет дерево.
  Перед первой сессией раннер готовит `<workDir>/.context`: создаёт реальный
  каталог, `lstat` отвергает symlink/не-каталог (fail-closed), в worktree
  настраивает per-worktree exclude (`extensions.worktreeConfig` +
  worktree-local `core.excludesFile`); tracked `.context` в worktree —
  fail-closed, в in-place — предупреждение (раннер там не коммитит).
- Closing gate идёт в worktree против baseline прогона. Затем `applyRun`:
  merge/ветка/без изменений. Финальный gate идёт после merge в projectDir
  против `baseCommit` + baseline прогона, никогда против двигающегося дерева.
- Перед apply контракт проверяется в обоих деревьях: worktree обязан совпадать
  с принятым хэшем, projectDir может держать версию из `baseCommit` (merge ещё
  не выполнен) или принятую; иначе `contract-changed`. После merge финальный
  gate проверяет projectDir против принятого хэша, а снимок
  `<runDir>/contract/` пере-стейджится на каждом пути движения хэша.
- Exit-коды (`conductExitCode`):

| Условие | Exit |
|---|---|
| `waiting`/`blocked` | 2 |
| `failed`/`interrupted` | 1 |
| `succeeded`, worktree, apply не `merged`/`no-changes` (ветка, merge pending) | 2 |
| финальный gate `failed` | 1 |
| иначе (merged + passed/skipped финальный gate, или in-place) | 0 |

- `--no-worktree` не делает apply и финальный gate; после closing gate успех даёт 0.
- `--no-merge` оставляет ветку: exit 2 и точная команда merge на карточке прогона.
- Финальный gate `skipped` (HEAD не сдвинулся, нет baseline, HEAD не читается,
  сдвинулся во время гейта) не заявляет pass и не даёт exit 1 сам по себе;
  маркер `finalGate` хранит последний реально прогнанный вердикт.

## Resume

- CLI валидирует conduct-checkpoint до работы, затем `resumeConductor`:
  счётчики восстанавливаются из артефактов (id детей и waiting), недостающие
  contract hashes снимаются заново с пере-стейджем снимка. Orphan
  `pendingTurn` без waiting (падение между очисткой waiting и завершением
  ожидания) атрибутируется по baseline или пишется unknown (никогда 0) и
  очищается одной персистенцией; `pendingTurn` при открытом `shell-ask`
  сохраняется до ответа/expired, а старый блок `turnInFlight || turnBaseline`
  для него пропускается.
- Дети классифицируются по outcome сессии, а не по «есть вывод»: `succeeded →
  idle`, `failed|interrupted → failed`, сессия недоступна → `lost` + карточка
  blocked, `gating → idle` (gate переиспользуется по fingerprint), `starting`
  без сессии → `failed` + карточка blocked, `busy`/тихая сессия остаются
  `running`.
- Карточки команды, которых нет в состоянии, блокируются как orphan
  («no output after restart»). Доска не открывается заново молча: потерянная
  сессия дирижёра останавливает прогон, waiting-снимок сохраняется.

## Version skew

На старте, до project lock, раннер сравнивает версию клиента
`@opencode/client` с версией живого сервиса: `compatible === false` от самой
библиотеки или разный major — ошибка с обеими версиями; нечитаемая версия —
предупреждение. Проверенная живая пара: сервис 2.6.6, клиент 2.3.2 → ok
(major 2).

## Ограничения

- Тул-поверхность видит весь каталог, авторизация по `sessionID` и
  permission-профиль по тексту команды/пути — не песочница; OS-изоляция (свой
  `opencode serve`, `bubblewrap`) отложена.
- R1: внешняя правка контракта человеком во время хода дирижёра без активного
  change-ребёнка будет атрибутирована дирижёру (по hash-разнице не отличить);
  митигация — журнал `contract-edited` с хэшами и `strict` для контроля `SPEC.md`.
- R2: shell матчится по тексту, не по argv; allow-лист узкий (4 read-only git
  команды), textconv/porcelain-вывод read-only git документируются как
  ограничение.
- `idle` change-ребёнок после завершённого хода блокирует атрибуцию во всех
  последующих ходах до accept/cancel (fail-closed).
- Внутриходовые `result`/`plan_update` после правки контракта сравнивают с
  принятым хэшем до boundary-атрибуции → `contract-changed` (fail-closed):
  после правки контракта ход нужно завершать, а не звать их в том же ходе.
- Ход только со встроенными тулами (`read`/`edit`/`shell`) считается ходом без
  тулов раннера и может закрыть маршрут: такой ход завершают вызовом тула
  раннера или `needs_person`.
- Один change-ребёнок: параллельные change-волны потребуют отдельного worktree
  на ребёнка, это смена модели владения.
- `steer` дирижёру не дан; Steward-советник отложен, журнал событий и
  `RunState.steps` — точка его подключения.
- Живой e2e 2026-12-20 подтвердил read-разведку, ожидание/ответ после рестарта
  процесса и доску; `send`, change-ребёнок и реальный merge живьём не
  проверены (evidence: `.context/conductor-e2e/REPORT.md`).
- Поведение LLM-дирижёра недетерминировано: критерий готовности — `run.json`,
  журнал и exit-коды, а не слова модели.

---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
