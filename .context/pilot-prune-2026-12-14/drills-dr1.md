# DR1 — Kill drill: pipeline disposable + resume (evidence)

Карточка: PLAN.md:935-965 (E-R2-1/E-R3-3 дословно). Type: exploratory.
Дата (UTC): 2026-12-14. Раннер: /mnt/disk-e/vibecoding/Project-Systems/deus (src/v2/cli.ts).
Модель пина везде: opencode-go/muse-ember-1.1-free.

## Вердикт H4: PASS

Kill -9 посреди шага audit → resume завершён exit 0, kill→resume-exit 48 с (≤15 мин),
succeeded survey не повторён (resume-лог: `[1] survey — already completed`,
sessionID survey pre/post идентичен), модель сессии muse-ember.

## Preflight

Команда (корень deus): `node --import tsx src/v2/cli.ts --smoke --model opencode-go/muse-ember-1.1-free`
Вывод: `smoke: ok` (+ `cost is unknown for opencode-go/muse-ember-1.1-free: no usable reported cost or model price`).
Exit: 0. Drill стартовал.

## Фикстура (вне репозитория, удалена после фиксации)

- `FIXTURE=$(mktemp -d /tmp/dr1-fixture-XXXXXX)` → `/tmp/dr1-fixture-Pxy3c9`
- Содержимое: `README.md`, `src/index.ts` (1 строка), `deus.json` минимальный:
  `{"model":"opencode-go/muse-ember-1.1-free","checks":{"ok":"true"}}` (форма карточки DR2 / config.ts:443).
- `git init -q`, initial commit `932b8fb fixture` (HEAD нужен для worktree раннера).
- Отклонение от карточки: нет. Pipeline audit (pipelines.ts:205-224: survey→audit→synthesize,
  все READ_ONLY_RULES, без gate) config не требует; deus.json оставлен как в карточке,
  checks на audit не запускаются (gate только у change-шагов).

## Запуск / trigger / kill (UTC ISO, драйвер /tmp/dr1-run.sh, удалён после прогона)

Точные команды (cwd процесса = корень deus для резолва tsx; `--cwd` = фикстура):

```bash
setsid node --import tsx src/v2/cli.ts --cwd /tmp/dr1-fixture-Pxy3c9 --pipeline audit \
  --model opencode-go/muse-ember-1.1-free "smoke" > /tmp/dr1-fixture-Pxy3c9/dr1.log 2>&1 &
PGID=$!
```

- `T_LAUNCH_ISSUED=2026-12-14T20:50:13Z`, `PID=1981346`, `ps -o pid,pgid,sid,comm`:
  `1981346 1981346 1981346 node` (setsid-лидер = pgid, fork не потребовался).
- Poll лог (1 с интервал, ≤240 с) на `^\[[0-9]+\] <id> \(<agent>\) \.\.\.` (cli.ts:1021).
  Совпадение — 2-я строка: `[1] survey (plan) ...`, `[2] audit (build) ...`
  (`POLL_END t=2026-12-14T20:50:40Z`, count=2). Kill именно на старте 2-го шага,
  чтобы pre-kill succeeded-множество было непустым.
- Только после совпадения: `RUNID=$(ls -t <fixture>/.deus/runs | head -1)` →
  `run-20261214T205013203Z`; `test -n` + каталог существует — да.
- До kill: `cp <fixture>/.deus/runs/$RUNID/run.json <fixture>/pre-kill-run.json`
  (`PREKILL_CP_OK t=2026-12-14T20:50:40Z`, mtime `2026-12-14 23:50:40.173 +0300` = тот же момент UTC, до kill).
- Группа: `kill -0 -1981346` → exit 0 (перезахват через ps не понадобился).
- `T_KILL_ISSUED=2026-12-14T20:50:40Z`; `kill -9 -1981346` exit 0;
  `wait` вернул 137 (SIGKILL) в тот же момент.

## Resume

```bash
timeout 600 node --import tsx src/v2/cli.ts --cwd /tmp/dr1-fixture-Pxy3c9 --pipeline audit \
  --model opencode-go/muse-ember-1.1-free --resume run-20261214T205013203Z
```

- `T_RESUME_START=2026-12-14T20:50:40Z`
- `T_RESUME_EXIT=2026-12-14T20:51:28Z`, `RESUME_EXIT=0`
- **kill→resume-exit = 48 с** (endpoint запинен карточкой на завершение resume-процесса; ≤15 мин — да).
- Resume-лог: `[1] survey — already completed`, `[2] audit (build) ...` → `ok (31s)`,
  `[3] synthesize (build) ...` → `ok (17s)`, `run succeeded: run-20261214T205013203Z`, `apply: no changes`.

## Сверка succeeded (скрипт python3, два файла — не «по памяти»)

Метод: `json.load(pre-kill-run.json)` vs `json.load(.deus/runs/<RUNID>/run.json)`;
шаг = элемент `steps[]`, succeeded := `status == "succeeded"`, идентичность шага — `stepId`
(поля `state` в файле нет, статус шага лежит в `status`).

- Pre-kill: `status: running`, succeeded = `{survey}` (1 шаг, sessionID `ses_d89ae0763ffe0l8sWji49Qe4IK`).
- Post-resume: `status: succeeded`, succeeded = `{survey, audit, synthesize}`.
- Подмножество: `{survey} ⊆ {survey, audit, synthesize}` — да.
- Повторы: survey не перезапускался — resume-лог `already completed` и sessionID survey
  в post-run.json идентичен pre (`ses_d89ae0763ffe0l8sWji49Qe4IK`); audit/synthesize — новые сессии
  (`ses_d89ad9cfbffeE0HsiG5Q0aqhAl`, `ses_d89ad25c2ffepOKgsPRsRj9T6l`). Пересечение повторённых пусто.

## Модель сессии

`run.json.model` (top-level) pre и post: `opencode-go/muse-ember-1.1-free`;
per-step `model` survey/audit/synthesize — та же. Resume-лог: `model: opencode-go/muse-ember-1.1-free`. CP2-освобождение не понадобилось.

## Чистота

- Фикстура `/tmp/dr1-fixture-Pxy3c9` удалена (`rm -rf`), драйвер `/tmp/dr1-run.sh` удалён.
- Репозиторий deus не тронут: `git status --short` после прогона — только предсуществующие
  `M .context/pilot-prune-2026-12-14/merge-ledger.md`, `M BACKLOG.md`, `?? RESEARCH-CONDUCTOR-OPENCODE.md`.
- Этот файл — единственный новый артефакт (в ignored `.context/`); коммит evidence — оркестратором после отчёта.
