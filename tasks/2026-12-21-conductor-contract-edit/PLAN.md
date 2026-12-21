# PLAN: Паритет дирижёра conduct с orchestrator-strong — прямая правка контракта и ограниченный shell

> Task: 2026-12-21-conductor-contract-edit
> Status: active
> SPEC: [SPEC.md](SPEC.md) (existing, ARCH-2, active — confirmed by the owner 2026-12-21)
> Архитектурный уровень: **ARCH-2** (смена владельца контракта, границы доверия,
> модели waiting и permission-профиля; см. `## Architecture`).
> Все факты ниже — со статусами `ПОДТВЕРЖДЕНО` (прочитан код) / `ГИПОТЕЗА`
> (проверяется карточкой C0 до реализации).

## Architecture (ARCH-2)

### Survey/fit существующего проекта (факты `path:line`)

**Слои и направление зависимостей (циклов нет):**

```
cli.ts ──> conduct.ts ──> conduct-tools.ts   (граница доверия; НЕ импортирует conduct.ts)
   │           │  ├────> session-watch.ts ──> sessions.ts, permissions.ts
   │           │  ├────> permissions.ts      (policy allow/deny для детей/executor)
   │           │  ├────> board.ts / gate.ts / pipeline.ts / gitflow.ts
   │           │  └────> worktree.ts (через cli.ts)
   │           └────> @opencode/client/mcp (in-process MCP)
   └────> worktree.ts, gitflow.ts, apply.ts, pipeline.ts
```

- **`conduct.ts`** — цикл и фазовая машина, владелец `RunState.conductor`:
  `CONDUCTOR_SESSION_PERMISSIONS` (`src/v2/conduct.ts:161-164`, сейчас
  `LEAD_DENY_RULES` + `CONTRACT_DENY_RULES`), оверлеи детей
  (`conduct.ts:142-159,171-174`), `ConductWaiting`/`ConductorState`
  (`conduct.ts:240-311`), мьютекс `createConductLock` (`conduct.ts:334-345`),
  hash-guard `hashContract`/`contractChanges`/`ContractChangedError`/
  `assertContractsUnchanged`/`suspendConductRun` (`conduct.ts:419-527`),
  автономность `NEEDS_PERSON_TABLE` (`conduct.ts:834-858`), валидация
  checkpoint (`conduct.ts:1550-1653`), resume (`conduct.ts:1708-2020`), цикл
  (`conduct.ts:2022+`), создание сессии дирижёра (`conduct.ts:2195`),
  `contractStop` (`conduct.ts:2304-2314`, вызовы `3792-3799`, `3961`),
  `wait` ребёнка и policy-loop (`conduct.ts:3104-3300`), `plan_update`
  (`conduct.ts:3606-3650`), отказ тулов в waiting (`conduct.ts:3738-3746`),
  ход дирижёра через `runtime.followUp({wait:true})` (`conduct.ts:3840-3855`).
- **`conduct-tools.ts`** — граница доверия и схемы: ровно 8 тулов
  (`CONDUCT_TOOL_NAMES`, `conduct-tools.ts:37-46`), переходы ребёнка
  (`conduct-tools.ts:78-93`), `assertNotWaiting` (`conduct-tools.ts:630`),
  `checkConductCall` (`conduct-tools.ts:811`), авторизация по `ctx.sessionID`
  в `handleConductTool` (`conduct-tools.ts:974-992`), realpath-проверка
  `resolvePlanTarget` (`conduct-tools.ts:755`). **Не меняется.**
- **`session-watch.ts`** — наблюдение и permission-loop: `answerPendingPermissions`
  (`session-watch.ts:58-143`) и `waitForSessionTurn` (`session-watch.ts:190-396`)
  сейчас отвечают только `allow|deny` через `decidePermission`; импортирует
  `sessions.ts`/`permissions.ts`, не импортирует `executor.ts`/`conduct.ts`.
- **`permissions.ts`** — `PermissionPolicy` только `allow|deny`, побеждает
  последнее совпадение (`permissions.ts:3-7,105-122`); `PermissionEffect` с
  `ask` есть только у серверного оверлея (`types.ts:10-14`,
  `executor.ts:34-63`). **Политика deus для детей/executor не меняется.**
- **`sessions.ts`** — `followUp` (`sessions.ts:509+`) доставляет промпт и ждёт
  ход, permission-запросы не отвечает; стабильный `id` даёт идемпотентность.
- **`worktree.ts`** — `prepareWorkdir` (`worktree.ts:81-147`), worktree из
  `HEAD` (`worktree.ts:135`), `linkNodeModules` (`:46-79`), `removeWorkdir`
  (`:149-166`). `.context` не копируется; per-worktree exclude отсутствует.
- **`cli.ts`** — валидация `--answer`/waiting (`cli.ts:3111-3118`), ранний
  возврат waiting без ответа (`cli.ts:3180-3190`), `ConductorRuntime`
  (`cli.ts:3500-3557`), перепроверка контракта перед apply в `workDir` и
  `projectDir` (`cli.ts:3647-3662`), `applyRun` (`apply.ts:299+`),
  `finalizeConductRun` (`cli.ts:3722+`), `printHumanResult`
  (`cli.ts:1296+`, conduct-вывод `1358-1380`).
- **`gitflow.ts`** — `commitWorktree` делает `git add -A`
  (`gitflow.ts:115-184`, строка `160`), `mergeBranch` (`gitflow.ts:304-368`);
  `gitFingerprint` исключает `.deus` через pathspec (`gitflow.ts:383-406`).
- **Тесты** — `src/__tests__/v2/{conduct,conduct-tools,cli-conduct,permissions,
  worktree}.test.ts` (fake runtime/executor, без live-прогонов).
- **Инварианты** — R4 (`invariants/runtime.md:90-118`), C24
  (`invariants/team.md:203-227`); ADR 0001 (`docs/adr/0001-conductor-mode.md:25-27`).
- **Переиспользуем без изменений:** `createConductLock`, `persistRunState`/
  `runDirFor`, `suspendConductRun`/`contractChanges`/`hashContract`,
  `withRequestDeadline` (`http.ts`), `decidePermission` (для детей/executor),
  `followUp` (`sessions.ts`), `waitForSessionTurn`/`answerPendingPermissions`
  (расширяем опциональным gate), `prepareWorkdir`, `commitWorktree`/`mergeBranch`.
- **Новых модулей: 0; новых зависимостей: 0.** Новые helper'ы живут в
  существующих модулях (`conduct.ts`, `session-watch.ts`, `worktree.ts`,
  `cli.ts`).

### Границы и контракт (seam'ы)

| Модуль | Ответственность после задачи | Контракт / совместимость |
|---|---|---|
| `conduct.ts` | Цикл, waiting/answer, hash-атрибуция, снимок контракта, checkpoint | `ConductorState.version = 1`; новые поля/причины waiting опциональны, старые checkpoint'ы читаются. `CONDUCTOR_SESSION_PERMISSIONS` — новый оверлей. **Контракт `decideConductorPermission(request) → {decision:"allow"\|"deny"\|"ask", reason}`:** (1) **precedence: deny > allow > ask** — deny-эффект проверяется по всей строке команды/ресурсу раньше и не ниже allow; порядок серверного списка правил — по факту C0; (2) **default** для действия вне правил — `deny` (fail-closed; `shell` с `*` → `ask`), для неописанных/неизвестных действий и MCP-вызовов `deus-conductor_*` — по факту C0, без allow по умолчанию; (3) **нормализация ресурсов**: `edit` — только нормализованный относительный путь внутри `workDir`, `path.resolve`/`..`-traversal, абсолютные пути вне `workDir`, симлинки и выход за корень → `deny`; `.context/**` разрешается только под реальным каталогом `<workDir>/.context` (создан раннером, `lstat` не symlink); `SPEC.md`/`PLAN.md` — только корень `workDir`; (4) **shell allow** — только одиночная команда без метасимволов `; & \| $ \x60 ( ) < > \n` по шаблону `^git (status\|diff\|log\|show)(\s+[^;&\|<>$\x60\n]*)?$`; всё с метасимволами/составное — `ask` или `deny` по deny-листу; опасные git-опции (`--output`, `-O`/`--open-files-in-pager`, `--no-index`, `--ext-diff`, `--textconv`, `--exec-path`, `--upload-pack`, `-c`, `--config`, `--config-env`) запрещены по всей строке и побеждают allow (они пишут файлы, читают произвольные пути или запускают внешние команды); (5) серверный оверлей — defense-in-depth, локальное решение — второй рубеж; `plan_update` и дочерние оверлеи не меняются. |
| `conduct-tools.ts` | Без изменений | 8 тулов, авторизация по `sessionID`, `assertNotWaiting`, `CONDUCT_CHILD_TRANSITIONS` — те же; не импортирует `conduct.ts`. |
| `session-watch.ts` | Наблюдение за сессией; новый опциональный трёхзначный permission-gate только для хода дирижёра | `answerPendingPermissions`/`waitForSessionTurn` без gate ведут себя как раньше (дети/executor). С gate: `allow` → `reply once`, `deny` → `reply reject`, `ask` → `stop` (не отвечать, вернуть `permission-ask` с `{requestID, action, resources}`) или `reject` (auto: `reply reject` + пометка ask-rejected); таймаут/abort никогда не allow. Добавляется `followUpWithConductorPermissions` (доставка `followUp({wait:false})` + ожидание с gate). |
| `permissions.ts` | Без изменений | `PermissionPolicy` остаётся `allow|deny`; `decidePermission` не меняется. |
| `worktree.ts` | Подготовка `.context` для conduct-прогона: реальный каталог, проверка symlink/tracked, per-worktree exclude | Новая функция (например `prepareConductContext(workDir)`) вызывается для conduct-worktree после `prepareWorkdir` (и аналогичная проверка для in-place): создаёт `<workDir>/.context` как реальный каталог (не модель), `lstat` → если symlink или не каталог — fail-closed; проверяет `git ls-files -- .context` (tracked `.context` не спасает exclude → fail-closed в worktree, предупреждение в in-place); ставит per-worktree exclude. Другие режимы не меняются. |
| `cli.ts` | Проводка runtime permission-вызовов, `--answer`/resume, проверка контракта перед apply в обоих деревьях, exclude `.context` при conduct-worktree | `ConductorRuntime` расширяется: `followUp(input, gate?)`, `waitTurn(input)` с опциональным gate, `pendingPermissions(sessionID, opts?)`, `replyPermission({sessionID, requestID, decision, message?}, opts?)`. Все вызовы OpenCode — через `withRequestDeadline`. |

**Снимок контракта:** `<runDir>/contract/SPEC.md` и `<runDir>/contract/PLAN.md`
— последняя принятая версия; отсутствие файла в `contract/` означает
`absent`. Запись/восстановление атомарны (`tmp → rename`, удаление для
`absent`). Хэш и снимок берутся из **одного чтения** файла: `hashContractBytes(buffer)`
для хэша и тот же buffer для снимка (иначе запись между двумя чтениями даёт
снимок ≠ принятому хэшу); `plan_update` пишет снимок из content, который сам
записал, без перечитывания. Источник истины контракта — файлы в `workDir`; `contractHashes` —
хэши принятой версии; снимок — только для отката `strict` (и обновления при
принятии). **Lifecycle снимка (замкнут):** `stageContractSnapshot(workDir,
runDir)` вызывается на **каждом** пути, который двигает принятый хэш или
фиксирует его: (a) старт нового прогона после `hashContract`; (b) resume с
недостающими хэшами — дозаполнение из текущего файла (`conduct.ts:1718-1722`)
+ пере-стейдж снимка; (c) ответ на `contract-changed` runner-waiting
(`conduct.ts:2250-2267`), пере-базирующий оба хэша; (d) принятая правка
дирижёра `PLAN.md`/`SPEC.md` (balanced/auto); (e) `spec-approval` «принять»;
(f) `plan_update` (хэш PLAN двигается самим тулом — снимок PLAN обновляется
в той же персистенции, что и `contractHashes.plan`, из записанного content);
(g) идемпотентный повтор ответа на runner-waiting (`conduct.ts:2244-2247`) —
разведение по `reason`: `contract-changed`/legacy пере-базирует хэши и
пере-стейджит снимок, `spec-approval` применяет ту же персистенцию, что первый
ответ, `shell-ask` не трогает контракт. Снимок всегда равен
последней принятой версии; `restoreContractSnapshot` при `spec-approval`
«отклонить» возвращает именно её. Инвариант: нет пути, меняющего
`contractHashes`, без последующего/атомарного обновления снимка; проверка —
тест «re-base → later reject → файл равен последней принятой версии» и
тест дозаполнения на resume.

**Deletion test:** новые helper'ы не pass-through: `decideConductorPermission`
реально вызывается permission-gate'ом и тестами; `excludeWorktreeContext`
реально пишет worktree-config; `followUpWithConductorPermissions` — единственный
потребитель нового gate (второй потребитель — тесты через тот же интерфейс);
отдельный модуль под профиль не создаётся (один реальный потребитель,
`session-watch.ts` получает callback).

### Модель состояния, владелец, переходы, инварианты

**Владелец и source of truth.** Единственный писатель `run.json`/доски —
раннер; все мутации `ConductorState` и новые waiting/события идут под
`createConductLock`/`withLock` и `persistRunState`; полный журнал —
append-only `conduct-events.jsonl`, в `run.json` последние 500 событий,
поля ≤ 300 символов (`CONDUCT_EVENT_FIELD_MAX`, `conduct.ts:640-654`).
Source of truth: файлы `SPEC.md`/`PLAN.md` в `workDir`; `contractHashes` —
принятый хэш; снимок `<runDir>/contract/` — для отката; журнал — истина
аудита. `handleConductTool` по-прежнему авторизует по `ctx.sessionID`; пока
`waiting`, все тулы кроме `observe` отказывают (`assertNotWaiting` +
`conductOperation`).

**Новые поля `ConductorState` (v1, все опциональны):**

- `handledConductorPermissionIds?: string[]` — отвеченные permission-id
  кондукторской сессии, bounded ≤ 50 (как `handledPermissionIds` ребёнка,
  `conduct.ts:3104-3106,3178`), восстанавливаются на resume.
- `pendingTurn?: { promptId: string; baseline?: SessionBaseline }` —
  приостановленный ход дирижёра при `shell-ask` (нужен, чтобы после ответа
  дождаться того же хода и записать его стоимость/не потерять её; SPEC не
  называет поле — см. «Неоднозначности»). **Lifecycle (замкнут):** создаётся
  при переходе в waiting `shell-ask`: `baseline` переносится из
  `turnBaseline` в `pendingTurn`, а `turnBaseline` и `turnInFlight`
  очищаются в той же персистенции; `pendingTurn` живёт до ответа/expired/
  finish и **никогда не очищается без записи шага** (одна персистенция:
  `state.steps.push(...)` + очистка `pendingTurn`/`waiting`); orphan
  `pendingTurn` без `waiting` (падение между очисткой waiting и завершением
  `waitTurn`) разбирается на resume: стоимость атрибутируется по baseline/
  `sessionInfo` или пишется `costKnown:false`, затем `pendingTurn` очищается
  (одна персистенция); при waiting `shell-ask` старый блок
  `turnInFlight || turnBaseline` (`conduct.ts:1831-1847`) пропускается,
  чтобы не записать второй шаг из того же baseline. После ответа `waitTurn`
  идёт под turn-контекстом (новый `AbortController` + `currentTurn` с новым
  `deadlineAt = now + options.timeoutMs`, signal связан с run signal), чтобы
  MCP-тулы хода отменялись дедлайном; новый `permission-ask` в этом же ходе
  переиспользует `pendingTurn` и не инкрементит `turns` повторно.
