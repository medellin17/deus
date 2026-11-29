# Runtime P1b R3 — durable cost state verification

> Дата: 2026-11-29.
> Карточка: R3 «Durable cost state и честный soft cap».
> SPEC: `SPEC.md`; PLAN: `PLAN.md` §R3.
> Режим: code-verifier F/G/H, без субагентов.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `node --import tsx --test src/__tests__/v2/cli-wake.test.ts src/__tests__/v2/wake.test.ts` | 0 | 57/57 |
| `git diff --check` | 0 | без whitespace-ошибок |

## F. Соответствие плану

- Reconcile работает по `wake_batches`, а не по первой строке события.
- `pending/known/unknown` сохраняются в БД; известная стоимость требует finite non-negative
  числа, unknown — причины.
- Model/baseline используются из batch; unknown может быть уточнён позже.
- Free-zero, reported cost и token estimate проверены.
- Unknown продолжает волну с одним warning; known cap и `maxCost=0` сохранены.
- Stats/CLI показывают known subtotal и число pending/unknown пачек.
- Prepared/orphan batch не попадает в spend stats.
- Read-only v3 status работает без миграции.

**Реализация соответствует карточке R3.**

## G. Регрессии

- Прежние coalesced-cost, wave-scope, cap, queued-turn и token-estimate tests зелёные.
- `costOf()` сохраняет совместимую известную сумму; новый `costSummaryOf()` добавляет state.
- `--wake-status` на v3 использует legacy SQL и не повышает schema version.
- `openWake()` по-прежнему мигрирует v3 → v4 перед записью.
- `board.prune()` удаляет пустые batch, поэтому lifetime stats не накапливают orphan spend.
- Warning не меняет exit code; реальные ошибки по-прежнему возвращают 1.

Регрессий не выявлено.

## H. Качество

- Invalid cost/tokens и отсутствие baseline/model дают unknown, а не ноль.
- Abort/deadline не превращает временный pending в unknown.
- Известный batch повторно не пересчитывается.
- SQL индексы поддерживают batch join/reconcile; полноценная нагрузка ×10 остаётся non-goal.
- Prompt text и secrets не выводятся в статус.
- Нет новых зависимостей или endpoint.
- Документация cost states/warning будет обновлена в R4.

## Minor / follow-up

- Session delta остаётся оценкой и может включать соседние ходы; SPEC это принимает.
- Live exactly-once probe и полный regression run остаются R4.

## Итог

R3 готова. Переход к R4 разрешён.
