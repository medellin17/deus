# DR3 — Team crash drill: crashed-run + retry (вариант A) — H4-team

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
