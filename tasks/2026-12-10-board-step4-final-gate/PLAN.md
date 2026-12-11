# PLAN: Доска, шаг 4 — финальный гейт на итоговом дереве

> Task: 2026-12-10-board-step4-final-gate
> Status: active
> Источник: [SPEC.md](SPEC.md) (§4.1–4.6, §7, §8, §10)
> Дизайн-контекст: [DESIGN-BOARD-IDEAS.md](DESIGN-BOARD-IDEAS.md) §3 п.7, §5 «Шаг 4», §6

План рассчитан на **одного писателя в одном рабочем дереве**, карточки идут
последовательно. Коммит/push — только по явной команде пользователя; карточек на
коммит нет, точки для него отмечены в конце.

---

## Design brief

### 1. Состояние

Единица состояния — **вердикт финального гейта на выходе прогона**. Три состояния,
третьего «уже отчитано» нет (SPEC §7, §10).

| Условие на выходе | Вердикт | Проверки | stdout | exit code | Пометка/заметки |
|---|---|---|---|---|---|
| HEAD ≠ baselineHead прогона, гейт прошёл | `passed` | да | одна строка + `report=<path>` (если файл записан) | прежний по `teamExitCode` | маркер `passed`, заметок нет |
| HEAD ≠ baselineHead, `applyBaseline` дал fail / гейт упал исключением | `failed` | да (попытка) | одна строка fail + `report=<path>` (если записан) | **1** | маркер `failed`, полный отчёт, заметки на смерженных карточках |
| нет записанного baseline (старый чекпоинт / resume без team.json) | `skipped`, reason `no run baseline` | нет | ничего | **2** (дерево не проверено) | маркер не меняется |
| `signal.aborted` на выходе или `gate.aborted` во время гейта | `skipped`, reason `run interrupted` | нет/прерваны | ничего | **2** (дерево не проверено) | маркер не меняется |
| HEAD не читается | `skipped`, reason `head unreadable` | нет | ничего | **2** (дерево не проверено) | маркер не меняется |
| HEAD изменился между снимком и концом гейта | `skipped`, reason `head moved during gate` | гейт шёл на старом снимке | ничего; `onProgress`-предупреждение | **2** (следующий resume перепроверит) | маркер не меняется |
| HEAD == baselineHead | `skipped`, reason `head unchanged` | нет | **ничего** | прежний (`teamExitCode` без новых правил) | маркер не меняется |

Места хранения (единственный писатель у каждого):

| Данные | Где | Писатель |
|---|---|---|
| baseline прогона: HEAD + состояние проверок «до прогона» | `.deus/runs/<runId>/run.json`, поля `baselineHead` и `baselineGate` (SPEC §7) | `writeRunBaseline` на старте исходного прогона и после baseline-гейта; `recordStepSession` **сохраняет** оба поля, не перезаписывает |
| Вердикт прогона (маркер) | `.deus/runs/<runId>/team.json`, поле `finalGate` | `persistRun` (раннер) |
| Полный отчёт | `.deus/runs/<runId>/final-gate.json` | шаг финального гейта в `runCodingTeam` |
| Заметки на карточках | доска, событие `task/human-message` | `board.addHumanMessage` (раннер); читают `--board` и `humanNotes`-API. Путь в промпт done-карточки не заявляется (SPEC §4.4(б), §10) |

Правило маркера: `finalGate` в `team.json` — **последний реально отработавший**
вердикт. `skipped` не затирает предыдущий `failed` (иначе аборт или возврат HEAD
скрывает провал). Новый `passed`/`failed` заменяет старый. Правило живёт в чистой
функции `nextFinalGate(previous, next)` (`final-gate.ts`) и проверяется тестом
`"keeps the failed marker across a resume without a final gate"` (C4).

Exit-правило (одна точка — `teamExitCode`): `failed` → 1; `skipped` с любым
reason, кроме `head unchanged` → 2 **после** errors/cost (те по-прежнему 1);
`head unchanged` и отсутствие вердикта → прежние правила. Так «дерево не проверено»
не может молча дать exit 0 и остаётся обнаружимым для автоматики (CLI печатает
`resume:` при непустом exit code).

`TeamRunStatus` (`succeeded|waiting|interrupted|failed`) не перегружается: он
описывает, чем кончилась очередь, а `finalGate.status` — что с деревом. Провал
финального гейта виден по полю и по exit code, а `recordStatus` остаётся прежним.

### 2. Инварианты

| # | Инвариант | Где проверяется |
|---|---|---|
| I1 | Финальный гейт не меняет HEAD и не откатывает мержи; снимок HEAD берётся на входе, после гейта перечитывается и при несовпадении вердикт — `skipped` `head moved during gate` | тест «fails the final gate without moving HEAD» + тест «treats a HEAD moved during the final gate as unverified» + живой `git rev-parse HEAD` до/после |
| I2 | Сравнение идёт с **исходным** baseline: (а) `GateResult` до прогона из `run.json` (`baselineGate`), а не `baselineBox.value`, который двигается после мержей, и не baseline, пересчитанный на старте resume; (б) `baselineHead` из `run.json` исходного прогона, снятый с уже созданного baseline-worktree (detached), а не до `worktree add` | тесты «masks a final gate failure the baseline already had» и «reruns the final gate on resume against the original baseline»; комментарий у `runBaseline` |
| I3 | `skipped` никогда не означает `pass`: проверки не запускаются, кроме `head moved during gate` и abort **во время** гейта — там они уже шли и прерваны; отчёт не пишется, stdout молчит | тест «skips the final gate when HEAD did not move» (лог исполнений проверок), discriminated union `FinalGateVerdict` |
| I4 | Пост-мерж гейт не изменён: каждый мерж проверяется на HEAD момента мержа, провал откатывает ровно свой мерж | существующие post-merge тесты `team.test.ts` зелёные; `completeExternalTask` не редактируется |
| I5 | Один писатель: `team.json` пишет только `persistRun`; заметки — только через `Board.addHumanMessage`; `teamExitCode` — чистая функция | типы + чтение диффа; ревью карточки C4 |
| I6 | Отчёт полон: вердикт, упавшие проверки, список влитых карточек прогона, диапазон baseline→HEAD; недоступный диапазон даёт `rangeWarning`, краш гейта — синтетический failed-`GateResult` с `checks: []` | тесты «writes the final gate report», «writes a final gate range warning when the range cannot be read», «fails the final gate when the gate crashes» |
| I7 | Exit: `failed` → 1 (до всех правил); `skipped` с reason ≠ `head unchanged` → 2 после errors/cost; `head unchanged`/нет вердикта → прежние правила | таблица `teamExitCode` в `cli-team.test.ts` (C1) + ассерт exit в тесте «skips the final gate when the run is interrupted» (C2) |
| I8 | Нет состояния «уже отчитано»: каждый выход с изменённым HEAD проверяет и отчитывается заново; тест-владелец — C4 | тест «checks again with the final gate on a second resume with a changed HEAD» (C4) |
| I9 | Маркер: `skipped` не затирает предыдущий `failed`; новый `passed`/`failed` заменяет; отсутствие прошлого маркера + skip → `skipped` | чистая `nextFinalGate` (C1) + тест «keeps the failed marker across a resume without a final gate» (C4) |

### 3. Границы и контракты

- `src/v2/final-gate.ts` (новый, ~150 строк) — только типы вердикта
  (discriminated union по `status`), чистое решение «запускать/нет»
  (`finalGateDecision`), правило маркера (`nextFinalGate`), проверка несовпадения
  HEAD после гейта, сборка/запись отчёта и **единственный** источник относительного
  пути `finalGateReportPath(runId)` = `.deus/runs/<runId>/final-gate.json`.
  Не импортирует `team.ts`, `board.ts`, `Deps` — тестируется без git и доски.
- `gateAtHead` (`team.ts`) переиспользуется как есть. Финальный вызов передаёт
  **исходный** `runBaseline`, а не `baselineBox.value`. `completeExternalTask` и
  пост-мерж путь не трогаются.
