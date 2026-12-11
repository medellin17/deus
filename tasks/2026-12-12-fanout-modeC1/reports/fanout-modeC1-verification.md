# C9 Final gate — приёмка SPEC §8 и evidence (fan-out C1)

Дата сессии: 2026-12-12. Исполнитель: implementer (не local, по указанию пользователя).
Код в рамках C9 не правился; коммит/пуш не делались.

live/paid прогоны не запускались

## Команды и exit codes (реальные прогоны этой сессии)

| Команда | Exit | Итог |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `npm test` (полный) | 0 | tests 1422, suites 188, pass 1422, fail 0, cancelled 0, skipped 0, todo 0 (duration_ms 49364.552098) |
| `git status --short` | 0 | только ожидаемые файлы (см. §Git status) |

## Поименованные сьюты карточки C9 (отдельные прогоны, `node --import tsx --test src/__tests__/v2/<name>.test.ts`)

| Suite | Exit | tests | pass | fail |
|---|---|---|---|---|
| config | 0 | 25 | 25 | 0 |
| stack-plan | 0 | 11 | 11 | 0 |
| plan-board-core | 0 | 10 | 10 | 0 |
| plan-board | 0 | 19 | 19 | 0 |
| plan-board-guard | 0 | 14 | 14 | 0 |
| plan-board-run | 0 | 7 | 7 | 0 |
| plan-board-metric | 0 | 1 | 1 | 0 |
| cli-board-from-plan | 0 | 8 | 8 | 0 |
| stack | 0 | 163 | 163 | 0 |
| team | 0 | 231 | 231 | 0 |
| cli-team | 0 | 40 | 40 | 0 |
| board | 0 | 67 | 67 | 0 |
| board-graph | 0 | 18 | 18 | 0 |
| lock | 0 | 12 | 12 | 0 |
| fanout | 0 | 45 | 45 | 0 |
| plan-fanout | 0 | 7 | 7 | 0 |
| card-stack | 0 | 82 | 82 | 0 |
| pipeline | 0 | 37 | 37 | 0 |

## Ключевые кейсы поименно (все — ✔ в логе полного `npm test` этой сессии)

- «parses implement fan-out settings and applies defaults» (SPEC §8.1)
- «rejects invalid implement fan-out settings» (§8.1)
- «does nothing when the adapter is disabled» (§8.2, счёт задач до/после)
- «creates one session task per card with pinned depends_on and mapping» (§8.3)
- «creates tasks from an accepted plan and prints mapping» (§8.3, stdout mapping)
- «normalizes missing kind to exploratory» / «builds a deterministic task snapshot with marker, kind and files» (§8.3/§8.8)
- «treats undeclared or overlapping files as serial within a layer», «serializes unordered overlapping pairs across layers», «serializes overlapping or undeclared files in one layer» (§8.4)
- «refuses a second run with the same hash without touching tasks», «refuses a changed plan while old tasks are live», «refuses a foreign partial set left by a crash, creating 0 new tasks» (§8.5; CLI: «refuses a repeat with the same hash and a drift with live tasks»)
- «refuses a partial set left by a simulated crash before any claim», «stale lock takeover does not mask the guard», «recovery by the adapter clears the guard», «accepts a recovered set with cancelled predecessors of the same hash16», «accepts a complete mapping with done and backlog members» (§8.6 / §4.8)
- «refuses before writing on an invalid plan» (§8.7; плюс parser-кейсы stack-plan)
- «creates no stack runs and no verify steps» (§8.8)
- «runs the layer in parallel and waits for both before the next layer», «keeps merge serialized and runs the per-card post-merge gate» (§8.9)
- «isolates one failing card» (§8.10, сосед done / упавшая review / exit 2)
- «keeps C18 final gate semantics on aggregate failure» (§8.11, ≥1 успешный merge, HEAD не откачен)
- «layered proxy beats serial under virtual clocks, outcomes equal, rerun identical» (§8.12)
- Совместимость §8.13: полный `npm test` 1422/0 fail + typecheck 0 (см. выше); §8.14 — grep-проверки карточки C8 (принята ранее).

## Числа метрики C7 (из диагностики теста этой сессии, не переписаны)

Тест: «layered proxy beats serial under virtual clocks, outcomes equal, rerun identical» — pass.

- proxy: serial = 3, layered = 2 (layered ≤ serial, строго меньше)
- maxParallel: serial = 1, layered = 2
- layers (layered): 2 (a,b → layer 0; c → layer 1)
- intervals serial: a[0,1) b[1,2) c[2,3); layered: a[0,1) b[0,1) c[1,2)
- outcomesEqual: true (gate/verdict исходы обеих веток равны, finalGate=passed)
- Детерминизм: повторная пара прогонов в том же тесте воспроизвела proxy/maxParallel/intervals точно.
- Артефакт (справочно, путь во временном каталоге):
  `/tmp/deus-fanout-metric-lErBxR/plan-board-metric.json` (полный прогон);
  отдельный прогон сьюты: `/tmp/deus-fanout-metric-PheyWX/plan-board-metric.json`.

## Таблица покрытия PLAN §4 ↔ SPEC §8

Проверено программно: строки 1–14 таблицы (PLAN.md:1282–1295) — у каждой есть
карточка и названный тест, пустых ячеек нет (ячейка критерия строки 1 содержит
символ `|` внутри текста `off|C1`, поэтому при наивном split получается 5
колонок; пустых колонок при этом нет). Каждая строка SPEC §8 имеет карточку:
1→C1, 2→C5, 3→C3/C4/C5, 4→C3/C6, 5→C4/C5, 6→C4/C5a, 7→C2/C5, 8→C3/C4/C6,
9→C6, 10→C6, 11→C6/C9, 12→C7, 13→C1/C9, 14→C8.

## Git status

`git status --short` → 0. Только ожидаемые файлы:

- Modified: `INDEX.md`, `SYSTEM_INVARIANTS.md`, `invariants/fanout.md`, `invariants/team.md`,
  `src/v2/config.ts`, `src/v2/stack-plan.ts`, `src/v2/stack.ts`, `src/v2/lock.ts`, `src/v2/team.ts`, `src/v2/cli.ts`,
  доки `src/v2/README.md`, `src/v2/docs/{board,config,fanout,files,team}.md`,
  тесты `src/__tests__/v2/{config,stack-plan,stack}.test.ts`.
- Untracked: `src/v2/plan-board{,-core,-guard}.ts`,
  тесты `src/__tests__/v2/{cli-board-from-plan,plan-board,plan-board-core,plan-board-guard,plan-board-metric,plan-board-run}.test.ts` + `plan-board-fixture.ts`.
- `PLAN.md` — untracked рабочий артефакт; `SPEC.md` — untracked (не коммитить).
- Этот отчёт в `.context/` (gitignored).

Несвязанных падших сьютов нет: полный прогон 0 fail. Красных тестов в C9 не было →
карточки владельцам не возвращались, ожидания не менялись.

## Вердикт гейта

PASS: typecheck 0; `npm test` 1422 pass / 0 fail; все 18 поименованных сьютов
карточки зелёные по отдельности; таблица §4 без пустых ячеек; числа C7
(serial proxy=3/maxParallel=1, layered proxy=2/maxParallel=2, layers=2)
подтверждены этой сессией. live/paid прогоны не запускались.
