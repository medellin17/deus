# Code verification — карточка C4 (fan-out C1), угол: задачи / компенсация / mapping / сверка с доской

Дата проверки: 2026-12-12. Проверял независимо, заново (не по отчёту исполнителя).
Код не правился, коммитов не делалось; рабочее дерево после проверки —
то же состояние, что до (7 modified файлов C1–C2 + lock.ts C4, untracked
SPEC/PLAN/plan-board-core/plan-board + их тесты).

VERDICT: pass
Defect class: none

## Таблица проверок (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board.test.ts` | 0 | tests 19, pass 19, fail 0 — все кейсы карточки зелёные |
| `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/board-graph.test.ts src/__tests__/v2/lock.test.ts` | 0 | tests 97, pass 97, fail 0 (бандл «Как проверить» карточки; цифра исполнителя 97/97 воспроизвелась ровно) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `npm test` (полный сьют) | 0 | tests 1392, pass 1392, fail 0, suites 183 |
| Собственный probe-скрипт (8 сценариев P1–P5, временный файл в /tmp, удалён) `node --import tsx /tmp/opencode/c4-probe.ts` | 0 | `PROBE-SUMMARY 8 scenarios passed` |

Хвосты: plan-board — `ℹ tests 19 / pass 19 / fail 0`; соседний бандл —
`ℹ tests 97 / pass 97 / fail 0`; npm test — `ℹ tests 1392 / pass 1392 / fail 0`.

## Карта угла C4 DoD ↔ evidence

| Пункт угла | Evidence |
|---|---|
| Задачи `flow=session`, без `assignee`/`model`/`workspace`/`stackRun` | Тест карточки «creates one session task…»: все 3 задачи `flow=session`, `stackRun/assignee/model/workspace === undefined`, `createdBy=fanout-adapter`. Моя проба P4: на границе `board.createTask` ключей `assignee/model/workspace/stackRun` нет в input вообще (сильнее, чем undefined в БД), `flow==="session"`, `actor==="fanout-adapter"`. Код: `plan-board.ts:367-376`. |
| `dependsOn` = pinned taskId (плановые + serial) | Тест: C `dependsOn` = {taskA, taskB}; отдельный кейс: serial-ребро B→taskA. Моя проба P5 (своя фикстура p/q/r): q (serial, общие files) `dependsOn=[taskP]`, r `dependsOn={taskP,taskQ}` — именно taskId, не cardId. Код: `plan-board.ts:362-366` (map cardId→taskId по порядку плана). |
| Mapping пишется последним, tmp→`linkSync` без перезаписи (EEXIST) | Код `writeMappingExclusive` (`plan-board.ts:307-330`): tmp `wx` → `linkSync` → unlink tmp в `finally`; EEXIST → `PlanBoardError invalid_input`. Вызов — после цикла создания (`405-410`). Тест «never overwrites…»: sentinel не тронут, созданные задачи компенсированы. Мои пробы: P2a (через run: отказ до создания, 0 задач, sentinel цел), P2b (прямой `applyPlanToBoard`: EEXIST в ошибке, все 3 созданные `cancelled`, sentinel цел, `.tmp`-остатков в каталоге нет). |
| `readTeamMappings`: только `^[0-9a-f]{64}\.json$`, stem==planHash → `problems` | Код: `MAPPING_FILE_PATTERN` (`40`), stem-проверка после parse (`113-120`) — долг C3 (stem не проверял парсер) закрыт именно здесь. Тесты: «hash != file name», отдельный «stem mismatch as a problem with hash64» (+ tmp игнорируется). Моя проба P1: stem≠planHash → `problems[0].hash64===stem`, reason с обоими хэшами; рядом `garbage.json` и `<hash>.json.tmp-9` игнорируются (problems ровно 1); run → `invalid_input` с полным путём файла, 0 задач. |
| Битый/чужой mapping → fail-closed `invalid_input` с путём | Тест «corrupt or mismatched mapping»: битый JSON, чужой `teamId`, hash≠имени, пустой `tasks`, ghost taskId — каждый с путём файла в сообщении и 0 задач. Мои пробы: P1 (stem), P3a (taskId не на доске → «is not on the board» + путь + 0 задач). |
| Сверка с доской: чужая задача в mapping | Код `checkAdapterState:171-196`: задача существует → тот же `teamId` → `flow==="session"` → marker cardId/hash16 совпадают; любое расхождение — `invalid_input` с путём файла. Мои пробы: P3b задача команды Beta (та же БД) в mapping команды Alpha → «belongs to team <Beta>, not <Alpha>» + путь, 0 задач в Alpha; P3c задача с `flow=stack` → «has flow stack, expected session» + путь, 0 новых задач. |
| Компенсация: падение create → созданные отменены, mapping нет | Тест «compensates a failed creation»: boom на 3-м create → первые две `cancelled`, mapping-файла нет, оба id в ошибке. Моя проба P4: boom на 4-м create из 4 карточек → ошибка содержит все 3 created id и `cancelled: […]`, mapping-файла нет. |
| Компенсация best-effort: падающий cancel не останавливает остальных, failed id в ошибке, актор `fanout-adapter` | Код `plan-board.ts:425-439`: цикл по всем created, cancel-ошибки копятся в `failed`, не прерывают цикл; итоговая ошибка несёт created/cancelled/failed с причинами. Тест: cancel падает на 1-й, остальные отменены, failed id в сообщении. Моя проба P4: cancel падает на средней из 3 → статусы `cancelled / backlog (остаток-marker) / cancelled`, попыток cancel ровно 3, все с актором `fanout-adapter` (хардкод `ADAPTER_ACTOR`, строка 427). |
| Stdout-строки формата карточки | Шаблон PLAN C4 п.7: `plan: <hash>`, `team: <name> (<teamId>)`, `mapping:`, `  <cardId> -> <taskId> layer=<n> kind=<k> files=<n> depends_on=<ids\|->`. Тест карточки ассертит строки 0–5.regex/точно. Моя проба P5: точное равенство всех 6 строк на своей фикстуре (`depends_on=-`, serial `depends_on=p`, плановый `depends_on=p,q`). Код: `plan-board.ts:412-419`. |
| Diff только файлы C4 (+ принятые C1–C3) | `git status`: C4 = `src/v2/plan-board.ts`, `src/__tests__/v2/plan-board.test.ts`, `src/v2/lock.ts` (ровно одна строка union `RunKind`, `git diff` подтверждает). `board.ts/team.ts/cli.ts/board-ready.ts` — diff пуст (карточка запрещает их трогать; crash-guard — C5a). Grep: `plan-board` импортирует только его тест (CLI — C5, ещё нет). `console./TODO/FIXME` в `plan-board.ts` — нет. |

