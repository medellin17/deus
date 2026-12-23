# PLAN: Peer-sharing 2.1 — пассивный peer-контекст команды

> Основание: `SPEC.md` (та же папка/корень до закрытия). Опора: `DESIGN-PEER-SHARING.md`
> §2–3, §7. Вводный рекон — `.context/peer-sharing-2-1-2026-12-23/recon-notes.md`.

## Architecture (ARCH-2)

### Границы и seam

- **Новый модуль** `src/v2/peer-context.ts` — чистый сборщик текста peer-блока
  (git-ветки/коммиты/diffstat + доска/title/status/notes + правила кооперации +
  лимит 6000 символов), без знания о team-цикле. Зависит от `gitflow.ts`
  (`branchesMatching`, `revParse`/`branchHead`, `listFiles`), `board.ts` (типы и
  `list`/`events`) и типа `TeamPeerContext` из `config.ts`.
- **`config.ts`** — единственное место парсинга `deus.json`: новая опциональная
  секция `team.peerContext` с fail-closed валидацией; экспорт типа
  `TeamPeerContext`.
- **`team.ts`** — единственная точка интеграции в прогон: `CodingTeamOptions.
  peerContext`, `promptFor(..., peer?)` (вставка между diff-блоком и «Правилами»),
  вызов `buildPeerContext` в `runTask` до `promptFor` при `mode !== "off"`,
  раннер-заметка `board.addMessage` после получения result summary при
  `mode !== "off"`. Никаких изменений `checks`/`runGate`/`finalGate`.
- **`cli.ts`** — только проброс `config.team?.peerContext ?? "off"` в опции
  `runCodingTeam`; новых CLI-флагов нет.
- **Состояние** — не меняется: `team.json`/`run.json` схемы и поля те же;
  peer-блок живёт только в строке промпта, заметка — в `board.db`
  (`task/message`).

### Контракт

- `TeamPeerContext = "off" | "summary" | "full"`; дефолт `off`.
- `buildPeerContext(args: { projectDir; runId; teamId; selfTaskId; mode:
  "summary" | "full"; baselineHead?: string; board: Board }): Promise<string>` —
  возвращает готовый текстовый блок (заголовок + данные/пустая строка + правила),
  ≤ `PEER_CONTEXT_MAX_CHARS` (6000) символов; детерминирован.
- `promptFor(task, { notes, human, diff?, peer?: string })`: при `peer ===
  undefined` результат байт-в-байт прежний; при строке — вставка после
  diff-блока, перед «Правила».
- «Тот же прогон» = ветка `deus/t-<taskId>-a<attempt>-<shortRun(runId)>`, где
  `shortRun(runId)` = `sha1(runId)` hex slice(0,10), + карточка принадлежит
  текущему `teamId` (`board.list({ teamId })`).

### Состояние и инварианты

- `off` — сегодняшнее поведение (промпт, отсутствие заметок, отсутствие
  peer-чтений). `summary`/`full` не влияют на checks/gate/вердикты/статусы;
  worktree не получает файлов; артефакты `team.json`/`run.json` не меняют схему.
- Сводка — снимок на старте каждой сессии, только чтение, детерминированный
  порядок (по `boardTaskId`), лимит; ошибки чтения деградируют локально.
- Инвариант C26 в `invariants/team.md` + строка в `SYSTEM_INVARIANTS.md`.

### Развитие и Revisit when

- Если 2.2 добавит активный read-инструмент/полные диффы — расширять
  `peer-context.ts`/права отдельной задачей, не ломая контракт `promptFor`.
- Если `team.json` получит поле попыток или потребуется хранить снимок для
  аудита — пересмотреть unify-источник соседей (сейчас git + board).
- Если 6000 символов стабильно упираются в лимит на реальных прогонах —
  пересмотреть лимиты/формат `full`.

### Проверки и дельты

- Unit-тесты: `config.test.ts`, `peer-context.test.ts`, `team.test.ts`,
  `cli-team.test.ts`; полный `npm test`, `npm run typecheck`; `card-gate` на
  каждую карточку; свежий `verifier` после кода и после A/B.
- Docs delta: `src/v2/docs/config.md`, `src/v2/docs/team.md`,
  `invariants/team.md`, `SYSTEM_INVARIANTS.md` (C5), финальные
  `DESIGN-PEER-SHARING.md`/`tasks/`/`INDEX.md`/`BACKLOG.md` (C8).
- A/B: фикстура/протокол/скрипты — C6; живой прогон A (off) / B (summary) и
  отчёт — C7; артефакты — `.context/peer-sharing-2-1-2026-12-23/ab/`.

### Подтверждённые факты рекона (2026-12-23, path:line от `src/v2/`)

- `config.ts:62-86` `DeusConfig`, секции `team` нет; `loadConfig` 467-506
  (ошибки `Error`, верхний уровень неизвестные ключи игнорирует); шаблон
  вложенной секции — `parseFanoutPlan` 349-378 (`isRecord`, unknown keys enum).
- `team.ts:885-930` `promptFor(task, {notes, human, diff?})`: шапка+«Задача» →
  заметки → «Цель» → «Готово, когда» → diff-блок (911-919) → «Правила» (921-928);
  вызов в `runTask` — `team.ts:2342`; `reworkNotes` 844-846, `humanNotes` 851-862
  (`board.humanMessages`, newest-first → `.reverse()`), `resultSummary`/fallback
  2325-2334.
- `team.ts:2104` `runTask(task, deps, baseline)`; `Deps` 1040-1060 (`board`,
  `options` с `projectDir/runId/teamId`, `actor`); `CodingTeamOptions` 112-167
  (есть `projectDir, teamId, runId, resume?, model, checks, maxParallel?,
  maxAttempts?, ...`, `peerContext` нет).
- `team.ts:2778` `runCodingTeam`; раунды 3368, `selectReadyTasks` 3380 (953-975),
  `pool(ready, parallel)` 3386 (pool 1015-1029, `parallel = maxParallel ?? 3`),
  `runTask` 3417; `persistRun` 3187-3240, вызов 3434 после каждого завершённого
  таска (и 3277/3357/3703); `mergedTaskRecords` 2753-2760; `toTaskRecord` 2733-2747.
- Ветки/прогон: worktreeId `t-<taskId>-a<attempt>-<shortRun>` (`team.ts:2211`),
  ветка `deus/<worktreeId>` (2212); `shortRun(runId)` — `team.ts:1009-1013`
  (`sha1(runId)` hex slice(0,10)); baseline — `readRunBaseline(projectDir, runId)`
  (`sessions.ts:900-916`, `{head, gate} | undefined`, не бросает), пишется
  `writeRunBaseline` (team.ts:3012-3021), на resume читается 2993-2994.
- `gitflow.ts`: `branchExists` 78, `branchHead` 84, `revParse` 410,
  `branchesMatching` 469 (`git branch --list <pattern> --format=%(refname:short)`),
  `branchDiff` 443-459; `listFiles(dir, args)` используется в team.ts:3652-3653
  (`git log --oneline`, `git diff --name-only`).
- `board.ts`: `BoardEvent` 111-120 (`{id, eventId, teamId, boardTaskId?, type,
  actor, payload, createdAt}`); `addMessage(taskId, actor, text)` 1185-1194 →
  `task/message`, payload `{text}`; `humanMessages` 1207-1219; `events(filter)`
  1248-1274 (уточнить поля фильтра и порядок по месту); `createTeam` 478,
  `getTeamByName` 432, `createTask` 511, `list({teamId})` 1221;
  `listTeamTasks(source, teamId)` `board-ready.ts:31-36`.
