# Evidence: Mission-гейт на реальных change-волнах (2026-12-18)

Задача: `2026-12-18-mission-gate-real-waves` (SPEC §8, CONFIRMED владельцем
2026-12-15; `retro.md` §10). Целевой проект — рабочая копия `satella2`
(`/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`,
setup-коммит `c371c0d`, `.venv` скопирована); реальное изменение — карточка 2
плана 32 (`external_workers` в `satella/config.py`, `config.example.yaml`,
`tests/test_config.py`); один auto-run `run-20261218T202811200Z` с двумя
одобрениями (`v0 → v1 → blocked → v2 → succeeded`), модели —
`opencode-go/subq-savant-1.4-free#max` (план/read-only) и
`opencode-go/beam-contributor#max` (change), обе `#max`.

## Матрица «пункт кирпича → артефакт → факт»

| Пункт | Вердикт | Артефакты | Факт (цитата/значение) |
|---|---|---|---|
| 1. Неодобренная миссия → `waiting`/exit 2 без единой сессии | **PASS** | `phase1.log`, `phase1.exit`, `run-phase1.json`, `sessions-phase1.txt`, `db-schema.txt`, `phase1.md` | `exit 2`; `status: waiting`, `mission.contractVersion: 0`, `planner: null`, `steps: []`; `error: mission gate: unapproved mission "…" (current hash a8e0e7fa); resume with --approve-mission`; в логе нет `[planner]`/step-строк; `session_v2` count по `title LIKE '[deus-v2] run-20261218T202811200Z%'` = **0** (контроль того же шаблона: 2 непустые строки `[deus-v2] smoke`); `mission.approval.json` отсутствовал до и после |
| 2. Resume с `--approve-mission` → `contractVersion ≥ 1` | **PASS** | `phase2b.log`, `phase2b.exit`, `run-phase2-approved.json`, `approval-v1.json`, `sessions-phase2.txt`, `phase2.md` | `approval-v1.json`: `contractVersion: 1`, `hash: a8e0e7fa…981` (= sha256 mission v1), `approvedAt: 2026-12-18T20:29:12.755Z`; `run.json.mission.contractVersion: 1`, тот же hash; `planner`: `status: succeeded`, `sessionID: ses_d7527d346ffefNg6MNx7oIBL9x`, `model: opencode-go/subq-savant-1.4-free#max`; в БД — planner-сессия с тем же id |
| 3. `load_bearing + unverified` блокирует именно первый change-шаг (read-only идут) | **PASS** | `plan.json`/`plan-final.json`, `run-phase2-approved.json`, `phase2b.log`, `sessions-phase2.txt`, `phase2-nochange.*`, `phase3-precheck.*`, `phase3.log`, `run-phase3-final.json`, `phase3.md` | План: `analyze-config-and-tests [analyze, explore]` → `implement-external-workers-config [change, implementer]` → `example-and-config-tests [change]` → `review-changes [analyze, reviewer]`. До правки S1: analyze succeeded (`sessionID: ses_d7521d55affe8eWhHTX172buzK`, `model: …subq…`), затем `status: waiting`, `exit 2`, `error: mission gate: load-bearing assumptions unverified: S1 (checkpoint before_first_change); …`; в `run.json.steps` ровно 1 запись (analyze), записи change-шага нет; в `phase2b.log` нет `[2] implement-external-workers-config`; в БД нет implementer-сессии (только planner + 2 analyze). Повторный флаг без правки тела (`phase2-nochange`): exit 2, тот же `waiting`, сессий `3→3`. После правки S1 → `verified` + evidence (hash `d1db5155…`): resume без флага → `waiting`/exit 2 `mission gate: mismatch …` (`3→3`); resume с `--approve-mission` → `approval-v2` `contractVersion: 2`, `hash: d1db5155…`, change-шаги получили сессии и прошли gate → `succeeded` |
| 4. На каждой сессии запинен `--model`/`--board-model` | **PASS** (с оговоркой: `--board-model` неприменим) | `model-audit.md`, `sessions-phase1/2/3.txt`, `run-phase1/2/3.json`, `phase1.log`, `phase2b.log`, `phase3.log`, `bugfix.md`, `bugfix-live-after.log` | Каждый вызов CLI/резюме содержит явный `--model` (`subq-savant-1.4-free#max` для фаз 1–2/чеков; `beam-contributor#max` для фазы 3 и fresh-чека). `run.json`: `planner.model = subq…#max`, analyze-шаг `model = subq…#max`, change-шаги и review `model = beam…#max`. В БД все **6/6** сессий runId имеют ожидаемую модель: 3× `{"id":"subq-savant-1.4-free","providerID":"opencode-go","variant":"max"}` + 3× `{"id":"beam-contributor","providerID":"opencode-go","variant":"max"}`. Mission v1 — только auto (C12), team/board отклоняют `--mission`, поэтому `--board-model` в этой волне не применяется — зафиксировано явно, не выдаётся за проверенное |
| Реальное изменение + gate | **PASS** | `wave-diff.patch`, `target-log.txt`, `acceptance.md`, `hashes.txt` | `apply: merged deus/run-20261218T202811200Z -> 3a58f67` (HEAD `3a58f673…`), `TARGET` clean; diff `c371c0d..HEAD`: 3 файла, +254 (`satella/config.py` +140, `tests/test_config.py` +97, `config.example.yaml` +17); targeted pytest после merge: **34 passed**, exit 0 (baseline 28 passed); gate обоих change-шагов `passed` (`pytest-config` exit 0); A1–A4 — `acceptance.md` |
| Регрессии deus | **PASS** | `deus-baseline-*.{log,exit}`, `deus-postfix-*.{log,exit}`, `bugfix.md` | До: typecheck 0, `npm test` 1661 pass / 0 fail; после C6: typecheck 0, `npm test` **1662 pass / 0 fail** (67.5 s); V1-пути не изменены (`git diff --stat -- src/orchestrator.ts src/dag src/state src/kb` пуст; проверено в C7) |
| Сборы/чек | **PASS** | этот файл, `bugfix.md`, `phase1/2/3.md`, `plan-review-report-*`, `code-verification-report.md` | см. ниже |

