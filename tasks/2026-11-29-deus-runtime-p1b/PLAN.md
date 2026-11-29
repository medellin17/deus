# PLAN: Deus V2 — Runtime P1b wake durability

> Дата: 2026-11-29.
> Статус: implemented/verified; R1–R4 завершены, 510 тестов и live same-id probe зелёные, коммит pending.
> SPEC: `SPEC.md` (approved).
> База: Runtime P1 в рабочем дереве; 496 тестов, typecheck 0, `v2:smoke` ok.
> Модель live smoke: `opencode-go/hungerg-free`.
> Субагенты не вызываются по ограничению пользователя; review выполняется последовательными
> независимыми проходами основного агента с отдельным отчётом.

## 1. Design brief

### Состояние

Две независимые оси:

1. **Wake event status** остаётся `pending → delivered | failed | expired | cancelled`.
2. **Delivery batch intent** существует отдельно от статуса события:
   - `absent` — пачка ещё не подготовлена;
   - `prepared` — batch row существует, события ещё `pending`;
   - `delivered` — outbox commit подтверждён, `delivered_at` заполнен;
   - `closed` — все ссылки на batch терминальны, повторять нечего.
3. **Batch cost state**: `pending → known | unknown`; `unknown → known` при успешном
   повторном reconcile.

Запрещённые состояния:

- `known` без finite non-negative `cost`;
- `unknown` без причины;
- `pending` cost с заполненным `cost`;
- новое событие с `batch_id`, не указывающим на существующий batch;
- `delivered` событие без batch row;
- повторная отправка с новым `prompt_id` для уже подготовленной пачки;
- complete/fail/renew при чужом claim token.

### Инварианты

1. Один `prompt_id` соответствует одной batch и одному точному `prompt_text`.
2. После первой отправки повтор использует тот же `prompt_id`, текст, адресата и baseline.
3. Только текущий claim token имеет право завершить batch/events.
4. `delivered` записывается только после подтверждённого ответа `session.prompt` и успешного
   outbox commit.
5. Стоимость batch учитывается один раз; сумма по событиям не умножается на размер пачки.
6. Unknown стоимость никогда не представляется известным нулём.
7. Миграция v3 → v4 атомарна и идемпотентна.
8. Старые поля `wake_events.cost*` не удаляются; они нужны для чтения legacy и backup.
9. Временный сбой reconcile не стирает уже известную стоимость.
10. Warning не меняет delivery outcome на failed; реальные ошибки сохраняют exit semantics.

### Границы и единственный писатель

- `store.ts` — единственный владелец schema/migration.
- `SqliteWake` — единственный писатель batch/event/cost state; все изменения через
  immediate-транзакции и claim token.
- `runWave` — оркестратор deadline/retry/warning, но не прямой писатель БД.
- `followUp` — единственная точка отправки prompt; получает опциональный стабильный id.
- `cli.ts` только форматирует результат волны/статистику.

### Альтернативы

1. **Дублировать `prompt_id/text/model/cost_state` в каждой строке события.** Отклонено:
   пачка — один prompt и одна стоимость; копии могут расходиться после частичного cancel.
2. **Оставить terminal failure после первого unknown prompt.** Отклонено: сервис 2.4.2
   поддерживает first-admission-wins по id, безопасный retry дешевле потери доставки.
3. **Fail-closed на unknown cost.** Отклонено пользователем: волна продолжается с warning.
4. **Хранить wake в отдельной БД.** Отклонено: событие и board transition должны оставаться
   атомарными в одной `board.db`.
5. **Сразу менять followUp polling.** Не входит: нет замера/acceptance, см. non-goals SPEC.

### Бюджет сложности

- Нет новых зависимостей.
- Нет generic outbox framework, state-machine library или отдельного worker.
- Нет нового публичного CLI-флага.
- `wake.ts` не разбивается на pass-through modules; новые helpers остаются приватными.
- Pagination/performance followUp не трогаем.

## 2. Последовательность

`R1 schema/batch store` → `R2 durable prompt protocol` → `R3 durable cost/soft cap` →
`R4 crash/race evidence, live probe, docs`.

R2 использует batch interface из R1. R3 использует сохранённые baseline/model из R2.
R4 не меняет архитектуру, только закрывает evidence и документацию.

## 3. Карточки

### R1. Schema v4 и batch store

#### 1. Зачем

Без durable batch нельзя восстановить точный prompt и однократно учёт стоимости после crash.