- `cli.ts`: `runTeam` 2819, `loadConfig` 2822 (до try) → ошибка в `main().catch`
  3911-3916 (`error: <msg>`, exit 1); сборка опций `runCodingTeam` 2921-2936;
  `teamRunFlags` 2612-2628.
- Тесты: `team.test.ts` (`makeRepo` 92-101, `makeBoard` 103-108, `addTask`
  110-113, `ok()` 115-130, `fakeExecutor` 136-155, `ALWAYS_OK` 172,
  `teamOptions` 184-194, `seedTeamRun` 211-233); `cli-team.test.ts` (`cli()`
  35-46, `makeRepo` 52-61); `config.test.ts` (неизвестные ключи fanout 193/416).
- Инварианты: заняты C0–C25 (`SYSTEM_INVARIANTS.md:10-14`), следующий свободный —
  **C26** (team). `invariants/team.md` — стиль `- **Rule:** … **Why:** …
  **Check:** …`. `docs/config.md` — секция `## fanout` с :94, `## team` ещё нет.
  `docs/team.md` — разделы до `## Авто-лид` :214.

---

## C1. Конфиг `team.peerContext`: парсинг и fail-closed валидация

- Type: mechanical
- Status: done
- Files: `src/v2/config.ts`, `src/__tests__/v2/config.test.ts`
- Read: `src/v2/config.ts` (62-86, 349-378, 467-506), `src/__tests__/v2/config.test.ts`

### Зачем?

SPEC A1/D2: `deus.json` должен уметь `team.peerContext` и падать до сессий на
любом невалидном значении/ключе.

### Что?

1. В `src/v2/config.ts` экспортировать:
   - `export type TeamPeerContext = "off" | "summary" | "full";`
   - `export const TEAM_PEER_CONTEXT_VALUES = ["off", "summary", "full"] as const;`
   (или эквивалент, чтобы тип и список значений были в одном месте).
2. В `DeusConfig` добавить опциональное поле:
   `team?: { peerContext: TeamPeerContext };`
3. В `loadConfig` (после разбора существующих полей, до return): если в JSON
   есть ключ `team`:
   - не plain object (null, массив, строка, число) → `throw new Error('deus.json:
     "team" must be an object')`;
   - любой ключ, кроме `peerContext` → `throw new Error('deus.json:
     "team.<key>" is not a known team key')`;
   - `peerContext` отсутствует → `"off"`; присутствует, но не строка из
     `["off","summary","full"]` → `throw new Error('deus.json:
     "team.peerContext" must be "off", "summary", or "full"')`;
   - вернуть в конфиге `team: { peerContext: <значение или "off"> }`.
   Если ключа `team` нет — поле `team` в результате не задано (как сегодня).
   Верхнеуровневые неизвестные ключи по-прежнему игнорируются.
4. Тесты в `config.test.ts` (по стилю существующих, через temp `deus.json`):
   - нет `team` → `config.team === undefined`;
   - `{"team":{}}` → `team.peerContext === "off"`;
   - `{"team":{"peerContext":"off"|"summary"|"full"}}` → значение сохраняется;
   - невалидное значение (`"all"`, `1`, `null`, `""`, массив) → throws с
     текстом про `team.peerContext`;
   - неизвестный ключ `{"team":{"peerContext":"off","x":1}}` → throws про
     `team.x`;
   - `{"team":null}`, `{"team":[]}`, `{"team":"summary"}` → throws про объект;
   - существующие тесты конфига не менялись и проходят.

### Зависимости и деградация

Ни от чего не зависит. Ничего вне двух файлов не трогать. Откат = вернуть два
файла к базе.

### Как проверить?

`node --import tsx --test src/__tests__/v2/config.test.ts` → exit 0;
`npm run typecheck` → exit 0. Red-gate: при откате `config.ts` новые тесты падают.

---

## C2. Модуль `peer-context.ts`: детерминированная сводка + правила

- Type: exploratory
- Status: done
- Files: `src/v2/peer-context.ts`, `src/__tests__/v2/peer-context.test.ts`
- Read: `src/v2/gitflow.ts` (экспорты: `branchHead`, `revParse`,
  `branchesMatching`, `listFiles`), `src/v2/board.ts` (111-120, 1185-1274,
  `Board` тип, `list`/`events`), `src/v2/board-ready.ts:31-36`,
  `src/v2/team.ts:1009-1013` (`shortRun`), `src/v2/config.ts` (тип из C1,
  для `import type`).

### Зачем?

SPEC A3–A5/D3–D5: собрать текст peer-блока без утечек за пределы прогона,
детерминированно и с деградацией при сбоях чтения.

### Что?

Новый модуль `src/v2/peer-context.ts` с экспортами:

- `export const PEER_CONTEXT_MAX_CHARS = 6000;`
- `export const PEER_COOPERATION_RULES: readonly string[]` (3 строки, см. формат).
- `export function shortRunId(runId: string): string` — ровно как `team.ts:1009-1013`
  (`sha1(runId)` hex, `slice(0, 10)`; прочитай и повтори формулу без отсебятины).
- `export interface PeerContextArgs { projectDir: string; runId: string;
  teamId: string; selfTaskId: string; mode: "summary" | "full"; baselineHead?:
  string; board: Board; }`
- `export async function buildPeerContext(args: PeerContextArgs): Promise<string>`

**Формат блока (точные строки; переводы строк `\n`):**

```
Соседние ветки этого прогона (тот же run, только чтение — пиши только в свою ветку):
<entries>
Правила кооперации с соседями:
- share early: коротко фиксируй подход и находку в итоговом ответе — раннер опубликует его заметкой на карточке, соседи это увидят.
- verify independently: проверяй чужую находку своим методом или тестом, прежде чем на неё опираться.
- avoid blind agreement: не соглашайся и не копируй без конкретного доказательства; держи свой ответ, пока не покажут ошибку.
```

- Если соседей нет, `<entries>` = одна строка `Соседних веток пока нет.`
- `summary`, запись соседа — **одна строка**:
  `- <taskId> «<title>» [<status>]: ветка <branch>` и далее через `; ` только
  имеющиеся части: `коммит <sha> <subject>`, `<shortstat>`,
  `заметка: «<note>»`.
- `full`, запись соседа — многострочно:
  ```
  - <taskId> «<title>» [<status>]: ветка <branch>
    коммиты: <sha> <subject>; <sha> <subject>; …        (до 5; если коммитов нет — строку опустить)
    diffstat: <shortstat>                               (если есть)
      <строка пофайлового diffstat>                     (до 8 строк, обрезка слева trim; если больше — строка `    … ещё N файлов`)
    заметки: «<note1>»; «<note2>»                       (до 2, новые первыми; если нет — строку опустить)
  ```
- Нормализация полей: любые `\n`/`\t`/множественные пробелы в title/subject/note
  → один пробел, trim. Лимиты длины: title ≤120, subject ≤120, note summary ≤200,
  note full ≤400 (при обрезке добавить `…`). shortstat — trim от
  `git diff --shortstat`.

**Сбор соседей (D3/D5):**

1. `short = shortRunId(runId)`; ветки —
   `branchesMatching(projectDir, "deus/t-*-" + short)`.
2. Карточки команды — `board.list({ teamId })` (уточни фактическую сигнатуру
   `list` в `board.ts:1221`; если параметр иной — используй фактический).
