# Верификация C2 — регрессия + скоуп + протечки

VERDICT: pass
Defect class: none

Задача: `2026-12-10-board-step4-final-gate`, карточка C2 (PLAN.md:240–408).
Угол: независимый прогон регрессии, скоупа и отсутствия протечек C3–C5.
Evidence исполнителя сверялось, не использовалось как доказательство.
Живые прогоны команды не запускались (запрет задания, C6).

## Фактический git diff --stat

```
 src/__tests__/v2/cli-team.test.ts |  41 ++++
 src/__tests__/v2/sessions.test.ts |  95 ++++++++++
 src/__tests__/v2/team.test.ts     | 386 ++++++++++++++++++++++++++++++++++++++
 src/v2/sessions.ts                | 137 ++++++++++++--
 src/v2/team-state.ts              |  61 ++++++
 src/v2/team.ts                    |  79 +++++++-
 6 files changed, 787 insertions(+), 12 deletions(-)
```

`git diff --numstat`:
```
41	0	src/__tests__/v2/cli-team.test.ts
95	0	src/__tests__/v2/sessions.test.ts
386	0	src/__tests__/v2/team.test.ts
126	11	src/v2/sessions.ts
61	0	src/v2/team-state.ts
78	1	src/v2/team.ts
```

Untracked: `PLAN.md`, `SPEC.md`, `src/v2/final-gate.ts` (82 строки — как в C1 раунд 2).

## Таблица проверок: команда → exit → число

| Команда | Exit | Итог |
|---|---|---|
| `npm test` (полный, целиком) | 0 | tests 1293, suites 172, **pass 1293, fail 0**, cancelled 0, skipped 0, duration_ms 43107 — хвост: `ℹ tests 1293 / ℹ pass 1293 / ℹ fail 0` |
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 218, pass 218, fail 0 (207 baseline C1 + 11 новых) |
| `git status --porcelain` | 0 | 6 modified (те же файлы C1) + 3 untracked (`PLAN.md`, `SPEC.md`, `src/v2/final-gate.ts`); по `cli.ts`/`board.ts`/`gate.ts`/докам/V1 пусто |
| `git diff --cached --stat` | 0 | пуст (staged пуст) |
| `git rev-parse --short HEAD; git log --oneline -3` | 0 | HEAD `d6853df` (прежний), коммитов нет |
| grep по added-lines (`git diff -U0`, 787 added) | 0 | см. п.4 карты |

## Карта DoD ↔ evidence

1. **Полный suite зелёный, число не уменьшилось** — `npm test` exit 0,
   pass 1293 / fail 0. Арифметика: baseline после C1 1282
   (`.context/code-verification-c1-round2.md`: tests 1282, pass 1282)
   + 11 новых тестов C2 в team.test.ts (207→218, подтверждено точечным
   прогоном team.test.ts: 218/218) = **1293**. Совпало точно; 1293 ≥ 1282.
2. **typecheck** — `npm run typecheck` exit 0, вывод `tsc --noEmit` без ошибок.
3. **Скоуп** — инкрементально после C2 тронуты только `src/v2/team.ts`,
   `src/__tests__/v2/team.test.ts`, отметка в `PLAN.md`:
   - C1 tracked-diff был 6 файлов 393+/11− (sessions.ts 126/11,
     team-state.ts 61/0, cli-team.test.ts 41/0, sessions.test.ts 95/0,
     team.test.ts 62/0, team.ts 8/0 — сумма 393/11 сходится с отчётом C1).
   - Сейчас: те же 4 файла C1 побайтно по numstat неизменны
     (126/11, 61/0, 41/0, 95/0); выросли только team.test.ts
     62→386 (+324) и team.ts 8/0→78/1 (+70 вставок, +1 удаление —
     заменённая строка импорта sessions). Дельта 787−393=394=324+70,
     удалений +1. Сходится точно.
   - `src/v2/final-gate.ts` untracked, 82 строки — размер C1 раунда 2,
     дополнительно не менялся.
   - `src/v2/cli.ts`, `src/v2/board.ts`, `src/v2/gate.ts` в диффе
     отсутствуют (`git status --porcelain` по ним пуст).
