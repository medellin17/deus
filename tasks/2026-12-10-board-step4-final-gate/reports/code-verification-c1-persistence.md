# Верификация C1 — durable persistence baseline (угол sessions.ts)

VERDICT: pass
Defect class: none

Задача: `2026-12-10-board-step4-final-gate`, карточка C1, только угол
durable persistence baseline (`src/v2/sessions.ts` + тесты). Независимый
прогон верификатора; evidence исполнителя не использовалось как доказательство.
SPEC §7 (baseline — источник истины), PLAN C1 шаг «Как?» п.4, находка m2
из `.context/plan-review-report.md` (валидность `baselineGate` для `applyBaseline`).

## Свои прогоны (команда → exit → итог)

| Команда | Exit | Итог |
|---|---|---|
| `npm run typecheck` | 0 | tsc --noEmit чисто |
| `node --import tsx --test src/__tests__/v2/sessions.test.ts` | 0 | 52 pass / 0 fail, включая блок `run baseline` (4 теста) |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | 207 pass / 0 fail |
| `node --import tsx /tmp/opencode/c1-verify/check.ts` (свой скрипт, 36 проверок) | 0 | 36 pass / 0 fail (первый прогон дал 35/1: ошибочное ожидание в самом скрипте — `applyBaseline` корректно маскирует идентичное baseline-падение → `passed`; ожидание исправлено, перепрогон чистый) |
| `node --import tsx /tmp/opencode/c1-verify/quick.ts` (invalid runId) | 0 | `../escape`, `""`, `a/b`, `..` → все `undefined`, без бросков |

Расхождений с evidence исполнителя нет: typecheck 0, sessions 52/52, team 207/207 —
совпало дословно при независимом перепрогоне.

## Карта DoD ↔ evidence

1. **`readRunBaseline` — пара только при непустом `baselineHead` И валидном
   `baselineGate`; битая форма → `undefined` без бросков.**
   Код `src/v2/sessions.ts:729-745`: весь путь в try/catch → `undefined`;
   `baselineHead` обязан быть непустой строкой. Guard `isGateResult`
   (`sessions.ts:706-722`): `status ∈ {passed,failed,skipped}`, `checks` — массив,
   каждая запись: `name: string`, `status ∈ {passed,failed,timedOut}`,
   `output: string`, `durationMs: number`. Сверено с потребителем
   `src/v2/gate.ts` `applyBaseline`: читает `baseline.status` (:251,266),
   `baseline.checks.find(status==="timedOut")` (:255), `item.name` (:285),
   `before.status` (:288,294), `before.output` (:299) — все читаемые поля
   guard покрывает; поля, которые guard не проверяет (`command`, `exitCode`,
   `gate.durationMs`), `applyBaseline` не читает, и определение guard в PLAN C1
   их не требует.
   Свой скрипт: 19 битых форм (m2-форма `{status:"passed"}` без `checks`,
   `checks` не массив/null-объект, null/строка/массив вместо gate, null-запись
   в checks, нестроковые `output`/`name`, неизвестные `status` чека и gate,
   `durationMs` строкой, пустой/нестроковый/отсутствующий head, отсутствующий
   gate, обрезанный JSON, JSON `null`/`[]`, легаси без baseline) — все
   `undefined` без бросков; отсутствующий файл и `run.json`-каталог — тоже
   `undefined` без бросков; валидные gate всех трёх статусов с пустым `checks`
   читаются. Прочитанный baseline реально потреблён `applyBaseline` в скрипте
   без TypeError (идентичное падение маскируется, `baselineStatus:"failed"`).

2. **`writeRunBaseline` — tmp→rename, сохраняет `steps`, отказ на
   pipeline/каталоге до записи.**
   Код `sessions.ts:751-802`: каталог на месте файла отклоняется до записи
   (:762-764, `isDirectory`); pipeline/workDir — та же ошибка
   `belongs to a pipeline run`, что у `recordStepSession` (:774-777);
   запись — `fs.writeFileSync(tmp)` + `fs.renameSync(tmp, file)` (:791-801),
   tmp = `${file}.${pid}.tmp` — тот же паттерн, что у существующей записи.
   Свой скрипт: после записи `steps` целы (2 сессии), `.tmp`-остатков нет,
   повторная запись обновляет baseline и сохраняет `steps`; отказ по
   `pipeline` и по `workDir` в обоих функциях с тем же текстом ошибки, файл
   побайтно неизменён; каталог с внутренним файлом не тронут, tmp не создан.
   Тест исполнителя `refuses to write the run baseline over a pipeline state
   or a directory` также зелён в общем прогоне.

3. **`recordStepSession` не теряет baseline при каждой записи.**
   Код `sessions.ts:840-858`: существующие `baselineHead`/`baselineGate`
   переносятся в новую запись дословно (валидация — на чтении, не на переносе);
   при обрезанном файле baseline сбрасывается вместе с steps (прежняя семантика).
   Запись — тот же read-modify-write с tmp→rename, что и в HEAD: проверено
   `git show HEAD:src/v2/sessions.ts` — locking в существующей записи не было
   и нет, паттерн tmp+rename идентичен, ничего не ослаблено и не добавлено.
   Свой скрипт: baseline пережил 3 записи сессий (включая перезапись той же
   карточки), `resolveTaskSession` по-прежнему находит сессии.

4. **Легаси `run.json` без baseline читается без изменений.**
   Свой скрипт: легаси-файл → `readRunBaseline` = `undefined`;
   `recordStepSession` на легаси добавляет только шаг, полей baseline не
   изобретает. Существующие тесты sessions (52/52) и team (207/207) зелёны
   без правок легаси-сценариев.

5. **Scope: только перенос baseline — единственное новое поведение в sessions.ts.**
   `git diff` по файлу: hunks только импорт `GateResult`, блок
   `isGateResult`/`readRunBaseline`/`writeRunBaseline` и тело
   `recordStepSession` (перенос полей). Сигнатуры и вызывающие стороны
   (`swarm.ts:628`, `team.ts:2353`) не тронуты; продакшн-вызывающих у
   `readRunBaseline`/`writeRunBaseline` пока нет — это ожидаемо для C1
   (контракт+хранение; запуск — C2). Рабочее дерево после моих прогонов не
   изменилось (`git status` тот же, что до верификации).

## Что не удалось проверить и почему

- Живые прогоны команды не запускались — запрещены заданием (C6) и вне угла C1.
- Истинная конкурентная запись двумя процессами: locking не было ни в HEAD, ни
  стало в C1 (одинаковый tmp+rename); гонка писателей — существоующее свойство
  файла, не регрессия C1 и не требование DoD. Fault-injection крэша посреди
  записи не делалась: атомарность подтверждена чтением кода записи
  (`sessions.ts:791-801`, `:861-864`) и отсутствием `.tmp` после успешных записей.
- `baselineHead` из одних пробелов принимается дословно по определению плана
  («непустая строка», `length > 0`) — реализация соответствует плану буквально;
  дефектом не признан.

## Итог

VERDICT: pass
Defect class: none

По углу durable persistence baseline реализация соответствует SPEC §7 и
карточке C1: битый `baselineGate` честно даёт `undefined` (fail-open на
чтении, находка m2 закрыта guard'ом), запись атомарна и отказоустойчива к
pipeline/каталогу, baseline переживает записи сессий, легаси не ломается,
scope не расширен.
