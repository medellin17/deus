# SPEC: Deus V2 — Runtime P1b wake durability

> Task: 2026-11-29-deus-runtime-p1b
> Статус: approved пользователем `medellin17` через чат, 2026-11-29.
> Дата: 2026-11-29
> Проект: deus V2 runner (`src/v2`)
> Модель локальных smoke-прогонов: `opencode-go/hungerg-free`

## 1. Проблема

Runtime P1 закрыл deadlines, abort boundaries и основной cost cap, но wake outbox всё ещё
имеет два crash-окна:

1. `session.prompt` мог принять сообщение, а процесс — упасть до `complete()`. После истечения
   аренды событие выглядит `pending` и может быть отправлено повторно.
2. `cost = NULL` одновременно означает «ещё не посчитано» и «узнать невозможно». `costOf()`
   суммирует только известные значения, поэтому неизвестная стоимость волны выглядит как ноль
   и soft cap может быть обойдён.

Дополнительно baseline сейчас хранится в строке события, но модель не сохраняется, а состав
склеенной пачки и точный prompt после crash восстановить нельзя.

## 2. Пользователи и сценарии

### S1. Crash после принятия prompt

1. Wake claim создаёт склеенную пачку и устойчивый `prompt_id`.
2. Сервис принимает сообщение, процесс падает до outbox commit.
3. После истечения аренды следующий проход забирает ту же пачку и отправляет тот же текст с
   тем же `prompt_id`.
4. Сервис возвращает уже принятое сообщение; в inbox появляется ровно одно сообщение,
   события переводятся в `delivered`.

### S2. Crash до принятия prompt

1. Пачка и `prompt_id` уже сохранены, но prompt не дошёл до сервиса.
2. Повтор использует тот же `prompt_id`.
3. Сервис принимает сообщение один раз; дальнейшие повторы с этим id дубликат не создают.

### S3. Timeout или abort во время prompt

1. Prompt начался, но ответ клиента не подтверждён.
2. Событие не получает terminal failure после первого unknown: оно остаётся `pending` и
   повторяется с тем же `prompt_id` в пределах существующих попыток/backoff.
3. После исчерпания попыток событие становится `failed` с причиной. Abort до отправки не
   создаёт side effect; abort после начала оставляет пачку для безопасного повтора.

### S4. Склеенная пачка после crash

1. В outbox сохраняются `batch_id`, `prompt_id`, точный текст, адресат, baseline и модель.
2. Повтор не пересобирает пачку и не меняет текст.
3. Стоимость одной пачки учитывается один раз независимо от числа событий.

### S5. Неизвестная стоимость

1. Доставленная пачка получает durable `cost_state = pending`.
2. Reconcile переводит её в `known` с конечным числом (включая известный free-zero) либо в
   `unknown` с причиной.
3. Неизвестная стоимость не превращается в ноль. Текущая волна **продолжается с явным
   предупреждением** (решение пользователя), а известная стоимость по-прежнему останавливает
   волну при достижении `--wake-max-cost`.
4. `unknown` остаётся видимым в `--wake-status` и может быть уточнён при следующем reconcile,
   если сессия снова доступна.

### S6. Миграция существующей базы

1. База схемы v3 открывается без ручных действий и атомарно переходит на v4.
2. Существующие `delivered` строки с `cost != NULL` становятся `known`.
3. Существующие `delivered` строки без стоимости становятся `pending`, если baseline ещё
   пригоден для reconcile, иначе `unknown`.
4. Старые `pending` события не получают ложный `prompt_id` и продолжают обычную доставку.

## 3. Текущее поведение

- `wake_events` уже имеет `batch_id`, `cost_baseline`, `tokens_baseline_json`, `cost`, lease и
  claim token; schema version — 3 (`src/v2/store.ts`).
- `complete()` создаёт `batch_id` только после prompt, поэтому crash до commit теряет состав
  пачки и идентификатор сообщения.
- `reconcileCosts()` оставляет `cost = NULL` и при ошибке чтения; `costOf()` трактует это как
  известный ноль.