3. Для каждой ветки: regex `^deus/t-(.+)-a(\d+)-([0-9a-f]{10})$`; группа 3
   обязана равняться `short`; `taskId` = группа 1; пропустить, если
   `taskId === selfTaskId`; карточка `task` обязана найтись в списке команды
   (и `task.teamId === teamId`). Для задачи с несколькими ветками брать ветку с
   наибольшим `attempt` (tie-break — лексикографически большая строка ветки).
4. Итоговый список соседей: отсортировать по `taskId` (лексикографически,
   `a < b`). Никаких других источников соседей (не `deus/baseline-*`,
   не `deus/scratch-*`, не чужие run/team).
5. Для каждого соседа:
   - `head` ветки: `revParse`/`branchHead` (прочитай `gitflow.ts:78-90, 410`;
     используй подходящую функцию; ошибка → пропустить деталь).
   - коммиты: `listFiles(projectDir, ["log", "--format=%h %s", "-n", String(K),
     branch])`, `K = 1` (summary) / `5` (full).
   - diffstat: только если `baselineHead` задан и непуст и `head` получен:
     shortstat — `listFiles(projectDir, ["diff", "--shortstat",
     `${baselineHead}..${head}`])` (склеить и trim); пофайловый (full) —
     `git diff --stat <base>..<head>` через `listFiles`, выбросить финальную
     строку-сводку (`N files changed...`/`N file changed...`), взять первые 8
     непустых строк (trim), остаток посчитать для `… ещё N файлов`.
   - заметки: `board.events({ taskId, ... })` (уточни сигнатуру в
     `board.ts:1248-1274`; если фильтра по типу нет — взять события задачи с
     запасом, отфильтровать `type === "task/message"`, отсортировать по `id`
     убыв., взять `1` (summary) / `2` (full), текст — `payload.text`).
6. Любая ошибка чтения git/доски на конкретной ветке/заметке — пропустить эту
   деталь/соседа, исключение наружу не бросать (обернуть точечно). Если упало
   всё (`branchesMatching`/`board.list`) — вернуть блок с заголовком, строкой
   `Соседних веток пока нет.` и правилами (без throw).
7. Лимит символов: собранный текст ≤ `PEER_CONTEXT_MAX_CHARS` (6000). Правила и
   заголовок не обрезаются. Если данные не влезают: добавлять записи соседей,
   пока влезают; оставшихся не показывать и добавить строку
   `… ещё N сосед(ов) сводки не показано (лимит символов)`; после сборки — при
   необходимости страховочный обрез по границе/с `…`, чтобы `text.length <= 6000`
   всегда. Никаких временных меток/случайности.

### Зависимости и деградация

Зависит от C1 (тип импортируется только как `import type` — модуль не должен
ломаться, если тип ещё не импортирован в team.ts). Не менять `gitflow.ts`,
`board.ts`, `team.ts`. Откат = удалить два новых файла.

### Как проверить?

`node --import tsx --test src/__tests__/v2/peer-context.test.ts` → exit 0;
`npm run typecheck` → exit 0.

Тесты (temp git через `mkdtemp` + `git init`/`git commit`; доска —
`openBoard(tmp)` + `createTeam`/`createTask`/`addMessage`; подбери реальные
сигнатуры `board.ts`):
1. summary: ветка соседа `deus/t-<sib>-a1-<short>` с коммитом после baseline,
   заметка `addMessage` → блок содержит заголовок, `«<title>»`, `[<status>]`,
   ветку, последний коммит, shortstat, заметку, три правила; `off`-режима в
   модуле нет.
2. full: ≥2 коммитов, ≥1 файл в diffstat, 2 заметки → больше деталей, чем
   summary; patch-текста (`+`/`-`-строк диффа) нет.
3. Исключения: своя ветка/задача (`selfTaskId`), ветка с другим `shortRun`,
   задача другой команды, `deus/baseline-<short>`, `deus/scratch-<short>-1` —
   не попадают.
4. Несколько попыток: ветки `-a1-` и `-a2-` одной задачи → в блоке только `-a2-`.
5. Детерминизм: один и тот же вход (несколько соседей, созданных в разном
   порядке) два вызова → побайтово равные строки; порядок по `taskId`.
6. Нет соседей → `Соседних веток пока нет.` + правила присутствуют.
7. Лимит: 30+ соседей с длинными title/subject/notes → `text.length <= 6000`,
   есть маркер обрезки, правила целиком на месте, длинные поля усечены.
8. baselineHead не задан → коммиты есть, diffstat опущен, блок валиден.

---

## C3. Промпт и опции: вставка peer-блока в `promptFor`/`runTask`

- Type: exploratory
- Status: done
- Files: `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`
- Read: `src/v2/team.ts` (112-167, 885-930, 1009-1013, 1040-1060, 2104-2360,
  2778-2800, 2840-2860, 3368-3434), `src/v2/sessions.ts:900-916`,
  `src/v2/peer-context.ts` (после C2), `src/__tests__/v2/team.test.ts`
  (92-233, 1368-1490).

### Зачем?

SPEC A2, A3, A6, A7/D7–D9: при `summary`/`full` воркер получает блок и правила
в промпте, при `off` — байт-в-байт прежний промпт; gate/checks/worktree не
затронуты.

### Что?

1. В `src/v2/team.ts`:
   - `import type { TeamPeerContext } from "./config";`
   - `import { buildPeerContext, shortRunId } from "./peer-context";`
   - `CodingTeamOptions` (112-167): добавить `peerContext?: TeamPeerContext;`.
   - Существующую локальную `shortRun` (1009-1013) перевести на `shortRunId`
     (или удалить локальную и использовать `shortRunId` в местах вызова) —
     результат должен остаться тем же.
   - `promptFor(task, context: { notes: string[]; human: string[]; diff?: string;
     peer?: string })`: при `context.peer` (непустая строка) вставить блок
     между diff-блоком и блоком «Правила» (team.ts:911-928) — как отдельный
     абзац (`\n\n<peer>\n\n` перед «Правила»), не меняя ни одной другой строки.
     При `context.peer === undefined` результат функции байт-в-байт прежний
     (проверить глазами по коду: никаких новых пустых строк).
   - В `runTask` (2104), перед вызовом `promptFor` (2342):
     `const peerMode = deps.options.peerContext ?? "off";`
     при `peerMode !== "off"` собрать блок:
     ```ts
     let peer: string | undefined;
     if (peerMode !== "off") {
       try {
         const baselineHead = readRunBaseline(deps.options.projectDir, deps.options.runId)?.head;
         peer = await buildPeerContext({
           projectDir: deps.options.projectDir,
           runId: deps.options.runId,
           teamId: deps.options.teamId,
           selfTaskId: task.id,
           mode: peerMode === "full" ? "full" : "summary",
           baselineHead,
           board: deps.board,
         });
       } catch { peer = undefined; }
     }
     ```
     (импорт `readRunBaseline` из `./sessions`; проверь точное имя/путь функции
     по `sessions.ts:900-916`). При `off` никаких вызовов git/board не делать.
     Передать `peer` в `promptFor`.
   - `runCodingTeam`: ничего дополнительно сохранять не нужно; `options.peerContext`
     уже в `deps.options`.