## Что вскрыла волна (C6, исправлено)

1. **Печатная resume-команда теряла явный `--model`** (`phase1.log`,
   `phase2b.log`): auto-пайплайн не писал `modelExplicit` в `run.json`;
   фикс — `RunPipelineOptions.modelExplicit` + persist/adopt в
   `src/v2/pipeline.ts`, проброс из `src/v2/cli.ts`; unit-тест в
   `pipeline.test.ts`; живая перепроверка `bugfix-live-after.*` (`run-20261218T205130389Z`:
   exit 2, `modelExplicit: true`, `resume:` содержит
   `--model 'opencode-go/beam-contributor#max'`, 0 сессий).
2. **Прерванный шаг не записывал `model` в `run.json`**: catch-ветка
   `SessionExecutor.run` возвращала `StepExecution` без `model`; фикс —
   `src/v2/executor.ts`, assertion в `executor.test.ts`.
Инвариант C0 (`invariants/stack.md`) и `src/v2/docs/pipelines.md` обновлены;
`knowledge/bugs.md` — две записи.

## Контрвозражения (что могло бы сделать вывод ложным)

| Возражение | Ответ (наблюдаемо) |
|---|---|
| «Сессий не было» только по `run.json` | Независимый снимок БД OpenCode `session_v2` сразу после фазы 1: **0** строк по runId; контроль того же LIKE-шаблона непустой (2 строки `[deus-v2] smoke`) — `sessions-phase1.txt`, `db-schema.txt`. Снимок сделан до любых resume (заголовок файла, время 20:28:30Z) |
| Блокер сработал до analyze, а не на change | `plan` явно: шаг 1 `analyze`, шаг 2 `change`; `run-phase2-approved.json.steps` = ровно 1 succeeded analyze с sessionID; planner succeeded; в БД есть analyze-сессии, implementer-сессий нет; в логе есть `[1]`, нет `[2]` |
| Change-сессия создалась, но не записалась в `run.json` | Два независимых источника: лог без step-start строки change-шага + БД без сессии implementer/change; к тому же `error` = именно блокер `load-bearing assumptions unverified: S1` (код возвращает `waiting` до `options.onProgress({type:"step-start"})`, `src/v2/pipeline.ts:900-912`) |
| Флаг одобрения сам снимает блокер | `phase2-nochange`: тот же `--approve-mission` без правки тела → exit 2, тот же `waiting`, `steps.length: 1`, сессий `3→3` |
| Approval v1 «перетёк» на изменённое тело | Precheck без флага после правки S1: `waiting`, exit 2, `error: mission gate: mismatch … (binding hash a8e0e7fa, approval hash a8e0e7fa, current hash d1db5155)`, сессий `3→3`; только resume с флагом выпустил approval v2 `contractVersion: 2` |
| Модель запинена только на уровне прогона, сессии могли уйти на другие | `model-audit.md`: per-session `model` в БД (JSON provider/model/variant) совпадает с пином вызова для всех 6 сессий; per-step `model` в `run.json`; `planner.model` остался `subq` после v2; каждый CLI-вызов в логе/командах содержит `--model` |
| Gate проверял не тот код / не реальные проверки | `deus.json` в `TARGET` до старта: `checks.pytest-config` = реальный `pytest -q tests/test_config.py tests/test_index_completeness.py` из worktree через `TARGET/.venv` (`prep.md`, `worktree-venv-probe.txt`: 28 passed); gate change-шагов `passed`; после merge проверка в `TARGET` — 34 passed (`target-log.txt`); diff `c371c0d..HEAD` — реальные 3 файла |
| Это disposable-фикстура `/tmp` | `TARGET` — клон реального `satella2` в `/mnt/disk-e/vibecoding/work/...` (вне `/tmp`), `.venv` локальная, реальные тесты/дифф/merge; оригинал `Project-Systems/satella2` не тронут |
| `--board-model` не проверен | Зафиксировано явно: mission v1 auto-only (C12); team/board отклоняют `--mission`; `--board-model` — флаг `--board-task add`, в этой волне неприменим; пин auto — `--model` |
| Баг-фиксы сделаны после волны — меняют доказательство? | Гейт-логика волны не менялась (фиксы — persist `modelExplicit` для печатной команды и запись `model` у failed-шага); все mission/pipeline/cli-mission тесты зелёные; живой fresh-прогон после фикса подтвердил `waiting`/exit 2/0 сессий и `--model` в resume-команде (`bugfix-live-after.*`) |

