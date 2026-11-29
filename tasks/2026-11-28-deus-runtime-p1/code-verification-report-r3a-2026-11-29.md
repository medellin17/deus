# Runtime P1 — R3a code verification

> Дата: 2026-11-29.
> Карточка: R3a «Семантика и хранение стоимости».
> SPEC: `SPEC.md` (approved).
> План: `plan-10-runtime-p1-2026-11-28.md` §5.
> Режим: `code-verifier`, проходы F/G/H. Субагенты не вызывались.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `npm test -- --test-reporter=dot` | 0 | **477/477** |
| `git diff --check` | 0 | без whitespace-ошибок |

## F. Соответствие плану

- `estimateCost` возвращает `number | undefined`; неизвестная модель и invalid tokens дают `undefined`.
- Явный `FREE_MODELS` содержит `hungerg-free`, `hy4-flash-free` и `tokenharbor/...:free`.
- `resolveCost` различает reported positive, free zero, table estimate и unknown; invalid cost/tokens fail closed.
- `StepExecution` получил `costKnown`/`priorCostKnown`, `RunState` — aggregate `costKnown`.
- Executor использует единый resolver в success и cleanup paths.
- Pipeline сохраняет aggregate knowledge и каждую failed gated attempt до retry.
- Planner получил `priorCost`/`priorCostKnown` и `onCheckpoint`; unknown первой попытки переживает известную вторую.
- `LeadVerdict`, `TaskRunResult`, `TeamRunResult` получили компонентные и aggregate flags.
- Legacy-матрица покрыта тестами: zero без флага неизвестен, retry без `priorCostKnown` неизвестен даже при положительном `priorCost`.
- `followUp` и wake больше не превращают `estimateCost() === undefined` в ноль.

Display и enforcement намеренно оставлены R3b: `cost=unknown`, preflight cap, `>=`/`>` boundaries и `--no-max-cost`.

**Вердикт F:** реализация соответствует карточке R3a.

## G. Регрессионный анализ

- Сигнатура `estimateCost` сужена по возвращаемому типу; все production call sites обновлены, wake уже проверяет `undefined`.
- Новые checkpoint fields optional; старые JSON читаются, а legacy-значения трактуются fail-closed.
- Числовой `cost` остаётся известным subtotal для совместимости; `costKnown=false` запрещает будущий cap-enforcement.
- `state.costKnown=false` липкий: последующая известная попытка не может стереть неизвестную.
- SQL schema и board schema не менялись.
- Existing 458 тестов R2 остались зелёными; добавлено 19 тестов R3a, итог 477.
- При отсутствии provider cost операция не падает без cap, но помечается unknown; предупреждение логируется executor'ом.

**Вердикт G:** критических и major регрессий не выявлено.

## H. Качество, безопасность, эксплуатация

- Валидируются все token numerics, включая cache write, и reported cost.
- Unknown propagation имеет один источник истины — `costKnown`/`priorCostKnown`; aggregate пересчитывается из records.
- Retry checkpoint пишется до изменения `priorCost` и до следующего executor call.
- Новых зависимостей, секретов и отладочных выводов нет.
- Наблюдаемость: invalid/unknown cost логируется с model; flags сохраняются в run/team evidence.
- Остаточный риск: без R3b CLI ещё показывает числовой subtotal как `$...`; это известно и закрывается следующей карточкой.

**Вердикт H:** `[Critical]` и `[Major]` не выявлены.

## Документация

- Обновлён `SYSTEM_INVARIANTS.md`: three-state cost, sticky unknown, legacy matrix, retry persistence.
- Полный README/display update — R4.

## Итог

**R3a функционально готова.** Следующая карточка R3b: cost cap enforcement и `cost=unknown` display. Коммит не создавался.
