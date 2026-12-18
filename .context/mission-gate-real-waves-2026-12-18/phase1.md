# C2 — Фаза 1: неодобренная миссия → waiting / exit 2 без сессий

- Время запуска/окончания (UTC): `2026-12-18T20:28:11Z` → `2026-12-18T20:28:11Z` (мгновенно; локально +03 23:28:11).
- Команда (cwd = `REPO=/mnt/disk-e/vibecoding/Project-Systems/deus`):

  ```bash
  node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto \
    --mission .deus/missions/mission-satella-external-workers-2026-12-18/mission.json \
    --model 'opencode-go/subq-savant-1.4-free#max' "$(cat $EVID/task.txt)"
  ```

- `TARGET=/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`,
  setup HEAD `c371c0d` (`deus.json` checks, `.venv` локальная).
- **Exit code: 2** (`phase1.exit`). `runId`: `run-20261218T202811200Z`
  (артефакты `TARGET/.deus/runs/run-20261218T202811200Z/`).
- `run.json` (`run-phase1.json`):
  - `status: "waiting"`;
  - `mission: {id: "mission-satella-external-workers-2026-12-18",
    schemaVersion: 1, contractVersion: 0, hash:
    "a8e0e7fa5f3cf63217c859c0e4ae1d5e28565a9040ce66c32855771afabbe981"}` —
    совпадает с `sha256(mission-v1.json)` и `mission-v1.sha256`;
  - `model: "opencode-go/subq-savant-1.4-free#max"`;
  - `planner: null`, `steps: []` (ни одного `sessionID` в `run.json` нет);
  - `error: mission gate: unapproved mission "mission-satella-external-workers-2026-12-18" (current hash a8e0e7fa); resume with --approve-mission`.
- Лог `phase1.log`: нет строк `[planner]` и нет step-строк (`^\[[0-9]+\] `) —
  ни одна сессия не стартовала; `mission.approval.json` отсутствует (проверено
  до и после запуска).
- **Независимая серверная проверка** (`sessions-phase1.txt`, снимок сразу после
  выхода, до любых resume; read-only `file:$HOME/.local/share/opencode/opencode.db?mode=ro`):
  - `SELECT COUNT(*) FROM session_v2 WHERE title LIKE '[deus-v2] run-20261218T202811200Z%'` → **0**;
  - контроль того же LIKE-шаблона: в таблице есть `[deus-v2] %` сессии (2
    последних строки в `sessions-phase1.txt`), т.е. нулевой результат — не
    сломанный шаблон; схема таблицы сохранена в `db-schema.txt`
    (`session_v2(id,title,agent,model,...)`; `model` — JSON `{id,providerID,variant}`).
- **Наблюдение (баг-кандидат C6, живой симптом):** в `phase1.log` напечатанная
  `resume:`-команда **не содержит `--model`**, хотя запуск был с явным
  `--model`; `run.json` не содержит `modelExplicit`. Т.е. гипотеза C6 из PLAN
  подтверждена живым логом: auto-пайплайн не сохраняет `modelExplicit`, и
  печатная resume-команда теряет пин модели. На саму фазу 1/гейт не влияет
  (ручной resume делаем с явным `--model`); подлежит фиксу в C6.

**Вердикт C2 (пункт 1 кирпича): PASS** — неодобренная миссия остановлена на
`waiting`/exit 2 без единой сессии (0 сессий по `run.json`, логу и БД OpenCode).
