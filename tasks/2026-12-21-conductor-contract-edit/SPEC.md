# SPEC: Паритет дирижёра conduct с orchestrator-strong — прямая правка контракта и ограниченный shell

> Task: 2026-12-21-conductor-contract-edit
> Status: active — confirmed by the owner 2026-12-21
> Project: existing
> Architecture: ARCH-2
> Образец: `gemini-skills/opencode/agents/orchestrator-strong.md` (frontmatter `permissions`).

## 1. Проблема

Сейчас дирижёр conduct-прогона умеет только восемь тулов раннера: `edit`, `read`
и `shell` ему запрещены целиком (`CONDUCTOR_SESSION_PERMISSIONS` =
`LEAD_DENY_RULES` + `CONTRACT_DENY_RULES`, `src/v2/conduct.ts:161-164`,
`src/v2/lead.ts:21-30`). Контракт (`SPEC.md`, `PLAN.md`) принадлежит человеку:
`SPEC.md` не пишет никто, `PLAN.md` меняется только `plan_update`
(`conduct.ts:3606-3635`). Любое изменение файла контракта вне `plan_update`
останавливает прогон в runner-waiting (`hashContract`/`contractChanges`/
`ContractChangedError`, `conduct.ts:419-480`, проверки в цикле
`conduct.ts:3792-3799`, перед `result-accept` `conduct.ts:3444-3452`, перед
закрытием `conduct.ts:3959-3962`, перед apply и финальным gate
`cli.ts:3647-3662`, `conduct.ts:1192-1200`).

Пользователь хочет приблизить дирижёра к сильному оркестратору
`orchestrator-strong`: тот сам читает, пишет `SPEC.md`, `PLAN.md` и заметки в
`.context/`, сам проверяет evidence; код пишут только агенты; `shell` разрешён
по профилю (ask по умолчанию, allow на read-only git, deny на разрушительные
команды); `subagent` запрещён. Без этого conduct-дирижёр не может сам уточнить
контракт и увидеть файлы, а `plan_update` не покрывает правку SPEC и заметки.

## 2. Пользователи и сценарии

- **Сценарий 1 (основной, balanced/auto).** Дирижёр во время хода читает
  `SPEC.md`/`PLAN.md`, правит `PLAN.md` или `SPEC.md` прямым `edit`, пишет
  заметку в `.context/notes.md`, выполняет `git status`/`git diff`. Ход
  заканчивается: раннер видит изменение контракта, атрибутирует его дирижёру
  (нет активного change-ребёнка в этом ходе), обновляет записанные хэши и
  пишет событие `contract-edited` в `conduct-events.jsonl`; прогон продолжается
  без остановки. Правка `src/...` или `.env` отклоняется сервером.
- **Сценарий 2 (strict, подтверждение SPEC).** Дирижёр записал новую версию
  `SPEC.md`. На границе хода раннер не применяет хэш, а переводит прогон в
  waiting вида `spec-approval` (вопрос: «SPEC.md изменён дирижёром: принять?»,
  options `принять | отклонить`), ход заканчивается, exit 2. Человек отвечает
  `--answer "принять"` — хэш применяется, событие в журнал, прогон
  продолжается; `--answer "отклонить"` — файл восстанавливается из снимка
  последней принятой версии, хэш не меняется, событие
  `contract-edit-rejected`, прогон продолжается. Без ответа прогон ждёт.
- **Сценарий 3 (shell-ask).** Дирижёр просит shell-команду не из allow-листа
  (например `npm test`). Сервер шлёт permission `ask`. При `strict`/`balanced`
  раннер не отвечает сам, а пишет waiting `shell-ask` (команда, request id,
  options `разрешить | отклонить`) и заканчивает ход с exit 2. `--answer
  "разрешить"` → `permission.reply once`, команда выполняется, дирижёр получает
  `CONDUCT_CONTINUE_PROMPT`; любой другой ответ → `reject`. При `auto` человек
  не спрашивается: запрос сразу `reject`, событие `shell-ask-denied`, модель
  получает отказ и указание идти через детей/allow-лист.
- **Сценарий 4 (ошибка/деградация).** Контракт изменил ребёнок (change-ребёнок
  или обход shell в нём) либо человек снаружи между ходами: атрибуции дирижёру
  нет, срабатывает существующий `contract-changed` runner-waiting
  (`suspendConductRun`, `conduct.ts:489-522`), `--answer` пере-базирует хэши.
  Человек не ответил на `shell-ask`: команда не выполняется (запрос остаётся
  pending), прогон ждёт; таймаут хода не превращается в allow.
