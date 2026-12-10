# PLAN: fan-out режим A — read-only `plan_review`/`verify` ×N

> Task: 2026-12-10-fanout-a
> Источник требований: [SPEC.md](SPEC.md) (`Status: active — confirmed, 2026-12-10`).
> Канон поведения: [src/v2/README.md](src/v2/README.md), [SYSTEM_INVARIANTS.md](SYSTEM_INVARIANTS.md).
> Базовая линия: HEAD `0362061`.
> Scope: только режим A в `runStack` (`src/v2/stack.ts`). B, C1, C2, aggregate
> post-merge gate, `card-stack.ts` (OQ1), `team.ts`, `swarm.ts`, V1, новые
> агенты/права/зависимости/CLI-флаги — не входят.
> Все проверки — unit/integration с fake executor. Live/paid прогоны не
> запускаются и не заявляются как evidence.

## 1. Design brief

Полная версия — SPEC §7 (границы модулей, состояние, инварианты, альтернативы,
бюджет сложности). Ниже — что план добавляет к ней и чем это проверяется.

### 1.1. Состояние

Единственный источник истины — `run.json`; writer — только `runStack`
(SPEC §4.10). Добавляется:

- `state.stack.fanout?: FanoutManifest` — активный манифест фазы.
- `state.stack.lastFanout?: FanoutSummary[]` — компактные сводки завершённых
  fan-out-фаз (**РЕШЕНИЕ PLAN P9**, после ревью M5): без них `run.md`,
  перезаписываемый каждым `persistRunState`, теряет таблицу узлов сразу после
  очистки манифеста. Запись заменяется по ключу `(phase, card)`, поэтому verify
  не вытесняет plan_review; массив ограничен числом карточек + 1. В
  `assertStackState` валидируется структурно.
- `state.stack.fanoutGeneration?: number` — монотонный счётчик входов в
  fan-out-фазу (**РЕШЕНИЕ PLAN P2**: SPEC требует «generation++ на следующий
  вход» после очистки манифеста, но не называет место хранения; без него номер
  неоткуда взять). Номер входит в `stepId` узлов
  (`plan-review-g<gen>-node-<i>`, `verify-<card>-g<gen>-node-<i>`), поэтому
  новое поколение — это новые слоты, а не перезапись успешных (**P3**, после
  ревью M2).
- `state.steps` — по слоту на узел + один синтетический aggregate-слот.
  Aggregate владеет legacy-id (`plan-review`, `verify-<card>`), чтобы
  `acceptedCardsEvidence`/`writeCloseReport` (`stack.ts:1068-1090`) продолжали
  работать без правок (**P9**, после ревью M4). Повторный вход в фазу
  увеличивает `attempt` aggregate-слота, поэтому старая запись сохраняется
  `writeStepArtifact` как `*-attempt-N.md`, а не затирается молча.

Манифест (`status`): `planned → running → aggregated`. После aggregate сначала
вычисляется routing outcome (чистая функция от verdict + счётчиков rework):

- **`blocked`** (verify `changes_requested + spec|environment`, исчерпанный
  `cardRework`/`cardPlanRework`, повторный plan rework): манифест **сохраняется**
  в `aggregated` с aggregate, `lastFanout` не пишется, run `blocked` (R9, SPEC
  §4.10: `aggregated + blocked → манифест остаётся; resume возвращает blocked
  без сессий`). Поэтому resume не открывает сессий и не тратит деньги (OQ3).
- **`pass` / `changes_requested` → rework**: одним изменением состояния и одним
  `persistRunState` сначала добавляется сводка в `lastFanout`, затем очищается
  `fanout` (порядок обязателен: без сводки orphan-правило C7 отвергло бы
  нормальные node-слоты поколения как `invalid_checkpoint`). Сводка пишется
  только на этих выходах, поэтому blocked-прогон не даёт второй таблицы
  (R12).
- `failed`/`interrupted` манифест сохраняют.

Полная таблица переходов — SPEC §4.10 (не дублируется). Запрещённые
состояния — SPEC §4.10, проверяются `assertFanoutManifest` (карточка 5) и
тестами карточек 5–7.

Флаги не складываются в набор булевых: решение «fan-out включён» — это
`phase.n > 1`, где `phase` — `review | verify`, а `n` резолвится из
`deus.json` один раз до первой сессии (карточка 1). Смена конфига при активном
манифесте — `invalid_input` (SPEC §4.1), независимо от того, включает она
fan-out или выключает.

### 1.2. Инварианты и где проверяются

| # | Инвариант (SPEC §7.3) | Где проверяется |
|---|---|---|
| 1 | `n=1` ⇒ нет манифеста и доп. сессий | C1 (defaults), C5/C6 (ветка n=1 и тест), существующие `stack.test.ts`/`cli-stack.test.ts` |
| 2 | `n>1` ⇒ ровно N сессий; aggregate — 0 | C5 (fake executor: `calls.length === n`), C6 |
| 3 | все узлы — `stackPermissions(role)`, никто не пишет | C5, C6 (permission-ассерты на `executor.inputs`) |
| 4 | aggregate проходит `parseVerdict`; `pass` только при полном покрытии | C3, C4 (unit), C5/C9 (integration) |
| 5 | любой `blocked` ⇒ run blocked; любой `failed` узел ⇒ phase failed | C3 (решение), C5/C6 (routing), C9 |
| 6 | `aggregateHash` и сортировка детерминированы при любом порядке | C4 (перестановки), C9 |
| 7 | hash/fingerprint до/после совпадают, иначе failed | C5 (guard + тесты на запись файла, правку SPEC, PLAN и `plan.json`) |
| 8 | `run.json` — единственный writer; commit-queue сериализует | C5 (валидный JSON после каждого коммита, один commit-путь) |
| 9 | resume: succeeded не повторяется, failed/interrupted повторяется; смена конфига/generation — `invalid_input`; mixed-mode re-entry — `invalid_input` | C7 (orphan-поколение, blocked-by-routing, R2/P10/P11) |
| 10 | `totalCost` = сумма узлов; aggregate 0; unknown ≠ 0; pending known zero, in-flight unknown | C5 (pending/in-flight/aggregate + снятие provisional sticky), C7 (retry priorCostKnown=false) |

### 1.3. Границы

| Модуль | Что с ним происходит | Кто единственный писатель |
|---|---|---|
| `src/v2/fanout.ts` (новый) | типы манифеста/узлов/агрегата, `planFanout`, `decideFanoutAggregate`, `aggregateFanout`, `assertFanoutManifest`, `formatFanoutProgress`, `renderFanoutRunSummary`, `FanoutCheckpointError` (`invalid_checkpoint`) | — (чистый модуль, без I/O) |
| `src/v2/config.ts` | `fanout` в `DeusConfig` и строгий парсер | — |
| `src/v2/stack.ts` | адаптер `runFanoutPhase` + ветки `plan_review`/`verifying`, `assertStackState`, `StackProgress` | `runStack` (run.json) |
| `src/v2/cli.ts` | `fanout: config.fanout` → `runStack`, печать node-событий | — |
| `src/v2/pipeline.ts` | только `writeRunSummary`: рендер fan-out таблицы из активного `state.stack.fanout` и всех `state.stack.lastFanout` (**РЕШЕНИЕ PLAN P7/P9**) | `persistRunState` |
| `src/__tests__/v2/*.test.ts` | новые тесты; существующие ожидания не меняются | — |
| `src/v2/README.md`, `SYSTEM_INVARIANTS.md` | docs delta | — |

Не трогаем: `card-stack.ts`, `card-checkpoint.ts`, `team.ts`, `swarm.ts`,
`verdict.ts`, `roles.ts`, `pipelines.ts`, `.opencode/agents/*`, V1.

**Почему `pipeline.ts` разрешён к минимальной правке.** SPEC §7.1 запрещает
встраивать fan-out в pipeline-execution («DAG нет»), но `run.md` пишет
`writeRunSummary`, и требование SPEC §4.11 («run.md: таблица узлов и строка
aggregate») иначе не выполнить без второго writer'а. Правка ограничена
рендером уже готовых `state.stack.fanout`/`state.stack.lastFanout`; исполнение
пайплайна не меняется.
Это единственное отступление от буквального «не трогать» — вынесено в
решения для plan-reviewer.

### 1.4. Решения PLAN (там, где SPEC оставляет выбор)

| # | Решение | Почему |
|---|---|---|
| P1 | Типы настроек — в `config.ts`, типы манифеста/узлов/агрегата — в `fanout.ts`; `fanout.ts` не импортирует `stack.ts` | нет цикла `stack ↔ fanout`; `config.ts` уже владеет границей `deus.json` |
| P2 | Один монотонный `state.stack.fanoutGeneration` (стартует с 0) | SPEC §4.10 требует «generation++», но не задаёт носитель; без счётчика номер неоткуда взять |
| P3 | `generation` входит в `stepId` узлов: `plan-review-g<gen>-node-<i>`, `verify-<card>-g<gen>-node-<i>`; aggregate — legacy-id `plan-review` / `verify-<card>` | новое поколение = новые слоты (нет перезаписи успешных узлов), C7 может отличить поколение по id; legacy-id aggregate сохраняет close-evidence без правок `acceptedCardsEvidence` (M2+M4) |
| P4 | Fan-out artifact: `fanout-plan_review.json\|.md`, `fanout-verifying-<cardId>.json\|.md` | буквальная форма SPEC §4.11 `fanout-<phase>[-<card>]` |
| P5 | Ошибки с `code`: `FanoutInputError` → `invalid_input` (в `config.ts`, рядом с парсером), `FanoutCheckpointError` → `invalid_checkpoint` (в `fanout.ts`) | CLI уже печатает `error: <code>: <message>` и ставит exit 1; прецедент — `TeamError`/`CardCheckpointError`; так `config.ts` не импортирует `fanout.ts` (нет цикла) |
| P6 | `null` в `seed` нормализуется в `0` | «null или целое ≥0, по умолчанию 0» (SPEC §4.1); иначе два разных представления одного смысла |
| P7 | Fan-out таблица в `run.md` рендерится в `writeRunSummary` из активного `state.stack.fanout` (если он есть) и всех сводок `state.stack.lastFanout`, с dedupe по `(phase, card)` и приоритетом активного манифеста | один writer, нет второго источника истины (см. 1.3). **Принято ревью 2026-12-10** как обоснованное минимальное отступление от §7.1; условие — зафиксировать исключение (сделано здесь и в C10) |
| P8 | Cost-модель волны: in-flight слот пишется в `state.steps` как `costKnown=false` (SPEC §8.3), а provisional-sticky снимается пересчётом после коммита: при `state.steps.every(isStepCostKnown)` адаптер ставит `state.costKnown = undefined`, и `saveRunState` пересчитывает его заново | прямой `costKnown=false` из in-flight навсегда отравляет sticky `state.costKnown` (`pipeline.ts:195-204`), и `--max-cost` не доходит до следующих фаз; отказ от записи in-flight ломает crash fail-closed. Пересчёт сохраняет и §8.3, и sticky для настоящих unknown (подробно §1.7) |
| P9 | `lastFanout` — массив компактных сводок (замена по `(phase, card)`); aggregate-слот получает legacy-id и `attempt = generation`, `priorCost:0`, `priorCostKnown:true` | таблица в `run.md` переживает очистку манифеста на `pass` и `changes_requested`→rework (M5/R1); blocked сохраняет манифест и в `lastFanout` не пишется (R9/R12); close-evidence находит aggregate (M4); `attempt>1` требует явного `priorCostKnown`, иначе `isStepCostKnown` навсегда false |
| P10 | **Mixed resume `n=1 → n>1` (R8):** новый fan-out-вход для `(phase, card)` при отсутствии активного манифеста отклоняется `invalid_input`, если в `state.steps` уже есть legacy-слот этого `(phase, card)` (`plan-review` / `verify-<card>`), а сводки в `lastFanout` для него нет. Проверка — **только при эффективном `n>1`** | такой слот создан одиночной сессией; legacy-id aggregate перезаписал бы его без нового attempt (SPEC §4.10) либо close-evidence нашёл бы старый failed-слот. Fanout-created aggregate всегда имеет сводку в `lastFanout`, поэтому не конфликтует; отказ fail-closed вместо догадки о миграции. При `n=1` проверка не выполняется — clean n=1 resume не ломается |
| P11 | **Mixed re-entry `n>1 → n=1` (R10):** если эффективный `n=1`, а для этого `(phase, card)` уже есть сводка завершённой fan-out-фазы в `lastFanout`, повторный вход в фазу (rework) — `invalid_input` | n=1-ветка ищет слот по legacy-id `verify-<card>`/`plan-review` и считает его свежим по `attempt`/`verifiedPlanHash` (`stack.ts:2091-2107`); aggregate P9 имеет тот же id и `attempt = generation`, поэтому старый `changes_requested` был бы переиспользован (SPEC §8.3). Отказ fail-closed вместо миграции; clean n=1 и смена режима между разными фазами не затрагиваются |

