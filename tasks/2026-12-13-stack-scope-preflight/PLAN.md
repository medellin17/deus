# PLAN: stack scope + preflight проверок

> Task: 2026-12-13-stack-scope-preflight
> Status: draft — после rework по ревью, ждёт `/review-plan`
> Источник: [`SPEC.md`](SPEC.md) (active — confirmed), [`CARD.md`](CARD.md) (предложение), код `src/v2/`.
> Счётчики (продуктовые поля раннера): `plan_rework=0`, `planLimitRework=0`, `planScopeRework=0`, `cardPlanRework=0`, `cardRework=0`, `gateAttempt=0`.
> Оркестраторский счётчик ревью: `Rework: plan=1` (`.context/plan-review-report.md`) — это раунд планирования, не продуктовый `planScopeRework`.

**Маршрутизация исполнения (override).** По указанию пользователя все карточки этого
плана исполняет платный `implementer`; `implementer-local` не используется, даже если
`Type: mechanical`. Метка `Type` ниже выбрана по природе работы внутри раннера deus
(семантика C1/C2/C3) и с маршрутизацией оркестратора не смешивается (SPEC §5, §10).

---

## Design brief

### 1. Состояние

Контроль C1–C3 не вводит новых фаз. Меняются четыре множества состояния:

| Состояние | Где живёт | Переходы | Запрещённые состояния |
|---|---|---|---|
| План принят/переделывается | `state.stack.planRework` (reviewer), `planLimitRework` (потолок 8), **новый** `planScopeRework` (mechanical без `files`); в card-stack `card.planRework`, `card.planLimitRework`, **новый** `card.planScopeRework` | каждый флаг 0→1 один раз **в своём источнике** (D7): повтор своего источника → `blocked`; комбинации разных источников достижимы и дают каждый свой rework | повторная установка уже установленного флага; любой из трёх флагов при активном plan-fan-out манифесте (манифест живёт только на single-planner пути) |
| Gate-цикл карточки | `gateAttempt` 0..`maxAttempts` (default 2), `gateFeedback` | попытка → провал → feedback → следующая попытка; исчерпание → `failed` (stack) / `blocked` (card-stack); preflight-отказ попытку **не** расходует (D10) | отдельный счётчик для scope-нарушений (второй невидимый бюджет); вызов verifier после провала gate; preflight-отказ, меняющий `gateAttempt`, pending-marker или `cardImplementation` |
| Подтверждённые проверки | **производное** множество, собирается **лениво в точке preflight**: `state.baseline` + `state.steps[].gate` (stack), `card.cardStackBaseline` + `card.cardImplementation.gate` + накопление в памяти вызова (card-stack) | зелёный gate добавляет executable; ничего не удаляет | персистентный «кеш» подтверждений (второй источник истины, R9); снапшот в начале вызова до появления baseline (D3) |
| Baseline карточки (пути + хеши) | **новое** `preCardBaseline?: { path: string; hash: string }[]` — снимок грязных путей **один раз на карточку** (D8) | снимок только при входе в карточку (`3731`, fan-out `1903`, `4201`); на retry, pending-resume, эскалации, verifier-rework и replanning — только копируется; `undefined` ≠ `[]` | перезапись baseline на каждой попытке/resume/эскалации/replanning (Critical: «отмывание» нарушения ретраем или перепланированием); сравнение diff с `HEAD` без baseline (ложный stop на грязном worktree) |

Виды провала gate становятся двумя источниками одного и того же состояния:
`checks` (как сейчас) и `scope` (новое). Оба идут через `gateAttempt`/`gateFeedback`,
вердикт verifier (`defect: code`) не используется (SPEC §10.1, R6). Лимит **общий**:
две попытки всего (`maxAttempts`, default 2), как в §8 C2 — «две попытки всего, как
текущий `maxAttempts`»; отдельного бюджета для scope нет. Терминальный статус
наследует существующее расхождение путей (`failed` в stack, `blocked` в card-stack;
SPEC нормирует только «stop») — фиксируется в K7, не чинится этой задачей.

### 2. Инварианты

| # | Инвариант | Где проверяется |
|---|---|---|
| I1 | Карточка `kind: mechanical` в **свежем** плане planner всегда имеет непустой `files` | `assertMechanicalScope()` на каждом месте разбора ответа planner + тесты C1 |
| I2 | Легаси `plan.json`/fan-out slot читается без `files` как раньше (R3) | `validateStackPlan` не меняется; тест C1(в) |
| I3 | Изменённый путь вне объявленного `card.files` — провал gate, не `defect: code` и не отдельный бюджет | один helper `scopeViolations()` на оба пути + тесты C2 |
| I4 | Runner-owned (`SPEC.md`, `PLAN.md`, `plan.json`, `.deus/**`) никогда не считается нарушением scope | переиспользование `STACK_FINGERPRINT_EXCLUDES` + тест C2 |
| I5 | Preflight выполняется ровно перед платными stack implement-сессиями; источник команд — только `options.checks`; подтверждённые зелёным gate команды повторно не проверяются | вызов в двух точках (`runChangeStep`, `runImplementing`) + тесты C3 |
| I6 | Сравнение путей идёт одним нормализатором с обеих сторон (R10) | `normalizeRepoPath()` — один экспорт, два вызова + unit-тест |
| I7 | `preCardBaseline` снимается один раз на карточку и не пересчитывается на retry/resume/эскалации/verifier-rework/replanning; нарушение не «отмывается» повтором | K3/K4 тесты `scope keeps rogue file visible on retry`, `pending resume keeps baseline`, `verifier rework keeps baseline`, `replanning does not launder rogue`, `card pending resume keeps baseline` |

### 3. Границы модулей

| Модуль | Контракт после изменений |
|---|---|
| `src/v2/stack-plan.ts` | Схема и рендер **не меняются**. Добавляются: `PlanScopeError` (по образцу `PlanCardLimitError`), `assertMechanicalScope(plan): void` (бросает, если есть mechanical без `files`), экспорт `normalizeRepoPath(value)` (текущая приватная `normalizeCardPath`, R10). `parseStackPlan` и `validateStackPlan` семантику сохраняют — иначе `plan-board.ts` (`--board-from-plan`) и легаси-чтение сломаются (R3). |
| `src/v2/stack-card.ts` | Чистые helpers над git/worktree: `collectStackChangedPaths(workDir): { path: string; hash: string }[] \| undefined` (undefined = не git / нет HEAD), `scopeViolations(files, changed, baseline?): string[]` (чистая), `scopeViolationGate(violations, cardId): GateResult`, `cardChangeBaseline(workDir)` (вызывается только в точках снимка baseline). Никакого состояния, только git-вывод и переданные данные. |
| `src/v2/preflight.ts` (новый) | `checkCommandExecutables(command): string[]`, `confirmedExecutables(gates): Set<string>`, `resolveCheckPreflight(checks, cwd, confirmed): { ok: true } \| { ok: false; missing: { executable: string; checks: string[] }[] }`. Единственный потребитель `command -v`-эквивалента; ничего не пишет. |
| `src/v2/stack.ts` | Planning: ветка `planScopeRework`; prompt: `files` обязателен для mechanical; replanning: `assertMechanicalScope`; `runChangeStep`: параметр `scope` + preflight перед платной implement-сессией + `preCardBaseline` (снимок один раз на карточку). Единственный писатель `run.json`. |
| `src/v2/card-stack.ts` | Те же три контроля в своих фазах (`runPlanning`, `runCardReplan`, `runImplementing`), run-scoped `Set` подтверждений. Единственный писатель `card.json`. |
| `src/v2/gate.ts`, `pipeline.ts`, `team.ts`, `cli.ts` | **Не меняются.** Static `build`/`fix` preflight не получают (SPEC §4 C3, §8). `team.ts` продолжает передавать `checks` в `runCardStack`. |

Один писатель на состояние сохраняется: `runStack` пишет `run.json`, `runCardStack` —
`card.json`, агенты не пишут чекпоинты.

### 4. Альтернативы (и почему отклонены)