- `runCodingTeam`: одна новая точка на выходе (после цикла, до финального
  `persistRun`). Гейт — не задача: доска не меняет статусы, `results` не пополняется.
  Снимок HEAD на старте для durable baseline берётся из уже созданного
  baseline-worktree (detached `HEAD`, тот же commit, на котором шли проверки), а на
  выходе — до гейта и повторно после него (см. C2).
- `cli.ts`: только печать строки вердикта (`finalGateLine`) после `teamSummaryLine`;
  решение об exit code остаётся в `teamExitCode`. `finalGateLine` не пересчитывает
  путь, а печатает `verdict.report` как есть; при `report === undefined` сегмент
  `report=` опускается.
- `run.json` остаётся файлом сессий шага (`recordStepSession`); baseline прогона —
  два дополнительных поля (`baselineHead` и `baselineGate`), которые
  `recordStepSession` обязан переносить (см. C1). Pipeline-семантика
  (`pipeline`/`workDir`) не затрагивается.

### 4. Альтернативы и почему отклонены

| Вопрос | Выбрано | Отклонено и почему |
|---|---|---|
| Где хранить baseline (HEAD + `GateResult`) | `run.json` исходного прогона (SPEC §7) | `team.json` — выглядит «естественнее», но это смена подтверждённого SPEC решения; `run.json` уже является артефактом team-прогона (в нём сессии шагов). Плата: `recordStepSession` сохраняет оба поля — часть C1, покрыто тестом. `baselineGate` обязателен: без него resume пересчитал бы baseline и замаскировал внешнюю поломку (SPEC §9) |
| Когда гонять | каждый выход с HEAD ≠ baselineHead | только exit 0 — отклонено в SPEC §10 (концовки на review/blocked/waiting остаются без проверки) |
| Провал | отчёт + маркер + заметки + exit 1, без rollback | rollback мержей — отклонено (часть изменений внешняя, SPEC §10) |
| Где вердикт | `TeamRunResult` + stdout + файл | только stdout — отклонено (тестам нужен структурированный вердикт, человеку — полный отчёт) |
| Тип события заметки | существующий `task/human-message` через `addHumanMessage` | новый тип `task/final-gate-failed` — лишняя поверхность и тип без читателя; `task/message` — не читается `humanNotes`, а DESIGN §6 разделяет раннерные и человеческие заметки |
| Путь отчёта | один относительный путь из `finalGateReportPath(runId)`, он же в поле, stdout и заметке | пересчёт пути в трёх местах (абсолютный из `runDirFor` / литерал / шаблон) — три источника могут разойтись; тест равенства обязателен |
| Формат отчёта | один `final-gate.json` (структурированный, с полным `GateResult`, диапазоном и `rangeWarning`) | `final-gate.md` — второй формат без машиночитаемости, дублирование; JSON с отступами читаем и тестируем |
| Маркер провала | поле `finalGate` в `team.json` | статус `failed` — смешивает «чем кончилась очередь» с «что с деревом» и меняет `recordStatus`/resume-семантику |
| Гейт при `aborted` | `skipped` + exit 2 через `teamExitCode` | запуск с уже прерванным сигналом даёт ложный `failed`; exit 2 делает пропуск обнаружимым, следующий `--resume` перепроверит (риск §9) |
| Где запускать проверки | одноразовое worktree (`gateAtHead`) | в `projectDir` — проверки увидят чужие worktree и грязное дерево (комментарий у `gateAtHead`) |

### 5. Бюджет сложности

- Не добавляем флагов, кэша, очередей и состояния «уже отчитано».
- Новый модуль один и только с чистыми функциями; `Deps`/`Board` в него не текут.
- `team.ts` растёт примерно на 80–100 строк: старт (запись baseline), выход (решение,
  вызов, вердикт), маркер/заметки — без новых абстракций поверх существующих
  `gateAtHead`, `persistRun`, `addHumanMessage`, `mergedTaskRecords`.
- `teamExitCode` получает два правила: `failed` → 1 до всех правил и
  `skipped` ≠ `head unchanged` → 2 после errors/cost; `recordStatus` не меняется.
- Пост-мерж гейт, `completeExternalTask`, `applyBaseline`, `runGate` — без правок.

---

## Порядок работ и зависимости

```
C1 (контракт+хранение)
  └─> C2 (запуск и вердикт: pass/fail/skip/resume)
        ├─> C3 (отчёт-файл + stdout)
        │     └─> C4 (маркер + заметки + видимость на resume)
        │           └─> C5 (инварианты + docs)
        │                 └─> C6 (live + полный typecheck/test)
```

Ациклично; C1 не зависит ни от одной поздней карточки. C3 и C4 нельзя менять
местами: заметка и строка stdout ссылаются на путь отчёта.

---

## C1 — Контракт вердикта и durable baseline прогона

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type: mechanical**

