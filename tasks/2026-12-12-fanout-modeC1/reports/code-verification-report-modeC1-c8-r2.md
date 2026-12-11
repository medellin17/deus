# Verification (r2) — карточка C8 fan-out C1 (docs delta), после rework

VERDICT: pass
Defect class: none

## Предыдущий дефект (отдельный статус)

Прошлый verify FAIL code: инверсия serial-политики для незадекларированных `files[]`
в `docs/fanout.md:303-308` («без files[] пересечения нет — ребро не строится») и
C20 `invariants/fanout.md:75` («undeclared files never overlap») против кода
`filesOverlap(undefined)=true` → serial.

**Статус после rework: закрыт (pass).**

- `src/v2/docs/fanout.md:303-312`: пара без планного пути сериализуется, если
  `files[]` пересекаются **ИЛИ не объявлены хотя бы у одной**; «нет декларации —
  непересечение не доказано: `filesOverlap(undefined, …) = true` (безопасное
  направление, SPEC §4.2), поэтому serial-ребро строится»; параллель — только при
  объявленных непересекающихся `files[]` у обеих, «молчаливой параллели без
  деклараций нет». Кросс-слоевое правило сохранено (стр. 306-307).
- `invariants/fanout.md:75` (C20): «undeclared on either side, since no declaration
  never proves disjointness (`filesOverlap(undefined, …) === true`, the safe
  direction; SPEC §4.2: no declaration means serial, never silent parallelism)» +
  Why (стр. 76): «undeclared `files[]` count as overlapping, never as
  proven-disjoint».
- Совпадает с кодом `src/v2/plan-board-core.ts:94-96` (`undefined → true`) и
  SPEC §4.2 (стр. 68-72) / сценарий 2 (стр. 34-37).
- Minor прошлого отчёта закрыт: C17 `invariants/fanout.md:7` теперь включает
  `fanout.implement` в принимаемые блоки («Unknown keys inside the accepted
  blocks (`fanout.review`/`fanout.verify`/`fanout.plan`/`fanout.implement`; …
  keys outside each block's whitelist are unknown and rejected the same way)») —
  соответствует `config.ts:384-387` (неизвестные ключи внутри `implement`
  отклоняются).

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `grep -rnE 'never overlap\|пересечения нет\|ребро не строится' src/v2/docs/fanout.md invariants/fanout.md` | 1 (no match) | **0 строк** — инвертированных формулировок нет |
| `grep -rn "fanout.implement" src/v2/docs/ invariants/fanout.md` | 0 | 9 совпадений, все описательные (mode C1 / opt-in), режима-отказа нет |
| отказ-формулировки: `grep …fanout.implement… \| grep -E 'не принимается\|неизвестный ключ\|отклоняется'` | 1 (no match) | **0** — старый отказ по-прежнему убран |
| `grep -n "C17" invariants/fanout.md` | 0 | строка 7 включает `fanout.implement` в принимаемые блоки |
| `grep -n "C20" invariants/fanout.md SYSTEM_INVARIANTS.md INDEX.md` | 0 | invariants 2 (стр. 7, 71) + SYSTEM_INVARIANTS 1 + INDEX 1 |
| `grep -n "C21" invariants/team.md SYSTEM_INVARIANTS.md INDEX.md` | 0 | 1 + 1 + 1 |
| `grep -n "partial_set" …fanout.md …team.md …board.md invariants/team.md` | 0 | 1 в каждом (4 файла) |
| `grep -n "plan-board" src/v2/docs/files.md` | 0 | 3 строки (core/plan-board/guard) |
| `grep -nE "board-from-plan\|run_busy" …board.md …fanout.md` | 0 | 7 строк (board 3, fanout 4) |
| `grep -nE 'filesOverlap\(undefined' fanout.md invariants/fanout.md plan-board-core.ts` | 0 | 2 в docs (fanout.md:309, invariants:75); в коде — `=== undefined → true` (стр. 95, grep-паттерн его не ловит) |
| `grep -n "treats undeclared" plan-board-core.test.ts invariants/fanout.md` | 0 | тест:62 + C20 Check:77 — имя совпадает |
| `npm run typecheck` | 0 | `tsc --noEmit`, чисто |
| `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` | 0 | tests 10, pass 10, fail 0 (вкл. «treats undeclared or overlapping files as serial within a layer»: undefined×3 → true, незадекларированная карточка c сериализуется после a,b) |
| `git diff --stat -- <10 docs-файлов C8>` | 0 | ровно 10 файлов, `162 insertions(+), 17 deletions(-)` (было +158/−17; +4 — rework) |
| `git diff --name-only -- DESIGN-FANOUT.md` | 0 | пусто — не тронут (SPEC §5) |

## Карта DoD/acceptance ↔ evidence

| Пункт C8 / SPEC §8.14 | Evidence | Итог |
|---|---|---|
| **Serial при незадекларированных `files[]` (прошлый дефект)** | fanout.md:303-312 + C20:75-76 ↔ `plan-board-core.ts:94-96,142` ↔ SPEC §4.2:68-72 ↔ тест:62-83 (10/10) | **pass (закрыт)** |
| Minor C17: список принимаемых блоков неполон | invariants:7 включает `fanout.implement` ↔ `config.ts:384-387` | **pass (закрыт)** |
| Старый отказ `fanout.implement` убран, режим описан | grep: 9 описательных, 0 отказ-формулировок | pass |
| C20/C21 на местах; SYSTEM_INVARIANTS/INDEX строки | grep C20 (2+1+1), C21 (1+1+1) | pass |
| `partial_set` в 4 файлах; `plan-board` в files.md; `--board-from-plan`/`run_busy` | grep: 4 / 3 / 7 строк | pass |
| Scope: только 10 docs-файлов C8; DESIGN-FANOUT не тронут | diff --stat: ровно 10; DESIGN пусто | pass |
| `npm run typecheck` → 0 | exit 0 | pass |

Остальной DoD C8 целиком не перепроверялся (по заданию r2): стыки правки
(fanout.md serial-абзац, C20, C17) проверены заново; правка не затронула соседние
пункты (mapping-состояния, crash-окно, config/board/team-абзацы) — они без
изменений против прошлого pass-статуса, grep-набор выше это подтверждает.

## Проходы F/G/H

- F (план): все пункты «Что» C8 выполнены; прошлый дефект и Minor устранены.
- G (регрессии): rework — docs-only (2 файла формулировок); runtime не тронут,
  контракты C15/C17/C20 не ослаблены, семантика C17 расширена только перечнем
  принимаемых блоков в соответствии с кодом.
- H (качество): отладочного мусора в стыках правки нет; формулировки в обоих
  файлах дословно совпадают с кодом и SPEC.

## Что не удалось проверить

- Полный `npm test` не перегонялся: карточка C8 требует grep + typecheck
  (полный прогон — C9 final gate, вне scope). Точечно перегнан
  `plan-board-core.test.ts` (10/10).
- Live/paid прогоны не запускались (SPEC: не критерий приёмки).
- Остальной DoD C8 не перепроверялся целиком (указание задачи r2) — только стыки
  rework и grep-набор карточки; вердикт по карточке при этом pass, т.к. правка
  соседнее не затронула.
