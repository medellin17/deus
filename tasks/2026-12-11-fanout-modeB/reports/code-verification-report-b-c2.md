# Code verification — карточка C2 fan-out B (`plan-fanout.ts`)

VERDICT: pass
Defect class: none

Scope: только C2 (`src/v2/plan-fanout.ts`, `src/__tests__/v2/plan-fanout.test.ts`)
против SPEC §4.2–4.3 и PLAN C2 + design brief §1.7/P5/P6/P13. C3+ не вердиктились.

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-fanout.test.ts` | 0 | `tests 4, pass 4, fail 0` (10.8 ms suites) — evidence исполнителя 4/4 перепроверено |
| `npm run typecheck` (`tsc --noEmit`) | 0 | 0 ошибок |
| Точечные adversarial-пробы: `node --import tsx --input-type=module -e '…'` (44 проверки: акценты/verdict-границы, fence, проза до/после/вокруг fence, лишний `total`/произвольный ключ, недостающий ключ, top-level extra/wrong key, `5.5`/`6`/`-1`/строка, дубль/пропуск/лишний idx, пустой/whitespace/tab/multiline/CR/501 comment, 500 ok, tie-break, немутация, порядок, пустой вход, дубль в select, промпт без winner EN+RU) | 0 | `TOTAL checks=44 failures=0` |
| `grep -n '^import' src/v2/plan-fanout.ts` + purity-grep (`fs|node:|crypto|exec|console.|process.`) | 0 | ровно 2 импорта: `import type {StackPlan}` (`stack-plan.ts`), `stripJsonFence` (`verdict.ts`); совпадений по I/O/crypto/executor нет |
| `git status --short -- <files C2>` | 0 | оба файла C2 — `??` (новые, untracked); `stack.ts`/`verdict.ts`/`stack-plan.ts`/`fanout.ts` в scope C2 не тронуты |

## Карта DoD/acceptance ↔ evidence

| Пункт карточки C2 / SPEC | Evidence |
|---|---|
| `PLAN_FANOUT_ACCENTS` ровно 5 строк из §1.7, idx0 `""` (SPEC §4.2/Q4) | Код `plan-fanout.ts:15-21` дословно совпал с §1.7 (проба accent1 verbatim + тест deepEqual всех 5); проба `len5 idx0 empty` ok |
| `formatPlanAccent` ошибка при `<0`/`≥5`/нецелом | Проба: `-1`, `5`, `1.5` → reject; тест добавляет `NaN` |
| `planAccentBlock(0)===""` (промпт кандидата 0 байт-в-байт одиночному); idx>0 ровно одна строка `\n\nАкцент кандидата: <акцент>` | Код `:128-131`; пробы block0/block2 ok; тест: акцент ровно 1 раз, без `\n` внутри |
| Маркеры P13 `PLAN_FANOUT_PENDING_ERROR`/`PLAN_FANOUT_JUDGE_INFLIGHT_ERROR` | Код `:5,8`, тест assert точных строк |
| `buildPlanJudgePrompt`: SPEC + каждый кандидат canonical JSON `JSON.stringify(plan,null,2)`; критерии/шкала/строгий формат §1.7; победителя не называет | Код `:138-178`; пробы: нет `winner` (lowercase) и нет RU-стемы `победит`, есть SPEC, `Кандидат 2`, canonical JSON обоих планов; тест — то же |
| `parsePlanJudgeScores` strict: fence-strip общим `stripJsonFence`, проза = ошибка | Импорт из `verdict.ts:48-52` (своей копии нет), `:222-225` startsWith/endsWith; пробы prose before/after/around-fence → reject; fence и plain JSON → ok |
| Top-level только `scores`; запись ровно 6 ключей без `total` | Код `:235-239`, `:250-258` (length===6 + все SCORE_KEYS); пробы extra `total`, arbitrary, missing, top-level extra/wrong → reject |
| Ровно по одной записи на валидный idx; уникальность; целые `0..5`; `comment` одна строка `1..500` | Код `:240-244,259-274,184-189`; пробы dup/missing/extra idx, `5.5/6/-1/"4"`, empty/whitespace/tab/multiline/CR/501 → reject; 500 ok; пустой valid set → reject |
| Результат сортирован по `index` | Код `:287`; проба shuffled `[2,0]` → `[0,2]`; тест deepEqual с валидным отсортированным |
| `selectPlanWinner`: сумма кодом, максимум, tie-break меньший idx, без порога (Q3), вход не мутируется, порядок не влияет | Код `:294-320` (`[...scores].sort`, totals кодом, `tied`-флаг сбрасывается при новом максимуме); пробы: tie→idx0/lowest-index, unique, все-нули→idx0, поздний уникальный максимум перебивает ранний tie, reverse/rotation идентичны, вход не переставлен, frozen-массив в тесте, пустой и дубль → ошибка |
| Типы `PlanJudgeScore`, `PlanFanoutManifest*`, `PlanFanoutSummary` (в `nodes[]` входит `accent`); assertions — C4 | Код `:24-112`: все типы объявлены, `PlanFanoutSummaryNode.accent` есть; assertions отсутствуют по карточке (C4) — не дефект C2 |
| Чистота модуля: без I/O/crypto/git/executor/раннера | grep: только 2 импорта выше; `stack.ts` не импортируется (нет цикла, P2) |
| SPEC §4.3 «модель не называет победителя; код считает сумму + tie-break» | Подтверждено пробами промпта и `selectPlanWinner` выше |

## Проходы F/G/H (кратко)

- **F (план):** все пункты «Что» карточки C2 реализованы; лишнего runtime-поведения нет (модуль никем не вызывается до C3 — scope creep не выявлен: `stack.ts`/`verdict.ts` не тронуты).
- **G (регрессии):** новый чистый модуль, существующих вызывающих нет; контракты существующих модулей не изменены (`stripJsonFence` только импортируется). Деградация: ошибки парсера/выбора — `Error` fail-closed, тихого fallback нет (вызывающий C3 превращает в `failed`).
- **H (качество):** проглоченных исключений нет (JSON.parse обёрнут с пробросом контекста), отладочного мусора (`console.*`) нет, секретов/I/O нет. Замечание вне контракта (не дефект): `selectPlanWinner` не ре-валидирует диапазон баллов и опирается на домен парсера `0..5` (sentinel `best=-1`); карточка такой ре-валидации не требует — вход обязан быть выходом `parsePlanJudgeScores`.

## Что не удалось проверить

- Живой/paid судейский прогон: не запускался и по SPEC Q6 не является критерием приёмки (fake/unit-пробы выше — достаточное evidence для C2).
- C3+ (волна, resume, assert) — вне scope этой проверки, вердикт по ним не выносится.
- Дублирующиеся ключи внутри одного JSON-объекта текстом (`{"scores":…,"scores":…}`) неотличимы после `JSON.parse` — тот же стиль, что у существующих строгих парсеров проекта; карточка C2 этого не требует.

VERDICT: pass
Defect class: none