#### 2. Что

- `SCHEMA_VERSION = 4`.
- Новая таблица `wake_batches` хранит prompt intent и cost state.
- Legacy `wake_events` получают batch rows через backfill.
- `WakeQueue` получает небольшой интерфейс подготовки/чтения batch.
- Старые события и cost остаются читаемыми.

#### 3. Как

1. В `src/v2/store.ts` добавить `wake_batches` в `SCHEMA`:
   - `batch_id TEXT PRIMARY KEY`;
   - `prompt_id TEXT NOT NULL UNIQUE`;
   - `recipient_json`, `prompt_text`;
   - `cost_baseline`, `tokens_baseline_json`, `model_ref`;
   - `cost_state TEXT NOT NULL CHECK IN ('pending','known','unknown')`;
   - `cost REAL`, `cost_error TEXT`;
   - `created_at`, `delivered_at`;
   - CHECK: `pending` ⇒ `cost IS NULL`; `known` ⇒ `cost IS NOT NULL AND cost >= 0` и
     пустой `cost_error`; `unknown` ⇒ `cost IS NULL` и непустая причина; finite validation
     выполняется в TypeScript перед записью.
2. Добавить индексы `wake_batches(cost_state, created_at)`, `wake_events(batch_id)` и
   unique `wake_batches(prompt_id)`.
3. Расширить `ensureWakeColumns()` только для legacy `batch_id` и
   `tokens_baseline_json`; новые batch-поля не дублируются в `wake_events`.
4. В `migrate()` после `db.exec(SCHEMA)` выполнить backfill в той же immediate-транзакции:
   - только для legacy `delivered` групп: `COALESCE(batch_id, wake_event_id)` как batch id;
   - `msg_legacy_<batch-id>` как prompt id; точный текст legacy unknown и не используется
     для повторной отправки;
   - `cost != NULL → known`;
   - `delivered + baseline != NULL → pending`;
   - `delivered + baseline == NULL → unknown` с причиной;
   - если не-delivered строка имеет ставший некорректным `batch_id`, очистить его: в текущем
     коде `complete()` записывает batch и delivered атомарно, поэтому это не удаляет
     валидного delivery intent.
5. В `src/v2/wake.ts` добавить row/interface типы и private helpers:
   - `toBatch`, `mustBatch`, `ensureLegacyBatch`;
   - чтение batch через `LEFT JOIN` для `list()`;
   - read-only fallback для БД v3 без `wake_batches`: `stats/list` работают без миграции и
     записи, а cost state отображается как legacy unknown/pending по старым полям.
6. В `src/v2/board.ts` расширить `prune()`: после удаления terminal wake events удалять
   `wake_batches`, на которые больше не ссылается ни одно событие, в той же транзакции.
7. Обновить migration/prune-тесты: v3 fixture, intermediate v2 fixture, повторное открытие,
   legacy cost matrix, read-only status до миграции, отсутствие orphan batches после prune.

#### 4. Альтернативы

См. design brief; для миграции выбран backfill, а не отказ открывать старую БД.

#### 5. Зависимости и деградация

- Зависит от текущей `store.ts`/`wake.ts`.
- Внешних зависимостей нет.
- Ошибка миграции → транзакция откатывается, `openStore` закрывает БД и возвращает ошибку.
- Rollback: остановить wake, восстановить pre-migration backup; in-place downgrade не делаем.

#### 6. Как проверить

- `node --import tsx --test src/__tests__/v2/wake.test.ts` — migration и outbox tests зелёные.
- Fixture утверждает `user_version = 4`, уникальность `prompt_id`, batch backfill и
  классификацию known/pending/unknown.
- Повторный `openWake()` не меняет число batch rows и version.

### R2. Durable prompt protocol и crash recovery

#### 1. Зачем

Закрыть crash-окно между принятием prompt и outbox commit без повторной доставки.

#### 2. Что

- `followUp` принимает `id?: string` и передаёт его в `session.prompt`.
- Перед отправкой `runWave` сохраняет batch intent.
- Повтор после crash/unknown использует тот же id и текст.
- Claim существующей пачки не делает новый coalesce.
- Потеря claim token старым воркером не включает kill-switch.

#### 3. Как

1. В `src/v2/sessions.ts`:
   - добавить `FollowUpInput.id`;
   - передавать `id` в `client.session.prompt`;
   - вернуть `promptId` в `FollowUpResult`.