Открытых вопросов к пользователю нет: OQ1–OQ4 подтверждены и исполняются как
есть (C5 — только `runStack`; C1 — `review.angles`; C7 — `blocked` терминален;
C5 — одна волна N, overshoot ≤ N).

### 1.5. Альтернативы (кратко)

Из SPEC §7.4 приняты без изменений: N последовательных узлов (нет выигрыша),
LLM-агрегат (недетерминизм), память вместо checkpoint (потеря оплаченного),
переиспользование `swarm.ts` (последовательный handoff), DAG (его нет), разные
модели на узлы (вне §9), авто-уменьшение `n` (скрытая подмена конфига).
Добавлено планом: раскладка/агрегат внутри `stack.ts` вместо `fanout.ts` —
отклонено, deletion test показывает, что дедуп/precedence/coverage размажутся
по 2 300-строчному файлу; второй writer `run.md` — отклонён (см. 1.3).

### 1.6. Бюджет сложности

Один новый модуль + один адаптер + поля конфига/состояния + тесты. Новых
зависимостей, миграций, run kind, CLI-флагов, агентов, permission-правил нет.
`fanout.ts` целиком ≤ ~350 строк, каждая публичная функция без I/O. Deletion
test: удалить `fanout.ts` — раскладка, дедуп, precedence, coverage и canonical
hash размажутся по `stack.ts` и тестам; модуль оправдан.

### 1.7. Cost-модель волны (после ревью, Critical)

Проблема из отчёта: `saveRunState` (`pipeline.ts:107-116`) на каждом persist
делает `state.costKnown = isRunCostKnown(state)`, а `isRunCostKnown`
(`:195-204`) при `state.costKnown === false` возвращает false sticky. Если
писать in-flight слот как `costKnown=false` и вызывать `persistRunState` перед
сессией, первый же persist отравляет run навсегда — `executeStackStep`
(`stack.ts:1180-1187`) откажет под `--max-cost` на следующих фазах. Если
in-flight не писать вовсе, crash в окне сессии оставит pending known-zero, и
resume оплатит узел повторно, не зная о прошлой попытке.

Выбрана модель **P8** (epoch/пересчёт; она же вторая альтернатива отчёта):

| Момент | Что в `state.steps` | Что в `state.stack.fanout` | `state.costKnown` |
|---|---|---|---|
| pending до запуска | `costKnown:true`, `cost:0`, `error:"fanout node pending"`, `attempt:1` | узел `state:"pending"` | не меняется |
| перед `executor.run` | тот же слот → `costKnown:false`, `cost:undefined`, `error:"fanout node in-flight"` | узел `state:"inflight"`, persist | на persist станет `false` (provisional) |
| после ответа (known) | замена фактическим результатом; если `state.steps.every(isStepCostKnown)` → `state.costKnown = undefined` **до** persist | узел `state:"done"`, persist | пересчитывается `saveRunState` → `true`, только если весь ledger known |
| после ответа (unknown/ошибка) | результат с `costKnown:false` остаётся | `done` | остаётся `false` (настоящий unknown) |
| crash в окне | слот `costKnown:false`, `error:"fanout node in-flight"` | `inflight` | на диске `false` |
| resume, окно in-flight, `--max-cost` | — | — | фаза `failed` до сессии («cost is unknown…»), exit 1 |
| resume, окно in-flight, без cap | retry: `attempt+1`, `priorCost`=0, `priorCostKnown:false` | `inflight` → `running` | после коммита retry остаётся `false` (R3a) |
| завершённая волна, все known | все слоты known | `aggregated` | `true`; следующие фазы под `--max-cost` работают |

Почему это не ослабляет SPEC:
- §8.3 «перед сессией — unknown» выполняется буквально: слот в `state.steps`
  в окне сессии имеет `costKnown=false`.
- crash fail-closed сохраняется: на диске в окне — unknown, resume под
  `--max-cost` отказывает до сессии.
- R3a сохраняется: `priorCostKnown=false` у retry не даёт пересчёту вернуть
  `true` (`isPriorCostKnown` для `attempt>1` требует явного флага,
  `pricing.ts:162-170`), поэтому «поздний известный результат не стирает
  unknown прошлой попытки».
- Пересчёт `state.costKnown = undefined` делает только адаптер fan-out-фазы и
  только при `every(isStepCostKnown)`; это не «второй writer», а снятие
  provisional-флага перед тем же `persistRunState` (единственный writer).
- **Node-результат несёт явные prior-поля (R6):** первый запуск узла —
  `attempt:1`, `priorCost:0`, `priorCostKnown:true`; retry —
  `priorCost` прошлой попытки, `priorCostKnown:false`, если она была
  in-flight/unknown, иначе `true`. Без `priorCostKnown:true` у attempt 1
  `isPriorCostKnown` (`pricing.ts:162-170`) вернул бы `false` при заданном
  `priorCost`, `every(isStepCostKnown)` никогда не стал бы true, и known-волна
  не сняла бы provisional-sticky.

Отклонённая альтернатива отчёта — «provisional-флаг только в манифесте, слот
не трогать»: не выполняет буквальное §8.3 «перед сессией — unknown» и создаёт
второе представление unknown. Отклонено.

Тесты модели: (1) волна под `--max-cost` с known-результатами завершается, и
`isRunCostKnown(state) === true` (следующие фазы не отказывают); (2) fake
executor изнутри `run` читает `run.json` и видит слот `costKnown=false` +
`error:"fanout node in-flight"`, после волны — `costKnown=true`; (3) craft-resume
с in-flight слотом под cap → ноль сессий и `failed`; без cap → ровно retry
этого узла с `priorCostKnown=false`.

## 2. Порядок и инкрементальная верификация

Линейный граф (без циклов): `1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10`.
После **каждой** карточки `npm test` и `npm run typecheck` зелёные; существующие
ожидания `stack.test.ts`, `card-stack.test.ts`, `cli-stack.test.ts` не меняются
(SPEC §4.12). Пока fan-out не включён (`fanout` отсутствует / `n=1`), код идёт
старой веткой — промежуточные карточки не меняют поведение по умолчанию.

## 3. Карточки

### C1. fanout-config — конфиг и строгая валидация

**Type:** mechanical
**Files:** `src/v2/config.ts`, `src/__tests__/v2/config.test.ts`
**Status:** done (2026-12-10) — config tests 21/21, typecheck 0, `npm test` 1178/1178.

**Зачем.** SPEC §4.1/S6: `deus.json.fanout` сейчас не существует
(`config.ts:17-37` — `deus.json` знает `swarm`, `stepModels`,
`pipelineAgents`, но не `fanout`). Без типизированного разбора любая ошибка
конфига станет ошибкой в середине прогона или тихим no-op.

**Что.**
- `DeusConfig.fanout?: FanoutSettings`; `fanout` отсутствует → `undefined`.
- `fanout` присутствует → обе фазы резолвятся с дефолтами: `review`
  (`n:1`, `partition:"area"`, `seed:0`), `verify` (`n:1`,
  `partition:"angle"`, `seed:0`, `angles` — четыре угла по умолчанию).
- Валидация: `n` — целое `1..5` (`0`, `6`, `1.5`, `"2"` — ошибка);
  `review.partition` ∈ `area|angle`, `verify.partition` только `angle`;
  `seed` — `null` или целое ≥0 (`null` → `0`, P6); `angles` — 1..8
  уникальных непустых строк без `\r`/`\n`; `review.angles` обязателен при
  `review.partition="angle"` и `review.n>1`; неизвестный ключ внутри
  `fanout`/`review`/`verify` — ошибка, включая `fanout.plan`/`fanout.implement`.
- **Пул `angle` проверяется здесь (после ревью M1):** при `n>1` и
  `partition="angle"` требуется `n <= angles.length` для `review` и для
  `verify`. Пул известен из конфига, поэтому ошибка — `invalid_input` до любой
  сессии (S6, §8.1; закрывает R4: `verify.n=5` при дефолтных 4 углах падает на
  конфиге, а не после discover/plan/implement). Для `review.area` размер пула
  (карточки) известен только после planning — эта проверка остаётся в C5, и
  выполняется **до первой fan-out-сессии**, но после discover/planning, как
  разрешает SPEC §4.1/S6.
- Ошибки — `FanoutInputError` с `code: "invalid_input"`, объявлен в `config.ts`
  рядом с парсером (P5).

**Как.**
1. Объявить `FanoutSettings`/`FanoutPhaseSettings` (типы настроек живут здесь, P1).
2. Добавить `parseFanout`, по образцу `parseSwarm` (`config.ts:142-167`):
   whitelist ключей → понятная ошибка на неизвестный.
3. Разбор `angles` отдельной функцией (общая для review/verify).
4. Подключить в `loadConfig` рядом с `swarm`.
5. Тесты по образцу `config.test.ts`: позитивный блок + по одному негативу на
   каждое правило из §4.1, включая `n > angles.length` для `review.angle` и
   `verify.angle`, и отсутствие этого отказа при `n=1`.

**dependsOn:** нет.
**degradation.** Пользователь убирает блок `fanout` из `deus.json` — код идёт
`n=1`-веткой; миграции нет. Ошибка парсинга — fail-closed до любой сессии
(discover тоже не стартует), код `invalid_input`, exit 1.
**checks.**
- `node --import tsx --test src/__tests__/v2/config.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/config.ts src/__tests__/v2/config.test.ts`;
новых файлов нет, состояние не меняется.

---

### C2. fanout-layout — пул, `seed` и раскладка

**Type:** mechanical
**Files:** `src/v2/fanout.ts` (новый), `src/__tests__/v2/fanout.test.ts` (новый)
**Status:** done (2026-12-10) — fanout tests 11/11, typecheck 0, `npm test` 1189/1189.

**Зачем.** SPEC §4.2/§13.1: нужна детерминированная раскладка N узлов по пулу,
которую можно проверить чистой функцией и записать в манифест до первой сессии.

**Что.**
- `planFanout(pool: readonly string[], n: number, seed: number):
  FanoutNodePlan[]`, `FanoutNodePlan = { index: number; focus: string[] }`.
- Пул циклически сдвигается на `seed mod len(pool)`, затем режется на `n`
  непрерывных кусков: `start_i = floor(i*len/n)`, `end_i = floor((i+1)*len/n)`.
- Каждый элемент ровно в одном узле; размеры кусков отличаются ≤1; `n=1` даёт
  один узел с целым пулом; одинаковые `(pool,n,seed)` — одинаковая раскладка.
- `n<1`, нецелый `n`, `n>len(pool)`, пустой пул, `seed<0`/нецелый — `FanoutInputError`.
- Никакого I/O, `crypto`, git, executor: модуль импортирует только типы
  (`Verdict` из `verdict.ts` появится в C3; здесь — ничего лишнего).

