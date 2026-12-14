# Пилот `--prune` — drills DR1–DR3 (evidence)

> Пилот: `pilot/prune-2026-12-14`. Дата: 2026-12-14.
> Примечание: собран из `drills-dr{1,2,3}.md` дословно разделами DR1/DR2/DR3;
> содержимое файлов без их собственных первых заголовков при дубле — остальное дословно.

## DR1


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

## DR2


> Карточка: `PLAN.md` DR2 (Type: exploratory; зависимости I7, CP3, CP2, CP1).
> Исполнитель: субагент `implementer` (opencode-go/muse-ember-1.1-free), свежая сессия.
> Дата: 2026-12-14 (локальное время +03:00). Общий бюджет drill ≤20 мин — уложились
> (preflight start 23:50:59 → конец (г) 23:53:50, ≈2 мин 51 с).
> Репозиторий deus и пилотная миссия не тронуты: все прогоны — на disposable-копиях
> в `/tmp/opencode/dr2-20261214/` (удалены после фиксации выводов, см. «Откат»).

## Среда и фикстуры

- Repo deus: `/mnt/disk-e/vibecoding/Project-Systems/deus/` (cwd каждого процесса — repo).
- Источник миссии: `.context/pilot-prune-2026-12-14/mission.json` (id `mission-pilot-prune-2026-12-14`;
  S1–S3 verified после CP1, workspace расширен CP3 — копировалась ТЕКУЩАЯ версия).
- **fixA (verified):** `/tmp/opencode/dr2-20261214/fixA/` — копия миссии как есть
  (`diff` с пилотной пуст, байт-в-байт) в `.deus/missions/mission-pilot-prune-2026-12-14/mission.json`.
- **fixB (unverified):** `/tmp/opencode/dr2-20261214/fixB/` — та же копия, но S1:
  `status: unverified`, `load_bearing: true`, `evidence: null` (S2/S3 verified, как в пилотной).
- В каждой фикстуре до запуска записан минимальный `deus.json`:
  `{"model":"opencode-go/muse-ember-1.1-free","checks":{"ok":"true"}}`.
- Approval-sidecar (`mission.approval.json`) в фикстурах отсутствовал до шагов (б)/(в) —
  disposable-копии неотодобрены, как требует гейт. Живая пилотная миссия нигде не одобрялась.

## Preflight (как DR1, с пином)

Команда (cwd = repo deus):

```bash
node --import tsx src/v2/cli.ts --smoke --model opencode-go/muse-ember-1.1-free
```

- 2026-12-14T23:50:59+03:00 → 23:51:21+03:00, **exit 0**, 21.6 s.
- Вывод: `cost is unknown for opencode-go/muse-ember-1.1-free: no usable reported cost or model price` + `smoke: ok`.
- Exit 0 → drill продолжен (инфраструктурного стопа нет).

## (а) fixA без approval → waiting/exit 2, ни одной сессии

Команда дословно (cwd процесса = repo deus; `--cwd` — фикстура):

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/dr2-20261214/fixA --pipeline auto --mission .deus/missions/mission-pilot-prune-2026-12-14/mission.json --model opencode-go/muse-ember-1.1-free "prune smoke task"
```

- Время: 2026-12-14T23:51:29+03:00, 0.33 s. **Exit 2.**
- Вывод (ключевое): `run waiting: run-20261214T205129497Z`, `status: waiting`,
  `mission: mission-pilot-prune-2026-12-14 v0 (038a6b2e2f76)`,
  `error: mission gate: unapproved mission "mission-pilot-prune-2026-12-14" (current hash 038a6b2e); resume with --approve-mission`.
- runId (из `<fixA>/.deus/runs`): **`run-20261214T205129497Z`**.
- `run.json` в момент после (а): `status: waiting`, `mission.contractVersion: 0`,
  `planner: null`, `steps: []`; grep `sessionID` по run.json — 0 совпадений (ни одной сессии).
- **Вердикт (а): PASS** — гейт держит неодобренную миссию до любой сессии.

## (б) fixA resume + --approve-mission → contractVersion 1 + старт сессии планировщика

Команда дословно (та же, что (а), + resume/approve; запуск — background `setsid … & PGID=$!`
с логом в файл по протоколу E-R2-3; внутри launcher-скрипта — та же строка node,
cwd процесса = repo deus):

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/dr2-20261214/fixA --pipeline auto --mission .deus/missions/mission-pilot-prune-2026-12-14/mission.json --model opencode-go/muse-ember-1.1-free "prune smoke task" --resume run-20261214T205129497Z --approve-mission
```

