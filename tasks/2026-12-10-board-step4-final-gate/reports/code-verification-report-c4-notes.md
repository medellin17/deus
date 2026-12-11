# C4 verification — угол «заметки, путь отчёта и resume»

VERDICT: pass
Defect class: none

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `node --import tsx --test --test-name-pattern "marks the run and notes merged cards\|keeps the final gate report path identical\|omits the note report link\|warns about the failed final gate on resume\|checks again with the final gate on a second resume\|leaves no final gate note on a passing run\|keeps the final gate marker skipped" src/__tests__/v2/team.test.ts` | 0 | tests 7, pass 7, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 231, pass 231, fail 0 |
| `node --import tsx --test src/__tests__/v2/board.test.ts` | 0 | tests 67, pass 67, fail 0 |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 40, pass 40, fail 0 |

## Карта DoD/acceptance ↔ evidence (только свой угол)

| Пункт | Evidence |
|---|---|
| Заметка на каждую merged-карточку при failed; отсутствие на review/blocked | Код `src/v2/team.ts:3696-3718`: блок только при `finalGate.status === "failed"`, после финального `persistRun` (3695); `mergedTaskRecords(previousTasks, results)` + `if (task.status !== "merged") continue` — review/blocked тем же guard отсекаются. Тест `marks the run and notes merged cards…` (team.test.ts:3786): merged — 1 событие, вторая (не merged) карточка — 0 событий, зелёный в фильтре и в полном файле. |
| При passed/skipped заметок нет | Блок заметок только под `failed`. Тесты `leaves no final gate note on a passing run` и `keeps the final gate marker skipped without a previous failure`: `humanMessages(...).length === 0`, зелёные. |
| Формат: `final gate failed on <head.slice(0,7)>; report=<path>; <error ≤300>`, строка ≤500; `report=` до ошибки | Код team.ts:3702-3706 дословно по PLAN C4 шаг 2. Тест ассертит `on <externalHead.slice(0,7)>`, `report=`, `text.length <= 500`. Обрезка ошибки до 300 — статически в коде (отдельного длинноошибочного теста нет). |
| `report=` виден в `slice(0,120)` для `--board` | Порядок в тексте: head → `report=` → error. `--board` режет через `oneLineNote(text, 120)` (cli.ts:1265-1268, 1295). Тест: `text.slice(0, 120).includes("report=")` — зелёный. |
| try/catch на карточку, warn `cannot note <id>` | Код team.ts:3709-3717: `board.addHumanMessage` в try/catch внутри цикла, ошибка одной карточки не отменяет остальные, наружу только warn. Отдельного теста с падающей записью на одной из карточек в C4-наборе нет — проверено чтением кода. |
| actor: `options.actor ?? "team"`, литерал `"team"` в тестах | Код team.ts:3019 (`const actor = options.actor ?? "team"` в скоупе `runCodingTeam`, тот же скоуп, что блок заметок 3710). Тест: `events[0]?.actor === "team"` — зелёный. |
| Путь отчёта идентичен в verdict / stdout / заметке | Один источник: `finalGate.report` (пишется из `writeFinalGateReport` → `finalGateReportPath(runId)`, final-gate.ts:83,150-155). Заметка строится из `finalGate.report` (team.ts:3704), stdout-строка — `finalGateLine(result.finalGate)` печатается в cli.ts:2404-2405. Тест `keeps the final gate report path identical in the verdict, stdout and the note`: `result.finalGate.report === ".deus/runs/<runId>/final-gate.json"`, та же строка в `finalGateLine(...)` и в тексте заметки — зелёный. |
| Без report — заметка без `report=`/`Report:` | Код team.ts:3704: сегмент добавляется только при `finalGate.report !== undefined`. Тест `omits the note report link when the final gate report is missing`: запись отчёта провалена (каталог на месте файла), `report === undefined`, заметка есть, `report=` и `Report:` отсутствуют — зелёный. |
| warn при загрузке resume с failed-маркером | Код team.ts:2868-2874 внутри `if (options.resume === true)` после `loadTeamRun`: `warn: run <runId> failed its final gate on <head.slice(0,7)>; the next exit checks the tree again`. Тест `warns about the failed final gate on resume` ассертит строку, 7-символьный head и «the next exit checks the tree again» — зелёный. |
| Второй resume с изменённым HEAD снова failed + новая заметка (нет «уже отчитано») | Тест `checks again with the final gate on a second resume with a changed HEAD`: первый failed — 1 заметка, resume — failed и 2 заметки, второй resume — failed, `teamExitCode === 1` и 3 заметки на merged-карточке — зелёный. |
| SPEC §4.4(б)/§8 (заметки через `--board` и `humanNotes`) | Тест `marks the run…`: `humanNotes(board, mergedId)` возвращает ту же строку; событие — `task/human-message` через `board.addHumanMessage` (board.ts:1196-1205), чтение `humanMessages` — board.ts:1207-1219. |

## Что не удалось проверить и почему

- Живой `--team-run` / `--board` / `--resume` не гонялись: угол закрыт fake-executor юнит-тестами из PLAN C4 шаг 4 плюс чтением пути печати в cli.ts. Живой прогон — критерий SPEC §8 целиком, вне этого угла.
- Per-card try/catch при падающей записи заметки: отдельного теста нет; доказано чтением кода (team.ts:3709-3717).
- Обрезка ошибки ровно до 300 символов: отдельного теста с длинной ошибкой нет; доказано чтением кода (team.ts:3705). Лимит строки ≤500 покрыт тестом.
- Семантику маркера (`nextFinalGate`, skipped не затирает failed) не вердиктил — другой угол по задаче; здесь проверена только видимость маркера на resume (warn).
- Путь в промпт done-карточки не проверялся — SPEC §10 прямо снимает это требование для C4.
