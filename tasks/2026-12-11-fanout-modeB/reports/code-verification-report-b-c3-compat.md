# Code verification — C3 fan-out B: rebuild после краша + сосуществование с A

VERDICT: pass
Defect class: none

Scope: только угол «rebuild после краша и сосуществование с режимом A» в объёме
карточки C3 (PLAN.md C3). Полные C4 asserts/resume/mixed-mode не требовались и
не проверялись как критерий (см. «Вне scope»).

## Таблица проверок

| Команда | Exit | Ключевое число / хвост |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 141, suites 15, pass 141, fail 0 (заявленные 141 подтверждены) |
| `node --import tsx --test --test-name-pattern="rebuilds valid candidates\|routes a changes_requested plan to one single-planner rework\|keeps strict n=1\|orphan generation" src/__tests__/v2/stack.test.ts` | 0 | tests 5, pass 5, fail 0: rebuild, rework-single, B n=1-off, A n=1-off, A orphan generation |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |

## Карта DoD/acceptance ↔ evidence

| Пункт C3 (фокус проверки) | Evidence |
|---|---|
| (а) Rebuild из слотов: crash после волны, до выбора — winner восстанавливается из `slot.text`, не из артефактов/памяти | Тест «rebuilds valid candidates and the winner from candidate slots on resume» (`stack.test.ts:5136`): манифест вручную возвращён в `running`, судейский слот/`judge` удалены, `plan-candidate-*.json` удалены; resume = 0 сессий планера, ровно 1 судья, `lastPlanFanout.winner=0`, `plan.json.goal="Goal A"`. Код: `collectValidCandidates` (`stack.ts:2336-2355`) reparse-ит `parseStackPlan(slot.text)` для succeeded-слотов; `valid===false` исключается без reparse; битый `valid===true` слот → `FanoutCheckpointError` (второй под-кейс того же теста: `invalid_checkpoint`, 0 вызовов executor). |
| (а, смежные окна crash) crash между selected и записью плана / succeeded-судья без scores | Код присутствует в C3-объёме: `status==="selected"` → `writeWinnerPlan(validCandidates)` без новой судейской сессии (`stack.ts:2661-2662`); reparse сохранённого судейского текста до бюджетных гейтов (`stack.ts:2716-2719`). Отдельных посвящённых тестов в C3 нет — они запланированы в C4 («resumes selected scores…», «reparses stored judge text…»); здесь это зафиксировано как код-подтверждено, тест-подтверждено только тестом rebuild выше. |
| (б) Сужение A orphan/unexpected не ломает A | Полный прогон 141/141 зелёный, включая A-suite. Сужение: unexpected — `startsWith(verify-<card>-g<gen>-node- \| plan-review-g<gen>-node-)` вместо `includes(-g<gen>-node-)` (`stack.ts:512-518`); orphan-regex anchored `^(?:plan-review\|verify-.+)-g(\d+)-node-` (`stack.ts:523`). Существующий A orphan-тест (`stack.test.ts:3387`, слот `plan-review-g9-node-0` без манифеста) зелёный — anchored regex по-прежнему ловит настоящие A-слоты. |
| (б) Сужение не открывает дыру в объёме C3 | `plan-g*` слоты больше не считаются A-orphan — это и было нужно: раньше rebuild падал в `assertStackState`, т.к. старый regex `/ -g(\d+)-node-/` ловил `plan-g1-node-0`. B-слоты при этом не «невидимы»: их читает только `runPlanFanout` по точному `stepId` из манифеста (`slotOf`), источник истины — слот, не evidence-файлы. Остаточная дыра «мусорный `plan-g9-*` без манифеста/сводки» — осознанно отложена в C4 (`assertNoOrphanPlanFanoutSlots`, PLAN C3 п.1: «полная проверка — C4»); в C3-объёме не считается дефектом. Аналогично слоты вне префикса фаза/карта текущего A-манифеста не флагаются unexpected — это предписанное PLAN P8 скоупинг-решение. |
| (в) Q7: переделка — одиночный путь, волна не запускается | Тест «routes a changes_requested plan to one single-planner rework» (`stack.test.ts:5085`) зелёный: ровно один вызов `plan`, 3 planner-входа волны только initial, 1 судья только initial, `planRework=1`, повторный changes_requested → blocked/exit 2. Диспатч: `planSinglePath` при `planRework>=1`/`reworkFeedback`/`planLimitRework` (`stack.ts:3435-3440`); манифест (resume) перебивает singlePath — только для активной волны. |
| (г) Progress payload ↔ таблица C3 (для будущей C5) | Типы `StackProgress` (`stack.ts:257-260`) и эмиссии байт-в-байт по таблице: node-start `{type,index,n,accent:string,stepId}` (`2558-2564`); node-end `{type,index,n,accent,valid,invalidReason?,result}` (`2624-2632`, invalidReason опускается при undefined — соответствует `?`); judge `{type,result}` (`2914`); selected `{type,winner,n,score,maxScore:20,tieBreak:"unique"\|"lowest-index"}` (`2705-2712`). Расхождений полей нет; C5 может рендерить по этой таблице. |
| Без `fanout.plan` (n=1/off) путь как раньше | Тесты «keeps strict n=1 behavior when plan fan-out is configured off» (B, `stack.test.ts:5116`) и A-аналог с тем же именем — оба зелёные в фильтре; `planFanout`/`lastPlanFanout` отсутствуют, step id `plan`, 0 planner-волны, 0 судей. Полный прогон 141/141 подтверждает отсутствие регрессий legacy-пути. |

## Вне scope (не проверялось как критерий, C4)

- Полный набор `assertPlanFanout*` (форма манифеста, generation-инвариант целиком,
  orphan `plan-g*` без сводки, manifest вне фазы planning).
- Вся матрица mixed-mode переходов resume (смена n/select, legacy-слот поверх
  волны и т.п.), посвящённые тесты selected/reparse судьи.
- Совместный прогон B+A в одном run («keeps mode A fan-out working after a
  mode B wave») — карточка C4; здесь сосуществование доказано только отсутствием
  регрессий A-suite в общем прогоне и скоупингом проверок.

## Что не удалось проверить

- Ничего из объёма фокуса (а–г): все три команды запускались, exit 0.
- Не запускались `cli-stack.test.ts`/`card-stack.test.ts`/`fanout.test.ts` целиком —
  вне заданного verification hint; регрессия A внутри `stack.test.ts` покрыта полным прогоном.