**Files:** `src/v2/final-gate.ts` (новый), `src/v2/team.ts`, `src/v2/team-state.ts`,
`src/v2/sessions.ts`, `src/__tests__/v2/sessions.test.ts`,
`src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### 1. Зачем?

Фича начинается с представимого состояния: без типа вердикта и без durable записи
baseline прогона resume не сможет сравнить с исходным состоянием, а exit code не
сможет дать 1 при провале. Нужны **оба** элемента baseline: HEAD и состояние проверок
«до прогона». Если хранить только HEAD, resume пересчитает `GateResult` на старте и
замаскирует внешнюю поломку (SPEC §9) — ровно тот дрейф, который спека запрещает.

### 2. Что?

- `TeamRunResult` получает опциональное `finalGate?: FinalGateVerdict` — старые
  конструкторы в тестах не ломаются, новый прогон всегда его заполняет на выходе.
- `teamExitCode`: `failed` → 1 раньше всех правил; `skipped` с reason ≠
  `head unchanged` → 2 после errors/cost; `head unchanged`/нет вердикта — прежние
  правила.
- `FinalGateVerdict` — **discriminated union** по `status`: `passed` требует
  `baselineHead`/`head`, `failed` добавляет `error` и `failedChecks`, `skipped`
  требует `reason` и не имеет `report`; запрещённые комбинации непредставимы.
- `TeamRunRecord` получает опциональное `finalGate` той же формы; битое значение в
  файле — `invalid_checkpoint` (fail closed), отсутствие — легаси-чекпоинт.
- `run.json` team-прогона получает `baselineHead` (строка) и `baselineGate`
  (`GateResult`); `recordStepSession` переносит оба при каждой записи сессии шага.
- `nextFinalGate(previous, next)` — чистое правило маркера (`skipped` сохраняет
  прошлое, `passed`/`failed` заменяют).
- Не входит: сам запуск гейта, отчёт, маркер в `team.json`, заметки, docs.

### 3. Как?

1. `src/v2/final-gate.ts`:
   - `export type FinalGateVerdict = { status: "passed"; baselineHead: string; head: string; report?: string } | { status: "failed"; baselineHead: string; head: string; error: string; failedChecks: string[]; report?: string } | { status: "skipped"; reason: string; baselineHead?: string; head?: string }`;
   - `export function finalGateDecision(input: { baseline?: { head: string; gate: GateResult }; head?: string; aborted: boolean }): { run: true; baselineHead: string; head: string } | { run: false; reason: "no run baseline" | "run interrupted" | "head unreadable" | "head unchanged" }` — порядок: нет baseline → `no run baseline`; aborted → `run interrupted`; нет head → `head unreadable`; `head === baseline.head` → `head unchanged`; иначе `{ run: true, ... }`;
   - `export function nextFinalGate(previous: FinalGateVerdict | undefined, next: FinalGateVerdict | undefined): FinalGateVerdict | undefined` — `next` pass/fail заменяет, `skipped`/`undefined` сохраняет `previous`;
   - `export function headMovedDuringGate(snapshot: string, after: string | undefined): boolean` — `after !== undefined && after !== snapshot`;
   - `export function verdictOf(gate: GateResult, baselineHead: string, head: string): FinalGateVerdict` — `passed`/`failed`, `failedChecks` из проверок со статусом ≠ `passed`, `error` из `gate.error`;
   - `export function finalGateReportPath(runId: string): string` — `.deus/runs/<runId>/final-gate.json` (runId уже валидирован `runDirFor`-контрактом).
2. `src/v2/team.ts`: импорт типа, поле в `TeamRunResult` (рядом с `costCapped`, тип на ~197);
   в `teamExitCode` (~182): первой строкой `if (result.finalGate?.status === "failed") return 1;`,
   после блока errors/costCapped — `if (result.finalGate?.status === "skipped" && result.finalGate.reason !== "head unchanged") return 2;`.
3. `src/v2/team-state.ts`: поле `finalGate?: FinalGateVerdict` в `TeamRunRecord`;
   валидация в `loadTeamRun` (рядом с `assertTeamSummary`) зеркалит union: `status` из
   трёх значений, обязательные/запрещённые поля по ветке, типы строк/массива строк —
   иначе `TeamRecordError("invalid_checkpoint", ...)`.
4. `src/v2/sessions.ts`:
   - `readRunBaseline(projectDir, runId): { head: string; gate: GateResult } | undefined` —
     читает `run.json`; непустой `baselineHead` + `baselineGate`, прошедший type guard
     `isGateResult` (`status` из трёх; `checks` — массив объектов с `name: string`,
     `status` проверки, `output: string`, `durationMs: number`), иначе `undefined`;
     не бросает: старт нового прогона пишет сам;
   - `writeRunBaseline(projectDir, runId, baseline: { head; gate })` — `tmp → rename`,
     сохраняет `steps`; если в файле есть `pipeline`/`workDir` или `run.json` —
     каталог, бросает (как `recordStepSession`), не оставляя частичной записи;
   - `recordStepSession` читает существующие `baselineHead`/`baselineGate` и включает
     их в новую запись.
5. Тесты:
   - `sessions.test.ts`: запись сессии не теряет ни `baselineHead`, ни `baselineGate`;
     хелперы читают/пишут baseline; битый `baselineGate` (нет `checks`, `checks` не
     массив, нет `name`/`status`/`output`) даёт `undefined`; `writeRunBaseline` на
     месте-каталоге бросает и не портит `steps`.
   - `"returns exit 2 for an unverified final gate and 1 for errors"`
     (`cli-team.test.ts`): таблица `teamExitCode` — `failed` при `merged: 1`,
     `review: 0` → 1; `failed` + `errors: 1` → 1; `skipped`/`no run baseline` → 2;
     `skipped`/`run interrupted` при `merged: 1` → 2; `skipped`/`run interrupted` +
     `errors: 1` → 1 (errors раньше); `skipped`/`head unchanged` при `merged: 0` → 0;
     `passed` → 0.
   - `team.test.ts`: `loadTeamRun` принимает легаси-запись без `finalGate` и отвергает
     `finalGate.status: "ok"` и `{status:"passed"}` без `baselineHead`/`head`;
     `nextFinalGate` сохраняет failed при skipped и заменяет при passed;
     `headMovedDuringGate` — три исхода (нет/тот же/другой).

### 4. Зависимости и деградация

- Внутренние: нет. Внешние: git (для `revParse` в C2), файловая система.
- Деградация: baseline не записался (нет прав/диска) — C2 предупреждает и использует
  baseline в памяти для текущего выхода; на resume гейт честно `skipped`
  (`no run baseline`, exit 2), не «pass».
- Откат: удалить новый модуль и поля; данных не мигрируется, старые файлы читаются.

### 5. Как проверить?

| Проверка | Ожидание |
|---|---|
| `npm run typecheck` | код 0 |
| `node --import tsx --test src/__tests__/v2/sessions.test.ts` | все тесты зелёные, включая перенос `baselineHead`/`baselineGate` |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | таблица exit code зелёная |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | зелёный (поведение C1 не меняет) |

Риск деградации: неаккуратная валидация `finalGate` начнёт отвергать легаси
`team.json` — тест на запись без поля обязателен.

---

## C2 — Запуск финального гейта и вердикт на выходе

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type: exploratory**

**Зачем?** Это ядро SPEC §4.1–4.2: гейт на каждом выходе с изменённым HEAD, исходный
baseline, честный `skipped`. Здесь же самые опасные тонкости: `baselineBox`
мутируется после мержей, а resume обязан брать исходный baseline (HEAD **и** состояние
проверок), а не пересчитанный на старте возобновляющей инвокации — иначе внешняя
поломка до resume маскируется (SPEC §9).

**Что?**

- На старте fresh-прогона baseline-гейт идёт в подготовленном worktree; в `run.json`
  пишется `{ baselineHead: HEAD этого worktree, baselineGate: baseline }` — HEAD и
  состояние проверок из одного снимка (worktree detached, коммиты в основной ветке его
  не двигают). На resume baseline только читается, **никогда не пересчитывается для
  финального гейта**.
- На выходе (после цикла, до финального `persistRun`) снимается HEAD; по
  `finalGateDecision` гейт либо не запускается, либо идёт через
  `gateAtHead(deps, runBaseline.gate)`. После гейта HEAD перечитывается: несовпадение
  со снимком — `skipped` `head moved during gate`, а не pass/fail по устаревшему снимку.
- `applyBaseline` даёт `passed/failed`; исключение гейта (`not_git`, крах worktree) —
  `failed` с синтетическим `GateResult` (`status:"failed"`, `checks: []`, `error`) для
  отчёта C3, а не падение прогона. Если сигнал прервался **во время** гейта
  (`gate.aborted`), вердикт — `skipped` `run interrupted`, не `failed`: неполная
  проверка не обвиняет дерево.
- `TeamRunResult.finalGate` заполнен всегда: union `passed`/`failed`/`skipped` с
  heads; `failed` несёт `failedChecks` (имена проверок со статусом ≠ passed) и `error`.
- Exit при `skipped`: любой reason, кроме `head unchanged`, даёт 2 через
  `teamExitCode` (C1) — «дерево не проверено» не выглядит как успех.
- Пост-мерж гейт продолжает использовать свой локальный baseline (`baselineBox`) —
  его поведение не меняется (SPEC §4.6).
- Не входит: файл отчёта, stdout-строка, маркер в `team.json`, заметки (C3–C4).

**Как?**

1. В `runCodingTeam` для resume: `const persistedBaseline = readRunBaseline(projectDir, options.runId)` — только чтение, без перезаписи. Для fresh-прогона `persistedBaseline` ещё пуст. Завести `let baselineHead: string | undefined;` рядом с `baseline`.
2. После вычисления локального `baseline` (старт, ~2951–2970) взять HEAD **из уже созданного** baseline-worktree (detached) до его удаления в `finally` — это тот же commit, на котором шли проверки:
   ```
   const prepared = prepareWorkdir(projectDir, `baseline-${short}`, true);
   ...
   baselineHead = revParse(prepared.workDir, "HEAD") ?? prepared.baseCommit; // до removeWorkdir
   let runBaseline = persistedBaseline;            // resume: исходный, не трогаем
   if (options.resume !== true && baselineHead !== undefined) {
     runBaseline = { head: baselineHead, gate: baseline };
     try { writeRunBaseline(projectDir, options.runId, runBaseline); }
     catch (e) { options.onProgress?.(`warn: cannot record the run baseline: ...`); }
   }
   const baselineBox = { value: baseline };        // пост-мерж путь, без изменений
   ```
   Комментарий: «the final gate is judged against the run's persisted baseline;
   `baselineBox` moves with merges and the resume-start baseline may already be red».
3. В конце `runCodingTeam`, после расчёта `waiting`/`awaitingSpec`/`list` и до сборки
   `final`:
   ```
   const headAtExit = revParse(projectDir, "HEAD");
   const decision = finalGateDecision({
     baseline: runBaseline,
     head: headAtExit,
     aborted: options.signal?.aborted === true,
   });
   let finalGate: FinalGateVerdict;
   let gate: GateResult | undefined;
   if (!decision.run) {
     finalGate = { status: "skipped", reason: decision.reason };
   } else {
     const persisted = runBaseline!;              // decision.run гарантирует baseline
     try {
       gate = await gateAtHead(deps, persisted.gate);
       const headAfter = revParse(projectDir, "HEAD");
       if (gate.aborted === true) {
         finalGate = { status: "skipped", reason: "run interrupted" };
       } else if (headMovedDuringGate(headAtExit as string, headAfter)) {
         options.onProgress?.("warn: HEAD moved during the final gate; the next resume will check again");
         finalGate = { status: "skipped", reason: "head moved during gate" };
       } else {
         finalGate = verdictOf(gate, persisted.head, headAtExit as string);
       }
     } catch (e) {
       gate = { status: "failed", checks: [], durationMs: 0,
                error: `final gate crashed: ${...}` };   // образец: completeExternalTask
       finalGate = { status: "failed", baselineHead: persisted.head,
                     head: headAtExit as string, error: gate.error, failedChecks: [] };
     }
   }
   ```
4. Вложить `finalGate` в объект `final` (рядом с `costCapped`); `gate` передаётся в
   сборку отчёта C3 (на краше — синтетический). Не менять `list`, `results`, статусы
   доски, `completeExternalTask`.
5. Тесты (`team.test.ts`, helper'ы `makeRepo/fakeExecutor/teamOptions/ALWAYS_OK`);
   каждое имя нового теста содержит подстроку `final gate` (для грепа C5):
   - `"runs the final gate on a changed HEAD"`: 2 задачи влиты → `passed`,
     `head === revParse(HEAD)`, `baselineHead ===` HEAD до прогона, нет
     `failedChecks`/`error`;
   - `"fails the final gate without moving HEAD"`: внешний коммит в проект из
     `onProgress` после `task ... merged` (удаляет `readme.md`) → `failed`, `error`
     называет проверку, HEAD в конце равен внешнему коммиту (отката нет);
   - `"skips the final gate when HEAD did not move"`: у команды нет готовых задач →
     `skipped` `head unchanged`; env-лог (`sh -c 'printf "x\n" >> "$DEUS_GATE_LOG"'`,
     `process.env.DEUS_GATE_LOG`) — ровно 1 строка (только baseline-гейт), не 2+, и
     exit по прежнему правилу (0);
   - `"masks a final gate failure the baseline already had"`: baseline-красная проверка
     `test -f ok.txt` падает и на старте, и на HEAD одинаково (пустой вывод) →
     `passed`, baseline-предупреждение;
   - `"reruns the final gate on resume against the original baseline"`: первый прогон
     влил задачу, затем внешний коммит (удаляет `readme.md`), затем `resume: true` с
     тем же `runId` → `failed` и exit 1. Если resume возьмёт пересчитанный на старте
     `baseline` (он уже красный) — выйдет `passed`; тест ловит дрейф;
   - `"skips the final gate on a resume without a run baseline"`: легаси-запись без
     `run.json` baseline (или без `baselineGate`) + внешний коммит → `skipped`
     `no run baseline`, exit 2, не «pass»;
   - `"skips the final gate on a resumed run with unchanged HEAD"`: `run.json` baseline
     == HEAD и без готовых задач → `skipped` `head unchanged`; env-лог содержит
     ровно 1 исполнение (baseline-гейт этой инвокации), финальный гейт не добавил
     второго — формулировать как число исполнений, а не «проверки не шли»;
   - `"skips the final gate when the run is interrupted"`: abort после мержа →
     `skipped` `run interrupted`, `teamExitCode(result) === 2`, отчёта нет;
   - `"treats a HEAD moved during the final gate as unverified"`: unit-тест
     `headMovedDuringGate` (нет HEAD / тот же / другой) и проверка, что при непустом
     результате ветка гейта даёт `skipped` `head moved during gate`;
   - `"skips the final gate when HEAD cannot be read"`: после мержа удалить
     `<repo>/.git` из `onProgress` → на выходе `revParse(HEAD)` уже `undefined`,
     вердикт `skipped` `head unreadable`, exit 2, отчёта нет (гейт не вызывался);
   - `"fails the final gate when the gate crashes"`: достижимая инъекция без удаления
     `.git` — в `onProgress` после `task ... merged` занять имя scratch-worktree
     финального гейта:
     ```
     const short = crypto.createHash("sha1").update(runId).digest("hex").slice(0, 10);
     fs.mkdirSync(path.join(repo, ".deus", "worktrees", `scratch-${short}-2`), { recursive: true });
     ```
     (сессия уже использовала индекс 0 (`executor.run`, `team.ts:2344`), пост-мерж гейт — 1, финальный получит 2) →
     `prepareWorkdir` бросает «worktree already exists» → catch C2, вердикт `failed`,
     exit 1, синтетический `gate` (см. C3).
6. Прогнать весь `team.test.ts` и починить только реальные поломки от нового гейта
   (существующие сценарии теперь исполняют дополнительные `ALWAYS_OK` проверки в
   scratch-worktree); не отключать гейт ради зелёного.

**Зависимости и деградация.**

- Нужна C1 (тип, `teamExitCode`, baseline-хелперы, `headMovedDuringGate`).
- `revParse(HEAD)` на выходе вернул `undefined` → `skipped` `head unreadable`
  (exit 2); «git недоступен → failed» не используется: чтение HEAD и гейт — разные
  отказы.
- `gateAtHead` бросает на not_git/коллизии worktree → `failed` с синтетическим
  `GateResult`, не крэш. Если `prepareWorkdir` бросил до своего `try` (он вызывает
  worktree-add **вне** `try/finally`), дерево чистит внешний `sweepWorktrees` в
  `finally` прогона (`ownWorktree` знает префикс `scratch-<short>-`), а не
  внутренний `finally` `gateAtHead`.
- Запись baseline упала → warning, текущий выход судит по baseline в памяти; на
  resume без записи — `skipped` `no run baseline` (exit 2). **Осознанно не покрыто
  run-level тестом:** инъекция сбоя ломает bootstrap `team.json` (fail-closed до
  первой сессии), поэтому проверяется примитив `writeRunBaseline` (C1) и fail-open
  `catch` чтением диффа; риск ограничен текущим выходом, resume честно даёт exit 2.
  Найдено ревью (раунд 2, N2-core) и принято как есть.
- Откат: убрать вызов на выходе; baseline-запись остаётся безвредной.

**Как проверить?**

| Проверка | Ожидание |
|---|---|
| `node --import tsx --test src/__tests__/v2/team.test.ts` | новые сценарии и старые post-merge тесты зелёные |
| `npm run typecheck` | код 0 |
| Точечно: `--test-name-pattern "final gate"` | pass/fail/skip/masked/resume зелёные |

Риски: дополнительное время прогона (SPEC §9 принято); повторные проверки после
каждого мержа + на выходе — так и задумано; тесты с точными счётчиками прогресса
могут потребовать аккуратной правки без ослабления ассертов.

---

## C3 — Отчёт-артефакт и короткий вердикт в stdout

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type: mechanical**

**Files:** `src/v2/final-gate.ts`, `src/v2/team.ts`, `src/v2/cli.ts`,
`src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`

### 1. Зачем?

SPEC §4.3 требует три места: структурированный вердикт (C2), stdout и полный файл.
Без файла человек при провале видит только одну строку и не знает, что именно упало
и какие карточки влиты.

### 2. Что?

- При запущенном гейте (pass или fail) пишется
  `.deus/runs/<runId>/final-gate.json`: вердикт, `baselineHead`, `head`, полный
  `GateResult` (вывод проверок), `mergedCards` (id/title/commit/branch),
  `range: { from, to, commits[], files[] }`, `rangeWarning?`, `error`, `createdAt`.
- Единственный источник пути — `finalGateReportPath(runId)` в `final-gate.ts`,
  возвращает **относительный** `.deus/runs/<runId>/final-gate.json`. То же значение
  попадает в `TeamRunResult.finalGate.report`, в stdout и в заметку C4; пересчёта
  пути в трёх местах нет.
- stdout: одна строка после `teamSummaryLine`:
  `final-gate: pass baseline=<short> head=<short> report=<path>` (сегмент
  ` report=<path>` опускается, если файл не записан) или
  `final-gate: fail — <error>; failed=<names>; report=<path>` (сегмент
  `; report=<path>` опускается при `report === undefined`). При `skipped` — пусто;
  `report=undefined` не печатается.
- Не входит: маркер `team.json`, заметки, resume-предупреждение (C4).

### 3. Как?

1. В `final-gate.ts` добавить `FinalGateReport` (включая `rangeWarning?: string` и
   `gate: GateResult`), `buildFinalGateReport(input)` (чистая: принимает verdict,
   `GateResult`, merged-записи, `range`, `rangeWarning`);
   `finalGateReportPath(runId)` уже определён в C1 — здесь только использовать его;
   `writeFinalGateReport(projectDir, runId, report): { relative: string }` —
   абсолютный путь = `path.join(projectDir, finalGateReportPath(runId))`,
   запись `tmp → rename`, `fs.mkdirSync(dirname, {recursive:true})`; возвращает тот же
   относительный путь, который кладётся в `finalGate.report`.
2. В `team.ts` на выходе после вердикта: если гейт запускался —
   - валидность диапазона: `from = revParse(projectDir, baselineHead)`,
     `to = revParse(projectDir, head)`; если `from`/`to` нет или
     `!isAncestor(projectDir, baselineHead, head)` — `rangeWarning`, `commits`/`files`
     пустые, `listFiles` не вызывается (он возвращает `[]` при любом отказе git и не
     отличает отказ от пустого диапазона);
   - иначе `commits = listFiles(projectDir, ["log","--oneline",`${baselineHead}..${head}`])`,
     `files = listFiles(projectDir, ["diff","--name-only", baselineHead, head])`; если
     `from !== to`, а `commits` пуст — тоже `rangeWarning` (диапазон не прочитался);
   - `gate` — из C2, на краше синтетический `{status:"failed", checks:[], durationMs:0,
     error}` (образец — `completeExternalTask`, `team.ts:1163–1168`);
   - записать отчёт и положить возвращённый относительный путь в `finalGate.report`.
   Ошибку записи — `onProgress("warn: cannot write the final-gate report: ...")`,
   `report` остаётся `undefined`, вердикт не меняется.
3. Список влитых карточек — `mergedTaskRecords(previousTasks, results).filter(t => t.status === "merged")`
   (учитывает мержи прошлых invocation того же прогона).
4. `cli.ts`: `export function finalGateLine(verdict?: FinalGateVerdict): string` —
   пустая строка для `skipped`/`undefined`; печатает только `verdict.report`, без
   пересчёта; `report`-сегмент опускается при `undefined`; печатать в `runTeam` после
   `teamSummaryLine(result)`.
5. Тесты:
   - `"writes the final gate report"`: fail-сценарий C2 — файл существует по
     `path.join(projectDir, finalGate.report)`, `finalGate.report ===
     ".deus/runs/<runId>/final-gate.json"`, JSON парсится, `status: "failed"`,
     `mergedCards` содержит влитую карточку, `range.from === baselineHead`,
     `range.to === head`, `commits` содержит внешний коммит, `gate.checks` содержит
     упавшую проверку с выводом; pass-сценарий — файл есть, `status: "passed"`,
     `mergedCards` и `range` заполнены так же;
   - `"writes a final gate range warning when the range cannot be read"`:
     armed-сценарий (не удаление `.git` до выхода): в `onProgress` после
     `task ... merged` создать `<repo>/arm`; проверка
     `sh -c 'if test -f <ABS_REPO>/arm; then rm -rf <ABS_REPO>/.git; exit 1; fi; test -f readme.md'`
     на финальном гейте удаляет `.git` и падает → `gate.status === "failed"`,
     `gate.checks` содержит упавшую проверку, `rangeWarning` непуст, `commits`/`files`
     пустые;
   - `"writes the final gate report when the gate crashes"`: коллизия scratch-worktree
     из C2 — отчёт существует, `gate.status === "failed"`, `gate.checks` — `[]`,
     `gate.error` содержит `final gate crashed`, `rangeWarning` отсутствует (git цел);
   - `"omits the final gate report link when the report cannot be written"`: предсоздать
     `final-gate.json` **каталогом** (rename падает) → warning, `report === undefined`,
     `finalGateLine` не содержит `report=`, файла-отчёта нет;
   - `"prints no final gate line for a skipped gate"`: `finalGateLine` для
     `skipped`/`undefined` → `""`;
   - `"formats the final gate line with and without a report"` (`cli-team.test.ts`):
     pass с `report` и без, fail с `failed=`/без report; заметку-равенство проверяет C4.

### 4. Зависимости и деградация

- Зависит от C2 (вердикт, heads, `gate`; на краше — синтетический `GateResult`).
- Запись отчёта — I/O на выходе; сбой диска даёт warning, не второй exit code;
  `skipped` отчёт не пишет (`report` не появляется, stdout молчит).
- Откат: перестать писать файл и печатать строку; вердикт C2 живёт без них.

### 5. Как проверить?

| Проверка | Ожидание |
|---|---|
| `node --import tsx --test src/__tests__/v2/team.test.ts` | тесты отчёта зелёные |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | форматтер зелёный |
| `npm run typecheck` | код 0 |

Риск: путь отчёта должен быть ровно одним значением из `finalGateReportPath` во всех
трёх местах; тест равенства поля/stdout/заметки — в C4.

---

## C4 — Пометка прогона, заметки на карточках, видимость на resume

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type: mechanical**

**Files:** `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`,
`src/__tests__/v2/cli-team.test.ts`

### 1. Зачем?

SPEC §4.4: провал должен быть виден в артефактах и на `--resume`, а заметки — через
`--board` и `humanNotes`-API (SPEC §4.4(б), §10). Путь в промпт смерженной
(`done`) карточки не заявляется: у неё нет повторной попытки, а единственный читатель
промпта `promptFor` обслуживает сессионные попытки. Без маркера и заметок exit 1
теряется после закрытия терминала.

### 2. Что?

- `persistRun` пишет `finalGate` в `team.json` на финальной записи через
  `nextFinalGate(previous, next)` (C1): `skipped` не затирает предыдущий `failed`,
  `passed`/`failed` заменяют.
- При `failed` каждая смерженная карточка прогона получает событие
  `task/human-message`: `final gate failed on <short head>; report=<path>; <error>`
  (сегмент `report=` только если `verdict.report !== undefined`; ошибка обрезается до
  ~300 символов, вся строка — до 500). Путь стоит до ошибки, потому что и `--board`
  (`oneLineNote`, 120 символов), и `humanNotes` (500) режут с головы.
- При загрузке resume-записи с `finalGate.status === "failed"` — строка
  `onProgress("warn: ... failed its final gate ...; the next exit checks the tree again")`.
- При `passed`/`skipped` заметок нет.
- Не входит: путь в промпт done-карточки, повторная защита от дублей заметок
  (SPEC §9 допускает повторы), новые переходы доски.

### 3. Как?

1. `nextFinalGate` определена в `final-gate.ts` (C1, шаг 1), не в `team.ts`.
   Перед `persistRun` завести `let lastFinalGate = resumeRecord?.finalGate;`; в
   `persistRun` писать `finalGate: nextFinalGate(lastFinalGate, final?.finalGate)`;
   после финальной записи обновить `lastFinalGate` тем же результатом. `skipped` при
   отсутствии прошлого маркера даёт `skipped`.
2. На выходе при `finalGate.status === "failed"` (до или после `persistRun` — до
   возврата результата): пройти `mergedTaskRecords(previousTasks, results)` со
   статусом `merged`, вызвать `board.addHumanMessage(id, actor, text)` в `try/catch`
   **на каждую карточку** (ошибка одной не отменяет остальные); `actor` — run actor
   (`deps.actor`, по умолчанию `"team"`; в тестах ассертится литерал `"team"`).
   Текст собирается из `finalGate.report` (не литералом пути) и `finalGate.error`;
   short-head — ровно `head.slice(0, 7)` (тест ассертит 7-символьный префикс); при
   `report === undefined` сегмент `report=` и слово `Report:` не добавляются.
   На ошибку — `onProgress("warn: cannot note <id>: ...")`.
3. В начале `runCodingTeam` после `loadTeamRun` (блок ~2829): если
   `resumeRecord?.finalGate?.status === "failed"` — `onProgress` с предупреждением и
   коротким head.
4. Тесты (имена содержат `final gate`):
   - `"marks the run and notes merged cards when the final gate fails"`:
     `loadTeamRun(repo, runId)?.finalGate?.status === "failed"` + `report`;
     `board.humanMessages(mergedTaskId, 3)[0].payload.text` содержит
     `final gate failed` и `report=`; `humanNotes(board, mergedTaskId)` возвращает ту
     же строку; заметка в форме `--board` (лимит 120) всё ещё содержит `report=`
     (проверяется `text.slice(0, 120)`); карточка, оставшаяся `review`/`blocked`,
     заметки не получает. Путь в промпт/reтрай здесь **не** ассертится (SPEC §10).
   - `"keeps the final gate report path identical in the verdict, stdout and the note"`:
     `finalGate.report === ".deus/runs/<runId>/final-gate.json"` (то же, что вернул
     `finalGateReportPath(runId)`), `finalGateLine(result.finalGate)` содержит эту
     строку, `humanMessages(...)[0].payload.text` содержит её же.
   - `"keeps the failed marker across a resume without a final gate"`: прошлый
     failed + resume с `skipped`/`head unchanged` → маркер остаётся `failed`.
   - `"omits the note report link when the final gate report is missing"`: запись
     отчёта провалена (см. C3) → заметка есть, но без `report=`/`Report:`; маркер
     failed.
   - `"warns about the failed final gate on resume"`: resume с failed-записью →
     `onProgress`-строки содержат `final gate`.
   - `"checks again with the final gate on a second resume with a changed HEAD"`: второй resume с всё ещё
     изменённым HEAD снова даёт `failed` и новую заметку (нет «уже отчитано»).
   - `"leaves no final gate note on a passing run"`: маркер `passed`,
     `humanMessages` пуст;
   - `"keeps the final gate marker skipped without a previous failure"`: skip без
     прошлого маркера → `skipped`, заметок нет.

### 4. Зависимости и деградация

- Зависит от C2 (вердикт) и C3 (путь отчёта в тексте заметки).
- Доска недоступна/задача исчезла → warning; отчёт, маркер и exit 1 остаются.
- `team.json` не пишется (диск) → прежнее поведение: warning от `persistRun`, прогон
  не теряет завершённые мержи.
- Откат: убрать блок заметок/маркер; поведение C2–C3 сохраняется.

### 5. Как проверить?

| Проверка | Ожидание |
|---|---|
| `node --import tsx --test src/__tests__/v2/team.test.ts` | маркер/заметки/resume-предупреждение зелёные |
| `node --import tsx --test src/__tests__/v2/board.test.ts` | `addHumanMessage`/`humanMessages` не сломаны |
| `npm run typecheck` | код 0 |

Риск: заметка пишется на каждую смерженную карточку при каждом провальном выходе —
для больших прогонов это шумно, но SPEC §9 это допускает; не добавлять дедуп без
отдельного решения.

---

## C5 — Инварианты и документация

Выполнена: 2026-12-11, проверки green (evidence в ответе оркестратору)

**Type: mechanical**

**Files:** `invariants/team.md`, `SYSTEM_INVARIANTS.md`, `src/v2/docs/team.md`,
`INDEX.md`, `src/v2/README.md`

### 1. Зачем?

Правило «меняешь поведение раннера — обнови инварианты и docs» (AGENTS.md).
Непроверяемое правило инвариантом не считается, поэтому каждое правило C18 должно
называть конкретный тест или grep.

### 2. Что?

- `invariants/team.md`: новый раздел `## Orchestration C18 — final gate after merge (финальный гейт)` с тремя правилами (Rule/Why/Check, язык как у C15/C16 — английский; литерал «финальный гейт» в заголовке и первом правиле, чтобы SPEC §8 grep `финальн` его находил):
  1. гейт на каждом выходе с HEAD ≠ исходным baseline из `run.json` (`baselineHead` +
     `baselineGate`); baseline — состояние до прогона; `skipped` при неизменном
     HEAD/аборте/отсутствии baseline/сдвиге HEAD во время гейта, проверки не идут,
     «pass» не заявляется, exit 2 кроме `head unchanged`;
  2. провал → exit 1, `final-gate.json` с упавшими проверками, списком влитых карточек,
     диапазоном и `rangeWarning`, `team.json.finalGate`, `task/human-message` на
     смерженных карточках, HEAD не меняется;
  3. состояния «уже отчитано» нет: resume с изменённым HEAD проверяет заново против
     исходного baseline; пост-мерж гейт не изменён; `done`-карточки не ретраятся.