- **Сценарий 5 (первый запуск/пустой контекст).** `SPEC.md` в workDir ещё нет
  (`hash = "absent"`): дирижёр создаёт его `edit`-ом; strict — через
  `spec-approval` с options; при отклонении созданный файл удаляется (снимок
  «absent»). `.context/` в worktree не существует — дирижёр создаёт каталог
  первым `edit`; каталог исключён из git worktree.

## 3. Текущее поведение (факты кода)

| Факт | Где |
|---|---|
| Оверлей дирижёра = `LEAD_DENY_RULES` + `CONTRACT_DENY_RULES`: `edit`, `read`, `shell`, `subagent`, сеть, `skill`, `external_directory` — `deny` | `conduct.ts:161-164`, `lead.ts:21-30`, `conduct.ts:101-108` |
| Сессия дирижёра создаётся с этим оверлеем; `deus-conductor.md` своих `permissions` не задаёт | `conduct.ts:2195`, `.opencode/agents/deus-conductor.md` |
| Дочерние оверлеи: read-ребёнок `READ_ONLY_RULES`; change-ребёнок `SESSION_OVERLAY` + `CONTRACT_DENY_RULES`; policy-loop ребёнка = policy + read-only/contract deny в конце | `conduct.ts:171-174`, `conduct.ts:142-153`, `conduct.ts:2472`, `conduct.ts:3190-3193` |
| `SESSION_OVERLAY` уже умеет `shell: ask` (и ask на секреты/env) | `executor.ts:34-63` |
| Policy-модель deus: только `allow`/`deny`, побеждает последнее совпадение; стадии `ask` в `PermissionPolicy` нет | `permissions.ts:3-7`, `permissions.ts:105-122`, `docs/permissions.md:29` |
| Permission-запросы отвечает `answerPendingPermissions`/`waitForSessionTurn` по `PermissionPolicy`; используется для детей (`wait` → `waitTurn`) и executor | `session-watch.ts:57-150`, `session-watch.ts:190-275`, `conduct.ts:3190`, `cli.ts:3561` |
| Ход дирижёра идёт через `runtime.followUp({wait:true})`, permission-запросы в нём **не отвечаются** (сейчас не нужны: всё deny) | `conduct.ts:3840-3855`, `sessions.ts:509+`, `cli.ts:3565` |
| Hash-guard: `hashContract`, `contractChanges`, `ContractChangedError`, `suspendConductRun` (waiting `origin:"runner"`, `reason:"contract-changed"`), `assertContractsUnchanged` | `conduct.ts:419-522` |
| Хэши фиксируются на старте (`hashContract(state.workDir)`), недостающие добираются на resume | `conduct.ts:2061-2071`, `conduct.ts:1716-1722` |
| `plan_update` — единственная легальная запись (`PLAN.md`), сам обновляет `contractHashes.plan` | `conduct.ts:3606-3635` |
| Ответ на runner-waiting (`contract-changed`) пере-базирует оба хэша и не доставляется дирижёру; ответ на `conductor`-waiting доставляется текстом в ту же сессию | `conduct.ts:2240-2267` |
| Автономность `strict|balanced|auto`, таблица `NEEDS_PERSON_TABLE` (класс 1 всегда wait; `strict` wait всё; `balanced` wait 1–2; `auto` wait 1) | `conduct.ts:834-858` |
| Пока `waiting`, все тулы кроме `observe` отказывают | `conduct.ts:3738-3746`, `conduct-tools.ts` (`assertNotWaiting`) |
| Образец человеческого одобрения SPEC — stack: `--approve-spec`, `approveSpec` пишет approval и сверяет хэш; на не-stack отказ | `cli.ts:262`, `cli.ts:2268-2274`, `cli.ts:3162`, `card-checkpoint.ts:947-985` |
| Worktree создаётся из `HEAD` (`git worktree add --detach`), `linkNodeModules`; `.context/` не копируется; в deus `.context/` в `.gitignore` | `worktree.ts:81-140`, `.gitignore` |
| Перед apply и финальным gate контракт перепроверяется и в `workDir`, и в `projectDir` | `cli.ts:3647-3662`, `conduct.ts:1188-1201` |
| Тесты conductor: `conduct.test.ts`, `conduct-tools.test.ts`, `cli-conduct.test.ts`, `permissions.test.ts` (fake runtime/executor) | `src/__tests__/v2/` |
| Инварианты: R4 (waiting/answer, contract hash, auth, сериализация), C24 (доска, один писатель, contract hash) | `invariants/runtime.md:90-118`, `invariants/team.md:203-227` |
| ADR 0001: «Контракт у человека: `SPEC.md` не пишется агентом; `PLAN.md` только `plan_update`» | `docs/adr/0001-conductor-mode.md:25-27` |

