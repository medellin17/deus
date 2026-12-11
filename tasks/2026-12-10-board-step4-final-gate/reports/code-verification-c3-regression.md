# Верификация C3 — регрессия + скоуп + протечки

VERDICT: pass
Defect class: none

Задача: `2026-12-10-board-step4-final-gate`, карточка C3 (PLAN.md:412–518).
Угол: независимый прогон регрессии, скоупа и отсутствия протечек C4–C5.
Evidence исполнителя сверялось, не использовалось как доказательство.
Живые прогоны команды не запускались (запрет задания, C6).

## Фактический git diff --stat

```
 src/__tests__/v2/cli-team.test.ts |  86 ++++++
 src/__tests__/v2/sessions.test.ts |  95 ++++++
 src/__tests__/v2/team.test.ts     | 608 ++++++++++++++++++++++++++++++++++++++
 src/v2/cli.ts                     |  24 ++
 src/v2/sessions.ts                | 137 ++++++++-
 src/v2/team-state.ts              |  61 ++++
 src/v2/team.ts                    | 127 +++++++-
 7 files changed, 1126 insertions(+), 12 deletions(-)
```

`git diff --numstat`:
```
86	0	src/__tests__/v2/cli-team.test.ts
95	0	src/__tests__/v2/sessions.test.ts
608	0	src/__tests__/v2/team.test.ts
24	0	src/v2/cli.ts
126	11	src/v2/sessions.ts
61	0	src/v2/team-state.ts
126	1	src/v2/team.ts
```

Untracked: `PLAN.md`, `SPEC.md`, `src/v2/final-gate.ts` (171 строка; после C2 была 82 — выросла на 89 за счёт C3).

## Таблица проверок: команда → exit → число

| Команда | Exit | Итог |
|---|---|---|
| `npm test` (полный, целиком) | 0 | tests 1300, suites 173, **pass 1300, fail 0**, cancelled 0, skipped 0, duration_ms 47423 |
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 223, pass 223, fail 0 (218 после C2 + 5 новых C3) |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 40, pass 40, fail 0 (38 + 2 новые C3) |
| `git status --porcelain` | 0 | 7 modified + 3 untracked (`PLAN.md`, `SPEC.md`, `src/v2/final-gate.ts`) |
| `git diff --cached --stat` | 0 | пуст (staged пуст) |
| `git rev-parse --short HEAD; git log --oneline -3` | 0 | HEAD `d6853df` (прежний), коммитов нет |
| grep по added-lines (`git diff -U0` → 1126 added) | 0 | см. п.4 карты |

## Карта DoD ↔ evidence

1. **Полный suite зелёный, число = 1300, не уменьшилось** — `npm test` exit 0,
   pass 1300 / fail 0. Арифметика: baseline после C2 1293
   (`.context/code-verification-c2-regression.md`: tests 1293, pass 1293)
   + 5 тестов C3 в team.test.ts (218→223, точечный прогон 223/223)
   + 2 в cli-team.test.ts (38→40, точечный прогон 40/40) = **1300**. Совпало точно.
2. **typecheck** — `npm run typecheck` exit 0, `tsc --noEmit` без ошибок.
3. **Скоуп** — инкрементально после C2 тронуты только `src/v2/final-gate.ts`,
   `src/v2/team.ts`, `src/v2/cli.ts`, `src/__tests__/v2/team.test.ts`,
   `src/__tests__/v2/cli-team.test.ts`, отметка в `PLAN.md`:
   - После C2 tracked-diff был 6 файлов 787+/12− (cli-team.test 41/0,
     sessions.test 95/0, team.test 386/0, sessions 126/11, team-state 61/0,
     team 78/1).
   - Сейчас 7 файлов 1126+/12−: `cli.ts` появился впервые (24/0); выросли
     cli-team.test 41→86 (+45), team.test 386→608 (+222), team 78/1→126/1
     (+48/0). Дельта 1126−787=339=45+222+24+48, удалений +0. Сходится точно.
   - Файлы C1–C2 без новых правок: sessions.ts 126/11 и team-state.ts 61/0 —
     прежний numstat; sessions.test 95/0 прежний.
   - `final-gate.ts` (untracked) вырос 82→171 строка (C3 добавил
     `FinalGateReport`/`buildFinalGateReport`/`writeFinalGateReport`).
   - `board.ts`, `gate.ts` — в диффе и в `git status --porcelain` отсутствуют.