- `SYSTEM_INVARIANTS.md`: в строке домена «Team и board» добавить `C18`.
- `src/v2/docs/team.md`:
  - поправить существующий абзац exit-кодов (`src/v2/docs/team.md:53–57`): добавить
    финальный гейт в причины exit 1 и приоритет над exit 2, а также «дерево не
    проверено → 2»;
  - новый раздел «Финальный гейт» после exit-кодов: когда запускается, с чем
    сравнивается (HEAD + `baselineGate`), где отчёт, строка stdout, что при провале
    (exit 1, маркер, заметки, без отката), что при незапуске, поведение `--resume`.
- `INDEX.md` (строка домена team, ~33) и однострочник про team.md в
  `src/v2/README.md` (~44): добавить `C18`/финальный гейт, чтобы индекс не отставал.
- Не входит: переписывание соседних разделов, новые design-документы.

### 3. Как?

1. Сначала `grep -n "final gate" src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` —
   взять **реальные** имена тестов C1–C4 в `Check:` (не выдумывать). Имена из плана:
   `"runs the final gate on a changed HEAD"`, `"fails the final gate without moving HEAD"`,
   `"skips the final gate when HEAD did not move"`, `"masks a final gate failure the baseline already had"`,
   `"reruns the final gate on resume against the original baseline"`,
   `"skips the final gate on a resume without a run baseline"`,
   `"skips the final gate on a resumed run with unchanged HEAD"`,
   `"skips the final gate when the run is interrupted"`,
   `"skips the final gate when HEAD cannot be read"`,
   `"treats a HEAD moved during the final gate as unverified"`,
   `"fails the final gate when the gate crashes"`,
   `"writes the final gate report"`, `"writes the final gate report when the gate crashes"`,
   `"writes a final gate range warning when the range cannot be read"`,
   `"omits the final gate report link when the report cannot be written"`,
   `"prints no final gate line for a skipped gate"`,
   `"formats the final gate line with and without a report"`,
   `"returns exit 2 for an unverified final gate and 1 for errors"`,
   `"marks the run and notes merged cards when the final gate fails"`,
   `"keeps the final gate report path identical in the verdict, stdout and the note"`,
   `"keeps the failed marker across a resume without a final gate"`,
   `"keeps the final gate marker skipped without a previous failure"`,
   `"leaves no final gate note on a passing run"`,
   `"omits the note report link when the final gate report is missing"`,
   `"warns about the failed final gate on resume"`,
   `"checks again with the final gate on a second resume with a changed HEAD"`.