| Альтернатива | Почему отклонена |
|---|---|
| Scope-нарушение как `defect: code` через verifier | Решение пользователя §10.1: машина видит нарушение сразу на gate; verifier-бюджет не тратится. |
| Hard-stop на первом выходе за scope | Ретрай через gate уже существует и даёт исполнителю шанс убрать лишнее; stop на первом нарушении превращает опечатку в потерянный прогон. |
| Собирать список путей парсингом `collectStackDiff` (формулировка CARD.md) | R4: markdown для evidence, парсинг хрупок (renames, untracked, усечение на 30k). Берём git plumbing с теми же exclude-паттернами. |
| Сравнивать diff только с `HEAD` | Worktree может быть грязным до старта карточки (`--no-worktree`): чужие правки попадут в diff, gate упадёт, feedback попросит откатить файл, которого карточка не касалась. Отсюда `preCardBaseline` (пути + хеши, D8). |
| Пересчитывать baseline путей на каждой попытке/resume/эскалации (первая редакция плана) | Critical №1: чужой файл, созданный попыткой 1 или local-сессией, входит в новый baseline и вычитается — нарушение «отмывается» ретраем, §8 C2 «второй выход → stop» не срабатывает. Baseline якорится один раз на карточку (D8). |
| Baseline как множество путей без содержимого | Major №2: пред-существующий грязный файл вне scope, который карточка правила или удалила, всё равно вычитается — молчаливая потеря незакоммиченной работы. Берём `path → hash` (D8). |
| Assert `assertMechanicalScope` на весь `parsed.plan` в replanning до merge | Major №3: переширок (легаси-соседняя mechanical-карточка без `files`, честно возвращённая planner'ом, блокирует валидное перепланирование) и обходим перетегом соседа mechanical→exploratory. Assert — только на пересмотренную карточку после merge (D9). |
| Preflight после pending-persist (`gateAttempt`/pending-marker уже записаны) | Major №11: отказ тратит попытку и стирает `cardImplementation`; маркер утекает в чекпоинт. Preflight — внутри `shouldExecute`/цикла до pending-mutation и до loop-persist (D10). |
| Жёсткий throw на «mechanical без files» внутри `validateStackPlan` | R3: ломает resume легаси-прогонов и `--board-from-plan`. Проверка живёт отдельно и вызывается только на свежем ответе planner. |
| Кэшировать подтверждённые команды в чекпоинте | R9: второй источник истины; `state.steps[].gate` уже хранит прошедшие gate-результаты. |
| Scope-проверка после `runGate` | Gate может создавать файлы (coverage, артефакты). Проверка **до** gate не видит их в первом прогоне, а артефакты прошлой попытки уже входят в `preCardBaseline`. |
| Subtree-покрытие для `files` (запись вида `dir` покрывает `dir/**`) | **Взято**: точное сравнение даёт ложный stop, если planner объявил каталог (D4). Альтернатива (только точное совпадение) отвергнута ценой ложного блокирования. |

### 5. Бюджет сложности

- Новый модуль ровно один — `src/v2/preflight.ts`; новых зависимостей нет (node stdlib + git).
- Новых полей чекпоинта два: `planScopeRework?: boolean`, `preCardBaseline?: { path: string; hash: string }[]` (stack) и те же два поля в `card.json` с валидацией в `card-checkpoint.ts`. Отдельного счётчика для scope-ретраев нет.
- Baseline хешей ограничен числом грязных файлов карточки (обычно 0–3); новых обходов дерева сверх `stackFingerprint` нет.
- `runChangeStep` получает максимум один новый параметр и один новый вид результата; `gate.ts` не растёт.
- Не делаем: контейнерный gate, snapshot-изоляцию, preflight для static `build`/`fix`, запрет чтения вне scope, широкую реорганизацию `stack.ts`/`card-stack.ts`.

### 6. Явные решения PLAN (для reviewer'а)

- **D1 (R3).** Разделение fresh/legacy: enforcement — только `assertMechanicalScope`, вызванный на ответе planner (planning в обоих путях, replanning-карточка после merge, кандидат plan-fan-out). `validateStackPlan` остаётся прежним. Exemption-точки называются явно: `validateStackPlan` при чтении `plan.json`/`card.json` и `--board-from-plan` (`plan-board.ts:467`) — внешний план считается легаси-входом (находка №21), C1 к нему не применяется, его `files` используются только для раскладки доски.
- **D2 (R4).** Источник списка путей: `git diff --name-status -z --no-renames HEAD -- . <STACK_FINGERPRINT_EXCLUDES>` + `git ls-files --others --exclude-standard -z -- . <excludes>` (проверено в temp-репо: удаление даёт `D old`, rename при `--no-renames` даёт `D old` + `A new`, untracked — отдельно; status нужен, чтобы отличить удаление от правки при хешировании). Принятые допущения (в инвариант K7): `<excludes>` — дословные значения константы `:(top,exclude)…` (plain-имена исключают не так); repo без HEAD (unborn) → git бросает → `undefined` → проверка пропускается, тест на no-HEAD; ignored-untracked не видны (`--exclude-standard`); submodule виден одним путём; переименование чужого файла внутрь scope — violation по старому пути.
- **D3 (R9).** Множество подтверждённых команд **производное и ленивое**: собирается в точке preflight как union текущего `state.baseline`/`cardStackBaseline`, всех `state.steps[].gate`/`card.cardImplementation.gate` и накопленного в памяти вызова; не снапшотится в начале вызова (иначе baseline, посчитанный позже, в него не попадает). После нового вызова card-stack команды предыдущих карточек перепроверяются локально (`command -v`, без сессии): интерпретация R9, фиксируется в K7; наблюдаемый критерий C3(в) не меняется.
- **D4.** `files[i]` покрывает точный путь и его поддерево (`files[i]` или `files[i] + "/"`); правило шире буквального ⊆ из SPEC §4 C2 и потому **поименовано в инварианте и доках K7** (причина: planner объявляет каталог, точное сравнение даёт ложный stop; D4 несёт нагрузку в team-тестах).
- **D5 (R10).** Один `normalizeRepoPath` для карточки и для git-вывода (`\`→`/`, `./`, `//`, `.`-сегменты).
- **D6.** Отклонения, зафиксированные осознанно: (а) кандидат plan-fan-out с mechanical без `files` становится `valid:false` с причиной; если невалидны все кандидаты, run завершается `failed` (существующая ветка `stack.ts:2724`), а не `blocked` — отклонение от §8 C1(а) названо в K7 и покрыто тестом; (б) replanning, вернувший mechanical без `files` на **пересмотренной** карточке, закрывает run как `blocked` (бюджет `cardPlanRework` уже израсходован), при этом промпт перепланирования обязан предупредить planner (D9) — иначе это не «непослушание», а недоговорённый контракт.
- **D7 (флаги, находка №8).** Семантика — **бюджет на источник**: `planRework` (reviewer), `planLimitRework` (потолок), `planScopeRework` (scope) независимы, каждый 0→1; повтор своего источника → `blocked`; последовательности между источниками достижимы и каждая получает свой rework. Каждая ветка проверяет **только свой** флаг (существующие проверки чужого флага — `planRework === 0` в card-stack — убираются). В card-stack ограниченный `for (attempt < 2)` заменяется циклом с потолком по числу источников (3) и проверкой своего флага, чтобы `limit→scope` не упирался в конец цикла. Валидатор запрещает `planScopeRework === true` при активном plan-fan-out манифесте; тип `card.planScopeRework` валидируется в `card-checkpoint.ts`.
- **D8 (baseline карточки).** `preCardBaseline` — снимок **грязных** путей карточки с хешем содержимого (`sha256` байтов файла, symlink → цель, каталог/submodule → литерал `<tree>`; удалённый на момент снимка не бывает), берётся **один раз на карточку** — только при входе в карточку: `3731` (первая карточка), `1903` (fan-out verify, следующая карточка), `4201` (обычный переход). На gate-retry, pending-resume, paid-эскалации, verifier-rework и **на выходе replanning** значение **копируется, не пересчитывается** (Maj-4/R2-1: переснимок на replanning включал бы rogue предыдущей попытки в baseline и «отмывал» его, даже если `files` пересмотренной карточки изменились — вариант «переснимать при смене `files`» отклонён как тот же канал). `undefined` (легаси/не захвачен) ≠ `[]` (захвачен на чистом worktree): маркер достижим по `state.steps` — если записи `implement-<cardId>` ещё нет, снимок делается до первой сессии; если есть — scope-проверка этой попытки пропускается с пометкой в артефакте (post-session снимок не делаем). Изменённый/удалённый пред-грязный файл вне scope — violation (хеш изменился или файла нет).
- **D9 (replanning).** `assertMechanicalScope` применяется к **пересмотренной карточке после merge** (`assertSingleCardRevision` + `mergeSingleCardRevision`), а не ко всему `parsed.plan` до merge; `buildStackCardPlanPrompt` получает правило «mechanical ⇒ непустой литеральный `files`» и prompt-assertion.
- **D10 (preflight).** Проверка выполняется **внутри** исполняемой попытки, до pending-mutation (stack: до `result.status = "failed"`/`updateCardProgress`/`persist` в `runChangeStep`) и до loop-persist (card-stack: до `persist(... gateAttempt: nextAttempt ...)`), поэтому отказ не создаёт сессию, не инкрементит `gateAttempt`, не пишет pending-marker и не стирает `cardImplementation`. На каждой исполняемой платной попытке, включая gate-retry, preflight повторяется (подтверждённые команды к этому моменту уже в множестве).
- **D11 (парсер).** Quote-aware сплит: сканирование посимвольно с состоянием `'…'`, `"…"`, `\`-экранирование, `$(…)`/backtick-подстановки; разделители `&&`, `||`, `;`, `|`, `\n` **вне** кавычек и подстановок. В сегменте отбрасываются ведущие `VAR=value`, `!`; обёртки `env`, `sudo`, `timeout`, `command`, `exec`, `nice`, `nohup` пропускаются, и резолвится следующая команда (у `env` дополнительно пропускаются присваивания и флаги, у `timeout` — длительность). `sh|bash|dash|zsh` с `-c` → резолвится сам shell. `~/`-путь разворачивается вручную. Граница слепоты (принята и покрыта тестами): команды внутри `$(…)`/backtick, `xargs`, `find -exec` не резолвятся.
- **D12 (верификация).** K8 доказывает «V1 не изменён» по всему `src` вне `src/v2`/`src/__tests__/v2` (`git diff` + `git status --porcelain`, включая untracked), а не по четырём путям; регрессионные тесты находок №1–№12 поименованы в карточках K1–K6 и сведены в таблице трассы.

### 7. Принятые интерпретации (в инвариант и доки K7)

Перечислены, чтобы ревью и приёмка не приняли их за дефект scope-контроля:

1. Терминальный статус при исчерпании gate расходится между путями (`failed` в stack, `blocked` в card-stack) — наследуется, SPEC нормирует только «stop».
2. D4 subtree шире буквального ⊆ SPEC; причина и тест — в инварианте.
3. Fan-out: all-invalid → `failed` без rework (отклонение от §8 C1(а), по прецеденту `planLimitRework`).
4. R9/card-stack: после нового вызова подтверждённые команды перепроверяются локально, без сессии.
5. D2-края: excludes дословно, no-HEAD → пропуск, ignored-untracked не видны, submodule — один путь, rename — оба пути.
6. `--board-from-plan` — exemption C1 (легаси-вход, `files` только для раскладки доски).

---

## Карта карточек

| Карточка | Type | Контроль | Зависит от |
|---|---|---|---|
| K1. C1: механизм + полный `runStack` | mechanical | C1 | — |
| K2. C1: card-stack, replanning, fan-out, легаси-resume | mechanical | C1 | K1 |
| K3. C2: пути из git + полный `runStack` | mechanical | C2 | K1 |
| K4. C2: board mini-stack | mechanical | C2 | K3 |
| K5. C3: модуль preflight + полный `runStack` | mechanical (см. оговорку в карточке) | C3 | K1 |
| K6. C3: board mini-stack | mechanical | C3 | K4, K5 |
| K7. Инвариант и доки | mechanical | Общее | K1–K6 |
| K8. Финальная верификация | mechanical | Общее | K7 |

---

## K1. C1: механизм «mechanical без files» + полный `runStack`

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `src/v2/stack-plan.ts`
- `src/v2/stack.ts`
- `src/__tests__/v2/stack-plan.test.ts`
- `src/__tests__/v2/stack.test.ts`

**Read:** `src/v2/stack.ts:3488-3545` (ветка `PlanCardLimitError` — образец), `src/__tests__/v2/stack.test.ts:2179-2298` (тесты потолка карточек), `src/__tests__/v2/stack-plan.test.ts` (схема/рендер).

### Зачем

SPEC C1: `files` для mechanical — «честные слова» планировщика. Без enforcement
исполнитель правит любые файлы worktree, лишнее ловится только глазами. Потолок
карточек уже получил ровно такую механику (один rework, второй план → `blocked`),
повторяем её, не трогая бюджет reviewer'а.

### Что

- Planner-промпт: для `kind: "mechanical"` поле `files` обязательно; для
  `exploratory` — по-прежнему опционально.
- Свежий план с mechanical без `files` → plan-дефект: один rework planner с
  просьбой заполнить scope (`planScopeRework` 0→1), второй такой план → `blocked`.
- `planRework` reviewer'а и `planLimitRework` не расходуются.
- Легаси-чтение `plan.json` не меняется (за это отвечает `validateStackPlan`, его
  не трогаем).

### Как

1. `stack-plan.ts`: `export class PlanScopeError extends Error` с `readonly cards: string[]` и сообщением `mechanical cards must declare files: <ids>` (рядом с `PlanCardLimitError`).
2. `stack-plan.ts`: `export function assertMechanicalScope(plan: StackPlan): void` — `plan.cards.filter(c => c.kind === "mechanical" && c.files === undefined)`; пустой список → return, иначе throw `PlanScopeError`. Ни `parseStackPlan`, ни `validateStackPlan` не вызывают её внутри.
3. `stack.ts`, prompt (`buildStackPlannerPrompt`, строка про `files`): заменить «поле необязательное» на «`files` обязательное для `kind: "mechanical"` … для `exploratory` необязательное». Строку схемы ответа не менять.
4. `stack.ts`, `ApprovedStackCore`: `planScopeRework?: boolean;`. Валидация чекпоинта — по образцу `planLimitRework` (строки 509-511); в `planFanout` guard (строки 466-469) добавить `planScopeRework === true` в запрет активного манифеста; в `planSinglePath` (3485-3490) добавить `state.stack.planScopeRework === true`. **Maj-5/D7:** в limit-ветке (`3524`) снять чужой флаг — было `state.stack.planRework === 0 && state.stack.planLimitRework !== true`, остаётся только `state.stack.planLimitRework !== true`; иначе `reviewer→limit` в полном стеке даёт мгновенный `blocked`, а в card-stack после K2 — limit-rework (расхождение путей при R1).
5. `stack.ts`, planning (после `parseStackPlan`): `try { plan = parseStackPlan(...); assertMechanicalScope(plan); }`, отдельная ветка `catch (error instanceof PlanScopeError && state.stack.phase === "planning")`: `result.status = "failed"`, артефакт шага; если `planScopeRework !== true` → `planScopeRework: true` + `reworkFeedback` (перечислить id карточек и требование литеральных путей), persist, `return runStack(...)`; иначе `finish("blocked", "plan rework limit reached\n\n" + result.error)`.
6. Тесты: `stack-plan.test.ts` — `assertMechanicalScope` бросает на mechanical без files (id в сообщении), пропускает exploratory без files, легаси-объект без `kind`, не влияет на `validateStackPlan`; `stack.test.ts` — обновить prompt-assertion (873-881). Правило для механических тестов (находка №5): helper `mechanicalCard(id, files)` получает **обязательный** второй аргумент, и `files` — это **объединение фактических записей fake по всем попыткам и обоим исполнителям** (например `implement-<id>.txt` от local и `paid.txt` от paid в одном эскалационном тесте), а не только записи последней попытки. В тестах, чей предмет — **пустой paid-diff после эскалации** (`1919-1931`), записи **не добавляются**: там `requireChanges` ложен, и `files` объявляется литералом пути, который тест и так упоминает; тест обязан остаться проверкой пустого diff. В тестах planning-fail/resume-fail (`2027`, `2078`, `2549`, `2590`) сессий нет — `files` литерал без записи. Добавить кейсы: «rework вместо failed, `planRework === 0`, `planScopeRework === true`, phase `plan_review` после исправленного плана»; «второй такой план → `blocked`»; последовательности флагов (D7, находки №8/Maj-5) — **все пары**: «reviewer→limit», «reviewer→scope», «limit→scope», «scope→limit»; в каждой обе реакции отрабатывают (число planner-сессий = 3: исходная + два rework'а, `planRework`/`planLimitRework`/`planScopeRework` выставлены по своим источникам), а повтор того же источника → `blocked`.

### Зависимости и деградация

- Внутренних зависимостей нет.
- Деградация: любой путь, который парсит план для чтения (не свежий) и не вызывает `assertMechanicalScope`, продолжает работать — это осознанно (R3).
- Откат: revert перечисленных файлов; поле `planScopeRework` опционально, старые чекпоинты читаются.

### Как проверить

```
node --import tsx --test src/__tests__/v2/stack-plan.test.ts
node --import tsx --test src/__tests__/v2/stack.test.ts
npm run typecheck
```

Ожидаемо: зелёные; в `stack.test.ts` вызовы planner дважды при первом дефекте,
`state.stack.planRework === 0`, второй дефект → `status: "blocked"`; `grep -n
"поле необязательное" src/v2/stack.ts` пуст, а `grep -n "обязательное для"
src/v2/stack.ts` показывает новую формулировку (находка №19: проверка по префиксу
строки `files — только литеральные` бессмысленна — шаг 3 сохраняет префикс).

**Готово, когда:** критерий SPEC §8 C1 (пункты про rework/blocked/exploratory и
prompt) закрыт; `planRework` не изменён.

---

## K2. C1 в остальных точках: card-stack, replanning, fan-out, легаси-resume

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `src/v2/card-stack.ts`
- `src/v2/stack.ts`
- `src/v2/card-checkpoint.ts`
- `src/__tests__/v2/card-stack.test.ts`
- `src/__tests__/v2/stack.test.ts`
- `src/__tests__/v2/team.test.ts`

**Read:** `src/v2/card-stack.ts:1108-1205` (цикл planning, потолок попыток), `src/v2/card-stack.ts:1999-2195` (`runCardReplan`), `src/v2/stack.ts:2382-2401` (`collectValidCandidates`), `src/v2/stack.ts:2635-2695` (валидность кандидата fan-out), `src/v2/stack.ts:3880-4005` (replanning), `src/v2/stack.ts:882-923` (`buildStackCardPlanPrompt`), `src/v2/card-checkpoint.ts:345-377` (валидация флагов), `src/__tests__/v2/team.test.ts:4448-4478` (`stackPlanText`), `src/__tests__/v2/stack.test.ts:1193-1242` (легаси C4 checkpoint).

### Зачем

Механизм K1 работает только там, где его вызвали. Card-stack дублирует planning,
replanning создаёт свежий план ещё раз, fan-out принимает план от модели. Без K2
mechanical без `files` проедет в board mini-stack и через перепланирование.

### Что

- `runPlanning` (card-stack): mechanical без `files` → `card.planScopeRework` 0→1
  с feedback, второй такой → `blocked`; бюджет `planRework` reviewer'а не тратится.
- Флаги (находка №8): семантика D7 (бюджет на источник) в обоих путях; последовательности
  `limit→scope`, `scope→limit`, `reviewer→scope` достижимы и каждая даёт свой rework.
- Replanning: правило «mechanical ⇒ непустой `files`» добавляется в
  `buildStackCardPlanPrompt`; `assertMechanicalScope` применяется к
  **пересмотренной карточке после merge**, не ко всему ответу planner'а (D9).
- Plan fan-out: assert стоит **до** `valid = true` в node-runner и в
  `collectValidCandidates` при reparse; кандидат с mechanical без `files` не
  попадает в valid и не может стать победителем.
- Легаси `plan.json` без `files`/`kind` по-прежнему читается и резюмится.

### Как

1. `card-stack.ts` planning: в `catch` вокруг `parseStackPlan` добавить ветку `PlanScopeError` рядом с `PlanCardLimitError`: feedback с id карточек, `planScopeRework: true`, `continue`; проверять **только свой** флаг (убрать зависимость limit-ветки от `card.planRework`), а ограниченный `for (attempt < 2)` заменить циклом с потолком по числу источников (3), чтобы `limit→scope` не упирался в конец цикла (D7).
2. `stack.ts` replanning и `card-stack.ts` `runCardReplan`: после `parseCardPlanResponse` и `mergeSingleCardRevision` вызвать `assertMechanicalScope({ goal, cards: [targetCard] })` на **слитой** карточке `currentCard`; `catch (error instanceof PlanScopeError)` → терминальный `blocked` с текстом ошибки (не общий parse-error путь). Соседние карточки, честно возвращённые planner'ом, не проверяются (легаси-resume; находка №3).
3. `stack.ts` `buildStackCardPlanPrompt`: добавить правило «`files` обязателен и непуст для `kind: "mechanical"`, литеральные относительные пути без glob; для `exploratory` — опционально» и prompt-assertion в тестах (находка №4).
4. `stack.ts` fan-out: `assertMechanicalScope(parsedPlan)` **до** `valid = true` в node-runner (`node.valid`/`invalidReason` пишутся уже с учётом проверки); в `collectValidCandidates` тот же assert при reparse — `PlanScopeError` исключает кандидата как невалидного (не `FanoutCheckpointError`, чтобы stale `valid:true` слот старого кода не ломал resume), причина пишется в `invalidReason`; в `writeWinnerPlan` — контрольный assert перед `writePlanFiles` (находка №10).
5. `card-checkpoint.ts`: `planScopeRework?: boolean` — добавить в `CardCheckpoint`/`KNOWN_KEYS` и валидировать тип, как `planLimitRework` (находка №22).
6. Тесты: `card-stack.test.ts` — `planText()` по умолчанию `files: ["card-artifacts"]` (subtree D4; тестовые worktree не git-репозитории, C2 там не активна); кейсы «scope rework вместо failed, `planRework === 0`», «второй → `blocked`», последовательности флагов (Maj-5) «reviewer→limit», «reviewer→scope», «`limit→scope` даёт две сессии planner'а и не упирается в конец цикла», «`scope→limit`»; кейс replanning: mechanical без files на пересмотренной карточке → `blocked`, а легаси-соседняя mechanical без files проходит. `team.test.ts` — `stackPlanText` получает `files: ["card-artifacts"]` (покрывает `card-artifacts/<step>.txt` fake'а), иначе первый же plan уйдёт в scope-rework и второй вернёт тот же текст → `blocked` (находка №6). `stack.test.ts` — prompt-assertion правила `files` в `buildStackCardPlanPrompt`; replanning-кейс; fan-out: кандидат `valid:false` с причиной, resume-манифест со слотом `valid:true` без files исключается, all-invalid → `failed` с причинами; легаси resume без `files` (расширить существующий легаси-тест).

### Зависимости и деградация

- Зависит от K1 (`PlanScopeError`, `assertMechanicalScope`).
- Деградация: fan-out не получает отдельного rework — кандидат просто невалиден; если невалидны все, run fail-closed завершается `failed` (существующая ветка), это названо в K7 (D6а).
- Откат: revert; `card.planScopeRework` — опциональное поле в `card-checkpoint.ts`, старые `card.json` читаются.

### Как проверить

```
node --import tsx --test src/__tests__/v2/card-stack.test.ts
node --import tsx --test src/__tests__/v2/stack.test.ts
node --import tsx --test src/__tests__/v2/team.test.ts
npm run typecheck
```

Ожидаемо: зелёные; легаси-resume проходит без добавления `files` в `plan.json`;
в fan-out тесте победитель не выбирается из невалидного кандидата, а all-invalid
даёт `failed` с причинами; team-тесты проходят без изменения их сценариев.

**Готово, когда:** критерий §8 C1(в) и часть C1(а) для board mini-stack закрыты.

---

## K3. C2: множество путей из git + сверка в полном `runStack`

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `src/v2/stack-card.ts`
- `src/v2/stack-plan.ts`
- `src/v2/stack.ts`
- `src/__tests__/v2/stack.test.ts`

**Read:** `src/v2/stack-card.ts:18-158` (`STACK_FINGERPRINT_EXCLUDES`, `collectStackDiff`, `stackFingerprint`), `src/v2/stack.ts:3274-3300` (`cardProgress`), `src/v2/stack.ts:524-537` (`hasProgress`), `src/v2/stack.ts:3310-3450` (`runChangeStep`), `src/v2/stack.ts:3718-3775` (implementing, вызов `runChangeStep`), `src/v2/stack.ts:3847-3861` (копирование прогресса в `verifying`), `src/v2/stack.ts:1855-1910` (fan-out verify: verifier-rework `1873`, переход на следующую карточку `1894-1903`), `src/v2/stack.ts:4165-4180` (verifier-rework в обычном пути), `src/v2/pipeline.ts:221-232` (`formatGateFeedback`).

### Зачем

SPEC C2: gate должен сверять фактически изменённые пути с объявленным scope.
Сейчас `files` участвует только в disjointness доски; нарушение видно лишь
reviewer/verifier глазами. Baseline карточки нужен, чтобы «чужая» правка,
сделанная до карточки (грязный worktree), не превращалась в ложный stop, но при
этом нарушение не «отмывалось» повторной попыткой.

### Что

- Новый helper отдаёт **набор путей с хешами** (не markdown) с теми же
  runner-owned исключениями: `git diff --name-status HEAD` (с `--no-renames`,
  статусы нужны, чтобы отличить удаление от правки) + untracked.
- Baseline карточки — `preCardBaseline: { path, hash }[]`, снимок **один раз на
  карточку** (D8): только при входе в карточку (`3731`, fan-out `1903`, `4201`);
  на retry/pending-resume/paid-эскалации, verifier-rework **и на выходе
  replanning** копируется. Поэтому чужой файл, созданный попыткой 1, local-сессией
  или до перепланирования, остаётся видимым для следующей попытки.
- После implement-сессии: путь считается нарушением, если он **не покрыт** `files`
  и при этом либо отсутствует в `preCardBaseline`, либо его хеш изменился/файл
  удалён (правка или удаление пред-грязной незакоммиченной работы — тоже
  нарушение, находка №2). Непустой список → провал gate с именами чужих файлов в
  feedback; повторная попытка в рамках `gateAttempt`; исчерпание `maxAttempts`
  (default 2) → `failed`. Verifier не вызывается, `cardRework` не тратится.
- Сверка активна при наличии `card.files` независимо от `kind` (R5); `files`
  отсутствует → прежнее поведение.
- `changed === undefined` (не git, repo без HEAD) → проверка пропускается;
  `preCardBaseline === undefined` при уже выполненной сессии (легаси-чекпоинт) →
  попытка пропускается с пометкой в артефакте, baseline **не** считается пустым
  (иначе кумулятивный diff предыдущих карточек даёт ложный stop, находка №9).
- Diff только из runner-owned файлов нарушением не считается; если это весь diff
  карточки, срабатывает существующий `requireChanges` («step produced no changes»),
  а не scope-fail.

### Как

1. `stack-plan.ts`: переименовать приватную `normalizeCardPath` в экспортируемую `normalizeRepoPath` (тело без изменений), обновить внутренний вызов в `parseCardFiles`.
2. `stack-card.ts`:
   - `collectStackChangedPaths(workDir): { path: string; hash: string }[] | undefined` — `git diff --name-status -z --no-renames HEAD -- . <STACK_FINGERPRINT_EXCLUDES>` (пары `status\0path`, статус сохраняется) + `git ls-files --others --exclude-standard -z -- . <excludes>` (untracked = `A`); `hash` — sha256 байтов файла, для symlink — цели, для `D` — литерал `<deleted>`; нормализация `normalizeRepoPath`, dedupe по пути с приоритетом «есть файл», sort; любое исключение git → `undefined`.
   - `scopeViolations(files: string[], changed: { path: string; hash: string }[], baseline?: { path: string; hash: string }[]): string[]` — чистая: для каждого `changed` либо `isCovered(files, path)` (`path === entry || path.startsWith(entry + "/")` после нормализации), либо baseline содержит тот же путь с тем же хешем → не нарушение; иначе путь в результат.
   - `scopeViolationGate(violations: string[], cardId: string): GateResult` — `status: "failed"`, один `checks`-элемент `{ name: "card scope", command: "scope <card-id>", status: "failed", exitCode: null, durationMs: 0, output: "files outside card scope:\n- …" }`, `error: "step changed N file(s) outside card scope"`.
   - `cardChangeBaseline(workDir)` → `{ preCardFingerprint, preCardBaseline }`; вызывается **только** в точках снимка (шаг 3), не на каждой попытке.
3. `stack.ts`, жизненный цикл baseline (D8) — единственный писатель. Полный реестр присвоений `preCardFingerprint` в `stack.ts`; **снимок** `preCardBaseline` делают только три из них, остальные **копируют** значение verbatim:
   - `3731` — инициализация первой карточки в `implementing` → **snapshot**;
   - `1903` — fan-out verify, переход на следующую карточку (`routeVerify`, `currentCard + 1` со свежим fingerprint) → **snapshot**;
   - `4201` — обычный переход на следующую карточку (verify `pass`) → **snapshot**;
   - `1873` — fan-out verifier-rework (`cardRework: 1`, та же карточка) → **copy**;
   - `4175` — verifier-rework (та же карточка) → **copy**;
   - `3796` — paid-эскалация (та же карточка) → **copy**;
   - `4004` — выход replanning (та же карточка) → **copy**: baseline не переснимается (Maj-4/R2-1, см. шаг 4 и D8);
   - `3360` — старт paid-попытки: fingerprint обновляется, `preCardBaseline` копируется;
   - `3293` (`cardProgress`) и `3858` (переход в `verifying`) — пасс-сквозное копирование, снимка нет;
   - поле `preCardBaseline?: { path: string; hash: string }[]` в `StackCardProgress`/`StackState` + валидация (массив объектов `{ path: string; hash: string }`); входит в `hasProgress` (`524-537`).
4. `runChangeStep(step, initialFeedback, scope?: { cardId: string; files: string[] })`: в блоке, где сейчас `if (result.gate === undefined)`, **до** `runGate`: `changed = collectStackChangedPaths(...)`; если `changed === undefined` → обычный `runGate`. Если `preCardBaseline === undefined` — маркер достижим по `state.steps`: запись `implement-<cardId>` ещё отсутствует (свежий чекпоинт или легаси до первой сессии) → снять snapshot **до** `executeStackStep` (в блоке `shouldExecute`, до pending-mutation) и продолжить; запись уже есть (сессия карточки состоялась) → scope-проверку этой попытки пропустить с пометкой в артефакте шага `scope check skipped: no baseline (legacy)`. Post-session fallback (снимок после выполненной сессии) **не делаем**: он навсегда включил бы rogue первой сессии в baseline (Maj-4/R2-1). Иначе вычислить `scopeViolations` и при непустом списке поставить `result.gate = scopeViolationGate(...)` без `runGate`/`applyBaseline`. Implementing передаёт `scope` из `card.files`; `close` — без scope.
5. Тесты (`stack.test.ts`, fake executor + `gitRepo()`; корректные `files` у механических тестов уже выставлены в K1 — этот шаг их не переписывает, а добавляет кейсы нарушений):
   - (а) запись внутри scope → gate/verifier как раньше;
   - (б) чужой файл → gate fail, путь есть во втором implement-промпте и в `-attempt-1.md`, verifier не вызван;
   - (в) exploratory без `files` → прежнее поведение;
   - (г) exploratory с `files` и чужим файлом → gate fail;
   - (д) второй выход → `failed`, `cardRework === 0`, `verify-<id>` нет в `state.steps`;
   - (е) **runner-owned (перепроектировано, находка №7)**: unit-тест `collectStackChangedPaths` в репо **без** `.deus/` в `.gitignore` (иначе `--exclude-standard` скрывает untracked и тест вакуумен) — изменения `SPEC.md`/`PLAN.md`/`plan.json`/`.deus/state.json` не попадают в результат; интеграционный кейс «in-scope файл + churn в runner-owned» → gate/verifier проходят; кейс «только runner-owned diff» → `failed` с `step produced no changes` (requireChanges), не scope-fail;
   - (ж) **baseline (находки №1, №2)**: rogue-файл вне scope создан попыткой 1 и **не тронут** попыткой 2 → попытка 2 всё равно даёт scope-fail и stop (base не переснят); пред-грязный файл вне scope, **не тронутый** карточкой → pass; пред-грязный файл, **изменённый** карточкой → violation; пред-грязный файл, **удалённый** карточкой → violation;
   - (з) **эскалация/повтор (находка №11-смежная)**: local BLOCKED оставляет rogue-файл вне scope → платная попытка получает scope-fail (baseline не переснят эскалацией);
   - (и) **pending-resume (находка №1)**: чекпоинт в `implementing` с pending-marker, успешной сессией и сохранённым `preCardBaseline` → resume не переснимает baseline; rogue-файл из первой сессии → scope-fail;
   - (к) **легаси (находка №9)**: чекпоинт без `preCardBaseline` и с выполненной сессией + кумулятивный diff других карточек вне scope → проверка пропущена, run доходит до `verifying` (нет ложного stop);
   - (л) **края источника (находка №20)**: repo без HEAD (unborn) → `collectStackChangedPaths` = `undefined`, проверка пропущена; unit `scopeViolations`/`normalizeRepoPath` на `./`, `\`, `//`, subtree и на `D`/`A`-статусы;
   - (м) **fan-out next card (Maj-1)**: fan-out verify `pass` переводит на следующую карточку через `1903` → baseline снят заново; файлы предыдущей карточки не дают ложного scope-fail, а rogue-файл, созданный до следующей карточки, попадает в baseline как пред-грязный и ловится только при правке;
   - (н) **verifier-rework keeps baseline (Maj-1)**: `changes_requested` → `cardRework: 1` через `4175`/`1873` (в т.ч. fan-out) не переснимает baseline; rogue попытки 1 по-прежнему даёт scope-fail;
   - (о) **replanning не отмывает rogue (Maj-4)**: rogue вне scope создан до replanning; после replanning (`4004`) baseline **не** переснят → следующая сессия даёт scope-fail и stop; альтернатива «переснимать, если изменились `files`» отклонена — это и есть канал отмывания.

### Зависимости и деградация

- Зависит от K1 (тестовые mechanical-карточки уже с `files`).
- Деградация (fail-open, как `stackFingerprint`): не git-репозиторий, repo без HEAD → проверка пропускается; легаси-чекпоинт без `preCardBaseline` при уже состоявшейся сессии карточки (есть запись `implement-<cardId>` в `state.steps`) → эта попытка пропускается с пометкой; снимок до первой сессии — только когда такой записи ещё нет.
- Точки прогресса, где `preCardBaseline` **обязан** переживать переход: `cardProgress()` (`3274-3296`), `hasProgress` (`524-537`), копирование в `verifying` (`3858`), pending-маркер и persist перед paid-попыткой (`3350-3363`), paid-эскалация (`3796`), verifier-rework (`4175`), fan-out verifier-rework (`1873`), выход replanning (`4004` — copy, без переснимка). Снимок — только в `3731`, `1903`, `4201`.
- Откат: revert перечисленных файлов; `preCardBaseline` опционален. Порядок обратного отката при откате узла «C2»: K6→K5→K4→K3→K2→K1 — K3 и K5 правят одну сигнатуру `runChangeStep`, обратный порядок снимает коллизию контекста (находка №23).

### Как проверить

```
node --import tsx --test src/__tests__/v2/stack.test.ts
npm run typecheck
```

Ожидаемо: кейсы (а)–(о) зелёные; количество вызовов `implement-<id>` во втором
прогоне = 2; `state.steps` не содержит `verify-<id>` при stop. Именованные
регрессионные тесты этого шага (для K8): `scope keeps rogue file visible on retry`
(№1), `pre-dirty file touched or deleted is a violation` (№2), `runner-owned paths
excluded from scope` (№7), `legacy checkpoint without baseline skips the check`
(№9), `unborn HEAD skips scope check` (№20), `pending resume keeps baseline` (№1),
`fanout next card resnapshots baseline` (Maj-1), `verifier rework keeps baseline`
(Maj-1), `replanning does not launder rogue` (Maj-4).

**Готово, когда:** §8 C2 (а)(б)(в)(г), «второй выход → stop без verifier и без
`cardRework`», «runner-owned не нарушение» закрыты для `runStack`.

---

## K4. C2 в board mini-stack (`runCardStack`)

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору); rework по F1 верификации: entry-snapshot guard дополнен маркерами `cardEscalated`/`cardRework` против пост-эскалационного/verifier-rework переснимка легаси-baseline

**Type:** mechanical
**Files:**
- `src/v2/card-stack.ts`
- `src/v2/card-checkpoint.ts`
- `src/__tests__/v2/card-stack.test.ts`
- `src/__tests__/v2/team.test.ts` (только если новые проверки всплывут в team-сценариях)

**Read:** `src/v2/card-stack.ts:1558-1812` (`runImplementing`), `src/v2/card-stack.ts:1345-1400` (`progressOf`), `src/v2/card-stack.ts:1313-1332` (реальный `plan_review pass`: `runPlanReview`, persist в `implementing`), `src/v2/card-stack.ts:1680-1740` (эскалация и ветка plan-дефекта), `src/v2/card-stack.ts:1962-1996` (`runVerifying`: verifier-rework `1962-1976` — **copy**; переход на следующую карточку `1978-1996` — **snapshot**), `src/v2/card-stack.ts:2166-2185` (`runCardReplan`), `src/v2/card-stack.ts:1616-1624` (loop-persist, стирает `cardImplementation`), `src/v2/card-stack.ts:2270-2320` (`runClosing`), `src/v2/card-checkpoint.ts:170,345-377` (extra-ключи и валидация).

### Зачем

Второй путь стека (R1) дублирует gate-логику; без K4 контроль работает только на
`--pipeline stack`, а board mini-stack остаётся дырой.

### Что

- Та же сверка после implement-сессии и до `runGate`; при нарушении — синтетический
  провал gate с именами чужих файлов в `gateFeedback`; исчерпание `maxAttempts` →
  `blocked` (текущее поведение gate-лимита), verifier не вызывается.
- Baseline `preCardBaseline` — тот же lifecycle D8: снимок один раз на карточку
  (вход в `implementing` после `plan_review pass` и выход `runCardReplan`) и
  переход на следующую карточку; на retry/pending-resume/эскалации копируется.
- Легаси `card.json` без `preCardBaseline` при уже выполненной сессии → попытка
  пропускается с пометкой, baseline не считается пустым (находка №9).

### Как

1. `card-checkpoint.ts`: `preCardBaseline?: { path: string; hash: string }[]` в `CardCheckpoint` и в `KNOWN_KEYS`, валидация формы (массив объектов со строковыми `path`/`hash`) по образцу guards `cardStackBaseline` (находка №22). `planScopeRework` уже добавлен в K2.
2. `progressOf`/`CardProgress`: читать `preCardBaseline` типизированно (без cast).
3. Снимок `preCardBaseline` **только** в двух точках: реальный `plan_review pass` (`card-stack.ts:1316-1330`, ветка `verdict === "pass"` → persist `implementing`) и переход на следующую карточку в `runVerifying` (`1978-1996`). Блок `1960-1994` — это `runVerifying` (verifier-rework `1962-1976` + next card `1978-1996`), а не pass: copy там — verifier-rework, pass не находится (Maj-2). **Убрать** снимок из loop-persist (`1616-1624`), эскалации (`1700-1702`) и `runCardReplan` (`2166-2185`) — там остаётся только `preCardFingerprint`, baseline копируется.
4. В цикле `runImplementing` перед `runGate` (1756): если `planCard.files !== undefined`, вычислить `changed`/`scopeViolations`; при `changed === undefined` — обычный gate. При `preCardBaseline === undefined` маркер — **достижимые поля чекпоинта, не `cardImplementation`** (его стирает loop-persist `1616-1624`, Maj-3): `progress.gateAttempt > 0 || progress.cardPlanRework > 0` → сессия/перепланирование карточки уже были, scope-проверку попытки пропустить с пометкой; `progress.gateAttempt === 0 && progress.cardPlanRework === 0` → снимок **до** первой сессии (на входе фазы, до цикла) и продолжить. Иначе непустой список → `applied = scopeViolationGate(...)`, `runGate`/`applyBaseline` не вызываются; остальной цикл (успех → `verifying`, `nextAttempt >= maxAttempts` → `blocked`) не меняется.
5. Тесты (`card-stack.test.ts`, git-репозиторий создаётся локально в новых кейсах, например `git init` в temp-каталоге): (а)–(г) как в K3; (д) второй выход → `blocked`, verifier не вызван, `cardRework === 0`; (е) rogue-файл попытки 1 не тронут попыткой 2 → scope-fail и stop (baseline не переснят); (ж) local BLOCKED оставляет rogue-файл → платная попытка получает scope-fail; (з) pending-resume с сохранённым baseline не переснимает его; (и) **легаси (Maj-3)**: реальный resume-чекпоинт — первый вызов доходит до loop-persist (`gateAttempt: 1`, `cardImplementation` уже `undefined` самим кодом, `1616-1624`), затем из файла удаляется только `preCardBaseline`; второй вызов → проверка пропущена и run доходит до `verifying` (фикстура не подставляет `cardImplementation` вручную); (к) пред-грязный файл, тронутый карточкой, → violation; нетронутый → pass; (л) **первая карточка (Maj-2)**: после реального `plan_review pass` чекпоинт содержит `preCardBaseline`, и scope работает уже на первой карточке (снимок не «теряется» в `runVerifying`); (м) **переход на следующую карточку**: baseline переснят в `1978-1996`, файлы предыдущей карточки не дают ложного scope-fail; (н) **replanning не отмывает rogue (Maj-4)**: rogue создан до `runCardReplan`; после replanning baseline не переснят → следующая сессия даёт scope-fail.

### Зависимости и деградация

- Зависит от K3 (helpers) и K2 (`card-checkpoint.ts` уже в правках).
- Деградация: текущие тесты card-stack без git остаются валидны (проверка пропускается); легаси-чекпоинт (`preCardBaseline === undefined` и `gateAttempt > 0`/`cardPlanRework > 0`) → пропуск попытки с пометкой, не пустой baseline.
- Точки прогресса, где `preCardBaseline` обязан переживать переход: `progressOf` (`1345-1400`), эскалация (`1700-1702`), loop-persist (`1616-1624` — copy, не снимок), `runCardReplan` (`2166-2185` — copy, без переснимка), `runVerifying` (`1962-1996`). Снимок — только `plan_review pass` (`1316-1330`) и переход на следующую карточку (`1978-1996`); verifier-rework (`1962-1976`) — copy.
- Откат: revert; обратный порядок при откате узла — K6→K5→K4→K3→K2→K1 (находка №23).

### Как проверить

```
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Ожидаемо: новые кейсы (а)–(н) зелёные, существующие тесты card-stack не меняют
поведение. Именованные регрессионные тесты (для K8): `card scope keeps rogue file
visible on retry`, `escalated paid attempt sees local rogue file`, `card pending
resume keeps baseline`, `legacy card without baseline skips scope check`,
`pre-dirty card file touched is a violation`, `card first baseline captured at plan pass`,
`card next card resnapshots baseline`, `card replanning does not launder rogue`.

**Готово, когда:** §8 C2 закрыт для обоих путей (критерий «Общее», R1).

---

## K5. C3: модуль preflight + полный `runStack`

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `src/v2/preflight.ts` (новый)
- `src/v2/stack.ts`
- `src/__tests__/v2/preflight.test.ts` (новый)
- `src/__tests__/v2/stack.test.ts`

**Read:** `src/v2/gate.ts:14-77` (`runCheck` — команды исполняются через `execFile(..., {shell:true})`), `src/v2/config.ts:438-459` (`parseChecks` склеивает массив команд через `&&`), `src/v2/stack.ts:1367-1495` (`executeStackStep`), `src/v2/stack.ts:3350-3363` (pending-mutation и persist перед paid-попыткой), `src/v2/stack.ts:3880-3960` (replanning-переход при plan-дефекте).

### Зачем

SPEC C3: отсутствие executable в окружении выясняется на gate — после платной
сессии. Preflight разрешает первый токен настоящих gate-команд до сессии и
превращает это в plan-дефект с конкретным списком.

**Почему mechanical и где граница.** Файлы известны, образец перехода в plan-дефект
рядом (`src/v2/stack.ts:3808-3812` — `cardPlanRework >= 1` → `blocked`, иначе
`phase: "replanning"`), проверки сформулированы, а разбор shell-команд замкнут
правилом D11 (quote-aware сплит, обёртки, `sh -c`, `~/`), а не оставлен «на
усмотрение»: кавычки/пайпы/`env`/`sudo`/`./`-пути покрыты unit-тестами, граница
слепоты (`$(…)`, `xargs`, `find -exec`) названа явно. Проба подтверждает
механику: `sh -c 'command -v "$1"' sh npm` → путь, `… deus-missing-bin` → exit 1.
Если при исполнении окажется, что нужен разбор шире D11 (перебор вариантов,
непонятный формат) — карточка переводится в `exploratory`, `Files:` снимается,
и это эскалируется пользователю до правок. Эта оговорка не разрешает трогать
`gate.ts`/`pipeline.ts`.

### Что

- Preflight выполняется **внутри исполняемой попытки** `runChangeStep`, до
  pending-mutation (`result.status = "failed"`, `updateCardProgress`,
  `persistRunState`), на каждой платной implement-попытке, включая gate-retry
  (D10). Отказ не создаёт сессию, не инкрементит `gateAttempt`, не пишет
  pending-marker, не трогает `cardImplementation` и не добавляет запись шага.
- Источник команд — только `options.checks`; `card.checks` как текст не
  резолвится. Команды, уже подтверждённые зелёным gate/baseline, не проверяются;
  множество подтверждений собирается **лениво в точке preflight** (D3).
- Отсутствие executable → сессии нет: одна карточка уходит в `replanning`
  (`cardPlanRework` 0→1, `defect: plan`) с отсутствующими командами в feedback;
  повторно → `blocked`.
- Close-сессия и локальная mechanical-сессия preflight не получают.

### Как

1. `preflight.ts` — контракт парсера (D11, находка №12):
   - `checkCommandExecutables(command: string): string[]` — посимвольное сканирование с состоянием `'…'`, `"…"`, `\`-экранирование, `$(…)` и backtick-подстановки; разделители `&&`, `||`, `;`, `|`, `\n` действуют **только вне** кавычек и подстановок (поэтому `node -e "a; b"` даёт один сегмент и `["node"]`, а не сегмент `b"`). В сегменте отбрасываются ведущие `VAR=value` и `!`; обёртки `env`, `sudo`, `timeout`, `command`, `exec`, `nice`, `nohup` пропускаются и резолвится следующая команда (у `env` — вместе с присваиваниями/флагами, у `timeout` — вместе с длительностью); `sh|bash|dash|zsh` с `-c` → резолвится сам shell; builtins `:`, `true`, `false`, `cd`, `export`, `set`, `source`, `.` пропускаются; пустой сегмент пропускается.
   - `executablePresent(name, cwd): boolean` — `execFileSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "sh", name], { cwd, stdio: "ignore" })` в try/catch; `~/` разворачивается в `os.homedir()` вручную (`command -v` тильду не раскрывает); относительный `./scripts/x` проверяется от `cwd`.
   - Граница слепоты (принята и покрыта тестами): команды внутри `$(…)`/backtick, `xargs`, `find -exec` не резолвятся; пайплайн резолвится по каждому сегменту.
   - `confirmedExecutables(gates: Iterable<GateResult | undefined>): Set<string>`; `resolveCheckPreflight(checks, cwd, confirmed)` → `{ ok: true }` | `{ ok: false, missing: [{ executable, checks }] }`.
2. `stack.ts`:
   - **ленивое** множество в точке preflight: `confirmedExecutables([state.baseline, ...state.steps.map(s => s.gate)])` плюс накопленное в памяти текущего вызова; не снапшот в начале `runStack` (находка №15);
   - порядок внутри `if (shouldExecute)` в `runChangeStep`: (1) preflight для `role === "implementer"`, `step.agent !== options.agents.implementerLocal`, `step.id !== "close"`; (2) при `missing` — вернуть `{ kind: "preflight", missing }` **до** pending-mutation и persist; (3) только затем существующие `result.status = "failed"`/`updateCardProgress`/`persist`/`executeStackStep`; после зелёного gate добавить его executable'ы в накопленное множество;
   - implementing-ветка: при `kind === "preflight"` — если `progress.cardPlanRework >= 1` → `finish("blocked", "card plan rework limit reached\n\n" + feedback)`, иначе переход в `replanning` с `cardPlanRework: 1` и `reworkFeedback` со списком отсутствующих executable и их gate-команд; `gateAttempt` остаётся прежним. Closing-ветка: `kind === "preflight"` невозможен, защитный `finish("failed", ...)`.
3. Тесты `preflight.test.ts` (unit, по каждому пункту D11): `npm run typecheck` → `["npm"]`; `CI=1 npm test` → `["npm"]`; `npm test && npm run typecheck` → `["npm"]`; `node -e "a; b"` → `["node"]` (кавычки, находка №12); `cat f | npm test` → `["cat","npm"]` (пайп); `env FOO=1 npm test` → `["npm"]`; `sudo npm test` → `["sudo","npm"]`; `timeout 5 npm test` → `["timeout","npm"]`; `echo $(missing-bin)` → `["echo"]` (подстановка не резолвится — зафиксированная граница); `sh -c "npm test"` → `["sh"]`; `: && node -e ""` → `["node"]`; `./scripts/present.sh` (chmod +x, файл есть) → `ok`, `./scripts/absent.sh` → `missing`; `~/bin/tool` → проверяется по домашнему каталогу; missing `deus-no-such-binary-xyz` → `missing`; `confirmed` содержит `npm` → `ok`. Тесты `stack.test.ts` (интеграция, fake executor): (а) отсутствующий executable + платная exploratory-карточка → `implement-*` не вызван, `state.steps` без записи шага, `gateAttempt === 0`, фаза `replanning`, в `reworkFeedback` имя executable и имя check, второй раз → `blocked`; (б) все команды есть → сессия идёт; (в) две карточки с одной командой: fake удаляет executable во время `verify-card-one` → `implement-card-two` всё равно вызван; (г) `card.checks` содержит отсутствующую команду, `options.checks` — валидную → сессия идёт (R2); (д) escalated mechanical (local вернул BLOCKED) → платная попытка получает preflight, отсутствующий executable → plan-дефект; (е) local-сессия при отсутствующем executable запускается (R7); (ж) close при исчезнувшем executable запускается (R8); (з) **gate-retry**: первая платная попытка упала на checks, executable исчез между попытками → вторая попытка ловит preflight (повтор на каждой исполняемой попытке); (и) **порядок (находка №11)**: отказ preflight не оставляет pending-marker/preCardFingerprint-мутации в `run.json` и не увеличивает `gateAttempt`.

### Зависимости и деградация

- Зависит от K1 (общие правки `stack.ts`); по смыслу независим.
- `options.checks` пуст/`undefined` → preflight no-op.
- При включённом baseline большинство команд подтверждено ещё до карточек — preflight сработает как page-check для `--no-baseline` и для baseline, упавшего на отсутствующем executable (тогда feedback конкретнее, чем общий gate fail).
- Слепота парсера (D11) — принятая граница: подстановки, `xargs`/`find -exec` не резолвятся; ложное «всё есть» возможно только в этих формах и описано в инварианте K7.
- Откат: удалить `preflight.ts` и его вызовы; поведение возвращается к прежнему. Обратный порядок при откате узла — K6→K5→K4→K3→K2→K1 (K3 и K5 правят одну сигнатуру `runChangeStep`, находка №23).

### Как проверить

```
node --import tsx --test src/__tests__/v2/preflight.test.ts
node --import tsx --test src/__tests__/v2/stack.test.ts
npm run typecheck
```

Ожидаемо: unit-кейсы разбора и интеграционные (а)–(и) зелёные;
`grep -rn "preflight" src/v2/pipeline.ts src/v2/pipelines.ts` пуст (static
`build`/`fix` не затронуты). Именованные регрессионные тесты (для K8):
`preflight blocks paid session before pending marker`, `preflight repeats on gate
retry`, `preflight parses quoted and piped commands`, `preflight resolves env and
sudo wrappers`, `preflight checks relative and home paths`.

**Готово, когда:** §8 C3 (а)(б)(в), R7 (первая половина), R8 и «shell-форма
`sh -c`» закрыты для `runStack`.

---

## K6. C3 в board mini-stack (`runCardStack`)

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `src/v2/card-stack.ts`
- `src/__tests__/v2/card-stack.test.ts`
- `src/__tests__/v2/team.test.ts` (только если новые проверки всплывут в team-сценариях)

**Read:** `src/v2/card-stack.ts:1558-1660` (`runImplementing` до сессии), `src/v2/card-stack.ts:1598-1630` (loop-persist `gateAttempt`), `src/v2/card-stack.ts:1700-1760` (ветка plan-дефекта), `src/v2/card-stack.ts:2270-2320` (`runClosing`).

### Зачем

R1: board mini-stack — второй путь стека; preflight должен работать и там, иначе
платная сессия в team-run по-прежнему узнаёт об отсутствии executable на gate.

### Что

- Preflight выполняется внутри цикла `runImplementing` **до** loop-persist
  (`persist(... gateAttempt: nextAttempt ...)`) и до `sessionWithUsage`, на каждой
  исполняемой платной попытке, включая gate-retry (D10). Отказ не меняет
  `gateAttempt`, не трогает `cardImplementation` и не пишет pending-состояние.
- Локальная mechanical-сессия preflight не получает; escalated mechanical
  получает (R7). Close-сессия не получает (R8).
- Отсутствие executable → `planning` с `cardPlanRework: 1` и `cardReplan` (текущая
  ветка plan-дефекта) со списком команд в `reworkFeedback`; повторно → `blocked`.
- Подтверждённые команды — ленивое объединение `cardStackBaseline`,
  `cardImplementation.gate` и run-scoped накопления (D3, находка №15).

### Как

1. `dispatch` создаёт run-scoped `Set<string>` для подтверждённых executable'ов и передаёт его в `runImplementing` третьим параметром (не в публичные `CardStackOptions`); сидируется он **в точке preflight** — union `readCardBaseline(card)`, `readImplementationEvidence(card)?.gate` и накопленного, а не снапшотом при входе в `runImplementing`.
2. В цикле `runImplementing`, сразу после `assertNotCancelled`, **до** `nextAttempt = attempt + 1` и до `persist(...)`: если `route.executor === "paid"` — `resolveCheckPreflight(checks, options.workDir, confirmed)`; при `missing` — существующая ветка plan-дефекта: `progress.cardPlanRework >= 1` → `blocked("card plan rework limit reached\n\n…")`, иначе persist `phase: "planning"`, `cardPlanRework: 1`, `cardReplan: true`, `reworkFeedback` со списком, `cardImplementation: undefined`; `gateAttempt` в persist не включается (остаётся прежним).
3. После зелёного gate добавлять его executable'ы в run-scoped `Set` — тогда повторная карточка в том же вызове preflight для них не делает.
4. `runClosing`: не вызывать preflight (явный пропуск с комментарием).
5. Тесты: (а) отсутствующий executable → `implement-*` не вызван, фаза `planning`, `cardReplan` true, feedback содержит executable, `gateAttempt` не изменён, второй раз → `blocked`; (б) все есть → сессия идёт; (в) две карточки в одном вызове, fake удаляет executable в `verify` первой → вторая сессия запускается; (г) local-сессия запускается без preflight; (д) local BLOCKED → escalated платная получает preflight и plan-дефект при отсутствии команды (R7); (е) close запускается при исчезнувшем executable (R8); (ж) **decoy (находка №17)**: `card.checks` содержит отсутствующую команду, `options.checks` валидны → сессия идёт (источник R2 в board-пути); (з) **gate-retry**: первая платная попытка упала на checks, executable исчез → следующая исполняемая попытка ловит preflight; при отказе в чекпоинте нет pending-состояния и лишнего `gateAttempt`.

### Зависимости и деградация

- Зависит от K5 (`preflight.ts`), K4 (структура `runImplementing`).
- Существующие тесты card-stack не используют `checks` → поведение не меняется; team-тесты проходят (их `checks` задаются только там, где сценарий этого ждёт).
- Откат: revert вызовов; `preflight.ts` остаётся для stack-пути. Порядок обратного отката узла — K6→K5→K4→K3→K2→K1 (находка №23).

### Как проверить

```
node --import tsx --test src/__tests__/v2/card-stack.test.ts
npm run typecheck
```

Ожидаемо: (а)–(з) зелёные, существующие тесты card-stack без изменений.
Именованные регрессионные тесты (для K8): `card preflight blocks paid session
before loop persist`, `card preflight repeats on gate retry`, `card preflight
ignores card.checks text`.

**Готово, когда:** §8 C3 закрыт для обоих путей, R7/R8 подтверждены тестами.

---

## K7. Инвариант и документация

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:**
- `invariants/stack.md`
- `SYSTEM_INVARIANTS.md`
- `INDEX.md`
- `src/v2/docs/pipelines.md`
- `src/v2/docs/config.md`
- `src/v2/docs/files.md`
- `src/v2/docs/fanout.md`

**Read:** `invariants/stack.md` (C4/C5/C12 — образец формата «Rule/Why/Check»), `src/v2/docs/pipelines.md:33-115` (стек-секция), `src/v2/docs/config.md:30-40` (`checks`), `src/v2/docs/fanout.md` (режим B/C1), `src/v2/docs/files.md`.

### Зачем

Репозиторий требует инвариант на каждое изменение поведения раннера (AGENTS.md,
SPEC §8 «Общее»). Без него правила «mechanical ⇒ files», «вне scope = gate fail»,
«preflight перед платной сессией» и принятые интерпретации останутся только в коде.

### Что

- Новый раздел `## Orchestration C22 — stack write scope and check preflight` в
  `invariants/stack.md`:
  1. fresh-only валидация (`assertMechanicalScope` на ответе planner; exemption —
     чтение `plan.json` и `--board-from-plan`, D1/№21);
  2. scope как gate fail с общим лимитом `gate_fail=2`, runner-owned исключениями,
     **lifecycle baseline** (снимок один раз на карточку, `undefined ≠ []`,
     пред-грязный файл с изменённым хешем/удалённый — нарушение) — с именами тестов;
  3. preflight от `options.checks` перед платными stack-сессиями: точка вставки,
     ленивое множество подтверждений, граница слепоты парсера (D11);
  4. **D4 subtree** (`files[i]` покрывает `dir/**`) — явно названо шире буквального
     ⊆ SPEC §4 C2, с причиной и тестом (находка №13);
  5. принятые интерпретации: расхождение `failed`(stack)/`blocked`(card-stack) —
     наследовано, SPEC нормирует только «stop» (№24); fan-out all-invalid →
     `failed` без rework (№16); R9/card-stack после resume перепроверяет
     подтверждённые команды локально (№14); края источника путей D2 (excludes
     дословно, no-HEAD → пропуск, ignored-untracked не видны, submodule — один
     путь, rename — оба пути) (№20).
- `SYSTEM_INVARIANTS.md`: строка домена Stack-orchestration — добавить `C22` к
  перечню (не менять описание C11).
- `INDEX.md`: строка `invariants/stack.md` — `C0–C6, C12–C14, C22`.
- `src/v2/docs/pipelines.md`: схема StackPlan включает `files` (строка 109);
  шаг планирования — `files` обязателен для mechanical, семантика трёх
  независимых rework-флагов (D7), правило в промпте перепланирования;
  шаг implement — сверка scope, baseline карточки, `gate_fail=2`; preflight
  перед платной сессией (включая escalated и gate-retry), close без preflight.
- `src/v2/docs/config.md`: у `checks` пометить, что первые executable команд
  используются как preflight stack-пайплайна (static `build`/`fix` — нет).
- `src/v2/docs/files.md`: строка `src/v2/preflight.ts`.
- `src/v2/docs/fanout.md`: кандидат плана с mechanical без `files` невалиден;
  all-invalid → `failed`; `--board-from-plan` — exemption C1 (легаси-вход).

### Как

Правки по `doc-builder` (update-mode): затронутые доки берутся из `INDEX.md`,
grep-проверки на упоминания `planScopeRework`, `preflight`, `files` в схеме,
`gate_fail=2`. Никаких новых документов не создаём.

### Зависимости и деградация

- Зависит от K1–K6 (документируем фактическое поведение, не план).
- Деградация: нет; доки не влияют на рантайм.
- Откат: revert файлов доков.

### Как проверить

```
grep -n "C22" invariants/stack.md SYSTEM_INVARIANTS.md INDEX.md
grep -n "files" src/v2/docs/pipelines.md | head
grep -n "preflight" src/v2/docs/pipelines.md src/v2/docs/config.md src/v2/docs/files.md
grep -n "subtree\|dir/\*\*\|failed" invariants/stack.md
grep -n "board-from-plan\|failed" src/v2/docs/fanout.md
```

Ожидаемо: C22 присутствует в инварианте и двух индексах; `files` — в схеме
StackPlan; `preflight` — в трёх доках; правило subtree и расхождение
`failed`/`blocked` названы в инварианте; fan-out исключения — в `fanout.md`.
Отчёт `doc-builder` (update-mode) без незакрытых расхождений.

**Готово, когда:** §8 «Общее» (инвариант + доки) закрыт, `SYSTEM_INVARIANTS.md`
обновлён по правилам репозитория.

---

## K8. Финальная верификация

Выполнена: 2026-12-14, проверки green (evidence в ответе оркестратору)

**Type:** mechanical
**Files:** — (карточка ничего не пишет; только прогоны и чтение)

**Read:** `package.json` (`typecheck`, `test`), `.context/` (для отчёта, если нужен).

### Зачем

SPEC §8 «Общее»: зелёные `npm run typecheck` и `npm test`, unit-тесты с fake
executor, V1-файлы не изменены. Каждая карточка проверяет свой срез, эта —
сквозной.

### Что

- Полный typecheck и полный тест-прогон.
- Проверка, что V1 не затронут (весь `src` вне `src/v2` и `src/__tests__/v2`,
  включая untracked — находка №18) и что критерии §8 и регрессионные тесты
  находок №1–№12 имеют именованные тесты (находка №25).

### Как

1. `npm run typecheck`.
2. `npm test` (полный; вывод в файл, смотреть хвост, `tail -40`).
3. V1: `git diff --stat -- src ':(exclude)src/v2' ':(exclude)src/__tests__/v2'` и `git status --porcelain -- src ':(exclude)src/v2' ':(exclude)src/__tests__/v2'` — обе пусты (вторая ловит untracked).
4. Сверка таблицы «SPEC §8 → карточка» ниже: у каждого пункта есть имя теста.
5. Сверка списка «Регрессионные тесты находок ревью»: каждый из №1–№12 назван в карточке K1–K6 и присутствует в прогоне (`grep` по имени в `src/__tests__/v2`).

### Зависимости и деградация

- Зависит от K1–K7. Падение любого прогона — карточка не выполнена, чинится в
  своей карточке, не здесь.

**Откат:** нечего откатывать — карточка не пишет файлов и не меняет состояние
(только прогоны и чтение).

### Как проверить

```
npm run typecheck
npm test
git diff --stat -- src ':(exclude)src/v2' ':(exclude)src/__tests__/v2'
git status --porcelain -- src ':(exclude)src/v2' ':(exclude)src/__tests__/v2'
```

Ожидаемо: `typecheck` без вывода ошибок; `npm test` — 0 fail; обе V1-проверки
пусты; каждое имя из списка регрессионных тестов находится в `src/__tests__/v2`.

**Готово, когда:** §8 «Общее» (typecheck/test/V1) закрыт, вердикт записан в
`.context/code-verification-report.md` при фазе verify.

---

## Трассировка SPEC §8 → карточки

| Критерий §8 | Карточка |
|---|---|
| C1: rework вместо failed, `planRework` не тратится, второй → `blocked` | K1 (stack), K2 (card-stack) |
| C1: exploratory без `files` принимается | K1 |
| C1: легаси `plan.json` без `files` читается, resume ок | K2 |
| C1: prompt требует `files` для mechanical | K1 |
| C1: prompt перепланирования требует `files` (D9) | K2 |
| C1: последовательности флагов limit→scope / scope→limit (D7) | K1, K2 |
| C2: (а) в scope, (б) вне scope + имена в feedback + retry | K3, K4 |
| C2: (в) exploratory без `files`, (г) exploratory с `files` | K3, K4 |
| C2: второй выход → stop, без verifier, без `cardRework` | K3, K4 |
| C2: baseline карточки не переснимается на retry/resume/эскалации/verifier-rework/replanning (D8) | K3, K4 |
| C2: пред-грязный файл: нетронут → pass, тронут/удалён → fail | K3, K4 |
| C2: только runner-owned → `requireChanges`, не scope-fail (перепроектировано) | K3 |
| C2: легаси без baseline → пропуск попытки, не пустой baseline | K3, K4 |
| C3: (а) отсутствует executable → нет сессии, `planning`, feedback; (б) все есть → сессия; (в) подтверждённая команда пропущена | K5, K6 |
| C3: источник — `options.checks`, не `card.checks` (R2) | K5 (тест г) |
| C3: escalated mechanical получает preflight (R7), local и close — нет (R7/R8) | K5 (д, е, ж), K6 (г, д, е) |
| C3: static `build`/`fix` не затронуты | K5 (grep-проверка) + K8 (полный прогон) |
| C3: `sh -c` разрешается по `sh` | K5 (unit) |
| Общее: оба пути стека (R1) | K4, K6 |
| Общее: `npm run typecheck` и `npm test` | K8 |
| Общее: инвариант в `invariants/` | K7 |
| Общее: `pipelines.md` (+ `config.md` при необходимости), `SYSTEM_INVARIANTS.md` | K7 |
| Общее: V1 не изменён | K8 |

Остальные риски SPEC §9: R3 → K1/K2, R4 → K3, R5 → K3/K4, R6 → Design brief §1
(формулировка CARD.md о `defect: code` считаем заменённой), R9 → Design brief D3 +
K5/K6, R10 → K3 (+unit).

---

## Регрессионные тесты находок ревью (№1–№12)

Именованы в карточках и проверяются K8 (пункт 5). Имена — описательные: их
достаточно для grep и для приёмки, дословный текст `it(...)` выбирает исполнитель.

| № | Что доказываем | Карточка | Имя теста |
|---|---|---|---|
| 1 | rogue-файл попытки 1 не «отмывается» попыткой 2 / pending-resume / эскалацией / verifier-rework / replanning / fan-out next card | K3, K4 | `scope keeps rogue file visible on retry`, `pending resume keeps baseline`, `escalated paid attempt sees local rogue file`, `verifier rework keeps baseline`, `replanning does not launder rogue`, `fanout next card resnapshots baseline` |
| 2 | пред-грязный файл: нетронут → pass; изменён/удалён карточкой → violation | K3, K4 | `pre-dirty file touched or deleted is a violation` |
| 3 | replanning: assert только на пересмотренной карточке | K2 | `replannning accepts legacy neighbor without files` |
| 4 | промпт перепланирования требует `files` | K2 | `card plan prompt requires files for mechanical` |
| 5 | пустой paid-diff после эскалации остаётся предметом теста | K1 | `escalated paid attempt with empty diff still passes` (существующий, `1919-1931`, без добавления записей) |
| 6 | team-планы объявляют `files` | K2 | `team stack plans declare card scope` |
| 7 | runner-owned пути не считаются нарушением (не вакуумно) | K3 | `runner-owned paths excluded from scope`, `runner-owned only diff fails requireChanges` |
| 8 | флаги: свой бюджет на источник, последовательности | K1, K2 | `limit then scope gets both rewrites`, `scope then limit gets both rewrites` |
| 9 | легаси-чекпоинт без baseline → пропуск, не ложный stop | K3, K4 | `legacy checkpoint without baseline skips the check` |
| 10 | fan-out reparse не обходит assert; all-invalid → `failed` | K2 | `fanout resume excludes unscoped valid candidate`, `fanout all invalid fails with reasons` |
| 11 | preflight до pending-mutation, без изменения `gateAttempt` | K5, K6 | `preflight blocks paid session before pending marker`, `card preflight blocks paid session before loop persist` |
| 12 | quote-aware парсер и границы | K5 | `preflight parses quoted and piped commands`, `preflight resolves env and sudo wrappers`, `preflight checks relative and home paths` |

---

## Открытые вопросы к reviewer'у

Прежние четыре вопроса закрыты этой редакцией: D2-края зафиксированы как
допущения (D2, K7), D3-асимметрия названа интерпретацией (D3, K7), fan-out
all-invalid → `failed` зафиксирован с тестом (D6а, K2, K7), стоимость preflight
при `baseline: false`/упавшем baseline остаётся локальными `command -v` без сессий
(K5 «Деградация»). Новых вопросов, блокирующих реализацию, нет; единственное
принятое ограничение — слепота парсера D11 на подстановках/`xargs`/`find -exec`.
