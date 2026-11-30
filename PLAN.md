# PLAN: defect class for verify — plan/spec/environment

> Задача: `SPEC.md` (2026-11-30), статус `implemented`
> Порядок: строго C1 → C6, код после независимого review плана (см. `.context/plan-review-report.md`)

## Design brief

### Состояние

`StackState` — дискриминированный union в `run.json`, единственный писатель —
`runStack`. Добавляется фаза:

```
verifying --(changes_requested + plan)--> replanning
replanning --(planner ok + targeted review pass)--> implementing (та же карточка)
replanning --(review не pass | второй дефект)--> blocked
implementing --(implementer BLOCKED plan/impossible)--> replanning
implementing --(implementer BLOCKED spec)--> blocked
```

`replanning` не пишет `PLAN.md`/`plan.json` до pass. Пока phase = `replanning`,
`readCheckedPlan` продолжает видеть старый принятый план и старый hash, поэтому
resume и `assertStackDocumentsUnchanged` остаются валидными.

### Инварианты и где проверяются

| Инвариант | Проверка |
|---|---|
| `pass` только `none` | `parseVerdict` + unit-матрица |
| plan-маршрут меняет ровно одну карточку | `assertSingleCardRevision` перед review |
| `cardRework` и `cardPlanRework` не смешиваются | поля `StackCardProgress`, переходы C4/C5 |
| старый verify не переиспользуется после правки плана | `verifiedPlanHash` в checkpoint |
| файлы плана не меняются до review pass | `writePlanFiles` только в ветке pass C4 |
| legacy-чекпоинт читается | `assertCardProgress` + нормализация при чтении |
| второй plan-дефект → blocked | `cardPlanRework === 1` guard |

### Границы

- `verdict.ts` — чистый парсер/типы, без I/O.
- `block.ts` — чистый парсер машинного BLOCKED, без I/O.
- `stack-plan.ts` не меняется: структурная проверка живёт в `stack.ts` рядом с
  `writePlanFiles`/`readCheckedPlan`.
- `lead.ts`, `team.ts`, `board.ts`, `swarm.ts` не меняются. `pipeline.ts`
  меняется только в условиях отображения `run.md` для фазы `replanning`.

### Ошибки и деградация

- Невалидный `defect`, BLOCKED, plan/review JSON → `failed` (fail-closed),
  старые runner-owned файлы не перезаписываются.
- Planner вернул тот же план / изменил чужую карточку / id → `blocked` с причиной
  (данные для человека), без записи файлов.
- Planner ответил `{"defect":"spec"}` → `blocked`, без targeted reviewer.
- Abort/таймаут на любом шаге → `interrupted`, как в текущем stack.

## C1. Verdict contract: `defect` + строгий парсер

**Зависимости:** нет.

**Файлы:**
- `src/v2/verdict.ts`: `VerdictDefect`, поле `defect`, матрица допустимых
  комбинаций, `legacyVerdictDefect(name)` для чтения старых чекпоинтов,
  `formatVerdict` печатает `Defect: …` (для legacy — нормализованный класс).
- `src/v2/stack.ts`: в `buildStackReviewerPrompt` и `buildStackVerifierPrompt`
  добавить `defect` в JSON-контракт и правила классификации; verifier-промпт
  прямо запрещает `pass`, если карточка нарушает acceptance/non-goals SPEC.
- `src/__tests__/v2/verdict.test.ts`: матрица валидных/невалидных комбинаций,
  отсутствующий `defect`, `pass`+`plan`, `blocked`+`plan`.
- `src/__tests__/v2/stack.test.ts`: хелперы `review()`/`verifyVerdict()` получают
  `defect` (по умолчанию `plan` для plan-review, `code` для verify), чтобы
  существующие сценарии оставались валидными.

**Проверка:**
- `node --import tsx --test src/__tests__/v2/verdict.test.ts`
- `npm run typecheck`

**Откат:** удалить поле и вернуть промпты; другие карточки не зависят от
внутренностей парсера, кроме чтения `defect`.

**Деградация:** legacy-вердикты без `defect` не ломают resume; новый ввод без
`defect` отклоняется.

## C2. Implementer BLOCKED parser

**Зависимости:** нет (можно параллельно C1).

