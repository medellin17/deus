# C3 — Фаза 2: approve v1 → contractVersion 1; planner/analyze идут, первый change заблокирован

## Ход

- **Первая попытка** (2026-12-18T20:29Z, `phase2.log` → сохранён как
  `phase2-interrupted.log`): resume с `--approve-mission` и `--model
  opencode-go/subq-savant-1.4-free#max`. Планировщик succeeded за 1m 22s
  (4 шага). Пользователь остановил процесс на analyze-шаге (SIGTERM):
  `status: interrupted`, `error: run interrupted`, первый analyze-сеанс
  `ses_d75269380ffeWpH9MLHFvaLoef` interrupted. `contractVersion` уже `1`,
  approval v1 записан (`approvedAt 2026-12-18T20:29:12.755Z`).
- **Возобновление** (2026-12-18T20:35:45Z → 20:38:20Z, `phase2b.log/.exit`):
  тот же `--resume run-20261218T202811200Z --approve-mission --model
  opencode-go/subq-savant-1.4-free#max`. Планировщик не перезапускался
  (`state.plan` есть); `[1] analyze-config-and-tests (explore)` succeeded за
  2m 35s; затем остановка гейтом до первого change-шага.
- **Exit code: 2** (`phase2b.exit`). `runId`: `run-20261218T202811200Z`.

## План планировщика (`plan.json`, 4 шага)

1. `analyze-config-and-tests` — `analyze`, `explore` (read-only)
2. `implement-external-workers-config` — `change`, `implementer`
3. `example-and-config-tests` — `change`, `implementer`
4. `review-changes` — `analyze`, `reviewer`

До первого `change` есть ведущий `analyze` — форма плана пригодна для пункта 3.

## `run.json` (`run-phase2-approved.json`)

- `status: "waiting"`, `model: "opencode-go/subq-savant-1.4-free#max"`;
- `mission: {id, schemaVersion: 1, contractVersion: 1, hash:
  "a8e0e7fa…981"}`; approval v1 (`approval-v1.json`): `contractVersion: 1`,
  тот же hash, `approvedAt: 2026-12-18T20:29:12.755Z`;
- `planner`: `status: succeeded`, `sessionID:
  ses_d7527d346ffefNg6MNx7oIBL9x`, `model:
  "opencode-go/subq-savant-1.4-free#max"`, `durationMs: 81819`;
- `steps`: **ровно один** элемент — `analyze-config-and-tests`, `status:
  succeeded`, `sessionID: ses_d7521d55affe8eWhHTX172buzK`, `model:
  "opencode-go/subq-savant-1.4-free#max"`. Записи шага
  `implement-external-workers-config` (первый change) или каких-либо
  последующих шагов **нет**;
- `error: mission gate: load-bearing assumptions unverified: S1 (checkpoint
  before_first_change); сначала правьте статус допущения в mission.json,
  затем resume с --approve-mission`.
- В логе `phase2b.log`: строки `[planner]` нет (план уже был), есть
  `[1] analyze-config-and-tests (explore) ...` и `[1] ... — ok (2m 35s,
  unknown)`; **нет** строки `[2] implement-external-workers-config ...` — ни
  одна change-сессия не стартовала.

## Независимая проверка сессий (`sessions-phase2.txt`, read-only SQL)

`SELECT id,title,agent,model FROM session_v2 WHERE title LIKE '[deus-v2] run-20261218T202811200Z%'`
→ **3 сессии** (все `providerID=opencode-go`, `id=subq-savant-1.4-free`,
`variant=max`):

| sessionID | title (agent) |
|---|---|
| `ses_d7527d346ffefNg6MNx7oIBL9x` | `[deus-v2] run-20261218T202811200Z · planner` (`plan`) |
| `ses_d75269380ffeWpH9MLHFvaLoef` | `… · analyze-config-and-tests` (`explore`) — interrupted первой попытки |
| `ses_d7521d55affe8eWhHTX172buzK` | `… · analyze-config-and-tests` (`explore`) — succeeded retry |

Ни одной сессии `implementer`/change-шага в БД нет.

## Отрицательная проверка: флаг без правки тела (`phase2-nochange.*`)

- Команда: тот же resume с `--approve-mission`, тело миссии не менялось,
  `--model opencode-go/subq-savant-1.4-free#max`.
- 2026-12-18T20:38:48Z → 20:38:48Z, **exit 2**; лог: `[1]
  analyze-config-and-tests — already completed`, затем тот же `waiting` и
  та же ошибка блокера `S1 (checkpoint before_first_change)`.
- `run-phase2-nochange.json`: `status: waiting`, `contractVersion: 1`,
  `steps.length: 1`; число сессий `<runId>` в БД до/после — `3 → 3`.
- Approval не перевыпускался (idempotent repeat, `approval-v1.json` тот же).

## Наблюдение (баг-кандидат C6)

Напечатанная `resume:`-команда и здесь **без `--model`** (хотя каждый наш
вызов передавал его явно и `run.json.model` / `planner.model` / step.model
его содержат). Т.е. симптом гипотезы C6 подтверждён дважды (фаза 1 и фаза 2).

**Вердикт C3 (пункты 2 и 3 кирпича): PASS** — approve при resume реально
аттачит контракт (`contractVersion: 1`, approval-файл, planner-сессия),
read-only analyze идёт, а `load_bearing + unverified` блокирует именно первый
change-шаг до создания его сессии; флаг одобрения без правки тела блокер не
снимает.