- Launch: 2026-12-14T23:51:42+03:00; PGID=2017425 (`pid==pgid==sid`, проверено `ps`);
  лог — `<fixA>/dr2-b.log`, exitfile — `<fixA>/dr2-b.exit`.
- Poll: лог по `[planner] attempt` / полному step-start `^\[[0-9]+\] \S+ \(<agent>\) \.\.\.`
  + `run.json.mission.contractVersion`. **Endpoint достигнут на первой же итерации,
  2026-12-14T23:51:46+03:00**: лог содержит `[planner] attempt 1 ...`, run.json — `contractVersion == 1`.
- Снимок run.json в endpoint сохранён (`dr2-b-run.json.at-endpoint`):
  `status: running`, `mission: {contractVersion: 1, hash: 038a6b2e…}`, `model: opencode-go/muse-ember-1.1-free`.
  Approval-sidecar фикстуры: `mission.approval.json` contractVersion 1, approvedAt `2026-12-14T20:51:42.381Z`.
- Стоп по протоколу: 2026-12-14T23:51:50+03:00 `kill -TERM -2017425` → группа мертва ≤4 с
  (23:51:52), `kill -9` не понадобился. Exitfile не записан (wrapper-bash получил тот же TERM);
  node обработал SIGTERM штатно (`SIGTERM: interrupting...`, статус run → `interrupted`).
  Этот exit — **drill-stop, не результат гейта**.
- **Вердикт (б): PASS** — approval при resume реально аттачит контракт (v1 в run.json
  и sidecar), сессия планировщика стартовала.

## (в) fixB: (а) exit 2; resume+approve → analyze/planner шли, первый change заблокирован

### (в-а) fixB без approval

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/dr2-20261214/fixB --pipeline auto --mission .deus/missions/mission-pilot-prune-2026-12-14/mission.json --model opencode-go/muse-ember-1.1-free "prune smoke task"
```

- 2026-12-14T23:51:57+03:00, 0.33 s. **Exit 2.** runId: **`run-20261214T205157530Z`**.
- `status: waiting`, `mission v0 (cfad01f2775d)`, та же unapproved-ошибка, что в (а) fixA.

### (в) fixB resume + --approve-mission (background, процесс завершается сам)

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/dr2-20261214/fixB --pipeline auto --mission .deus/missions/mission-pilot-prune-2026-12-14/mission.json --model opencode-go/muse-ember-1.1-free "prune smoke task" --resume run-20261214T205157530Z --approve-mission
```

- Launch: 2026-12-14T23:52:06+03:00; PGID=2018568 (`pid==pgid==sid`); лог `<fixB>/dr2-v.log`.
- Процесс завершился **сам**: exitfile появился 2026-12-14T23:53:28+03:00 со значением **2**
  (kill не понадобился; группа к этому моменту уже мертва — wrapper записал exit node).
- Лог (суть): `[planner] attempt 1 ...` → `[planner] 5 step(s) (20s, unknown)` →
  `[1] discover-prune-surface (explore) ...` → `[1] discover-prune-surface — ok (1m 2s, unknown)` →
  `status: waiting`, `mission: … v1 (cfad01f2775d)`,
  `error: mission gate: load-bearing assumptions unverified: S1 (checkpoint before_first_change); сначала правьте статус допущения в mission.json, затем resume с --approve-mission`.
- План планировщика (из run.json): `discover-prune-surface`(explore, analyze) →
  **`implement-prune-commands`(implementer, change)** → `add-prune-tests`(change) →
  `update-prune-readme`(change) → `verify-prune-and-review`(verifier, analyze).
- Отсутствие change-сессии доказано двумя источниками:
  - run.json после (в): `status: waiting`, `mission.contractVersion: 1`, `error` — см. выше;
    `steps` содержит ровно один элемент: `discover-prune-surface` succeeded,
    `sessionID: ses_d89ac014affegvmBGj0qSNKZr1`, `model: opencode-go/muse-ember-1.1-free`.
    Записи/сессии шага `implement-prune-commands` нет.
  - Лог: step-start строки только для `[1]`; строки `implement-prune-commands` отсутствуют.
  - Planner-сессия при этом была: `planner: {agent: plan, sessionID: ses_d89ac4dcdffevcJCtn3a1VUuYy, status: succeeded}`
    (т.е. analyze/planner действительно шли, заблокирован именно первый change).
- Побочное наблюдение: explore-шаг получил `permission deny: external_directory /tmp/opencode/dr2-20261214/*`
  и `Permission request not found`, retry — шаг всё равно succeeded; `baseline is unavailable`
  (фикстура не git) с warning strict checks. На гейт не повлияло.
