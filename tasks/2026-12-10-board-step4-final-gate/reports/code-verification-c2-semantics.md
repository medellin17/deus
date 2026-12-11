# Code Verification — C2 (2026-12-10-board-step4-final-gate), угол «рантайм-семантика вердикта и baseline»

VERDICT: pass
Defect class: none

Рабочий каталог: `/mnt/disk-e/vibecoding/Project-Systems/deus`. Изменения не закоммичены
(`git status` до и после верификации идентичен: M team.ts/sessions.ts/team-state.ts + 3 теста,
?? PLAN.md/SPEC.md/final-gate.ts). Код/SPEC/PLAN не правились; все пробники и мутации — только
в `/tmp/opencode/c2-semantics/` (мутации — в копии дерева `mutant/` с симлинком на node_modules).

## Таблица проверок (свои прогоны, не evidence исполнителя)

| Команда | Exit | Число / хвост |
|---|---|---|
| `node --import tsx /tmp/opencode/c2-semantics/exit-and-baseline-probe.ts` | 0 | `C2_SEMANTICS_PROBE_OK` (своя exit-таблица, decision, resume-гипотеза, abort-линк, crash-shape) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx --test --test-name-pattern "final gate" src/__tests__/v2/team.test.ts` | 0 | tests 12, pass 12, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 218, pass 218, fail 0, duration ~36.8s |
| `node --import tsx --test src/__tests__/v2/sessions.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | tests 90, pass 90, fail 0 |
| Мутант A (копия): resume перезаписывает baseline пересчитанным → тест `reruns the final gate on resume…` | 1 (ожидаемо) | `AssertionError: 'skipped' == 'failed'` — ровно как заявлял исполнитель |
| Собственная проба в копии: abort во время финального гейта (`SIGUSR1`→`controller.abort()` внутри armed-проверки) | 0 | 1/1 pass: `skipped`/`run interrupted`, exit 2 |
| Мутант B (копия): ветка `gate.aborted` отключена (`if(false)`) → та же проба | 1 (ожидаемо) | `AssertionError: 'failed' == 'skipped'` — ветка необходима и срабатывает именно она |

Расхождений с evidence исполнителя нет: 12/12, 218/218, typecheck 0 и мутационный эффект
resume-теста (`'skipped' == 'failed'`) воспроизведены независимо и совпали.

## Карта DoD ↔ evidence

1. **Ветки выхода.** Собственная проба по `teamExitCode` (не чтение кода): `failed` → 1 первой
   строкой при errors=1, costCapped, review/blocked/waiting; `passed` → прежние правила
   (clean 0, review 2, errors 1, cost 1); `skipped`/`head unchanged` → прежние правила
   (clean 0, review 2, interrupted-task 2, errors/cost 1); каждый из прочих skipped-reason
   (`no run baseline`, `run interrupted`, `head unreadable`, `head moved during gate`) →
   2 при чистом прогоне (включая merged=0), но 1 при errors=1 и при costCapped (errors/cost
   раньше). Порядок decision подтверждён пробой на конфликтных входах: no-baseline >
   aborted > no-head > unchanged. Код: `team.ts:189,194`, `final-gate.ts:34-37`.

2. **Resume берёт исходный baseline из run.json.** Путь кода: `team.ts:2975-2976` —
   `runBaseline = resume ? readRunBaseline(...) : undefined`; запись только при
   `resume !== true` (`team.ts:2994`), финальный гейт судит по `runBaseline`
   (`team.ts:3587,3597`), не по `baselineBox`. Мутант A в копии (условие записи снято →
   resume перезаписывает runBaseline пересчитанным на старте) ломает тест ровно как
   `'skipped' == 'failed'` (пересчитанный baselineHead == текущий HEAD → `head unchanged`).
   Дополнительно чистой пробой показано, что альтернативная мутация (пересчитанный красный
   `baselineGate` при старом head) дала бы `passed` через `applyBaseline` — тоже не `failed`.
   Пересчёт для финального гейта на resume дал бы другую ветку в обоих вариантах. ✔

