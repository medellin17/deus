# Runtime P1b R2 — durable prompt protocol verification

> Дата: 2026-11-29.
> Карточка: R2 «Durable prompt protocol и crash recovery».
> SPEC: `SPEC.md`; PLAN: `PLAN.md` §R2.
> Режим: code-verifier F/G/H, без субагентов.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `node --import tsx --test src/__tests__/v2/sessions.test.ts src/__tests__/v2/wake.test.ts` | 0 | 97/97 |
| `git diff --check` | 0 | без whitespace-ошибок |

## F. Соответствие плану

- `followUp` передаёт стабильный id и возвращает `promptId`.
- `prepareDelivery()` атомарно сохраняет batch id, `msg_...` prompt id, точный текст,
  адресата, baseline и model.
- Claim существующей пачки не делает новый coalesce и использует сохранённый intent.
- Timeout/abort prompt теперь retryable; повтор использует тот же id/text.
- `complete()` не принимает второй baseline; только текущий claim token завершает пачку.
- `WakeClaimLostError` отделяет потерю аренды от DB failure.
- Crash после accepted prompt, crash до prompt, partial cancel и stale worker покрыты.

**Реализация соответствует карточке R2.** Существующий reconcile временно читает baseline/model
из batch, чтобы R2 не ломал cost tests; полноценный cost state будет закрыт в R3.

## G. Регрессии

- `messageTask` не передаёт id и сохраняет прежнюю семантику service-generated id.
- `wait:false` wake по-прежнему не ждёт ответа.
- Обычный reject и backoff/MAX_ATTEMPTS сохранены.
- Outbox commit failure после accepted prompt по-прежнему включает kill-switch.
- Потеря claim token новым владельцем больше не выключает всю очередь.
- Direct `complete()` из тестов/старого кода создаёт legacy unknown batch, поэтому не нарушает
  инвариант «delivered event has batch».
- Атомарные транзакции откатывают batch insert и event assignment вместе.

Регрессий не выявлено; существующие sessions/wake suites зелёные.

## H. Качество

- Новых endpoint, зависимостей и пользовательских id нет; prompt id генерируется внутри.
- Non-empty text, recipient и baseline валидируются до записи.
- Invalid token JSON не роняет claim благодаря safe parsing.
- Claim loss не проглатывается: wave считает события skipped, новый владелец завершает пачку.
- Ошибка prepare до prompt не отправляет сообщение и не включает kill-switch.
- Prompt text не выводится в статус/логи.
- Документация exactly-once/repeat semantics будет обновлена в R4.

## Minor / follow-up

- Live same-id probe на реальном OpenCode остаётся обязательным R4.
- Cost state `pending/known/unknown` и warning semantics закрываются в R3.

## Итог

R2 готова. Переход к R3 разрешён.