## 4. Целевое поведение

### 4.1 Новый оверлей дирижёра (паритет с orchestrator-strong)

Сессия дирижёра получает permission-оверлей по образцу `orchestrator-strong`:

- `read` — разрешён (дирижёр сам читает `SPEC.md`/`PLAN.md`/код). Секреты
  (`.env`, ключи, `.ssh/.aws/.gnupg`) — `deny` (сохраняем правило безопасности
  deus, см. Q7).
- `edit` — `deny` по умолчанию; `allow` только: `SPEC.md`, `PLAN.md` в корне
  workDir и `.context/*` (внутри `<workDir>/.context/`). `plan.json` — `deny`
  (runner-owned). Код, тесты, конфиги, документация — `deny`.
- `shell` — `ask` по умолчанию; `allow` на read-only git: `git status`,
  `git diff`, `git log`, `git show`; `deny` на `rm`, `mv`, `sed -i`, `tee`,
  `git commit`, `git push`, `git reset`, `git checkout`. Встроенные опасные
  команды deus (`sudo`, `mkfs`, `dd if=`, `curl|sh`, доступ к секретам, `env`/
  `set`) — `deny`/`ask` по действующей политике, не ослабляются. `git add`
  остаётся `ask` (не входит в allow-лист образца).
- `subagent` — `deny` (дети только тулами раннера). `webfetch`, `websearch`,
  `external_directory`, `skill` — `deny` как сейчас (Q7).
- Действие `execute`/`automation` из образца — если сервер их знает и они не
  deny, запрещены явно.

Право писать код у дирижёра отсутствует: `edit` на всё, кроме трёх целей,
`deny`. Матчинг — по строке `action resource`, не песочница (как
`docs/permissions.md`); обход через shell-обёртки не ловится permission'ом —
защита контракта остаётся в hash-guard (§4.3), защита кода — в том, что любые
записи в дерево ловит change-ребёнок/ревью, а shell-ask не разрешает
произвольные команды. Точный порядок правил на сервере (какое совпадение
побеждает) и точные ресурсы для `git status` без аргументов — проверить по
документации/живой пробе на карточке плана (ГИПОТЕЗА: порядок как в
policy-loop, побеждает последнее совпадение).

### 4.2 Shell-ask: кто отвечает, журнал, таймаут

Кондукторский ход (как и `wait` ребёнка) отвечает на permission-запросы
собственной сессии. Решение по запросу считается трёхзначным:

- `allow` — совпало с allow-листом read-only git → `permission.reply once`;
- `deny` — deny-лист / опасные команды / секреты → `permission.reply reject`,
  событие `shell-denied` (команда обрезана до лимита журнала);
- `ask` — всё остальное (включая `npm test`, `node`, `sed` без `-i`, `cat`).

Семантика `ask` привязана к таблице автономности как класс 2 (маршрут/объём):

| autonomy | что делает раннер |
|---|---|
| `strict` | waiting `shell-ask` (человек), exit 2 |
| `balanced` | waiting `shell-ask` (человек), exit 2 |
| `auto` | `reject` сразу, событие `shell-ask-denied`; модель получает отказ и указание использовать allow-лист или ребёнка |

Авторазрешения (`allow`) для ask-команд нет ни при какой автономности.

Waiting `shell-ask`: снимок содержит вопрос с текстом команды, id
permission-запроса кондукторской сессии, options `разрешить | отклонить`,
`klass: 2`, `origin: runner`, `reason: "shell-ask"`. `--answer` для него
интерпретируется раннером, а не доставляется модели:
`разрешить`/`allow`/`да` (без учёта регистра) → `permission.reply once`;
`отклонить`/`deny`/`нет` — и любой другой текст → `reject` (консервативно;
отказ, не ошибка ввода). После ответа снимок очищается, пишется событие
`shell-answer` (команда, decision, id запроса), ход дирижёра продолжается тем же
`CONDUCT_CONTINUE_PROMPT` (ответ permission виден модели как результат тула).
Повторный тот же ответ — идемпотентен (как для существующих waiting); другой
ответ на тот же waiting id — отказ (существующее правило).