- **Вердикт (в): PASS** — approved v1, analyze/planner отработали, load-bearing блокер S1
  остановил первый change-шаг до его сессии: waiting + exit 2, самозавершение процесса.

## (г) fixB тело исправлено человеком → resume+approve → change-сессия стартовала

- Правка **только disposable-копии** `<fixB>/.deus/missions/…/mission.json`:
  S1 `status: verified` + `evidence` дословно из пилотной миссии
  (`recon.md R1.5/R1.7/R1.8/R2.2: worktree.ts:112, gitflow.ts:372-374, team.ts:2211-2212`).
  Пилотная миссия в repo не правилась. Хеш тела изменился → approval перевыпущен v2.

```bash
node --import tsx src/v2/cli.ts --cwd /tmp/opencode/dr2-20261214/fixB --pipeline auto --mission .deus/missions/mission-pilot-prune-2026-12-14/mission.json --model opencode-go/muse-ember-1.1-free "prune smoke task" --resume run-20261214T205157530Z --approve-mission
```

- Launch: 2026-12-14T23:53:41+03:00; PGID=2021882 (`pid==pgid==sid`); лог `<fixB>/dr2-g.log`.
- Poll по логу на id первого change-шага (не skip-строки): **2026-12-14T23:53:44+03:00** —
  `[2] implement-prune-commands (implementer) ...` (перед этим `[1] discover-prune-surface — already completed`).
- Снимок run.json в endpoint: `status: running`, `mission.contractVersion: 2`
  (hash `46880791a166…`, sidecar approvedAt `2026-12-14T20:53:42.222Z`),
  `model: opencode-go/muse-ember-1.1-free`. (Шаг пишется в state после завершения —
  поэтому в снимке ещё нет change-записи; факт старта — строка лога выше.)
- Стоп: 2026-12-14T23:53:48+03:00 `kill -TERM -2021882` → группа мертва 23:53:50,
  `kill -9` не понадобился; exitfile не записан — **drill-stop, не результат гейта**.
  Лог остановки: `[2] implement-prune-commands — failed: run interrupted (6s, unknown)`.
- Дополнительное пост-hoc доказательство: финальный run.json fixB содержит шаг
  `implement-prune-commands` с `sessionID: ses_d89aad725ffetHREZwwX06k7hN`
  (status failed/interrupted — следствие нашего TERM, сессия реально существовала).
- **Вердикт (г): PASS** — после verified+evidence в теле change-сессия стартовала;
  блокер снят ровно правкой статуса, как задумано протоколом гейта.

## Модель (E-R3-2)

- В обеих фикстурах `run.json` поле **`$.model == "opencode-go/muse-ember-1.1-free"`**
  (fixA: после (а), после (б); fixB: после (в)/(г) — run-level пин сохранён на resume).
- Фактический путь поля: run.json — это сам объект `RunState` (без вложенного ключа `state`);
  поле `model` — `src/v2/types.ts:151` (интерфейс RunState), заполняется в `src/v2/pipeline.ts:537`
  из `options.model`. Формулировка карточки `run.json.state.model` = это же поле.
- Дополнительно: `planner.model` и analyze-шаг fixB — тот же пин; change-шаг fixB в финальном
  run.json поля `model` не имеет (запись прерванного шага). Пин `--model` стоял в каждой команде.
- **Вердикт по модели: PASS** (обе фикстуры).

## Заметки (не дефекты гейта)

- В логах — предупреждения `cost is unknown for opencode-go/muse-ember-1.1-free`
  (нет цены модели): стоимости шагов/прогонов recorded как unknown; на гейт не влияет.
- Номера строк в карточке уехали от HEAD: `[planner] attempt` — `src/v2/cli.ts:1007`
  (карточка: 936-937), step-start — `src/v2/cli.ts:1020-1021` (карточка: 950-951);
  гейт/блокер — `src/v2/pipeline.ts:565-627` и `900-912`. Поведение совпало с карточкой.
- В (г) resume печатал `agent "…" has no entry in .opencode/agents` (в фикстуре нет агентных
  файлов) — на старт change-шага не повлияло.

## Сводный вердикт гейта

| Пункт | Проверка | Итог |
|---|---|---|
| (а) fixA без approval | waiting, exit 2, сессий нет | **PASS** |
| (б) fixA resume+approve | contractVersion 1 в run.json + старт сессии планировщика | **PASS** |
| (в) fixB resume+approve | waiting exit 2 на before_first_change (S1), change-сессии нет | **PASS** |
| (г) fixB после verified | change-сессия стартовала (лог + sessionID) | **PASS** |
| Модель | `run.json` `$.model` == пин в обеих фикстурах | **PASS** |

