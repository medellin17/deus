# Повторная верификация C1 — раунд 2 (после фикса F1)

VERDICT: pass
Defect class: none

Задача: `2026-12-10-board-step4-final-gate`, карточка C1 (PLAN.md:139–236).
Предмет раунда: единственная находка прошлого раунда F1
(`.context/code-verification-c1-contract.md`) — `reason: string` вместо
литерального объединения в типе возврата `finalGateDecision`.
Все проверки прогнаны заново в этой сессии; evidence исполнителя
сверялось, но не использовалось как доказательство. Расхождений с ним нет
(см. «Сверка с evidence исполнителя»).

## Свои прогоны: команда → exit → итог

| Команда | Exit | Итог |
|---|---|---|
| `./node_modules/.bin/tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --esModuleInterop --skipLibCheck /tmp/opencode/c1-round2/f1-positive.ts` (собственный пробник: 4 валидных литерала, исчерпывающий switch **без `default`** с `never`-проверкой после switch, `@ts-expect-error` на произвольной строке и на опечатке) | 0 | обе директивы использованы (exit 0 ⇒ обе строки реально ошибки типа); switch без default компилируется только при полном объединении |
| тот же tsc на `/tmp/opencode/c1-round2/f1-negative.ts` (негативный контроль: та же строка без `@ts-expect-error`) | 2 | ровно `TS2322: Type '"something else"' is not assignable to type '"run interrupted" \| "no run baseline" \| "head unreadable" \| "head unchanged"'` |
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок; в частности валидно сравнение `reason !== "head unchanged"` в `teamExitCode` (`src/v2/team.ts:189`) |
| `node --import tsx /tmp/opencode/c1-contract/c1-runtime-probe.ts` (перезапуск пробника прошлого раунда) | 0 | `C1_RUNTIME_PROBE_OK`: порядок причин `finalGateDecision` при конфликтующих входах, `nextFinalGate`, `headMovedDuringGate`, `verdictOf`, путь отчёта, собственная таблица `teamExitCode` с `costCapped` |
| `node --import tsx /tmp/opencode/c1-contract/c1-load-probe.ts` (перезапуск) | 0 | `C1_LOAD_PROBE_OK`: легаси без `finalGate` ок, валидные ветки приняты, битые — `invalid_checkpoint` |
| `node --import tsx --test src/__tests__/v2/sessions.test.ts` | 0 | tests 52, pass 52, fail 0 |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 38, pass 38, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 207, pass 207, fail 0 |
| `npm test` (ПОЛНЫЙ) | 0 | tests 1282, suites 172, **pass 1282, fail 0**, duration ~39.8s — baseline прошлого раунда 1282 не уменьшился |

## Карта DoD ↔ evidence

1. **F1 закрыт собственным пробником** — тип `reason` теперь литеральное
   объединение (`src/v2/final-gate.ts:29–33`):
   `"no run baseline" | "run interrupted" | "head unreadable" | "head unchanged"`,
   дословно как в карточке (PLAN.md:179). Доказано пробниками выше:
   позитивный exit 0 (исчерпывающий switch без `default` + `never`-ассерт,
   валидные литералы, сравнение `!== "head unchanged"`), негативный
   контроль exit 2 / TS2322. Сравнение в `teamExitCode` валидно —
   `npm run typecheck` exit 0.
2. **Рантайм не изменился** — перезапущены пробники прошлого раунда:
   runtime exit 0 (`C1_RUNTIME_PROBE_OK`: порядок
   no-baseline → interrupted → unreadable → unchanged → run,
   `nextFinalGate`, `headMovedDuringGate`, `verdictOf`, `teamExitCode`),
   load exit 0 (`C1_LOAD_PROBE_OK`). Значения и порядок те же, что в
   раунде 1.
3. **Регрессия** — полный `npm test` exit 0, 1282/1282 (не уменьшился);
   `npm run typecheck` exit 0; sessions 52/52, cli-team 38/38, team
   207/207 — все числа совпали с evidence исполнителя и baseline раунда 1.
4. **Скоуп инкрементального диффа** —
   - tracked-дифф побайтно тот же, что в раунде 1: `git diff --stat` =
     6 файлов, 393 insertions(+), 11 deletions(-), те же файлы и числа
     (`sessions.ts` 137, `team-state.ts` 61, `team.ts` 8, тесты
     95/62/41). Ничего из tracked-кода/тестов/документов после прошлого
     раунда не менялось.
   - `src/v2/final-gate.ts` untracked, git-diff к прошлой версии
     недоступен; изменение восстановлено по сдвигу строк относительно
     цитат раунда 1: было 78 строк, `reason: string` на :29,
     `nextFinalGate` :41–47, путь :77; стало 82 строки, литеральное
     объединение :29–33, `nextFinalGate` :45–51, путь :81 — ровно +4
     строки в сигнатуре, тела функций ниже не сдвинуты иначе.
   - Протечек C2–C5 нет: `gateAtHead` в `team.ts` — только прежний
     пост-мерж вызов (:1169, в дифф не входит); `final-gate.json` во
     всём `src/` — одно вхождение внутри `finalGateReportPath`
     (`final-gate.ts:81`), записи файла и `writeFinalGateReport` нет;
     `finalGate` в `team-state.ts` — только поле + валидация загрузки,
     в `team.ts` — только поле `TeamRunResult` + правила `teamExitCode`;
     добавленных строк с `gateAtHead`/`addHumanMessage`/
     `writeFinalGateReport`/`persistRun` в диффе нет (grep по added lines пуст).
   - Коммитов/push нет: HEAD прежний `d6853df`, staged пуст (`git diff
     --cached` пуст), рабочее дерево незакоммичено как прежде.
   - Отметка «Выполнена» на месте: `PLAN.md:141`.

## Сверка с evidence исполнителя

Расхождений нет: typecheck 0, sessions 52/52, cli-team 38/38, team
207/207 подтверждены независимыми прогонами; его пробник F1
`/tmp/opencode/c1-f1-probe/` (exit 0 позитив / exit 2 TS2322 негатив)
совпадает по результату с моим, но мой строже — switch без `default`
(у исполнителя `default` с `never` внутри). Заявленный «только тип в
`final-gate.ts`» подтверждается п. 4 карты.

## Что не удалось проверить и почему

- Построчный git-diff untracked `src/v2/final-gate.ts` против версии
  раунда 1 — невозможен (файл не в индексе); заменён проверкой сдвига
  строк и нумерации из отчёта раунда 1 + перезапуском рантайм-пробников.
- Живые прогоны команды не запускались — запрещены заданием (C6).
- Поведение C2–C5 (запуск гейта, отчёт, маркер, заметки) — вне карточки
  C1, в коде отсутствуют по дизайну; проверено только отсутствие протечек.

## Итог

F1 закрыт: `reason` — литеральное объединение из карточки C1,
доказано собственным позитивным пробником и негативным контролем;
рантайм, регрессия (1282/1282) и скоуп не изменились.

VERDICT: pass
Defect class: none