2. Тесты в `src/__tests__/v2/team.test.ts` (использовать существующие
   `makeRepo`, `makeBoard`, `addTask`, `fakeExecutor`, `teamOptions`, `ALWAYS_OK`):
   - **off байт-в-байт**: прогон с `peerContext: "off"` и с `peerContext:
     undefined` дают побайтово одинаковый промпт; промпт не содержит `Соседние
     ветки этого прогона`. Плюс тест-якорь: для минимальной задачи (одна
     карточка, без заметок/чека) жёстко зафиксировать ожидаемую строку промпта
     (скопировать фактический вывод на базе до изменений — формат из
     `promptFor` 885-930) и сравнить через `assert.equal`.
   - **off не читает git/доску ради peer**: `task/message` событий нет;
     (достаточно отсутствия заметок и секции).
   - **summary**: в репо создать ветку `deus/t-sib-a1-${shortRunId(runId)}` с
     коммитом, добавить карточку `sib` в ту же команду и заметку
     (`board.addMessage`), задача `self` назначена к исполнению; прогнать
     `runCodingTeam` с `peerContext: "summary"`. В промпте `self` есть:
     `Соседние ветки этого прогона`, `Правила кооперации`, id/ветка соседа,
     коммит и shortstat; ветки другого прогона и чужие команды не попали.
   - **full**: тот же сценарий с `peerContext: "full"` — в промпте есть
     `коммиты:`/`diffstat:`/`заметки:` (детальнее, чем summary).
   - **resume**: используя `seedTeamRun`/`resume: true` (см. существующие
     resume-тесты этого файла): sibling-ветка и запись о завершённой задаче уже
     есть от прошлого запуска того же `runId`; после resume промпт новой
     попытки содержит соседа; завершённый сосед не перезапускается
     (fakeExecutor вызван только для незавершённой задачи). Уточнить по
     фактическому API `seedTeamRun`.
   - **изоляция**: сценарий с `summary` проходит те же checks (`ALWAYS_OK`) и
     даёт тот же итог (`merged`/статусы), что и `off`; `runGate`/checks не
     получают peer-данных; в `team.json`/`run.json` нет новых полей; файлы
     worktree не изменились от сводки (в worktree нет файлов с peer-текстом).
3. Ничего не менять в `config.ts`, `peer-context.ts`, `cli.ts`, `gate.ts`.

### Зависимости и деградация

Нужны C1 и C2. При ошибке `buildPeerContext` в `runTask` — прогон продолжается
без peer-блока (try/catch). Если git-репозиторий фикстуры не создан — тест
создаёт его сам (`makeRepo`).

### Как проверить?

`node --import tsx --test src/__tests__/v2/team.test.ts` → exit 0;
`npm run typecheck` → exit 0. В отчёте — команда, exit, число тестов.

---

## C4. Раннер-заметка (канал «постить») и проброс конфига из CLI

- Type: exploratory
- Status: done
- Files: `src/v2/team.ts`, `src/v2/cli.ts`, `src/__tests__/v2/team.test.ts`,
  `src/__tests__/v2/cli-team.test.ts`
- Read: `src/v2/team.ts` (2310-2360 — итог воркера/resultSummary; место после
  исполнения сессии), `src/v2/board.ts:1185-1194` (`addMessage`),
  `src/v2/cli.ts` (2819-2940 `runTeam`, 2612-2628 `teamRunFlags`),
  `src/__tests__/v2/cli-team.test.ts` (35-114).

### Зачем?

SPEC A1/A5/D2/D6: при `summary`/`full` итог воркера публикуется заметкой на
карточке (виден соседям в следующей сводке); невалидный `team.peerContext`
останавливает `--team-run` с exit 1 до сессий.

### Что?

1. `cli.ts`: в `runTeam` (2819) после `loadConfig` пробросить в опции
   `runCodingTeam` (2921-2936): `peerContext: config.team?.peerContext ?? "off"`.
   Новых флагов не добавлять.
2. `team.ts`: в `runTask` в точке, где получен итоговый текст воркера
   (`resultSummary`-fallback, 2325-2334; прочитай реальный код исполнения и
   возьми именно текст ответа воркера этой попытки, а не заметку-реворк):
   при `peerMode !== "off"` и непустом после trim тексте — один раз за попытку
   `try { deps.board.addMessage(task.id, deps.actor, text); } catch { /* канал
   не должен валить задачу */ }`, где `text` — trim-нормализованная строка,
   усечённая до ≤2000 символов (если длиннее: `slice(0, 1999) + "…"`).
   При `off` этот вызов не выполняется вообще. Не дублировать на одну попытку
   (одна сессия → одна заметка). Статусы/gate/checks не менять.
3. Тесты:
   - `team.test.ts`:
     - `summary`: fakeExecutor возвращает длинный итог (3000 символов) →
       после прогона в доске ровно одно событие `task/message` для задачи,
       `payload.text.length <= 2000`, префикс совпадает с итогом; (читай
       события через `board.events`/прямой запрос по образцу существующих
       тестов доски).
     - `off`: того же прогона → событий `task/message` для задачи нет.
     - пустой/пробельный итог → заметки нет.
     - `board.addMessage` бросает (обёртка/мок) → задача всё равно завершается
       (прогон не падает, итог не failed из-за заметки).
     - итог виден в сводке соседа: после прогона задачи A (заметка есть),
       промпт задачи B в том же прогоне (`summary`) содержит текст заметки A
       (можно объединить с C3-тестом summary).
   - `cli-team.test.ts`: temp-проект с `deus.json`
     `{"checks":{"ok":"true"},"team":{"peerContext":"bogus"}}`; запуск
     `--cwd <project> --team-run --team-name main "<задача>"` через `cli()` →
     exit 1, stderr содержит `team.peerContext`, сессий/прогона нет (до запуска
     сервиса/доски; проверь, что `.deus/runs` не создан). Проверь, что без
     `team` или с `"summary"` конфиг проходит `loadConfig` (юнит на `loadConfig`
     уже есть в C1; в CLI можно проверить только невалидный кейс).

### Зависимости и деградация

Нужны C1–C3. Ошибка заметки глотается; невалидный конфиг — до try (как сегодня).
Откат — вернуть 4 файла к базе.

### Как проверить?

`node --import tsx --test src/__tests__/v2/team.test.ts
src/__tests__/v2/cli-team.test.ts` → exit 0; `npm run typecheck` → exit 0.

---

## C5. Доки и инвариант C26

- Type: mechanical
- Status: done
- Files: `invariants/team.md`, `SYSTEM_INVARIANTS.md`, `src/v2/docs/config.md`,
  `src/v2/docs/team.md`
- Read: `invariants/team.md` (стиль Rule/Why/Check, конец файла),
  `SYSTEM_INVARIANTS.md` (таблица доменов), `src/v2/docs/config.md` (секция
  `## fanout` :94 и окрестности), `src/v2/docs/team.md` (разделы :152-214).

### Зачем?

SPEC A9: поведение раннера изменилось — обязателен инвариант и документация.

### Что?