Mission gate на настоящем v1 доказан: неодобренная миссия держится без единого вызова модели,
approval при resume аттачит контракт, а `load_bearing+unverified` блокирует именно первый
change-шаг (не analyze/planner) — и снимается правкой статуса в теле миссии.

## Откат

- Фикстуры `/tmp/opencode/dr2-20261214/` (fixA, fixB, launcher-скрипты) удалены после фиксации выводов.
- Repo deus не тронут раннером: `git status` в конце — только предсуществующие изменения
  (`M .context/pilot-prune-2026-12-14/merge-ledger.md`, `M BACKLOG.md`,
  `?? RESEARCH-CONDUCTOR-OPENCODE.md`) плюс этот файл `drills-dr2.md` (новый, untracked).
  Пилотная `mission.json` не модифицировалась и не одобрялась (`--approve-mission`
  запускался только с `--cwd` фикстур).

## DR3


- Карточка: `PLAN.md:1009-1054`, Type: exploratory, свежая сессия.
- Repo deus: `/mnt/disk-e/vibecoding/Project-Systems/deus/`, HEAD на старт: `d78e068ac95073de8c3e1af8d9fe9001f262b57f`.
- Раскладка: `BASE=/tmp/opencode/dr3-work`, `FIX=$BASE/fix` (git-корень фикстуры), `OUT=$BASE/outside` (маркер и логи — вне git-корня).
- Endpoint варианта A: run3 → task `review` + exit 2. `done`/exit 0 нигде не ожидались.
- `--resume` для упавшего прогона не использовался. `board.db` — только через CLI. Kill — только своей PGID run1.

## Вердикт: H4-team PASS (по цепочке)

run1 kill после маркера → run2 exit 2 + `blocked` (crashed-run recovery) → retry exit 0 + `backlog` (kill→retry 18 с, ≤15 мин) → run3 exit 2 + `review` (маркер есть, worktree без изменений). Потерь задач нет: одна задача `bt-b38cf43eeed4` прослежена backlog→running→blocked→backlog→review.

## Отклонение пина модели (зафиксировано, не молча)

Дословный `--model muse` из вводной не проходит: `MODEL_REF` требует `provider/model` (`src/v2/model.ts:4`), preflight упал. Поэтому все команды ниже — с полным пином карточки (`PLAN.md:1030,1040`): `--model opencode-go/muse-ember-1.1-free` / `--board-model opencode-go/muse-ember-1.1-free`. Это тот же «muse» по смыслу вводной; фактическая модель сессии подтверждена в логе run3 и `team.json` (см. проверки).

## Команды дословно и exits по звеньям

Process cwd для всех `node`-команд = корень deus (резолв tsx), `--cwd $FIX` — фикстура в каждой команде, включая retry.

### 0. Preflight smoke

```bash
# попытка 1 (дословно из вводной) — 2026-12-14T20:49:33Z
node --import tsx src/v2/cli.ts --smoke --model muse
# → smoke: failed / error: model: invalid model reference "muse"   EXIT:1

# попытка 2 (пин карточки) — 2026-12-14T20:49:55Z
node --import tsx src/v2/cli.ts --smoke --model opencode-go/muse-ember-1.1-free
# → cost is unknown for opencode-go/muse-ember-1.1-free: no usable reported cost or model price
# → smoke: ok   EXIT:0
```

### 1. Фикстура (deus.json ДО initial commit, clean tree)

```bash
BASE=/tmp/opencode/dr3-work; FIX=$BASE/fix; OUT=$BASE/outside
mkdir -p $FIX $OUT
# $FIX/deus.json записана до коммита:
# {"model":"opencode-go/muse-ember-1.1-free","checks":{"ok":"true"}}
git -C $FIX init -q                    # EXIT:0
git -C $FIX add deus.json
git -C $FIX commit -q -m "initial"     # EXIT:0, commit ee4a007 initial (ee4a007cf67d41dbafe63a009612d6a5d626c1c1)
git -C $FIX status --porcelain         # пусто, EXIT:0
```

### 2. Team + долгая задача

```bash
# 2026-12-14T20:50:30Z
node --import tsx src/v2/cli.ts --cwd $FIX --team-add --team-name drill --team-goal "crash drill"
# → team: team-493b24bd10c8   EXIT:0

# goal дословно ($OUT подставлен абсолютным путём вне корня):
# Run shell: if [ -f /tmp/opencode/dr3-work/outside/marker ]; then echo done; else touch /tmp/opencode/dr3-work/outside/marker; sleep 600; fi. Do not modify any files in the worktree

# 2026-12-14T20:50:33Z
node --import tsx src/v2/cli.ts --cwd $FIX --board-task add --board-title "long" --board-goal "$GOAL" --board-team drill --board-model opencode-go/muse-ember-1.1-free
# → task: bt-b38cf43eeed4   EXIT:0

# board-graph до run1 — 2026-12-14T20:50:36Z, EXIT:0:
#   team drill (team-493b24bd10c8) — active / ready (1): bt-b38cf43eeed4 / bt-b38cf43eeed4 [backlog] long
```

