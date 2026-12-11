# Code Verification — C6 live-проверки финального гейта (шаг 4)

VERDICT: pass
Defect class: none

Объект: карточка C6 актуальной PLAN.md (все `--team-run`/`--resume` с
`--model opencode-go/deepseek-v4.1-flash`) против SPEC §8 (live-критерии) и
§4.1–4.5. Evidence исполнителя: `.context/live-smoke-step4.log`, секция
«C6 RE-RUN»; scratch `/tmp/opencode/step4-live-20261211-201409`
(BASE `c7520f7c89ff857b440832fdcb37b9be29082d97`,
RUN1 `run-20261211T171410708Z`, RUN0 `run-20261211T171437339Z`).
Живые `--team-run` НЕ перегонялись (constraint задачи: дорого, состояние
scratch зафиксировано); верификация = чтение лога/scratch + повторные
node-ассерты по сохранённым JSON + grep + перепрогон typecheck.

## Таблица проверок (команда → exit → число/хвост)

| # | Команда | Exit | Ключевой результат |
|---|---|---:|---|
| 1 | `ls -R proj/.deus/runs/$RUN1 empty/.deus/runs/$RUN0; git -C proj rev-parse HEAD` | 0 | RUN1: `final-gate.json, run.json, team.json`; RUN0: только `run.json, team.json` (нет файла гейта); HEAD proj = `4cbe019ba4e81d59d31bcc96bffd53ead67781d7` = HEAD_BEFORE из лога (стр.248) |
| 2 | python3-инспекция сохранённых JSON scratch | 0 | fail-отчёт: `status=failed`, `mergedCards=2` (bt-2cf77edf…/bt-5740c4bd…), check `readme=failed`, `range c7520f7…→4cbe019…`, commits содержат `external break`; `has_report_field=False`; `team.json.finalGate={status:failed, failedChecks:[readme], report:.deus/runs/$RUN1/final-gate.json}`; `run.json.baselineHead=BASE`, `baselineGate.status=passed`; empty: нет `final-gate.json`, `team.finalGate={skipped, head unchanged}`, baselineHead == HEAD empty |
| 3 | `cat pass.log resume-fail.log empty-pass.log typecheck.log; tail npm-test.log` (scratch) | 0 | pass.log: `merged=2`, `final-gate: pass baseline=c7520f7 head=f475cd4 report=.deus/runs/$RUN1/final-gate.json`, обе задачи с `--model opencode-go/deepseek-v4.1-flash` cost $0.0023/$0.0025; resume-fail.log: 2× `final-gate: fail — check "readme" failed; failed=readme; report=…` + строка `resume:`; empty-pass.log: нет `final-gate:`; npm-test.log хвост: `tests 1308 pass 1308 fail 0` |
| 4 | literal C6.1 (минимальный режим): `node -e '…a.equal(r.report, path)' $REPORT …` | 1 | `AssertionError: undefined == '.deus/runs/run-20261211T171410708Z/final-gate.json'`, `actual: undefined` — режим падения подтверждён (см. аджудикацию а) |
| 5 | literal C6.1 полный сниппет по текущему файлу | 1 | `AssertionError: 'failed' == 'passed'` — файл сейчас fail-версия (pass перезаписан fail-resume по тому же per-run пути, по дизайну); на момент pass падение было именно `undefined == path` (лог стр.221,232–233) |
| 6 | исправленный ассерт: поля файла + `team.json.finalGate.report` (fail-артефакт) | 0 | `corrected-fail OK range c7520f7… -> 4cbe019… verdict.report=.deus/runs/$RUN1/final-gate.json` |
| 7 | `grep -c "final gate failed" board1.log board2.log` (scratch) | 0 | board1=2, board2=4 (заметки 2→4 после повторного resume) |
| 8 | `awk '/C6 RE-RUN/',0 log | grep -c "^ASSERT-OK"` / `^ASSERT-FAIL` | 0 | ASSERT-OK=27, ASSERT-FAIL=0 (единственный хит подстроки `ASSERT-FAIL` — само предложение footer-пересчёта, лог стр.494) |
| 9 | `wc -l empty-gate.log; cat` (scratch) | 0 | 2 строки `x\nx` — по одному baseline-исполнению на инвокацию (лог стр.413–427: 1 после run1, 2 после resume) |
| 10 | `npm run typecheck` (перепрогон верификатора, корень deus) | 0 | `tsc --noEmit`, без ошибок |
| 11 | `grep -n "финальн" invariants/team.md src/v2/docs/team.md` | 0 | записи в обоих файлах (C18, раздел «Финальный гейт») — критерий доков §8 (C5, дёшево перепроверен) |
| 12 | `npm test` | не перегонялся верификатором | сохранённое evidence: durable-лог стр.443/484 (`npm test exit=0`, `ASSERT-OK`) + scratch `npm-test.log` (`tests 1308, pass 1308, fail 0`, suites 173). Обоснование: по constraint задачи допустимо (уже дважды 1308), код с тех пор не менялся, прогон ~48 c; typecheck при этом перепрогнан лично (строка 10) |