Проходы F/G/H (скилл code-verifier): F — реализация соответствует карточке
по всем пунктам выше. G — регрессий не выявлено: новый модуль никем в
проде не вызывается (только тест), контракты board/lock не изменены кроме
union-строки; полный сьют 1392/1392. H — ошибок не глотает: cancel-ошибки
компенсации и recover-cancel собираются в evidence-ошибку; `problems`
mapping даёт fail-closed до первой записи в доску.

## Что не удалось проверить и почему

- Реальный CLI-вывод (`--board-from-plan`, exit-коды печати) — команды ещё
  нет, это карточка C5; здесь проверены `lines[]`, которые возвращает
  `runPlanBoardAdapter`/`applyPlanToBoard`, — то, что C5 будет печатать.
- Crash-guard `--team-run` (C5a) и live/paid прогоны — вне scope C4
  (SPEC: live не критерий приёмки).
- Задача из *чужой board.db* (другой проект) отдельным сценарием не
  гонялась: в локальной доске её id отсутствует, ветка кода та же, что
  ghost-taskId пробы P3a (`getTask === undefined` → «is not on the board»).
- Конкурентная гонка двух адаптеров во времени отдельно не пробовалась:
  покрыто тестом живого lock (`run_busy`, 0 задач) + порядком
  lock→check→create по коду (`runPlanBoardAdapter:502-534`); живой
  двухпроцессный прогон относится к C5.

Вердикт: реализация карточки C4 по моему углу соответствует PLAN §C4 и
SPEC §4.4/§7/§8; «Реализация соответствует плану».
