# PLAN: Надёжность — бюджет team на resume и approval SPEC

> Задача: `SPEC.md` (2026-12-03), статус `implemented`; live matrix — отдельно
> Порядок: C1 → C2 → C3 → C4
> Review: ожидается `.context/plan-review-report-reliability.md`

## Design brief

### Состояние

Два независимых дефекта; общих переходов состояния нет.

- Team уже ведёт `workCost`/`leadCost`/`costKnown` в памяти и пишет
  `summary.cost`/`leadCost` в `team.json`, но на новом вызове начинает суммы с
  нуля. Новых полей не нужно: `summary.cost` — total, `summary.leadCost` —
  lead; работа выводится как `max(0, total - lead)`.
- Stack approval — переход `awaiting_spec → planning`. Он уже пишет hash
  текущего SPEC; добавляется нормализация статуса до вычисления hash и
  сохранение вопросов в видимый артефакт.

### Инварианты и где проверяются

| Инвариант | Проверка |
|---|---|
| Team resume не обнуляет накопленный `--max-cost` | `team.test.ts`: resume с prior cost не создаёт сессию |
| `summary.cost` — сумма всего прогона, не текущего вызова | Два resume подряд; terminal cost равен сумме |
| Unknown в summary блокирует новый claim при cap | `team.test.ts`: prior `costKnown=false` |
| Битые числа summary не превращаются в `NaN` | `loadTeamRun` → `invalid_checkpoint` |
| Approval хеширует ровно те байты, которые утверждены | `stack.test.ts`: hash файла = `stack.spec.hash` = `stack.approval.hash` |
| Кроме `Status:` approval не меняет ни одного байта | Golden-сравнение до/после |
| Вопросы approval не теряются | `questions.md` + planner prompt + CLI output |
| Правка после approval блокирует resume | Существующий `changed after approval` тест |

### Границы

- `team.ts` — инициализация сумм из `resumeRecord.summary`, единый writer
  `persistRun`, terminal result.
- `team-state.ts` — валидация числовых полей summary; схема не меняется.
- `stack.ts` — `confirmSpecStatus`, approval branch, planner/reviewer prompts.
- `cli.ts` — печать вопросов в `printHumanResult`; без новых флагов.
- `README.md`, `SYSTEM_INVARIANTS.md`, `next-steps`, `INDEX.md` — документация.
- `board.ts`, `apply.ts`, `wake.ts`, `swarm.ts`, per-agent budget — без изменений.

### Альтернативы

| Вопрос | Выбрано | Почему не иначе |
|---|---|---|
| Источник prior cost team | `summary.cost - summary.leadCost` | Схема уже хранит total и lead; новые поля = миграция и риск |
| Unknown только от lead | Считать весь work unknown | Иначе cap можно обойти; fail-closed важнее удобства |
| Approval и файл | Переписать `Status:` на `confirmed` | Выбор пользователя; файл перестаёт противоречить approval |
| Вопросы при approval | Принятые допущения, не блокировка | Пользователь утвердил SPEC; вопросы остаются видимыми, но не тратят rework |
| Нет строки статуса | Вставить `> Status: confirmed` | Approval должен быть виден агенту, который читает файл |

### Бюджет сложности

- Не добавляем новых полей в `team.json`, новых флагов CLI, новых статусов.
- Не вводим жёсткий post-session cap, миссии, DAG, Steward.
- Не трогаем per-agent бюджет: он уже работает и покрыт тестами.
- Live-матрикс — evidence, не карточка кода; запускается только с явным
  подтверждением бюджета.

---

## C1. Team: накопленная стоимость и потолок на resume

Type: exploratory
Files: `src/v2/team.ts`, `src/v2/team-state.ts`, `src/__tests__/v2/team.test.ts`

### Зачем?

`team.json.summary` уже хранит стоимость, но resume начинает `workCost` с нуля.
Прогон может потратить потолок повторно, а итоговая строка врёт.

### Что?

- Resume инициализирует `workCost`/`workCostKnown`/`leadCost`/`leadCostKnown`
  из `resumeRecord.summary`.
- `persistRun` пишет total, а не `previous + current`.
- `TeamRunResult` и terminal summary показывают total.
- Unknown в summary останавливает новую работу при `--max-cost`.
- Битые числовые поля — `invalid_checkpoint` до сессии.
- Лог resume показывает накопленную сумму или unknown.