**Как.**
1. Создать `src/v2/fanout.ts` с типами `FanoutNodePlan` и `planFanout`.
2. Тесты: покрытие (union = pool, пересечений нет, размеры), сдвиг `seed+1`,
   детерминизм, все отказы.
3. Пул для `area` (id карточек) и `angle` (angles) строит адаптер в C5/C6 —
   здесь только чистая функция над списком строк.

**dependsOn:** C1 (типы настроек; раскладка не зависит от формы `deus.json`,
но карточка не должна объявлять второй тип `n`).
**degradation.** Функция не вызывается при `n=1`; ошибка раскладки — до первой
сессии, `invalid_input`. `n > len(pool)` — явная ошибка, а не тихое уменьшение
`n` (SPEC §4.1). Для `angle` этот отказ обычно приходит раньше из C1; проверка
в `planFanout` остаётся defense-in-depth и покрывает `area` (пул карточек
известен только в C5).
**checks.**
- `node --import tsx --test src/__tests__/v2/fanout.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `rm -f src/v2/fanout.ts src/__tests__/v2/fanout.test.ts` (файлы
untracked до коммита, `git checkout` их не удалит — m9).

---

### C3. fanout-aggregate-verdict — кодовый fan-in: исход и precedence

**Type:** exploratory
**Status:** done (2026-12-10) — fanout tests 27/27, typecheck 0, `npm test` 1205/1205.

**Зачем.** SPEC §4.4–4.6/§4.8: aggregate — чистая кодовая функция; `pass` при
дырке в покрытии, `failed` узла, замаскированный под `blocked`, и
`blocked+plan`, ломающий `parseVerdict`, — главные способы соврать о качестве.

**Что.**
- Вход — discriminated union по узлам:
  `succeeded(verdict, focus) | failed(error, focus) | interrupted(focus)`,
  плюс `{ phase, partition, pool }`.
- `decideFanoutAggregate(...)` → `{ kind:"failed"; error }` **или**
  `{ kind:"aggregate"; name; defect; uncovered: CoverageGap[];
  normalization?: string }`.
- Правила: любой `failed`/`interrupted` узел → `failed` (сильнее дырки);
  любой `blocked` (включая `environment`) → `blocked`; иначе любой
  `changes_requested` → `changes_requested`; иначе `pass`.
- Precedence defect `spec > environment > plan > code`; для `blocked` при
  сильнейшем `plan` — нормализация в `code` + детерминированная строка
  `fanout: aggregate defect plan normalized to code (blocked cannot carry plan)`.
- Покрытие: `area` полное только если каждая область пула назначена ровно
  одному узлу и ни один узел с этой областью не вернул `blocked(environment)`;
  иначе `blocked(environment)` + `CoverageGap` (`area`, `node`, `reason`) даже
  при всех `pass`. `angle` — union focus = pool, непроверенные углы узла с
  `blocked(environment)` дают `blocked(environment)`.
- Решение не строит findings/evidence/текст — это C4.

**Как.**
1. Типы `FanoutNodeOutcome`, `CoverageGap`, `FanoutAggregateDecision`.
2. Реализовать решение без ветвлений по строковым именам фаз — передавать
   `partition` явно.
3. Табличные тесты по каждой строке SPEC §4.4 и каждому precedence-примеру
   §8.2 (включая `blocked(code)+changes(spec)`, `blocked(environment)+changes(plan)`,
   `changes(code)+changes(plan)`, `blocked(code)+changes(plan)`).
4. Тест «area с пропущенной областью (чистая функция) → `blocked(environment)`,
   даже если все узлы `pass`».

**dependsOn:** C2 (тип раскладки и валидация пула).
**degradation.** Функция вызывается только при `n>1` (C5). При неизвестном
исходе узел не участвует в решении, а фаза `failed` — fail-closed; apply не
запускается. Ошибка в покрытии никогда не даёт `pass`.
**checks.**
- `node --import tsx --test src/__tests__/v2/fanout.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/fanout.ts src/__tests__/v2/fanout.test.ts
|| true`; если файлы ещё untracked — `rm -f` ими (m9).

---

### C4. fanout-aggregate-merge — findings, evidence, canonical hash

**Type:** mechanical
**Files:** `src/v2/fanout.ts`, `src/__tests__/v2/fanout.test.ts`
**Status:** done (2026-12-10) — fanout tests 37/37, typecheck 0, `npm test` 1215/1215.

**Зачем.** SPEC §4.7: aggregate должен проходить `parseVerdict` и быть
воспроизводимым побайтово; без дедупа и канонической сортировки одинаковый
набор вердиктов даёт разные артефакты и разные `aggregateHash`.

**Что.**
- `aggregateFanout(input)` → `{ kind:"failed"; error }` |
  `{ kind:"verdict"; verdict: Verdict; text: string; artifact: FanoutArtifact;
  aggregateHash: string }`; внутри вызывает `decideFanoutAggregate` (C3).
- Findings: дедуп по `(file, line ?? 0, problem)`; severity = максимум;
  `required_change` — от сильнейшего узла (severity → defect precedence →
  меньший индекс); сортировка severity (critical→info), `file`, `line`
  (`undefined`=0), `problem`.
- Evidence: конкатенация в порядке узлов, точные дубли после `trim` удаляются;
  синтетические строки покрытия и нормализации — в конце, детерминированно
  (`fanout coverage: area "<id>" was not verified by node <index> (<причина>)`).
- `text` — **один компактный канонический JSON** (фиксированный порядок ключей
  `verdict, defect, findings, evidence`, без пробелов), пригодный для
  `parseVerdict(text)` на resume (после ревью m2; human-rendering
  `formatVerdict` — только в artifact, не в `text`); `aggregateHash` — SHA-256
  байтов этого же JSON через `node:crypto`.
- Выход обязан пройти `parseVerdict`: `pass` без findings; `changes_requested`
  ≥1 finding; `blocked` — finding или evidence. Если вход не даёт валидного
  aggregate — явная ошибка фазы, не «починенный» verdict.

**Как.**
1. Реализовать дедуп/сортировку/склейку поверх решения C3.
2. `canonicalAggregateJson`: объект собирается с фиксированным порядком ключей
   (`verdict, defect, findings, evidence`), `JSON.stringify` без пробелов.
3. Тесты: дубль → одна запись; severity=max; required_change от сильнейшего;
   evidence без дублей; порядок; одинаковый вход в 3 перестановках → тот же
   `text` и `aggregateHash`; `parseVerdict(text)` проходит для каждой строки §5;
   `blocked+plan` не появляется; `text` не содержит markdown (m2).

**dependsOn:** C3.
**degradation.** При невалидном выходе — фаза `failed`, aggregate не выдаётся,
apply не запускается (fail-closed). Артефакт пишется только после успешного
`parseVerdict`.
**checks.**
- `node --import tsx --test src/__tests__/v2/fanout.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/fanout.ts src/__tests__/v2/fanout.test.ts
|| true`; untracked-хвост — `rm -f` (m9).

---

### C5. stack-fanout-plan-review — адаптер `plan_review` ×N

**Status:** done (2026-12-10) — fanout tests 21/21, stack tests 95/95, typecheck 0, `npm test` 1236/1236.
**Type:** exploratory

**Зачем.** SPEC §4.3/§4.9–4.11/§4.8: stack сейчас делает один reviewer-шаг и
один `parseVerdict` (`stack.ts:1628-1710`). Нужен единственный владелец
состояния фазы, который проведёт N read-only сессий, сериализует записи,
проверит read-only guard и применит существующий routing.

**Что.**
- `RunStackOptions.fanout?: FanoutSettings`.
- **Ранняя проверка манифеста (R2)** — до ветвления `n>1`/else, в обеих фазах:
  если `state.stack.fanout` активен, эффективный конфиг (включая `n=1`)
  сверяется с манифестом; расхождение — `invalid_input` до сессии. Одиночная
  ветка при активном манифесте не запускается никогда, иначе resume с `n=1`
  открыл бы сессию поверх fan-out-чекпоинта.
- `runFanoutPhase` (в `stack.ts`) для `plan_review` при `review.n>1`:
  1. раскладка `planFanout` по пулу `review.area` (id карточек принятого плана
     в порядке `PLAN.md`) или `review.angles`. Для `area` `n > len(pool)` —
     `invalid_input` **до первой fan-out-сессии** (discover/planning уже могли
     пройти, SPEC §4.1/S6); для `angle` отказ уже случился в C1;
  2. N `PipelineStepDef` с тем же агентом `reviewer`,
     `stackPermissions("reviewer")`, step id
     `plan-review-g<gen>-node-<i>` (P3 — generation в id, M2), промпт =
     базовый reviewer-промпт + `## Focus` + **обязательное правило R3**:
     «Ты видишь весь PLAN.md. Critical-проблему вне своего focus обязан
     вернуть finding'ом с пометкой `outside focus`; не игнорируй её» (M7);
  3. preflight: существующий preflight `runStack` (`stack.ts:1261-1282`) уже
     проверяет модели reviewer/verifier до discover и даёт «0 сессий» (m1);
     адаптер дополнительно вызывает `preflightCostCap` по N node-моделям как
     defense-in-depth, но не полагается на него для acceptance;
  4. до волны — `checkFanoutWaveBudget`: `isRunCostKnown`/`totalCost < maxCost`;
     `budget.maxSteps`: `usage.sessions + remaining <= maxSteps`, где
     `remaining` — число узлов, которые ещё будут запущены (первый вход — `N`,
     resume — только pending/inflight, R13), иначе отказ; `budget.maxCost`:
     остаток > 0. Одна функция на C5/C6/C7;
  5. до первой сессии — `hashBefore` (`readApprovedSpec`/`readCheckedPlan`),
     `fingerprintBefore` (`stackFingerprint`; `undefined` → фаза `failed` **до
     сессий**, SPEC §4.9); на первом входе `generation = (fanoutGeneration ?? 0) + 1`,
     при resume с манифестом берётся `manifest.generation` без инкремента; манифест
     `planned` с `nodes[].state:"pending"`, pending-слоты
     (`status:"failed"`, `error:"fanout node pending"`, `cost:0`, `costKnown:true`,
     `attempt:1`) и **`state.stack.agentUsage ??= emptyAgentUsage()` до записи
     слотов** (M3: иначе legacy `deriveAgentUsage`, `stack.ts:1332-1337`,
     посчитает N фантомных сессий), затем один `persistRunState`;
  6. одна волна N `executor.run` в одном worktree. Cost-модель §1.7/P8: перед
     вызовом слот → `costKnown:false`, `cost:undefined`,
     `error:"fanout node in-flight"`, узел манифеста → `inflight`, persist;
     после ответа — commit-queue (замена слота фактическим результатом →
     `writeStepArtifact` → `persistRunState`), и при
     `state.steps.every(isStepCostKnown)` — `state.costKnown = undefined` перед
     persist, чтобы provisional-unknown не стал sticky. Abort → слот
     `status:"failed"`, `error:"run interrupted"` (`StepExecution.status` не
     знает `interrupted`, `types.ts:91`, m3);
  7. node-уровень: невалидный JSON/таймаут/ошибка исполнителя → узел `failed`,
     `parseVerdict` валидного текста → `verdict`; `ok`-узлы сохраняются;
     `blocked` валидного узла — `succeeded` (resume его не повторяет).
     Результат узла несёт явные prior-поля (R6): `attempt:1`,
     `priorCost:0`, `priorCostKnown:true`; retry — `priorCost` прошлой попытки
     и `priorCostKnown:false`, если она была in-flight/unknown (§1.7);
     `costKnown` результата вычисляется существующим `isCostKnown(result)`
     (`pricing.ts`), unknown не превращается в `$0`;
  8. после волны: hash/fingerprint guard (любое расхождение или
     `fingerprint undefined` → `failed`), `aggregateFanout`; синтетический
     aggregate-`StepExecution` с legacy-id `plan-review` (P9/M4) и полными
     обязательными полями (`stepId`, `agent`=reviewer, `role:"reviewer"`,
     `model`=модель узлов, `sessionID:""`, `status:"succeeded"`, `text`
     (канонический JSON), `transcript`=text, `cost:0`, `costKnown:true`,
     `attempt:generation`, `priorCost:0`, `priorCostKnown:true`,
     `startedAt`/`endedAt`, `durationMs:0`, `permissionDecisions:[]`, `verdict`);
     `writeStepArtifact` для aggregate (ссылка в `run.md` не битая, m4),
     legacy `plan-review.md` через `writePlanReviewArtifact` из aggregate (m7),
     `fanout-plan_review.json|.md`; сводка в `lastFanout` — **только** если
     routing outcome не `blocked` (R12), замена по `(phase, card)`;
  9. routing вычисляется из aggregate и счётчиков **до** очистки манифеста
     (чистая функция): `pass` → `implementing`; `changes_requested` → один
     `planning` (`planRework`); повторный `changes_requested` (или
     `planRework=1`) → **`blocked`**; `blocked` → `finish("blocked")`;
     `failed` узла → `finish("failed")`;
  10. `fanoutGeneration`: новый вход в фазу после rework — `+1`, новые node-id.
      **Если routing outcome `blocked`** — манифест остаётся `aggregated`
      с aggregate, `lastFanout` не пишется, run `blocked` (R9; resume вернёт
      blocked без сессий). **Иначе (`pass` или `changes_requested`→rework)**
      — одним изменением состояния: сводка в `lastFanout`, затем очистка
      `fanout`, затем routing (R1). `failed`/`interrupted` манифест сохраняют.