## Карта SPEC §8 (live-критерии) ↔ evidence

| Критерий §8 | Evidence (воспроизведено независимо) | Статус |
|---|---|---|
| Здоровая связка: ≥2 влито, HEAD изменился → pass в TeamRunResult/stdout/артефакт, exit прежний (0) | scratch `pass.log`: `merged=2`, `final-gate: pass baseline=c7520f7 head=f475cd4 report=.deus/runs/$RUN1/final-gate.json`; durable-лог стр.206–245: exit=0, ASSERT-OK ×5 по pass, contemporaneous corrected-assert `mergedCards=2 range.from=BASE range.to=f475cd414… verdict.report=…` (стр.241, exit 0); файл отчёта существовал (ASSERT-OK стр.215). Оговорка: pass-JSON по тому же per-run пути перезаписан fail-сценарием — сейчас на диске fail-версия (строка 2 таблицы); pass-поля опираются на contemporaneous-вывод ассерта в durable-логе + scratch pass.log stdout | pass (по существу; см. «Что не удалось проверить») |
| Сломанная связка: внешнее изменение → fail, stdout со ссылкой, полный отчёт (проверки/карточки/диапазон), exit ровно 1, HEAD не меняется | fail-отчёт на диске сейчас (проверка 2): `status=failed`, упавшая проверка `readme`, `mergedCards=2`, `range BASE→HEAD_BEFORE`, commits содержат `4cbe019 external break`, files включают `readme.md`; stdout 2× `final-gate: fail … report=…` (проверка 3, durable стр.257/359); exit=1 ×2 (стр.260/362); HEAD: `HEAD_BEFORE` лога стр.248 == текущий `rev-parse` scratch (проверка 1) — отката нет | pass |
| Действия при провале: пометка прогона видна в артефактах и на resume; заметки на смерженных карточках видны через `--board` (путь в промпт не проверяется) | `team.json.finalGate.status=failed` на диске после resume2 (проверка 2); resume2 печатает `warn: run … failed its final gate on 4cbe019; the next exit checks the tree again` (durable стр.355); `--board`: заметок 2 после resume1, 4 после resume2 (проверка 7 + durable стр.330–332,348,394–395), по заметке на обеих карточках, текст с `report=` | pass (`humanNotes`-API живьём в C6 не дёргался — по §8 проверка = `--board` + юнит-тест C4 внутри 1308) |
| Пустой прогон: HEAD не изменился → проверки гейта не исполняются, exit прежний, «pass» не заявляется | оба прогона exit=0 (durable стр.410/424); нет `final-gate:` в stdout (scratch empty-pass.log + ASSERT-OK стр.428); файла `final-gate.json` в RUN0 нет (проверка 1); `team.json.finalGate={skipped, head unchanged}` (проверка 2); DEUS_GATE_LOG 1→2 — только baseline на инвокацию (проверки 2,9) | pass |
| Resume: (а) HEAD≠исходный baseline → гейт заново по тем же правилам, включая провал; (б) HEAD=baseline → не запускается | (а) fail+resume ×2: exit=1, отчёт failed, заметки растут 2→4 (нет «уже отчитано»), baseline исходный (`range.from=BASE` при `baseline: failed` на resume-старте, durable стр.254 — пересчитанный baseline замаскировал бы поломку, этого не произошло); (б) пустой resume выше → skipped | pass |
| Маскировка baseline: падения только из baseline → pass | живым C6 не покрывается (по дизайну карточки); проверка §8 = юнит-тест с fake executor (`masks a final gate failure the baseline already had`) внутри `npm test` 1308/1308 (проверка 12) | pass по юнит-evidence; live — не проверялось (не входит в C6.1–C6.3) |
| Регрессия пост-мерж гейта не изменилась | `npm test` целиком 1308/1308 включая существующие post-merge тесты (проверка 12) | pass по сохранённому логу |
| Типы и тесты: typecheck 0, npm test 0, сценарии §2 покрыты | typecheck перепрогнан верификатором exit 0 (проверка 10); npm test — сохранённый exit 0 / 1308 (проверка 12) | pass |
| Документация: `финальн` в invariants/team.md и docs/team.md | grep exit 0, записи в обоих файлах (проверка 11; объём C5) | pass |
| Evidence = команды/вывод/exit, не «должно работать» | durable-лог с exit-кодами каждого шага + scratch-артефакты (pass/resume-fail/empty-pass/board1/board2/npm-test/typecheck логи), перепроверены выше | pass |

