# Code verification — project health at HEAD

> Дата: 2026-12-06
> Задача: `SPEC.md` / `PLAN.md` — `2026-12-03-reliability` (`Status: implemented`)
> Режим: независимая верификация текущего состояния, без правок кода и доков.
> Live-матрикс по SPEC не запускался (нужен отдельный бюджет) — см. «Ограничения».

## HEAD и рабочее дерево

| Параметр | Значение |
|---|---|
| `git rev-parse HEAD` | `08b08b31bb0c9b969998c74497925e0c7721fc9c` |
| Ветка | `master...origin/master` (без расхождения) |
| `git status --porcelain` | 0 строк — незакоммиченных изменений нет |
| Последние коммиты | `08b08b3` docs(design) · `0fe151b` docs(design) · `300e0fe` fix(v2) pricing · `8062780` fix(v2) reliability |

Код после отчёта `2026-12-03`: добавлен один коммит `300e0fe`
(`src/v2/pricing.ts` + тест), остальные коммиты — только документация. То есть
код, который проверял прошлый отчёт, на HEAD не менялся, кроме цены
`opencode-go/hy4-flash` и одного теста к ней.

## Evidence: команды и exit codes

| Команда | Exit | Результат (из вывода) |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 748`, `pass 748`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `suites 115`, `duration_ms 14224` |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/stack.test.ts src/__tests__/v2/cli-stack.test.ts` | 0 | `tests 158`, `pass 158`, `fail 0`, `skipped 0` |
| `git diff --check` | 0 | без вывода |

Падений нет: `fail 0`, список упавших тестов пуст.

### Расхождение с прошлым числом 747

Фактическое число на HEAD — **748** (`pass 748`). +1 тест относительно прошлого
отчёта даёт коммит `300e0fe`:

```text
+ void it("prices the paid Hy4 Flash", () => {
+   const cost = estimateCost("opencode-go/hy4-flash#high", tokens(1_000_000, 1_000_000));
+   assert.ok(cost !== undefined);
+   assert.ok(Math.abs(cost - 0.351) < 0.0001, `unexpected cost: ${cost}`);
+ });
```

Итого: `747` на `8062780` + 1 новый тест в `300e0fe` = `748` на `08b08b3`.
Расхождение объяснено, а не «потеряно/добавлено неизвестно откуда».

## F. Соответствие SPEC / PLAN

Реализация `2026-12-03-reliability` присутствует и соответствует карточкам.
Проверено чтением кода HEAD:

| Требование SPEC | Где в коде | Статус |
|---|---|---|
| R1: resume восстанавливает `workCost = max(0, cost - leadCost)`, `costKnown`, `leadCost`, `leadCostKnown` из `summary` | `src/v2/team.ts:1339-1360` | есть |
| R1: `persistRun` пишет `cost: costNow()`, `leadCost`, `costKnown: budget.known()` без повторного сложения previous | `src/v2/team.ts:1441-1470` | есть |
| R1: лог resume `continuing with cost ~$X` / `unknown` | `src/v2/team.ts:1353` | есть |
| R1: битые числа → `invalid_checkpoint` до сессии (`assertTeamSummary` + `readAgentUsage`) | `src/v2/team-state.ts:111-134, 175-186` | есть |
| R2: `confirmSpecStatus` — первые 20 строк, `Status: confirmed`, иначе вставка после заголовка/в начало, CRLF-безопасно | `src/v2/stack.ts:808-836` | есть |
| R2: approval пишет статус, затем хеширует итоговый файл в `spec`/`approval`, пишет `questions.md` | `src/v2/stack.ts:1771-1810` | есть |
| R2: questions → planner prompt (блок «приняты как допущения») и reviewer prompt | `src/v2/stack.ts:476-497, 1893-1900` | есть |
| R2: CLI печатает каждый вопрос в `awaiting_spec` | `src/v2/cli.ts:925-927` | есть |
| R3: README / SYSTEM_INVARIANTS C3+C8 / next-steps / INDEX | `src/v2/README.md:156,981`; `SYSTEM_INVARIANTS.md:117-135, 309-313`; `INDEX.md:40` | есть |