- **Манифест уже `aggregated` (R9):** при входе в фазу (в т.ч. resume после
  blocked-by-routing) узлы не запускаются: hash/fingerprint сверяются с
  `hashBefore`, routing пересчитывается по сохранённому aggregate и счётчикам,
  run возвращает тот же терминальный `blocked` без сессий.
- `agentUsage` узлов пополняется существующим `recordAgentUsage`; aggregate-слот
  (`sessionID:""`, `cost:0`) в usage не попадает и `totalCost` не меняет.
- `assertStackState` валидирует `fanout`/`lastFanout` **до ранних return**
  (`stack.ts:363-392`, m10), `fanoutGeneration` — неотрицательное целое (R5),
  требует `manifest.phase === state.phase` и совпадения набора
  `manifest.nodes[].stepId` со слотами своего поколения (R4);
  `invalid_checkpoint` на структурно битом, чужом или неполном манифесте.
- `deriveAgentUsage` дополнительно пропускает слоты с
  `error === "fanout node pending"` (M3, вторая половина защиты для resume
  чекпоинта без `agentUsage`).
- `StackProgress`: `fanout-node-start/end`, `fanout-aggregate`.
- n=1/`review.n=1` — существующая ветка без изменений **при отсутствии
  активного манифеста и сводки fan-out** для этой фазы; при активном
  манифесте — `invalid_input` (R2), при завершённой fan-out-фазе — `invalid_input`
  (P11/R10).

**Как.**
1. Типы манифеста (`nodes[].state`, `generation`, `hashBefore/After`,
   `fingerprintBefore/After`), `FanoutSummary` и `assertFanoutManifest` — в
   `fanout.ts` (P1), без `StepExecution`: только `stepId/index/focus/status/...`.
2. Добавить `fanout?`, `lastFanout?`, `fanoutGeneration?` в `StackCore`
   (`stack.ts:83`) и `fanout?` в `RunStackOptions`.
3. Реализовать `runFanoutPhase` как отдельную функцию, вызываемую из ветки
   `plan_review`; старый код ветки сохранить как `else`-путь.
4. Переиспользовать: `writeStepArtifact`, `persistRunState`, `totalCost`,
   `isRunCostKnown`, `isStepCostKnown`, `emptyAgentUsage`, `usageOf`,
   `readApprovedSpec`, `readCheckedPlan`, `stackFingerprint`,
   `writePlanReviewArtifact` (существующий), `preflightCostCap`.
5. Тесты в `stack.test.ts` (новый `describe`, **все fanout-тесты на
   `gitRepo()`** — M8): 3 сессии, permission-ассерты, нет 4-й сессии,
   pending/in-flight в `run.json`, снятие provisional cost-known,
   `priorCostKnown:true` у attempt 1 (R6), pass/changes/blocked routing,
   invalid node, fingerprint-мутация, hash-мутация SPEC/PLAN,
   hash-мутация `plan.json` (m6), `n > cards` без fan-out-сессии,
   `maxSteps < N`, non-git → failed до node-сессий, generation+1 после plan
   rework (m5), **plan_review `changes_requested` → planning → plan_review
   gen+1:** старый манифест не переиспользован, в `lastFanout` **одна**
   сводка plan_review с generation g2 (замена по `(phase, card)`, R11),
   `run.md` содержит таблицу g2, orphan-правило не срабатывает (R1);
   **plan_review второй `changes_requested` → `blocked` → resume 0 сессий**
   и статус `blocked` (R9); **`manifest + review.n=1` →
   `invalid_input`, 0 сессий** (R2); **частичный resume: 2 succeeded +
   1 pending, `maxSteps = N = 3` не отказывает** (R13); лишний/недостающий
   node-слот поколения → `invalid_checkpoint` (R4); `fanoutGeneration` вне
   `integer ≥0` → `invalid_checkpoint` (R5); правило `outside focus` в
   промпте (M7); n=1 без манифеста.

**dependsOn:** C1, C4.
**degradation.** Любая ошибка конфига/раскладки/budget — до сессии,
`invalid_input`/`failed` без расхода. Guard недоступен (не git) — `failed`;
молчаливого пропуска нет. **Смена конфига при активном манифесте —
`invalid_input`** (M6): `n=1` выключает fan-out только для нового run без
манифеста; чтобы отказаться от незавершённой fan-out-фазы, нужен новый run
(манифест авторитетен, SPEC §4.1/§4.10).
**checks.**
- `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts`
- `node --import tsx --test src/__tests__/v2/stack.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/stack.ts src/__tests__/v2/stack.test.ts
|| true`; `src/v2/fanout.ts`/`fanout.test.ts` могли остаться untracked —
`rm -f src/v2/fanout.ts src/__tests__/v2/fanout.test.ts` (m9). `fanout` в
`deus.json` старым кодом не читается; run-каталоги с манифестами —
перезапуск.

---

### C6. stack-fanout-verify — `verifying` ×N по углам и C12

**Type:** exploratory
**Status:** done (2026-12-10) — verify-fanout tests 12/12, fanout pattern 33/33, stack tests 107/107, typecheck 0, `npm test` 1248/1248.

**Зачем.** SPEC §4.6/§4.8/S1/S5: verify — основной сценарий; здесь решается
C12 (`blocked`, включая `blocked(environment)`, останавливает run) и routing
`changes_requested` по defect.

**Что.**
- Ранняя проверка активного манифеста — та же, что в C5, **до** ветвления
  `verify.n>1`/else (R2): расхождение конфига, включая `verify.n=1`, —
  `invalid_input` до сессии.
- Для `verify.n>1`, `partition:"angle"` (другой не проходит валидацию C1;
  `n <= angles.length` уже проверен C1):
  - узел получает весь diff, gate evidence и свой `focus` (углы), плюс то же
    правило R3 про critical вне focus (M7);
  - step id `verify-<card>-g<gen>-node-<i>` (M2), агент `verifier`,
    `stackPermissions("verifier")`;
  - манифест фазы `verifying` c `card`; артефакт
    `fanout-verifying-<cardId>.json|.md`;
  - aggregate-слот получает **legacy-id `verify-<card>`** (P9/M4), чтобы
    `acceptedCardsEvidence` и `writeCloseReport` (`stack.ts:1068-1090`) нашли
    вердикт; поля — те же обязательные, что в C5 (`attempt = generation`,
    `priorCost:0`, `priorCostKnown:true`);
  - из aggregate пишутся существующие артефакты
    `card-NN-<id>-verification.md` (+ `card-NN-<id>-diff.md` остаётся от
    implement-шага) — legacy-имена сохраняются, замена intentional (m7);
  - `verifiedPlanHash` обновляется после aggregate; `generation` растёт на новом
    входе после rework, node-id нового поколения новые (старые вердикты не
    переиспользуются);
  - routing вычисляется из aggregate и счётчиков **до** очистки манифеста:
    `pass` → следующая карточка/`closing`; `changes_requested + code` →
    один card rework, повторный → `blocked`; `changes_requested + plan` →
    `replanning` один раз, повторный → `blocked`; `changes_requested +
    spec|environment` → `blocked`; `blocked` → `finish("blocked")`;
    `failed` узла → phase `failed`, resume; abort → узел `failed` +
    `error:"run interrupted"`, run `interrupted` (m3);
  - **`pass` и `changes_requested`→rework закрывают фазу:** сводка в
    `lastFanout`, затем `fanout` очищается одним изменением состояния, затем
    rework/routing (R1). Следующий вход после card rework получает
    `generation+1` и не видит старый манифест;
  - **`changes_requested`, маршрутизированный в `blocked`** (spec/environment,
    исчерпанный rework), **не закрывает фазу**: манифест остаётся
    `aggregated`, `lastFanout` не пишется, run `blocked` (R9). Resume такого
    прогона возвращает `blocked` без сессий (OQ3, SPEC §4.10);
  - **mixed resume `n=1 → n>1` (R8/P10, только при `n>1`):** если для
    `(verifying, card)` уже есть legacy-слот `verify-<card>` без сводки в
    `lastFanout` (создан одиночной сессией), включение fan-out —
    `invalid_input` до сессий; aggregate со своим legacy-id тогда никогда не
    сталкивается с чужим слотом;
  - **mixed re-entry `n>1 → n=1` (R10/P11):** если эффективный `n=1`, а для
    `(verifying, card)` уже есть сводка fan-out-фазы, повторный вход в фазу —
    `invalid_input` до сессий. Иначе n=1-ветка нашла бы aggregate по
    `verify-<card>`, приняла бы его за свежий по `attempt = generation`
    (`stack.ts:2091-2107`) и переиспользовала старый `changes_requested`
    (SPEC §8.3).
- `blocked(environment)` любого узла → run `blocked`, exit 2, apply/merge не
  вызываются; исключения «environment с независимым evidence» нет.
- После `pass` close-prompt/report видят aggregate через `verify-<card>`;
  сводка фазы пишется на `pass` и `changes_requested`→rework, но не на
  blocked (см. routing выше); фикстура «pass → closing» — в C9.

**Как.**
1. Вынести общую часть волны C5 в `runFanoutPhase` с параметром фазы, чтобы
   verify и plan_review не дублировали preflight/манифест/guard/cost-модель
   (без нового слоя).
2. Промпт узла = `buildStackVerifierPrompt(...)` + секция `## Focus` + правило
   `outside focus`; gate evidence и diff — те же, что у одиночного verify.
3. Переиспользовать существующий routing `verifying` (`stack.ts:2144-2212`),
   заменив источник verdict на aggregate; счётчики `cardRework`/
   `cardPlanRework`/`verifiedPlanHash` не менять.