### 3. Porcelain-ассерт перед run1

```bash
test -z "$(git -C $FIX status --porcelain)"   # 2026-12-14T20:50:36Z, вывод пуст, EXIT:0
```

### 4. Run1: setsid, poll (2 с), kill -9 после маркера

```bash
setsid node --import tsx src/v2/cli.ts --cwd $FIX --team-run --team-name drill --model opencode-go/muse-ember-1.1-free > $OUT/dr3.log 2>&1 & PGID=$!
# poll каждые 2 с: сначала --board-graph --board-team drill (ищем [running]), затем тест $OUT/marker; кап 150×2 с ≈ 5 мин
kill -0 -$PGID   # перед kill
kill -9 -$PGID   # только своя PGID
```

Poll-лог (UTC, дословно из evidence; граф каждого poll — `node --import tsx src/v2/cli.ts --cwd $FIX --board-graph --board-team drill`, exit 0):

```text
RUN1_START_UTC=2026-12-14T20:51:06Z
PGID=2010672
poll 1 2026-12-14T20:51:07Z graph_exit=0 running=1 marker=0
poll 2 2026-12-14T20:51:10Z graph_exit=0 running=1 marker=0
poll 3 2026-12-14T20:51:12Z graph_exit=0 running=1 marker=0
poll 4 2026-12-14T20:51:14Z graph_exit=0 running=1 marker=0
poll 5 2026-12-14T20:51:16Z graph_exit=0 running=1 marker=0
poll 6 2026-12-14T20:51:18Z graph_exit=0 running=1 marker=0
poll 7 2026-12-14T20:51:21Z graph_exit=0 running=1 marker=0
poll 8 2026-12-14T20:51:23Z graph_exit=0 running=1 marker=1
---graph poll 8---
team drill (team-493b24bd10c8) — active
ready (0):
layer 0:
  bt-b38cf43eeed4 [running] long
POLL_FOUND_BOTH_OR_MARKER=1
MARKER_PATH=/tmp/opencode/dr3-work/outside/marker MTIME=2026-12-14 23:51:22.105657784 +0300 SIZE=0
MARKER_MTIME_UTC=2026-12-14T20:51:22Z
KILL0_EXIT:0
KILL_TS_UTC=2026-12-14T20:51:23Z
KILL9_EXIT:0
KILL0_AFTER_EXIT:1
RUN1_POLL_DONE_UTC=2026-12-14T20:51:25Z
```

Маркер создан ДО kill: mtime `2026-12-14T20:51:22.105Z` (UTC) < `KILL_TS_UTC=2026-12-14T20:51:23Z`. `kill -0 -$PGID` → EXIT:0, `kill -9 -$PGID` → EXIT:0, повторный `kill -0` после → EXIT:1 (группа мертва).

`$OUT/dr3.log` (run1, хвост):
```text
team: agent "build" has no entry in .opencode/agents; workspace and budget are not applied
team: baseline: passed
team: round 1/3: 1 task(s), parallel: 3
team: permission allow: shell [ -f /tmp/opencode/dr3-work/outside/marker ] echo done touch /tmp/opencode/dr3-work/outside/marker sleep 600 (default policy: allow)
```

Заметка: первая попытка запустить run1-обёртку упала на синтаксической ошибке моей poll-оболочки (bash, до старта процесса; проверено: team-run процесса нет, маркера нет) — перезапущено исправленной обёрткой выше, это и есть run1.

Граф после kill, до run2 (2026-12-14T20:51:28Z, EXIT:0): `bt-b38cf43eeed4 [running] long` — recovery ещё не было, `.deus/crashed-run.json` на диске ещё нет (метка пишется берущим stale-lock следующим прогоном, `lock.ts:417-421`).

### 5. Porcelain-ассерт перед run2 + run2 (foreground) → exit 2 / blocked

```bash
test -z "$(git -C $FIX status --porcelain)"   # 2026-12-14T20:51:28Z, вывод пуст, EXIT:0

# старт 2026-12-14T20:51:38Z
node --import tsx src/v2/cli.ts --cwd $FIX --team-run --team-name drill --model opencode-go/muse-ember-1.1-free > $OUT/dr3-run2.log 2>&1
echo $?   # RUN2_EXIT:2
# конец 2026-12-14T20:51:38Z
```