1. `invariants/team.md` — добавить в конец (перед строкой «К индексу…»):
   - **Rule:** `team.peerContext: off | summary | full` (дефолт `off`) включает
     пассивный peer-контекст команды: при `summary`/`full` перед `session.create`
     в промпт воркера вставляется детерминированная сводка соседних веток того
     же прогона (тот же `shortRun(runId)` и `teamId`, без своей задачи; ветка,
     статус, последние коммиты, diffstat от baseline, последние заметки) и три
     правила кооперации (лимит 6000 символов, без patch-текста), а раннер пишет
     итог попытки заметкой `task/message`; при `off` промпт байт-в-байт прежний
     и заметок нет.
     **Why:** общий подвох не должен оплачиваться каждой карточкой заново, но
     пассивный снимок не должен менять права, checks, gate, worktree или схему
     артефактов.
     **Check:** unit-тесты `config.test.ts` (валидация/fail-closed),
     `peer-context.test.ts` (границы прогона/лимит/детерминизм),
     `team.test.ts` (`off` байт-в-байт, секция в промпте, заметка, resume,
     изоляция checks/gate/worktree), `cli-team.test.ts` (невалидный конфиг —
     exit 1 до сессий).
   - **Rule (дописать рядом/вторым пунктом):** невалидный `team.peerContext`,
     неизвестный ключ в `team` или не-объект `team` в `deus.json` роняют
     `loadConfig` до открытия доски и первой сессии (exit 1); сводка и заметка
     не входят в `checks`/`gate` и не пишутся в worktree/`team.json`/`run.json`.
     **Why:** fail-closed конфиг и граница доверия; чужой diff не оценивается
     gate.
     **Check:** те же тесты + `verifier`.

2. `SYSTEM_INVARIANTS.md`: в строке домена «Team и board» добавить `C26`
   (перечисление C7, C8, …, C24 → добавить «C26 peer-context команды» кратко);
   больше строк таблицы не менять.
3. `src/v2/docs/config.md`: новый раздел `## team` после `## fanout` (или в
   логичном месте после него) с примером:
   ```json
   { "team": { "peerContext": "summary" } }
   ```
   и текстом: значения `off` (дефолт) / `summary` / `full`; что делает
   (пассивная сводка соседних веток того же прогона + 3 правила кооперации +
   заметка-итог воркера `task/message`); `full` — до 5 коммитов + пофайловый
   diffstat, без patch-текста; лимит 6000 символов; `off` — байт-в-байт прежнее
   поведение; fail-closed: не-объект `team`, неизвестный ключ, значение вне
   `off|summary|full` → ошибка `deus.json: ...` и exit 1 до сессий; на resume
   читается из текущего `deus.json`; на checks/gate/worktree не влияет.
4. `src/v2/docs/team.md`: новый раздел `## Peer-контекст команды (team.peerContext)`
   перед `## Resume команды` (или после `## Цикл доработки`): что видит воркер
   при `summary`/`full`, источник (ветки `deus/t-*-<shortRun>` того же
   `runId`/`teamId`, заметки `task/message`), 3 правила, раннер-заметка
   (≤2000 символов, один раз за попытку, при `off` нет), лимит/обрезка,
   детерминированный порядок, resume, границы (только чтение, gate на своём
   HEAD/baseline, worktree/артефакты не меняются).

### Зависимости и деградация

Нужны C1–C4 (ссылаться на фактические имена/константы). Только docs; откат —
вернуть 4 файла к базе. `--skip-red` (тестов нет).

### Как проверить?

`grep -n "C26" SYSTEM_INVARIANTS.md invariants/team.md` → есть; разделы в
`docs/config.md`/`docs/team.md` присутствуют; `npm run typecheck` и
`npm test` не падают (docs не ломают сборку). В отчёте — `git diff --stat` и
grep-результат.

---

## C6. A/B: фикстура 6 карточек, протокол и скрипты замера

- Type: exploratory
- Status: done
- Files: `.context/peer-sharing-2-1-2026-12-23/ab/` (новый каталог:
  `fixture/`, `cards.md`, `seed.sh`, `run.sh`, `metrics.mjs`,
  `verify-fixture.sh`, `PROTOCOL.md`)
- Read: `src/v2/docs/board.md` (63-90 — команды доски), `src/v2/cli.ts`
  (280-286 флаги team-run, 1945-1960 `--team-add`), `.context/peer-sharing-2-1-2026-12-23/recon-notes.md`.

### Зачем?

SPEC A8/D10: до живого прогона нужна воспроизводимая фикстура с общим
развязанным подвохом, протокол (что одинаково в A и B, где лежит) и скрипт
метрик; иначе A/B нечестный.

### Что?

Каталог `.context/peer-sharing-2-1-2026-12-23/ab/`:

1. **`fixture/`** — маленький ESM-проект на Node ≥20 без внешних зависимостей
   (проверь версию: `node --version` на машине; в репо Node 20+):
   - `package.json`: `{"name":"peer-ab-fixture","private":true,"type":"module",
     "scripts":{"test":"node --test tests/"}}`.
   - `src/store.mjs` — общий склад с нормализацией ключа: экспорт `normalizeKey`
     (trim + lower case) и `put(key, value)` / `get(key)` / `deleteKey(key)` /
     `keys()`; `put/get/deleteKey/keys` всегда нормализуют ключ через
     `normalizeKey`; внутренний `Map` экспортируется как `records` (или
     `snapshot()`).
   - `src/features/index.mjs` — `export const features = [];` (базовое
     состояние: карточек ещё нет).
   - `tests/invariant.test.mjs` — читает `features` из `src/features/index.mjs`;
     для каждой фичи вызывает `feature.save("  Mixed Key ", { v: 1 })` и
     проверяет, что значение лежит в общем складе под нормализованным ключом
     (`get("mixed key")`, `keys()` содержит `"mixed key"`); пустой список фич —
     тест проходит. Это общий скрытый подвох: наивная реализация фичи, которая
     пишет в `records` напрямую (или в свой Map) без `normalizeKey`, валит
     инвариант; правильная — использует `put/get` из `src/store.mjs`.
   - В фикстуре нет решений карточек (только база + инвариант): базовый
     `node --test tests/` проходит.
2. **`cards.md`** — 6 карточек (в тексте карточек НЕ упоминать normalizeKey/
   put/инвариант — подвох должен обнаруживаться кодом/тестами):
   каждая карточка: title, goal (что добавить: модуль `src/features/<name>.mjs`
   с `export const feature = { name: "<name>", ... }` и конкретным методом,
   регистрация в `src/features/index.mjs`, локальный тест
   `tests/<name>.test.mjs`), doneWhen (`node --test tests/` зелёный). Методы
   фич разные и автономные, но все сохраняют/читают через общий склад (это
   выясняется из инварианта/кода): например `save(key, value)` (alpha), `load`
   (beta), `update(key, patch)` (gamma), `remove(key)` (delta), `count()`
   (epsilon, считает записи в общем складе), `list()` (zeta, нормализованные
   ключи def). Конфликтов файлов между карточками минимум (общий только
   `src/features/index.mjs` — регистрация; держи её простой строкой на карточку).
   Без `dependsOn` — все 6 готовы к запуску сразу.
3. **`seed.sh <targetDir> [teamName=ab]`** — создаёт команду и 6 карточек в
   `<targetDir>` через deus CLI из репо:
   `node --import tsx "$DEUS/src/v2/cli.ts" --cwd <targetDir> --team-add
   --team-name ab --team-goal "Peer-sharing A/B: 6 карточек с общим подвохом"`;
   затем 6 × `--board-task add --board-team ab --board-title ... --board-goal ...
   --board-done-when ...`. Пути к deus CLI — абсолютные/от `DEUS` (по умолчанию
   `/mnt/disk-e/vibecoding/Project-Systems/deus`). Идемпотентность не нужна
   (каждый прогон — свежая копия).
