# Верификация C3 — контракт отчёта, fallback, формат stdout

> Угол: `2026-12-10-board-step4-final-gate`, карточка C3 (PLAN.md §C3), SPEC §4.3/§4.4.
> Независимые прогоны верификатора; evidence исполнителя сверялось, не принималось на веру.
> Мутации и пробник — только в копии `/tmp/opencode/deus-c3`; код/PLAN/SPEC не правились.

VERDICT: pass
Defect class: none

## Прогоны (свои)

| Команда | Exit | Число | Хвост |
|---|---|---|---|
| `npm run typecheck` | 0 | — | `tsc --noEmit` без ошибок |
| `node --import tsx --test --test-name-pattern "final gate" src/__tests__/v2/team.test.ts` | 0 | 17/17 pass | все C2/C3 final-gate тесты зелёные |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | 223/223 pass, 0 fail | совпадает с evidence исполнителя |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | 40/40 pass, 0 fail | совпадает с evidence исполнителя |
| `node --import tsx probe-c3.ts` (копия в /tmp, пробник верификатора) | 0 | `PROBE_OK` | см. пп. 1–3, 6 ниже |
| Мутация 1 (fallback): `writeFinalGateReport` глотает ошибку записи → тест «omits…» | 1 | 0/1, красный | `AssertionError: '.deus/runs/run-reportblocked/final-gate.json' == undefined` (team.test.ts:3766) |
| Мутация 2 (rangeWarning): validity-ветка диапазона выключена (`if(false)`) → тест «range warning» | 1 | 0/1, красный | `an unreadable range warns instead of looking empty` (team.test.ts:3703) |
| После восстановления обоих файлов в копии: оба теста | 0 | 2/2 pass | — |

Расхождений с числами evidence исполнителя (typecheck 0; 223/223; 40/40) нет.

## Карта DoD ↔ evidence

### 1. Схема отчёта полна (I6) — ПОДТВЕРЖДЕНО

- Код: `FinalGateReport{status, baselineHead, head, gate, mergedCards, range{from,to,commits,files}, rangeWarning?, error?, createdAt}` (`final-gate.ts:96–106`); `buildFinalGateReport` — чистая сборка, `gate` пробрасывается целиком, `mergedCards` маппятся `boardTaskId→id` с опусканием отсутствующих `commit`/`branch`, `error` — только у failed, `rangeWarning` — только если задан.
- Пробник: fail-отчёт содержит полный `gate.checks` с многострочным `output`, две карточки (у второй нет ключей `commit`/`branch`), `error`, `createdAt`; pass-отчёт не имеет ключа `error`.
- Интеграция: тест «writes the final gate report» (fail + pass) — файл по `path.join(repo, verdict.report)`, `status`, `mergedCards[0].id/title/commit`, `range.from===baselineHead`, `range.to===head`, commits содержат внешний коммит, `gate.checks` содержит упавшую проверку readme со строковым output, на pass — `rangeWarning===undefined`, commits/files заполнены. Источник списка в коде — ровно `mergedTaskRecords(previousTasks, results).filter(t => t.status === "merged")` (team.ts, блок отчёта), как предписывает PLAN C3 §3 п.3.

### 2. Единый путь — ПОДТВЕРЖДЕНО

- Единственный продакшн-литерал `.deus/runs/<runId>/final-gate.json` — `finalGateReportPath` (`final-gate.ts:84`); grep по `src/v2` других литералов/пересчётов не нашёл. `writeFinalGateReport` возвращает `relative` из той же функции (строка 155), team.ts кладёт `written.relative` в `finalGate.report`, `finalGateLine` печатает `verdict.report` как есть. `runDirFor` в `final-gate.ts` не импортируется и в цепочке отчёта не участвует (остаётся в team-state/sessions — не отчёт).
- Тест равенства не тавтологичен: team-тесты ассертят литерал `.deus/runs/run-reportfail/final-gate.json` против фактического `verdict.report` и по этому значению находят файл на диске — смена формата пути или расхождение «возвращаемый путь ≠ записанный файл» тест роняют. (cli-team тест сам по себе путь конструирует вручную — это тест форматтера; связку путь↔файл держит team-тест.)

### 3. Fallback при сбое записи — ПОДТВЕРЖДЕНО (вкл. мутационно)

- Тест «omits the final gate report link…»: каталог на месте `final-gate.json` → `status:"passed"` (вердикт не изменён), `report===undefined`, warning `warn: cannot write the final-gate report…` в onProgress, `finalGateLine(...).includes("report=")===false`, файла нет (путь остаётся каталогом).
- Пробник: `writeFinalGateReport` на каталоге бросает `EISDIR … rename … .tmp`, после сбоя в каталоге только `final-gate.json` (tmp убран, `rmSync force` в catch, `final-gate.ts:162–169`), исходная ошибка пробрасывается.
- Код team.ts: `finalGate` перезаписывается (`{...finalGate, report}`) только после успешной записи внутри try; catch только предупреждает — вердикт и `teamExitCode` от `report` не зависят (правила читают status/reason). Нет сегмента `report=undefined` — пробник по всем вариантам линий.
- Мутация 1 в копии /tmp: подавление ошибки записи в `writeFinalGateReport` → тест краснеет (exit 1). Fallback покрыт не вакуумно.