2. В `src/v2/wake.ts`:
   - добавить `WakeQueue.prepareDelivery(...)`, возвращающий immutable delivery intent;
   - генерировать `msg_<random>` и batch id в одной транзакции;
   - зафиксировать recipient, prompt text, baseline, tokens, model;
   - валидировать non-empty prompt text и finite baseline/tokens до записи;
   - в `claim()` если первое событие уже имеет batch — забрать только pending события этой
     пачки; иначе работать как сейчас;
   - `complete(eventIds, claimToken)` подтверждает batch и события только текущим claim
     token; baseline аргументы удаляются, чтобы не было второго источника истины;
   - удалить неиспользуемый после перехода на retry `failTerminal()` из интерфейса;
   - добавить `WakeClaimLostError` для CAS failures;
   - `finalizeWakeClaim()` различает claim lost и DB failure;
   - `runWave()` использует prepared intent, а при `deliveryUnknown` вызывает retryable
     `fail()` вместо немедленного terminal failure;
   - ошибка `prepareDelivery()` из-за потери claim → skip без prompt; иная DB ошибка →
     оставить pending, вернуть wave error, не отправлять prompt и не включать kill-switch.
3. В тестах `sessions.test.ts`:
   - stable id передан в prompt;
   - wait:false возвращает promptId;
   - pre-abort не отправляет id.
4. В тестах `wake.test.ts`:
   - fake client реализует first-admission-wins по id и пишет все id/text;
   - crash после prepare до prompt;
   - crash после accepted prompt до complete;
   - lease takeover второй процесс;
   - частичный cancel не меняет сохранённый prompt text;
   - stale complete не включает kill-switch;
   - unknown prompt повторяется тем же id до terminal failure после лимита.

#### 4. Альтернативы

Terminal unknown отклонён; глобальная блокировка wave при claim lost отклонена — безопаснее
позволить новому владельцу завершить ту же идемпотентную пачку.

#### 5. Зависимости и деградация

- Зависит от R1 batch store.
- Сервис без idempotent id → live probe blocked; гарантия P1b не объявляется закрытой.
- DB failure до prepare → prompt не отправляется.
- DB failure после accepted prompt → существующий fallback `.deus/wake.disabled`.
- Abort после prepare оставляет pending; повтор после lease безопасен.
- Rollback: откатить R2 код поверх схемы v4; legacy batch rows не мешают чтению.

#### 6. Как проверить

- Targeted `sessions.test.ts` и `wake.test.ts` зелёные.
- Crash-window tests доказывают один принятый message id при двух попытках.
- Race test доказывает, что stale worker получает claim lost без kill-switch.
- `npm run typecheck` после карточки.

### R3. Durable cost state и честный soft cap

#### 1. Зачем

Убрать смесь pending/unknown и показать стоимость без превращения неизвестного в ноль.

#### 2. Что

- Reconcile работает по batch, а не по первой строке события.
- `cost_state` и model/baseline переживают рестарт.
- Unknown cost порождает warning, но не останавливает волну.
- Known cap semantics сохраняются.
- CLI/status показывают pending/unknown.

#### 3. Как

1. В `wake.ts`:
   - `reconcileCosts()` выбирает только batch, на которые ссылаются `delivered` события,
     со `cost_state IN ('pending','unknown')`;
   - валидировать session cost/tokens;
   - известный positive delta → known;
   - free model → known zero;
   - finite token delta + известная модель → known estimate;
   - отсутствие роста у paid модели → pending;
   - непригодный baseline/модель или ошибка чтения → unknown с причиной;
   - abort/deadline не превращает временный pending в unknown;
   - переход в known очищает `cost_error`; известный batch повторно не пересчитывается.
2. Добавить `costSummaryOf(eventIds)` с состоянием `known | pending | unknown` и known sum;
   `costOf()` остаётся известной суммой для совместимости.
3. `WaveResult` получает `costState` и `warnings`; `runWave`:
   - продолжает при unknown с одним предупреждением на волну;
   - останавливается при known cost `>= maxCost`;
   - сохраняет `maxCost = 0`.
4. `WakeStats` получает `pendingCostBatches` и `unknownCostBatches`; обе метрики считают
   только batch с доставленными событиями, поэтому prepared/orphan batch не попадает в
   статистику расходов.
5. `cli.ts`:
   - `wavecost=~$...` только для known;
   - `coststate=...`, `warnings=...`;
   - `totalcost=~$... pending_cost=... unknown_cost=...`;
   - warning выводится отдельно и не меняет exit code.