Non-goals (§5): отката мержей нет (HEAD неизменен при fail) ✓; путь в промпт done-карточки не заявляется (заметки только доска/`humanNotes`) ✓; бисекция/иерархия/граф change в C6 не добавлялись ✓.

## Аджудикация расхождений

### (а) Буквальный node-сниппет C6.1 читает `r.report` из файла отчёта → exit 1

Подтверждено независимо (проверки 4–6): буквальный ассерт падает
`undefined == '.deus/runs/$RUN1/final-gate.json'` — поля `report` в файле нет.

По существу критерий ЗАКРЫТ, это не дефект кода и не дефект SPEC:

- Дизайн: `FinalGateReport` (`src/v2/final-gate.ts:96–106`) по построению не
  содержит `report` (самоссылка на собственный путь файлу не нужна);
  `report?: string` живёт в вердикте `FinalGateVerdict` (`final-gate.ts:13,20`),
  `writeFinalGateReport` возвращает относительный путь, который кладётся именно
  в вердикт.
- Проза карточки (PLAN C6.1, стр.790–791) требует: «`report` в вердикте равен
  `.deus/runs/$RUN1/final-gate.json`»; Design brief/C3 (PLAN стр.433–436,466) —
  то же значение в `TeamRunResult.finalGate.report`, stdout и заметке. SPEC §8
  требует вердикт в TeamRunResult + stdout-ссылку + артефакт-файл; поля
  `report` внутри самого файла SPEC не требует.
- Исправленный ассерт (поля файла + `team.json.finalGate.report`) выполнен
  contemporaneously с exit 0 (durable стр.240–243) и воспроизведён
  верификатором на fail-артефакте с exit 0 (проверка 6); на диске сейчас
  `team.json.finalGate.report` == тому же пути.

Суждение: сниппет в тексте PLAN — ошибка текста карточки (читает не тот
объект), проза/дизайн/SPEC согласованы, реализация соответствует им.
Отказ по буквальному сниппету означал бы требовать от кода поле, которого
нет в дизайне ни одного места. Критерий §8 закрыт по существу; рекомендуется
редакторская правка сниппета в PLAN (читать `team.json`), но acceptance это
не блокирует и вердикт не меняет. Класс дефекта реализации: none.