### 4. rangeWarning достижим и обоснован — ПОДТВЕРЖДЕНО

- Armed-тест (`.git` удаляется финальным гейтом после мержа): `gate.status==="failed"`, упавшая проверка в отчёте, `rangeWarning` непуст, `commits`/`files` пустые. Ветка: `revParse`/`isAncestor` гейтят диапазон до `listFiles` (team.ts); `listFiles` при отказе git возвращает `[]` (`gitflow.ts:22–24`) — именно поэтому валидность проверяется отдельно, подмены пустым массивом на валидном диапазоне нет (pass-тест: commits непусты, files содержит `a.txt`, warning отсутствует).
- Ветка «пустые commits при `from!==to`»: ложно сработать не может — при `isAncestor(baseline,head)` и различных полных SHA диапазон `baseline..head` непуст по построению git, пустой лог означает отказ git. Реальный пустой лог с различными концами невозможен, маскировки нет; очистка и `files` в этой ветке согласована (diff при том же отказе git тоже недостоверен). Логика дословно следует PLAN C3 §3 п.2.
- Мутация 2 в копии /tmp: отключение validity-ветки → armed-тест краснеет (exit 1): без гейта `listFiles` молча даёт пустые массивы. Путь не вакуумный.

### 5. Crash-отчёт — ПОДТВЕРЖДЕНО

- Тест «writes the final gate report when the gate crashes»: `status:"failed"`, `gate.checks` deepEqual `[]`, `gate.error` матчится `/final gate crashed/`, `rangeWarning===undefined`, `mergedCards.length===1`, `report` — тот же единый литерал. Совпадает с PLAN C3 §3 п.5 («rangeWarning отсутствует (git цел)») и I6: краш — синтетический failed `GateResult` с `checks: []`.

### 6. Формат `finalGateLine` против PLAN C3 §2/§3 — ПОДТВЕРЖДЕНО (дословно, с одним уточнением ниже)

- Порядок сегментов и разделители совпадают с карточкой; short7 — срез 7 символов:
  - pass с отчётом: `final-gate: pass baseline=abc1234 head=def4567 report=.deus/runs/run-x/final-gate.json`
  - pass без отчёта: `final-gate: pass baseline=abc1234 head=def4567` (сегмент ` report=` опущен)
  - fail: `final-gate: fail — boom second; failed=readme,lint; report=.deus/runs/run-x/final-gate.json` (ошибка схлопнута `oneLine` — перевод строки пробника стал пробелом, строка одна)
  - skipped/undefined: `""` (пробник + два теста).
- Печать: `runTeam` — после `teamSummaryLine(result)`, только если строка непустая (cli.ts:2403–2405); других мест печати `finalGateLine` нет.
- Уточнение (не дефект): при пустом `failedChecks` (краш-гейт C2) сегмент `failed=` опускается целиком — пробник: `final-gate: fail — final gate crashed: x`. Шаблон PLAN §2 предполагает непустой список имён; порядок сегментов не изменён, пустой сегмент вида `failed=;` не печатается. Соответствует задокументированному в evidence исполнителя поведению.
- Заметка (не дефект): сбой только `diff` при живом `log` warning не даст — ветка проверяет лишь `commits`. Это дословная логика PLAN C3 §3 п.2; оба вызова идут в один git, сценарий остался теоретическим остатком.

### 7. Прогоны и мутации — ПОДТВЕРЖДЕНО

- Свои прогоны: typecheck exit 0; team.test.ts целиком 223/223 exit 0; cli-team.test.ts 40/40 exit 0; точечно «final gate» 17/17 exit 0 (таблица выше).
- Мутация fallback в копии /tmp покраснела (exit 1, ассерт на `report===undefined`); мутация rangeWarning покраснела (exit 1); после восстановления оба теста зелёные (exit 0). Мутации только в `/tmp/opencode/deus-c3`, рабочее дерево не тронуто (`git status` — только исходные изменения C1–C3).

## Что не проверялось (вне угла C3)

- Живые прогоны команды (`--team-run` на реальном агенте) — отнесены к C6, здесь не запускались.
- Равенство пути в заметке C4 («keeps the final gate report path identical…») — карточка C4 ещё не реализована; в рамках C3 проверены поле вердикта, файл и stdout-сегмент.
- Exit-правила `teamExitCode` как таковые — угол C1/C2; здесь только то, что сбой записи отчёта их не меняет (код + fallback-тест).

## Итог

Три места отчёта (SPEC §4.3) по C3 сходятся: структурированный вердикт несёт `report`, stdout печатает тот же относительный путь после `teamSummaryLine` одной строкой, файл пишется атомарно тем же значением пути и полон по I6. Fallback при сбое записи и rangeWarning доказаны мутационно, crash-отчёт соответствует карточке. Расхождений с evidence исполнителя не выявлено.

VERDICT: pass
Defect class: none