2. Написать C18 по образцу C15/C16 (Rule/Why/Check, одна-две строки на пункт); в
   `Check:` цитировать имена выше и `cli-team.test.ts` для exit-таблицы.
3. В docs/team.md — пример строки ровно в формате C3:
   `final-gate: fail — check "readme" failed; failed=readme; report=.deus/runs/run-…/final-gate.json`
   и явное «отката мержей нет», «путь в промпт done-карточки не заявляется».
4. Проверить, что `run.json` назван источником `baselineHead`+`baselineGate`, а
   `team.json` — маркера.

### 4. Зависимости и деградация

- Зависит от C2–C4: имена тестов и поведение должны существовать.
- Деградация: если тест переименован — правило врёт; проверка C5 ловит это grep'ом
  (`Check:` цитирует существующее имя).
- Откат: удалить раздел C18, строку индекса и раздел docs.

### 5. Как проверить?

| Проверка | Ожидание |
|---|---|
| `grep -n "финальн" invariants/team.md src/v2/docs/team.md` | есть записи в обоих файлах (C18 содержит литерал «финальный гейт») |
| `grep -n "C18" SYSTEM_INVARIANTS.md invariants/team.md INDEX.md` | индекс, раздел и карта совпадают |
| `grep -n "C18\|финальн" src/v2/README.md` | однострочник про team.md обновлён |
| `grep -n "Финальный гейт\|финального гейта" src/v2/docs/team.md` | ≥2 записи: абзац exit-кодов и раздел «Финальный гейт» |
| `grep -n "final gate" src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | каждое `Check:` из C18 находит тест; новые имена содержат `final gate` |
| `grep -n "final-gate: fail" src/v2/docs/team.md` | пример совпадает с форматом C3 (`failed=` и `report=`) |
| `npm test` / `npm run typecheck` | код 0 |

---

## C6 — Живые проверки и финальный прогон гейтов

Выполнена: 2026-12-11, live pass/fail+resume/empty и typecheck/test green (evidence: `.context/live-smoke-step4.log`, секция «C6 RE-RUN»; буквальный node-ассерт карточки по `r.report` в файле отчёта дал exit 1 — поле живёт в вердикте `team.json`, исправленный ассерт exit 0, см. footer в логе)

**Type: exploratory**

**Зачем?** SPEC §8 прямо требует живого прогона, а AGENTS.md — что юнит-тесты его не
заменяют. Проверяем реальную связку: CLI → агент → мерж → финальный гейт → отчёт →
заметки, включая resume и внешнее изменение.

**Что?** Живые сценарии на одноразовом проекте (не в этом репозитории и не на его
`deus.json`). Все команды выполняются из корня репозитория `deus`; `$DEUS` ниже —
это `npm run v2 --`.

### Bootstrap (общий для 1–3)

```bash
SMOKE=/tmp/opencode/step4-live-$(date +%Y%m%d-%H%M%S)
PROJ=$SMOKE/proj
mkdir -p "$PROJ" && git -C "$PROJ" init -q -b main
git -C "$PROJ" config user.name deus-live
git -C "$PROJ" config user.email deus@example.com
printf 'base\n' > "$PROJ/readme.md"
cat > "$PROJ/deus.json" <<'JSON'
{"model":"opencode-go/deepseek-v4.1-flash","maxCost":0.2,"checks":{"readme":"test -f readme.md"}}
JSON
git -C "$PROJ" add -A && git -C "$PROJ" commit -qm "smoke: init"
BASE=$(git -C "$PROJ" rev-parse HEAD)
DEUS_LOG=$SMOKE/gate.log
```

- Модель `opencode-go/deepseek-v4.1-flash` — с известной ценой (`src/v2/pricing.ts`:
  $0.15/$0.6 за 1M input/output; иначе `--max-cost` падает в preflight).
- **Модель закрепляется явно в каждой команде `--team-run`/`--resume` ниже:**
  `--model opencode-go/deepseek-v4.1-flash`. На team-run пути `deus.json.model`
  не читается (`runTeam` передаёт в `runCodingTeam` только `options.model`), поэтому
  флаг обязателен: строка `model` в `deus.json` его не заменяет. Без `--model`
  приоритет получает модель живого агента `build` (`resolveTaskModel`): так
  получался `executor failed: Model unavailable`, хотя другая модель доступна.
  С `--model` `modelExplicit=true`, `resolveTaskModel` сразу возвращает `runModel`,
  и preflight проверяет цену именно этой модели. Если провайдер недоступен —
  остановиться и доложить факт.
- `DEUS="npm run v2 --"` — короткая форма для команд из корня репозитория `deus`.
- `--max-cost 0.2` — **cumulative stop-threshold всего прогона**, на resume сумма
  продолжается (C8); одна уже запущенная задача может дать overshoot. Повтор команд
  resume флаг не повышает; при срабатывании — зафиксировать фактический `cost=~$…`
  из итоговой строки и остановиться.
- Чистота дерева: `git -C "$PROJ" status --porcelain` перед каждым прогоном должен
  быть пустым; `.deus/.gitignore` скрывает runtime. Если `.deus` виден — добавить
  `.deus/` в `.gitignore` и закоммитить до прогона; после такого коммита
  **перезахватить** `BASE=$(git -C "$PROJ" rev-parse HEAD)` (иначе строгий
  `range.from === "$BASE"` ниже покраснеет при корректной реализации).
- Задачи (обязательны title/goal):
  ```bash
  $DEUS --cwd "$PROJ" --board-task add --board-team main \
    --board-title "card A" --board-goal "create a.txt in the repo root" \
    --board-done-when "a.txt exists"
  $DEUS --cwd "$PROJ" --board-task add --board-team main \
    --board-title "card B" --board-goal "create b.txt in the repo root" \
    --board-done-when "b.txt exists"
  ```

### 1. Pass

```bash
PASS=$SMOKE/pass.log
set -o pipefail
$DEUS --cwd "$PROJ" --team-run --team-name main --model opencode-go/deepseek-v4.1-flash --team-parallel 1 --max-cost 0.2 | tee "$PASS"
echo "exit=${PIPESTATUS[0]}"
RUN1=$(sed -n 's/.* run=\(run-[0-9A-Za-z]*\).*/\1/p' "$PASS" | tail -1)
REPORT=$PROJ/.deus/runs/$RUN1/final-gate.json
```
Ожидание: exit 0; `grep -q "final-gate: pass" "$PASS"`; `test -f "$REPORT"`; в JSON
`status === "passed"`, `mergedCards.length === 2`, `range.from === "$BASE"`,
`range.to === "$(git -C "$PROJ" rev-parse HEAD)"`; `report` в вердикте равен
`.deus/runs/$RUN1/final-gate.json`. Проверка JSON одним вызовом (без jq):
```bash
node -e 'const r=require(process.argv[1]); const t=require(process.argv[5]); const a=require("node:assert");
a.equal(r.status,"passed"); a.equal(r.mergedCards.length,2);
a.equal(r.range.from,process.argv[2]); a.equal(r.range.to,process.argv[3]);
a.equal(t.finalGate.report,process.argv[4]);' \
  "$REPORT" "$BASE" "$(git -C "$PROJ" rev-parse HEAD)" ".deus/runs/$RUN1/final-gate.json" "$PROJ/.deus/runs/$RUN1/team.json"
