# C6 — Фиксы V2, вскрытые реальной волной

Волна вскрыла два дефекта в V2; оба исправлены по корневой причине, с unit-тестами
на fake executor/клиенте, без изменения семантики гейта и без V1.

## Баг A — печатная resume-команда миссионного `waiting` теряла явный `--model`

- **Симптом (факт из живых логов, не догадка):**
  - `phase1.log` (2026-12-18T20:28:11Z): запуск с `--model
    opencode-go/subq-savant-1.4-free#max` → `waiting`, exit 2; строка `resume:`
    **без `--model`**; в `run-phase1.json` нет `modelExplicit`.
  - `phase2b.log` (20:38:20Z): то же — `resume:` без `--model`.
  - При этом `run.json.model`, `planner.model`, `steps[].model` пин сохраняли;
    ручные resume шли с явным `--model`, поэтому гейт этим не ломался — но
    напечатанная оператору команда теряла пин (при resume без флага модель
    держится только fallback'ом `state.model` и может проиграть frontmatter
    агента).
- **Корневая причина:** `RunPipelineOptions` не имел `modelExplicit`;
  `runPipeline` не писал `modelExplicit` в fresh `RunState` и не выставлял его
  при resume с явным флагом; `missionResumeCommand` (`src/v2/cli.ts:1157-1164`)
  добавляет `--model` только при `state.modelExplicit`. (Ср. stack, где флаг
  сохранялся.)
- **Фикс (V2):**
  - `src/v2/pipeline.ts`: `RunPipelineOptions.modelExplicit?: boolean`; fresh
    state пишет `modelExplicit: true` только при явном флаге; на resume с
    `modelExplicit: true` поле выставляется (legacy-чекпоинт без поля
    усыновляет флаг; resume без флага сохраняет ранее записанный).
  - `src/v2/cli.ts`: передача `modelExplicit` в `runPipeline`.
- **Тест:** `src/__tests__/v2/pipeline.test.ts` — «persists an explicit model pin
  and renders it in the mission resume command»: fresh run с `modelExplicit:
  true` → поле в `run.json`; `missionResumeCommand` содержит `--model '<pin>'`;
  resume без флага сохраняет пин; legacy-состояние без поля усыновляет флаг и
  новый пин. Существующий `cli-mission.test.ts` (resume-команда с `--model`)
  остаётся зелёным.
- **Живая перепроверка после фикса:** свежий auto-запуск в `TARGET`
  (`bugfix-live-after.log`, `bugfix-live-after.run.json`,
  `bugfix-live-after.exit`, `run-20261218T205130389Z`):
  - команда (cwd `REPO`, после применения фикса):
    `timeout 120 node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto --no-worktree --mission .deus/missions/mission-satella-external-workers-2026-12-18/mission.json --model 'opencode-go/beam-contributor#max' "$(cat $EVID/task.txt)"`;
  - предусловие: тело миссии v2 (`sha256 d1db5155…6aa7`) с S1 `verified`;
    `mission.approval.json` v2 (`d1db5155…`) на диске уже существует, но у
    **свежего** прогона нет binding в `run.json`, поэтому гейт по правилу
    «fresh run без binding → `waiting`, reason `unapproved`» честно вернул
    exit 2 / `waiting` (`contractVersion: 0`, `hash: d1db5155…`,
    `error: mission gate: unapproved mission "…" (current hash d1db5155);
    resume with --approve-mission`);
  - результат: `modelExplicit: true`, `model:
    "opencode-go/beam-contributor#max"`, `resume:`-команда содержит
    `--model 'opencode-go/beam-contributor#max'` (grep: 1), сессий в БД — `0`
    (гейт по-прежнему не создаёт сессий до approval).

## Баг B — прерванный/упавший шаг не записывал `model` в `run.json`

- **Симптом (факт):** в фазе 2 после SIGTERM запись `steps[0]` в `run.json`
  (`analyze-config-and-tests`, `status: "failed"`, `sessionID:
  ses_d75269380ffeWpH9MLHFvaLoef`) не содержала `model`; модель сессии
  (`opencode-go/subq-savant-1.4-free#max`) читалась только из БД OpenCode.
  Это ломало инвариант C0 «Every real StepExecution records the actual model
  used» для interrupted/failed попыток (DR2 фиксировал то же наблюдение).
- **Корневая причина:** catch-ветка `SessionExecutor.run`
  (`src/v2/executor.ts:509-530`) возвращала `StepExecution` без поля `model`,
  тогда как успешная ветка его пишет; `model` уже вычислен выше в методе.
- **Фикс (V2):** в catch-результат добавлено `model`.
- **Тест:** `src/__tests__/v2/executor.test.ts` — тест «interrupts and removes
  the session when the step throws» теперь проверяет `result.model ===
  "test/model"`.

## Документы и инварианты

- `invariants/stack.md` C0: правило про persist `modelExplicit` и печатную
  resume-команду; правило про запись `model` у failed/interrupted
  `StepExecution`; оба с `Why` и `Check` (новые тесты/существующие).
- `src/v2/docs/pipelines.md`: Resume и раздел миссии — явный `--model`
  сохраняется в checkpoint и попадает в напечатанную resume-команду.
- `knowledge/bugs.md`: две записи (симптом → причина → фикс → тест).

## Проверка

- `npm run typecheck` — exit 0 (`deus-postfix-typecheck.log/.exit`).
- `npm test` — **1662 pass / 0 fail** (67.5 s; `deus-postfix-test.log/.exit`;
  было 1661 до нового теста, +1 интеграционный тест; assertion в executor-тесте
  добавлен в существующий тест).
- Гейт-семантика не менялась: все mission/pipeline/cli-mission тесты зелёные;
  основной прогон волны (`run-20261218T202811200Z`) выполнен до фиксов на
  неизменённой логике гейта; живая перепроверка после фикса — выше (0 сессий,
  `modelExplicit: true`, `--model` в resume-команде).