### (б) Строка «C6-RESULT: RED» в логе

Подтверждено: баг харнесса исполнителя, не сценариев. В
`/tmp/opencode/c6-live.sh`: стр.12 `FAIL=0` (счётчик), стр.101
`FAIL=$SMOKE/resume-fail.log` (переменная карточки перезаписывает счётчик),
стр.187–190 целочисленное сравнение `[ "$FAIL" -eq 0 ]` падает
(`integer expected`, durable стр.489/491) → печать `FAILURES=<path>` и
`C6-RESULT: RED`.

Пересчёт верификатора по секции RE-RUN (проверка 8): `^ASSERT-OK` = 27,
`^ASSERT-FAIL` = 0. Footer durable-лога (стр.492–497) корректно пересчитал и
объяснил баг. Per-scenario stdout/exit в scratch-логах (проверка 3) зелёны
независимо от строки SUMMARY.

Суждение: «RED» — артефакт раннера `/tmp` (не код репозитория, не PLAN),
критерии по существу закрыты. Не fail.

## Проходы F/G/H (кратко)

- F (соответствие плану/SPEC): live-сценарии C6.1–C6.4 выполнены с
  `--model` во всех инвокациях (scratch pass.log/resume-fail.log показывают
  модель и стоимость по задачам; бюджет `--max-cost 0.2` не повышался,
  факт. cost pass `~$0.0048`). Scope creep в C6 нет: карточка верификационная,
  код не правился.
- G (регрессии/контракты): пост-мерж гейт — `npm test` 1308/1308 (проверка 12);
  контракты, видимые живьём: вердикт в `team.json` (failed/skipped/pass-путь),
  stdout-строка, файл отчёта, заметки доски, exit-коды 0/1 — все сверены с
  диском. Деградация зависимостей в C6 не задействуется (первый заход без
  `--model` в логе — история блокировки провайдера, в RE-RUN обойдена явным
  флагом по исправленной карточке).
- H (качество/состояние): живой scratch чист (`git status --porcelain`
  proj пуст, exit 0); baseline прогона сохранён в `run.json`
  (`baselineHead`+`baselineGate=passed`) и resume судил по исходному baseline
  (fail не замаскирован); одного писателя у артефактов по живому выводу не
  нарушено (team.json/final-gate.json/заметки согласованы между собой).

## Что не удалось проверить и почему

- Живые `--team-run` повторно не запускались (constraint: дорого, scratch
  зафиксирован). Pass-артефакт `final-gate.json` в scratch сейчас недоступен
  для перечитывания: тот же per-run путь перезаписан fail-resume (поведение
  по дизайну — один отчёт на прогон). Pass-поля подтверждены contemporaneous
  corrected-ассертом в durable-логе (стр.241) + scratch `pass.log`; fail-поля
  полностью воспроизводимы с диска.
- `npm test` верификатором не перегонялся: evidence — сохранённые логи
  (durable + scratch `npm-test.log`, 1308/1308, exit 0). Обоснование —
  constraint задачи + typecheck перепрогнан лично с exit 0.
- Маскировка baseline и `humanNotes`-API живым прогоном C6 не покрыты (по
  дизайну карточки/SPEC §8 это юнит-проверки внутри тех же 1308).

## Итог

Все live-критерии SPEC §8, отнесённые к C6 (pass / fail+resume / пустой /
resume-повтор / HEAD-неизменность / маркер+заметки / typecheck), подтверждены
воспроизводимым evidence из durable-лога и scratch-артефактов. Расхождения
(а) и (б) аджудицированы как ошибка текста сниппета и баг `/tmp`-раннера
соответственно — по существу критерии закрыты, дефектов кода/SPEC нет.

VERDICT: pass
Defect class: none