4. Тесты (на `gitRepo()`): 3 узла/4 угла и полное покрытие;
   `blocked(environment)` → blocked; три ветки `changes_requested`; generation
   после card rework; node failure; aggregate находится по `verify-<card>` и
   `card-NN-*-verification.md`/`card-NN-*-diff.md` не битые (m7); правило
   `outside focus` в промпте узла (M7); **verify `changes_requested(code)` и
   `(plan)` → rework → `verifying` gen+1** с проверкой, что старый манифест не
   использован, `run.md` содержит plan_review-сводку и последнюю verify-сводку,
   orphan не срабатывает (R1); **verify `changes_requested + spec`/`environment`
   → `blocked` → resume 0 сессий** (R9); **verify `changes_requested(code)` при
   исчерпанном `cardRework` → `blocked` → resume 0 сессий** (R9); **mixed rework
   `n>1 → n=1` → `invalid_input`, 0 сессий, не stale-blocked** (R10);
   **mixed resume `n=1 → n>1` → `invalid_input`, 0 сессий** (R8).

**dependsOn:** C5.
**degradation.** `verify.n=1` — существующая ветка **при отсутствии активного
манифеста** (R2). Любой `blocked` — терминал
(OQ3): resume не открывает сессий, повтор — новый run. При rate-limit узла —
узел `failed`, resume; overshoot cap ≤ N (OQ4). Смена `verify.n/angles/seed`
при активном манифесте — `invalid_input` (C7).
**checks.**
- `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts`
- `node --import tsx --test src/__tests__/v2/stack.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/stack.ts src/__tests__/v2/stack.test.ts
|| true`; untracked `src/v2/fanout.ts`/`fanout.test.ts` — `rm -f` (m9).
`verify.n` в конфиге старым кодом не читается.

---

### C7. stack-fanout-resume — checkpoint, crash-окна и стоимость

**Type:** exploratory
**Status:** done (2026-12-10) — fanout tests 38/38, fanout pattern 43/43, stack tests 117/117, typecheck 0, `npm test` 1259/1259.

**Зачем.** SPEC §4.3/§4.10/S4: «не повторять оплаченное» и «unknown ≠ $0» —
места, где fan-out может молча потерять деньги или выдать `pass` после crash.

**Что.**
- Resume с активным манифестом: та же фаза → сохранённые назначения; hash/
  fingerprint сверяются с `hashBefore` (несовпадение — `failed` до сессии);
  эффективные `n/partition/seed/angles`/`generation` не совпадают —
  `invalid_input` до сессии (включая случай «конфиг выключил fan-out» —
  манифест авторитетен, M6). Проверка выполняется **до** выбора
  `n>1`/одиночной ветки (R2), поэтому `n=1` при активном манифесте не
  открывает сессию.
- Mixed resume `n=1 → n>1` (R8/P10, проверка только при эффективном `n>1`):
  legacy-слот `plan-review`/`verify-<card>` без сводки в `lastFanout` —
  `invalid_input` до сессий; fanout-created aggregate (со сводкой) конфликтом
  не считается.
- Mixed re-entry `n>1 → n=1` (R10/P11): при эффективном `n=1` и наличии
  сводки fan-out для этого `(phase, card)` повторный вход в фазу —
  `invalid_input` до сессий; clean n=1 и другая фаза не затрагиваются.
- Orphan-поколение (M2/R4): если манифеста нет, то любой node-слот с
  `g<gen>` из id, где `gen > max(lastFanout.map((item) => item.generation))`
  (или `0`, если сводок нет), — `invalid_checkpoint` до сессий; если манифест
  есть, то набор node-слотов поколения `manifest.generation` обязан **точно
  совпадать** с набором `manifest.nodes[].stepId`: лишний, недостающий или
  дублирующийся слот — `invalid_checkpoint` (SPEC §4.10 «узел без манифеста»).
  Нормальное завершение (слоты поколения ≤ максимума, сводка агрегирована)
  ошибкой не является; нормальный rework-вход разрешён, потому что
  `changes_requested` пишет `lastFanout` до очистки манифеста (R1).
- succeeded-узел не повторяется (включая валидный `blocked` — узел `succeeded`);
  failed/interrupted повторяются в **новом** слоте `attempt+1` с `priorCost`
  прежней попытки и `priorCostKnown=false`; повтор в том же поколении не
  перезаписывает успешный узел.
- Crash до запуска сессии: pending known-zero (`error:"fanout node pending"`),
  resume под `--max-cost` возможен; pending не считается сессией в
  `deriveAgentUsage` (M3).
- Crash в окне сессии: слот `costKnown:false`,
  `error:"fanout node in-flight"` (§8.3, §1.7). Resume под `--max-cost` —
  фаза `failed` до сессии; без cap — retry этого узла с `priorCostKnown=false`,
  после чего run остаётся cost-unknown (R3a, sticky не пересчитывается).
- **Явные cost-ассерты (R14):** после known-волны `isRunCostKnown(state)
  === true`; после retry с unknown-prior (даже если сам retry known)
  `isRunCostKnown(state) === false` и `state.costKnown === false`; контрольный
  known-prior retry — `true`. Иначе регрессия R3a не ловится.
- Завершённая волна, все результаты known: `state.costKnown` не остаётся
  `false` (P8/§1.7) — следующие фазы под `--max-cost` исполняются; при
  `--max-cost` unknown любого узла после волны → phase `failed`; без cap —
  `unknown` в артефактах и `run.json`, не `$0`.
- Abort во время волны: узел `status:"failed"`, `error:"run interrupted"`
  (тип `StepExecution` не знает `interrupted`, m3), run `interrupted`; resume
  повторяет этот узел, succeeded — нет.
- `blocked` aggregate **и blocked-by-routing** (R9): манифест сохраняется в
  `aggregated`; resume не открывает сессий, проверяет hash/fingerprint против
  `hashBefore` и возвращает тот же `blocked`. Это покрывает verify
  `changes_requested + spec|environment` и исчерпанный `cardRework`/
  `cardPlanRework`; OQ3 выполняется для всех blocked-выходов, а не только для
  валидного `blocked`-вердикта.
- Aggregate-слот на resume: `parseVerdict(text)` должен совпадать с `verdict`
  и со сводкой этого `(phase, card)` в `lastFanout`, иначе
  `invalid_checkpoint`/`failed`; `attempt = generation`,
  `priorCostKnown:true`, поэтому пересчёт cost-known не ломается.

**Как.**
1. Валидация манифеста, `lastFanout` и `fanoutGeneration` (неотрицательное
   целое, R5) при загрузке — до ранних return `assertStackState` (m10), с
   проверкой `manifest.phase === state.phase` и точного набора
   `manifest.nodes[].stepId` (R4); ранняя проверка вызывается до ветвления
   `n>1`/else (R2).
2. Явная функция «что запускать»: `pending` — узлы манифеста в состоянии
   `pending`/`inflight` (последние — как unknown), она же используется первым
   входом (все pending). Если `manifest.status === "aggregated"` — узлы не
   запускаются: hash/fingerprint сверяются, routing пересчитывается, run
   возвращает тот же терминальный `blocked` (R9).
3. Orphan-проверка поколений по regex `-g(\d+)-node-` на `state.steps`:
   граница по максимуму `lastFanout` и точное сравнение набора stepId с
   манифестом (R4).
4. Тесты на `gitRepo()` + crafted `resume`: node 2 failed, node 1 succeeded →
   resume вызывает только node 2 с attempt 2; abort; in-flight под cap → 0
   сессий и `failed`; in-flight без cap → retry с `priorCostKnown=false` и
   явным assert `isRunCostKnown === false` / `state.costKnown === false`
   (R14); частичный resume (2 succeeded + 1 pending) под `maxSteps = N` не
   отказывает (R13); blocked-by-routing resume → 0 сессий (R9);
   смена `seed` в конфиге; orphan-поколение; `manifest + n=1` → `invalid_input`
   и 0 сессий (R2); `fanoutGeneration` вне `integer ≥0` → `invalid_checkpoint`
   (R5); лишний/дублирующий node-слот → `invalid_checkpoint` (R4); mixed
   `n=1 → n>1` → `invalid_input` (R8); чекпоинт без `agentUsage` с
   pending-слотами и `maxSteps = N` не отказывает (M3).
5. `n=1` не создаёт манифест и не проходит этот код.

**dependsOn:** C6.
**degradation.** При отказе resume под `--max-cost` пользователь запускает с
`--no-max-cost` или новый run — явное действие, не тихий обход. Битый манифест
не «лечится» догадкой: `invalid_checkpoint`. Run, ставший cost-unknown после
retry (R3a), до конца живёт без cap — это цена честного unknown.
**checks.**
- `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts`
- `node --import tsx --test src/__tests__/v2/stack.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/stack.ts src/__tests__/v2/stack.test.ts
|| true`; untracked fanout-файлы — `rm -f` (m9); незавершённые run-каталоги с
манифестами — новый run.

---

### C8. cli-fanout-plumbing — конфиг в `runStack`, прогресс, `run.md`

**Type:** mechanical
**Files:** `src/v2/cli.ts`, `src/v2/pipeline.ts`, `src/v2/stack.ts`,
`src/v2/fanout.ts`, `src/__tests__/v2/cli-stack.test.ts`,
`src/__tests__/v2/stack.test.ts`, `src/__tests__/v2/fanout.test.ts`

**Status:** done (2026-12-10) — fanout tests 45/45, fanout pattern 46/46, stack tests 120/120, cli-stack 10/10, typecheck 0, `npm test` 1269/1269; `fanout.ts` 803 lines.

**Зачем.** SPEC §4.1/§4.11: единственный вход — `deus.json`, флагов нет; CLI
обязан печатать `[stack] plan review node i/N — …` / `[stack] verify … node i/N`,
а `run.md` — таблицу узлов и строку aggregate.

**Что.**
- `config.fanout` передаётся в `runStack({ fanout: config.fanout, ... })`
  (в т.ч. на resume — сравнение с манифестом делает C7).
- `printStackProgress` печатает `fanout-node-start/end`, `fanout-aggregate`.
  Форматирование строк — **чистая `formatFanoutProgress(event)` в `fanout.ts`**
  (R7): она возвращает ровно `[stack] plan review node i/N — …` /
  `[stack] verify <card> node i/N — …` (SPEC §4.11), CLI только печатает
  результат. Поэтому форматтер тестируется без CLI и приватной функции
  (`cli.ts:891`).
- `writeRunSummary` добавляет блок fan-out из активного
  **`state.stack.fanout`** (если он есть) **и всех сводок
  `state.stack.lastFanout`** (P7/P9, M5) с **dedupe по `(phase, card)`** и
  приоритетом активного манифеста (R12): таблица
  `index | focus | verdict | defect | cost | model` + строка aggregate;
  существующие stack-поля сохраняются. Рендер — чистая функция в `fanout.ts`.
  Поэтому таблица переживает очистку манифеста при `pass`/`changes_requested`.
- Exit codes не меняются (`stackExitCode`).

**Как.**
1. Одна строка в вызове `runStack` + тип в `RunStackOptions` (уже добавлен C5).
2. Добавить `case` в `printStackProgress`, который зовёт
   `formatFanoutProgress`; сама строка-формат живёт в `fanout.ts` (R7).
3. `renderFanoutRunSummary(manifest | summaries)` в `fanout.ts`; вызов из
   `writeRunSummary` после stack-строк (минимальная правка, исключение P7
   зафиксировано в §1.4 и C10).
4. Тесты: конфиг доходит до `runStack` — через `loadConfig` + `runStack` с
   fake executor; прогресс — **через `onProgress` в `stack.test.ts`**
   (события `fanout-node-start/end`, `fanout-aggregate`, `i/N`) **и отдельно
   `formatFanoutProgress` в `fanout.test.ts`** — точные строки SPEC §4.11
   для plan_review и verify (R7); `run.md` содержит таблицу и aggregate и
   **после** выхода из фазы (M5): plan_review-сводка + последняя verify-сводка
   после rework (R1); **blocked-прогон даёт ровно одну таблицу** своей фазы —
   активный манифест вытесняет сводку, а сводка на blocked не пишется (R12).