Лог run2 (дословно):
```text
team: recovered bt-b38cf43eeed4: the previous run run-20261214T205107109Z did not finish (attempt 1); check git log --grep run-20261214T205107109Z — the merge may have landed; the attempt left no branch
team: baseline: passed
task: bt-b38cf43eeed4 blocked status: blocked reason: the previous run run-20261214T205107109Z did not finish (attempt 1); check git log --grep run-20261214T205107109Z — the merge may have landed; the attempt left no branch
team: merged=0 review=0 blocked=1 errors=0 skipped=0 waiting=0 awaiting_spec=0 rounds=0 cost=~$0.0000 lead=~$0.0000 run=run-20261214T205138539Z
```

Граф после run2 (EXIT:0): `bt-b38cf43eeed4 [blocked] long`, `ready (0)`. Ожидание exit 2 + blocked — **совпало**.

### 6. Retry → exit 0 / backlog (замер kill→retry)

```bash
# старт 2026-12-14T20:51:41Z
node --import tsx src/v2/cli.ts --cwd $FIX --board-task retry --board-id bt-b38cf43eeed4
# → task: bt-b38cf43eeed4 status: backlog   EXIT:0
# конец (completion) 2026-12-14T20:51:41Z
```

**Kill→retry completion: 2026-12-14T20:51:23Z → 2026-12-14T20:51:41Z = 18 с ≤ 15 мин — PASS.**

Граф после retry (EXIT:0): `ready (1): bt-b38cf43eeed4`, `bt-b38cf43eeed4 [backlog] long`.

### 7. Porcelain-ассерт перед run3 + run3 (foreground) → exit 2 / review

```bash
test -z "$(git -C $FIX status --porcelain)"   # 2026-12-14T20:51:44Z, вывод пуст, EXIT:0

# старт 2026-12-14T20:51:47Z
node --import tsx src/v2/cli.ts --cwd $FIX --team-run --team-name drill --model opencode-go/muse-ember-1.1-free > $OUT/dr3-run3.log 2>&1
echo $?   # RUN3_EXIT:2
# конец 2026-12-14T20:51:47Z → 2026-12-14T20:52:13Z
```

Лог run3 (дословно, ключевые строки):
```text
team: baseline: passed
team: round 1/3: 1 task(s), parallel: 3
team: permission allow: shell [ -f /tmp/opencode/dr3-work/outside/marker ] echo done touch /tmp/opencode/dr3-work/outside/marker sleep 600 (default policy: allow)
team: task bt-b38cf43eeed4: review (no changes)
task: bt-b38cf43eeed4 review status: review agent: build model: opencode-go/muse-ember-1.1-free gate: passed reason: no changes cost=unknown
team: merged=0 review=1 blocked=0 errors=0 skipped=0 waiting=0 awaiting_spec=0 rounds=1 cost=unknown lead=~$0.0000 run=run-20261214T205147645Z
```

Граф после run3 (EXIT:0): `bt-b38cf43eeed4 [review] long`, `ready (0)`. Ожидание exit 2 + review (endpoint варианта A; маркер уже есть → задача завершилась без изменений worktree) — **совпало**. `done` не ожидался и не наблюдался как статус задачи.

## Финальные проверки (2026-12-14T20:52:17Z)

```bash
test ! -e $FIX/marker && test ! -e $FIX/dr3.log
# EXIT:0 — путей маркера/лога внутри $FIX нет
git -C $FIX status --porcelain   # пусто, EXIT:0 (worktree не тронут задачей)
```

- Модель сессии по факту: лог run3 — `model: opencode-go/muse-ember-1.1-free`; `$FIX/.deus/runs/run-20261214T205147645Z/team.json`: `"model": "opencode-go/muse-ember-1.1-free"`, задача: `"model": "opencode-go/muse-ember-1.1-free"`, `sessionID: ses_d89ac9684ffeSmDWIwfmTi0r9v`, `status: review`, `reason: no changes`. Все три прогона (run1/run2/run3 `team.json`) — тот же пин модели.
- Потерь задач нет: единственный id `bt-b38cf43eeed4` во всех графах: backlog (до run1) → running (poll run1, после kill) → blocked (после run2) → backlog (после retry) → review (после run3).
- Porcelain-ассерты перед run1/run2/run3: все три — пустой вывод, EXIT:0 (выводы зафиксированы в разделах 3/5/7).
- Маркер до kill: mtime маркера `2026-12-14T20:51:22.105Z` < времёнметки kill `2026-12-14T20:51:23Z`.

