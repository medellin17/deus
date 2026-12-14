# Pilot prune recon — 2026-12-14

- Пилот: `pilot-prune-2026-12-14` (CP1 стадия 1)
- HEAD: `39ef189`
- Дата: 2026-12-14

## R1

R1 recon: start 2026-12-14T18:44:44Z, finish 2026-12-14T18:45:58Z (UTC)
R1.1 Точка входа: src/v2/cli.ts единственный вход V2; package.json:9 v2=node --import tsx src/v2/cli.ts; isEntryPoint guard+main catch exitCode1 cli.ts:3151-3168; main parseArgs cli.ts:2584-2585; форма deus — сокращение npm run v2 (src/v2/README.md:28,31), bin нет.
R1.2 Куда встанет --prune: поле CliOptions cli.ts:105-183 (board:131), дефолт false :279-313, case --prune switch :325-612 (pattern --board :409-411), help :214-215, ранний dispatch рядом board :2657-2660 до ensureDeusDir/loadConfig :2689-2691 и guard task :2706-2709; сейчас --prune отсутствует (grep 0), unknown option :610.
R1.3 Парсинг: next() :317-323; unknown CliInputError :609-610; -- positional :605-608; task склейка :615; комбинаторные запреты :616-674.
R1.4 Exit-коды: help 0/2/1 cli.ts:271-275; --help exit0 :326-329; catch exit1 :3162-3167; handlers int :2622,2632; 2 только pipeline/stackExitCode :3144-3147; второй сигнал 130 :2614.
R1.5 prepareWorkdir worktree.ts:81-147: id regex+запрет .. :93-95; не-git fallback projectDir :98-102; --cwd корень репо :104-110; путь .deus/worktrees/<runId> :112; существует throw :114-116; baseCommit HEAD/baseBranch symbolic-ref :119-125; best-effort pruneWorktrees :130-134; git worktree add --detach HEAD :135 (detached без ветки); ошибка текст :137-142; линк node_modules :145.
R1.6 removeWorkdir :149-166: projectDir return :152; вне .deus/worktrees тихий return :156-158; git worktree remove --force :161-162; ошибка → fs.rmSync recursive force :164.
R1.7 pruneWorktrees gitflow.ts:93-95 один git worktree prune без --expire/-v, коммент :89-92 только исчезнувшие каталоги; worktreePath :372-374; deleteBranch git branch -d :434-437.
R1.8 Именование: team worktreeId t-<bt>-a<attempt>-<shortRun>, ветка deus/<id> team.ts:2211-2212; shortRun sha1[:10] :1009-1012; stack тот же паттерн :1691, ветка deus/<basename> :1540-1541; pipeline worktree по runId cli.ts:2712,2909 ветка deus/run-* help :265 (ГИПОТЕЗА место создания вне scope); служебные baseline-/scratch- team.ts:3742-3748.
R1.9 Живые: board.start executionRef=<runId>/<bt> team.ts:2320; RUNNER_REF regex :826; resume сверка :2533-2547,2924-2926; artifacts submit [branch, sessionID?] :2293,:1228,:1247; предыдущая ветка artifacts deus/ сначала иначе git новейшая deus/t-<task>-* :869-877.
R1.10 Card+sweep: persistStackWorktree card.worktree+поля team.ts:1367-1371; reuse только путь под .deus/worktrees+префикс t-<task>-a<attempt>-+porcelain :1318-1343; финализатор ветка/base только из карточки :1528-1541; preserveWorktrees :1703,2269; sweepWorktrees только свои по суффиксу run не-preserved :3775-3785; stack живая status!=done/cancelled :1001-1006.
R1.11 Timestamps: в scope примитивов age-источника у worktree/веток нет (grep committerdate|creatordate|%ct|for-each-ref по src/v2 пуст); носители: каталог .deus/worktrees/<id> создаётся worktree.ts:112,118; ветка появляется при коммите team.ts:1271-1273,2270-2278. ГИПОТЕЗА пилота: mtime/birthtime каталога + committer date через for-each-ref %(committerdate:unix) — раннер сейчас не читает.
R1.12 Тесты: mkdtempSync(os.tmpdir()/deus-<suite>-) git init/config/коммит after-cleanup worktree.test.ts:12-45, gitflow.test.ts:20-47; prepareWorkdir настоящий gitflow.test.ts:49-54; prune-тест удаляет каталог руками :410-422; CLI spawnSync process.execPath --import tsx cli.ts cli-model.test.ts:12-29; mission git init tempdir cli-mission.test.ts:355-365.
R1.13 Пин модели deus-сессий: дефолт opencode-go/hy4-flash-free#high cli.ts:102; --model explicit cli.ts:349-352 help:254; резолв explicit→state→config→дефолт :2782-2786; --board-model help:242 парсинг:451-453 пишется task.model только при add :2077-2085; приоритет team --model→task→agent(live list)→run, explicit шортит team.ts:542-560 коммент :127-128 docs/team.md:12-17; deus.json model/stepModels config.ts:62-66, валидация cli.ts:2816-2820, per-step :2945,2951-2952; resume подсказки повторяют --model при explicit :1092,2261. CP2 пинит явный --model opencode-go/muse-ember-1.1-free на каждом deus-вызове (+--board-model страховка при создании задач). ГИПОТЕЗА: подавление stepModels явным --model — applyModelProfile вне scope, виден только проброс explicitModel cli.ts:2951.