**dependsOn:** C5 (нужны манифест, события и `lastFanout`).
**degradation.** Если CLI не печатает node-строки (старый вызов), функциональность
не страдает: `run.json` и артефакты — источник истины. Ошибка рендера `run.md`
не должна валить фазу: рендер детерминированный и без I/O, ошибок не бросает.
**checks.**
- `node --import tsx --test src/__tests__/v2/fanout.test.ts`
- `node --import tsx --test src/__tests__/v2/cli-stack.test.ts`
- `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts`
- `npm run typecheck`
- `npm test`
**rollback.** `git checkout -- src/v2/cli.ts src/v2/pipeline.ts
src/v2/stack.ts src/v2/fanout.ts src/__tests__/v2/cli-stack.test.ts
src/__tests__/v2/stack.test.ts src/__tests__/v2/fanout.test.ts || true`;
untracked fanout-файлы — `rm -f` (m9).

---

### C9. fanout-dod-fixture — интеграционные фикстуры DoD §8.5

**Type:** mechanical
**Files:** `src/__tests__/v2/stack.test.ts` (новый `describe`; ожидания других
тестов не меняются)

**Зачем.** SPEC §8.5: DoD проверяется на фикстуре, а не на отдельных юнитах;
нужен сквозной прогон обеих фаз через `runStack` с fake executor.

**Что.**
- Все fanout-тесты (C5–C9) строятся на `gitRepo()`
  (`stack.test.ts:52`), а не на `baseOptions`-`tempDir`: `stackFingerprint` в
  non-git возвращает `undefined`, и guard обязан дать `failed` (M8). `workDir`
  и `projectDir` — существующий git-репозиторий с `.gitignore` `.deus/`.
- Фикстура 1: план из 3 карточек, `review.n=3, partition=area`; 3 валидных
  вердикта; aggregate детерминирован и проходит `parseVerdict`; fingerprint
  до/после совпадает; у каждого узла есть cost/model/sessionID; ровно 3 сессии;
  один узел возвращает critical-находку **вне focus** — она в aggregate (R3).
- Фикстура 2: verify-фаза, `verify.n=3`, 4 угла; 3 узла получают непустые
  наборы, покрывают все 4 угла; aggregate детерминирован;
  `[pass, blocked(environment)]` → `blocked`, exit 2, без apply.
- Фикстура 3 (M4): verify `pass` → `closing`; close-prompt содержит aggregate
  verdict (не «Verdict evidence is missing»), `close-report.md` содержит
  `pass` и модель (не `missing`/`unknown`); aggregate найден по `verify-<card>`.
- Отдельный non-git тест (M8/R3): выполняется на **crafted `resume` в фазе
  `plan_review`** (SPEC/PLAN/plan.json и их хэши уже записаны), чтобы не
  зависеть от discover/planning. Ожидание: `state.status === "failed"` до любой
  fan-out-сессии; допустимая проверка — `executor.calls.filter((id) =>
  id.includes("-node-")).length === 0` в fresh-run варианте (architect/planner
  вызовы ожидаемы и «`calls` пуст» не утверждается).
- Аудит покрытия: каждая строка SPEC §4.4 имеет отдельный тест (C3/C4/C9) —
  проверяется таблицей соответствия §4 этого плана, а не «на глаз».

**Как.**
1. Переиспользовать хелперы `stack.test.ts` (`gitRepo`, `FakeExecutor`,
   `stackPlan`, `ok`) — без новых фикстур-фреймворков; `baseOptions` с
   override `workDir`/`projectDir`.
2. Обе основные фикстуры прогнать дважды с разным порядком завершения узлов
   (`Promise`-задержки) и сверить `aggregateHash`.
3. Для фикстуры «pass → closing» fake executor отвечает на implement/close;
   проверить `run.md` и `close-report.md` после завершения.

**dependsOn:** C6, C7.
**degradation.** Если фикстура нестабильна из-за порядка — это дефект
детерминизма (C4), а не повод ослабить тест: тест должен падать.
**checks.**
- `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts`
- `npm test`
- `npm run typecheck`
**rollback.** удалить новый `describe` из `stack.test.ts`.

**Status:** done (2026-12-10, rework=1) — fixture 1 asserts `severity:"critical"` in aggregate; fanout pattern 50/50, stack tests 124/124, typecheck 0, `npm test` 1273/1273.

---

### C10. docs-fanout — docs delta

**Type:** mechanical
**Files:** `src/v2/README.md`, `SYSTEM_INVARIANTS.md`

**Зачем.** SPEC §8.5/AGENTS.md: меняется поведение раннера — README и
инварианты обязаны это зафиксировать; иначе следующая правка «по незнанию»
сломает fan-in.

**Что.**
- `src/v2/README.md`: новый раздел «Fan-out режим A» — config-пример,
  `partition`/`seed`/`angles` (включая config-time отказ `n > angles.length`),
  раскладка, N сессий и мягкий cap (overshoot ≤ N), **cost-модель P8**
  (pending known-zero, in-flight unknown, снятие provisional sticky после
  known-волны, retry с `priorCostKnown=false` и R3a), checkpoint/resume и
  crash-окна, артефакты (`fanout-*.json|.md`, legacy `plan-review.md`/
  `card-NN-*-verification.md`, `run.md` из активного `fanout` + всех
  `lastFanout`), `n=1`, `blocked` как терминал (включая blocked-by-routing:
  resume без сессий), C12, mixed-mode ограничения P10 (только при `n>1`) и
  P11 (`n>1 → n=1` на уже завершённой fan-out-фазе — `invalid_input`),
  что B/C1/C2 не поддерживаются,
  и **исключение P7**: правка `writeRunSummary` не меняет pipeline-execution.
- `SYSTEM_INVARIANTS.md`: новый `## Orchestration C17 — stack fan-out mode A`
  (read-only N, code fan-in, coverage/precedence, hash/fingerprint, single
  writer, resume/generation, blocked-by-routing resume без сессий,
  mixed-mode P10/P11, cost-модель, close-evidence через legacy-id, C12,
  `n=1`) в формате существующих инвариантов: правило → почему →
  проверка (номера/имена тестов из C3–C9).
- `AGENTS.md` не меняется (ссылка на README уже есть).

**Как.**
1. Свериться с фактами из карточек C1–C9, не пересказывать SPEC.
2. В `Check:` C17 указать конкретные тесты (`fanout.test.ts`, `stack.test.ts`
   describe fanout, включая cost-модель и close-evidence) — непроверяемое
   правило инвариантом не считается.
3. Зафиксировать в README и C17, что legacy-имена артефактов сохраняются, а
   `lastFanout` — источник fan-out таблицы в `run.md` после выхода из фазы.

**dependsOn:** C9 (текст фиксирует то, что реально покрыто тестами).
**degradation.** Доки не влияют на исполнение; при откате кода откатываются
вместе с ним (иначе README описывает несуществующее поведение).
**checks.**
- `grep -n "C17" SYSTEM_INVARIANTS.md`
- `grep -n "Fan-out" src/v2/README.md`
- `npm test`
- `npm run typecheck`
**rollback.** `git checkout -- src/v2/README.md SYSTEM_INVARIANTS.md`.

**Status:** done (2026-12-10, rework=1) — README-раздел «Fan-out режим A» и инвариант C17 добавлены; формула `budget.maxSteps` приведена к коду (`sessions + runnable.length`); `grep` C17/Fan-out, `npm test` 1273/1273, `npm run typecheck` 0.

## 4. Соответствие SPEC §8 → карточки и проверки

### 8.1. Config и раскладка

| Пункт §8.1 | Карточка | Проверка |
|---|---|---|
| `fanout` нет и `n=1` → те же сессии/шаги/артефакты, манифеста нет | C1, C5 | `config.test.ts` «n=1 defaults»; `stack.test.ts` «fanout: n=1 и отсутствие конфига оставляют одиночный шаг»; существующие stack/cli тесты зелёные |
| `n` 1..5; `0/6/1.5/"2"` отклоняются | C1 | `config.test.ts` reject-кейсы |
| `review.partition` `area\|angle`; `verify.partition` только `angle` | C1 | `config.test.ts` |
| `seed` `null`/целое ≥0; отрицательное/дробное/строка отклоняются; seed не в `ExecutorInput` | C1, C2 | `config.test.ts`; `grep -n "seed" src/v2/fanout.ts src/v2/stack.ts` — только раскладка/манифест; `ExecutorInput` (`types.ts`) поля `seed` не имеет — проверяет `npm run typecheck` |
| `angles` валидация; `review.angles` обязателен при `angle`+`n>1` | C1 | `config.test.ts` |
| `n > len(pool)` — ошибка до первой fan-out-сессии; иначе покрытие и куски ≤1 | C1 (`angle`), C5 (`area`), C2 | `config.test.ts` «`n > angles.length`» (до любой сессии); `stack.test.ts` «n > cards» без fan-out-сессии; `fanout.test.ts` (покрытие/отказ) |
| `planFanout` детерминирован, `seed+1` сдвигает | C2 | `fanout.test.ts` |
| Неизвестный ключ и `fanout.plan`/`implement` → ошибка до сессии | C1 | `config.test.ts` |
| Смена конфига на resume → `invalid_input`; тот же конфиг → та же раскладка | C7 | `stack.test.ts` «changed fan-out config on resume» |

### 8.2. Fan-in таблица §5

| Пункт §8.2 | Карточка | Проверка |
|---|---|---|
| `[pass,pass,pass]` → `pass/none/findings=[]`, `parseVerdict` ok | C3, C4 | `fanout.test.ts` |
| `[pass,blocked(spec)]`, `[changes(code),blocked(environment)]` → `blocked`, defect по precedence | C3, C4 | `fanout.test.ts` |
| `[pass,changes(plan),changes(code)]` → `changes(plan)`, ≥1 finding | C3, C4 | `fanout.test.ts` |
| `[pass, invalid JSON/timeout]` → phase `failed`, успешный узел сохранён, aggregate нет | C3, C5 | `fanout.test.ts`; `stack.test.ts` «invalid node output» |
| `[pass,blocked(environment)]` в `area` → `blocked(environment)` + synthetic evidence | C3, C4 | `fanout.test.ts` |
| `area` с пропущенной областью → `blocked(environment)` при всех `pass` | C3 | `fanout.test.ts` |
| Precedence (4 комбинации из §8.2) | C3, C4 | `fanout.test.ts` табличные кейсы |
| Findings-дубль, severity=max, `required_change`, evidence без дублей, сортировка | C4 | `fanout.test.ts` |
| Одинаковый вход в разном порядке → одинаковые JSON и `aggregateHash` | C4 | `fanout.test.ts` (перестановки) |
| Нет `blocked+plan`; normalization проходит `parseVerdict` | C3, C4 | `fanout.test.ts` |

### 8.3. Исполнение, стоимость, checkpoint