- `followUp()` не передаёт стабильный id в `session.prompt`.
- OpenCode 2.4.2 поддерживает `session.prompt({ id })`: при повторе того же id и типа сначала
  возвращается существующая admission, новый prompt не готовится и не вставляется повторно.
  Это подтверждено исходниками сервиса v2.4.2 (`Session.prompt` → `SessionInbox.reconcile/admit`);
  live-проверка остаётся обязательной acceptance.

## 4. Целевое поведение

### FR-1. Durable delivery intent

- Перед первым `session.prompt` пачка сохраняется в БД: устойчивый `prompt_id`, точный текст,
  адресат, baseline, token baseline и model ref.
- Повтор после crash использует сохранённые значения, а не новые snapshot/coalesce.
- `prompt_id` имеет допустимый для OpenCode формат `msg_...` и уникален среди пачек.
- Одна пачка — один источник правды для delivery intent и стоимости.

### FR-2. Claim/lease recovery

- Просроченная аренда по существующей пачке забирает именно её события.
- Новая пачка не приклеивается к уже подготовленной пачке после crash.
- CAS claim token остаётся единственным владельцем right-to-complete.
- Потеря аренды старым воркером не включает kill-switch, если пачку уже забрал новый владелец.

### FR-3. Prompt retry semantics

- `followUp` принимает опциональный стабильный id и передаёт его в сервис.
- Wake всегда использует сохранённый id.
- Timeout/abort после начала prompt считается retryable unknown, а не terminal failure.
- Обычный reject до принятия также сохраняет пачку для повтора.
- Terminal failure наступает после существующих `MAX_ATTEMPTS` либо при невозможности
  безопасно записать outbox transition.

### FR-4. Durable cost state

- Стоимость пачки имеет состояния `pending | known | unknown`.
- `known` требует конечного неотрицательного числа; известный free-zero допустим.
- `unknown` требует причины и не суммируется как ноль.
- Модель и baseline сохраняются до отправки; reconcile использует их, а не только текущее
  состояние сессии.
- Временная ошибка reconcile может оставить `pending`; подтверждённая невозможность получить
  данные переводит в `unknown`. Повторный reconcile при наличии данных может уточнить unknown.
- Известная стоимость склеенной пачки суммируется один раз.

### FR-5. Наблюдаемость и soft cap

- Результат волны содержит known cost, cost state и warnings.
- Unknown cost не останавливает волну, но порождает явное предупреждение.
- Known cost `>= maxCost` останавливает следующую доставку; `maxCost = 0` ничего не отправляет.
- `--wake-status` показывает известную сумму и число pending/unknown пачек.
- Ошибки доставки/outbox сохраняют прежний exit-code semantics; warning сам по себе не делает
  волну failed.

### FR-6. Миграция и совместимость

- Schema version увеличивается до 4.
- Миграция выполняется в одной immediate-транзакции вместе с созданием новой структуры и
  backfill.
- Повторное открытие идемпотентно.
- Более новая версия БД по-прежнему отклоняется с понятной ошибкой.
- In-place downgrade не поддерживается: перед миграцией нужна резервная копия, откат — остановка
  wake и восстановление копии.

## 5. Non-goals

- Оптимизация/pagination followUp transcript polling — отдельный performance follow-up.
- Изменение board task schema, gate, team runner и общего `--max-cost`.
- Exactly-once для `messageTask` без durable outbox.
- Гарантия exactly-once при стороне сервиса, которая не поддерживает устойчивый message id.
- Биллинговая точность: reconcile по-прежнему является оценкой по session delta/tokens.
- Sandbox, process-tree kill, сетевые ФС и несколько хостов.

## 6. Ограничения

- Локальная разработка; существующие незакоммиченные изменения Runtime P1 остаются в рабочем
  дереве и являются базой P1b.
- Коммит и push — только по явной команде пользователя.
- Live smoke используется `opencode-go/hungerg-free` и `/tmp/opencode`.
- При недоступности сервиса live smoke помечается blocked; unit/typecheck его не заменяют.
- Субагенты не вызываются по действующему ограничению пользователя.

## 7. Данные и состояние

### Delivery batch