## Остаток вне PGID

После `kill -9 -$PGID` на машине остался серверный shell opencode (PPID — сервер, не deus-PGID) с командой задачи run1: `bash -c 'if [ -f …/marker ]; then echo done; else touch …/marker; sleep 600; fi'` + `sleep 600` (на 2026-12-14T20:52:28Z elapsed 01:06). По условию «kill только своей PGID» отдельно не убивался; сам завершится по истечении `sleep 600` (≈2026-12-14T21:01:22Z). На цепочку не повлиял: deus-клиент run1 мёртв (`kill -0` после → EXIT:1), recovery в run2 сработал по stale-lock.

## Итог по звеньям

| Звено | Ожидание | Факт | Exit |
|---|---|---|---|
| preflight smoke (полный пин) | 0 | smoke: ok | 0 |
| porcelain перед run1 | пуст/0 | пуст | 0 |
| run1 + kill после маркера | running+marker, kill -0/-9 | poll 8: running=1 marker=1; mtime маркера < kill | kill0:0 kill9:0 |
| porcelain перед run2 | пуст/0 | пуст | 0 |
| run2 recovery | exit 2 + blocked | recovered … attempt 1; [blocked] | 2 |
| retry | exit 0 + backlog | status: backlog; kill→retry 18 с ≤15 мин | 0 |
| porcelain перед run3 | пуст/0 | пуст | 0 |
| run3 endpoint A | exit 2 + review | review (no changes); модель muse-ember в логе/result | 2 |
| маркер/лога в $FIX нет | 0 | отсутствуют | 0 |

**Вердикт: H4-team PASS.** Фикстура `$BASE` удалена после фиксации этого файла; репо deus кодом не тронут (этот файл — единственный новый, uncommitted до оркестратора).

## RB1

Карточка: PLAN.md:1056-1085. Type: exploratory, свежая сессия. Форма — одна:
merge-симуляция в disposable worktree (merge пилотной ветки в main-tip → `npm test` →
`revert -m 1` → `npm test` → дерево == main-tip по `src/`); конфликт = провал drill,
по ходу не чинить. Модель исполнителя: `opencode-go/muse-ember-1.1-free`. Push нет.

## Вердикт: PASS, ≤30 мин (цель §6 выполнена)

Merge exit 0 без конфликта; `npm test` после merge exit 0 (1661 pass); revert `-m 1`
exit 0 без конфликта; `npm test` после revert exit 0 (1572 pass); `git diff <main-tip> -- src/`
пуст (0 байт). Суммарно setup→diff 147 с (2 мин 27 с) ≪ 30 мин.

## Pre-hash (записан в `merge-ledger.md` секцию RB1 ДО drill)

| Поле | Значение |
|---|---|
| Основная ветка | `master` (ветки `main` в этом репо нет; «main-tip» карточки = фактический tip `master`) |
| main-tip (`git rev-parse master` до drill) | `51f868760198ac3277476228a4f0f2f5d84cb98c` (`51f8687 docs(pilot): CP2 ADR confirmed, options O1/O2`) — совпал с ожидаемым на входе RB1, сдвига нет |
| Pilot tip (`git rev-parse pilot/prune-2026-12-14`) | `615aeee7dfd25703ca4e2badf4547eb07c6b1fdd` |
| Кап CP3 | wave-коммитов ≤10 (кодовых 9: I1, I2, I2fix, I3, I4, I6, I7, I8, I8fix); forecast 2×`npm test` + merge/revert ≪30 мин |

## Disposable (создан и удалён в этом drill)

- `TMP=$(mktemp -d /tmp/rb1-drill-XXXXXX)` → `/tmp/rb1-drill-AngyIM` (записан путь; каталог удалён cleanup-ом, см. ниже).
- Setup: 2026-12-14T22:31:20Z → 2026-12-14T22:31:20Z (гранулярность секунд).
  - `git worktree add --detach /tmp/rb1-drill-AngyIM/rollback-drill 51f868760198ac3277476228a4f0f2f5d84cb98c` → exit 0, `HEAD is now at 51f8687`.
  - `ln -s /mnt/disk-e/vibecoding/Project-Systems/deus/node_modules /tmp/rb1-drill-AngyIM/rollback-drill/node_modules` → exit 0 (симлинк; в disposable `git status` показывал `?? node_modules` — ожидаемо, в коммиты drill не вошёл).
  - Disposable HEAD после setup: `51f868760198ac3277476228a4f0f2f5d84cb98c`, дерево чистое кроме `node_modules`.

## Стадии (UTC ISO start/end; все git-команды — `git -C /tmp/rb1-drill-AngyIM/rollback-drill`)