- `waiting` получает опциональные поля `requestId?`, `command?`,
  `file?: "SPEC.md" | "PLAN.md"`, `hashBefore?`, `hashAfter?` и
  `reason?: "contract-changed" | "shell-ask" | "spec-approval"`.
  `contractEditPending` отдельным полем не вводится: снимка `waiting`
  достаточно (SPEC §7 разрешает planner'у решить).
- `ConductEventKind` += `contract-edited`, `contract-edit-rejected`,
  `spec-edit-pending`, `shell-answer`, `shell-ask-denied`, `shell-denied`,
  `shell-ask-expired`, `spec-approval-answer`. `ConductEvent.decision`
  расширяется до `"wait" | "continue" | "allow" | "reject"`; command/request
  id/file/approval пишутся в `detail` (обрезается `clipConductField`);
  `hashBefore`/`hashAfter`, `turn`, `autonomy` — существующие поля.

**Граница `.context` (state-model и проверка):** `<workDir>/.context`
создаётся **раннером** (не моделью) при подготовке conduct-прогона как
реальный каталог; на старте `lstat` проверяет, что это каталог, а не symlink
(иначе fail-closed до первой сессии). `edit`-allow для `.context/**`
действует только для нормализованного относительного пути внутри
`<workDir>/.context/`; `..`-traversal, абсолютные пути вне `workDir`,
symlink и выход за корень → `deny` (и в локальном `decideConductorPermission`,
и deny-правилами серверного оверлея — defense-in-depth). В worktree
`git ls-files -- .context` проверяется в подготовке: tracked `.context` не
защищается per-worktree exclude → fail-closed в worktree (предупреждение в
in-place, где раннер не коммитит). Проверка — тесты C1/C7 и пробы C0.

**Таблица переходов новых waiting/фаз (только раннер, под мьютексом):**

| From | Триггер | To | Guard / эффект |
|---|---|---|---|
| `active` | ход дирижёра, permission `ask` при `strict`/`balanced` | `waiting` (`reason:"shell-ask"`, `origin:"runner"`, `klass:2`, options `разрешить \| отклонить`) | `permission.reply` НЕ вызван; snapshot с `requestId`/`command`; `conductor.turns` инкрементится один раз (ход учтён, `CONDUCT_MAX_TURNS` видит его); `baseline` перенесён в `pendingTurn`, `turnBaseline` и `turnInFlight` очищены в той же персистенции; событие waiting; `state.status="waiting"`; exit 2. |
| `active` | ход дирижёра, permission `ask` при `auto` | `active` | Немедленный `permission.reply reject` + указание идти через детей/allow-лист; событие `shell-ask-denied`; waiting нет; ход продолжается; `turns` инкрементится как обычно. |
| `active` | ход дирижёра, permission `deny` (deny-лист/секреты/опасное/метасимволы) | `active` | `permission.reply reject`; событие `shell-denied` (команда обрезана); waiting нет. |
| `active` | ход дирижёра, permission `allow` (read-only git, одиночная команда) | `active` | `permission.reply once`; id в `handledConductorPermissionIds`; waiting нет. |
| `waiting` (`shell-ask`) | `--answer "разрешить"` (или `allow`/`да`, case-insensitive) | `active` | Ровно один `reply once`; id в handled; событие `shell-answer`; снимок очищен; затем `waitTurn` по `pendingTurn` под новым turn-контекстом (`currentTurn`, новый `deadlineAt = now + options.timeoutMs`, signal от run) с тем же gate; при новом `permission-ask` → снова `waiting` с тем же `pendingTurn` (без повторного инкремента `turns`); по завершении — шаг в `steps` и очистка `pendingTurn` одной персистенцией; затем `CONDUCT_CONTINUE_PROMPT`. |
| `waiting` (`shell-ask`) | `--answer` любой другой текст (включая `отклонить`/`deny`/`нет`) | `active` | `reply reject`; событие `shell-answer` (decision reject); снимок очищен; далее как выше. |
| `waiting` (любой) | повтор того же ответа (тот же `answerHash`) | без второго reply | Идемпотентно, но по `reason`: `shell-ask` — не отвечать второй раз, контракт не трогать, `pendingTurn` разобрать как при обычном ответе; `spec-approval` — та же персистенция, что первый ответ (для `принять` хэш из фактического файла + снимок одной записью, для `отклонить` идемпотентное восстановление из снимка); `contract-changed`/legacy без reason — существующая пере-база обоих хэшей + пере-стейдж снимка. При уже очищенном waiting — CLI отказ «not waiting». Другой ответ для того же waiting id — отказ (существующее правило). |
| `waiting` (`shell-ask`) | `--resume` без ответа | `waiting` | Только печать вопроса/команд, сессии не трогаются, exit 2; permission остаётся pending на сервере; `pendingTurn` сохраняется. |
| `waiting` (`shell-ask`) | `pendingPermissions` вернул authoritative «запроса нет» (или reply — «уже отвечен/исчез») | `active` | `reply` не вызывается (или не повторяется); событие `shell-ask-expired`; шаг хода записывается по `pendingTurn.baseline`/`sessionInfo` или `costKnown:false` (unknown ≠ 0), `pendingTurn` и снимок очищаются одной персистенцией; `CONDUCT_CONTINUE_PROMPT` + пометка «команда не выполнена». |
| `waiting` (`shell-ask`) | `pendingPermissions`/`replyPermission` упал по timeout/5xx/транспорту | `waiting` | Это НЕ «запроса нет»: waiting и `pendingTurn` сохраняются, `shell-ask-expired` не пишется, ответ не применяется; отказ с понятной ошибкой (exit 1), повторный `--answer`/resume безопасен. |
| `resume` | `pendingTurn` есть, `waiting` отсутствует (orphan после падения между очисткой waiting и завершением `waitTurn`) | `active` | Стоимость атрибутируется по `pendingTurn.baseline` + `sessionInfo` (или `costKnown:false`, никогда не 0), шаг пишется, `pendingTurn` очищается одной персистенцией; молчаливой потери стоимости нет. |
| `active` | completed-ход дирижёра изменил `PLAN.md`, активного change-ребёнка в ходе нет | `active` | Принимается всегда: `contractHashes.plan = хэш, возвращённый stageContractSnapshot` (одно чтение), событие `contract-edited` (`approval:"direct"`), waiting нет. `plan_update` в том же ходе пишет свой detail и сам двигает хэш; атрибуция не смешивает approval `plan_update` — только `direct` для прямого edit. |
| `active` | completed-ход изменил `SPEC.md`, `balanced`/`auto`, активного change-ребёнка нет | `active` | Принимается: `contractHashes.spec = хэш, возвращённый stageContractSnapshot` (одно чтение), событие `contract-edited` (`approval:"direct"`), waiting нет. |
| `active` | completed-ход изменил `SPEC.md`, `strict`, активного change-ребёнка нет | `waiting` (`reason:"spec-approval"`, `origin:"runner"`, `klass:1`, options `принять \| отклонить`) | `contractHashes.spec` НЕ обновлён; вопрос содержит путь, `hashBefore`/`hashAfter` и предупреждение «отклонить откатит файл к последней принятой версии»; событие `spec-edit-pending`; exit 2. |
| `waiting` (`spec-approval`) | `--answer "принять"` | `active` | `contractHashes.spec = hashContract(workDir).spec` (фактический файл), снимок SPEC пере-стейджится, события `spec-approval-answer` + `contract-edited` (approval human), снимок очищен, `CONDUCT_CONTINUE_PROMPT`. |
| `waiting` (`spec-approval`) | `--answer "отклонить"` | `active` | `SPEC.md` восстановлен из снимка или удалён при `absent`; хэш прежний; события `spec-approval-answer` + `contract-edit-rejected`; снимок очищен, `CONDUCT_CONTINUE_PROMPT`. |
| `waiting` (`spec-approval`) | любой другой ответ | `waiting` | Отказ без изменения состояния, печатаются options, exit 1. |
| `waiting` (любой) | completed-ход с активным change-ребёнком в ходе (включая `idle`), правка между ходами, внешняя/детская правка | `waiting` (`contract-changed`) | Атрибуции нет; существующий `suspendConductRun`; `--answer` пере-базирует оба хэша **и пере-стейджит снимок** (`conduct.ts:2250-2267`); текст не доставляется дирижёру. |
| `resume` | недостающий `contractHashes` дозаполняется из текущего файла (`conduct.ts:1718-1722`) | `active`/`waiting` | Дозаполнение + пере-стейдж снимка в одной персистенции; отсутствующий файл не остаётся неохраняемым. |
| ход failed/timeout/aborted | контракт изменился | `waiting` (`contract-changed`) | Правка не присваивается; проверка `contractStop` до `finish("failed")` (кроме aborted → interrupted); иначе fail как сегодня. |

**Запрещённые/непредставимые состояния (и где защищены):**

- `contractHashes.spec` обновлён при неотвеченном `spec-approval` — guard в
  attribution-ветке + тест; `validateConductorCheckpoint` отвергает
  `spec-approval` без `file`/`hashBefore`/`hashAfter`.
- `permission.reply allow` без human-ответа в `strict`/`balanced` — gate
  возвращает `ask` только в `stop`-режиме; `auto` ask всегда reject; тесты
  матрицы автономности.
- waiting `shell-ask` без `requestId` — `validateConductorCheckpoint`
  отвергает; handler не создаёт снимок без id; тест A12.
- `contract-edited` при активном change-ребёнке в том же ходе — вместо него
  `contract-changed`; тест A7.
- Таймаут/отсутствие человека не превращается в allow — watcher при
  timeout/abort возвращает timeout/aborted без reply; waiting сохраняется;
  timeout/5xx `pendingPermissions`/`replyPermission` — не «запроса нет»,
  waiting сохраняется.
- Двойной ответ на один permission id — `handledConductorPermissionIds`
  (bounded, restored on resume) + `answerHash` waiting; тесты идемпотентности.
- `pendingTurn` без записи шага / запись шага при одновременно установленных
  `turnBaseline` и `pendingTurn` — запрещено: при уходе в `shell-ask`
  `turnBaseline` очищается, шаг и очистка `pendingTurn` — одна персистенция;
  orphan `pendingTurn` разбирается на resume (стоимость unknown ≠ 0).
  `pendingTurn` вместе с `turnInFlight` или при waiting, чей `reason` не
  `shell-ask` (и не отсутствующем), тоже запрещён: иначе старый блок
  `turnInFlight || turnBaseline` запишет второй шаг, а `pendingTurn` повиснет
  навсегда. Проверка — тесты C2/C3/C8 и `validateConductorCheckpoint`.
- Устаревший снимок контракта при принятом хэше — запрещено: любой путь,
  двигающий `contractHashes` (старт, resume-дозаполнение, `--answer` на
  `contract-changed`, принятая правка, `plan_update`, `spec-approval` accept),
  пере-стейджит снимок; проверка — тест «re-base → later reject → последняя
  принятая версия».
- `shell` allow для составной команды/метасимволов/опасной git-опции (`--output`, `--no-index`, `--ext-diff`, `--textconv`, `-O`, `--exec-path`, `--upload-pack`, `-c`, `--config*`), `edit` вне нормализованного
  `.context/**`/`SPEC.md`/`PLAN.md`, запись через symlink-каталог `.context` —
  запрещены (deny > allow; нормализация пути; `lstat`); тесты C0/C1/C7.
- Tracked `.context` в worktree — fail-closed (exclude не спасает tracked);
  проверка `git ls-files -- .context`. Проверка — тест C7.
- `contract-edited` с approval `plan_update` — запрещено: только `direct`
  (для прямого edit) или `human` (spec-approval accept); `plan_update` пишет
  свой detail и двигает хэш сам. Проверка — тест C5.

**Правило → где проверяется:**

| Правило | Где |
|---|---|
| Авторизация тулов по `sessionID`, 8 тулов, один change-ребёнок, mutex, waiting-guard | `conduct-tools.ts` (без изменений) + существующие тесты R4/C24; новые тесты не ослабляют. |
| Оверлей дирижёра: read allow/секреты deny; edit только `SPEC.md`/`PLAN.md`/нормализованный `.context/**`; shell ask/allow(4 git, одиночная команда)/deny(8 шаблонов); deny > allow; default deny/ask; subagent/сеть/skill/external_directory/execute/automation deny | `CONDUCTOR_SESSION_PERMISSIONS` + `decideConductorPermission` (`conduct.ts`) + тесты `permissions.test.ts`, `conduct-tools.test.ts`; пробы default/MCP — C0; серверный оверлей — defense-in-depth, не песочница. |
| Трёхзначный permission-loop: allow/deny/ask, auto reject, timeout ≠ allow, handled id не отвечается дважды, ошибки permission-list/reply ≠ «запроса нет» | `session-watch.ts` gate + `conduct.ts` loop/answer + fake client/runtime тесты. |
| Контракт: принятые правки дирижёра двигают хэш только на границе completed-хода без активного change-ребёнка (включая `idle`); PLAN всегда; SPEC strict — только через human approval; снимок пере-стейджится на каждом пути движения хэша; `contract-edited` approval только `direct`/`human` | `conduct.ts` attribution + snapshot helper + `validateConductorCheckpoint` + тесты A6/A7/A8 и «re-base → later reject»; все точки `contractStop`/`result`/`close`/apply/final gate сравнивают с принятым хэшем. |
| `.context/**` не контракт, не хэшируется, создаётся раннером как реальный каталог, не symlink, не попадает в git worktree; tracked `.context` — fail-closed | `contractChanges` смотрит только SPEC/PLAN; `prepareConductContext` + `lstat`/`git ls-files -- .context`/per-worktree exclude + тесты `worktree.test.ts`; `git add -A` (`gitflow.ts:160`) уважает exclude. |
| Один писатель `run.json`/доски, новый waiting/события под мьютексом | `conduct.ts` `withLock`/`persistRunState`/`recordConductEvent` + `appendConductJournal`; тесты сериализации. |
| Стоимость и `pendingTurn`: unknown ≠ 0; `turnBaseline` очищается при уходе в shell-ask; orphan/expired/ответ пишут шаг и очищают `pendingTurn` одной персистенцией; пост-ответный wait под turn-контекстом с новым `deadlineAt` | `recordConductorTurn`/`recordResumedTurn` + answer/expired/resume ветки + `validateConductorCheckpoint`; тесты cost/unknown, orphan, expired, double-account. |
| `.context` нормализация: `..`-traversal, абсолют вне корня, symlink → deny; локальный `decideConductorPermission` нормализует ресурс; серверные deny-правила — defense-in-depth | `conduct.ts` `decideConductorPermission` + overlay rules + `worktree.ts` `lstat`; тесты C1/C7 и пробы C0. |
| Внутриходовые `result`/`plan_update` после `edit` контракта — fail-closed `contract-changed` (не дефект); промпт требует завершать ход после правки контракта | существующие точки `contractStop` (`conduct.ts:3444-3452,3617-3625`) + тест C5 + промпт C10. |
| Дети и policy-loop без изменений | `childSessionPermissions`, `childPermissionPolicy`, `READ_ONLY_RULES`, `SESSION_OVERLAY`, `CONTRACT_DENY_RULES` не меняются; существующие тесты A10 зелёные. |

### Альтернативы и почему не X

| Альтернатива | Почему отклонена |
|---|---|
| Новый тул `spec_update` / `plan_edit` | SPEC Q1/Q3: лишний тул, паритет с образцом; `plan_update` остаётся для точечных правок PLAN. |
| Подтверждение SPEC человеком всегда | SPEC Q2: тормозит balanced/auto; strict сохраняет контроль. |
| Полный `*` allow как в `orchestrator-strong` | SPEC Q3: код пишут дети; сеть/субагент/skill не нужны, `subagent` обходит слот change-ребёнка/gate/бюджет. |
| Атрибуция по tool-вызовам `edit` в сообщениях сессии | SPEC Q4: хрупко к формату сервера и частичному выводу; hash-разница + событие с хэшами надёжнее и проще. |
| Авто-пере-база хэшей при любом расхождении | SPEC Q5: сломает защиту от правки ребёнком/внешней; fail-closed `contract-changed` остаётся. |
| `auto` → allow для ask | SPEC Q6: небезопасно; `auto` — reject + журнал. |
| Не журналировать shell-ответы | SPEC Q7: теряется аудит, кто разрешил команду. |
| Автозапрет/авторазрешение по таймауту | SPEC Q8: команда может быть долгой; таймаут не allow, pending остаётся. |
| Копировать `projectDir/.context` в worktree / коммитить заметки | SPEC Q9: смешивает чужие заметки, мусор в истории. |
| Дать `subagent` дирижёру | SPEC Q10: обход карточек, слота, gate, бюджета. |
| Только live e2e как доказательство | SPEC Q11: недетерминирован и не доказывает deny/отказ; unit с fake runtime/executor. |
| Трёхзначный профиль в `permissions.ts` / новый модуль | SPEC §10 «Последствия»: `PermissionPolicy` deus остаётся allow/deny для детей/executor; один реальный потребитель — профиль живёт на границе conduct, `session-watch.ts` получает callback/gate; отдельный модуль был бы pass-through. |
| Общий `.git/info/exclude` вместо per-worktree | SPEC §4.5 требует per-worktree; общий exclude меняет поведение основного дерева и других worktree. Локальная проверка git 2.56 показала: `git rev-parse --git-path info/exclude` в linked worktree указывает на общий `.git/info/exclude`; per-worktree достигается `extensions.worktreeConfig=true` + worktree-local `core.excludesFile` (проверено в temp-репозитории; карточка C7 обязана подтвердить тестом). |
| Отдельный `followUp`-путь для conductor без переиспользования watcher | Дублировал бы poll/permission-loop; выбран один watcher в `session-watch.ts`, `followUpWithConductorPermissions` = доставка `followUp(wait:false)` + `waitForSessionTurn` с gate. |

### Бюджет сложности и проверки

- Новых зависимостей: **0**. Новых модулей: **0**. Новых тулов: **0** (ровно 8).
  Новых агентских файлов: **0** (правится `deus-conductor.md`).
- Состояние: одна `phase`-энумерация + опциональный `waiting` с `reason`-энумерацией;
  дети — одна энумерация статусов (без изменений); новые поля опциональны,
  `version` остаётся 1. Лимиты не растут: `CONDUCT_MAX_ACTIVE_CHILDREN=8`,
  `CONDUCT_MAX_CHILDREN_TOTAL=32`, `CONDUCT_MAX_TURNS=60`,
  `CONDUCT_MAX_CLOSE_ATTEMPTS=3`, `CONDUCT_MAX_EVENTS=500`,
  `CONDUCT_EVENT_FIELD_MAX=300`, `PLAN.md ≤ 512 KiB`, `observe ≤ 20000`,
  `summary ≤ 4000`, handled permission ids ≤ 50.
- Потолок сложности: новые helper'ы — чистые функции + один watcher; без кэшей,
  без новых долгих блокировок (permission-опрос/ожидание вне мьютекса; под
  мьютексом только переходы/чекпоинты). `conduct.ts` уже 4008 строк — новый
  код локализован в существующих секциях (overlay/state/answer/loop); отдельный
  модуль не вводится, чтобы не плодить seam с одним потребителем; при появлении
  второго потребителя (Steward/второй профиль) — вынести (см. Revisit).
- **Реальные команды проверок (из `package.json`):**
  - `npm run typecheck` → exit 0.
  - `npm test` → exit 0 (полный регресс; `node --import tsx --test "src/__tests__/**/*.test.ts"`).
  - Точечно: `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts src/__tests__/v2/cli-conduct.test.ts src/__tests__/v2/permissions.test.ts src/__tests__/v2/worktree.test.ts` → exit 0.
  - Arch-линтера/цикломатики/eslint в репозитории нет (`package.json` scripts — только `typecheck`, `build`, `test`). Поэтому — **`manual review:`** (1) `conduct-tools.ts` не импортирует `conduct.ts` (`grep -n 'from "./conduct.ts"' src/v2/conduct-tools.ts` — пусто); (2) `session-watch.ts` не импортирует `executor.ts`/`conduct.ts`; (3) `permissions.ts` не содержит `ask` в `PermissionPolicy`; (4) 8 тулов и авторизация по `sessionID` не изменены; (5) один писатель `run.json`/доски, новые переходы под мьютексом; (6) дочерние оверлеи/`READ_ONLY_RULES`/`CONTRACT_DENY_MATCHERS` не изменены; (7) новые waiting-поля валидируются, старые checkpoint'ы читаются; (8) unknown cost не становится нулём; (9) deny > allow, одиночный shell-allow и deny опасных git-опций в `decideConductorPermission`; (10) `.context` создаётся раннером, проверяются symlink/traversal/tracked; (11) `pendingTurn`/снимок замкнуты (orphan/expired/ответ/идемпотентный повтор по `reason` — шаг и очистка одной персистенцией; хэш+снимок из одного чтения; `pendingTurn` не с `turnInFlight` и не при чужом waiting; timeout пост-ответного wait → interrupt + шаг; снимок пере-стейджится на каждом движении хэша); (12) `contract-edited` approval только `direct`/`human`. Проверка импортов может дублироваться командами в финальной карточке C11.

### Развитие и точка расширения

- Следующее изменение: Steward-советник читает `conductor.events`/`conduct-events.jsonl`
  и `RunState.steps` — локализуется в `conduct.ts` без изменения тул-контракта.
- Точка расширения permission-профиля — таблица `CONDUCTOR_SESSION_PERMISSIONS`
  + чистая `decideConductorPermission`; добавление команды в allow/deny —
  одна строка + тест, без изменения watcher'а.
- Точка расширения waiting — `reason`-энумерация + ветка в answer-dispatch +
  `validateConductorCheckpoint` + тест; новые waiting не ломают старые.
- Тесты через интерфейс: handlers `handleConductTool` и `runConductor` с fake
  runtime/board/gate; `followUpWithConductorPermissions`/`waitForSessionTurn` с
  fake `OpenCodeClient`; worktree-exclude — интеграционный temp git-репозиторий.
- Параллельные change-волны потребуют отдельного worktree на ребёнка — смена
  модели владения, отдельная ARCH-2.

### Revisit when (наблюдаемые условия)

- Сменилась major-версия `@opencode/client`/сервера или изменилась семантика
  порядка/glob-матчинга permission-правил, набор действий (`execute`,
  `automation`) или формат `resources` — перепроверить C0 и оверлей.
- Появился надёжный источник «кто писал файл» (события tool-вызовов сессии,
  OS-аудит) — риск R1 (внешняя правка во время хода) можно снять, атрибуцию
  усилить, а не ослаблять.
- Запрошены параллельные change-дети или второй писатель дерева.
- Нужна правка кода/тестов/конфигов/доки дирижёром или расширение shell
  allow-листа сверх 4 read-only git-команд — пересмотр границы доверия.
- Сработал лимит: `handledConductorPermissionIds`/журнал/`pendingTurn` в
  реальном прогоне упёрлись в потолок; или `conduct.ts` перестал помещаться в
  ревью без выноса профиля/watcher в отдельный модуль.
- Появился второй реальный потребитель трёхзначного профиля (кроме conduct).
- Изменилась политика подтверждения контракта (strict/balanced/auto) или
  владелец `.context` (durable-архив заметок).
- Worktree-config механизм (`extensions.worktreeConfig` + `core.excludesFile`)
  конфликтует с конфигурацией целевого репозитория или git меняет поведение
  per-worktree exclude.

### Docs/ADR delta

- **Новый `docs/adr/0002-conductor-contract-edit.md`**: контракт conduct
  больше не только human-owned в `balanced`/`auto` — раннер принимает правку
  `SPEC.md`/`PLAN.md` по факту completed-хода дирижёра без активного
  change-ребёнка (событие `contract-edited`); `strict` подтверждает `SPEC.md`
  человеком через `spec-approval` со снимком и откатом; shell — трёхзначный
  профиль (ask в strict/balanced через waiting, auto reject); `.context`
  исключён из worktree; дети/приёмка/8 тулов без изменений. Альтернативы,
  последствия (R1/R2/R3), наблюдаемые `Revisit when`.
- **`docs/adr/0001-conductor-mode.md`**: пометка `Amended by 0002` у решения
  «Контракт у человека» (историю не переписывать).
- **`ARCHITECTURE.md §0`**: строки `conduct.ts`, `session-watch.ts`,
  `worktree.ts` (границы/новый permission-gate и per-worktree exclude);
  компонентный состав не меняется.
- **`INDEX.md`**: зарегистрировать ADR 0002 (триггер «Проектируешь conduct
  или меняешь границы контракта/permission»), обновить описание ADR 0001.
- **Инварианты:** `invariants/runtime.md` R4 (новые waiting/события, ответ на
  shell-ask, принятый контракт дирижёра, `.context`), `invariants/team.md` C24
  (contract hash: принятые правки дирижёра), `SYSTEM_INVARIANTS.md` (описания
  доменов).
- **Документация V2:** `src/v2/docs/conductor.md` (оверлей, contract ownership,
  waiting/answer, `.context`/worktree, состояние/события, ограничения),
  `src/v2/docs/permissions.md` (conduct-профиль и границы),
  `src/v2/docs/files.md` (карта модулей), `.opencode/agents/deus-conductor.md`
  (промпт: что можно — читать, править `SPEC.md`/`PLAN.md`/`.context`,
  read-only git; что нельзя — код/тесты/конфиги/доки, `git add/commit/push`,
  `subagent`, сеть; strict-подтверждение SPEC; после правки контракта —
  завершить ход, не вызывать `result`/`plan_update` в том же ходе; ход только
  со встроенными тулами не закрывает маршрут — завершать ход тулом раннера
  или `needs_person`; `plan_update` остаётся).

---

## Неоднозначности SPEC и решения плана

| # | Неоднозначность / техническое расхождение | Решение плана |
|---|---|---|
| 1 | Порядок серверных permission-правил (первое/последнее совпадение), glob-семантика `*`/`**`, точные ресурсы `git status` без аргументов, вложенного `.context/sub/x.md`, traversal/абсолютных путей, default для неописанных действий и собственных MCP-вызовов `deus-conductor_*`, имена действий (`execute`/`automation`). SPEC §4.1/§6/§9 помечает как ГИПОТЕЗУ/O1. | Карточка **C0** (до реализации) проверяет по документации `@opencode/client`/сервера или живой пробе; результат — в `.context/conductor-contract-edit/permission-probe.md`. Оверлей (C1) строится по факту; если побеждает первое совпадение — правила/порядок инвертируются, а не копируются из образца. Без доказательства — `BLOCKED`, не догадка. |
| 2 | «В этом ходе не было ненулевого незавершённого change-ребёнка»: проверять на конец хода или в любой момент хода? SPEC §4.3 даёт оба уточнения. | Fail-closed: атрибуция только если change-ребёнок не был не-терминальным ни в один момент хода и не является им на конце. Ребёнок, завершившийся в том же ходе (например, `result`), и `idle`-ребёнок после завершённого хода блокируют атрибуцию (до accept/cancel). Тесты A7 + «idle change-ребёнок + edit PLAN → contract-changed → --answer → продолжение». |
| 3 | Одновременная правка `SPEC.md` и `PLAN.md` в strict-ходе. | `PLAN.md` принимается всегда (событие `contract-edited`, снимок PLAN), `SPEC.md` уходит в `spec-approval` (хэш SPEC не двигается). Снимок/события раздельные. |
| 4 | Ход завершился failed/timeout и контракт изменился: SPEC A7 требует `contract-changed` runner-waiting, текущий код просто завершает failed. | До `finish("failed")` (кроме aborted → `interrupted`) выполняется существующий `contractStop`: при расхождении — `suspendConductRun` (`contract-changed`, waiting, exit 2); без расхождения — fail как сегодня. |
| 5 | Неверный ответ на `spec-approval`: SPEC говорит «отказ без изменения состояния (напечатать options)», exit-код не задан. | Только `принять`/`отклонить` (trim, case-insensitive); любой другой — отказ, waiting сохраняется, options печатаются, exit 1 (как существующий отказ по неверному ответу). Синонимы не добавляются. |
| 6 | `shell-ask`: SPEC перечисляет `разрешить/allow/да` и `отклонить/deny/нет`, «любой другой текст → reject». | Реализуется буквально; «да»/«нет» регистронезависимы, любой прочий текст — `reject` (не ошибка ввода). |
| 7 | Приостановленный ход дирижёра при `shell-ask`: SPEC требует снять `turnInFlight`, но после ответа надо дождаться того же хода и не потерять его стоимость. Поля для этого в §7 нет. | Вводится опциональное `ConductorState.pendingTurn = { promptId, baseline? }` (v1-совместимо, валидируется). При waiting `baseline` переносится из `turnBaseline`, `turnBaseline`/`turnInFlight` очищаются; шаг пишется и `pendingTurn` очищается одной персистенцией (ответ/expired/orphan на resume); `turns` инкрементится при уходе в shell-ask; пост-ответный wait — под turn-контекстом с новым `deadlineAt`. Альтернатива — не ждать исходный ход — отклонена: теряет стоимость/может закрыть маршрут. |
| 8 | `.context/` «per-worktree exclude»: в git 2.56 `git rev-parse --git-path info/exclude` в linked worktree указывает на общий `.git/info/exclude`; запись в `$GIT_DIR/info/exclude` worktree не действует. Каталог `.context` по SPEC создаёт модель первым edit; symlink/traversal/tracked `.context` не описаны. | Раннер создаёт `<workDir>/.context` как реальный каталог и проверяет `lstat` (не symlink); C1 нормализует путь и deny'ит traversal/абсолют вне корня/symlink; C7 использует `extensions.worktreeConfig=true` + worktree-local `core.excludesFile` и проверяет `git ls-files -- .context` (tracked → fail-closed в worktree, предупреждение в in-place). Общий `.git/info/exclude` отклонён: меняет основное дерево/другие worktree. |
| 9 | Проверка контракта перед apply в `projectDir` при worktree: если дирижёр принял новую версию в worktree, `projectDir` до merge содержит старую версию и существующая проверка дала бы ложный `contract-changed`. | Перед apply в worktree: `workDir` обязан совпадать с принятым хэшем; `projectDir` допускается либо принятый хэш, либо хэш контракта из `baseCommit` (ожидающий merge); иначе — `contract-changed`. После merge финальный gate проверяет `projectDir` против принятого хэша. |
| 10 | `contractEditPending` — SPEC §7 оставляет planner'у решить, хранить отдельным полем или в `waiting`. | Отдельное поле не вводится; `file`/`hashBefore`/`hashAfter` живут в `waiting` (`reason:"spec-approval"`). Меньше состояния — один источник для ответа/валидации. |
| 11 | Представление `absent` в `<runDir>/contract/`. | Отсутствие файла снимка = `absent`; отдельный маркер не нужен. Восстановление при `absent` удаляет целевой файл. |
| 12 | Имена новых полей waiting/событий и как хранить command/request id в событиях (SPEC §7 перечисляет виды событий и «существующие поля»). | `waiting`: `requestId?`, `command?`, `file?`, `hashBefore?`, `hashAfter?`; события: `detail` (обрезан 300) + `hashBefore`/`hashAfter`/`decision`/`turn`/`autonomy`. `decision` расширяется до `"wait"|"continue"|"allow"|"reject"`. |
| 13 | Ход дирижёра только с `read`/`edit`/`shell` (без тулов раннера): `toolCalls` считает только MCP-тулы, и цикл может уйти в `closing`. SPEC сценарий 1 этого не оговаривает. | Поведение цикла не меняется (SPEC §4.6: остальное без изменений); в C10-промпте дирижёру явно предписано завершать такой ход вызовом тула раннера или `needs_person`, иначе маршрут закроется преждевременно. Риск зафиксирован; владелец может отдельно решить считать встроенные тулы активностью. |
| 14 | Стоимость хода, прерванного `shell-ask` и затем `expired` (запрос исчез, ход мог не завершиться). | Записывается шаг хода по `pendingTurn.baseline`/`sessionInfo` или `costKnown:false` (никогда не 0); `pendingTurn` очищается той же персистенцией. При успешном ожидании — delta от `pendingTurn.baseline`. Тесты на unknown и expired-шаг. |
| 15 | Приоритет deny над allow и allow только для одиночной команды без метасимволов; SPEC R2 признаёт общий текстовый обход, но не описывает precedence. | Локальное `decideConductorPermission`: deny проверяется по всей строке и побеждает allow; allow — только `^git (status\|diff\|log\|show)(\s+[^;&\|<>$\x60\n]*)?$`; составные команды (`&&`, `;`, `$(...)`, backticks) → deny/ask. Помимо метасимволов, allow-строка отвергается при опасных git-опциях (`--output`, `-O`/`--open-files-in-pager`, `--no-index`, `--ext-diff`, `--textconv`, `--exec-path`, `--upload-pack`, `-c`, `--config`, `--config-env`): `--output` пишет файл, `--no-index` читает произвольные пути, `--ext-diff`/textconv запускают внешние команды. Тесты A2 на `git status && git commit …`, `git diff; rm -rf …`, `git log $(…)`, `git show <backtick>…`. Те же git-опции запрещаются deny-правилами и в серверном оверлее (defense-in-depth; тест проверяет и семантику списка), textconv по умолчанию (porcelain diff/log) принимается как ограничение R2 и документируется. |
| 16 | `.context` путь: нормализация, traversal `..`, абсолютные пути, symlink, создание каталога. | Каталог создаёт раннер; `lstat` не symlink; `decideConductorPermission` нормализует `edit`-ресурс и deny'ит выход за `<workDir>/.context/`; серверные deny-правила на `..`/абсолют/`**/.context/**` вне корня — defense-in-depth; C0 пробует `edit .context/../x` и абсолютный путь. |
| 17 | Ошибки `pendingPermissions`/`replyPermission`: timeout/5xx не равны «запроса нет»; запрос мог быть уже отвечен в UI. | Только authoritative «нет запроса/уже отвечен» → `shell-ask-expired` + шаг; timeout/5xx/транспорт → waiting сохраняется, `shell-ask-expired` не пишется, отказ exit 1, повтор безопасен. |
| 18 | Снимок контракта устаревает при пере-базе (`--answer` на `contract-changed`) и дозаполнении хэшей на resume; последующий strict-reject откатил бы не ту версию. | Снимок пере-стейджится на всех путях, двигающих/фиксирующих принятый хэш (старт, resume-дозаполнение, `contract-changed` answer, принятая правка, `plan_update`, `spec-approval` accept). Тест «re-base → later reject → файл равен последней принятой версии». |
| 19 | `idle` change-ребёнок после завершённого хода: по букве SPEC §4.3 он не терминален и блокирует атрибуцию во всех последующих ходах до accept/cancel. | Принято fail-closed явно: любой не-терминальный change-ребёнок (`starting|running|idle|gating`) блокирует атрибуцию; тест «idle change-ребёнок + edit PLAN → contract-changed → --answer → продолжение». |
| 20 | `result`/`plan_update` в том же ходе после `edit` контракта сравнивают с принятым хэшем до boundary-атрибуции → `contract-changed`. | Не дефект (fail-closed), сохраняется; описано в Architecture; C10-промпт и conductor.md требуют после правки контракта завершать ход, не вызывать `result`/`plan_update` в том же ходе. |
| 21 | Текст вопроса `spec-approval`: «отклонить» уничтожает ручную правку, сделанную во время waiting (SPEC §4.4 разрешает ручную правку при «принять»). | В question/options добавляется предупреждение «отклонить откатит файл к последней принятой версии»; тест на текст/options. |
| 22 | Default серверного permission-профиля для неописанных действий и action/resources собственных MCP-вызовов `deus-conductor_*` (могут приходить как `execute`/`automation`). | C0 проверяет default и MCP-ресурсы; локальный `decideConductorPermission` fail-closed (deny по умолчанию, кроме явных правил); если сервер шлёт MCP как `execute`/`automation`, оверлей делает allow только для подтверждённых MCP-строк, а не широкий deny, ломающий тул-поверхность. |
| 23 | `contract-edited` approval `plan_update` смешивал бы прямой edit и `plan_update`; `plan_update` сам двигает хэш и пишет detail. | `contract-edited` для прямого edit всегда `approval:"direct"`, для `spec-approval` accept — `"human"`; `plan_update` не маркируется `contract-edited` (свой detail), при combined ходе атрибуция видит только остаток с `direct`. |
| 24 | `conductor.turns` при уходе в `shell-ask`: инкрементить ли ход, чтобы `CONDUCT_MAX_TURNS` его видел. | Да: ход учитывается один раз при уходе в waiting `shell-ask`; пост-ответный wait того же `promptId` и повторный `permission-ask` в том же ходе `turns` не инкрементят. Тест C2. |
| 25 | «Read-only git» allow-грамматика не ограничивает опции: `git diff --output=SPEC.md` пишет файл, `--no-index` читает произвольные пути, `--ext-diff`/textconv запускают внешние команды. | deny-проверка аргументов побеждает allow: `--output`, `-O`/`--open-files-in-pager`, `--no-index`, `--ext-diff`, `--textconv`, `--exec-path`, `--upload-pack`, `-c`, `--config`, `--config-env` → не allow; тесты A2. |
| 26 | Идемпотентный повтор ответа на runner-waiting (`conduct.ts:2244-2247`) пере-базирует хэши без разведения по `reason`. | По `reason`: `shell-ask` — не отвечать второй раз и не трогать контракт; `spec-approval` — та же персистенция, что первый ответ (хэш+снимок для «принять», идемпотентное восстановление для «отклонить»); `contract-changed`/legacy — существующая пере-база + снимок. |
| 27 | `pendingTurn` не запрещён с `turnInFlight` и с чужим waiting. | Валидация: `pendingTurn` только без waiting или с `shell-ask`, и не вместе с `turnBaseline`/`turnInFlight`. |
| 28 | Хэш и снимок читают файл дважды → гонка «снимок ≠ принятому хэшу». | Одно чтение: `hashContractBytes(buffer)` + снимок из того же buffer; `plan_update` — из записанного content, без перечитывания. |
| 29 | Исход timeout пост-ответного wait не определён (поздняя стоимость уедет в следующий baseline). | Timeout → `interruptSession`, шаг (unknown ≠ 0) и очистка `pendingTurn` одной персистенцией, затем продолжение; failed → существующая обработка/`contractStop`. |

## Non-goals (из SPEC §5)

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

## Вне плана (SPEC §11)

- Реализация, план, карточки — после подтверждения SPEC (`PLAN.md` с секцией
  `## Architecture` для ARCH-2). Этот PLAN — тот самый план.
- Никаких правок кода в рамках discovery; в этой задаче-discovery ничего,
  кроме `PLAN.md`, не меняется.

---

## Карточки

Порядок исполнения: **C0 → C1 → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 →
C10 → C11**. Карточки C9/C10 зависят от финальных фактов кода; C11 — единый
финальный чек. Каждая карточка заканчивается зелёной точечной проверкой; полный
`npm test` — в C11 (и в каждой карточке, если меняется общий модуль, —
допустимо прогнать затронутые тесты).

### C0 — Проверка ГИПОТЕЗ серверного permission-оверлея (до реализации)

- Type: exploratory
- Files: `.context/conductor-contract-edit/permission-probe.md` (только отчёт; код не меняется)
- Covers: SPEC §4.1/§6/§9 (R4, O1, ГИПОТЕЗА порядка правил)

#### Зачем?
Оверлей дирижёра и трёхзначный профиль (C1/C2) зависят от двух непроверенных
фактов: порядок применения серверных permission-правил и точные строки
`action resource` для `git status` без аргументов и вложенных `.context/*`
путей. Догадка здесь = неверный allow/deny.

#### Что?
1. Установить по документации/исходникам `@opencode/client`/сервера или живой
   пробе (smoke/временная сессия, не меняя проект deus):
   - какое совпадение побеждает в `permissions: PermissionRule[]` — первое или
     последнее; как матчатся `resource`-шаблоны (`*`, `**`, пробелы, `/`);
   - какие ровно `action` и `resources` приходят для: `shell` `git status`
     (без аргументов), `git diff --stat`, `read` `.env`, `edit` `SPEC.md`,
     `edit` `PLAN.md`, `edit` `.context/notes.md`, `edit` `.context/sub/x.md`,
     `edit` `.context/../x`, `edit` с абсолютным путём внутри и вне `workDir`,
     `edit` `src/foo.ts`, `edit` `plan.json`; относительный это путь или
     абсолютный; какие действия зовутся `execute`/`automation`/`subagent`;
   - достаточно ли шаблонов `SPEC.md`, `PLAN.md`, `.context/**` (или нужны
     `**/`-варианты) и `git status*`/`git status *` для allow; как сервер
     матчит `..`/абсолютные пути (сырая строка или нормализация);
   - **default серверного профиля** для действия/ресурса без совпадения
     (allow или ask/deny) — критично: дочерний `SESSION_OVERLAY` не содержит
     `read: allow`, но дети читают;
   - **собственные MCP-вызовы дирижёра** `deus-conductor_*`: какие
     `action`/`resources` приходят (например `execute`/`automation`/MCP-имя) —
     явный deny `execute`/`automation` не должен сломать тул-поверхность;
     зафиксировать подтверждённые строки для allow, если нужно.
2. Записать в отчёт: статус (`ПОДТВЕРЖДЕНО`/`ОПРОВЕРГНУТО`/`ГИПОТЕЗА`),
   источник (путь:строка в пакете/доке или протокол пробы), вывод «порядок
   правил = …», «default = …», «MCP-действия = …», «шаблоны для C1 = …».
   Если проверить нечем — `BLOCKED`: догадка не принимается.

#### Как?
Читать `node_modules/@opencode/schema/dist/permission.d.ts`,
`@opencode/client/README.md`, docs сервера; при доступном сервисе — временная
сессия/скрипт в `/tmp` или `npm run v2:smoke`-совместимая проба; не трогать
`src/`, `SPEC.md`, `PLAN.md`. Отчёт — markdown в `.context/`.

#### Зависимости и деградация
Блокирует C1 и C2. Деградация: без фактов оверлей не пишется (fail-closed);
если порядок — первое совпадение, C1 строит список в обратном порядке/без
широких deny перед allow; если серверный default — allow, C1 добавляет явные
deny для неописанных действий, а MCP-вызовы `deus-conductor_*` allow'ятся
только по подтверждённым строкам; если `execute`/`automation` — это MCP,
оверлей не ломает тул-поверхность.

#### Как проверить?
- `test -s .context/conductor-contract-edit/permission-probe.md` → exit 0.
- `manual review: отчёт отвечает на вопросы (порядок правил; ресурсы git
  status/вложенного .context/traversal/абсолютного пути; default для
  неописанных действий; action/resources MCP-вызовов deus-conductor_*) со
  ссылкой на источник или протоколом пробы; нет строки «ГИПОТЕЗА» в итоговом
  выводе.`

#### Откат
Удалить отчёт; кода нет.

---

### C1 — Оверлей дирижёра и трёхзначный shell-профиль

- Type: exploratory (зависит от фактов C0)
- Files: `src/v2/conduct.ts`, `src/__tests__/v2/conduct-tools.test.ts`, `src/__tests__/v2/permissions.test.ts`
- Covers: A1, A2, A11 (частично A9 — edit `.context`), A10 (регрессия)

#### Зачем?
Дирижёр должен сам читать `SPEC.md`/`PLAN.md`/код, править только контракт и
`.context`, запускать read-only git и спрашивать разрешение на остальной shell;
код/секреты/сеть/субагент остаются запрещены.

#### Что?
1. Заменить `CONDUCTOR_SESSION_PERMISSIONS` (`conduct.ts:161-164`) на оверлей
   по SPEC §4.1 и фактам C0:
   - `read`: allow (кроме секретов: `.env`, `.env.*`, `.envrc`, ключи,
     `.ssh/.aws/.gnupg` — deny);
   - `edit`: deny `*`; allow `SPEC.md`, `PLAN.md`, нормализованный
     `.context/**` (в форме, подтверждённой C0 для вложенных путей); deny
     `plan.json`, `src/**`, `docs/**`, `deus.json` и всё остальное; отдельные
     deny-правила на `..`-traversal, абсолютные пути вне `workDir` и
     `**/.context/**` вне корня (defense-in-depth, если сервер матчит сырую
     строку);
   - `shell`: `ask` `*`; allow **только одиночная команда без метасимволов**
     `; & | $ \x60 ( ) < > \n` по консервативному шаблону
     `^git (status|diff|log|show)(\s+[^;&|<>$\x60\n]*)?$` (с учётом ресурса без
     аргументов из C0) **и без опасных git-опций** (`--output`, `-O`/`--open-files-in-pager`, `--no-index`, `--ext-diff`, `--textconv`, `--exec-path`, `--upload-pack`, `-c`, `--config`, `--config-env`); deny `rm`, `mv`, `sed -i`, `tee`, `git commit`,
     `git push`, `git reset`, `git checkout`; deny проверяется по всей строке
     и побеждает allow (см. п.3); встроенные опасные команды deus (`sudo`,
     `mkfs`, `dd if=`, `curl|sh`, доступ к секретам, `env`/`set`, `printenv`)
     — deny/ask по действующей политике, не ослаблять; `git add` — `ask`;
   - `subagent`, `webfetch`, `websearch`, `external_directory`, `skill` —
     deny; `execute`/`automation` — deny, **кроме** подтверждённых C0 строк
     собственных MCP-вызовов `deus-conductor_*` (если они приходят как эти
     действия — allow иначе сломает тул-поверхность; если как отдельные
     действия — по факту C0);
   - server default/неизвестные действия — fail-closed: deny (или ask для
     shell), никакого allow по умолчанию; порядок правил серверного списка —
     по факту C0 (не копировать порядок образца слепо).
2. Не менять `LEAD_DENY_RULES` (`lead.ts:21-30`), `SESSION_OVERLAY`
   (`executor.ts:34-63`), `READ_ONLY_RULES`, `CONTRACT_DENY_RULES`,
   `CONTRACT_DENY_MATCHERS`, `childPermissionPolicy`, `childSessionPermissions`.
3. Добавить чистую `decideConductorPermission(request: {action,resources}) →
   { decision: "allow"|"deny"|"ask"; reason: string }` в `conduct.ts` с
   **явным контрактом**:
   - **precedence `deny > allow > ask`**: deny-эффект проверяется по всей
     строке команды/ресурсу и побеждает любой allow, независимо от порядка
     серверного списка; allow не может «перебить» deny-шаблон;
   - **нормализация ресурса**: `edit`/`read` путь нормализуется
     (`path.resolve(workDir, resource)`/`path.relative`), `..`-traversal,
     абсолютный путь вне `workDir`, `symlink` (проверка `lstat`/realpath) и
     выход за корень → `deny`; `SPEC.md`/`PLAN.md` — только корень `workDir`;
     `.context/**` — только под реальным `<workDir>/.context/`; `shell`
     матчится по всей строке, allow — только одиночная команда regex выше,
     любые `; & | $ \` ( ) < > \n` → `deny` (если совпал deny-лист) или
     `ask`;
   - **default**: `shell` с `*` → `ask`; прочие неописанные действия →
     `deny` (fail-closed); MCP-вызовы — только по подтверждённым C0 строкам;
   - `reason` — короткая причина для журнала/сообщения.
4. Тесты (структурная проверка правил по образцу «keeps the same contract
   paths…», `conduct-tools.test.ts:2032`; матрица A1/A2/A11):
   - `edit` SPEC/PLAN/`.context/notes.md`/`.context/sub/x.md` allow;
   - `edit` `src/**`, `plan.json`, `docs/**`, `deus.json` deny;
   - **traversal/symlink**: `edit .context/../src/foo.ts`, абсолютный путь
     внутри `.context`/вне `workDir`, `.context` как symlink → deny;
   - `shell` 4 git (без аргументов и с безопасными аргументами) allow;
     8 шаблонов deny; `npm test`/`node`/`cat`/`sed` без `-i` ask;
   - **составные/подстановки**: `git status && git commit -am wip`,
     `git diff; rm -rf src`, `git log $(whoami)`, `git show \`id\``,
     `git status | tee out`, `git status > file` → deny (или ask, но не
     allow; для deny-лист-команд — deny), allow не побеждает;
   - `subagent`/сеть/`skill`/`external_directory`/`execute`/`automation` deny;
     MCP-строки/default — по C0;
   - **git-опции не read-only**: `git diff --output=SPEC.md`, `git log -p --output=src/foo.ts`, `git show --output=x`, `git diff --no-index /etc/shadow /dev/null`, `git diff --ext-diff`, `git log -O sh`, `git -c core.pager=sh status` → не `allow` (deny или ask);
    - `read` `.env`/ключи deny, обычный файл allow; `CONDUCT_TOOL_NAMES` ровно
     8; дочерние оверлеи не изменились.

#### Как?
Правила — данные `PermissionRule[]`; `decideConductorPermission` — чистая
функция без I/O, с явным precedence и нормализацией (без новых зависимостей).
Секретные deny-паттерны взять из действующей политики (`permissions.ts:24-94`)
и `SESSION_OVERLAY`. Для нормализации путей — `node:path` + `fs.lstatSync`
(существование/симлинк); для несуществующего файла — нормализованный путь
всё равно проверяется на containment внутри разрешённого корня.

#### Зависимости и деградация
Зависит от C0. Если C0 показал первое совпадение — перестроить серверный
список правил, но локальный `deny > allow` и regex одиночной команды остаются
обязательными. Деградация: оверлей — только defense-in-depth; если сервер не
прислал `ask` для shell, hash-guard/change-ребёнок всё равно защищают
контракт/код; но тесты должны ловить отсутствие правил и составные обходы.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/permissions.test.ts src/__tests__/v2/conduct-tools.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: deny > allow и нормализация .context реализованы в decideConductorPermission; в оверлее нет allow для subagent/webfetch/websearch/external_directory/skill/execute/automation (кроме подтверждённых C0 MCP-строк); edit allow только SPEC.md/PLAN.md/нормализованный .context; дочерние константы не изменены.`

#### Откат
Один revert коммита карточки: возвращаются старые `CONDUCTOR_SESSION_PERMISSIONS`
и тесты; состояние/дети не затронуты.

---

### C2 — Permission-loop хода дирижёра: shell-ask waiting, auto reject, события

- Type: exploratory
- Files: `src/v2/session-watch.ts`, `src/v2/conduct.ts`, `src/v2/cli.ts`, `src/__tests__/v2/conduct.test.ts`, `src/__tests__/v2/conduct-tools.test.ts`, `src/__tests__/v2/permissions.test.ts`
- Covers: A3 (создание waiting, отсутствие reply до ответа), A4, A5 (таймаут/нет человека не allow), A11 (авторизация/8 тулов не меняются), A12 (валидация shell-ask — минимально)

#### Зачем?
Ход дирижёра сейчас идёт через `followUp({wait:true})`, который не отвечает на
permission-запросы (раньше всё было deny). Нужен трёхзначный обработчик:
allow/deny отвечать сразу, ask в strict/balanced — останавливать прогон в
waiting без ответа, ask в auto — сразу reject с журналом.

#### Что?
1. `session-watch.ts`: добавить опциональный conduct-gate к
   `answerPendingPermissions`/`waitForSessionTurn` (без gate поведение детей
   и executor не меняется):
   - `decide(req) → {decision:"allow"|"deny"|"ask", reason}`;
   - `handled: Set<string>`, `onAnswered?` (персист id/журнал);
   - `askPolicy: "stop" | "reject"`; `stop` → НЕ отвечать, вернуть
     `status:"permission-ask"` с `{requestID, action, resources}`; `reject` →
     `permission.reply reject` с reason/указанием идти через детей/allow-лист,
     пометка ask-rejected;
   - `allow` → `permission.reply once`; `deny` → `reply reject`;
   - таймаут/abort/ошибка reply не превращаются в allow; повторно один id не
     отвечается; при исчерпании попыток reply — как сегодня.
   - `followUpWithConductorPermissions(client, input, gate)`: доставка
     `followUp(client, {...input, wait:false})` (стабильный `id`), затем
     `waitForSessionTurn` с gate и `baseline`; результат — `permission-ask` /
     completed/failed/timeout/aborted + cost/tokens/costKnown.
2. `ConductorRuntime` (conduct.ts:1001-1021): `followUp(input, gate?)`,
   `waitTurn(input)` (WaitTurnOptions получает опциональный gate),
   `pendingPermissions(sessionID, opts?)`, `replyPermission({sessionID,
   requestID, decision, message?}, opts?)`. CLI (`cli.ts:3500-3557`) реализует
   через `client.permission.list/reply` с `withRequestDeadline`; старые fake
   runtime в тестах получают дефолтные методы (followUp игнорирует gate;
   pendingPermissions → `[]`; replyPermission — запись).
3. `conduct.ts`:
   - состояние: `handledConductorPermissionIds?: string[]` (bounded 50),
     `pendingTurn?: { promptId; baseline? }`, `waiting.requestId?/command?`,
     `waiting.reason` += `"shell-ask"`; новые `ConductEventKind`
     (`shell-denied`, `shell-ask-denied`, `shell-answer`, `shell-ask-expired`),
     `decision` += `"allow"|"reject"`;
   - цикл: строить gate из `decideConductorPermission` и автономности
     (`strict`/`balanced` → `stop`, `auto` → `reject`), `handled` из состояния;
     `onAnswered` под мьютексом добавляет id (bounded) и пишет события:
     deny-лист → `shell-denied` (detail: обрезанная команда), auto ask-reject
     → `shell-ask-denied` (detail: обрезанная команда + инструкция), allow —
     без события; сохраняет состояние;
   - при `permission-ask`: под мьютексом одной персистенцией: записать
     `waiting` (`id wait-N`, question с командой, options
     `разрешить | отклонить`, `klass:2`, `origin:"runner"`,
     `reason:"shell-ask"`, `requestId`, `command`), **перенести `baseline` из
     `turnBaseline` в `pendingTurn` (`promptId` + baseline)**, очистить
     `turnBaseline` и `turnInFlight` (чтобы старый блок resume
     `conduct.ts:1831-1847` не записал второй шаг), **инкрементить
     `conductor.turns` один раз** (ход учтён в `CONDUCT_MAX_TURNS`), phase
     `waiting`, `state.status="waiting"`, save, вернуть exit 2 (без
     `recordConductorTurn` как completed; стоимость — позже/при resume);
   - при `auto` ask-reject ход продолжается обычным путём; completed-ход
     пишется в `RunState.steps` как раньше (unknown ≠ 0);
   - `validateConductorCheckpoint`: принять новые поля/причину; для
     `shell-ask` требовать непустой `requestId`; проверить
     `handledConductorPermissionIds` (массив непустых строк) и `pendingTurn`;
     запретить одновременные `pendingTurn` и `turnBaseline`; старые
     checkpoint'ы без полей проходят;
   - `resumeConductor`: не записывать автоматически стоимость приостановленного
     `shell-ask` хода как завершённого (пропускать блок `turnInFlight ||
     turnBaseline` для waiting `shell-ask`); orphan `pendingTurn` без waiting
     разбирается в C8; `pendingTurn` при waiting сохраняется до answer/expired
     (C3).
4. Тесты (fake runtime/client): таблица `strict|balanced|auto`: strict/balanced
   → waiting с id/командой/options, `replyPermission` не вызван до ответа;
   `pendingTurn.promptId/baseline` заполнен, `turnBaseline`/`turnInFlight`
   очищены, `conductor.turns` увеличен ровно на 1; auto → `reply` reject сразу,
   событие `shell-ask-denied`, ход продолжается; allow-list → `once`;
   deny-list → `reject` + `shell-denied`; таймаут/abort → не allow; повторный
   id не отвечается дважды; `handled` персистится; `assertNotWaiting`/8
   тулов/auth не изменились; validation отвергает `shell-ask` без id и
   `pendingTurn` вместе с `turnBaseline`/`turnInFlight` или с waiting не `shell-ask`.

#### Как?
Watcher — единый цикл в `session-watch.ts`; новый код не дублирует poll.
Мьютекс — только для переходов/записи состояния; permission-list/reply и
ожидание хода — вне мьютекса. Секреты/команды в событиях обрезаются
`clipConductField`.

#### Зависимости и деградация
Зависит от C1 (оверлей/решение). C3 (`--answer`) зависит от C2. Деградация:
если watcher/gate недоступен в runtime (старый fake), conductor работает по
старому `followUp` (без permission-loop) — только тестовый fallback, в CLI
gate всегда передан; production-путь покрыт тестами с fake client/runtime.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts src/__tests__/v2/permissions.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: дочерний путь session-watch без gate не изменён; waiting shell-ask содержит requestId; auto не создаёт waiting; таймаут не отвечает allow.`

#### Откат
Revert коммита; новые поля опциональны, старые checkpoint'ы не ломаются.
Состояние с `shell-ask` без кода C2 не продолжается (осознанный fail-closed).

---

### C3 — `--answer` для shell-ask: once/reject, идемпотентность, expired, resume

- Type: exploratory
- Files: `src/v2/conduct.ts`, `src/v2/cli.ts`, `src/__tests__/v2/conduct.test.ts`, `src/__tests__/v2/cli-conduct.test.ts`
- Covers: A3 (ответ, идемпотентность, чужой ответ), A5 (resume без ответа, expired)

#### Зачем?
Ответ человека на `shell-ask` интерпретирует раннер (а не модель): ровно один
`permission.reply`, идемпотентный повтор, консервативный reject, а исчезнувший
запрос не должен подвесить прогон.

#### Что?
1. В answer-ветке `runConductor` (`conduct.ts:2235-2270`) разветвить по
   `waiting.reason`; существующие `undefined` (conductor) и `contract-changed`
   не менять.
2. `shell-ask`:
   - разбор ответа: `разрешить|allow|да` (trim, case-insensitive) → `once`;
     всё остальное (включая `отклонить|deny|нет`) → `reject`;
   - идемпотентность как у существующих waiting: если `waiting.answerHash`
     уже есть — тот же hash → не отвечать второй раз (идемпотентный повтор; контракт не трогать, `pendingTurn` разобрать по общим правилам: шаг + очистка одной персистенцией),
     другой — отказ; если waiting уже очищен — CLI отказ «not waiting»;
   - проверить pending-запрос через `runtime.pendingPermissions(sessionID)` с
     дедлайном; **ошибки различать**: authoritative «запроса нет» (успешный
     список без `requestId` или явный not_found) → expired; timeout/5xx/
     транспорт/иная ошибка → НЕ expired: waiting и `pendingTurn` сохраняются,
     `reply` не вызывается, отказ с ошибкой (exit 1), повтор безопасен;
   - запрос есть → `runtime.replyPermission({sessionID, requestID, decision,
     message?})`:
     - успех/«уже отвечен этим же id» → добавить id в
       `handledConductorPermissionIds` (bounded), записать
       `answer`/`answerHash`/`deliveredAt`, событие `shell-answer` (detail:
       обрезанная команда + requestId, decision allow/reject), очистить
       waiting, phase active;
     - ошибка «запрос уже отвечен/исчез» (например, UI) → не падать и не
       отвечать второй раз: ветка expired (см. ниже); timeout/5xx/транспорт
       → waiting сохраняется, ошибка/exit 1, повтор безопасен;
   - expired (authoritative «нет запроса»/«уже отвечен»): `reply` не
     вызывается; событие `shell-ask-expired`; **записать шаг хода по
     `pendingTurn.baseline` + `sessionInfo` или `costKnown:false` (unknown ≠
     0)**, очистить waiting и `pendingTurn` **одной персистенцией**; phase
     active; `CONDUCT_CONTINUE_PROMPT` + пометка «команда не выполнена»;
   - после успешного reply: если `pendingTurn` есть — дождаться исходного хода
     через `runtime.waitTurn` (promptId, baseline, model, conductor gate,
     handled) **под turn-контекстом**: новый `AbortController` (связан с
     `options.signal`), `currentTurn` с `number = conductor.turns`, `hooks`,
     `signal`, **новый `deadlineAt = Date.now() + options.timeoutMs`**
     (именно его передать в `waitTurn`; не старый истёкший дедлайн); если
     снова `permission-ask` — записать новое waiting `shell-ask` с тем же
     `pendingTurn` (без повторного инкремента `turns`) и выйти с exit 2;
     если idle/completed/failed/timeout — **одной персистенцией** записать
     `StepExecution` дирижёра (cost из baseline/session, unknown ≠ 0) и
     очистить `pendingTurn`. Исход фиксирован: `timeout` → сначала
     `runtime.interruptSession(conductor.sessionID)` (старый ход не остаётся
     жить и не отдаёт позднюю стоимость в baseline следующего хода), затем
     шаг (unknown ≠ 0) и `CONDUCT_CONTINUE_PROMPT`; `failed` → существующая
     обработка failed/`contractStop`; `idle`/completed → шаг и
     `CONDUCT_CONTINUE_PROMPT`. Если `pendingTurn` нет —
     `CONDUCT_CONTINUE_PROMPT`.
3. Resume без ответа уже возвращает waiting до resumeConductor
   (`conduct.ts:2160-2164`, `cli.ts:3180-3190`): проверить, что для
   `shell-ask` сессия не трогается, вопрос/options печатаются, exit 2; для
   `--answer` CLI-валидация (`cli.ts:3111-3118`) уже принимает любой waiting.
4. Тесты (fake runtime/CLI): allow → ровно один `reply once` + продолжение;
   `отклонить` и произвольный текст → `reply reject`; повтор того же ответа
   идемпотентен (нет второго reply), другой ответ — отказ; expired (успешный
   пустой список) → `shell-ask-expired` + шаг хода (unknown → `costKnown:false`,
   не 0) + `CONDUCT_CONTINUE_PROMPT` с пометкой + reply не вызван + одна
   персистенция; **timeout `pendingPermissions` → waiting сохранён, expired не
   записан, reply не вызван**; ошибка reply «уже отвечен» → expired-ветка без
   второго reply; пост-ответный wait получает новый `deadlineAt`, `signal` и
   turn-контекст (тест: старый дедлайн истёк — новый работает); timeout
   пост-ответного wait → `interruptSession` вызван, шаг записан (unknown ≠ 0),
   `pendingTurn` очищен, продолжение (поздняя стоимость не попадает в
   следующий baseline); `pendingTurn`
   с baseline даёт стоимость хода; resume без ответа — только печать, сервис
   не вызывается; handled id восстановлен из checkpoint и не отвечается
   дважды.

#### Как?
Использовать существующие `hashAnswer`, `recordConductEvent`,
`appendConductJournal`, `persistRunState`, `conductorAnswerCommand`/
`printHumanResult`; все переходы под `lock`. `replyPermission`/
`pendingPermissions` — через runtime с `withRequestDeadline`; новые
turn-контексты — как существующий `currentTurn` (`conduct.ts:3814-3855`), с
явным новым `deadlineAt`. Шаг + очистка `pendingTurn`/`waiting` — одна
персистенция, чтобы падение не дало двойной учёт/потерю.

#### Зависимости и деградация
Зависит от C2 (waiting/gate/runtime-методы). Деградация: если permission
authoritatively исчез — прогон не зависает (expired + шаг + продолжение);
timeout/5xx не уничтожает waiting; если ответ неверный — waiting сохраняется,
exit 1; старые waiting-виды идут прежним путём.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/cli-conduct.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: до ответа replyPermission не вызывается; повтор не шлёт второй reply; timeout pendingPermissions не пишет expired; expired пишет шаг (unknown ≠ 0) и очищает pendingTurn в одной персистенции; пост-ответный wait имеет новый deadlineAt и turn-контекст; текст ответа не доставляется модели как сообщение.`

#### Откат
Revert коммита; waiting shell-ask остаётся неотвечаемым (fail-closed), старые
waiting работают.

---

### C4 — Снимок принятого контракта `<runDir>/contract/`

- Type: mechanical
- Files: `src/v2/conduct.ts`, `src/__tests__/v2/conduct.test.ts`
- Covers: A8 (снимок/откат — база), A6 (обновление снимка при принятии), §4.3/§4.4

#### Зачем?
Strict-откат `SPEC.md` и восстановление при `absent` требуют сохранённой
последней принятой версии; снимок также обновляется при каждом принятии
контракта.

#### Что?
1. В `conduct.ts` добавить helper'ы (без нового модуля):
   - `stageContractSnapshot(workDir, runDir)`: читает `SPEC.md`/`PLAN.md` из
     `workDir` **один раз** в buffer, считает хэш `hashContractBytes(buffer)` и
     пишет снимок из того же buffer в `<runDir>/contract/<file>` через
     `tmp → rename` (хэш и снимок согласованы, без второго чтения);
     отсутствующий файл → удалить соответствующий файл снимка (отсутствие =
     `absent`); `mkdir -p`.
   - `restoreContractSnapshot(runDir, workDir, file)`: если снимок есть —
     атомарно (`tmp → rename`) восстановить в `workDir/<file>`; если снимка
     нет — удалить `workDir/<file>` (best-effort, если файла нет — ok).
   - Пути фиксированы (`SPEC.md`/`PLAN.md`), без пользовательского ввода;
     `workDir`/`runDir` уже принадлежат раннеру.
2. Вызвать `stageContractSnapshot` на **каждом** пути, фиксирующем/двигающем
   принятый хэш (см. Architecture «Lifecycle снимка»):
   - старт нового прогона после фиксации `contractHashes`
     (`conduct.ts:2061-2071`);
   - resume с недостающими хэшами — после дозаполнения
     (`conduct.ts:1718-1722`) пере-стейджить снимок; если снимок уже есть и
     хэши совпадают — не трогать; если снимка нет и хэши не совпадают — не
     снимать неутверждённое (`contractStop` разберётся);
   - ответ на `contract-changed` runner-waiting (`conduct.ts:2250-2267`) —
     пере-стейдж после пере-базы обоих хэшей (C5);
   - принятая правка дирижёра PLAN/SPEC (`conduct.ts` attribution, C5) — в
     той же персистенции, что и `contractHashes`;
   - `spec-approval` «принять» (C6);
   - `plan_update` — обновление снимка PLAN в той же персистенции, что и
     `contractHashes.plan` (`conduct.ts:3619-3629`).
3. Тесты: старт создаёт `contract/SPEC.md`/`PLAN.md` (или не создаёт для
   отсутствующих); обновление перезаписывает; restore возвращает байты;
   restore при `absent` удаляет файл; tmp-файлов не остаётся; повторный
   restore идемпотентен; **resume с недостающим хэшем** дозаполняет хэш и
   пере-стейджит снимок; **сценарий «re-base (`--answer` на
   `contract-changed`) → later strict reject → файл равен последней принятой
   версии, а не прежней»** (интеграционно в C5/C6, helper-тест здесь).

#### Как?
`fs.mkdirSync(..., {recursive:true})`, `fs.writeFileSync(tmp)`,
`fs.renameSync(tmp, target)`, `fs.rmSync` для absent; никаких сетевых/сессийных
вызовов.

#### Зависимости и деградация
Независима от C1-C3; нужна C5/C6. Деградация: если снимок отсутствует у
старого checkpoint'а — создаётся только при совпадении хэшей; иначе strict
откат невозможен и `contractStop` уводит в waiting.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts` → exit 0.
- `npm run typecheck` → exit 0.

#### Откат
Revert коммита; каталог `contract/` в старых runDir остаётся мусором (можно
удалить вручную), состояние не меняется.

---

### C5 — Hash-guard: атрибуция правки дирижёру на границе хода

- Type: exploratory
- Files: `src/v2/conduct.ts`, `src/v2/cli.ts`, `src/__tests__/v2/conduct.test.ts`, `src/__tests__/v2/conduct-tools.test.ts`
- Covers: A6, A7, A8 (вход в waiting `spec-approval`), A9 (`.context` не хэшируется), A6/A8 (проверка контракта в обоих деревьях)

#### Зачем?
Прямая правка контракта дирижёром больше не внешняя правка: completed-ход без
активного change-ребёнка принимает PLAN всегда и SPEC в balanced/auto; strict
уходит в human approval; всё остальное по-прежнему останавливает прогон.

#### Что?
1. Наблюдение «активный change-ребёнок в ходе»: под мьютексом фиксировать для
   текущего хода, был ли change-ребёнок в `starting|running|idle|gating` в
   любой момент хода или на его конце (fail-closed; хелпер/поле времени
   выполнения, не в checkpoint). Сбрасывать в начале хода. **Явно: `idle`
   change-ребёнок после завершённого хода остаётся не-терминальным и
   блокирует атрибуцию во всех последующих ходах до accept/cancel** — это
   допустимое операционное следствие fail-closed (SPEC §4.3); фиксируется в
   Architecture/доках и покрывается тестом.
2. После completed-хода дирижёра (не failed/timeout/aborted) и записи стоимости
   хода, под `lock`:
   - сравнить `hashContract(workDir)` с `conductor.contractHashes` (недостающие
     поля добрать как сегодня);
   - если изменений нет — ничего;
   - если есть изменение и активного change-ребёнка в ходе нет:
     - `PLAN.md`: `contractHashes.plan = хэш, возвращённый stageContractSnapshot`
       в той же персистенции, событие `contract-edited` (detail: `PLAN.md`,
       **approval всегда `"direct"`**; `hashBefore`, `hashAfter`, `turn`,
       `autonomy`), journal, save; waiting нет; `plan_update` + `edit` в одном
       ходе — последний хэш по факту файла; `plan_update` пишет свой detail и
       сам двигает хэш/снимок, `contract-edited` с approval `plan_update` не
       смешивается;
     - `SPEC.md` при `balanced`/`auto`: `contractHashes.spec = хэш,
       возвращённый stageContractSnapshot` (одно чтение), событие `contract-edited`
       (file `SPEC.md`, approval `"direct"`), journal, save; waiting нет;
     - `SPEC.md` при `strict`: хэш НЕ двигать; создать waiting
       (`id wait-N`, question с путём, `hashBefore`/`hashAfter` и
       **предупреждением «отклонить откатит файл к последней принятой
       версии»**, options `принять | отклонить`, `klass:1`,
       `origin:"runner"`, `reason:"spec-approval"`, поля
       `file`/`hashBefore`/`hashAfter`), событие `spec-edit-pending`, journal,
       phase waiting, `state.status="waiting"`, save, вернуть exit 2;
   - при активном change-ребёнке в ходе (включая `idle`) / правке между
     ходами / внешней правке — атрибуции нет; существующий
     `contractStop`/`suspendConductRun` даёт `contract-changed` (waiting
     runner), `--answer` пере-базирует оба хэша **и пере-стейджит снимок**
     (`conduct.ts:2250-2267`); текст не доставляется.
3. Ход failed/timeout: атрибуции нет; до `finish("failed")` (кроме
   `interrupted`/aborted) выполнить `contractStop`: при расхождении —
   `contract-changed` waiting (A7), иначе fail как сегодня. Aborted →
   `interrupted` без waiting.
4. Все существующие точки (`contractStop` в цикле `3792-3799`, `result`
   `3444-3452`, закрытие `3961`, apply/final gate `cli.ts:3647-3662`,
   `conduct.ts:1188-1201`) остаются и сравнивают с принятым хэшем.
   **Внутриходовые `result`/`plan_update` после `edit` контракта** сравнивают
   с принятым хэшем до boundary-атрибуции → `contract-changed`; это не
   дефект (fail-closed), поведение сохраняется; требование к промпту — C10
   («после правки контракта заверши ход, не вызывай `result`/`plan_update` в
   том же ходе»).
   В `cli.ts` перед apply в worktree: `workDir` обязан совпадать с принятым
   хэшем; `projectDir` допускается принятый хэш ИЛИ хэш контракта из
   `baseCommit` (ожидающий merge; для `absent` — отсутствие файла); иначе
   `contract-changed`. После merge финальный gate проверяет `projectDir`
   против принятого хэша. `contractChanges` не расширять на `.context`.
5. Тесты: PLAN direct edit (balanced/auto/strict) → hash обновлён, событие
   `contract-edited` с approval `direct`, снимок пере-стейджен, waiting нет,
   следующий `contractStop` не срабатывает; SPEC balanced/auto → то же; SPEC
   strict → `spec-approval` waiting (question содержит предупреждение об
   откате), хэш не изменён, exit 2, `spec-edit-pending`; `plan_update`+edit —
   последний хэш, `contract-edited` только `direct`; A7: активный
   change-ребёнок в ходе → `contract-changed`; **idle change-ребёнок +
   edit PLAN → `contract-changed` → `--answer` → продолжение**; правка между
   ходами → `contract-changed`; failed/timeout-ход с правкой →
   `contract-changed`; правка контракта change-ребёнком (в т.ч. shell) →
   `contract-changed`; `--answer` на `contract-changed` пере-базирует хэши и
   пере-стейджит снимок (затем later reject возвращает последнюю принятую
   версию — интеграционно с C6); **`result`/`plan_update` в том же ходе после
   edit контракта → `contract-changed`**; `.context/notes.md` не влияет на
   hash-guard; CLI-проверка projectDir при pending merge (unit/CLI с worktree
   или helper-тест).

#### Как?
Атрибуция — чистый расчёт разницы хэшей + переход под мьютексом; снимок —
через C4 helper'ы. Для хэша `baseCommit` использовать git (`git show
baseCommit:SPEC.md` / `git cat-file`) в `cli.ts`/helper с обработкой
отсутствующего файла; ошибки чтения — fail-closed (`contract-changed`).
События — `recordConductEvent` + `appendConductJournal`.

#### Зависимости и деградация
Зависит от C4 (снимок) и C2/C3 (цикл/ответы уже изменены). Деградация: если
change-ребёнок активен или ход не completed — поведение как сегодня
(fail-closed). Ошибка чтения base-контракта → не принимать молча.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: contract-edited не пишется при активном change-ребёнке (включая idle), approval только direct/human; все существующие точки contractStop сохранены; --answer на contract-changed пере-стейджит снимок; .context не хэшируется.`

#### Откат
Revert коммита; `contractHashes` вернутся к старой семантике; новые события
перестанут писаться, старые checkpoint'ы совместимы.

---

### C6 — Strict `spec-approval`: ответ, откат из снимка, идемпотентность

- Type: exploratory
- Files: `src/v2/conduct.ts`, `src/v2/cli.ts`, `src/__tests__/v2/conduct.test.ts`, `src/__tests__/v2/cli-conduct.test.ts`
- Covers: A8 (ответ/откат/прочий ответ), A12 (валидация spec-approval — минимально)

#### Зачем?
В strict человек подтверждает новую версию SPEC: `принять` применяет хэш и
снимок, `отклонить` восстанавливает файл из снимка (или удаляет при `absent`),
любой другой ответ — отказ без изменения состояния.

#### Что?
1. В answer-dispatch `runConductor` добавить ветку
   `waiting.reason === "spec-approval"`:
   - `принять` (trim, case-insensitive; синонимы не добавлять — см.
     неоднозначность 5): пересчитать `hashContract(workDir).spec` (принимается
     фактический файл, даже если человек поправил руками), записать
     `contractHashes.spec` и **пере-стейджить снимок SPEC
     (`stageContractSnapshot`) в той же персистенции**, события
     `spec-approval-answer` (decision allow) + `contract-edited` (file
     SPEC.md, approval human, `hashBefore`/`hashAfter`, turn, autonomy),
     очистить waiting, phase active, pending `CONDUCT_CONTINUE_PROMPT`,
     save/journal;
   - `отклонить`: `restoreContractSnapshot(runDir, workDir, "SPEC.md")` (или
     удалить при `absent`), хэш НЕ менять, события `spec-approval-answer`
     (decision reject) + `contract-edit-rejected` (file SPEC.md, hashes),
     очистить waiting, phase active, pending `CONDUCT_CONTINUE_PROMPT`,
     save/journal;
   - любой другой текст: ничего не менять, waiting сохранить, напечатать
     options, вернуть отказ (exit 1);
   - идемпотентность: использовать `waiting.answerHash`/`answer` как у
     существующих waiting (тот же ответ — не применять дважды; другой —
     отказ); после очистки waiting повторный `--answer` CLI отвергает как
     «not waiting».
   - текст вопроса/options при создании waiting (C5) содержит предупреждение
     «отклонить откатит файл к последней принятой версии» — иначе ручная
     правка человека во время waiting пропадёт молча.
2. `validateConductorCheckpoint`: для `spec-approval` требовать
   `file === "SPEC.md"` (допустимое значение), непустые `hashBefore`/`hashAfter`,
   `origin:"runner"`, `klass:1`; невалидный `reason` отвергать.
3. Resume без ответа — существующее раннее возвращение waiting (печать
   вопроса/options/команд, сессия не трогается, exit 2); проверить тестом.
4. Тесты: strict edit SPEC → waiting (C5, question с предупреждением), `принять`
   → хэш применён, снимок пере-стейджен в той же персистенции, события;
   `отклонить` → файл восстановлен из снимка, хэш прежний,
   `contract-edit-rejected`; `отклонить` при `absent` → созданный файл удалён;
   прочий ответ → отказ, waiting и файл не изменены; PLAN при strict
   принимается без подтверждения (C5); resume без ответа — только печать;
   идемпотентность/чужой ответ (повтор `принять` не двигает хэш второй раз и не оставляет снимок ≠ хэшу; повтор `отклонить` идемпотентен); валидация битого `spec-approval` (нет hash);
   **«re-base (`--answer` на `contract-changed`, C5) → правка SPEC дирижёром →
   `spec-approval` → `отклонить` → файл равен последней принятой версии, а не
   версии до re-base»**; **resume-дозаполнение хэша → снимок обновлён → later
   reject возвращает последнюю принятую версию**.

#### Как?
Ветка answer — рядом с существующими `origin:"runner"`/`contract-changed`;
все изменения под `lock` + `persistRunState` + journal. Восстановление — через
C4 helper, не через прямую запись в обход.

#### Зависимости и деградация
Зависит от C5 (создание waiting) и C4 (снимок), C3 (общий answer-dispatch).
Деградация: если снимок отсутствует при `отклонить`, безопасно восстановить
файл нельзя; при наличии `workDir/SPEC.md` — отказ без изменения состояния
(fail-closed); если файла нет — состояние уже `absent`. Уточнить тестом.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/cli-conduct.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: при неотвеченном spec-approval contractHashes.spec не обновлён; question предупреждает об откате; accept пере-стейджит снимок; откат использует только снимок; прочий ответ не меняет состояние.`

#### Откат
Revert коммита; waiting `spec-approval` остаётся неотвечаемым (fail-closed).

---

### C7 — `.context/` в worktree: per-worktree exclude и границы

- Type: exploratory
- Files: `src/v2/worktree.ts`, `src/v2/cli.ts`, `src/__tests__/v2/worktree.test.ts`, `src/__tests__/v2/conduct.test.ts`
- Covers: A9 (worktree exclude, in-place, отсутствие в commit/merge)

#### Зачем?
Заметки дирижёра в `<workDir>/.context/**` не контракт и не код: они не
должны попасть в `git status`, `git add -A`, commit, apply или merge, но
должны быть доступны дирижёру для `edit`.

#### Что?
1. В `worktree.ts` добавить helper (например `prepareConductContext(workDir,
{ inPlace })`), вызываемый из `cli.ts` после `prepareWorkdir` только для
conduct-прогона (другие режимы не трогать):
   - **каталог `.context` создаёт раннер** (не модель): `fs.mkdirSync(
     path.join(workDir, ".context"), { recursive: true })` до первой сессии
     (SPEC сценарий 5; в `auto` shell-ask всегда reject, модель не должна
     зависеть от создания родительских каталогов edit-тулом);
   - на старте `lstat` (не `stat`): если `<workDir>/.context` — symlink или
     не каталог → **fail-closed** (ошибка до первой сессии, не следовать по
     ссылке); та же проверка после создания/для существующего каталога;
   - **tracked `.context`**: `git ls-files -- .context` в worktree/репозитории;
     если список непуст, per-worktree exclude не спасает tracked-файлы — в
     worktree **fail-closed** до первой сессии с понятным сообщением
     («project tracks .context; conductor notes cannot be isolated»), в
     in-place — предупреждение (раннер не коммитит, но файлы tracked);
   - подтвердить/реализовать per-worktree exclude (worktree): 
     `extensions.worktreeConfig=true` в repo config + worktree-local
     `core.excludesFile` на файл в gitdir worktree с `.context/` (не затирать
     существующий excludesFile: перенести его содержимое/объединить);
     идемпотентно;
   - **не** использовать общий `.git/info/exclude` как единственный механизм
     (меняет основное дерево/другие worktree); если per-worktree механизм
     недоступен в целевом git — fail-closed (в worktree) / предупреждение
     (in-place), а не тихий общий exclude.
2. Проверить, что `.context` не копируется в worktree (уже так: worktree из
   `HEAD`; если он tracked — сработал fail-closed выше), каталог создан
   раннером; `commitWorktree` (`git add -A`, `gitflow.ts:160`) и
   `mergeBranch` не видят `.context`; в in-place (`--no-worktree`) заметки
   остаются untracked в projectDir, apply/commit не запускаются (проверить
   существующий путь).
3. Тесты:
   - интеграционный temp git-репозиторий: `prepareWorkdir` → helper → каталог
     `.context` уже создан и не symlink → создать `.context/notes.md` →
     `git status --porcelain` пуст → `git add -A` → `git commit` → в коммите
     нет `.context`; основной репозиторий не исключает `.context` (если не
     было своего exclude);
   - **раннер создаёт `.context` без участия модели**; существующий symlink
     `.context` → fail-closed до сессии; tracked `.context` (`git add
     .context/notes.md` в фикстуре) → fail-closed в worktree, предупреждение
     в in-place;
   - `mergeBranch`/`applyRun` не переносят `.context` в projectDir (или
     проверка `git ls-tree`/diff);
   - in-place: `worktree:false`, заметка untracked, `apply` не вызывается;
   - helper идемпотентен, не ломает существующий `core.excludesFile`.
   - `.context/notes.md` не влияет на `contractChanges`/`hashContract`
     (проверка в conduct.test.ts).

#### Как?
Использовать `git -C workDir rev-parse --absolute-git-dir` для пути к
worktree gitdir; `git config extensions.worktreeConfig true` (repo-local) и
`git config --worktree core.excludesFile <path>`; писать `.context/` в
отдельный файл (например `<gitdir>/deus-exclude`). Создание каталога и
`lstat` — до первой сессии; ошибки git/exclude — fail-closed в worktree (не
продолжать с незащищённым `.context`), в in-place — предупреждение в лог.

#### Зависимости и деградация
Независима от C1-C6 по коду, но `.context` edit allow требует C1. Деградация:
если per-worktree config недоступен или `.context` tracked/symlink — не
откатываться молча на общий exclude и не продолжать в worktree; fail-closed
до первой сессии (владелец решает, как подготовить проект).

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/worktree.test.ts src/__tests__/v2/conduct.test.ts` → exit 0.
- `npm run typecheck` → exit 0.
- `manual review: .context создаёт раннер, lstat не symlink; tracked .context и symlink — fail-closed в worktree; helper вызывается только для conduct; общий .git/info/exclude не изменяется; в in-place нет commit/apply.`

#### Откат
Revert коммита; worktree-created конфиг остаётся в `.git/worktrees/<id>`
(удаляется с worktree); `extensions.worktreeConfig` в repo config может
остаться `true` — безвредно, отметить в отчёте.

---

### C8 — Валидация checkpoint и совместимость resume

- Type: mechanical
- Files: `src/v2/conduct.ts`, `src/__tests__/v2/conduct.test.ts`, `src/__tests__/v2/cli-conduct.test.ts`
- Covers: A12

#### Зачем?
Старые checkpoint'ы должны читаться, новые (shell-ask/spec-approval/
handledConductorPermissionIds/pendingTurn) — валидироваться и
восстанавливаться, битые поля — отвергаться до запуска сессий.

#### Что?
1. Довести `validateConductorCheckpoint` (`conduct.ts:1550-1653`) до полной
   матрицы (не дублировать то, что уже добавлено в C2/C6):
   - `waiting.reason`: допустимые `undefined`, `"contract-changed"`,
     `"shell-ask"`, `"spec-approval"`; иное — `invalid_checkpoint`;
   - `shell-ask`: непустые `requestId`, `command`; `origin:"runner"`,
     `klass:2`;
   - `spec-approval`: `file:"SPEC.md"`, непустые `hashBefore`/`hashAfter`,
     `origin:"runner"`, `klass:1`;
   - `handledConductorPermissionIds`: если есть — массив непустых строк
     (отвергать не-массив/не-строку; duplicates допустимы, bounded не
     обязателен в валидации);
   - `pendingTurn`: если есть — объект с непустым `promptId`; `baseline` —
     объект с числовым `cost` (если есть); **запрещено одновременно
     `pendingTurn` с `turnBaseline` или `turnInFlight`, а также `pendingTurn` при waiting, чей `reason` не `shell-ask`** (иначе двойной учёт или вечный pending);
   - старые checkpoint'ы (waiting `conductor`/`contract-changed`, без новых
     полей) валидны; `version` остаётся 1; `contractHashes` — как раньше.
2. `resumeConductor` (замкнутый lifecycle):
   - восстановить `handledConductorPermissionIds` в рабочий Set (через
     C2/C3);
   - **orphan `pendingTurn` без `waiting`** (падение между очисткой waiting и
     завершением `waitTurn`): атрибутировать стоимость по
     `pendingTurn.baseline` + `sessionInfo` (как `recordResumedTurn`) или
     записать `StepExecution` с `costKnown:false` (никогда не 0), затем
     очистить `pendingTurn`/`turnBaseline`/`turnInFlight` **одной
     персистенцией**; молчаливой потери стоимости нет;
   - при `waiting` `shell-ask` с `pendingTurn` — не запускать старый блок
     `turnInFlight || turnBaseline` (`conduct.ts:1831-1847`), сохранять
     `pendingTurn` до answer/expired (C3), стоимость не записывать дважды;
   - при `pendingTurn` без `waiting` старый блок `turnBaseline` тоже не
     должен записать второй шаг (baseline уже перенесён);
   - **resume-дозаполнение недостающих `contractHashes`
     (`conduct.ts:1718-1722`) пере-стейджит снимок** (C4) в той же
     персистенции;
   - старый путь `turnInFlight`/`turnBaseline` без `pendingTurn` не менять.
3. Тесты (conduct.test.ts/cli-conduct.test.ts):
   - старый checkpoint с waiting `conductor`/`contract-changed` читается и
     отвечается как раньше;
   - новый checkpoint с `shell-ask` (requestId/command) и
     `handledConductorPermissionIds` валидируется и восстанавливается;
   - новый checkpoint с `spec-approval` (file/hashes) валидируется;
   - битые: `shell-ask` без `requestId`, `spec-approval` без hash,
     невалидный `reason`, `handledConductorPermissionIds` не массив,
     `pendingTurn` без promptId, `pendingTurn` вместе с `turnBaseline`/`turnInFlight` или с waiting не `shell-ask` →
     `ConductCheckpointError`/`invalid_checkpoint` до сессий;
   - **orphan `pendingTurn` без waiting**: стоимость из baseline/sessionInfo
     записывается один раз (или `costKnown:false`), `pendingTurn` очищен,
     второго шага при следующем resume нет; **double-account**: checkpoint с
     `pendingTurn` + waiting shell-ask не пишет шаг при resume, только после
     ответа/expired;
   - resume с shell-ask waiting без ответа — печать, без сессий; с ответом —
     handled id не отвечается дважды; resume-дозаполнение хэша обновляет
     снимок (later reject возвращает последнюю версию).

#### Как?
Следовать существующему стилю `validateConductorCheckpoint` (`isRecord`,
`ConductCheckpointError`); ошибки с именем поля. Тесты — через
`resumeConductor`/CLI (как существующие "refuses an invalid checkpoint…").
Orphan-атрибуция переиспользует `recordResumedTurn`/`turnCost`.

#### Зависимости и деградация
Зависит от C2, C3, C4, C5, C6. Деградация: старые checkpoint'ы не
мигрируются (поля опциональны); битый новый checkpoint — fail-closed до
сессий; orphan `pendingTurn` не теряет стоимость молча.

#### Как проверить?
- `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/cli-conduct.test.ts` → exit 0.
- `npm run typecheck` → exit 0.

#### Откат
Revert коммита; новые поля перестанут валидироваться (риск), старые
checkpoint'ы не затронуты.

---

### C9 — ADR 0002, `ARCHITECTURE.md`, ADR 0001, `INDEX.md`

- Type: mechanical
- Files: `docs/adr/0002-conductor-contract-edit.md`, `docs/adr/0001-conductor-mode.md`, `ARCHITECTURE.md`, `INDEX.md`
- Covers: A14 (ADR/архитектурный канон)

#### Зачем?
Смена владельца контракта и границы доверия — архитектурное решение с
альтернативами; ADR 0001 утверждал «контракт только у человека», это больше не
так в balanced/auto.

#### Что?
1. Создать `docs/adr/0002-conductor-contract-edit.md` (accepted, дата
   2026-12-21, `Amends 0001`): контекст (SPEC/паритет с
   `orchestrator-strong`), решение (прямой `edit` только нормализованный
   SPEC/PLAN/.context; deny > allow и allow только для одиночной read-only
   git-команды без метасимволов; hash-атрибуция на границе completed-хода без
   активного change-ребёнка, включая `idle`; PLAN всегда, SPEC balanced/auto
   без подтверждения, strict — `spec-approval` + снимок/откат, снимок
   пере-стейджится на всех путях движения хэша; shell-профиль ask/allow/deny,
   auto reject; `.context` создаётся раннером, не symlink, tracked
   fail-closed, вне контракта и worktree; `pendingTurn` lifecycle/orphan/
   expired; дети/приёмка/8 тулов без изменений), альтернативы (из
   `## Architecture`/SPEC §10), последствия (R1/R2/R3, обновление
   R4/C24/ADR 0001), наблюдаемые `Revisit when` (см. Architecture).
2. В `docs/adr/0001-conductor-mode.md` добавить пометку `Amended by
   [0002](0002-conductor-contract-edit.md)` у пункта «Контракт у человека»
   (историю не переписывать).
3. `ARCHITECTURE.md §0`: обновить строки `conduct.ts` (атрибуция/снимок/
   waiting), `session-watch.ts` (трёхзначный gate для дирижёра),
   `worktree.ts` (per-worktree `.context` exclude); при необходимости —
   короткий абзац о смене владельца контракта. Компоненты не добавляются.
4. `INDEX.md`: добавить ADR 0002 в таблицу «Решения и планы» с триггером;
   обновить описание ADR 0001.

#### Как?
Писать по канону `architecture-plan.md`/ADR 0001 (статус, дата, контекст,
решение, альтернативы, последствия, `Revisit when`, ссылки). Ссылки —
относительные, проверяемые.

#### Зависимости и деградация
Зависит от финальных фактов C1-C8. Деградация: если факты кода изменились в
ходе реализации — синхронизировать с `PLAN.md ## Architecture` до коммита.

#### Как проверить?
- `test -s docs/adr/0002-conductor-contract-edit.md` → exit 0.
- `grep -n "0002" INDEX.md docs/adr/0001-conductor-mode.md` → находит ссылки.
- `manual review: ADR 0002 содержит альтернативы, последствия и наблюдаемые Revisit when; ARCHITECTURE.md §0 отражает факты кода; ссылки не битые.`

#### Откат
Revert коммита; ADR 0001/INDEX/ARCHITECTURE вернутся к прежнему виду.

---

### C10 — Docs/invariants/agent prompt delta

- Type: mechanical
- Files: `invariants/runtime.md`, `invariants/team.md`, `SYSTEM_INVARIANTS.md`, `src/v2/docs/conductor.md`, `src/v2/docs/permissions.md`, `src/v2/docs/files.md`, `.opencode/agents/deus-conductor.md`
- Covers: A14 (инварианты, docs, промпт)

#### Зачем?
Инварианты и канон поведения должны описывать новое поведение, иначе
ревью/верификация увидят противоречие с кодом; промпт дирижёра должен знать
новые права и запреты.

#### Что?
1. `invariants/runtime.md` R4: добавить проверяемые правила + ссылки на
   тесты: оверлей дирижёра (read/edit/shell/subagent/сеть; deny > allow;
   shell allow только одиночная команда без метасимволов; нормализация
   `.context`/traversal/symlink); трёхзначный permission-loop (ask не
   auto-allow в strict/balanced, auto reject, timeout ≠ allow, handled id не
   отвечается дважды, timeout/5xx permission-list/reply ≠ «запроса нет»);
   waiting `shell-ask`/`spec-approval` и интерпретация `--answer` раннером;
   `pendingTurn` lifecycle (перенос baseline, очистка `turnBaseline`,
   orphan/expired/ответ пишут шаг и очищают одной персистенцией, `turns`
   инкрементится при уходе в shell-ask, пост-ответный wait под turn-контекстом
   с новым `deadlineAt`); принятый контракт дирижёра (completed-ход без
   активного change-ребёнка, включая `idle`; PLAN всегда, SPEC balanced/auto;
   strict — human approval/снимок; failed/timeout не присваивает;
   внутриходовые `result`/`plan_update` после edit — fail-closed
   `contract-changed`); снимок пере-стейджится на всех путях движения хэша;
   все точки проверки сравнивают с принятым хэшем; `.context` создаётся
   раннером, не symlink, tracked `.context` fail-closed, не контракт.
2. `invariants/team.md` C24: обновить правило contract hash — сравнение с
   принятым хэшем; принятая правка дирижёра двигает хэш с событием
   `contract-edited` (approval `direct`/`human`, не `plan_update`); правка
   ребёнком/внешняя по-прежнему останавливает; снимок равен последней
   принятой версии (включая после `--answer` на `contract-changed` и
   resume-дозаполнения); `.context` исключён из worktree, tracked
   `.context` — fail-closed.
3. `SYSTEM_INVARIANTS.md`: обновить описания R4/C24 в таблице доменов (если
   изменились).
4. `src/v2/docs/conductor.md`: «Владение и границы доверия» (новый оверлей,
   deny > allow и одиночный git allow, контракт не только human в
   balanced/auto, strict-подтверждение, `.context` создаёт раннер), «Восемь
   тулов» (`plan_update` остаётся, прямой `edit` контракта разрешён
   оверлеем), «Состояние и артефакты» (новые поля/события/снимок,
   `pendingTurn`, `turns` при shell-ask), «Waiting и ответ» (новые waiting,
   ответ интерпретирует раннер, идемпотентность/expired, ошибки
   permission-list/reply, предупреждение `spec-approval` об откате),
   «Worktree/финал» (`.context` exclude/создание/`lstat`/tracked fail-closed,
   оба дерева contract check, снимок re-base), «Ограничения» (R1/R2, не
   песочница, shell-обход, idle change-ребёнок блокирует атрибуцию,
   внутриходовые `result`/`plan_update` после edit).
5. `src/v2/docs/permissions.md`: раздел conduct-профиля (read allow/секреты
   deny; edit три цели + нормализация/symlink; shell ask/allow(одиночная
   git-команда)/deny; deny > allow; subagent/сеть/skill deny; default
   fail-closed/MCP по C0; `PermissionPolicy` deus для детей/executor остаётся
   allow/deny; не песочница).
6. `src/v2/docs/files.md`: обновить строки `conduct.ts`, `session-watch.ts`,
   `worktree.ts`.
7. `.opencode/agents/deus-conductor.md`: переписать «Твоя поверхность»/
   «Контракт»/«Конец хода»: можно читать `SPEC.md`/`PLAN.md`/код, править
   `SPEC.md`/`PLAN.md`/`.context/**` (strict SPEC — подтверждение человека),
   `shell` по профилю (read-only git без ask; остальное ask; разрушительное
   deny; составные команды/подстановки не обходятся), нельзя
   код/тесты/конфиги/доки, `git add/commit/push`, `subagent`, сеть;
   `plan_update` остаётся; приёмка у gate; дети только `spawn`. **Явно:
   после правки `SPEC.md`/`PLAN.md` завершить ход, не вызывать
   `result`/`plan_update` в том же ходе (иначе `contract-changed`); ход,
   использовавший только встроенные тулы (`read`/`edit`/`shell`), считается
   ходом без тулов раннера и может закрыть маршрут — завершать такой ход
   вызовом тула раннера или `needs_person`.**

#### Как?
Обновление через `doc-builder` (update-mode), минимальный дифф, без
дублирования фактов между доками; каждый инвариант — с проверкой (тест/греп/
строка). Не трогать `SPEC.md`/`PLAN.md` задачи.

#### Зависимости и деградация
Зависит от C1-C8 и C9. Деградация: если код отклонился от плана — сначала
обновить Architecture/PLAN, затем доки; «не требуется» здесь не применимо
(факты изменились).

#### Как проверить?
- `manual review: doc-builder; R4/C24 содержат правило+почему+проверку; ссылки на тесты существуют; в conductor.md/permissions.md/deus-conductor.md нет устаревших утверждений «SPEC.md не трогать / контракт только у человека / shell запрещён целиком»; отражены deny>allow, одиночный git allow, .context создаёт раннер/tracked fail-closed, pendingTurn/orphan/expired, re-base снимка, предупреждение spec-approval, требование завершать ход после правки контракта и тулом раннера/needs_person после встроенных тулов; INDEX/ссылки не битые.`
- `grep -rn "SPEC.md не трогай\|контракт принадлежит человеку" .opencode/agents/deus-conductor.md src/v2/docs/conductor.md` → пусто (или только исторический контекст strict).
- `npm run typecheck` → exit 0; `npm test` → exit 0 (доки не ломают тесты).

#### Откат
Revert коммита; доки вернутся к прежним формулировкам (но будут расходиться с
кодом — откатывать вместе с кодом).

---

### C11 — Финальная проверка: typecheck + полный `npm test`, сверка A1–A14

- Type: mechanical
- Files: `.context/conductor-contract-edit/verification.md` (отчёт; код не меняется)
- Covers: A13, A10 (регрессия), A11 (регрессия), все A1–A14 (сверка)

#### Зачем?
Единый финальный чек: типы, полный тестовый прогон, arch-проверки и
трассировка критериев; live-прогоны доказательством не являются.

#### Что?
1. Прогнать:
   - `npm run typecheck`
   - `npm test` (полный)
   - `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts src/__tests__/v2/cli-conduct.test.ts src/__tests__/v2/permissions.test.ts src/__tests__/v2/worktree.test.ts`
   - arch-греп: `grep -n 'from "./conduct.ts"' src/v2/conduct-tools.ts` (пусто);
     `grep -n 'from "./executor.ts"\|from "./conduct.ts"' src/v2/session-watch.ts` (пусто);
     `grep -n 'ask' src/v2/permissions.ts` (только комментарии/нет `ask` в `PermissionPolicy`).
2. Сверить A1–A14 по таблице трассировки: у каждого критерия есть тест в
   `src/__tests__/v2/{conduct,conduct-tools,cli-conduct,permissions,worktree}.test.ts`
   и зелёный прогон; отдельно проверить наличие новых кейсов: составные shell
   (`&&`, `;`, `$(...)`, backticks) и опасные git-опции (`--output`,
   `--no-index`, `--ext-diff`, `-O`), идемпотентный повтор ответа по `reason`
   (shell-ask/spec-approval/contract-changed), `.context` traversal/абсолют/symlink,
   tracked `.context`, orphan `pendingTurn`/expired-шаг/double-account,
   «re-base → later reject», idle change-ребёнок, `contract-edited` только
   `direct`/`human`, предупреждение `spec-approval`, ошибки
   `pendingPermissions`/`replyPermission`, инкремент `turns` при shell-ask.
3. Записать в отчёт: команды, exit-коды, число тестов, ссылки на тесты по
   критериям, результат manual review чеклиста из Architecture; красный
   результат — вернуть в карточку-владельца, не править здесь.

#### Как?
Запускать синхронно, вывод — в файл/хвост; не запускать live-сессии/эмуляторы
как доказательство. Отчёт — markdown в `.context/`.

#### Зависимости и деградация
Зависит от C1-C10. Деградация: если тест красный — карточка не закрывается;
исправить в карточке-владельце и повторить C11.

#### Как проверить?
- `npm run typecheck && npm test` → exit 0 (единый чек).
- `test -s .context/conductor-contract-edit/verification.md` → exit 0.
- `manual review: в отчёте есть команды+exit-коды, таблица A1–A14 → тесты, Architecture/ADR delta подтверждён.`

#### Откат
Не требуется (только отчёт); при провале — откат/фикс карточки-владельца.

---

## Трассировка критериев A1–A14

| Критерий | Карточка(и) | Тесты / доказательство |
|---|---|---|
| A1 Оверлей: edit только SPEC/PLAN/нормализованный .context; остальное deny; traversal/symlink deny | C0, C1 | `permissions.test.ts` (структурная проверка + `.context/../x`, абсолют, symlink), `conduct-tools.test.ts` |
| A2 Shell-профиль + функция решения; deny > allow; allow только одиночная команда; составные/подстановки | C0, C1 | `permissions.test.ts` (матрица + `git status && git commit`, `git diff; rm -rf`, `git diff --output=...`, `git diff --no-index ...`, `git diff --ext-diff`, `git log $(...)`, `git show \`...\``, `\| tee`, `> file`) |
| A3 Shell-ask strict/balanced: waiting, reply once/reject, идемпотентность, чужой ответ; ошибки list/reply | C2 (waiting/без reply, turns), C3 (ответ/идемпотентность/ошибки) | `conduct.test.ts`, `cli-conduct.test.ts` (fake runtime) |
| A4 Shell-ask auto: без waiting, reject, `shell-ask-denied`, ход продолжается | C2 | `conduct.test.ts` (таблица strict/balanced/auto) |
| A5 Нет человека/таймаут; resume без ответа; expired (шаг unknown ≠ 0, одна персистенция) | C2 (timeout/нет allow), C3 (resume/expired) | `conduct.test.ts`, `cli-conduct.test.ts` |
| A6 Принятие правки дирижёра: hash обновлён, `contract-edited` (approval direct), снимок пере-стейджен, waiting нет, contractStop не срабатывает | C4, C5 | `conduct.test.ts` (PLAN/SPEC balanced/auto) |
| A7 Отказ атрибуции: активный change-ребёнок (включая idle), между ходами, failed/timeout, внутриходовые result/plan_update → contract-changed; child edit стоп | C5 | `conduct.test.ts`, `conduct-tools.test.ts` |
| A8 Strict SPEC: waiting `spec-approval` (предупреждение об откате), принять/отклонить/откат/absent, прочий ответ, PLAN strict; re-base → reject возвращает последнюю принятую версию | C4, C5 (вход/PLAN), C6 (ответ/откат/снимок) | `conduct.test.ts` |
| A9 `.context`: edit allow только нормализованный, не хэшируется, создаёт раннер, lstat не symlink, worktree exclude, tracked fail-closed, in-place не коммитится | C1 (edit allow/нормализация), C7 (создание/lstat/exclude/tracked/in-place) | `worktree.test.ts`, `conduct.test.ts` |
| A10 Дети без изменений | C1, C2 (регрессия) | существующие тесты `conduct.test.ts`/`conduct-tools.test.ts` зелёные |
| A11 Границы: 8 тулов, нет allow subagent/сеть/skill/external_directory (кроме подтверждённых C0 MCP-строк), auth по sessionID | C0, C1, C2 (регрессия) | `conduct-tools.test.ts` (8 тулов/авторизация), `permissions.test.ts` |
| A12 Resume: старые waiting читаются; новые валидируются/восстанавливаются; битые отвергаются; orphan `pendingTurn` атрибутируется и очищается; snapshot re-stage | C2, C6 (валидация полей), C8 (матрица/старые/битые/orphan) | `conduct.test.ts`, `cli-conduct.test.ts` |
| A13 `npm run typecheck` + `npm test` зелёные; новые тесты в 4 файлах (+worktree.test.ts для A9) | C1–C8, C11 | команды C11, exit 0 |
| A14 Docs/invariants/ADR delta с `Revisit when` (новые правила/тесты) | C9 (ADR/ARCH/INDEX), C10 (R4/C24/docs/prompt) | manual review + ссылки/грепы C9/C10 |

---

## Ответ на ревью

| Раунд | Вердикт | Находки | Что сделано |
|---|---|---|---|
| 1 | fail | 4 Major, 9 Minor | Все закрыты: shell precedence deny>allow и allow только для одиночной команды; `.context` — нормализация/создание раннером/`lstat`/tracked fail-closed; `pendingTurn` lifecycle (orphan, expired, двойной учёт, пост-ответный wait с новым `deadlineAt`); снимок пере-стейджится на всех путях движения хэша; Minor #19–#24 и правки C2/C3/C5/C7/C10. |
| 2 | fail | 1 Major, 4 Minor; `ARCHITECTURE: ready` | Major: deny опасных git-опций (`--output`, `--no-index`, `--ext-diff`, `--textconv`, `-O`, `--exec-path`, `--upload-pack`, `-c`, `--config*`) и тесты. Minor: разведение idempotent-repeat по `reason`, валидация `pendingTurn` vs `turnInFlight`/чужой waiting, хэш+снимок из одного чтения, исход timeout пост-ответного wait (#25–#29). |