4. **Протечки C3–C5 отсутствуют** (grep по 787 added-lines диффа `-U0`
   и по `src/`):
   - `writeFinalGateReport`: 0 в added-lines, 0 в `src/`.
   - `final-gate.json`: в added-lines прод-кода (`team.ts`) — 0;
     2 вхождения в тестах — ассерты отсутствия
     (`existsSync(...final-gate.json) === false` в
     run-finalabort/run-finalnogit, сценарии C2 «отчёта нет»).
     Единственное определение пути — C1-хелпер
     `finalGateReportPath` (`final-gate.ts:80–81`, untracked, без записи).
   - stdout-строка: `finalGateLine` 0 в added-lines и 0 в `src/`;
     `final-gate:`/`report=` в added-lines — 0; `cli.ts` не тронут.
   - Маркер в `persistRun`/`team.json`: `persistRun` в added-lines — 0,
     определение `persistRun` (team.ts:3166) ни одним ханком не затронуто.
     Поле `finalGate` в `team-state.ts`/типах — санкционированный C1
     контракт (поле + валидация загрузки), запись маркера — C4, отсутствует.
   - `addHumanMessage`: 0 в added-lines и в диффе.
   - Доки не тронуты: `git status --porcelain` по `invariants/`,
     `SYSTEM_INVARIANTS.md`, `src/v2/README.md`, `src/v2/docs/`,
     `INDEX.md` — пуст. V1 (`src/orchestrator.ts`, `src/dag`,
     `src/state`, `src/kb`) — пуст.
5. **I4: `completeExternalTask` и пост-мерж путь не изменены** —
   `git diff -U0 -- src/v2/team.ts`: ханки на строках 50, 70, 189, 193,
   229, 2970, 2983, 2994, 3571, 3630 (импорт, `teamExitCode`, поле типа,
   старт прогона, финальный гейт, `finalGate` в результате).
   Ни один ханк не пересекает `completeExternalTask` (team.ts:1118–…)
   и пост-мерж путь; `completeExternalTask` в диффе не встречается.
   Прежний вызов на месте: `post = await gateAtHead(deps, input.baseline)`
   (team.ts:1174, внутри `completeExternalTask`), а `baselineBox`
   по-прежнему создаётся (team.ts:3099) и передаётся в `runTask`
   (team.ts:3393) — код не в ханках, значит побайтно прежний.
   Единственный новый `gateAtHead` в added-lines —
   `gate = await gateAtHead(deps, persisted.gate)` (финальный гейт C2).
6. **Отметка C2** — `PLAN.md:242`: «Выполнена: 2026-12-11, проверки green
   (evidence в ответе оркестратору)» сразу после заголовка C2 (строка 240).
   `grep -n "Выполнена" PLAN.md` — ровно 2 попадания: C1 (:141) и C2 (:242);
   отметок C3–C6 нет.
7. **Коммитов/push нет** — HEAD `d6853df` (как до C1/C2),
   `git log --oneline -3` прежний, `git diff --cached` пуст (staged пуст),
   всё лежит только в рабочем дереве.

## Сверка с evidence исполнителя

Расхождений нет: team.test.ts 218/218 (мой прогон), typecheck exit 0,
полный suite 1293/1293, в диффе team.ts нет записи `final-gate.json`,
stdout-строки и persistRun-маркера, `completeExternalTask` без правок,
C3–C5 не тронуты, коммитов нет. Уточнение к формулировке «нет
`final-gate.json` в диффе»: 2 тест-ассерта отсутствия файла — это
требуемые сценарии C2, а не запись отчёта.

## Что не удалось проверить и почему

- Живые прогоны команды (`npm run v2 ...`) не запускались — запрещены
  заданием (C6).
- Функциональные сценарии C2 (pass/fail/skip/resume/masked/crash)
  верифицируются соседним углом; здесь доказаны регрессия-suite,
  скоуп и отсутствие протечек. Полный `npm test` зелёный — косвенное
  подтверждение, что новые и старые тесты проходят.
- Построчный diff untracked `src/v2/final-gate.ts` против C1 невозможен
  (файл не в индексе); размер 82 строки совпадает с C1 раундом 2.

VERDICT: pass
Defect class: none