4. **Протечки C4–C5 отсутствуют** (grep по 1126 added-lines `git diff -U0`
   и по `src/`):
   - `persistRun`: 0 в added-lines; ни один ханк team.ts (строки 50, 64, 182,
     185, 217, 2956, 2962, 2970, 3537, 3553) не пересекает определение
     `persistRun` (team.ts:3168). Маркера `finalGate` в записи `team.json`
     нет: `nextFinalGate` определён в final-gate.ts:48, но в `src/` вне тестов
     не вызывается (только тесты team.test.ts). Комментарий final-gate.ts:45
     про `team.json` — пресуществующее правило C1, не запись.
   - `addHumanMessage`: 0 в added-lines и в диффе.
   - Resume-предупреждение при загрузке failed-записи: `failed its final gate`
     — 0 в added-lines и 0 в `src/v2/team.ts`; `resumeRecord?.finalGate` — 0.
   - Доки не тронуты: `git status --porcelain` по `invariants/`,
     `SYSTEM_INVARIANTS.md`, `src/v2/README.md`, `src/v2/docs/`, `INDEX.md` —
     пуст. V1 (`src/orchestrator.ts`, `src/dag`, `src/state`, `src/kb`) — пуст.
   - Санкционированные C3 вхождения `finalGateLine`/`final-gate:` в added-lines —
     только `cli.ts` (форматтер + печать после `teamSummaryLine`) и тесты.
5. **I4: `completeExternalTask` и пост-мерж путь не изменены** —
   `completeExternalTask` в диффе team.ts не встречается (grep пуст).
   Прежний вызов на месте: `post = await gateAtHead(deps, input.baseline)`
   (team.ts:1176, внутри `completeExternalTask`); `baselineBox` создаётся
   (team.ts:3101) и передаётся в `runTask` (team.ts:3395) — вне ханков,
   побайтно прежний. Единственный новый `gateAtHead` —
   `gateAtHead(deps, persisted.gate)` (:3589, финальный гейт C2/C3).
6. **Отметка C3** — `PLAN.md:414`: «Выполнена: 2026-12-11, проверки green
   (evidence в ответе оркестратору)» сразу после заголовка C3 (строка 412).
   `grep -c "Выполнена" PLAN.md` = 3 (C1 :141, C2 :242, C3 :414); отметок
   C4–C6 нет.
7. **Коммитов/push нет** — HEAD `d6853df` (как до C1/C2/C3),
   `git log --oneline -3` прежний, `git diff --cached` пуст (staged пуст),
   всё только в рабочем дереве.

## Сверка с evidence исполнителя

Расхождений нет: typecheck 0; team 223/223; cli-team 40/40; полный suite
1300/1300 (1293+5+2); в added-lines нет `persistRun` и `addHumanMessage`;
`completeExternalTask` и пост-мерж вызов `gateAtHead(deps, input.baseline)`
не тронуты; `baselineBox` прежний. Единственное уточнение: маркер и
`addHumanMessage` отсутствуют как код, но `nextFinalGate` существует с C1
как чистая функция без продакшн-вызовов — это санкционированный контракт C1,
не протечка C4.

## Что не удалось проверить и почему

- Живые прогоны команды (`npm run v2 ...`) не запускались — запрещены
  заданием (C6).
- Функциональные сценарии C3 (файл отчёта, rangeWarning, краш, stdout-строки)
  верифицируются соседним углом; здесь доказаны регрессия-suite, скоуп
  и отсутствие протечек. Полный `npm test` зелёный — косвенное подтверждение,
  что новые и старые тесты проходят.
- Построчный diff untracked `src/v2/final-gate.ts` против C2 невозможен
  (файл не в индексе); размер 171 строка и grep-символы C3 сверены напрямую.

VERDICT: pass
Defect class: none
