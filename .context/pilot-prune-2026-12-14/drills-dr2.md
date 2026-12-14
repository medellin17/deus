# DR2 — Mission gate drill: disposable auto + approval/блокер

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