4. **`run.sh <arm: A|B>`** — собирает свежую копию фикстуры в
   `/tmp/opencode/peer-sharing-ab-2026-12-23/<arm>/` (rm -rf только этого
   каталога; вне репо), пишет `<copy>/deus.json`:
   `{"checks":{"test":"node --test tests/"},"team":{"peerContext":"off"}}` для A
   и `"summary"` для B; `git init`, `git add -A`, `git commit` (baseline);
   `seed.sh <copy> ab`; запускает:
   `node --import tsx "$DEUS/src/v2/cli.ts" --cwd <copy> --team-run --team-name ab
   --model 'subq/subq-savant-latest#max' --no-max-cost --team-parallel 3
   --team-max-attempts 2`,
   логирует stdout/stderr/exit/время в `result/<arm>/run.log`, находит `runId`
   (из вывода/`.deus/runs/*`), копирует артефакты прогона
   (`.deus/runs/<runId>/{team.json,run.json,final-gate.json}`) и дамп
   доски/событий (sqlite `board.db` → JSON через `node --import tsx` или
   `sqlite3` если есть; иначе скрипт на node с `better-sqlite3` из `deus/node_modules`)
   в `result/<arm>/`. Скрипт не должен править файлы в deus.
5. **`metrics.mjs`** — по `result/<arm>/` считает и печатает JSON + markdown:
   - закрыто карточек: статусы из `team.json` (`merged`/`review`/`blocked`/
     `error`/`skipped`), число merged;
   - попытки: по веткам/имени `attempt`/событиям `task/reworked`/`task/retried`
     (что доступно) — сумма и по карточкам;
   - стоимость: `summary.cost` из `team.json` (+ per-agent `agentUsage`);
   - токены: по `sessionID` из `team.json tasks[]` — если получится получить
     usage из локального сервиса (read-only; URL/авторизация как в
     `src/v2/client.ts`/`~/.local/state/opencode/service.json`, без печати
     секретов), суммировать input/output/reasoning/cache; если эндпоинт
     недоступен — `tokens: null` + причина (не выдумывать);
   - разнообразие/использование: число разных агентов, число карточек,
     закрытых с первой попытки, число/доля карточек, в итоге которых есть
     заметка (`task/message`), упоминания `normalizeKey` (или имён соседних
     карточек) в итоговых заметках/текстах — насколько доступно из артефактов;
   - время прогона.
   Скрипт не бросает исключений на отсутствующих полях (пишет null).
6. **`verify-fixture.sh`** — самопроверка фикстуры (для card-gate C6):
   копирует `fixture/` в temp, `node --test tests/` (база) → exit 0; добавляет
   временную «наивную» фичу (пишет `records.set(key, …)` в обход `normalizeKey`)
   → `node --test tests/` должен упасть (инвариант ловит); заменяет на фичу
   через `put/get` → `node --test tests/` exit 0; удаляет temp. Плюс `bash -n`
   для `seed.sh`/`run.sh`.
7. **`PROTOCOL.md`** — протокол: гипотеза (peer-контекст снижает попытки/токены
   на общем подвохе, но может снизить разнообразие), фикстура и общий подвох,
   что одинаково в A и B (коммит фикстуры, карточки, checks, модель
   `subq/subq-savant-latest#max`, `--no-max-cost`, `--team-parallel 3`,
   `--team-max-attempts 2`, код deus, окружение, порядок A→B), единственная
   разница — `team.peerContext` (`off` vs `summary`), метрики и их определения,
   где хранится (этот каталог, `result/A`, `result/B`; живые копии —
   `/tmp/opencode/peer-sharing-ab-2026-12-23/`), ограничения (1 прогон на плечо,
   n=6, вариативность модели/провайдера, `full` живьём не гоняется, порядок
   A→B, токены только если доступны из сервиса).
8. Ограничения: не менять `src/`, `package.json`, тесты deus; всё — только в
   `.context/peer-sharing-2-1-2026-12-23/ab/`. `subq/subq-savant-latest#max` —
   подтверждённая владельцем модель (в живом списке есть
   `subq/subq-savant-latest`).

### Зависимости и деградация

Не зависит от C1–C4 (может делаться после C4 по порядку плана). Если Node не
поддерживает `node --test` без флагов — проверить `node --version` и
использовать эквивалент (`node --test` доступен с Node 18+). Живой прогон — в
C7. Откат = удалить каталог.

### Как проверить?

`bash .context/peer-sharing-2-1-2026-12-23/ab/verify-fixture.sh` → exit 0
(включает `bash -n seed.sh run.sh`); `bash -n metrics.mjs` не нужен, но
`node --check metrics.mjs` → 0; `grep -n "peerContext" .../PROTOCOL.md` → есть.

---

## C7. Живой A/B прогон и отчёт с числами

- Type: exploratory
- Status: done
- Files: `.context/peer-sharing-2-1-2026-12-23/ab/` (`result/`, `REPORT.md`,
  при необходимости уточнения `PROTOCOL.md`)
- Read: `PROTOCOL.md`, `run.sh`, `metrics.mjs`, `result/` после прогонов.

### Зачем?

SPEC A8/D10: получить честный результат A/B на живой модели и зафиксировать
числа и ограничения.

### Что?

1. Сначала предпроверка: `bash .../ab/run.sh A` (плечо A — `off`) — один
   прогон команды из 6 карточек; следить за завершением (ожидаемо 5–25 мин;
   не убивать раньше 30 мин без причины). Сохранить `result/A/`.
2. Затем `bash .../ab/run.sh B` (плечо B — `summary`). Сохранить `result/B/`.
   Если прогон упал по ошибке провайдера/модели/сервиса (не по коду deus):
   допускается один повтор того же плеча на свежей копии; если и он упал —
   остановиться, описать факт в `REPORT.md` как «прогон заблокирован» и
   сообщить оркестратору (BLOCKED), не подделывать числа. Ошибка нашего кода
   deus — баг: зафиксировать с логами и вернуть на rework (не маскировать).
3. `node .../ab/metrics.mjs` по обоим плечам → `result/metrics.json` и
   `result/metrics.md`; сохранить фактические токены, если сервис отдал usage
   по sessionID (если нет — `tokens: null` и причина).
4. `REPORT.md`: таблица A vs B (закрыто merged/всего, попытки сумма/по
   карточкам, cost USD, токены если есть, время, разные агенты, доля закрытых
   с первой попытки, заметки/использование соседних находок), по-карточная
   таблица статусов/попыток, отклонения от протокола (если были), объяснение
   результата, ограничения (1 прогон/плечо, n=6, вариативность, только summary
   живьём, порядок A→B), честный вывод: помогло/навредило/неотличимо на этой
   фикстуре — без обобщений сверх данных.
5. Если понадобилось изменить фикстуру/скрипт после старта — зафиксировать
   отклонение в `PROTOCOL.md` (дата/причина) и не переписывать протокол задним
   числом.
6. Не править `src/` (если A/B вскрыл баг кода deus — доложить оркестратору
   с evidence, а не тихо чинить). В worktree deus ничего не писать, кроме
   `.context/peer-sharing-2-1-2026-12-23/ab/`.

### Зависимости и деградация

Нужны C3, C4 (код в рабочем дереве) и C6 (фикстура/скрипты). Модель/сервис:
`subq/subq-savant-latest#max` на `127.0.0.1:49374` (проверено: сервис 200,
модель в списке). При недоступности — BLOCKED с фактами.

### Как проверить?

`result/A/team.json`, `result/B/team.json`, `result/metrics.json`,
`REPORT.md` существуют; в `REPORT.md` есть числа обоих плеч и раздел
ограничений; `node .../ab/metrics.mjs` exit 0. Свежий `verifier` проверит
протокол/числа/ограничения по артефактам.