| Пункт §8.3 | Карточка | Проверка |
|---|---|---|
| `n=3` → 3 сессии, `stackPermissions(role)`, edit/shell/subagent deny, 4-й нет | C5 | `stack.test.ts` «three read-only sessions…» (на `gitRepo()`) |
| Preflight `--max-cost` + неизвестная модель → 0 сессий | C5 | `stack.test.ts`: «0 сессий» обеспечивает существующий run-level preflight (`stack.ts:1261-1282`), node-preflight — defense-in-depth; `executor.calls` пуст |
| `budget.maxSteps < N` → отказ; `= N` проходит; pending не считается сессией после crash; на resume считаются только remaining-узлы | C5, C7 | `stack.test.ts` (M3; R13: 2 succeeded + 1 pending при `maxSteps = N`) |
| `--max-cost` + unknown после волны → failed; без cap — `unknown`; known-волна не оставляет sticky unknown | C5, C7 | `stack.test.ts` (P8/§1.7: `isRunCostKnown === true` после known-волны) |
| Per-node cost/model/sessionID; `totalCost`; aggregate 0; `agentUsage` без aggregate | C5 | `stack.test.ts` |
| Fake executor пишет файл → fingerprint → failed | C5 | `stack.test.ts` «fingerprint» |
| Узел меняет SPEC/PLAN/`plan.json` → hash guard → failed | C5 | `stack.test.ts` «hash» + отдельный кейс `plan.json` (m6) |
| `run.json` валиден после каждого коммита; pending known-zero; in-flight `costKnown=false` + `error:"fanout node in-flight"`; retry `priorCostKnown=false` | C5, C7 | `stack.test.ts`: fake читает `run.json` во время волны + crash-окна |
| Crash до сессии → resume под cap возможен; in-flight → отказ fail-closed | C7 | `stack.test.ts` (crafted resume) |
| Crash: node2 failed/node1 succeeded → resume только node2 attempt 2, cost не удвоен | C7 | `stack.test.ts` |
| Abort → узел `failed` + `error:"run interrupted"`, run `interrupted`; resume повторяет его | C7 | `stack.test.ts` (m3) |
| Rework → новый `generation`, новые node-id, старые вердикты не переиспользуются | C5 (plan rework), C6 (card rework) | `stack.test.ts`: plan_review `changes → planning → plan_review gen+1` и verify `changes(code/plan) → rework → gen+1` (R1, m5) |
| `changes_requested`→rework закрывает фазу как `pass`: `lastFanout` записан, `fanout` очищен, gen+1 при следующем входе; blocked манифест сохраняет | C5, C6, C8 | `stack.test.ts` re-entry тесты (R1, R9); `run.md` содержит последнюю сводку фазы (C8, R11/R12) |
| `manifest + n=1` → `invalid_input`, 0 сессий | C5, C7 | `stack.test.ts` (R2) |
| `fanoutGeneration` — неотрицательное целое; набор node-слотов == `manifest.nodes[].stepId` | C7 | `stack.test.ts` (R4/R5) |
| Mixed resume `n=1 → n>1` при legacy-слоте без сводки → `invalid_input` | C6, C7 | `stack.test.ts` (R8) |
| Orphan-поколение без манифеста → `invalid_checkpoint` | C7 | `stack.test.ts` |
| `blocked` aggregate **и blocked-by-routing** (spec/environment, исчерпанный rework): resume без сессий, статус `blocked` | C7 | `stack.test.ts` (R9: plan_review второй changes; verify changes+spec; rework limit) |
| `isRunCostKnown === false` после retry с unknown-prior; контроль known-prior — `true` | C7 | `stack.test.ts` (R14) |
| mixed `n=1 → n>1` и `n>1 → n=1` на завершённой фазе → `invalid_input`, 0 сессий | C6, C7 | `stack.test.ts` (R8/R10) |
| `n=1` без манифеста/pending/aggregate; существующие тесты зелёные | C5, C6, C8 | `stack.test.ts`, `cli-stack.test.ts`, `npm test` |

### 8.4. Routing и C12

| Пункт §8.4 | Карточка | Проверка |
|---|---|---|
| plan_review `pass`→implementing; `changes`→planning один раз (манифест очищен, `lastFanout` записан); второй/`blocked`→blocked | C5 | `stack.test.ts` (3 теста + re-entry R1) |
| verify routing: pass / code / plan / spec\|environment / blocked; changes(code/plan) закрывает фазу с `lastFanout` и gen+1 | C6 | `stack.test.ts` (по тесту на ветку + re-entry R1) |
| verify `pass` → closing: close-prompt/report видят aggregate (legacy-id `verify-<card>`) | C6, C9 | `stack.test.ts` fixture 3: `close-report.md` без `missing`/`unknown` (M4) |
| `blocked(environment)` → run blocked, exit 2, apply/merge не вызываются | C6, C8 | `stack.test.ts` + `stackExitCode` в `cli-stack.test.ts` |
| `failed` узла → run failed, exit 1, apply не вызывается | C5, C6 | `stack.test.ts` |
| `changes_requested(spec)` в verify останавливает run | C6 | `stack.test.ts` |
| Повторный plan/card rework → `blocked`; resume такого blocked не открывает сессий | C5, C6, C7 | `stack.test.ts` (R9) |

### 8.5. DoD на фикстуре

| Пункт §8.5 | Карточка | Проверка |
|---|---|---|
| Фикстура review-area (3 карточки, 3 узла, детерминизм, fingerprint, cost/model/sessionID, outside-focus finding) | C9 | `stack.test.ts` fixture-тест на `gitRepo()` |
| Фикстура verify (3 узла, 4 угла, полное покрытие, `[pass,blocked(environment)]`→blocked) | C9 | `stack.test.ts` fixture-тест |
| Фикстура verify `pass` → `closing` с close-report/accepted evidence | C9 | `stack.test.ts` fixture 3 (M4) |
| blocked-прогон: `run.md` содержит ровно одну fan-out таблицу фазы | C8 | `stack.test.ts` (R12) |
| non-git workdir → phase `failed` до сессий | C9 | `stack.test.ts` (M8) |
| Все строки §5 — отдельными тестами | C3, C4, C9 | `fanout.test.ts` + аудит по таблице 8.2 |
| `npm test` зелёный; `npm run typecheck` — 0 | все карточки | checks каждой карточки |
| Docs delta: README, `SYSTEM_INVARIANTS.md` C17, AGENTS.md без изменений | C10 | `grep`-проверки + `npm test` |
| Live/paid smoke не запускается | все карточки | прямое ограничение: ни одна карточка не вызывает live-прогон |

## 5. Что изменено после ревью

Ревью: `.context/plan-review-report.md` — первый проход (VERDICT: fail,
1 Critical / 8 Major / 10 Minor), повторный `plan_rework=1` (VERDICT: fail,
0 Critical / 1 Major / 7 Minor: R1–R8) и третий `plan_rework=2` (VERDICT: fail,
0 Critical / 2 Major / 5 Minor: R9–R15). Число карточек — **10 до и после**,
`Type` не менялись (C3, C5, C6, C7 — exploratory; C1, C2, C4, C8, C9, C10 —
mechanical). Граф `dependsOn` не менялся: `1→2→3→4→5→6→7→8→9→10`, без циклов.
Новых карточек нет: все находки закрываются внутри существующих; у C8
расширен список `Files` (форматтер прогресса, R7), `Type` остался mechanical.

### 5.1. Находки §5 отчёта

| # | Находка | Где исправлено | Как снята | Статус |
|---|---|---|---|---|
| 1 | **Critical:** in-flight `costKnown=false` отравляет sticky `state.costKnown` | §1.7 (новая), P8, C5 п.5–6, C7, §1.2 (инвариант 10) | Выбрана epoch/пересчёт: слот в окне сессии остаётся `costKnown=false` (§8.3 буквально), а provisional-sticky снимается **только** при `state.steps.every(isStepCostKnown)` через `state.costKnown = undefined` перед тем же `persistRunState`. Настоящий unknown (`priorCostKnown=false` или unknown-результат) пересчёт не проходит, поэтому R3a сохраняется. Crash fail-closed под cap: в окне на диске unknown → resume отказывает до сессии; без cap — retry с `priorCostKnown=false`. Тесты: known-волна под cap → `isRunCostKnown===true`; fake читает `run.json` в окне; crafted-resume с/без cap | **снята** |
| 2 | **M1:** `n > len(angles)` отложена до C5 | C1 (валидация angle-пула), C5 п.1 (только `area`), табл. 8.1 | `n <= angles.length` для `review.angle`/`verify.angle` перенесён в `loadConfig` → `invalid_input` до любой сессии; R4 закрыт на конфиге. `area` остаётся в C5 «до первой fan-out-сессии» после planning — как разрешает SPEC §4.1/S6 | **снята** |
| 3 | **M2:** step id без generation → перезапись успешных слотов | P3, C5 п.2/п.10, C6, C7 (orphan), табл. 8.3 | `generation` входит в `stepId` (`...-g<gen>-node-<i>`); новое поколение создаёт новые слоты с `attempt:1`, старые остаются evidence. Orphan-правило: слот с `gen > max(lastFanout.map((item) => item.generation))` (0 без сводок) без манифеста → `invalid_checkpoint`; при активном манифесте набор node-слотов точно сверяется с `manifest.nodes[].stepId` (R4). Тест generation+1 после plan rework — в C5 (m5) | **снята** |
| 4 | **M3:** pending-слоты кормят legacy `deriveAgentUsage` | C5 п.5, C5 «Что» (deriveAgentUsage), C7 тест, табл. 8.3 | Основная мера — альтернатива (а): `state.stack.agentUsage ??= emptyAgentUsage()` **до** записи pending-слотов (тем же persist). Как страховка для чекпоинтов без `agentUsage` — (б): `deriveAgentUsage` пропускает `error === "fanout node pending"` (иначе resume такого чекпоинта всё ещё считал бы фантомные сессии). Тест: чекпоинт без `agentUsage` + N pending + `maxSteps = N` не отказывает | **снята** |
| 5 | **M4:** после fanout-verify нет `verify-<card>` → пустой close-evidence | P9, C5 п.8, C6, C9 фикстура 3, табл. 8.4/8.5 | Aggregate-слот получает legacy-id `verify-<card>` (plan_review — `plan-review`), `attempt = generation`, `priorCost:0`, `priorCostKnown:true`; lookup'ы `acceptedCardsEvidence`/`writeCloseReport` не меняются. Фикстура `pass → closing` проверяет `close-report.md` без `missing`/`unknown` | **снята** |
| 6 | **M5:** очистка манифеста убирает fan-out таблицу из `run.md` | P9, §1.1, C5 п.10, C6, C8, §5.4 (R1), §5.5 (R9/R11/R12) | Введён `state.stack.lastFanout: FanoutSummary[]` (замена по `(phase, card)`); запись идёт на `pass` и `changes_requested`→rework, blocked сохраняет активный манифест и сводку не пишет (R9/R12). `writeRunSummary` рендерит активный `fanout` + `lastFanout` с dedupe по `(phase, card)`; тесты C5/C6/C8 проверяют `run.md` после rework (последняя сводка, R11) и ровно одну таблицу на blocked | **снята (R1)** |
| 7 | **M6:** противоречие C5 degradation ↔ C7/SPEC §4.1 | C5 degradation, §1.1 | Формулировка «манифест не используется при n=1» удалена. Теперь: смена конфига при активном манифесте — `invalid_input`; `n=1` выключает fan-out только для нового run без манифеста; отказаться от незавершённой фазы можно только новым run | **снята** |
| 8 | **M7:** R3 не закрыт (critical вне focus) | C5 п.2, C6, C9 фикстура 1 | В промпт узла добавлено обязательное правило: видеть весь артефакт и возвращать critical вне focus finding'ом с пометкой `outside focus`. Тесты: assert текста промпта у каждого узла + фикстура, где такая finding доходит до aggregate | **снята** (контракт промпта + тест; поведение модели не гарантируется — R2) |
| 9 | **M8:** фикстуры на non-git `baseOptions` | C9 (gitRepo + non-git тест), C5 «Как» п.5 | Все fanout-тесты — на `gitRepo()` с override `workDir`/`projectDir`; отдельный non-git тест → `failed` до fan-out-сессий на crafted `plan_review` (guard §4.9; R3) | **снята** |
| 10 | **Minors** | C4 (m2), C5/C7 (m3), C5 (m4), C8 (m8), все rollback (m9); C5 (m1, m5, m6, m7, m10) | m2: `text` — один компактный канонический JSON, human-rendering только в artifact. m3: `interrupted` → слот `failed` + `error:"run interrupted"`, run `interrupted`. m4: полный набор полей aggregate + `writeStepArtifact`. m8: прогресс через `onProgress` в `stack.test.ts` + CLI-форматтер `formatFanoutProgress` (R7). m9: rollback с `rm -f` для untracked. m1: preflight-локализация. m5: generation-тест в C5. m6: кейс `plan.json`. m7: legacy-артефакты из aggregate. m10: `assertStackState` валидирует до ранних return + `manifest.phase === state.phase` | **сняты** |

