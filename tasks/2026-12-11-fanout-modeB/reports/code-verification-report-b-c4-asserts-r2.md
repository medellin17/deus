# Verification — C4 угол «asserts/scoping», повтор после F1 (r2)

VERDICT: pass
Defect class: none

Scope: только новый инвариант F1 в `assertPlanFanoutManifest`
(`src/v2/plan-fanout.ts:418-461`: сбор `allDone`/`validIndices` по узлам и
проверка на строках 457-461 — `judging|selected` ⇒ все узлы `done` и ≥1
валидный, иначе `FanoutCheckpointError`/`invalid_checkpoint`) и
выборочная регрессия остальных assert-свойств прошлого угла
(`.context/code-verification-report-b-c4-asserts.md`). Переходы resume
сверх F1 не вердиктились (по заданию). Файлы проекта не правились; пробы —
`node --import tsx --input-type=module -e` против чистых ассертов; после
прогонов `git status --short` неизменен относительно старта.

Замечание по модели failed-узла: состояния `failed` у узла нет
(`pending|inflight|done`, строка 431-433); прекратившаяся с ошибкой
сессия моделируется `done` + `valid=false` (комментарий строк 453-456).
Поэтому «judging с failed-узлом» ловится инвариантом только в композиции
«0 валидных» (a3), а с ≥1 валидным — легитимна (b2); литеральное
`state:"failed"` отбивается раньше отдельной веткой «state is invalid» (a8).

## Команды → exit → числа

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test --test-name-pattern="rejects stored scores\|rejects scores for candidates\|rejects a plan manifest\|rejects an orphan\|keeps planFanoutGeneration" src/__tests__/v2/stack.test.ts` | 0 | 5 pass / 0 fail |
| `node --import tsx --test --test-name-pattern="rejects a judging manifest" src/__tests__/v2/stack.test.ts` | 0 | 2 pass / 0 fail (новые тесты F1) |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | 159 pass / 0 fail (было 157; +2 теста F1) |
| `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | 45 pass / 0 fail (режим A цел) |
| `npm run typecheck` | 0 | ошибок нет |
| adversarial-пробы batch r2 (`node --import tsx --input-type=module -e`, 23 кейса a1–a8/b1–b5/c1–c10) | 0 | все 23 — как подписаны, см. ниже |

Хвосты: targeted C4 — `tests 5 pass 5 fail 0`; F1 targeted —
`rejects a judging manifest with a pending candidate before any session ✔`,
`rejects a judging manifest with no valid candidate before any session ✔`;
полный `stack.test.ts` — `tests 159 pass 159 fail 0` (10.2s);
`fanout.test.ts` — `tests 45 pass 45 fail 0`.

## Прямые пробы (23 кейса, скрипт exit 0)

(а) Ловит запрещённое (все — `invalid_checkpoint`):

- a1 `judging` + узел `pending` → «plan fan-out manifest in judging must have all nodes done and at least one valid candidate».
- a2 `judging` + узел `inflight` → тот же F1-текст.
- a3 `judging` + все `done, valid=false` (0 валидных) → F1-текст.
- a4 `judging` + все `done` без поля `valid` (0 валидных) → F1-текст.
- a5 `judging`-аналог для `selected` + `pending` → «…in selected must have…».
- a6 `selected` + `inflight` → F1-текст.
- a7 `selected` + 0 валидных → F1-текст (инвариант срабатывает до
  scores-проверок: scores на этом входе были формально согласованы, но
  брошен именно F1).
- a8 литеральное `state:"failed"` → «nodes[1].state is invalid»
  (отдельная ранняя ветка, не F1 — зафиксировано для ясности).

(б) Не ломает легитимное (без throw):

- b1 `judging`: все `done`, 1×`valid=false`, 2×валидных → проходит.
- b2 `selected`: failed-сессии смоделированы `done+valid=false` (2 узла),
  ≥1 валидный, scores только по валидному → проходит.