| Поле | Назначение |
|---|---|
| `batch_id` | Идентификатор склеенной пачки |
| `prompt_id` | Устойчивый `msg_...` для `session.prompt` |
| `recipient_json` | Адресат, зафиксированный до отправки |
| `prompt_text` | Точный текст, неизменный при повторе |
| `cost_baseline` | Baseline стоимости сессии |
| `tokens_baseline_json` | Baseline токенов |
| `model_ref` | Модель для estimate/free-zero |
| `cost_state` | `pending / known / unknown` |
| `cost` | Известная стоимость пачки |
| `cost_error` | Причина unknown |

### Cost state transitions

| Из | Событие | В |
|---|---|---|
| `pending` | Получена finite cost/token estimate/free-zero | `known` |
| `pending` | Невозможно получить/атрибутировать стоимость | `unknown` |
| `unknown` | Повторный reconcile получил данные | `known` |
| `unknown` | Временная ошибка/abort | `unknown` |
| `known` | Повторный reconcile | `known` (без двойного учёта) |

### Wake status

`pending → delivered | failed | expired | cancelled` сохраняется. `prompt_id` и batch intent
живут отдельно от статуса события, поэтому crash не меняет статус на «доставлено» без outbox
commit.

## 8. Критерии приёмки

| ID | Критерий | Evidence |
|---|---|---|
| A1 | Crash после принятия prompt не создаёт дубль | unit crash-window test + live same-id probe |
| A2 | Crash до принятия prompt доставляет ровно один раз | unit crash-window test |
| A3 | Timeout/abort prompt повторяет тот же id | fake client проверяет id/text across attempts |
| A4 | Склеенная пачка после crash сохраняет состав и текст | lease takeover test |
| A5 | Потеря claim token новым владельцем не включает kill-switch | race test |
| A6 | v3 → v4 миграция атомарна и идемпотентна | migration fixtures + повторное открытие |
| A7 | Legacy delivered cost классифицируется known/pending/unknown | migration matrix test |
| A8 | Free-zero, reported cost и token estimate дают known | pricing/reconcile tests |
| A9 | Unknown cost видим и не маскируется нулём | queue/stats/CLI tests |
| A10 | Unknown cost продолжает волну с warning | runWave test |
| A11 | Known cap и `maxCost=0` сохраняют semantics | runWave tests |
| A12 | `npm run typecheck` | exit 0 |
| A13 | `npm test` | все тесты зелёные |
| A14 | `npm run v2:smoke` | ok |
| A15 | Live same-id probe на OpenCode 2.4.2 | один prompt id → одно durable сообщение |

## 9. Риски и открытые вопросы

- **Совместимость сервиса.** Гарантия опирается на first-admission-wins по `id` в OpenCode
  2.4.2. Владелец: реализация; закрывается live probe A15.
- **Длительный stall и просроченная аренда.** Два воркера могут вызвать prompt с одним id;
  сервис дедуплицирует, а complete разрешён только текущему claim token. Закрывается A5.
- **Атрибуция стоимости.** Session delta может включать соседние ходы; это остаётся оценкой,
  не биллингом. Точная per-message биллинговая атрибуция — non-goal.
- **Rollback.** Добавляемая схема не удаляет старые поля, но старый бинарник не понимает
  batch/cost state. Откат только через backup/restore без активного wake.

Открытых продуктовых вопросов после ответов пользователя нет.

## 10. Решения и альтернативы

- **Устойчивый id + retry вместо terminal unknown.** Выбрано: сервис v2.4.2 обеспечивает
  first-admission-wins, поэтому повтор безопасен. Альтернатива — терять возможную доставку.
- **Отдельная batch-сущность вместо дублирования prompt/cost по событиям.** Выбрано: пачка
  является реальным владельцем prompt id, текста и стоимости; исключает расхождение строк.
- **Unknown cost продолжает волну с warning.** Выбрано пользователем; известная стоимость
  по-прежнему ограничивает волну. Fail-closed альтернатива отклонена.
- **Backfill существующих delivered строк.** Выбрано вместо сброса стоимости или отказа
  открывать старые базы.

## 11. Подтверждение

Пользователь подтвердил три развилки 2026-11-29:

- unknown cost → продолжить с предупреждением;
- timeout/abort prompt → повторять тот же устойчивый id;
- оптимизация followUp polling → оставить отдельным follow-up.

SPEC подтверждён. PLAN подготовлен и прошёл последовательный review без субагентов;
реализация выполняется по карточкам R1 → R2 → R3 → R4.