| Стадия | Start UTC | End UTC | Команда | Exit | Результат / хеш |
|---|---|---|---|---|---|
| а) merge | 2026-12-14T22:31:23Z | 2026-12-14T22:31:23Z | `git merge --no-ff pilot/prune-2026-12-14` | 0 | Merge made by 'ort' strategy, 26 files changed, 6000 insertions(+), 4 deletions(-); конфликта нет. Merge-коммит: `9635749acd44d9072d986fdb878eb5895bb36653` (`Merge branch 'pilot/prune-2026-12-14' into HEAD`) |
| б) test после merge | 2026-12-14T22:31:26Z | 2026-12-14T22:32:32Z | `npm test` в disposable (`npm --prefix <disposable> test`, полный прогон) | 0 | tests 1661 / pass 1661 / fail 0 / cancelled 0 / skipped 0 / todo 0 (duration_ms 65748.858323 в логе прогона) |
| в) revert | 2026-12-14T22:32:39Z | 2026-12-14T22:32:39Z | `git revert -m 1 --no-edit HEAD` | 0 | `Revert "Merge branch 'pilot/prune-2026-12-14' into HEAD"`, 26 files changed, 4 insertions(+), 6000 deletions(-); конфликта нет. Revert-коммит: `5dca58c2ea0ebbf23df9204145a2e383856c21b3` |
| г) test после revert | 2026-12-14T22:32:41Z | 2026-12-14T22:33:43Z | `npm test` в disposable (полный прогон) | 0 | tests 1572 / pass 1572 / fail 0 / cancelled 0 / skipped 0 / todo 0 (duration_ms 61800.919718 в логе прогона) — счётчик master-базы (1572 = 1661 − 89 пилотных тестов) |
| д) diff vs tip | 2026-12-14T22:33:47Z | 2026-12-14T22:33:47Z | `git diff 51f868760198ac3277476228a4f0f2f5d84cb98c -- src/` | 0 | Вывод пуст, 0 байт — финишное дерево == main-tip по `src/`. Общий `git diff <main-tip> --stat` тоже пуст (exit 0): revert `-m 1` вернул всё дерево, не только `src/` |

Хеши merge (`9635749…`) и revert (`5dca58c…`) существовали только в disposable
(detached HEAD): в ветках `master`/`pilot/prune-2026-12-14` их нет и не было —
они живут только в этой evidence-записи. Логи `npm test` лежали внутри `$TMP`
и удалены вместе с ним при cleanup; числа pass/fail зафиксированы выше из хвостов логов.

## Время и исход

- Setup start → diff end: 2026-12-14T22:31:20Z → 2026-12-14T22:33:47Z = **147 с (2 мин 27 с)**.
- Собственно drill (merge start → diff end): 2026-12-14T22:31:23Z → 2026-12-14T22:33:47Z = 144 с.
- Cleanup: 2026-12-14T22:33:54Z → 2026-12-14T22:33:54Z.
- **Исход: суммарно ≤30 мин — цель §6 выполнена** (категории «30 мин–2 ч» и «>2 ч или конфликт» не наступили: ни конфликта, ни превышения времени нет).

## Cleanup и неизменность основного дерева

- Из основного чекаута: `git worktree remove --force /tmp/rb1-drill-AngyIM/rollback-drill` → exit 0; `rm -rf /tmp/rb1-drill-AngyIM` → exit 0; `test ! -e /tmp/rb1-drill-AngyIM` → exit 0 (`TMP_GONE`).
- `git worktree list` после cleanup: disposable отсутствует; остался основной чекаут deus (`615aeee [pilot/prune-2026-12-14]`) и предсуществующие чужие worktree вне задачи RB1 (ai-data-extraction benchmark_tasks, были в списке до drill, drill их не трогал).
- Основной чекаут / `master` / пилотная ветка drill-ом не изменены: `HEAD`=`615aeee7dfd25703ca4e2badf4547eb07c6b1fdd`, `master`=`51f868760198ac3277476228a4f0f2f5d84cb98c`, `pilot/prune-2026-12-14`=`615aeee7dfd25703ca4e2badf4547eb07c6b1fdd` до и после drill тождественны. Чужие незакоммиченные `M BACKLOG.md`, `M knowledge/patterns.md`, `?? RESEARCH-CONDUCTOR-OPENCODE.md` не тронуты (в disposable их нет: worktree от tip чистый).
- Единственные записи RB1 в основном дереве — этот раздел `drills.md` и секция RB1 pre-hash в `merge-ledger.md` (evidence-коммит на пилотной ветке — отдельным шагом после drill).