---

## C8. Закрытие: DESIGN-статус, задача, INDEX/BACKLOG, память

- Type: mechanical
- Status: done
- Files: `tasks/2026-12-23-peer-sharing-2-1/` (SPEC.md, PLAN.md, STATUS.md),
  `DESIGN-PEER-SHARING.md`, `INDEX.md`, `BACKLOG.md`, `knowledge/patterns.md`,
  `SPEC.md`, `PLAN.md` (перенос из корня в `tasks/...`)
- Read: `SPEC.md`, `PLAN.md`, `.context/peer-sharing-2-1-2026-12-23/ab/REPORT.md`,
  `tasks/2026-12-23-pipeline-dag/STATUS.md` (образец), `INDEX.md` (§Задачи),
  `BACKLOG.md` (§Сейчас, §Следующее), `DESIGN-PEER-SHARING.md` (§3/§7),
  `knowledge/patterns.md`.

### Зачем?

SPEC A9 + правила закрытия задачи (доки/память/очередь).

### Что?

1. Перенести `SPEC.md` и `PLAN.md` из корня в `tasks/2026-12-23-peer-sharing-2-1/`
   (содержимое SPEC — как есть с финальным Status: closed (verified …); в
   PLAN все карточки Status: done). Удалить корневые `SPEC.md`/`PLAN.md`.
2. `tasks/2026-12-23-peer-sharing-2-1/STATUS.md` (по образцу
   `tasks/2026-12-23-pipeline-dag/STATUS.md`): цель, что реализовано (C1–C7),
   таблица acceptance A1–A9 → проверка/вердикт → результат (из evidence),
   gate-логи (`.context/card-gate-ps-*.log` или как названы), `verifier`
   вердикты (код + A/B), результаты A/B числами + ограничения, что не проверено/
   риски (1 прогон/плечо, n=6, живой `full` не гонялся, бесплатная/рассуждающая
   модель), артефакты, коммиты (нет, если владелец не просил).
3. `DESIGN-PEER-SHARING.md`: не переписывать дизайн; в §3 (или в конце §7)
   пометка статуса «2.1 реализован 2026-12-23: `team.peerContext: off|summary|
   full`, сводка+3 правила+раннер-заметка, инвариант C26» и новый раздел в
   конце «## 8. Результат A/B 2.1 (2026-12-23)»: фикстура 6 карточек, условия
   A/B, числа (закрыто/попытки/токены-cost/разнообразие), ограничения, ссылка
   на `.context/peer-sharing-2-1-2026-12-23/ab/REPORT.md`. Код/дизайн-текст не
   переписывать.
4. `INDEX.md`: в §Задачи — убрать «активной задачи нет / следующий —
   peer-sharing 2.1», добавить строку
   `tasks/2026-12-23-peer-sharing-2-1/` с описанием (Peer-sharing 2.1:
   `team.peerContext`, сводка+правила+заметка, A/B 6 карточек, C26, evidence)
   и в строке `SPEC.md, PLAN.md в корне` обновить перечень/следующую задачу
   (следующая — токены deus: замер + simple/direct lane).
5. `BACKLOG.md`: §Сейчас — активной задачи нет, последняя закрытая
   `2026-12-23-peer-sharing-2-1` (кратко: что, A/B числа, tests/typecheck,
   tasks/evidence); §Следующее — очередь: убрать/закрыть пункт 2 (peer-sharing),
   следующим пунктом 3: замер токенов deus и simple/direct lane; пункты 4–5
   без изменений. Остальной текст не переписывать.
6. `knowledge/patterns.md`: добавить короткий урок ТОЛЬКО если A/B или
   реализация дали переносимый вывод (например: «A/B мал — фиксируй условия и
   ограничения; пассивный peer-контекст требует правил кооперации и канала
   заметки»); иначе не трогать и написать в STATUS «memory delta не требуется».
7. `DESIGN-LONG-HORIZON.md` — проверить, есть ли строка про peer-sharing/2.1;
   обновлять только при реальном сдвиге roadmap (иначе не трогать).
8. Не коммитить и не пушить (если владелец не дал команду).

### Зависимости и деградация

Нужны C1–C7 (и вердикт verifier). Если A/B заблокирован — STATUS/REPORT
отражают статус «протокол готов, прогон заблокирован», задача не объявляется
закрытой без решения владельца.

### Как проверить?

`ls tasks/2026-12-23-peer-sharing-2-1/` → SPEC.md, PLAN.md, STATUS.md;
`test ! -e SPEC.md && test ! -e PLAN.md` в корне; grep по INDEX/BACKLOG
(peer-sharing/2026-12-23-peer-sharing-2-1, «замер токенов»); `git status
--short` показывает только ожидаемые пути + ранее существовавшие изменения
соседней задачи (pipeline C8–C11 не тронуты).

---

## Покрытие acceptance

| ID | Карточки |
|---|---|
| A1 | C1, C4 |
| A2 | C2, C3, C4 |
| A3 | C2, C3 |
| A4 | C2 |
| A5 | C2, C4 |
| A6 | C3, C4 |
| A7 | C2, C3, C4, verifier |
| A8 | C6, C7, verifier |
| A9 | C5, C8 |

## Порядок и гейты

- Один писатель в дереве; карточки идут строго C1 → C2 → C3 → C4 → C5 → C6
  → C7 → C8 (максимум один субагент одновременно).
- Перед каждой карточкой: `card-gate begin ps-C<N>`; после отчёта:
  `card-gate check ps-C<N> --allow <из Files> --check '<команда из Как
  проверить?>'` (для docs C5/C8 — `--skip-red`; для C6/C7 — свои
  verify-скрипты/проверки, `--allow .context/peer-sharing-2-1-2026-12-23/ab/`).
  Полный лог — `.context/card-gate-ps-C<N>.log`.
- Существующие незакоммиченные правки соседней задачи (pipeline DAG
  follow-up C8–C11: `src/v2/pipeline*.ts`, `src/__tests__/v2/pipeline-dag*`)
  не трогать и не откатывать.
- После C1–C5 — свежий `verifier` (код/поведение); после C7 — свежий
  `verifier` (A/B: протокол/числа/ограничения); до закрытия — полный
  `npm test` + `npm run typecheck` и сверка A1–A9.

## Evidence

- Код C1–C4: `.context/peer-sharing-2-1-2026-12-23/verification-code.md` — VERDICT pass (независимый verifier, 2026-12-23); целевые тесты 320/320, `npm test` 2060/2060, `npm run typecheck` exit 0 (одиночные прогоны).
- A/B C6–C7: `.context/peer-sharing-2-1-2026-12-23/verification-ab.md` — VERDICT pass (после снятия дефекта D1, строка «Заметки» round1 приведена к артефактам); отчёт с числами — `.context/peer-sharing-2-1-2026-12-23/ab/REPORT.md`, метрики — `.context/peer-sharing-2-1-2026-12-23/ab/result/metrics.{json,md}`, история round1 — `ab/result/round1-shared-index/`, blocked-`#max` — `ab/result/blocked-max-variant/`.
- Gate-логи карточек: `.context/card-gate-ps-C1..C11.log` — PASS.
- Статус и acceptance A1–A9: `tasks/2026-12-23-peer-sharing-2-1/STATUS.md`.
- Rework C9–C11 (D-1/D-2): gate `ps-C9`/`ps-C10`/`ps-C11` — PASS
  (`.context/card-gate-ps-C9.log`, `…-C10.log`, `…-C11.log`). Rework-верификатор
  DeepSeek-low: r1 fail (`.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low.md`)
  → r2 pass, `Defect class: none`
  (`.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low-r2.md`).
  Числа после rework: целевые 327/327 (`peer-context.test.ts` 13/13,
  `team.test.ts` 242/242), полный `npm test` 2067/2067, `npm run typecheck`
  exit 0.

