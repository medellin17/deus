# Runtime P1 — R3b code verification

> Дата: 2026-11-29.
> Карточка: R3b «Cost cap enforcement и display».
> SPEC: `SPEC.md` (approved).
> План: `plan-10-runtime-p1-2026-11-28.md` §6.
> Режим: `code-verifier`, проходы F/G/H. Субагенты не вызывались.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `npm test -- --test-reporter=dot` | 0 | **496/496** |
| `git diff --check` | 0 | без whitespace-ошибок |

## F. Соответствие плану

- `preflightCostCap` проверяет явный free/table price до сессии; unknown model + cap и `maxCost=0` отказывают.
- CLI preflight покрывает pipeline, plan-only и team; pipeline дополнительно проверяет registry model overrides.
- `--no-max-cost` явно перекрывает `deus.json` и `--max-cost`; help и team flag wiring покрыты тестами.
- Pipeline и planner используют `>= cap` перед новой работой, unknown/`> cap` после текущей операции; exact equality завершает текущий gate/merge, но не запускает следующий шаг/retry.
- Исправлен carried-cost расчёт после checkpoint: текущий slot вычитается из aggregate до добавления `priorCost` и новой попытки.
- Team использует единый `TeamBudget`; unknown/overshoot останавливает новые задачи, а exact equality разрешает текущей завершиться.
- Ранний team cost-stop коммитит attempt branch, оставляет worktree и review evidence, исключая их из sweep.
- Advisor и conflict resolver включают unknown в aggregate; legacy unknown checkpoint с cap отказывает до новой сессии.
- CLI, run/step/planner artifacts и team summary показывают `unknown` вместо `$0.0000`.
- Wake `estimateCost() === undefined` оставляет стоимость неразрешённой.

**Вердикт F:** реализация соответствует карточке R3b.

## G. Регрессионный анализ

- Existing 477 тестов R3a остались зелёными; добавлено 19 тестов R3b, итог 496.
- Параллельные team-задачи сохраняют прежний merge lock; budget-state не является вторым писателем board/git состояния.
- `TeamBudget` живёт только в памяти одного run и отвечает только за stop-решения; cost facts остаются в `TaskRunResult`/run artifacts.
- Early cost-stop не меняет board schema: verification payload использует существующее JSON field.
- `applyRun` без cap сохраняет прежнее поведение; capped unknown state возвращает branch до resolver session.
- `--no-max-cost` не меняет checkpoint schema и не удаляет历史 spend.
- Альтернатива — проверять cap только после пула — отклонена: она позволяет лишние spend; текущая схема допускает overshoot только уже запущенных parallel задач.

**Вердикт G:** критических и major регрессий не выявлено.

## H. Качество, безопасность, эксплуатация

- Preflight и post-spend errors содержат operation/model и известную сумму либо явное `unknown`.
- Team early-stop сохраняет branch/worktree/review, а не удаляет потенциально ценную работу.
- Numeric subtotal и knowledge flag разделены; unknown не может выглядеть как нулевой бюджет.
- `configuredMaxCost` — один resolver для CLI и team flags.
- Новых зависимостей, секретов и debug-выводов нет.
- Остаточный риск P1b: durable wake cost states и exactly-once crash protocol по-прежнему вынесены отдельно.

**Вердикт H:** `[Critical]` и `[Major]` не выявлены.

## Документация

- Обновлён `SYSTEM_INVARIANTS.md`: preflight, cap boundaries, early-stop evidence, unknown display.
- Полная синхронизация `src/v2/README.md` и live evidence — R4.

## Итог

**R3b функционально готова.** Осталась R4: интеграция, live smoke, финальная документация и итоговое ревью. Коммит не создавался.