**Файлы:**
- `src/v2/block.ts` (новый): `ImplementerBlock`, `parseImplementerBlock(text)`.
  Схема: `status:"blocked"`, `defect: impossible|plan|spec`, непустые `card`,
  `evidence[≥1]`, `conflict`, `minimal_fix`. Поддерживается один json-fence
  через `stripJsonFence`. Проза и JSON без `status:"blocked"` → `undefined`.
  Похоже на блокер, но невалидно → throw.
- `src/__tests__/v2/block.test.ts` (новый): валидный контракт, fenced JSON,
  невалидные `defect`/пустой evidence/проза/обычный JSON implementer.

**Проверка:** `node --import tsx --test src/__tests__/v2/block.test.ts`,
`npm run typecheck`.

**Откат:** файл изолирован; удаление возвращает прежнее поведение.

**Деградация:** обычный текстовый отчёт implementer не парсится и не блокирует.

## C3. Checkpoint model: `cardPlanRework`, `verifiedPlanHash`, `replanning`

**Зависимости:** C1.

**Файлы:**
- `src/v2/stack.ts`:
  - `StackCardProgress.cardPlanRework`, `verifiedPlanHash?`;
  - вариант `StackState` `phase: "replanning"` (`currentCard`,
    `cardPlanRework`, `reworkFeedback?`);
  - `assertCardProgress`: `cardPlanRework` 0|1, `verifiedPlanHash` — hash;
  - `cardProgress()`/`updateCardProgress()` понимают `replanning`;
  - `assertStackState` валидирует новую фазу и legacy-поля (`0` при отсутствии);
  - `readSpec`, `readApprovedSpec`, `readCheckedPlan` включают `replanning` в
    allowlist, иначе проверка документов в новой фазе упадёт;
  - отдельный accessor `replanProgress()` для `currentCard`/`cardPlanRework`/
    `reworkFeedback`; `cardProgress()` не требует `cardRework`/`gateAttempt` в
    `replanning`;
  - `assertSingleCardRevision(before, after, index)` — экспортируемая чистая
    проверка: goal, длина, порядок id, deep-equal нетронутых карточек, изменение
    целевой.
- `src/__tests__/v2/stack.test.ts`: unit `assertSingleCardRevision` (валидная
  правка, чужая карточка, порядок, без изменений) + resume legacy-чекпоинта без
  `cardPlanRework`/`verifiedPlanHash` + загрузка `replanning`-checkpoint через
  `assertStackState`.

**Проверка:** targeted stack tests + `npm run typecheck`.

**Откат:** поля optional при чтении, поэтому старый код игнорирует их; фаза
`replanning` без C4 недостижима.

**Деградация:** старый `run.json` продолжает читаться; новые поля не обязательны
для legacy-фаз.

## C4. Verifier routing + фаза `replanning`

**Зависимости:** C1, C3.

**Файлы:**
- `src/v2/stack.ts`:
  - `buildStackCardPlanPrompt` и `buildStackCardReviewPrompt` (экспорт для тестов);
  - ветка `verifying`: `defect` из §5.1; legacy-вердикт без `defect` сначала
    нормализуется через `legacyVerdictDefect`; план → `replanning`,
    spec/environment → `blocked`, `code` → прежний rework; `verifiedPlanHash`
    пишется при сохранении вердикта; stale-проверка учитывает hash плана в
    дополнение к `attempt`;
  - ветка `replanning`: переиспользование успешного planner-шага, парсинг
    `StackPlan` или `{"defect":"spec"}`, `assertSingleCardRevision`, targeted
    reviewer, запись плана только после `pass`, обновление `state.plan`/hash,
    переход в `implementing`; второй дефект → `blocked`;
  - после plan-rework `requireChanges` для этой карточки выключается (дефект был
    в карточке), gate и verifier остаются; при переходе на следующую карточку
    `cardPlanRework`, `verifiedPlanHash` и `requireChanges` сбрасываются;
  - `finish("blocked", …)` включает `defect` в текст.
