# SPEC: Надёжность — бюджет team на resume и approval SPEC

> Task: 2026-12-03-reliability
> Status: implemented
> Live matrix: pending explicit budget approval
> Дата: 2026-12-03
> Проект: deus V2 runner (`src/v2`)
> Связанные документы: `src/v2/README.md` → «Resume команды» и «Stack pipeline»,
> `SYSTEM_INVARIANTS.md` C3/C8/C14, `tasks/2026-12-01-agent-policy-runtime/STATUS.md`

## 1. Проблема

Два подтверждённых дефекта, найденных после live smoke 2026-12-02.

**P1. Team `--max-cost` обнуляется на resume.** `team.json.summary` уже хранит
накопленные `cost`/`costKnown`/`leadCost`/`leadCostKnown`, но `runCodingTeam`
начинает `workCost = 0` и восстанавливает только `agentUsage`. Прогон, который
потратил $0.15 из $0.20 и упал, после `--resume` снова имеет право на $0.20:
потолок не защищает деньги, а итоговая строка показывает только текущий отрезок.
`ПОДТВЕРЖДЕНО` по коду (`team.ts:1339`, `team.ts:1212`) и по отчёту
`tasks/2026-12-01-agent-policy-runtime/code-verification-team-parity.md`.

**P2. `--approve-spec` не делает approval видимым в SPEC.** Раннер записывает
approval в `run.json`, но `SPEC.md` остаётся с `Status: draft`; вопросы
архитектора сохраняются в чекпоинте, CLI печатает только их число, planner и
reviewer их не получают. Live smoke A1: reviewer дважды отклонил план из-за
`Status: draft`, пользователь правил файл руками. Контракт approval врёт:
файл говорит «черновик», раннер — «утверждено». `ПОДТВЕРЖДЕНО` live smoke
`tasks/2026-12-01-agent-policy-runtime/live-smoke-team-parity.md` и кодом
(`stack.ts:1743`, `cli.ts:925`).

## 2. Сценарии

### S1. Resume после исчерпания потолка

1. Team-прогон с `--max-cost 0.2` потратил $0.20 и упал.
2. Пользователь запускает `--team-run --resume <runId>` с тем же потолком.
3. До claim новой задачи раннер видит накопленные $0.20 и не запускает новую
   работу: потолок уже достигнут.
4. Итоговая стоимость и `team.json.summary.cost` остаются $0.20, а не $0.00.

### S2. Resume с неизвестной стоимостью

1. Прошлый отрезок оставил `costKnown: false` (провайдер не отдал цену).
2. Resume с `--max-cost` не начинает новую задачу: потолок нельзя проверить.
3. Причина содержит `cost is unknown`; новых сессий нет.

### S3. Approval переписывает статус

1. `SPEC.md` содержит `> Status: draft — ждёт подтверждения`.
2. Пользователь запускает `--approve-spec --resume`.
3. Раннер заменяет значение статуса на `confirmed`, сохраняя префикс `> `.
4. Остальные байты файла не меняются; hash в `stack.spec` и `stack.approval`
   равен hash нового файла.
5. Planner получает уже `Status: confirmed` и начинает работу.

### S4. Approval с открытыми вопросами

1. Архитектор вернул вопросы, `SPEC.md` остался черновиком.
2. Пользователь утверждает SPEC как есть.
3. CLI печатает вопросы; `questions.md` лежит в `.deus/runs/<runId>/`.
4. Planner получает вопросы как принятые допущения и не блокирует план только
   из-за них; reviewer видит тот же факт в prompt.
5. Это осознанный выбор: approval разрешён с открытыми вопросами, но они
   остаются видимыми.

### S5. Нет строки статуса

1. В `SPEC.md` нет `Status:`.
2. Approval добавляет `> Status: confirmed` после первого заголовка (или в
   начало, если заголовка нет).
3. Hash считается от итогового текста; тест сравнивает точные байты.

### S6. Правка после approval

1. После approval пользователь меняет `SPEC.md`.
2. Следующий resume падает до planner с `SPEC.md changed after approval`.
3. Поведение не меняется: approval фиксирует ровно утверждённые байты.

### S7. Старый чекпоинт

1. Team-чекпоинт, записанный текущей версией, не имеет новых полей.
2. Resume восстанавливает стоимость из существующих `summary.cost`/`leadCost`.
3. Stack-чекпоинт, утверждённый до этой задачи, продолжает работать: approval
   уже хранит hash, повторный `--approve-spec` не требуется.

## 3. Требования

### R1. Team: стоимость и потолок переживают resume

- На старте resume инициализировать:
  - `workCost = max(0, summary.cost - summary.leadCost)`;
  - `workCostKnown = summary.costKnown`;
  - `leadCost = summary.leadCost`;
  - `leadCostKnown = summary.leadCostKnown`.
  Это не добавляет полей в схему: `summary` уже содержит нужные числа. Если
  `summary.costKnown === false`, работа с `--max-cost` блокируется fail-closed,
  даже когда unknown пришёл только от lead: потолок нельзя посчитать.
- `workCost`/`leadCost` означают весь прогон, а не текущий вызов. `persistRun`
  пишет `summary.cost = costNow()`, `summary.leadCost = leadCost`, без
  повторного прибавления `previous.cost`.
- `TeamRunResult.cost`/`leadCost` и terminal summary показывают накопленную
  сумму; `--resume` не обнуляет её.
