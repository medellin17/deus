# Runtime P1b R1 — schema v4 and batch store verification

> Дата: 2026-11-29.
> Карточка: R1 «Schema v4 и batch store».
> SPEC: `SPEC.md`; PLAN: `PLAN.md` §R1.
> Режим: code-verifier, последовательные F/G/H проходы. Субагенты не вызывались.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `node --import tsx --test src/__tests__/v2/wake.test.ts` | 0 | 45/45 |

## F. Соответствие плану

- `SCHEMA_VERSION = 4`, `wake_batches`, cost-state CHECK и индексы добавлены.
- Legacy delivered groups получают batch rows; known/pending/unknown classification покрыта.
- Stale non-delivered `batch_id` очищается без удаления валидного intent.
- `board.prune()` удаляет orphan batches в той же транзакции.
- Повторное открытие не дублирует batch rows.

**Реализация соответствует карточке R1.**

## G. Регрессии

- `openStoreReadonly()` пока не читает `wake_batches`, поэтому v3 read-only status не ломается.
- `board.prune()` вызывается только после `openStore()`, который гарантирует схему v4.
- Миграция остаётся атомарной; ошибка закрывает БД и не повышает `user_version`.
- Новые поля additive; старые `wake_events.cost*` не удаляются.
- Контракты `WakeQueue` и `runWave` в R1 не менялись.

Регрессий не выявлено. Targeted wake suite включает существующие delivery/coalesce/lease tests.

## H. Качество

- Нет новых зависимостей, endpoint, привилегий или пользовательского ввода.
- `prompt_text` legacy заполняется пустой строкой только для уже доставленных групп и не
  используется для повторной отправки.
- Finite cost validation выполняется при backfill; новые записи будут валидироваться в R2/R3.
- Ошибки миграции не проглатываются.
- Документация поведения v4 будет обновлена в R4; промежуточный docs delta не требуется до
  завершения протокола.

## Minor / follow-up

- Read-only legacy fallback станет необходим при переходе `stats/list()` на batch join в R3;
  он уже включён в PLAN R1/R3.
- Automatic backup перед миграцией не добавляется; rollback остаётся backup/restore.

## Итог

R1 готова. Переход к R2 разрешён.