## Verifier R1 corrections

- R1.1 — `src/v2/README.md:28,31` именно (не корневой README).
- R1.3 — блок валидаций продолжается после `:674` (smoke `:677+`).
- R1.11 — формулировка скоупна примитивам: `createdAt`/`updatedAt` доски (`board.ts:72-73`) и карточки (`card-checkpoint.ts:169-170`) существуют, слово `timestamp` встречается (`final-gate.ts:110`, `stack-plan.ts:253`, `team.ts:1010`) — глобальное «grep пуст по src/v2» неверно.

2026-12-14T18:44:56Z — 2026-12-14T18:45:45Z
## R2 — Recon: git-артефакты, ветки, смерженность, живые задачи и доска
Repo /mnt/disk-e/vibecoding/Project-Systems/deus, HEAD 39ef189. Только чтение.

R2.1 База смерженности: локальной main нет, фактическая основная ветка — master. git branch --list main → exit0 пусто; rev-parse --verify refs/heads/main → exit128 fatal Needed a single revision; branch --list master → exit0 * master; rev-parse refs/heads/master → exit0 39ef189bfd… (=HEAD). Вывод CP1/CP2: базой пинится master, не main; --merged main неработоспособны.

R2.2 Worktree: всего 8 (porcelain exit0): корень deus master HEAD 39ef189 + 7 внешних detached (ai-data-extraction-work benchmark task-01/04/07/08/09/10/11 base); .deus/worktrees пуст (ls exit0 total0). Сопоставление: корень↔master↔задачи нет; внешние↔detached↔нет. Инстансов deus/worktree сейчас 0. Конвенция кода: worktreePath <project>/.deus/worktrees/<id> gitflow.ts:371-374; t-<task>-a<attempt>-<shortRun>, ветка deus/<id> team.ts:2211-2212; stack шаблон :1689-1693.