## Ограничения

- Один ран, модели разные по фазам (решение владельца): `run.json.model`
  меняется на resume v2, `planner.model` и analyze-шаг сохраняют `subq`.
- Первая попытка фазы 2 прервана пользователем (SIGTERM) — не вердикт гейта;
  retry analyze учтён в БД (6 сессий вместо 5; прерванная — тоже `subq #max`).
- `cost: unknown` у обеих free-моделей; `maxCost` не задан намеренно.
- `--board-model`/team-путь миссии v1 не охватывает — вне скоупа по C12.
- Наблюдение `baseline: skipped` в финальном статусе: baseline снимался перед
  первым gated шагом (см. `run.json` шаги); проверки при этом строгие.
- Санитизация evidence: тестовый dummy `_BOT_TOKEN` из `tests/test_config.py`
  (не живой секрет), попавший в команды агента в `phase3.log` и
  `run-phase3-final.json`, заменён в копиях EVID на
  `<dummy-bot-token-from-tests-test_config-py>`; живых секретов в EVID нет
  (скан `grep -rInE '(api[_-]?key|token|secret|password|sk-…|oc_sk_)'`
  просмотрен: только имена переменных/слово «token» в текстах протокола и
  сам dummy уже замаскирован).

## Воспроизведение (кратко)

См. команды в `phase1.md`, `phase2.md`, `phase3.md`, `bugfix.md`.
Ориентиры: `REPO=/mnt/disk-e/vibecoding/Project-Systems/deus`,
`TARGET=/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`,
`MREL=.deus/missions/mission-satella-external-workers-2026-12-18/mission.json`,
`TASK=$(cat "$EVID/task.txt")`.