Таймаут/отсутствие человека: снимок остаётся, команда не выполняется (запрос
pending на сервере); `--resume` без ответа только печатает вопрос и команды.
Ход дирижёра при уходе в waiting завершается не как `failed` от таймаута, а как
waiting (exit 2), `turnInFlight` снимается. Если к моменту resume permission-
запрос исчез (сессия умерла/запрос отменён), раннер пишет событие
`shell-ask-expired`, очищает waiting и продолжает с `CONDUCT_CONTINUE_PROMPT` +
пометкой, что команда не выполнена. Отвеченные permission id кондукторской
сессии хранятся bounded-списком (как `handledPermissionIds` ребёнка) и
восстанавливаются на resume, чтобы не ответить дважды.

### 4.3 Hash-guard: атрибуция правки контракта дирижёру

Прямая запись контракта дирижёром больше не является внешней правкой. Вводится
понятие **принятой правки дирижёра**:

- На границе завершившегося хода дирижёра (обычный `completed`, не
  таймаут/ошибка) раннер сравнивает текущие `SPEC.md`/`PLAN.md` с
  `conductor.contractHashes`. Если файл изменился и **в этом ходе не было
  ненулевого незавершённого change-ребёнка** (не `done|failed|cancelled|lost
  на момент окончания хода; проверяется факт наличия change-ребёнка в
  `starting|running|idle|gating` в ходе), изменение атрибутируется дирижёру.
- `PLAN.md` (прямой `edit`): хэш применяется всегда, независимо от autonomy;
  событие `contract-edited` (file, `hashBefore`, `hashAfter`, turn, autonomy).
  `plan_update` продолжает работать как раньше и сам двигает
  `contractHashes.plan` (`conduct.ts:3619-3629`); двойная запись в одном ходе
  (`plan_update` + `edit`) — последний хэш по факту файла.
- `SPEC.md`: при `balanced`/`auto` — применяется без подтверждения, событие
  `contract-edited` (Q2). При `strict` — **waiting `spec-approval`** (§4.4).
- Ход, завершившийся `failed`/таймаутом, правку не присваивает: расхождение
  ловится существующим `contract-changed` (человек решает `--answer`
  пере-базой). Это fail-closed.
- Если в ходе был активный change-ребёнок или правка пришла между ходами
  (человек/ребёнок/внешний процесс) — атрибуции нет, работает существующий
  `contract-changed` (waiting runner, `--answer` пере-базирует). Так изменение
  контракта ребёнком по-прежнему останавливает прогон.
- Все существующие точки проверки (цикл, `result`, закрытие, apply, финальный
  gate, оба дерева `workDir`/`projectDir`) остаются, но сравнивают с принятым
  хэшем; принятое изменение дирижёра проецируется в worktree, а после merge —
  в проект (apply переносит изменённые `SPEC.md`/`PLAN.md` как обычные файлы).
- Снимок последней принятой версии `SPEC.md`/`PLAN.md` (`absent` — тоже
  состояние) хранится в `<runDir>/contract/` для отката в strict (§4.4).
  Снимок обновляется при фиксации хэшей на старте/принятии изменения.

Известное ограничение (фиксируется явно): внешняя правка человека во время
идущего хода дирижёра без активного change-ребёнка будет атрибутирована
дирижёру (по hash-разнице не отличить). Причина — требование прямого `edit`
без нового тула; событие `contract-edited` с хэшами до/после делает правку
видимой в журнале. Альтернатива (сверять tool-вызовы `edit` в сообщениях
сессии) неточна и не даёт лучше доказательства, поэтому не берётся.

### 4.4 Strict: подтверждение SPEC человеком

При `strict` изменение `SPEC.md` на границе хода дирижёра переводит прогон в
waiting:

- снимок: `origin: runner`, `reason: "spec-approval"`, `klass: 1`, options
  `принять | отклонить`, вопрос содержит `hashBefore`/`hashAfter` и путь;
  раннер **не** обновляет `contractHashes.spec`; ход заканчивается, exit 2;
  событие `spec-edit-pending`;
- `--answer "принять"` → `contractHashes.spec = текущий`, снимок обновляется,
  событие `contract-edited` (approval `human`), waiting очищается, прогон
  продолжается;
- `--answer "отклонить"` → `SPEC.md` восстанавливается из снимка (или удаляется,
  если снимок `absent`) атомарно; хэш остаётся прежним; событие
  `contract-edit-rejected`; waiting очищается, прогон продолжается;
- любой другой ответ — отказ без изменения состояния (напечатать options);
  идемпотентность и запрет другого ответа для того же waiting id — как у
  существующих waiting;
- без ответа/таймаут — файл остаётся новой версией на диске, но хэш не
  применён; гейты/accept при этом не идут (прогон waiting), на resume без
  ответа сессия не трогается. Если человек поправил файл руками и ответил
  `принять` — принимается фактический файл.

### 4.5 `.context/*` и worktree

- Разрешённая запись: `<workDir>/.context/**`. Содержимое не хэшируется, не
  проверяется gate и не является контрактом.
- В projectDir `.context/` не копируется в worktree (worktree строится из
  `HEAD`, `worktree.ts:135`); дирижёр создаёт каталог сам при первой заметке.
- В режиме worktree `.context/` исключается из git этого worktree (per-worktree
  exclude), чтобы заметки никогда не попали в `git add -A`, commit, apply или
  merge. В in-place режиме (`--no-worktree`) заметки остаются непроиндексированными
  файлами в projectDir; раннер их не коммитит (`apply` в in-place не идёт).
- При удалении/архивации worktree (`--prune`/очистка) `.context/` удаляется
  вместе с worktree; durable-источник — `.deus/runs/<runId>/`.
- Журнал по `.context` не ведётся поэлементно (это не контракт); путь виден в
  `observe` в листинге изменённых файлов, если planner сочтёт нужным (не
  обязательно).

### 4.6 Границы и что не меняется

- Тул-поверхность: те же восемь тулов; `accept`/`steer` нет. `subagent`-тул
  дирижёру не даётся; дети создаются только `spawn`.
- Дочерние оверлеи и policy-loop детей без изменений: read-ребёнок read-only,
  change-ребёнок с `CONTRACT_DENY_RULES`/`CONTRACT_DENY_MATCHERS`; запрет
  записи контракта детьми сохраняется.
- Авторизация тулов по `sessionID` — без изменений.
- Один писатель `run.json`/доски — раннер; новые waiting/события пишет только
  он, под тем же мьютексом.
- Приёмка у gate: `result` и закрытие по-прежнему прогоняют gate; контракт,
  принятый дирижёром, — тот, против которого идёт gate.
- `needs_person`, таблица автономности, бюджет, `plan_update`, resume-счётчики,
  exit-коды — без изменений, кроме новых видов waiting/событий.

## 5. Non-goals

- Тул для правки SPEC/PLAN (новый тул не вводится; `plan_update` остаётся для
  точечных правок `PLAN.md`).
- Правка кода/тестов/конфигов/доки дирижёром; `git add/commit/push`.
- Сеть (`webfetch`/`websearch`), `external_directory`, `skill`, `execute`,
  `automation` для дирижёра.
- `subagent`-тул у дирижёра, `accept`/`steer`, параллельные change-дети.
- OS-изоляция/sandbox, точный argv-разбор shell-команд (матчинг по тексту).
- Пересмотр C24 (доска) и ролевой модели детей.
- Хранение `.context/` заметок в durable-архиве после закрытия задачи (кроме
  самих run-артефактов).
- Автоодобрение shell-ask при `auto`.

## 6. Ограничения

- Stack: TypeScript, Node 20+, `@opencode/client` 2.x; проверки — `npm test`,
  `npm run typecheck`; логика раннера доказывается unit-тестами с fake
  runtime/executor.
- Permission-оверлей сервера — defense-in-depth, не песочница; истинная защита
  контракта — hash-guard, кода — change-ребёнок + gate.
- Порядок правил серверного оверлея (побеждает первое/последнее совпадение) и
  точный вид ресурса для `git status` без аргументов и для `edit` вложенных
  путей должны быть подтверждены до реализации (проверка на карточке плана).
- Совместимость checkpoint: `ConductorState.version` остаётся 1; новые поля
  waiting/событий опциональны, старые checkpoint'ы читаются
  (`validateConductorCheckpoint` пропускает отсутствующие новые поля; resume без
  новых полей работает как раньше).
- Один change-ребёнок и один писатель дерева — сохраняются; дирижёр пишет только
  контракт и `.context/`, не код.
- LLM недетерминирован: критерий готовности — `run.json`, журнал, permission-
  решения, exit-коды.

## 7. Данные и состояние

- `ConductorState` (v1) получает:
  - `contractHashes` — как раньше, но семантика «последний принятый контракт»;
  - `handledConductorPermissionIds?: string[]` (bounded, как у ребёнка) —
    отвеченные permission-запросы кондукторской сессии;
  - `waiting` — новые `reason`: `"shell-ask"` (с id permission-запроса и
    текстом команды), `"spec-approval"` (с `hashBefore`/`hashAfter`), при
    прежних `conductor`/`contract-changed` без изменений; `origin` остаётся
    `"conductor" | "runner"` (все новые — `runner`, ответ интерпретирует
    раннер);
  - `contractEditPending?: { file: "SPEC.md" | "PLAN.md"; hashBefore; hashAfter; turn }`
    — не обязательно отдельным полем, если waiting-снимка достаточно (planner
    решает; наблюдаемое поведение важнее поля).
- События журнала (`ConductEventKind` + поля): новые виды `contract-edited`,
  `contract-edit-rejected`, `spec-edit-pending`, `shell-answer`, `shell-ask-denied`,
  `shell-denied`, `shell-ask-expired`, `spec-approval-answer`; используют
  существующие поля `hashBefore`/`hashAfter`, `detail`, `turn`, `autonomy`,
  `decision` и ограничение длины поля. Полный журнал — `conduct-events.jsonl`,
  в `run.json` — последние 500.
- Запрещённые/непредставимые состояния: `contractHashes.spec` обновлён при
  неотвеченном `spec-approval`; `permission.reply allow` без human-ответа в
  strict/balanced; waiting `shell-ask` без id запроса; `contract-edited` при
  активном change-ребёнке в том же ходе (вместо него `contract-changed`).
  Проверка — в handler'/границах (`checkConductCall`, `validateConductorCheckpoint`)
  и тестах.
- Переходы waiting: `active → waiting(shell-ask | spec-approval)` на границе
  хода/в permission-loop; `waiting → active` после `--answer`/resume с ответом;
  `waiting` без ответа — без изменений (resume печатает, сессии не трогает).
  Пока waiting — все тулы кроме `observe` отказывают.
- Source of truth: файлы контракта в `workDir`; `contractHashes` — принятый
  хэш; снимок в `<runDir>/contract/` — только для отката strict; журнал —
  `conduct-events.jsonl`.
- Миграции: старые checkpoint'ы (waiting `conductor`/`contract-changed`, без
  новых полей) продолжают читаться и отвечаться как раньше.

## 8. Критерии приёмки

- [ ] A1. Оверлей дирижёра: `edit` разрешён только для `SPEC.md`, `PLAN.md`,
  `.context/*`; `edit` на `src/**`, `plan.json`, `docs/**`, `deus.json` — deny.
  Unit-тест на `CONDUCTOR_SESSION_PERMISSIONS` (структурная проверка правил, как
  существующий тест «keeps the same contract paths…»).
- [ ] A2. Shell-профиль: `git status/diff/log/show` — allow; `rm`, `mv`,
  `sed -i`, `tee`, `git commit/push/reset/checkout` — deny; прочие команды —
  ask; `subagent` — deny. Unit-тест на функцию решения над оверлеем.
- [ ] A3. Shell-ask, strict/balanced: запрос вне allow-листа переводит прогон в
  waiting `shell-ask` (exit 2), `run.json` содержит waiting с id запроса и
  командой; до ответа `permission.reply` не вызывается; `--answer "разрешить"`
  → ровно один `reply once` и продолжение хода; `--answer "отклонить"` и
  произвольный текст → `reply reject`; повторный тот же ответ идемпотентен;
  другой ответ — отказ. Fake runtime тесты в `conduct.test.ts`/`cli-conduct.test.ts`.
- [ ] A4. Shell-ask, auto: без waiting, немедленный `reply reject`, событие
  `shell-ask-denied`, ход продолжается. Unit-тест таблицы `strict|balanced|auto`.
- [ ] A5. Нет человека/таймаут: waiting сохраняется, `reply` не вызван
  (команда не исполняется); resume без ответа — только печать; исчезнувший
  запрос → `shell-ask-expired` + продолжение. Fake runtime кейс.
- [ ] A6. Принятие правки дирижёра: ход дирижёра меняет `PLAN.md` (или
  `SPEC.md` при balanced/auto) без активного change-ребёнка → `contractHashes`
  обновлены, событие `contract-edited` (хэши до/после, turn), waiting нет,
  следующий `contractStop` не срабатывает.
- [ ] A7. Отказ атрибуции: тот же хэш-сдвиг при активном change-ребёнке,
  между ходами или после failed/таймаут-хода → `contract-changed` runner-waiting,
  как сегодня; `--answer` пере-базирует хэши; правка контракта ребёнком
  по-прежнему останавливает прогон. Unit-тесты `conduct.test.ts`.
- [ ] A8. Strict SPEC: правка `SPEC.md` дирижёром → waiting `spec-approval`
  (exit 2, хэш не применён); `принять` → хэш применён, событие
  `contract-edited`; `отклонить` → файл восстановлен из снимка (или удалён при
  `absent`), хэш прежний, событие `contract-edit-rejected`; прочий ответ —
  отказ; `PLAN.md` при strict принимается без подтверждения. Unit-тесты.
- [ ] A9. `.context/`: правка `<workDir>/.context/notes.md` разрешена, не
  хэшируется и не валит hash-guard; в worktree `.context/` отсутствует в
  `git status`/staged/merge (проверка exclude-файла worktree); в in-place не
  коммитится. Unit/интеграционный тест на worktree.
- [ ] A10. Дети: read-ребёнок без изменений (`READ_ONLY_RULES`), change-ребёнок
  без изменений (`SESSION_OVERLAY` + `CONTRACT_DENY_RULES`), policy-loop детей
  сохраняет contract deny; существующие тесты зелёные.
- [ ] A11. Границы: `CONDUCT_TOOL_NAMES` — ровно восемь (без `accept`/`steer`);
  оверлей дирижёра не содержит allow для `subagent`, сети, `external_directory`,
  `skill`; авторизация по `sessionID` не изменилась (существующие тесты R4).
- [ ] A12. Resume: checkpoint со старым waiting (`conductor`/`contract-changed`)
  читается; новый checkpoint с `shell-ask`/`spec-approval` и списком отвеченных
  permission id валидируется и восстанавливается; битые поля (waiting
  `shell-ask` без id, невалидный reason) отвергаются
  `validateConductorCheckpoint`.
- [ ] A13. `npm run typecheck` и `npm test` зелёные; новые тесты в
  `src/__tests__/v2/{conduct,conduct-tools,cli-conduct,permissions}.test.ts`.
- [ ] A14. Docs/invariants delta: `invariants/runtime.md` R4 (новые waiting/
  события, ответ на shell-ask, принятый контракт дирижёра), `invariants/team.md`
  C24 (contract hash: принятые правки дирижёра), `src/v2/docs/conductor.md`,
  `src/v2/docs/permissions.md`, `.opencode/agents/deus-conductor.md`
  (промпт: что можно и что нельзя), `ADR 0002` (или поправка к ADR 0001:
  контракт больше не только у человека в balanced/auto; строгий режим —
  подтверждение) с `Revisit when`.

## 9. Риски и открытые вопросы

- **Риск R1 (атрибуция).** Внешняя правка контракта во время хода дирижёра без
  change-ребёнка будет принята как его правка. Митигация: журнал
  `contract-edited` с хэшами; `strict` для тех, кому нужен контроль SPEC;
  условие пересмотра — появление надёжного источника «кто писал файл» (события
  сессии/OS-аудит).
- **Риск R2 (shell-обход).** `edit`-allow по ресурсу — текстовый; shell-команда
  из allow-листа `git ...` с подстановками или алиасами не разбирается на argv.
  Митигация: allow-лист узкий (только 4 read-only git команды), остальное ask/
  deny; hash-guard ловит запись в контракт; код и так проходит gate/ревью.
- **Риск R3 (совместимость).** Новые виды waiting меняют существующий инвариант
  R4 и ADR 0001 («контракт у человека») — нужны явные docs/ADR delta и
  обновление инвариантов, иначе ревью/верификация увидят противоречие.
- **Риск R4 (order of permission rules).** Если серверный оверлей применяет
  первое совпадение, а не последнее, список правил надо строить в обратном
  порядке (или через отдельные `allow`-правила без широкого `deny`). Проверить
  до реализации на карточке плана (ГИПОТЕЗА).
- **Открытый вопрос O1.** `git status` без аргументов и `edit` вложенного
  `.context/sub/x.md` — какой ресурс шлёт сервер. Решается на карточке плана
  живой пробой/докой; поведение (allow) от этого не меняется.
- **Открытый вопрос O2 (Q7).** Сеть/`skill`/чтение секретов. Рекомендация:
  оставить как сейчас (`deny`), дословный паритет с образцом не нужен; если
  пользователь захочет сеть — отдельным решением.

## 10. Решения и альтернативы

| # | Вопрос | Решение (принято / рекомендация) | Альтернатива и почему отклонена |
|---|---|---|---|
| Q1 | Как дирижёр правит контракт | Прямой `edit`: только `SPEC.md`, `PLAN.md`, `.context/*`; `plan_update` остаётся для точечных правок `PLAN.md` | Новый тул `spec_update`: отклонён пользователем (лишний тул, паритет с образцом) |
| Q2 | Право писать SPEC | `strict` — waiting `spec-approval` с подтверждением; `balanced`/`auto` — без подтверждения, запись в журнале `contract-edited` | Подтверждение всегда: тормозит balanced/auto без нужды; никогда — теряет контроль strict |
| Q3 | Полный паритет permissions | `read` allow; `edit` — три цели; `shell` ask/allow(4 read-only git)/deny(8 шаблонов); `subagent` deny | Дать `*` allow как в образце: недопустимо, код пишут дети, сеть/субагент не нужны |
| Q4 | Как отличить правку дирижёра от ребёнка | Атрибуция на границе завершившегося хода дирижёра при отсутствии активного change-ребёнка; событие `contract-edited` с хэшами; иначе — `contract-changed` | Сверять tool-вызовы в сообщениях: ненадёжно (частичный вывод/редакции), хрупко к формату сервера; новый тул отклонён |
| Q5 | Что с recorded `contractHashes` и waiting, если контракт изменился | При принятой правке — хэш двигается на границе хода, waiting не создаётся (кроме strict SPEC → `spec-approval`). При неприсвоенной правке — существующий `contract-changed`: хэш не двигается, `--answer` пере-базирует. Отклонение `spec-approval` — откат из снимка, хэш прежний | Автоматически пере-базировать при любом расхождении: сломает защиту от правки ребёнком/внешней |
| Q6 | Shell-ask: кто отвечает | strict/balanced — человек через waiting `shell-ask` → `--answer` (`разрешить` → once, иначе reject); auto — немедленный reject + журнал. Класс 2 таблицы автономности | auto → allow: небезопасно; balanced → reject: расходится с таблицей class 2; ask в обход autonomy — нет канала кроме waiting |
| Q7 | Shell-ask: журнал | `shell-answer` (команда, decision, id), `shell-ask-denied` (auto), `shell-denied` (deny-лист), `shell-ask-expired`; поля обрезаны лимитом события | Не журналировать: теряется аудит, кто разрешил команду |
| Q8 | Shell-ask: timeout/нет человека | Команда не исполняется (pending не отвечен); resume без ответа печатает; исчезнувший запрос → expired + продолжение; таймаут никогда не allow | Автозапрет по таймауту: приложение/команда может быть долгой и ответ прийти позже; но не разрешать — безопасно |
| Q9 | `.context/*` в worktree | Не копировать; создавать по месту; исключить `.context/` в per-worktree git exclude (не попадает в commit/merge); в in-place — untracked, раннер не коммитит | Копировать projectDir/.context: смешивает чужие заметки с прогоном; коммитить заметки: мусор в истории |
| Q10 | Границы | Восемь тулов без `subagent`; дети только `spawn`; дочерние оверлеи/contract deny/авторизация/один писатель/gate — без изменений | Дать `subagent` как в образце: обходит карточки, слот change-ребёнка, gate и бюджет |
| Q11 | Тесты | Unit с fake runtime на conduct/permissions/cli-conduct: overlay, shell-профиль, strict/balanced/auto ask, идемпотентность ответа, expired, атрибуция/отказ атрибуции, strict approve/reject/reject-восстановление, `.context` exclude, resume-валидация | Только live e2e: недетерминирован, не доказывает deny/отказ |

### Последствия для архитектуры (для planner)

- Меняется владелец контракта: `SPEC.md`/`PLAN.md` больше не «только человек» —
  в balanced/auto их принимает раннер по факту хода дирижёра; в strict SPEC
  подтверждает человек. Это правка границы доверия, инварианта R4/C24 и
  решения ADR 0001 → нужен ADR 0002 (или явная поправка 0001) с `Revisit when`.
- Новые виды waiting делают `ConductWaiting` более чем двухрежимным: ответ на
  `shell-ask`/`spec-approval` интерпретирует раннер (reply permission / принять
  или откатить), а не доставляет текст в сессию; `--answer` и resume обязаны
  различать их и оставаться идемпотентными.
- Permission-модель дирижёра становится трёхзначной (allow/deny/ask) на уровне
  ответа на запросы его сессии; `PermissionPolicy` deus остаётся allow/deny —
  новый трёхзначный профиль живёт на границе conduct (не ломая детей и
  executor).
- Hash-guard получает «принятие на границе хода» и снимок контракта для
  отката strict; проверки во всех точках остаются.

## 11. Вне SPEC (не делать сейчас)

- Реализация, план, карточки — после подтверждения SPEC (`PLAN.md` с секцией
  `## Architecture` для ARCH-2).
- Никаких правок кода в рамках этой задачи-discovery.
