# Runtime P1b — plan review report

> Дата: 2026-11-29.
> SPEC: `SPEC.md` (approved).
> PLAN: `PLAN.md`.
> Режим: последовательные read-only проходы основного агента. Субагенты не вызывались по
> ограничению пользователя; это не независимое ревью другим агентом.

## Проход 0. Соответствие SPEC

- План решает ровно durable wake delivery/cost проблему P1b.
- Non-goals соблюдены: followUp polling, board task schema, общий cost cap и sandbox не
  затрагиваются.
- Acceptance A1–A15 покрыты карточками R1–R4 и проверками.
- Пользовательские решения сохранены: unknown cost продолжает волну с warning; prompt
  unknown повторяется тем же id; performance follow-up вынесен.

## Проход A. Архитектура и поверхность атаки

Найдены и исправлены до финального вердикта:

| Severity | Часть | Проблема | Решение в PLAN |
|---|---|---|---|
| Major | R1 / read-only compatibility | `--wake-status` на v3 без `wake_batches` упал бы после обновления кода | Добавлен read-only legacy fallback без миграции/записи и тест |
| Major | R1/R3 / prune и stats | `board.prune()` оставлял бы orphan batches, а stats мог считать prepared/orphan spend | Добавлено каскадное удаление пустых batch в `prune()`; stats/reconcile считают только batch с delivered events |
| Major | R2 / источник истины | `complete()` с baseline-аргументами дублировал бы baseline в batch и событиях | Baseline принадлежит только `prepareDelivery()`; аргументы удалены из `complete()` |
| Major | R2 / новая DB-точка | Не было поведения при ошибке `prepareDelivery()` между claim и prompt | Claim loss → skip; иная DB ошибка → pending + wave error, без prompt/kill-switch |
| Minor | R1 / инварианты | Не было индексов и DB CHECK для cost state | Добавлены unique prompt id, batch/cost indexes и CHECK; finite validation в TypeScript |

Новых точек ввода от пользователя, привилегий, endpoint/socket или зависимостей нет.
`prompt_text` уже находится в `payload_json`; `--wake-status` не должен его печатать.
Стабильный id генерируется внутри раннера, не принимается от пользователя.

## Проход B. Зависимости и деградация

- R1 не имеет внешних зависимостей; миграция атомарна.
- R2 зависит от semantics OpenCode 2.4.2; live probe A15 обязателен.
- R3 переживает недоступный сервис через pending/unknown и warning.
- Ошибка после accepted prompt сохраняет существующий `.deus/wake.disabled` fallback.
- In-place downgrade не поддерживается; rollback — backup/restore без активного wake.
- Нагрузка ×10 и polling не входят, скрытого performance scope нет.

## Проход C. Конкуренция и crash

Проверены окна:

1. claim → prepare: crash до prepare не отправляет сообщение;
2. prepare → prompt: retry использует тот же id/text;
3. prompt accepted → complete: retry получает существующий admission;
4. complete → response: claim token CAS исключает двойной commit;
5. lease expiry → takeover: старый воркер получает `WakeClaimLostError`, новый завершает
   ту же идемпотентную пачку без kill-switch;
6. частичный cancel: сохранённый prompt text не меняется;
7. prune: batch удаляется только после удаления всех ссылок.

Остаточное принятое допущение: session cost delta может включать соседние ходы; SPEC явно
оставляет биллинговую точность вне scope.

## Проход D. Деплой и rollback

- Схема v4 additive; старые поля не удаляются.
- Read-only status работает до миграции.
- Миграция и backfill выполняются в одной immediate-транзакции.
- Более новая schema по-прежнему отклоняется.
- Перед production-миграцией требуется backup; автоматический backup в P1b не добавляется.
- Порядок отката кода R4 → R3 → R2 → R1 зафиксирован.

## Проход E1. Верификация

- Unit/integration: migration, crash windows, lease race, cost state, warning/cap.
- Статический анализ: typecheck после R2/R3 и полный R4.
- Smoke: `v2:smoke`.
- Live: реальный OpenCode 2.4.2 same-id probe; unit fake не заменяет его.
- Diff/whitespace: `git diff --check`.

## Проход E2/E3. Scope и сложность

- Нет scope creep: одна batch-сущность имеет три реальных потребителя — delivery retry,
  cost reconciliation, stats/prune.
- Нет новых зависимостей, CLI-флагов или generic framework.
- `wake.ts` остаётся глубоким модулем; pass-through слой не добавляется.
- Delivery status, batch intent и cost state разделены; запрещённые состояния перечислены.
- Единственный писатель — `SqliteWake`; schema — `store.ts`; orchestration — `runWave`.

## Финальные Minor

1. В warning и status нужно явно писать, что `pending_cost/unknown_cost` — число пачек, а
   не событий.
2. Live probe должен проверять не только inbox, но и durable `message.list`: один user
   message с заданным id.
3. В документации rollback нужно повторить, что in-place downgrade не поддерживается.

Эти замечания не блокируют реализацию и включены в R4.

## Вердикт

**План готов к реализации.** Критических и Major замечаний после доработки не осталось.