### Как?

1. `team-state.ts`:
   - добавить `assertTeamSummary(summary)`:
     `cost`/`leadCost` — finite, `>= 0`; `costKnown`/`leadCostKnown` — boolean;
     `rounds` — целое `>= 0`; при нарушении — `TeamRecordError("invalid_checkpoint", ...)`.
   - вызывать из `loadTeamRun` до возврата.
2. `team.ts`, перед `let workCost = 0`:
   - `const prior = resumeRecord?.summary;`
   - `let workCost = prior ? Math.max(0, prior.cost - prior.leadCost) : 0;`
   - `let workCostKnown = prior?.costKnown ?? true;`
   - `let leadCost = prior?.leadCost ?? 0;`
   - `let leadCostKnown = prior?.leadCostKnown ?? true;`
   - лог: `resume <id>: continuing with cost ~$X` / `cost is unknown`.
3. `persistRun`: заменить
   `cost: (previous?.cost ?? 0) + costNow()` на `cost: costNow()`;
   `leadCost: (previous?.leadCost ?? 0) + leadCost` на `leadCost`;
   `costKnown: (previous?.costKnown ?? true) && budget.known()` на
   `budget.known()`; `leadCostKnown: (previous?.leadCostKnown ?? true) && leadCostKnown`
   на `leadCostKnown`.
4. `final` уже использует `costNow()`/`leadCost`; после инициализации он станет
   total. Проверить, что `summary.rounds` по-прежнему складывается с previous
   (это счётчик вызовов, не стоимость).
5. Тесты `team.test.ts`:
   - resume с `summary.cost = 0.20`, cap `0.2`, одна задача → `skipped`/stop,
     `session.create` не вызван, причина содержит cap, `summary.cost = 0.20`;
   - resume с `summary.costKnown = false` → stop, причина `cost is unknown`;
   - два resume: `summary.cost` не удваивается, terminal cost = сумма;
   - старый чекпоинт без новых полей (текущая схема) читается;
   - `cost: "x"` или `cost: -1` → `invalid_checkpoint`, сессий 0.

### Зависимости и деградация

- Зависит от существующего `resumeRecord`; схемных изменений нет.
- Старый чекпоинт: `summary` уже есть, поэтому работает; если поля битые —
  fail-closed.
- Откат: вернуть инициализацию нулями и сложение previous в `persistRun`.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/team.test.ts` — 0, новые сценарии.
- `npm run typecheck` — 0.

---

## C2. Approval: `Status: confirmed`, хеш и видимые вопросы

Type: exploratory
Files: `src/v2/stack.ts`, `src/v2/cli.ts`, `src/__tests__/v2/stack.test.ts`,
`src/__tests__/v2/cli-stack.test.ts`

### Зачем?

`--approve-spec` фиксирует approval в `run.json`, но файл остаётся `draft`;
reviewer отклоняет план, вопросы теряются. Нужно, чтобы approval был виден
и в файле, и в prompt, без потери пользовательских правок.

### Что?

- `--approve-spec` заменяет значение `Status:` на `confirmed` в первых 20
  строках; если строки нет — вставляет `> Status: confirmed`.
- Остальные байты не меняются; hash считается после записи и попадает в
  `stack.spec.hash` и `stack.approval.hash`.
- `questions` пишутся в `questions.md`, печатаются CLI, попадают в planner
  prompt как принятые допущения и в reviewer prompt как факт.
- Правка после approval по-прежнему блокирует resume.

### Как?

1. `stack.ts`:
   - `export function confirmSpecStatus(text: string): string`:
     - split lines; первые 20;
     - regex `^(\s*>?\s*Status:\s*).*$` (case-insensitive) → `$1confirmed`;
     - если нет — вставить `> Status: confirmed\n` после первой строки-заголовка
       `# ...`; если заголовка нет — в начало;
     - сохранить `\n` в конце, если был.
   - в approval branch:
     - `const current = readSpec(state);`
     - `const approvedText = confirmSpecStatus(current.text);`
     - если изменился — `writeAtomic(path.join(state.workDir, STACK_SPEC_PATH), approvedText);`
     - `const approved = readSpec(state);`
     - `stack.spec.hash = approved.hash`, `stack.approval.hash = approved.hash`;
     - если `questions.length > 0` — `writeAtomic(path.join(runDir, "questions.md"), ...)`.
   - `buildStackPlannerPrompt` добавить необязательный `questions: string[] = []`
     и блок «Пользователь утвердил SPEC с этими вопросами как допущениями; не
     блокируй план из-за них, зафиксируй влияние в карточке»; существующие
     вызовы без аргумента не меняются;
   - `buildStackReviewerPrompt` добавить необязательный `approvalNote = ""`
     с тем же фактом одной строкой; существующие вызовы не меняются.