6. Тесты:
   - free-zero → known;
   - reported cost → known;
   - token estimate → known;
   - no growth paid → pending;
   - session error → unknown;
   - unknown → later known;
   - coalesced batch once;
   - unknown continuation with warning;
   - known cap stop;
   - legacy classification from R1.

#### 4. Альтернативы

Fail-closed отклонён пользователем. Хранение aggregate cost в событиях отклонено — batch
является источником правды.

#### 5. Зависимости и деградация

- Зависит от R1/R2.
- Внешний сервис недоступен → unknown/pending, волна продолжается с warning.
- Невалидные numerics → unknown, никогда не ноль.
- Отсутствие baseline → unknown, отправка не блокируется.
- Rollback: код R3 можно откатить; batch cost state остаётся аддитивным.

#### 6. Как проверить

- Targeted wake/CLI tests зелёные.
- Ни один unknown путь не возвращает `cost=0` как известную сумму.
- Волна с unknown доставляет следующее сообщение и содержит warning.
- Волна с known cost `>= cap` не делает следующую доставку.
- `npm run typecheck`.

### R4. Evidence, live probe и документация

#### 1. Зачем

Закрыть SPEC наблюдаемыми доказательствами, включая реальную семантику OpenCode id.

#### 2. Что

- Полный regression run.
- Live same-id probe на OpenCode 2.4.2.
- Crash/race evidence в отчёте.
- Docs/invariants/continuation state обновлены.

#### 3. Как

1. Запустить:
   - `npm run typecheck`;
   - `npm test -- --test-reporter=dot`;
   - `npm run v2:smoke -- --model opencode-go/hungerg-free`;
   - `git diff --check`.
2. Выполнить live probe во временном каталоге `/tmp/opencode`:
   - создать сессию;
   - отправить два prompt с одним `msg_...` id и одним текстом;
   - убедиться, что durable user message с этим id ровно одна;
   - удалить временную сессию/каталог.
3. Проверить crash-window на fake/real inbox:
   - accepted-before-commit → один id;
   - retry text/id совпадают.
4. Обновить:
   - `src/v2/README.md` — exactly-once, cost states, warning, migration;
   - `SYSTEM_INVARIANTS.md` — P1b инварианты;
   - `DESIGN-LONG-HORIZON.md` — статус P1b;
   - `../../.context/next-steps-deus.md` — continuation;
   - workspace `Project-Systems/INDEX.md` — активная задача;
   - archived Runtime P1 links после переноса артефактов.
5. Записать `code-verification-report-runtime-p1b-2026-11-29.md` с командами,
   выводом и ограничениями.

#### 4. Альтернативы

Только unit tests недостаточны: они не доказывают first-admission-wins реального сервиса.

#### 5. Зависимости и деградация

- Зависит от R1–R3.
- Live сервис недоступен → карточка blocked, P1b не объявляется готовым.
- Временные файлы удаляются после probe.
- Rollback/docs: reverse order R4 → R3 → R2 → R1; schema downgrade только backup/restore.

#### 6. Как проверить

- Все команды выше exit 0.
- Live probe: один `prompt_id`, одна durable user message.
- В отчёте нет статуса «готово» без реального вывода.
- Docs не содержат устаревшего «P1b остаётся долгом».

## 4. План ревью до кода

Три последовательных read-only прохода:

1. **Architecture/state:** illegal states, single writer, batch/event seams, rollback.
2. **Race/crash:** lease takeover, stale worker, prompt/commit window, migration atomicity.
3. **Evidence/contract:** каждый SPEC acceptance имеет тест или live probe; unknown/warning
   semantics соответствуют ответам пользователя.

Отчёт: `plan-review-report-runtime-p1b-2026-11-29.md`.
Код не начинается, пока нет `[Critical]`/`[Major]` и вердикта «План готов к реализации».

## 5. Критерии готовности P1b

- [x] R1: schema v4, batch backfill, migration tests.
- [x] R2: stable prompt id, exact text, crash recovery, claim-lost race.
- [x] R3: durable cost states, unknown warning, known soft cap, CLI stats.
- [x] R4: typecheck, полный test run, smoke, live same-id probe, docs.
- [x] Plan review без Critical/Major.
- [x] Code verification отчёт записан.
- [x] Коммит/push не создаются без отдельной команды.