3. **Снимки HEAD.** Старт: `team.ts:2985` `revParse(prepared.workDir,"HEAD") ?? prepared.baseCommit`
   внутри try до `runGate` (2986) и до `removeWorkdir` в finally (3005). Тест
   `runs the final gate on a changed HEAD` (мой прогон зелёный) ассертит
   `baselineHead === HEAD до прогона`. Выход: снимок `headAtExit` (3574) →
   `decision.head`; после гейта перечитано `headAfter` (3588); несовпадение →
   `skipped`/`head moved during gate` + `warn:` в onProgress (3591-3595). Тест
   `treats a HEAD moved during the final gate as unverified` зелёный в моём прогоне.
   Примечание (не дефект): `headMovedDuringGate(snapshot, undefined) === false` — принятая
   семантика C1-хелпера, предписанная планом; вердикт при этом — по снимку, на котором гейт шёл.

4. **Abort.** После мержа (до гейта): decision-ветка → `skipped`/`run interrupted`, exit 2
   (тест `skips the final gate when the run is interrupted`, мой прогон зелёный). Во время
   гейта: собственной пробой в копии дерева (armed-проверка финального гейта поднимает
   `SIGUSR1` родительскому процессу → `controller.abort()` уже внутри гейта) получено
   `skipped`/`run interrupted`/exit 2, не `failed`; мутант B (ветка `gate.aborted` убрана)
   превращает результат в `failed` — ветка реально срабатывает и необходима
   (`team.ts:3589-3590`, приоритет над `verdictOf` и над headMoved). В репозитории отдельного
   теста на abort именно во время гейта нет (план его не требова) — покрытие закрыто пробой
   верификатора; поведение подтверждено.

5. **Краш гейта → failed с синтетикой.** `team.ts:3603-3610`: `GateResult{status:"failed",
   checks:[], durationMs:0, error:"final gate crashed: …"}`, вердикт `failed`,
   `failedChecks:[]`. Тест `fails the final gate when the gate crashes` зелёный в моём прогоне.
   **Отклонение `-2` признано достижимым и корректным:** план в скобках предполагал, что
   сессия индекс не съедает и финальный гейт получит scratch `-1`, но `executor.run`
   потребляет `deps.count.value++` (`team.ts:2344`): сессия = 0, пост-мерж гейт = 1
   (`gateAtHead`, `team.ts:1063`), финальный = 2. Эмпирически: тест с занятым именем
   `scratch-<short>-2` падает именно в финальном гейте (`final gate crashed`, merged=1) —
   было бы `passed`, будь индекс другим. Не дефект кода; неточна только скобка плана,
   комментарий в тесте точен.

6. **I4: пост-мерж путь не изменён.** `git diff -U0 -- src/v2/team.ts`: ханки только на
   строках импорта (50,70), `teamExitCode` (189,193), поле результата (229), старте baseline
   (2970,2983,2994) и выходе (3571,3630). В диффе нет `completeExternalTask`
   (grep по диффу — пусто), `gateAtHead` не тронут, `baselineBox` упомянут только в
   комментариях; вызов `gateAtHead(deps, input.baseline)` в `completeExternalTask:1174`
   прежний. Полный suite 218/218 (включая существующие post-merge тесты) зелёный.

7. **Сбой записи baseline на старте.** `team.ts:2995-3002`: `runBaseline` присваивается
   **до** try; catch делает только `onProgress("warn: cannot record the run baseline: …")`,
   без rethrow — прогон не падает, финальный гейт текущего выхода судит по baseline в памяти.
   Примитив `writeRunBaseline` бросает на каталоге/`pipeline`-файле без частичной записи
   (тесты `sessions.test.ts`, мой прогон: 90/90 вместе с `cli-team.test.ts`). Run-level
   инъекция сбоя записи живьём не делалась: как зафиксировано в плане (N2, раунд 2 ревью),
   она ломает bootstrap `team.json` до первой сессии; fail-open подтверждён порядком
   присваивания/catch по коду + тестом примитива.

Scope C2 чист: в диффе `team.ts` нет записи отчёта, stdout-строки (`cli.ts` не тронут),
маркера в `team.json`/`persistRun`-изменений и заметок (C3/C4) — grep по диффу пуст,
`persistRun` вызов прежний (`team.ts:3633`).

## Что не удалось проверить и почему

- Живые прогоны команды — не запускались по заданию (C6).
- Run-level инъекция сбоя записи baseline (DoD7) — сознательно принятое планом ограничение
  (см. п.7); заменено чтением пути кода + тестом примитива `writeRunBaseline`.
- Abort во время гейта в самом репозитории тестом не покрыт — закрыт собственной пробой
  верификатора в копии (п.4); рекомендуется (не блокер C2) перенести пробу в
  `team.test.ts` при C5/C6.