- b3 `selected`: все валидны → проходит.
- b4 `running` с `pending`/`inflight` → проходит (инвариант только
  `judging|selected`, волна ещё не терминальна — регрессии нет).
- b5 `planned` со всеми `pending` → проходит.

(в) Прошлые свойства не регрессировали (выборочно):

- c1 scores не по возрастанию → throw «must be canonical».
- c2 scores с индексом invalid-узла → throw «outside the valid candidates».
- c3 scores — строгое подмножество valid → проходит (сохранено наблюдение
  P8 прошлого угла: карточка требует именно `⊆`).
- c4 `winner` ≠ пересчитанный → throw.
- c5/c6/c7 `generation == counter`: gen1 vs counter0 → throw; vs 1 →
  проходит; vs `undefined` → throw.
- c8/c9/c10 orphan: `plan-g9-node-0` без сводки → throw; при сводке gen9 →
  проходит (evidence); `plan-g1-node-0` при сводке gen1 → проходит.

## Карта DoD (задание r2) ↔ evidence

| Пункт | Evidence |
|---|---|
| (а) F1 ловит `judging` с pending/in-flight узлом | Пробы a1/a2 (F1-сообщение, `invalid_checkpoint`); код `plan-fanout.ts:457-461`; тест `rejects a judging manifest with a pending candidate before any session` (2/2 targeted, exit 0) |
| (а) F1 ловит `judging` с failed-узлом | Failed моделируется `done+valid=false`: a3 (все failed ⇒ 0 валидных) → F1-throw; литеральное `state:"failed"` → a8 throw «state is invalid» |
| (а) F1 ловит `judging`/`selected` с 0 валидных | Пробы a3/a4 (judging, вкл. done без `valid`) и a7 (selected) → F1-throw; тест `rejects a judging manifest with no valid candidate before any session` |
| (б) `judging` со всеми done и ≥1 valid проходит | Пробы b1 (1 invalid + 2 valid) — no-throw; b3-аналог для selected |
| (б) `selected` с failed-узлами (done+valid=false), но ≥1 valid проходит | Пробы b2/b3 — no-throw, scores/winner/tieBreak согласованы |
| (б) До-judging фазы не задеты | Пробы b4 (`running` pending/inflight), b5 (`planned`) — no-throw |
| (в) scores каноника/subset не регрессировали | Пробы c1 (desc → canonical throw), c2 (вне valid → throw), c3 (строгое подмножество проходит, P8); targeted-тесты `rejects stored scores…`, `rejects scores for candidates…` 5/5 |
| (в) `generation == counter` | Пробы c5–c7; тест `keeps planFanoutGeneration equal to the active manifest` |
| (в) Orphan gen>last ловится, gen≤last — evidence | Пробы c8–c10; тест `rejects an orphan candidate generation without a manifest` |
| Полный stack (`stack.test.ts`) зелён | 159/159, exit 0 (157 прошлый прогон + 2 новых F1-теста) |
| Режим A не сломан (`fanout.test.ts`) | 45/45, exit 0 |
| Typecheck | `npm run typecheck` exit 0, без ошибок |

## Что не удалось проверить и почему

- Семантика переходов resume сверх F1 (повтор pending/in-flight, reparse
  судьи, `selected` без сессий) — вне scope этого угла по заданию; здесь
  вердиктился только assert-инвариант и его локальная регрессия. Косвенно
  она покрыта полным `stack.test.ts` 159/159, но отдельного вердикта по
  переходам этот отчёт не даёт.
- Live/paid прогоны не запускались (Q6 — не критерий приёмки, SPEC §8.5);
  все пробы — против чистых assert-функций без записи в проект.
- Прочие свойства прошлого угла (judge-существование, хеш, disciplined
  слоты, rework-guard в `assertStackState`) в этом прогоне выборочно не
  перепроверялись; по ним действует прошлый отчёт
  `code-verification-report-b-c4-asserts.md` (pass), а регрессию общей
  поверхности закрывают 159/159 + 45/45 + typecheck.