- `src/__tests__/v2/stack.test.ts`:
  - verifier `changes_requested + plan` → planner 1, targeted reviewer 1,
    implementer перезапущен, `cardRework` не потрачен, новый verify не берёт
    старый вердикт;
  - второй plan-дефект → blocked, planner не повторён;
  - `spec`/`environment` → blocked без planner/implementer/close;
  - plan-rework принят, но implementer не изменил diff → карточка не падает на
    «step produced no changes»; verifier всё равно проверяет;
  - planner меняет чужую карточку → `blocked`/`failed`, файлы плана прежние;
  - crashed replanning resume переиспользует planner-шаг.

**Проверка:** `node --import tsx --test src/__tests__/v2/stack.test.ts`,
`npm run typecheck`.

**Откат:** вернуть ветку `changes_requested` к единому `cardRework`; новая фаза
останется недостижимой.

**Деградация:** при ошибке записи плана run падает, checkpoint остаётся
`replanning`, resume повторяет review без повторной оплаты planner.

## C5. Implementer BLOCKED routing

**Зависимости:** C2, C4.

**Файлы:**
- `src/v2/stack.ts`:
  - `runChangeStep` после успешного ответа вызывает `parseImplementerBlock`;
    валидный блокер → новый outcome `{ kind: "blocked", report }` до gate и
    `requireChanges`; невалидный блокер → `failed`;
  - `implementing`: `plan|impossible` → `replanning` (или blocked при
    `cardPlanRework === 1`), `spec` → blocked;
  - `closing`: блокер → blocked без plan-rework.
- `src/__tests__/v2/stack.test.ts`: сценарий SPEC §8.4 (несуществующая
  зависимость при non-goal), blocked при втором блокере, spec → blocked,
  невалидный блокер → failed, частичный diff не закрывает карточку.

**Проверка:** targeted stack tests + `npm run typecheck`.

**Откат:** убрать ветку `blocked` из `runChangeStep`; парсер остаётся
неиспользуемым.

**Деградация:** implementer без машинного контракта работает как раньше —
обычные diff/gate/rework.

## C6. Промпты агентов, документация, полная верификация

**Зависимости:** C1–C5.

**Файлы:**
- `.opencode/agents/verifier.md`: классификация `defect`, запрет ложного `pass`
  при нарушении SPEC карточкой, граница «блокер vs мнение».
- `.opencode/agents/implementer.md`: машинный BLOCKED вместо свободного
  «остановись и опиши конфликт», запрет правки PLAN/SPEC, граница факта и мнения.
- `src/v2/README.md`: stack lifecycle, новая фаза, контракты verdict/BLOCKED,
  лимиты, resume, legacy.
- `src/v2/pipeline.ts`: `run.md` показывает hash/счётчики и текущую карточку для
  фазы `replanning`.
- `SYSTEM_INVARIANTS.md`: инварианты defect routing, hash/checkpoint, fail-closed.
- `.context/next-steps-deus.md`: статус задачи и следующие шаги.
- `.context/code-verification-report.md`: evidence после прогонов.

**Проверка:**
- `npm run typecheck`
- `npm test` (полный suite)
- `git diff --check`
- точечный stack-сценарий C5 на `opencode-go/deepseek-v4.1-flash#high` или
  `opencode-go/hy4-flash-free#high` (только эти модели), если доступен live.

**Откат:** документация возвращается вместе с кодом C1–C5.

**Деградация:** без live-модели задача остаётся `implemented`, но не
`verified`; это фиксируется в отчёте, а не выдаётся за зелёный прогон.

## Матрица проверок по фазам

| После | Минимум |
|---|---|
| C1 | verdict tests, typecheck |
| C2 | block tests, typecheck |
| C3 | stack model tests, typecheck |
| C4 | stack routing/replan tests, typecheck |
| C5 | stack blocked scenario, typecheck |
| C6 | full suite, diff check, docs delta |

## Риски плана

- **Слишком широкая ветка C4.** Держим planner/reviewer в отдельных функциях и
  не трогаем обычные `plan`/`plan-review` шаги.
- **Двойной счётчик.** `cardPlanRework` сбрасывается только при переходе на
  следующую карточку; в `replanning` всегда 1, второй дефект — blocked.
- **Старый verify.** Без `verifiedPlanHash` возможен ложный pass после правки
  плана; поле вводится в C3 до wiring C4.
- **Потеря плана при crash.** Файлы пишутся только после targeted review pass;
  до этого старый план валиден, а planner-шаг переиспользуется из checkpoint.