2. `cli.ts`:
   - в `printHumanResult` для `awaiting_spec` печатать каждый вопрос, не только
     количество;
   - после approval сообщение `SPEC status: confirmed` (одна строка).
3. Тесты:
   - `stack.test.ts`: approval с `Status: draft` → файл `Status: confirmed`,
     hash = spec = approval;
   - approval без строки статуса → вставлена строка, hash совпадает;
   - approval с вопросами → `questions.md` содержит вопрос, planner prompt
     содержит вопрос, reviewer prompt содержит «приняты»;
   - правка после approval → `changed after approval`;
   - `cli-stack.test.ts`: вывод вопросов в `awaiting_spec` (если CLI-тест
     ловит stdout).
4. Обновить существующий тест `approves the current SPEC hash...`: он ожидает
   `SPEC.md === edited`; теперь ожидать `edited` с добавленной строкой статуса.

### Зависимости и деградация

- Зависит от C1 только по времени; код не пересекается.
- Если запись статуса не удалась — `blocked` до planning.
- Если в файле уже `Status: confirmed`, текст не меняется; hash стабилен.
- Откат: убрать `confirmSpecStatus`, вернуть approval branch и prompts.

### Как проверить?

- `node --import tsx --test src/__tests__/v2/stack.test.ts src/__tests__/v2/cli-stack.test.ts` — 0.
- `npm run typecheck` — 0.

---

## C3. Документация и инварианты

Type: mechanical
Files: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `.context/next-steps-deus.md`,
`INDEX.md`

### Зачем?

Поведение меняется: approval теперь меняет файл, team resume сохраняет
потолок. Доки и инварианты обязаны это отражать.

### Что?

- README stack шаг 5: статус, hash, вопросы, `questions.md`.
- README «Resume команды»: глобальный `--max-cost` и `summary.cost` — total.
- C3: approval нормализует статус, затем хеширует; C8/C14: team resume
  восстанавливает расход и не удваивает.
- `next-steps`: follow-up №11 закрыт, ссылка на задачу.
- `INDEX.md`: активная задача `SPEC.md`/`PLAN.md`; после завершения — архив.

### Как проверить?

- `grep -n "Status: confirmed\|questions.md\|накопленн" src/v2/README.md`.
- `grep -n "C3\|C8\|C14" SYSTEM_INVARIANTS.md` — правила со ссылками на тесты.
- `git diff --check` — 0.

---

## C4. Верификация

Type: mechanical
Files: нет (только отчёты в `.context`)

### Что?

- `npm run typecheck`.
- `npm test -- --test-reporter=dot`.
- Точечно: `team.test.ts`, `stack.test.ts`, `cli-stack.test.ts`.
- `git diff --check`.
- Записать `.context/code-verification-report-reliability.md` с командами,
  exit code и покрытыми сценариями.
- Live-матрикс — отдельным шагом, только после подтверждения бюджета:
  `implementer-local` → эскалация, `maxSteps` stop, unknown price probe,
  параллельный пул. В отчёте явно разделить unit и live.

### Как проверить?

- Все команды выше — exit 0; числа тестов взяты из вывода, а не из плана.
- В отчёте нет `[Critical]`/`[Major]`; `[Minor]` перечислены честно.

---

## По-человечески

Team больше не делает вид, что после resume у него снова полный бюджет: он
помнит, сколько уже потрачено, и не начинает новую работу за гранью потолка.
Approval SPEC перестаёт быть только записью в `run.json`: раннер приводит
строку статуса в файле к `confirmed`, пересчитывает hash и показывает вопросы,
которые пользователь принял как допущения. Файл и approval теперь говорят одно
и то же, а вопросы не исчезают.

Платим двумя небольшими правками в `team.ts` и `stack.ts`, тестами и докой.
Не делаем миссии, DAG, Steward и жёсткий post-session cap. Live-матрикс
остаётся отдельным evidence и запускается только с подтверждением бюджета.
