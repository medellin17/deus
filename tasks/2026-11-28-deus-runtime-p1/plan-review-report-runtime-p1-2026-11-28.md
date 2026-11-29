# Runtime P1 — plan review report

> Дата: 2026-11-28.
> План: `plan-10-runtime-p1-2026-11-28.md` (черновая v1).
> Ревью: три независимых read-only прохода (A/E, B/C, D/E).
> Вердикт по v1: **план не готов к реализации**. Critical не найдено; Major требуют доработки.

## Сводные findings

| Severity | Часть плана | Проблема | Почему важно |
|---|---|---|---|
| Major | R2 / client lifecycle | `Service.discover()/ensure()` не входят в HTTP deadline; pipeline берёт lock до discovery | Зависание discovery удерживает runner/lock, SIGINT не освобождает сразу |
| Major | R2 / operation budget | Нет общего deadline на шаг/followUp/wave; cleanup может добавить несколько полных timeout | Заявленный timeout не является верхней границей времени |
| Major | R2 / prompt delivery | Timeout `session.prompt` неотличим от «доставлено»; wake может повторить сообщение | Дубликат хода и расхода, race с lease |
| Major | R2 / verification | Fake client не доказывает отмену реального HTTP socket и выход процесса | Исходный дефект может остаться |
| Major | R1 / abort | Signal не проведён через все gate call sites и side-effect boundaries | После abort возможен retry, commit, merge или accept |
| Major | R3 / cost predicate | Известность модели не равна известности стоимости; нет tokens/NaN/negative validation | Cap может быть обойден через `NaN` или отсутствующие tokens |
| Major | R3 / propagation | `costKnown` теряется в `priorCost`, planner retries, advisor, resolver и team aggregate | Unknown первой попытки исчезает после известной следующей |
| Major | R3 / persistence | Не сохраняются промежуточные попытки и их стоимость | Crash между попытками теряет spend и может повторить side effects |
| Major | R3 / compatibility | Нет матрицы старых checkpoints и способа продолжить без cap | Resume может молча обойти лимит |
| Major | R3 / enforcement | Planner retry, последняя team-задача, advisor и resolver не имеют единого post-spend fail-closed | Реальные spend-пути обходят cap |
| Major | R3 / wake | `pending` и `unknown` стоимость смешаны; free-zero не сохраняется; baseline/model не сохраняются | Soft cap wake остаётся нечестным |
| Major | R4 / smoke | `sleep 2` при timeout 900s не воспроизводит ложный timeout; `hungerg-free --max-cost 0` не проверен | Успех smoke не доказывает DoD |
| Major | R3 / default | `opencode-go/hy4-flash-free#high` не внесён в free list | Обычный запуск с cap будет ошибочно отказан |
| Minor | R2 / observability | Нет структуры timeout error: operation, ids, elapsed, cleanup | Сложно отличить deadline от provider error |
| Minor | R3 / boundary | Pipeline использует `>`, team/wake `>=`; `maxCost=0` не определён | Непредсказуемое поведение на границе |
| Minor | R2 / Promise.race | Нет тестов pre-abort, late reject, listener/timer cleanup | Возможны утечки и неверная классификация |
| Minor | R4 / rollback/docs | Нет reverse order, legacy resume check и полного docs delta | Откат и документация не завершены |
| Minor | B/C / x10 | Нет request-budget/load прогона; polling грузит весь transcript | Рост нагрузки может деградировать latency |

## Решения для v2