### 5.2. Локализации из §0 отчёта

| Локализация | Где | Что сделано |
|---|---|---|
| angle `n > len(pool)` → C1 | C1, табл. 8.1 | Проверка перенесена в конфиг; в C5 — только `review.area` |
| generation после rework → тест в C5 (m5) | C5 «Как» п.5, табл. 8.3 | Добавлен тест «plan rework → generation+1, старые узлы не переиспользованы» |
| `plan.json` в hash-guard → тест (m6) | C5 «Как» п.5, табл. 8.3 | Добавлен кейс «узел правит plan.json → hash guard → failed» |
| preflight до любой сессии (m1) | C5 п.3, табл. 8.3 | Зафиксировано: 0 сессий даёт run-level preflight (`stack.ts:1261-1282`); node-preflight — defense-in-depth |

### 5.3. P7 — условие ревью

Ревью приняло P7 (минимальная правка `writeRunSummary`) с условием
зафиксировать исключение из буквального «не трогать `pipeline.ts`» (SPEC §7.1).
Зафиксировано: §1.3 (обоснование), P7 в §1.4 с пометкой
**«принято ревью 2026-12-10»**, C8 (граница правки: только рендер активного
`fanout` + `lastFanout`, исполнение pipeline/DAG не меняется) и C10 (README +
C17 фиксируют исключение). SPEC.md не менялся; рекомендация по пометке —
в ответе исполнителя.

### 5.4. Второй проход ревью — R1–R8

| # | Находка второго прохода | Где исправлено | Как снята | Статус |
|---|---|---|---|---|
| R1 | **[Major]** `changes_requested` не назван очищающим манифест и пишущим `lastFanout`; M5 только для `pass` | §1.1, P9, C5 п.9–10, C6 routing, C7 orphan, C8, §4 (8.3/8.4) | «`pass` и `changes_requested`→rework одним изменением состояния сначала пишут сводку в `lastFanout`, затем очищают `fanout`, затем routing»; routing вычисляется до очистки, и outcome `blocked` манифест сохраняет (уточнение R9 в §5.5). Порядок обязателен: иначе orphan-правило C7 отвергнет нормальные слоты поколения. Добавлены тесты: plan_review `changes → planning → plan_review gen+1`, verify `changes(code/plan) → rework → verify gen+1`, blocked→resume (R9), «старый манифест не переиспользован», orphan не срабатывает | **снята (уточнена R9)** |
| R2 | **[Minor]** `n=1` при активном манифесте может уйти в старую ветку до проверки | C5 (ранняя проверка), C5 n=1-пункт, C7 п.1, §4 (8.3) | Активный `state.stack.fanout` проверяется **до** ветвления `n>1`/else в обеих фазах: расхождение конфига (включая `n=1`) — `invalid_input` до сессии; одиночная ветка при манифесте не запускается. Тест: `manifest + review.n=1`/`verify.n=1` → 0 сессий | **снята** |
| R3 | **[Minor]** non-git тест «`executor.calls` пуст» невыполним на свежем run | C9 | Тест переведён на crafted `resume` в фазе `plan_review` (SPEC/PLAN/plan.json и хэши уже есть) → `failed` до fan-out-сессий; для fresh-run варианта допустим assert `calls.filter(id => id.includes("-node-")).length === 0`, «calls пуст» не утверждается | **снята** |
| R4 | **[Minor]** orphan ловит только `gen > manifest.generation`, не лишний слот той же generation | C7 orphan, C7 «Как» п.3, C5 `assertStackState`, §4 (8.3) | При активном манифесте набор node-слотов поколения обязан **точно совпадать** с `manifest.nodes[].stepId`; лишний, недостающий или дублирующийся слот — `invalid_checkpoint` (SPEC §4.10 «узел без манифеста»). Тест на лишний/дублирующий слот | **снята** |
| R5 | **[Minor]** `fanoutGeneration` не валидируется как неотрицательное целое | C5 `assertStackState`, C7 п.1, §4 (8.3) | В `assertStackState` добавлена проверка `Number.isInteger(fanoutGeneration) && fanoutGeneration >= 0` → иначе `invalid_checkpoint`; тест на `-1`/`1.5`/строку | **снята** |
| R6 | **[Minor]** node-результатам не заданы `priorCost`/`priorCostKnown`; ломается known-wave clear P8 | §1.7 (новый bullet), C5 п.7, тесты, §4 (8.3) | Первый запуск узла: `attempt:1`, `priorCost:0`, `priorCostKnown:true`; retry: `priorCost` прошлой попытки и `priorCostKnown:false`, если она in-flight/unknown. Тест: known-волна → `isRunCostKnown === true` (P8 clear срабатывает), unknown-prior → clear не срабатывает | **снята** |
| R7 | **[Minor]** `onProgress`-тест не покрывает CLI-строки `printStackProgress` | C8 (Files/Что/Как/tests), §4 (8.3) | Форматирование вынесено в чистую `formatFanoutProgress(event)` в `fanout.ts`; CLI печатает её результат. Тесты: точные строки `[stack] plan review node i/N — …` и `[stack] verify <card> node i/N — …` (SPEC §4.11) в `fanout.test.ts` + события через `onProgress` | **снята** |
| R8 | **[Minor]** legacy-id aggregate сталкивается с одиночным `verify-<card>` при resume `n=1 → n>1` | P10 (новое решение), C6, C7, §4 (8.3) | Fan-out-вход (`n>1`) для `(phase, card)` при отсутствии манифеста отклоняется `invalid_input`, если уже есть legacy-слот `plan-review`/`verify-<card>` **без сводки** в `lastFanout` (значит, создан одиночной сессией). Проверка — только при эффективном `n>1`; fanout-created aggregate всегда имеет сводку, поэтому не конфликтует; миграция не угадывается. Обратное направление — P11/R10 (§5.5). Тест mixed resume → 0 сессий | **снята (условие P10)** |

Итог второго прохода: M5 теперь закрыт для обоих успешных выходов (R1),
остаточные миноры — формулировками и тестами без изменения решений P1–P9.
Единственное новое решение — P10 (mixed resume, R8); оно не ослабляет
`n=1`-совместимость: при отсутствии манифеста и legacy-слота поведение
одиночной ветки не меняется.

### 5.5. Третий проход ревью — R9–R15

| # | Находка третьего прохода | Где исправлено | Как снята | Статус |
|---|---|---|---|---|
| R9 | **[Major]** `changes_requested`, маршрутизированный в `blocked`, очищает манифест → resume снова платит N сессий (нарушение OQ3) | §1.1, P9, C5 п.9–10, C6 routing, C7 (blocked-by-routing, «Как» п.2), §4 (8.3/8.4), C8 | Выбрана альтернатива (b): routing вычисляется **до** очистки; outcome `blocked` (spec/environment, исчерпанный rework, повторный plan rework) **сохраняет манифест** в `aggregated`, `lastFanout` не пишется. Resume с `manifest.status="aggregated"` не запускает узлы: сверяет hash/fingerprint с `hashBefore` и возвращает тот же `blocked` (SPEC §4.10 «aggregated + blocked → манифест остаётся»). Глобальный guard `resume.status` в `runStack` отклонён: он меняет non-fanout/n=1 поведение и выходит за scope. Тесты: plan_review второй changes → blocked → resume 0 сессий; verify changes+spec → blocked → resume 0; card rework limit → blocked → resume 0 | **снята** |
| R10 | **[Major]** после fanout verify `changes(code)` переключение `verify.n=1` переиспользует aggregate (`attempt = generation` == `cardRework+1`) и даёт blocked без сессии | P11 (новое решение), C6 routing, C7, C5 n=1-оговорка, §4 (8.3), C10 | Выбрано отдельное решение P11 (обратное направление к P10, альтернатива «отклонять»): при эффективном `n=1` и наличии сводки fan-out для этого `(phase, card)` **повторный вход в фазу** — `invalid_input` до сессий. Так n=1-ветка не видит aggregate вовсе; stale-переиспользование и ложный «card rework limit» невозможны. Миграция не угадывается; clean n=1 и смена режима между разными фазами не затрагиваются. Тест: fanout verify changes(code) → rework → `verify.n=1` → `invalid_input`, 0 сессий (не stale-blocked) | **снята** |
| R11 | **[Minor]** C5-ожидание «`lastFanout` содержит обе сводки» после plan_review rework невыполнимо: замена по `(phase, card)` | C5 tests, C8 tests, §4 (8.5) | Ключ `(phase, card)` сохранён (bound не растёт). Ожидание исправлено: после plan_review rework в `lastFanout` **одна** сводка plan_review поколения g2, `run.md` содержит таблицу g2; «обе сводки» осталось только для verify-rework, где сосуществуют plan_review и последняя verify-сводка (разные фазы) | **снята** |
| R12 | **[Minor]** сводка пишется и на blocked, а рендер active+summaries без dedupe → две таблицы одной фазы | §1.1, C5 п.8/п.10, C6 routing, C8, §4 (8.5) | Сводка в `lastFanout` пишется только на `pass` и `changes_requested`→rework, не на blocked (R9). `writeRunSummary` дедуплицирует по `(phase, card)` с приоритетом активного манифеста. Тест: blocked-прогон → ровно одна fan-out таблица фазы | **снята** |
| R13 | **[Minor]** на resume `usage.sessions + N` использует полное N, а не remaining | C5 п.4, C7 tests, §4 (8.3) | Проверка волны: `usage.sessions + remaining <= maxSteps`, где `remaining` — число узлов, реально идущих в волну (первый вход `N`, resume — только pending/inflight). Тест: 2 succeeded + 1 pending при `maxSteps = N` не отказывает | **снята** |
| R14 | **[Minor]** нет явного assert «unknown-prior → clear не срабатывает» | C7 (cost-ассерты + tests), §4 (8.3) | Добавлены явные ассерты: known-волна → `isRunCostKnown === true`; retry с unknown-prior (даже known-результат) → `isRunCostKnown === false` и `state.costKnown === false`; контроль known-prior retry → `true`. Регрессия R3a теперь ловится тестом | **снята** |
| R15 | **[Minor]** §1.3 не содержит `formatFanoutProgress`/`renderFanoutRunSummary`; §1.2 инвариант 7 говорит только о SPEC | §1.3, §1.2 | Границы `fanout.ts` дополнены обоими экспортами (C8); инвариант 7 расширен на хеши SPEC, PLAN и `plan.json` (C5 tests) | **снята** |

Итог третьего прохода: R9 закрыт сохранением манифеста на blocked-by-routing
(альтернатива b, согласована с SPEC §4.10 и OQ3), R10 — обратным mixed-mode
guard P11; R11–R15 — ожидания/формулировки. Новые решения: только P11 (R10);
P10 получил условие «только при эффективном `n>1`» и зафиксирован в C10/C17.
P3, P8/§1.7, P9, R2, R4, R5 не менялись.

## 6. Что этот план сознательно не делает

- Не включает B (best-of-N план), C1 (board adapter), C2 (шарды), aggregate
  post-merge gate.
- Не меняет `card-stack.ts`/`card-checkpoint.ts` (OQ1), `team.ts`, `swarm.ts`,
  `verdict.ts`, `roles.ts`, `pipelines.ts`, `.opencode/agents/*`, V1.
- Не добавляет CLI-флагов, агентов, permission-правил, зависимостей, миграций.
- Не обещает воспроизводимость моделей: детерминизм только у aggregate по
  заданным вердиктам (R2).