```

### 2. Fail + resume

```bash
git -C "$PROJ" rm -q readme.md && git -C "$PROJ" commit -qm "external break"
HEAD_BEFORE=$(git -C "$PROJ" rev-parse HEAD)
FAIL=$SMOKE/resume-fail.log
$DEUS --cwd "$PROJ" --team-run --team-name main --resume "$RUN1" --model opencode-go/deepseek-v4.1-flash --team-parallel 1 --max-cost 0.2 | tee "$FAIL"
echo "exit=${PIPESTATUS[0]}"
test "$HEAD_BEFORE" = "$(git -C "$PROJ" rev-parse HEAD)"
grep "final-gate: fail" "$FAIL"
cat "$REPORT"
$DEUS --cwd "$PROJ" --board | grep "final gate failed"
```
Ожидание: exit 1; в stdout `final-gate: fail …` с `report=`; отчёт: `status:"failed"`,
упавшая проверка `readme`, `mergedCards.length === 2`, `range.from === "$BASE"`,
`range.to === "$HEAD_BEFORE"`, `commits` содержит внешний коммит; HEAD до/после resume
одинаков; `team.json` содержит `finalGate.status:"failed"`; `--board` (без
`--team-name` — он допустим только с `--team-add`/`--team-run`) печатает заметку на
обеих карточках. Повторить тот же resume: снова exit 1 и ещё одна заметка на каждой
карточке (нет «уже отчитано»).

### 3. Пустой прогон

```bash
EMPTY=$SMOKE/empty
mkdir -p "$EMPTY" && git -C "$EMPTY" init -q -b main
git -C "$EMPTY" config user.name deus-live && git -C "$EMPTY" config user.email deus@example.com
printf 'base\n' > "$EMPTY/readme.md"
cat > "$EMPTY/deus.json" <<'JSON'
{"model":"opencode-go/deepseek-v4.1-flash","maxCost":0.2,"checks":{"readme":"sh -c 'echo x >> \"$DEUS_GATE_LOG\"; test -f readme.md'"}}
JSON
git -C "$EMPTY" add -A && git -C "$EMPTY" commit -qm "smoke: empty"
export DEUS_GATE_LOG=$SMOKE/empty-gate.log
git -C "$EMPTY" status --porcelain    # ''
RUN0LOG=$SMOKE/empty-pass.log
$DEUS --cwd "$EMPTY" --team-run --team-name main --model opencode-go/deepseek-v4.1-flash --max-cost 0.2 | tee "$RUN0LOG"
echo "exit=${PIPESTATUS[0]}"
RUN0=$(sed -n 's/.* run=\(run-[0-9A-Za-z]*\).*/\1/p' "$RUN0LOG" | tail -1)
wc -l < "$DEUS_GATE_LOG"              # 1: только baseline-гейт
$DEUS --cwd "$EMPTY" --team-run --team-name main --resume "$RUN0" --model opencode-go/deepseek-v4.1-flash --max-cost 0.2 | tee -a "$RUN0LOG"
wc -l < "$DEUS_GATE_LOG"              # 2: по одному baseline-гейту на инвокацию
```
Ожидание: оба прогона exit 0; в stdout нет `final-gate:`; файла
`$EMPTY/.deus/runs/$RUN0/final-gate.json` нет; `team.json` содержит
`finalGate.status:"skipped"`; лог исполнений не растёт на выходе сверх одного
baseline-исполнения на инвокацию (наблюдаемая проверка «финальный гейт не запускался»).

### 4. Финальный прогон репозитория

`npm run typecheck` → 0; `npm test` → 0 (включая существующие post-merge тесты и
новые сценарии §2).

**Как?** Выполнить bootstrap и сценарии 1–4 буквально командами выше; после каждого
шага зафиксировать exit code (`echo "exit=${PIPESTATUS[0]}"`), stdout, `cat` отчёта,
`git rev-parse HEAD` до/после. Все команды `--team-run`/`--resume` содержат
`--model opencode-go/deepseek-v4.1-flash`; не убирать его при повторе resume —
иначе запустится модель живого агента `build`, а не проверяемая. Evidence — единый
redacted-лог `.context/live-smoke-step4.log` (без env, токенов и путей к секретам),
на него ссылается verification-отчёт фазы 4. Если сервис/модель недоступны —
остановиться и доложить факт, не подменять юнит-тестами и не поднимать бюджет молча.

**Допущения (нарушение = блокер карточки, не дефект плана):**

- сервис/модель доступны, цена `opencode-go/deepseek-v4.1-flash` известна
  (`src/v2/pricing.ts`), и запускается именно она: `--model` явно стоит в каждой
  команде сценариев 1–3, а `deus.json.model` на team-run пути не действует;
- агент реально вливает 2 карточки; `merged=0` и `skipped` вместо pass отличимы от
  дефекта кода по сводке и отсутствию отчёта;
- команды выполняются последовательно в одном shell из корня репозитория `deus`
  (`--team-parallel 1`);
- `.deus` скрыт из git-статуса (`.deus/.gitignore`), перед каждым прогоном дерево
  чистое.

**Зависимости и деградация.** Нужны C1–C5 и живой OpenCode-сервис. Недоступность
сервиса — блокер карточки, а не повод пометить готово. Внешний коммит и удаление
`.git` делаются только в scratch-репозитории.

**Как проверить?** Таблица выше — это и есть критерии: команды, ожидаемый exit code,
наличие/содержимое артефакта, идентичность HEAD, число исполнений проверок. Evidence —
лог `.context/live-smoke-step4.log` (durable), а не пересказ в чате.

**Откат:** удалить `/tmp/opencode/step4-live-*`; рабочий репозиторий не трогается.

---

## Покрытие критериев приёмки SPEC §8

| Критерий §8 | Где закрыт |
|---|---|
| Здоровая связка: pass в `TeamRunResult`, stdout, артефакт, exit 0 | C2 (юнит), C3 (отчёт/строка), C6.1 (живой) |
| Сломанная связка: fail, stdout со ссылкой, полный отчёт (проверки, карточки, диапазон), exit 1, HEAD не меняется | C2 (fail-тест), C3, C6.2 |
| Действия при провале: маркер прогона, заметки видны через `--board` и `humanNotes`; путь в промпт done-карточки не проверяется (SPEC §4.4(б), §10) | C4 (юнит: `humanMessages` + `humanNotes`), C6.2 (`--board` без `--team-name`) |
| Пустой прогон: проверки не исполняются, exit прежний, «pass» не заявлен | C2 (лог исполнений), C3 (нет файла), C6.3 (side-effect лог) |
| Resume: (а) с изменённым HEAD — те же правила; (б) без изменений — не запускается | C2 (оба теста), C6.2/6.3 |
| Маскировка baseline | C2 (masked-тест) |
| Регрессия пост-мерж гейта | C2 (не трогает `completeExternalTask`), C6.4 (`npm test` целиком) |
| Типы и тесты: `npm run typecheck`, `npm test`, сценарии §2 | все карточки, финально C6.4 |
| Документация: `invariants/team.md` (C18 с литералом «финальный гейт») + `src/v2/docs/team.md`, grep | C5 |
| Evidence: команды и вывод, не «должно работать» | C6 (durable `.context/live-smoke-step4.log`) |

## Точки для коммита (по команде пользователя, не карточки)

- После C4: рабочее поведение + юнит-тесты зелёные.
- После C5: доки синхронны.
- После C6: live-evidence получен.
Автоматических commit/push в плане нет.

## Риски и что с ними делать

- **Время:** гейт перегоняет проверки на каждом выходе и на resume (SPEC §9 принято).
  В этом репозитории `checks` — `npm test` + typecheck, поэтому live-проверки идут на
  scratch-проекте с дешёвой проверкой; в юнит-тестах — `ALWAYS_OK`.
- **Дубли заметок:** повторный failed-resume добавляет заметку снова; принято SPEC §9,
  не dedup'ить.
- **HEAD двигается во время гейта:** снимок HEAD берётся до гейта и перечитывается
  после; при несовпадении вердикт `skipped` `head moved during gate` (exit 2), отчёт
  не пишется, следующий resume проверит остаток. Отчёт честно показывает `to`
  снимка.
- **Процесс убит до выхода:** финальный гейт физически не может отработать (SPEC §9);
  покрытие — следующий `--resume`, как у прочих выходов команды. В плане это
  проверяют resume-сценарии C2/C6.2, отдельного кода нет.
- **Легаси-чекпоинт без baseline (`baselineHead`+`baselineGate`):** честный
  `skipped`, не «pass»; не пересчитывать baseline (это маскировало бы внешнюю
  поломку).
- **Существующие team-тесты станут медленнее:** везде добавится один финальный гейт;
  ослаблять ассерты нельзя, чинить только реальные несоответствия.

## Проверка самого плана

- Все критерии §8 отображены в таблице покрытия.
- У каждой карточки есть `Type`; у mechanical — `Files:`, у exploratory — нет.
- Зависимости линейны и ацикличны; C1 не требует поздних карточек.
- Каждая проверка — команда/состояние с ожидаемым результатом, без «на глаз».
- Live-проверки выделены в отдельную карточку и не подменяются юнит-тестами.
- Non-goals SPEC §5 не расширены: нет бисекции, иерархии, графа, параллельных change,
  отката мержей и правок пост-мерж гейта.