1. **Service discovery** включается в deadline-обёртку; client создаётся до project lock. Внешний signal проверяется до discovery.
2. **HTTP helper** получает абсолютный deadline. Per-call timeout не может превысить остаток операции. Cleanup имеет отдельный общий budget и явный верхний предел шага.
3. **Prompt timeout** после отправки помечается `deliveryUnknown`; wake не повторяет такой prompt автоматически, а сохраняет terminal failure в существующих полях outbox. Lease покрывает worst-case delivery.
4. **Real socket smoke** использует локальный HTTP/TCP-сервер, настоящий `OpenCode.make`, subprocess watchdog, проверку socket/lock.
5. **Abort** передаётся во все gate call sites; перед commit/merge/accept проверяется signal. Abort после собственного merge приводит к безопасному откату по существующим правилам.
6. **Cost known** определяется по фактическим данным: finite reported cost, finite token estimate или явный free-zero. Неизвестная модель без tokens и known paid model без tokens — unknown. Provider numerics валидируются.
7. **Unknown propagation** добавляет `priorCostKnown`, `LeadVerdict.costKnown`, `RunState.costKnown`, `TeamRunResult.costKnown`; каждая оплаченная попытка сохраняется до следующей.
8. **Legacy checkpoints** получают матрицу и фикстуры. При cap legacy unknown → отказ; без cap resume работает с `cost=unknown`. Для явного продолжения без cap добавляется `--no-max-cost`.
9. **Cap semantics:** перед новой работой `knownSpent >= cap` → стоп; после работы `knownSpent > cap` → fail; unknown + cap → fail; `maxCost=0` → ничего не запускать.
10. **Default free** `opencode-go/hy4-flash-free#high` добавляется в явный список вместе с `hungerg-free`.
11. **Wake cost accounting** вынесен в отдельный Runtime P1b: tri-state `pending/known/unknown`, schema migration и soft-cap semantics. Runtime P1 закрывает HTTP deadlines wake и duplicate-delivery protection, но не заявляет честный wake cost cap.
12. **Smoke** состоит из трёх доказательств: heartbeat/concurrency во время gate; real socket/subprocess; live team smoke как дополнительная проверка. Отдельно проверяется `hungerg-free --max-cost 0` и число созданных сессий.
13. **R3 делится** на R3a (семантика/хранение/совместимость) и R3b (enforcement/display).
14. **Rollback/docs:** reverse order R4 → R3b → R3a → R2 → R1, без активных прогонов; typecheck/tests и legacy resume после downgrade.
15. **Нагрузка ×10** не является blocker P1, но фиксируется как follow-up; в smoke измеряется request rate при `parallel=8`.

## Повторное ревью v2 и решения v3

Повторный проход нашёл остаточные Major:

1. `followUp` deadline начинался после snapshot/prompt — v3 вычисляет deadline до snapshot и ограничивает finish/sleep.
2. Wake exactly-once не переживал crash между prompt и outbox commit — v3 сужает гарантию до наблюдаемого `deliveryUnknown`, добавляет bounded DB retry и документирует crash residual в P1b.
3. `TaskRunResult`/`leadCost` не имели собственного `costKnown` — v3 добавляет компонентные флаги и formatter.
4. Legacy `priorCost>0` мог маскировать unknown — v3 считает любой legacy `attempt>1` без `priorCostKnown=true` неизвестным.
5. Team early cost-stop мог удалить непроверенный worktree — v3 требует сохранить branch/worktree/review evidence.
6. Wave deadline не покрывал reconciliation — v3 передаёт абсолютный deadline и ограничивает группы/финальный reconcile.
7. Pipeline `applyRun` не получал top-level signal — v3 добавляет общий signal и post-merge compensation.
8. Aborted baseline мог сохраниться как red — v3 запрещает частичный baseline и перезапускает/строгит resume.
9. Team comparator после executor был неоднозначен — v3 разделяет `>=` для новой работы и `>`/unknown для текущей.
10. Мелкие: abortable sleep, discovery subprocess evidence, wake `estimateCost() === undefined` без zero-coercion.

11. Terminal outbox transition после `deliveryUnknown` мог не записаться и событие оставалось claimable — v4 добавляет bounded retry/lease renewal и fallback `.deus/wake.disabled`, чтобы wave остановился и дубль не стал возможен.

## Статус

Финальные вердикты: архитектурный проход — Plan ready; evidence-проход — Plan ready; race-проход — Plan ready после v4. SPEC approved. Реализация может начинаться.

## Результат реализации (2026-11-29)

R1–R4 реализованы и верифицированы в рабочем дереве: 496 тестов, typecheck, real socket/subprocess
smoke и live team smoke на `hungerg-free` зелёные. Отчёты —
`code-verification-report-r1-2026-11-28.md` и
`code-verification-report-r{2,3a,3b,4}-2026-11-29.md`. Коммит pending.
