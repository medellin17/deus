# Verification — карточка C8 fan-out C1 (docs delta)

VERDICT: fail
Defect class: code

## Дефект (behavior contradiction в docs)

Serial-политика для незадекларированных `files[]` описана ровно наоборот коду и SPEC:

- `src/v2/docs/fanout.md:303-308`: «Без `files[]` пересечения нет — ребро не строится».
- `invariants/fanout.md:75` (C20): «undeclared `files` never overlap».

Факт кода: `src/v2/plan-board-core.ts:94-96` — `filesOverlap(undefined, …) === true`
(«safe direction»); тест `plan-board-core.test.ts:67-69` подтверждает для всех трёх
случаев с `undefined`. SPEC §4.2 (стр. 68-72) и сценарий 2 (стр. 36-37): нет декларации
→ сериализация, «молчаливой параллели без деклараций нет». Docs обещают обратное —
молчаливую параллель без деклараций. Править docs (fanout.md + C20), не код и не план:
формулировка «полная serial-политика» в PLAN корректна, неверна специализация исполнителя.

Minor (не блокирует отдельно): C17 в `invariants/fanout.md` перечисляет блоки
`review/verify/plan` без `implement` — дословно по PLAN, но список неполн (код:
`config.ts:384-387` отклоняет неизвестные ключи и внутри `implement`).

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `git diff --stat -- <10 docs-файлов C8>` | 0 | `10 files changed, 158 insertions(+), 17 deletions(-)` — совпадает с заявленным +158/−17 |
| `git diff --name-only -- DESIGN-FANOUT.md` + status | 0 | пусто — не тронут (SPEC §5) |
| `grep -rn "fanout.implement" src/v2/docs/ invariants/fanout.md` | 0 | 8 совпадений, все описательные; режим описан |
| отказ-формулировки про implement (`не принимается\|неизвестный ключ\|отклоняется` ∩ implement) | 1 (no match) | **0** — старый отказ убран (diff: удалены `-…не принимается (режим C1)`, `-…отклоняется как неизвестная фаза`) |
| `grep -n "C17" invariants/fanout.md` | 0 | implement больше не в списке неизвестных; новая редакция правила на месте |
| `grep -n "C20" invariants/fanout.md SYSTEM_INVARIANTS.md INDEX.md` | 0 | 1 + 1 + 1 |
| `grep -n "C21" invariants/team.md SYSTEM_INVARIANTS.md INDEX.md` | 0 | 1 + 1 + 1 |
| `grep -n "partial_set" docs/fanout.md docs/team.md docs/board.md invariants/team.md` | 0 | 1 в каждом |
| `grep -n "plan-board" src/v2/docs/files.md` | 0 | 3 строки (core / plan-board / guard) |
| `grep -n "board-from-plan\|run_busy" docs/board.md docs/fanout.md` | 0 | board-from-plan 2+3, run_busy 1+1 |
| `npm run typecheck` | 0 | `tsc --noEmit`, чисто |
| `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` (extra, доказательство поведения кода) | 0 | tests 10, pass 10, fail 0 |

## Карта DoD/acceptance ↔ evidence

| Пункт C8 / SPEC §8.14 | Evidence | Итог |
|---|---|---|
| Старый отказ `fanout.implement` убран, режим описан | grep: 0 отказ-формулировок; fanout.md раздел «Режим C1» | pass |
| Config `implement {mode, maxParallel}` дефолты/диапазоны | docs config.md/fanout.md: off/C1, 1..8 default 3 ↔ `config.ts:390,398,403-404,222-224` (MAX=8, DEFAULT=3) | pass |
| «Снимок намерения; пул — `--team-parallel`» | config.md + invariants C20 ↔ plan-board без пула, mapping пишет maxParallel | pass |
| `--board-from-plan` в board.md + fanout.md, `run_busy` | grep выше ↔ `plan-board.ts:505-510,539-540`, `cli.ts:1827` (текст отказа байт-в-байт) | pass |
| Mapping-путь и содержимое | docs ↔ `plan-board.ts:42-47` (`.deus/fanout/<teamId>/<planHash>.json`), `315` linkSync (exclusive, EEXIST→отказ), поля ↔ `plan-board-core.ts:294,342`; маркер ↔ `:180` | pass |
| Состояния набора и приоритет, «0 живых кроме остатка» | fanout.md:319-341 ↔ `plan-board.ts:216-293` (rows 1-6), compensation `:422-438` | pass |
| Crash-окно: lock не заменяет guard, recovery — повторный adapter | fanout.md:343-345 ↔ `team.ts:2950-2955` | pass |
| `partial_set` до claim, `--resume` не обходит, ready/граф не меняются | team.md/board.md/C21 ↔ `team.ts:2954-2955` (перед claim, комментарий про resume), guard только читает (`plan-board-guard.ts:173-195`), причины `no_mapping/incomplete_mapping/invalid_mapping` ↔ `:23,109-134,187`; сообщение: hash+taskIds+первое действие `--board-from-plan` ↔ `:151,160-163` | pass |
| Кросс-слоевая serial-политика | docs ↔ `plan-board-core.ts:138-145` (все пары i<j без пути, слой не учитывается) | pass, кроме незадекларированных (ниже) |
| **Serial при незадекларированных `files[]`** | docs: «пересечения нет» ↔ код `true`, SPEC §4.2/§2, тест | **fail** |
| C17 не называет implement неизвестным; C20/C21 добавлены; SYSTEM_INVARIANTS/INDEX строки | diff invariants + grep C20/C21 (1+1+1 каждый); INDEX:33,36; SYSTEM_INVARIANTS:11,14 | pass |
| `files.md` модули, README «A, B и C1», INDEX fanout «A, B, C1», DESIGN-FANOUT не «реализован» | diff files.md (3 строки), README, INDEX:22; INDEX:58 C по-прежнему «дизайн» | pass |
| Scope: только 10 docs-файлов C8 (+принятый код C1–C7 в том же дереве) | diff --stat: ровно 10 файлов, +158/−17 | pass |
| `npm run typecheck` → 0 | exit 0 | pass |

## Проходы F/G/H

- F (план): все пункты «Что» C8 выполнены, кроме инверсии serial-политики (см. дефект).
- G (регрессии): docs-only дифф, runtime не тронут; контракты C15/C16/C18 в docs не ослаблены (guard описан как отказ до claim без изменения ready-множества — соответствует коду).
- H (качество): остаток после фикса п.1 — Minor про неполный список блоков в C17; отладочного мусора в diff нет.

## Что не удалось проверить

- Полный `npm test` не перегонялся: карточка C8 требует только grep + typecheck (полный прогон — C9 final gate, вне scope). Точечно перегнан `plan-board-core.test.ts` (10/10) как доказательство поведения кода по дефекту.
- Live/paid прогоны не запускались (SPEC: не критерий приёмки).