Acceptance-пункты, подтверждённые тестами из прогона (имена из вывода):

- `keeps the accumulated cost cap across a resume` — S1/S3, cap из прошлого отрезка;
- `refuses new work when the resumed cost is unknown` — S2, `cost is unknown`;
- `does not double count the resumed cost` — два resume не удваивают `summary.cost`;
- `rejects a checkpoint with malformed cost totals` — `invalid_checkpoint` до сессии;
- `approves the current SPEC hash and plans without repeating architect` — approval + hash;
- `persists and passes open questions accepted at approval` — `questions.md` + prompt;
- `rejects a SPEC changed after approval before any later phase runs` — S6;
- отдельный `describe("confirmSpecStatus")` покрывает draft→confirmed, вставку строки,
  стабильность `confirmed` и CRLF.

Non-goals не нарушены: миссий, DAG, Steward, жёсткого post-session cap,
изменений per-agent бюджета/`agentUsage` и переписывания SPEC сверх строки
статуса в коде нет. `progress`/`costCapped` считаются из существующих полей.

## G. Регрессии и контракты

- **Team.** Схема `team.json` не менялась: новые поля не добавлены, старый
  чекпоинт читается, миграции нет. `summary.rounds` по-прежнему складывается с
  previous (счётчик вызовов, не стоимость). Unknown prior cost блокирует только
  при `--max-cost`; без cap поведение прежнее.
- **Stack.** Approval меняет только строку `Status:` (golden-тесты на точные
  байты), post-approval tamper по-прежнему блокирует. Legacy-чекпоинт с уже
  сохранённым `approval.hash` продолжает работать без повторного approval.
- **CLI/контракты.** Новых флагов нет; `printHumanResult` только печатает
  вопросы, exit codes не изменены. `deus.json` не менялся.
- **Зависимости.** `300e0fe` добавляет одну запись цены в существующий
  `MODEL_PRICES`; новых зависимостей нет. Деградации при неизвестной цене:
  `estimateCost` возвращает `undefined` → `resolveCost` fail-closed, что и
  покрыто тестами `estimateCost`/`resolveCost`.
- **Скрытое состояние.** Накопленная стоимость читается из единственного
  writer'а `team.json` (`persistRun`), глобальных переменных не добавлено.
- `[Регрессии]: не выявлено`.

## H. Качество / безопасность / наблюдаемость

- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]` (унаследованы, не блокируют):
  - `confirmSpecStatus` ищет `Status:` только в первых 20 строках — строка ниже
    считается отсутствующей. Осознанный компромисс из прошлого отчёта.
  - `questions.md` не санитайзится: это evidence, а не исполняемый ввод.
- Обработка ошибок: approval при сбое записи возвращает `blocked` до planning,
  без частичного approval; `team-state` оборачивает ошибки в
  `invalid_checkpoint`. Пустых `catch` в проверенных путях нет.
- Отладочного мусора в затронутом коде не найдено.
- Наблюдаемость: resume логирует накопленную сумму/unknown; cost-stop печатает
  причину.

## Вердикт

**pass.** На HEAD `08b08b3`: typecheck 0, полный suite 748/748 (fail 0, skipped
0), целевые 158/158, `git diff --check` 0, рабочее дерево чистое. Заявленный
`Status: implemented` соответствует коду и тестам. Регрессий не выявлено.

Defect class: none

## Что осталось непроверенным

- **Live-матрикс по SPEC R4** не запускался: `implementer-local` → эскалация,
  `maxSteps` stop, unknown price probe, параллельный пул. Unit-тесты доказывают
  арифметику и байты, но не реальное начисление `--max-cost` на провайдере.
  Нужен отдельный бюджет и явное подтверждение — по SPEC это отдельный шаг.
- Не запускались `v2:smoke`, team/stack live-прогоны и ничего платного — по
  ограничению задачи.
- Проверка выполнена на локальном HEAD без pull/fetch; расхождение с
  `origin/master` по `git status -b` не показано, т.е. локальная ветка не
  опережает и не отстаёт по известному remote-состоянию на момент проверки.
