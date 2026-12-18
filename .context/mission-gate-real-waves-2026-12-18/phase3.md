# C4 — Фаза 3: S1 verified → approve v2 → реальный change, gate и apply

## Предусловие: S1 verified

- По результату analyze-шага (`step-00-analyze-config-and-tests.md`) и коду клона:
  `satella/config.py:844-858` (`SubagentSpec(extra="forbid", frozen=True)`),
  `:1044-1083` (`_normalise_subagent_names`), `:991-1011` (`AppConfig(extra="ignore")`,
  `subagents`), `:1085-1115` (`_validate_subagent_tree`), `:1168-1284`
  (`load_config`), `tests/test_config.py:258-270` (`_load_subagents`).
- `mission-v2.json`: S1 `status: "verified"`, `evidence` = `analyze-config-and-tests
  (explore, ses_d7521d55affe8eWhHTX172buzK; step-00-analyze-config-and-tests.md): …`
  (428 символов). Валидатор `loadMissionContract` — ok, hash
  `d1db515533c16a53678348dd1baf6e7e512589a5107a3c16594ac634e7ac6aa7`
  (`mission-v2.sha256`), отличается от v1 `a8e0e7fa…981`.

## Precheck без флага на изменённом теле (`phase3-precheck.*`)

- Время: `2026-12-18T20:39:0xZ`, **exit 2**, сессий в БД до/после `3 → 3`.
- `run-phase3-precheck.json`: `status: "waiting"`, `contractVersion: 1`,
  `steps.length: 1`, `error: mission gate: mismatch for mission
  "mission-satella-external-workers-2026-12-18" (binding hash a8e0e7fa, approval
  hash a8e0e7fa, current hash d1db5155); resume with --approve-mission`.
- Approval v1 (`hash a8e0e7fa…`) не действует на новое тело — ожидаемо.

## Resume v2 (`phase3.log`, `phase3.exit`, `run-phase3-final.json`)

- Время: `2026-12-18T20:39:46Z` → `2026-12-18T20:49:20Z` (≈9m 34s); команда:
  `node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto --mission
  "$MREL" --model 'opencode-go/beam-contributor#max' "$TASK" --resume
  run-20261218T202811200Z --approve-mission`; **exit code: 0**.
- `approval-v2.json`: `contractVersion: 2`, `hash: d1db5155…` (= sha256
  `mission-v2.json`), `approvedAt: 2026-12-18T20:39:47.012Z`.
- `run-phase3-final.json`: `status: "succeeded"`, `model:
  "opencode-go/beam-contributor#max"`, `mission: {contractVersion: 2, hash:
  d1db5155…}`. Планировщик не перезапускался (`state.plan` был):
  `planner.model: "opencode-go/subq-savant-1.4-free#max"` (сессия
  `ses_d7527d346ffefNg6MNx7oIBL9x`) — пин фазы 1–2 сохранён.
- Шаги (все `attempt: 1`, все `succeeded`; change-шаги с `gate: passed`,
  check `pytest-config` exit 0):

  | # | stepId | agent | mode | model | sessionID | duration | gate |
  |---|---|---|---|---|---|---|---|
  | 0 | `analyze-config-and-tests` | explore | analyze | `opencode-go/subq-savant-1.4-free#max` | `ses_d7521d55affe8eWhHTX172buzK` | 2m 35s | — |
  | 1 | `implement-external-workers-config` | implementer | change | `opencode-go/beam-contributor#max` | `ses_d751e25a3ffekzZOcUXsJWAWXy` | 5m 22s | passed |
  | 2 | `example-and-config-tests` | implementer | change | `opencode-go/beam-contributor#max` | `ses_d75193b74ffeWCYJMpVMo8g40n` | 1m 48s | passed |
  | 3 | `review-changes` | reviewer | analyze | `opencode-go/beam-contributor#max` | `ses_d751794f9ffePBCgnk62kltlAn` | 2m 23s | — |

- Лог: `[2] implement-external-workers-config — checks passed` (0s),
  `ok (5m 22s, unknown)`; `[3] example-and-config-tests — checks passed`,
  `ok (1m 48s, unknown)`; `[4] review-changes — ok (2m 23s, unknown)`;
  `run succeeded`, `applying changes...`, `apply: merged
  deus/run-20261218T202811200Z -> 3a58f67`.
- Apply: `{status: "merged", branch: "deus/run-20261218T202811200Z", commit:
  "3a58f67", mergeCommand: "git -C \"$TARGET\" merge --no-ff
  deus/run-20261218T202811200Z"}`; полный HEAD `3a58f673518504153741a254d5c9ed0fbacdf059`
  (родитель change-коммит `8d143b3`).

## Сессии OpenCode (`sessions-phase3.txt`, read-only SQL)

`6` строк с title `[deus-v2] run-20261218T202811200Z …`: 3 `opencode-go /
subq-savant-1.4-free / max` (planner, analyze×2 — вторая успешная; первая
прервана пользователем) и 3 `opencode-go / beam-contributor / max`
(implementer×2, reviewer). Ни одной сессии вне этих пинов нет.

## Diff и проверки (`wave-diff.patch`, `target-log.txt`)

- `git diff c371c0d..HEAD` (`wave-diff.patch`, sha256 `6bfd29cf…`):
  3 файла, `+254` строк — `satella/config.py` (+140: `ExternalWorkerSpec` с
  валидаторами `agent/workdir/binary/description`, поле
  `AppConfig.external_workers`, `_normalise_external_worker_names`,
  `_validate_external_workers_disjoint`), `tests/test_config.py` (+97:
  `_load_external_workers` + тесты валидной загрузки/дефолтов, неизвестного
  ключа, пересечений с `subagents` и built-in, относительного `workdir`, имени
  с пробелом, отсутствия секции), `config.example.yaml` (+17: закомментированный
  пример `orchestrator`/`postwriter` после `tasks` с комментарием о рестарте).
- `TARGET` после merge чист (`git status --short` пуст), оригинальный
  `Project-Systems/satella2` не изменён (только его нативные untracked
  `plans/31`, `plans/32`).
- `target-log.txt`: targeted check из `TARGET` после merge — **34 passed**
  (было 28 на baseline; +6 новых тестов), exit 0.

## Заметки (не дефекты гейта)

- В логе шагов 2–3 видны `permission allow` на shell-команды и один
  `permission deny: external_directory …/*` (read-only попытки агентов выйти за
  worktree) — на суть изменения/гейт не повлияло, gate прошёл по checks.
- Модель сигнализировала `cost is unknown` для обеих моделей — как и в DR2,
  ожидаемо; `maxCost` не задан.
- На старте фазы 3 `baseline` ещё не был снят в `run.json` (`baseline: skipped`,
  предупреждение «checks are strict»); перед первым gated change-шагом baseline
  был снят и проверки прошли зелёными (в run.json gate passed).

**Вердикт C4 (пункты 2, 3, 4 + реальный change): PASS** — правка S1/переодобрение
подняли `contractVersion` до 2; change-шаги получили сессии на
`beam-contributor#max`, прошли реальный gate, волна succeeded и смержена в
клон (`3a58f67`); diff покрывает карточку 2 и зелёный (34 passed).