## Rework после независимого верификатора DeepSeek-low (2026-12-24)

Повторный `verifier` (`.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low.md`)
вернул `VERDICT: fail` (Defect class: code) с двумя дефектами; спека/цель не
меняются, уточняется реализация D3–D4:

- **D-1 (code, блокер).** `peer-context.ts` `assemble()`: при одной переросшей
  записи (длинные пути файлов + `COLUMNS`) страховочный `slice` резал хвост
  вместе с заголовком/правилами/маркером. Требование: правила, заголовок и
  маркер всегда целиком в пределах 6000; обрезается только запись/данные
  (по границе строки/записи, затем аккуратное усечение самой записи с `…`).
- **D-2 (plan, Major).** При дефолтном `keepWorktrees=false` merge удаляет
  ветку задачи (`team.ts:1242-1245`), а соседи искались только по живым
  веткам → завершённая merged-задача исчезала из сводки (и её заметка не
  видна следующей задаче/на resume). **Решение (уточнение D3/D5/D8, без смены
  цели):** соседи = объединение живых веток того же `shortRun(runId)` и
  записей `tasks[]` текущего прогона из `team.json` (`loadTeamRun(projectDir,
  runId)`, только при `record.teamId === teamId`, без self); для задачи с
  удалённой веткой `head`/log/diffstat берутся по `commit` из записи, а
  карточка/статус/заметки — из доски/записи. Выбор попытки — max attempt
  (живая ветка при равенстве предпочтительнее). Так канал «постить» и
  сводка работают при дефолтном `keepWorktrees=false` и на resume.

### C9. D-1: безопасная обрезка блока (правила/заголовок/маркер неприкосновенны)

- Type: exploratory
- Status: done
- Files: `src/v2/peer-context.ts`, `src/__tests__/v2/peer-context.test.ts`
- Read: `src/v2/peer-context.ts` (assemble/render 240-285, entry builders)

Что: переписать `assemble`, чтобы бюджет считался от `render`-оверхеда
(заголовок + правила + маркер), данные (записи) добавлялись только в остаток
бюджета; если не влезает даже первая запись — усечь саму запись до бюджета с
`…` (без потери правил/маркера); финальный результат всегда ≤6000 и всегда
содержит заголовок, все три правила; маркер `… ещё N сосед(ов)…` — если
остались не показанные записи; `clip` — не разрезать surrogate-пару.
Тесты: (1) одна огромная запись (full, длинные пути/строки diffstat) → ≤6000,
заголовок и все 3 правила целиком, запись усечена с `…`; (2) 30+ соседей с
длинными полями → ≤6000, правила целиком, маркер; (3) прежние тесты зелёные.
Проверка: `node --import tsx --test src/__tests__/v2/peer-context.test.ts` → 0;
`npm run typecheck` → 0.

### C10. D-2: соседи из записи прогона (merged/удалённая ветка) + тесты дефолтного режима

- Type: exploratory
- Status: done
- Files: `src/v2/peer-context.ts`, `src/__tests__/v2/peer-context.test.ts`,
  `src/__tests__/v2/team.test.ts`
- Read: `src/v2/peer-context.ts` (pickPeers/peerEntry/readHead), `src/v2/team-state.ts`
  (`loadTeamRun` 243, `TeamRunRecord`/`TeamTaskRecord` 18-68),
  `src/v2/team.ts:1230-1250` (merge удаляет ветку при `keepWorktrees=false`),
  `src/__tests__/v2/team.test.ts` (peer-тесты ~7060-7500).

Что:
1. `peer-context.ts`: к кандидатам из веток добавить записи `loadTeamRun(projectDir,
   runId)` (в try/catch; ошибка/нет записи/`record.teamId !== teamId` → только
   ветки). Для каждой записи `taskId`, не self, карточка есть в `board.list({teamId})`;
   `branch` = `record.branch`, `commit` = `record.commit`; attempt — из имени
   ветки (regex), иначе 0. Объединить с ветками по taskId: выбирается max
   attempt (при равенстве живая ветка/лексикографически большая ветка как
   раньше); `ref` для git-чтений = живая ветка, если она выбрана, иначе
   `record.commit`; отображаемое имя ветки = выбранное имя (record.branch или
   живая). Записи без branch и без commit пропускать (кроме заметок? нет —
   пропускать, чтобы не плодить пустые). Заметки читаются как раньше по
   taskId (работает и для удалённой ветки).
2. `peer-context.test.ts`: кейс — задача merged, ветка удалена, есть запись в
   team.json (через `writeTeamRecord`/валидный `TeamRunRecord`), заметка в
   доске → сосед в блоке (title/status, имя ветки, коммит по `commit`,
   diffstat, заметка); запись чужого `teamId` игнорируется; self исключён.
3. `team.test.ts`: тесты на дефолтном режиме (НЕ задавать `keepWorktrees:true`):
   (a) последовательный прогон (`maxParallel: 1`, `peerContext: "summary"`):
   задача A merged (ветка удалена merge) → промпт B содержит соседа A и его
   заметку; (b) resume после merged-задачи (ветка удалена) → промпт
   оставшейся задачи содержит соседа A/заметку; завершённые не перезапускаются.
   Проверить существующие peer-тесты, где маскировали `keepWorktrees:true` —
   не ломать; новые тесты — без него.
Проверка: `node --import tsx --test src/__tests__/v2/peer-context.test.ts
src/__tests__/v2/team.test.ts` → 0; `npm run typecheck` → 0.

### C11. Синк доков/инварианта/STATUS под D-1/D-2 и вердикт

- Type: mechanical
- Status: done
- Files: `src/v2/docs/team.md`, `invariants/team.md`,
  `tasks/2026-12-23-peer-sharing-2-1/STATUS.md`,
  `tasks/2026-12-23-peer-sharing-2-1/SPEC.md` (уточнение D3–D4),
  `tasks/2026-12-23-peer-sharing-2-1/PLAN.md` (статусы), `DESIGN-PEER-SHARING.md` §8
- Read: перечисленные файлы, `.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low.md`

Что: в `docs/team.md` (Peer-контекст) добавить: источник соседей включает
записи `team.json` текущего прогона (merged-карточки остаются видны, даже
если ветка удалена после merge; commit из записи); правила/заголовок/маркер
блока никогда не обрезаются (≤6000, обрезается только запись). В
`invariants/team.md` C26 дополнить тем же (1–2 фразы + Check на новые тесты).
В `SPEC.md` карточки — уточнить D3/D4 (record-union; обрезка только данных) и
добавить evidence строки; в PLAN — статусы C9–C11; в STATUS — раздел
«Rework 2026-12-24 (DeepSeek-low)»: D-1/D-2, что исправлено, новые тесты,
итоговый вердикт верификатора, обновлённые числа покрытия (полный `npm test`).
В `DESIGN-PEER-SHARING.md` §8 — одна строка про уточнение (merged-карточки
видны через запись прогона). Проверка: `card-gate` docs, `npm run typecheck`
exit 0; финальный `verifier` (deepseek-low) pass.