- Проверка `--max-cost` до claim использует накопленную сумму; при равенстве
  или превышении новая задача не стартует.
- Лог resume: `continuing with cost ~$0.1500` или `cost is unknown`; без
  тихого нуля.
- `agentUsage` и per-agent `budget` не меняются: они уже восстанавливаются.
- Некорректные `summary.cost`/`leadCost`/`costKnown`/`leadCostKnown` дают
  `invalid_checkpoint` до первой сессии, а не `NaN` в бюджете.
- Старый чекпоинт без изменений схемы читается; миграции нет.

### R2. Approval: статус, хеш и вопросы

- `--approve-spec` читает текущий `SPEC.md`, применяет функцию
  `confirmSpecStatus(text)`:
  - в первых 20 строках ищет `Status:` (с optional `> ` и пробелами);
  - если нашёл — заменяет значение на `confirmed`, сохраняет префикс и перевод
    строки; остальные байты не меняются;
  - если не нашёл — вставляет `> Status: confirmed` после первого заголовка
    `# ...`; если заголовка нет — в начало файла.
- После записи hash считается от итогового текста; `stack.spec.hash` и
  `stack.approval.hash` равны ему. `approvedAt` — время approval.
- Если запись не удалась — `blocked` до planning, без частичного approval.
- `questions` не удаляются: `questions.md` пишется в run dir; CLI печатает
  каждый вопрос; planner prompt получает блок «вопросы приняты как допущения»;
  reviewer prompt получает тот же факт. Блокировать approval из-за вопросов
  нельзя: это решение пользователя (S4).
- Существующая проверка «SPEC изменён после approval» остаётся и сравнивает
  hash с новым, уже подтверждённым файлом.

### R3. Документация и инварианты

- `src/v2/README.md`:
  - stack шаг 5: approval переписывает `Status: draft` → `confirmed`,
    пересчитывает hash, печатает вопросы и передаёт их planner;
  - «Resume команды»: глобальный `--max-cost` продолжается с накопленной
    суммой; `team.json.summary.cost` — сумма всего прогона.
- `SYSTEM_INVARIANTS.md`:
  - C3: approval сначала нормализует статус, затем хеширует точные байты;
  - C8 или C14: team resume восстанавливает общий расход и не удваивает его;
  - у каждого правила — ссылка на конкретный тест.
- `.context/next-steps-deus.md`: follow-up №11 (approve-spec) закрыт; добавить
  ссылку на эту задачу.
- `INDEX.md`: новая активная задача; после завершения — архив.

### R4. Проверка

- Unit: `team.test.ts`, `stack.test.ts`, `cli-stack.test.ts` (если CLI-вывод
  вопросов меняется), `team-state.test.ts` (если есть).
- Полный suite, `typecheck`, `git diff --check`.
- Live-матрикс — отдельным шагом и только после явного подтверждения бюджета:
  `implementer-local` → эскалация, `maxSteps` stop, unknown price probe,
  параллельный пул. Unit-тесты её не заменяют, live не заменяет unit.

## 4. Критерии приёмки

- [ ] Team resume с потраченными $0.20 из $0.20 не создаёт новую сессию;
      причина содержит потолок, `summary.cost` остаётся $0.20.
- [ ] Team resume с `costKnown=false` не создаёт сессию; причина `cost is unknown`.
- [ ] Два resume подряд не удваивают `summary.cost`; terminal cost равен сумме.
- [ ] Старый team-чекпоинт читается без миграции; стоимость восстанавливается.
- [ ] Битые числовые поля summary дают `invalid_checkpoint` до сессии.
- [ ] Approval с `Status: draft` даёт ровно `Status: confirmed`, hash совпадает
      в spec/approval, остальные байты не меняются.
- [ ] Approval без строки статуса вставляет `Status: confirmed`; hash совпадает.
- [ ] Approval с вопросами пишет `questions.md`, печатает вопросы и передаёт их
      planner prompt; reviewer prompt содержит факт принятых допущений.
- [ ] Правка SPEC после approval по-прежнему блокирует следующий resume.
- [ ] `npm run typecheck`, полный suite, `git diff --check` — exit 0.

## 5. Non-goals

- Полные миссии, фазы, DAG, Steward и `reports_to`-маршрутизация.
- Жёсткий post-session потолок: лимит остаётся мягким, как `--max-cost`.
- Изменение per-agent бюджета stack/team и `agentUsage`.
- Переписывание `SPEC.md` сверх строки статуса.
- Автоматический live-прогон без подтверждения бюджета.

## 6. Решения по открытым вопросам

| Вопрос | Решение | Почему |
|---|---|---|
| Откуда брать накопленный расход team | Из существующего `team.json.summary`, без новых полей | Схема уже хранит total и lead; меньше миграционного риска |
| Что делать с unknown в summary | Блокировать новую работу при `--max-cost` | Fail-closed; нельзя обещать потолок, который не посчитан |
| Как approval влияет на файл | Переписать `Status:` на `confirmed` | Выбор пользователя B; файл и approval не противоречат |
| Что делать с вопросами | Печатать, сохранять, передавать как допущения | Выбор B не блокирует approval; вопросы не должны теряться |
| Нет строки статуса | Вставить `> Status: confirmed` | Approval должен быть виден в файле |
| Live-матрикс | Отдельный шаг с подтверждением бюджета | Не тратить деньги без явного согласия |