R2.3 Ветки deus/*: 0; merged/unmerged vs master 0/0; branch --list 'deus/*' exit0 пусто; --merged main exit128 malformed; --merged master exit0 только master; deleteBranch только -d gitflow.ts:434-437; branchExists rev-parse :78-82; pruneWorktrees не вызывался.

R2.4 git log -5 exit0: 39ef189 docs(pilot) PLAN; b6349ed SPEC; 29a36b8 mission; 36f290d stack scope; 9853ecb tasks.

R2.5 Доска отсутствует: npm run v2 -- --cwd . --board-graph exit0 «board: not created yet»; ls .deus/board.db exit2 до и после (не создана); showBoardGraph readonly cli.ts:1531-1543; openBoard readonly not_found board.ts:1471-1475; store readonly undefined store.ts:422-429 путь :409-411. Board-источников живости в чекауте нет; объём кандидатов сейчас нулевой.

R2.6 Дерево чисто: git status --short exit0 пуст до/после board-graph; мутаций не было.

R2.7 Статусы доски board.ts:14-22: backlog, claimed, running, review, done, blocked, cancelled, awaiting_spec. Терминальные только done/cancelled (closeTeam board.ts:454-465 NOT IN; board prune :1287-1296 только терминальные + защита зависимой). Нефинальные: backlog, claimed, running, review, blocked, awaiting_spec (6/8). TeamStatus active|done|archived board.ts:24; мутации требуют active :1418-1426.

R2.8 Поля/depends/lease/executionRef: поля board.ts:93-107 (dependsOn/Valid, stackRun, executionRef, artifacts, claimedAt/leaseUntil/finishedAt), строка :254-270 (claim_token, lease_until, claimed_at, execution_ref, depends_on_json). Битый depends_on_json → {[],valid:false} :300-315; claim запрещён :776-782; ready требует valid+все done board-ready.ts:43-44, только backlog+claimed с истёкшим lease :45-48; граф unresolved при битой/цикл/нет зависимости board-graph.ts:167-190 диагностика :65-68, waiting только валидный backlog :230-236. Lease кламп 1-600 default120 board.ts:9-10,755-756; reclaim claimed&&lease<now :763-766; start→running пишет execution_ref сбрасывает lease :850-862, дубликат execution_taken :863-868; у running lease нет по построению. Владение/lead при истёкшем lease :1344-1399. executionRef <runId>/<bt> team.ts:825-826 записи :1705,2320; recovery только RUNNER_REF :2533-2546,2924-2946. GraphTask не несёт executionRef/stackRun/artifacts/flow board-graph.ts:19-31; ready общий предикат :202-217; фильтр на ready/слои не влияет :314-330; диагностики → граф+exit1 cli.ts:1573-1576, неизвестная команда exit1 :1562-1565.

R2.9 Stack/card/reuse/artifacts/lead: card.json .deus/runs/<stackRun>/<taskId>/card-checkpoint.ts:203-216 поля :136-172 (status/phase/taskId/stackRun/attempt/worktree/worktreeBranch/BaseCommit/BaseBranch), статусы running|waiting|blocked|failed|interrupted|succeeded|cancelled :26-33. Reuse только attempt+префикс t-<task>-a<attempt>-+полные поля+путь под .deus/worktrees+porcelain team.ts:1318-1344; иначе новый :1676-1703; preserve до accept :1701-1703. Финализатор fail-closed (нет/не совпадают worktree, ветка≠deus/<basename>) merge не запускается :1519-1544; битая card.json блокирует до worktree :1654-1666; нет card.json при непустом каталоге → blocked reset-stack :1668-1673; view --board только warning cli.ts:1423-1450. Artifacts смешанные [branch,sessionID?] submit :1228,1247 no-changes [sessionID?] :1147; previousBranch artifacts deus/ сначала иначе git новейшая deus/t-<task>-* :869-878; block сбрасывает artifacts+execution_ref board.ts:1006-1015; cancel сбрасывает execution_ref :1072-1081; rework сохраняет artifacts :969-986. Lead wake .deus/team-lead-session.json wake.ts:418-420 чтение толерантно :422-439.

Черновик чеклиста «живой» (не кандидат, если хотя бы одно):
1) board-задача нефинального статуса привязана именем/веткой/stackRun/executionRef (claimed при любом lease; running безусловно);
2) задача — зависимость нефинальной, или её dependsOnValid=false, или unresolved графа (цикл/нет/битый) и зависимые;
3) executionRef непуст (особенно RUNNER_REF) или lease claimedAt/leaseUntil живой владелец;
4) stack card.json существует и не терминальна (running/waiting минимум), либо card.worktree reuse-критерии, либо битая/несоответствие финализатора = «неизвестно=живо»;
5) artifacts содержит ветку deus/… кандидата или git deus/t-<task>-* при нефинальной/неустановленной задаче (sessionID сам не вердикт);
6) валидная lead-сессия wake = «неизвестно=живо» до решения CP1 по скоупу;
7) доска отсутствует/нечитаема/не active/диагностика exit1 → inconclusive, fallback git+card (отсутствие board-связки не доказывает смерть).
Наблюдаемо сейчас кандидатов нет (deus/* 0, .deus/worktrees пуст, board нет).

Проверка R2: worktree list exit0; branch deus/* exit0; merged/no-merged vs master exit0, vs main exit128 (факт пина); log exit0; board-graph exit0 not created; ls board.db exit2 до/после; ls worktrees exit0; git status exit0 пуст до/после.

## Verifier R2 notes

- База `master` — факт пина (PLAN:381-384): буквальное «все exit0» читается с подстановкой фактической базы; `main` exit128 — доказательство отсутствия, не дефект. CP1 обязан запинить `master` в синтезе/ADR до удаления.
- Worktree list одной строкой (дословный porcelain-вывод в recon не копируется целиком, 7 внешних путей): 8 записей: корень master + 7 внешних detached, .deus/worktrees пуст.

## R3

2026-12-14T18:44:46Z / 2026-12-14T18:46:17Z (ISO start/finish UTC); HEAD 39ef189; клиент @opencode/client 2.3.2; только чтение кода и .d.ts, живые вызовы не выполнялись.
R3.1 Использования V2: rg session.(list|delete|remove|abort) src/v2 src/__tests__ → только session.remove executor.ts:435-436 и :494-495 (cleanup keepSessions=false); session.list в V2 не используется; session.delete/abort отсутствуют в V2 (встречаются в legacy V1 orchestrator.ts:1365-1371,1633,1658 на @opencode-ai/sdk — не доказательство).
R3.2 Сигнатуры promise API: client.d.ts:240 list(input?: SessionListInput)=>Promise<SessionsResponse>; :246 remove(SessionRemoveInput)=>Promise<void>; :242-244 session.active неиспользуемый потенциал.
R3.3 Исполнение deus: SessionExecutor.run создаёт без parentID с location.directory executor.ts:210-222, возвращает sessionID :417,:512; remove только cleanup под дедлайном :434-444,:481-504.
Таблица 4 признаков S2 (типы node_modules/@opencode/client/dist/promise/generated/types.d.ts если не указано иное):
1 list+пагинация incl archived/parent — да по типам: SessionListInput :4247-4257 limit/order/search/parentID?:string|null/archived?:boolean/directory/project/subpath/cursor?:string; SessionsResponse :3727-3733 {data:SessionInfo[], cursor:{previous?,next?}}; SessionsCursor=string :106. Runtime умолчания (archived без флага; parentID null) file-only не доказаны.
2 delete/remove — да: client.d.ts:246; SessionRemoveInput types.d.ts:4295-4297 {sessionID}; deus executor.ts:435-436,494-495; delete метода нет, именно remove.
3 time.updated — да: SessionInfo :3259-3286 time{created,updated,busy?,idle?,viewed?,archived?} :3272-3279, updated обязателен, archived timestamp number (boolean только входной фильтр).
4 project-скоуп+parentID+привязка — да по типам+коду: фильтры directory?:string :4253, project?:string :4254 (семантика project vs projectID в .d.ts не раскрыта); SessionInfo parentID? :3261, projectID :3266, location :3285 LocationPublicRef{directory} :565-567; привязка board executionRef board.ts:96 ставится start :850; resolveTaskSession sessions.ts:647-696 читает run.json steps[].sessionID last-match :682-688; recordStepSession :809-863 вызов team.ts:2362; прямого sessionID на board нет.
S2-4 disposable: в deus механизма нет (prune.ts отсутствует; --service-url/--prune в cli.ts нет rg-пусто; createOpenCodeClient client.ts:18-46 endpoint не принимает discover :30/ensure :39, make({baseUrl,headers:Service.headers}) :42-45, комментарий :14-17 runner never spawns server). Путь I5/I6: OpenCode.make({baseUrl}) в prune.ts (serviceUrl!==undefined), url флагом --service-url I6, типы ClientOptions client.d.ts:2-6 baseUrl обязателен?? (см verifier correction ниже) fetch?/headers? optional. Как поднимается изолированный сервер в deus нет: Service.ensure спавн [opencode serve --service] service.js:52, EnsureOptions service.d:25-32 file XDG; URL публикует сервер service.d:40-48, параметра порта нет; рецепта временный HOME+порт в репо нет. Auth: общий Service.headers→{authorization}|undefined service-probe.d:67-70; Endpoint.auth basic service.d:5-13; disposable без headers тип-легален если сервер без пароля. ⇒ CP2: либо disposable-маршрут I5/I6+внешний запуск, либо подписанное D3-исключение; общий сервис запрещён.
Паттерны фикстур: sessions.test.ts:75-122 fakeClient {session:{prompt,get},message:{list}} cast unknown :119, calls счётчики :90, FakeOptions :57-73, инлайн :468-479,:650-659,:676-682, spyBoard :862-874; executor.test.ts:39-66 failingClient session.{create,prompt,get,interrupt,remove} cast :65, silent :115-135; mission.test.ts фейка клиента нет, tempDir mkdtemp :24-29 stubContract :130. Для I5/I7: расширить фейк session.list по cursor + session.remove запись ID + get полные SessionInfo; мок-библиотек нет, node:test+cast only.
Кандидат S2: verified по типам file-only (все 4 сигнатурами 2.3.2 + remove в проде); оговорки runtime умолчаний п.1/parentID null живым вызовом не проверены карточкой-запретом; disposable отдельно CP2.
Проверка R3: git status --ignored по evidence → !! .context/pilot/ quirk, tracked Day0 не изменены, recon.md ещё не было; живые сессии не перечислялись/не удалялись, серверы не поднимались, файлы не создавались.

## Verifier R3 corrections

- (а) `ClientOptions` generated/client.d.ts:2-6 — `baseUrl` ОБЯЗАТЕЛЕН (не все optional), `fetch`/`headers` optional; на вывод не влияет.
- (б) Кандидат «S2 verified по типам» достаточен для CP1: признаки карточки операционализированы через типы (PLAN:419,423), runtime-умолчания = пины реализации I2 (явное перечисление обоих `archived`, дискриминация по `SessionInfo.parentID`, цикл до falsy `cursor.next`, fail-closed), не понижение в `risk`; PLAN:442-443 `risk` только за отсутствие/опасность API.
- (в) Disposable-формулировка: «в deus механизма нет; путь сборки I5/I6 по рецепту PLAN:430-432».

## CP1 synthesis

**CONFIRMED 2026-12-14**; дата 2026-12-14; HEAD `39ef189`. Human gate пройден делегированием владельца pilot lead (критерии владельца: «на твое усмотрение, что считаешь лучше. чтобы не выходило сильно далеко за то, что есть сейчас, не шло в разрез, в дальнейшем не оказалось убыточным вариантом»); решение pilot lead: S1 verified (конвенция кодом), S2 verified по типам с runtime-пинами I2 и без обязательства строить сессионную ветку (disposable — решение CP2, I5 не подтверждается), S3 verified как пин fail-closed определения «живой», база смерженности `master`, скоуп не расширяется; статусы внесены в `mission.json`, хеш — в `drift.md`.

### H2 — счёт фактов и wall-clock

- Факты по номерам: R1=13 (R1.1–R1.13), R2=9 (R2.1–R2.9), R3=3 верхних (R3.1–R3.3) + 4 строки признаков таблицы S2. Итого верхнеуровневых: 25; с признаками S2: 29.
- Wall-clock по ISO-меткам (параллельно): старт `2026-12-14T18:44:44Z`, финиш `2026-12-14T18:46:17Z` = **93 сек**.
- Цель H2 (≥10 фактов, ≤90 мин): достигнута с запасом. Ускорение против последовательного выполнения НЕ доказывается (нет A/B-замера).

### Предложение статусов S1–S3

| Допущение | Предлагаемый статус | Evidence |
|---|---|---|
| S1 (конвенция worktree/веток) | verified | Код: `worktree.ts:112` путь `.deus/worktrees/<runId>`, `gitflow.ts:372-374` `worktreePath`, `team.ts:2211-2212` `t-<task>-a<attempt>-<shortRun>` / ветка `deus/<id>` (R1.5, R1.8, R2.2). Наблюдаемо в чекауте инстансов 0 (`deus/*` = 0, `.deus/worktrees` пуст, R2.2–R2.3) — доказана конвенция, не инстансы. |
| S2 (API сессий, 4 признака) | verified по типам | Таблица 4 признаков в R3: (1) list+пагинация/archived/parent, (2) remove, (3) `time.updated`, (4) project-скоуп+parentID+привязка — все сигнатурами `@opencode/client` 2.3.2 + `session.remove` в проде (`executor.ts:435-436,494-495`). Disposable — отдельно CP2 (R3), не понижает S2. |
| S3 («живой» определён) | verified как ПИН ОПРЕДЕЛЕНИЯ | Чеклист «живой» ПИН ниже. В текущем чекауте кандидатов 0 и доски нет (R2.5, R2.2–R2.3) — определение применимо к будущим удалениям/фикстурам, инстансов для проверки не требуется. |

Runtime-пины реализации I2 (из S2, по verifier R3 (б)): явное перечисление обоих значений `archived`; дискриминация parent по `SessionInfo.parentID`; цикл пагинации до falsy `cursor.next`; project-строка: пост-фильтр по `projectID` + `location.directory`; fail-closed при ошибке перечисления.

### База смерженности

`master` (`refs/heads/master` = HEAD `39ef189`), `main` отсутствует (R2.1) — пин для ADR CP2 до любого удаления (`--merged`/`--no-merged` только от `master`).

### Чеклист «живой» — ПИН (предложение)

Кандидат **не** живой (только если ни один пункт не срабатывает); любой пункт ⇒ «жив» / «неизвестно = живо» (fail-closed):

1. Board-задача нефинального статуса (6/8): `backlog` (без depends-исключений), `claimed` при любом lease, `running`, `review`, `blocked`, `awaiting_spec` — привязана именем/веткой/`stackRun`/`executionRef` (R2.7–R2.8).
2. Обратная зависимость нефинальной задачи защищает (даже зависимость на `done`-задачу); `dependsOnValid=false` / цикл / missing ⇒ граф `unresolved` + зависимые живы (R2.8).
3. `executionRef` задан (особенно `RUNNER_REF`) или живой владелец по lease `claimedAt`/`leaseUntil` (R2.8).
4. Stack `card.json` не в терминальной succeeded/cancelled-точке, либо бита/`card.json` отсутствует при непустом каталоге с артефактами ⇒ живо (R2.9).
5. `card.worktree` проходит reuse-критерии (`team.ts:1318-1344`), либо «не свободен без прочих источников» (R2.9).
6. `artifacts` содержит ветку `deus/…` кандидата или git `deus/t-<task>-*` при нефинальной задаче (`sessionID` сам не вердикт) (R2.9).
7. Lead wake-сессия (`.deus/team-lead-session.json`, `wake.ts:418-439`) — только вспомогательный сигнал; её отсутствие не доказывает смерть.
8. Board отсутствует / бита / не `active` ⇒ board-источник `inconclusive`, fallback git+card; ошибка чтения любого источника ⇒ fail-closed: на `delete` — ноль удалений, на dry-run — `skipped` с причиной (PLAN CP1 §в).

Наблюдаемо сейчас: кандидатов нет (`deus/*` 0, `.deus/worktrees` пуст, доски нет — R2.5). Применимость пина — к будущим удалениям и фикстурам I2/I5.

