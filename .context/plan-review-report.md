VERDICT: pass
Rework: plan=1 card=0 verify=0 gate=0 scout=0

# Канонический отчёт ревью PLAN.md пилота `deus --prune` — раунд 4 / S3 round4 (fan-in трёх узлов, plan_rework=1, микро-дельта)

- Репозиторий: `/mnt/disk-e/vibecoding/Project-Systems/deus/`; объект — микро-fix дельты `PLAN.md` (1226 строк после микро-fix, owner S5 «ок»), `SPEC.md` (confirmed, без изменений). Агрегатор: opencode-go/muse-ember-1.1-free.
- Этот файл перезаписывает канон раунда 3. Канон r3 `.context/plan-review-report.md` (C×0 / Major×1 / Minor×13, чеклист ×14) прочитан целиком перед перезаписью и использован для таблицы закрытия ниже.
- Источники раунда 4 (прочитаны целиком):
  - `.context/plan-review-spec-r4.md` — угол 1/3, **pass**: Critical×0, Major×0, Minor×1 (R4-S1). Закрыты R3-S1, R3-S2+R3-1, R3-S3; гейт `sourcesOk` со spec-стороны.
  - `.context/plan-review-safety-r4.md` — угол 2/3, **pass**: Critical×0, Major×0, Minor×4 (R4-S2…R4-S5). Закрыты R3-2…R3-6 по существу, сверка с кодом якорей (`cli.ts`, `client.ts`, `executor.ts`, `http.ts`, типы SDK).
  - `.context/plan-review-execution-r4.md` — угол 3/3, **pass**: Critical×0, Major×0, Minor×1 (E-R4-E1). Major E-R3-1 закрыта; цепочка DR3 variant A достижима по всем звеньям.
- Правило сведения: union по ключу (файл, проблема), дедуп с сохранением всех источников; severity при слиянии не смягчается (максимум). Узлы r4, `PLAN.md`, `SPEC.md`, код этим агрегатором не правились.
- `Type: mechanical` отсутствует у всех карточек (`PLAN.md:27-31`, safety r4) — находок по этому основанию нет ни у одного узла.
- **«C/M нет → переход в S6 разрешён; Minor не блокируют, фиксируются для исполнителей карточек».**

## Сводка чисел

| Источник | Critical | Major | Minor | Всего |
|---|---:|---:|---:|---:|
| Узел spec r4 (R4-S1) | 0 | 0 | 1 | 1 |
| Узел safety r4 (R4-S2…R4-S5) | 0 | 0 | 4 | 4 |
| Узел execution r4 (E-R4-E1) | 0 | 0 | 1 | 1 |
| **Сырой union до дедупа** | **0** | **0** | **6** | **6** |
| **Канон после дедупа** | **0** | **0** | **5** | **5** |

Дедуп схлопнул ровно одну пару (6 − 5):

1. `R4-S1 (spec) + R4-S2 (safety)` → Minor «recheck source-error не сведён в §1.2:175 / предусловиях I3–I5 / exit-матрице I6» (общая проблема и пересекающиеся файлы `PLAN.md:167-169,712-718,803-807,868-869`). Оба источника — Minor, максимум не меняет класс. Детали обоих сохранены в объединённой записи ниже: spec-угол дал `PLAN.md:175` «ноль удалений» без квалификатора фазы и отсутствие строки recheck в матрице; safety-угол дал карточки I3/I5 «любое → skipped» включая падение свежего get/list.

Сходимость: канон ниже — ровно Minor×5 (R4-S1+R4-S2; R4-S3; R4-S4; R4-S5; E-R4-E1). Каждый сырой ID узлов r4 упомянут ровно один раз как источник канонической находки. Major раунда 3 (E-R3-1) закрыта по доказательству execution r4 и в канон не переносится — severity не смягчалась, находка закрыта существом.

## Таблица закрытия чеклиста канона r3 ×14

Конвенция (как в r3): **closed** = существо пункта чеклиста r3 закрыто в микро-fix по доказательству узлов r4; остаток, где есть, оформлен новым Minor r4 и старый ID не переоткрывает. **partial** — только E-R3-2: существо (модель в проверке DR2) закрыто, но литеральный путь в плане неверен, поэтому буквальный ассерт недостижим без однострочного пина E-R4-E1. Open×0.

| ID r3 (чеклист канона r3) | Статус r4 | Доказательство (PLAN / код, строки после микро-fix) | Остаток |
|---|---|---|---|
| E-R3-1 [Major] — DR3 маркер/лог вне git-корня, `deus.json` в initial, porcelain ×3 | **closed** | Раскладка `BASE/FIX/OUT`, маркер/лог `$OUT/marker`, `$OUT/dr3.log` `PLAN.md:1026-1028`; goal только `$OUT/marker` `PLAN.md:1034-1035`; run1-редирект `$OUT/dr3.log` `PLAN.md:1040`; `deus.json` до initial commit и в нём `PLAN.md:1015-1017,1031-1032`; porcelain перед run1/run2/run3 `PLAN.md:1037-1039,1045,1047`; контроль `test ! -e $FIX/marker && test ! -e $FIX/dr3.log` `PLAN.md:1052-1053`. Код: dirty-check `src/v2/team.ts:2959-2967`, `gitflow.ts:377-379`; `.deus/` игнорируется `store.ts:440-443` | — |
| R3-S1 — same-run фразы §1.3.6/I3 под вариант B | **closed** | §1.3.6 дословно по рецепту: «только из `listed` предшествующего dry-run с равным пересчитанным снимком» `PLAN.md:190`; I3 `PLAN.md:706-708`. Остаток grep «этого/того же запуска» — только отрицание старой семантики `PLAN.md:139` и корректная клауза пересчёта `:190` | — |
| R3-S2+R3-1 — токен: грамматика, диапазон, advisory-статус, issued вне хеша | **closed** | Грамматика `^\d{1,12}\.[0-9a-f]{64}$` `PLAN.md:159`; `0 ≤ now − issued ≤ 3600` `PLAN.md:160`; malformed-классы (future, NaN/нечисло, нет точки, пустой hash, 3600 валиден / 3601 exit 1) `PLAN.md:160-161`; issued вне sha256 и честный advisory-статус `PLAN.md:162-164`; I6 `PLAN.md:794,798-801`; тесты I7 `PLAN.md:865-866`, `now` инжектится `PLAN.md:859` | — |
| R3-S3 — точка половины §1.8 = T1+T2; скоуп капа `max_waves` | **closed** | §1.7 точка T1+T2 и сверка на ней `PLAN.md:280-283`; §1.8 повторяет и отвергает «≥3 из T1–T6» `PLAN.md:295-296`; кап считает только change/drill-батчи W3/W4 `PLAN.md:263-267` при общем определении волны `PLAN.md:261-262` | — |
| R3-2 — гейт `sourcesOk` до токена (пустой снимок); source-error vs state-failure в recheck + 2 теста | **closed** | §1.2 гейт до токена включая пустой снимок `PLAN.md:165-167`; разведение recheck source-error→abort+exit 1 / state-failure→`skipped`+continue `PLAN.md:167-169`; повтор I6 `PLAN.md:833-834`; селектор `PLAN.md:651-653,665`; тесты I7 `PLAN.md:867-869`. Код-источник: доска вниз бросает `not_found` (`src/v2/board.ts:1470-1475`), т.е. source-error, не пустое множество. Совместим со SPEC S2/S3 (`SPEC.md:54-62`): при живом источнике пустой delete → exit 0 `PLAN.md:173-174,804` | Minor R4-S1+R4-S2 (карточки/матрица/§1.2:175 не синхронизированы) |
| R3-3 — `--service-url` валидация, ветка `!== undefined`, AbortSignal-дедлайн, auth-рецепт + тесты | **closed** | Валидация `new URL()` http/https непустой → exit 1 до перечисления `PLAN.md:831-833`; ветка строго `serviceUrl !== undefined` `PLAN.md:770-772`; deadline list/remove по паттерну executor `PLAN.md:773-774`; auth-рецепт disposable `PLAN.md:433-436`, CL1 `PLAN.md:1104-1111`; тесты `PLAN.md:872-873`. Код: `ClientOptions.baseUrl` обязателен, `headers` опционален, `signal` есть в типах SDK; общий путь с deadline+auth `src/v2/client.ts:18-45`, паттерн `executor.ts:182-198,435-436` + `http.ts:43-100` | Minor R4-S3 (хелпер/бюджет не названы; `session.get` вне deadline-фразы) |
| R3-4 — allowlist: пины help/`-h` и `=`-форм; детект по seen-set/explicit + тесты | **closed** | Механика seen-set/explicit, help «побеждает, exit 0», `=`-формы `unknown option` exit 1 `PLAN.md:826-830`; allowlist с `--help` `PLAN.md:813-815`, обратные комбинации `PLAN.md:823-824`; тесты I7 `PLAN.md:870-871`. Код: help немедленный exit 0 внутри парсера `src/v2/cli.ts:326-329`; `=`-форм нет как класса, любой неизвестный `-…` → exit 1 `cli.ts:609-610` | Minor R4-S4 (seen-set в парсере ещё нет; `--board-actor main` value-blind; help позиционно) |
| R3-5 — walk базиса: без симлинков, ошибка входа → `invalid-basis`, `.git` по имени + тест | **closed** | I1 `PLAN.md:656-661`: walk не следует симлинкам, `.git` по имени на любой глубине, ошибка входа (EACCES/ENOENT-гонка) → `skipped(invalid-basis)`, молчаливый max запрещён; тест `PLAN.md:874`. Walk строится в `prune.ts` (Write-scope I1 `PLAN.md:663`), противоречий с кодом нет | Minor R4-S5 (исход dangling/loop-симлинка не определён) |
| R3-6 — состав session-recheck поименно + тест «дочерняя между снимком и remove» | **closed** | I5 `PLAN.md:775-778`: свежий get/list — `parentID` пуст, детей нет включая archived, не привязана к живому прогону, `time.archived` отсутствует, `time.updated == basisTs`; дубли на перечислении `PLAN.md:760-763`; тест `PLAN.md:875`. Поля есть в типах SDK (`SessionInfo.parentID`, `time.archived`), `session.get` возвращает тот же `SessionInfo` | — |
| E-R3-2 — модель в проверке DR2; CP3 «плановые пины»; источник аудита I9/CL2 поименован | **partial** | DR2-проверка требует модель каждой фикстуры `PLAN.md:1005`; CP3 «плановые пины… не „фактические"» `PLAN.md:614` согласно §0 `PLAN.md:35-36`; источник поименован §0 `PLAN.md:37-39`, I9 `PLAN.md:924-927`, CL2 `PLAN.md:1146-1148`; поле есть на объекте state `pipeline.ts:537,546` | **Minor E-R4-E1**: путь `run.json.state.model` (`PLAN.md:1005`) неверен — верно `run.json.model` (`saveRunState` пишет state без обёртки, `pipeline.ts:126-133`) |
| E-R3-3 — DR1: RUNID после step-start poll + `test -n`; верификация PGID перед kill | **closed** | RUNID только после step-start poll + `test -n "$RUNID"` `PLAN.md:950-954` (каталог прогона гарантирован: `runDir` до цикла шагов `pipeline.ts:509-510`, step-start `cli.ts:950-951`); `kill -0 -$PGID` → перезахват pgid по pid при фейле → `kill -9` `PLAN.md:955-958` | — |
| E-R3-4 — DR3 kill только после маркера; poll 2 с, кап 5 мин | **closed** | Poll 2 с: сначала board `running`, затем `$OUT/marker`; нет маркера за 5 мин → drill невалиден; `kill -0` → `kill -9` `PLAN.md:1041-1044`. Основание: `running` ставится до executor (`team.ts:2320` vs `2344`), маркер создаётся в начале `sleep 600` `PLAN.md:1035`; метка маркера < метки kill в Проверке `PLAN.md:1049` | — |
| E-R3-5 — DR2 точный poll-паттерн + id первого change-шага для (г) | **closed** | Полный step-start паттерн `^\[[0-9]+\] \S+ \(<agent>\) \.\.\.` `PLAN.md:987-989`; для (г) — id первого change-шага, не skip-строки resume `PLAN.md:989-990`. Код: step-start `cli.ts:950-951`, skip `cli.ts:953-954`, gate `cli.ts:961-962` полный паттерн не матчат | — |
| E-R3-6 — G-FINAL: merge вторым/`--grep` + `ls-files` по ledger | **closed** | Merge второй в логе или `--grep` по хешу из ledger + `git ls-files --error-unmatch …/merge-ledger.md` exit 0 `PLAN.md:1169-1172`; финальный ledger-коммит на main сохранён как «Как» `PLAN.md:1166-1167` и предикату больше не противоречит | — |

Итог таблицы: **closed×13, partial×1, open×0**, всего 14 пунктов чеклиста канона r3. Единственная partial — E-R3-2 на литеральном пути ассерта; все остатки сведены в Minor r4 ниже и ни один не переоткрывает старый ID и не создаёт Major.

## Находки Critical / Major

Нет. Critical×0, Major×0 после дедупа. Бывшая [Major] E-R3-1 закрыта доказательством таблицы выше (пути вне git-корня, `deus.json` в initial, porcelain перед run1/run2/run3) и цепочкой DR3 по звеньям в execution r4 §2 — не смягчением severity.

## Находки Minor (после дедупа, ×5)

### [Minor] R4-S1+R4-S2 | Recheck source-error не сведён в §1.2:175, предусловиях I3/I4/I5 и exit-матрице I6 | `PLAN.md:175` vs `PLAN.md:167-169,868-869`; `PLAN.md:712-718,775-778,803-807` — класс: plan

- Источники: spec r4 (R4-S1) + safety r4 (R4-S2), дубль схлопнут, детали обоих сохранены.
- Суть: микро-fix запинил в §1.2 разведение фаз — source-error в recheck → abort оставшихся + exit 1, уже удалённое не откатывается (`PLAN.md:167-169`), тест I7 «доска умирает между перечислением и recheck 2-го объекта → 1-й удалён, остальные на месте, exit 1» (`PLAN.md:868-869`). Но карточки-исполнители читают иначе: соседняя строка `PLAN.md:175` «ошибка любого источника на delete — fail-closed exit 1, ноль удалений» без квалификатора фазы буквально противоречит частичным удалениям; exit-матрица I6 не имеет строки recheck source-error (есть «per-item skipped → 0» `PLAN.md:804` и «ошибка источника/перечисления → 1, ноль удалений» `PLAN.md:806`); предусловия I3 безусловны «любое нарушено → `skipped(reason)`», включая per-item recheck живости п.5 (`PLAN.md:712-718`), та же форма у I4/I5 «любое расхождение → `skipped`» (`PLAN.md:775-778`, включая падение свежего get/list).
- Почему Minor: нормативные §1.2 `PLAN.md:167-169` и тест `PLAN.md:868-869` пинят правильное поведение, опасного пути нет — при мёртвом источнике объект на своём recheck не удаляется в обеих трактовках, живое не удаляет ни одна. Вред — ложный exit 0/продолжение цикла по `skipped`, ровно класс вреда исходного R3-2(b). Гейт R3-2 закрыт только для перечисления.
- **Требуемый однострочный пин при build — карточки I3/I4/I5/I6 + §1.2:** «В I3/I4/I5, §1.2:175 и exit-матрице I6: source-error источника в recheck → abort остатка цикла + exit 1 (уже удалённое не откатывается; „ноль удалений“ — только фаза перечисления), state-failure объекта → `skipped` + continue; в матрицу `PLAN.md:803-807` добавить строку recheck source-error.»

### [Minor] R4-S3 | Deadline без хелпера/бюджета; `session.get` вне формулировки «list/remove» | `PLAN.md:773-774,776` vs `src/v2/http.ts:43-55`, `src/v2/executor.ts:182-198,435-436` — класс: план + код якоря

- Источник: safety r4 (R4-S3).
- Суть: запинено «с AbortSignal-дедлайном (паттерн `executor.ts:435-436`)», но не названы ни `withRequestDeadline` (`http.ts:43-55`, дефолты `http.ts:1-3`), ни числовой бюджет. Паттерн executor — `cleanupRequest` с deadline от step-таймаута (`executor.ts:164-198`), в prune шага нет: реализатор выберет бюджет сам. Отдельно: recheck запинен «свежий get/list» (`PLAN.md:776`), а deadline-фраза покрывает только list/remove — `session.get` без signal на мёртвом url висит, держа lock.
- Почему Minor: недостижимый url всё равно упирается в list на перечислении (тест `PLAN.md:873` зелёный при любом разумном бюджете); вред — только доступность запуска под lock, не корректность удалений.
- **Требуемый однострочный пин при build — карточка I5:** «Все session-вызовы (list/get/remove, включая `session.get` recheck) — через `withRequestDeadline(undefined, now+DEFAULT_HTTP_TIMEOUT_MS, …)` (`http.ts:43-55`), бюджет назван в I5.»

### [Minor] R4-S4 | Seen-set в коде нет; `--board-actor main` value-blind; «help всегда побеждает» позиционно | `PLAN.md:826-830,871` vs `src/v2/cli.ts:315,326-329,609-610,305,445-447,107-126` — класс: план + код якоря

- Источник: safety r4 (R4-S4).
- Суть: (а) план ссылается на «seen-set/explicit-поля (`*Explicit`, `cli.ts:107-126`)» как на существующий механизм, но seen-set в парсере отсутствует (`cli.ts:315` — только `positional`), а `*Explicit` покрывают 7 полей из ~73. Единственный value-blind флаг — `--board-actor`: дефолт `"main"` (`cli.ts:305`), присваивание `cli.ts:445-447`; явный `--board-actor main` без seen-set неотличим от отсутствия. Тест I7 пинит только `--pipeline build` (`PLAN.md:871`, покрыт `pipelineExplicit`). (б) «Help всегда побеждает» (`PLAN.md:828-829`) неточно позиционно: неизвестный флаг до `--help` бросает раньше (`cli.ts:609-610` против `326-329`), help до него — exit 0.
- Почему Minor: пропущенный флаг не исполняет свою операцию — prune-ветка диспетчеризуется до прочих обработчиков, board/team-мутаций не вызывает; обе ветки help — без исполнений. Страдает честность allowlist, не безопасность удалений.
- **Требуемый однострочный пин при build — карточки I6/I7:** «I6: добавить seen-set в `parseArgs` на каждый case флага (не опирать детект на 7 `*Explicit`); I7: тест `--prune --board-actor main` → exit 1; help-пин переформулировать — побеждает только если встречен до ошибки разбора.»

### [Minor] R4-S5 | Dangling/loop symlink: механизм «не следует» исход не определяет | `PLAN.md:656-659,874` vs тест I7 `PLAN.md:874` — класс: plan

- Источник: safety r4 (R4-S5).
- Суть: walk «не следует симлинкам» + «ошибка любого входа → invalid-basis». Если реализация пропускает symlink-записи (`Dirent.isSymbolicLink`), dangling/loop не даёт ошибки: max по остальным файлам может быть старым → кандидат, тест `PLAN.md:874` краснеет. Если реализация `stat()`-ит каждую запись, dangling даёт ENOENT/ELOOP → invalid-basis, но это уже следование метаданным цели. Считается ли mtime самого симлинка (`lstat`) — тоже не сказано; три реализации — три исхода на одной фикстуре.
- Почему Minor: вред ложно-старого базиса ограничен C-01-предусловиями I3 (незакоммиченный симлинк в worktree — dirty → `skipped`); находка — про детерминированность теста, не про живые удаления.
- **Требуемый однострочный пин при build — карточка I1:** «Walk: симлинк-записи пропускаются и в max не участвуют (mtime симлинка не считается); dangling/loop (цель не stat-ится) = ошибка входа → `skipped(invalid-basis)`.»

### [Minor] E-R4-E1 | DR2: путь `run.json.state.model` не существует — верно `run.json.model` | `PLAN.md:1005` vs `src/v2/pipeline.ts:102-109,126-133,537,546` — класс: plan

- Источник: execution r4 (E-R4-E1), остаток E-R3-2.
- Суть: `saveRunState` пишет `JSON.stringify(state)` напрямую в `run.json` (`pipeline.ts:133`), `loadRunState` парсит файл как сам `RunState` (`pipeline.ts:109`). Поля `model` (`pipeline.ts:537,546`) лежат на верхнем уровне JSON. Буквальный ассерт `run.json.state.model == muse` даст `null` на корректном прогоне — ложный провал проверки DR2. Внутреннее противоречие: endpoint (б) того же плана использует верный верхний путь `run.json.mission.contractVersion` (`PLAN.md:994`).
- Почему Minor, не Major: endpoint DR2 достижим, пин `--model` в командах есть (`PLAN.md:983,993`), корректное значение читается из того же файла — вред ограничен ложным предикатом проверки, класс как у E-R3-6. Существо E-R3-2 закрыто.
- **Требуемый однострочный пин при build — карточка DR2:** «DR2 Проверка: `run.json.model` == `opencode-go/muse-ember-1.1-free` (не `.state.model`; `saveRunState` пишет state без обёртки — `pipeline.ts:126-133`).»

## Карта пинов по карточкам (вход для build, без повторного fan-in)

| Пин | Куда вносится при build |
|---|---|
| R4-S1+R4-S2 recheck source-error vs state-failure | I3, I4, I5 (предусловия), I6 (exit-матрица), §1.2:175 |
| R4-S3 deadline хелпер/бюджет + `session.get` | I5 |
| R4-S4 seen-set + `--board-actor main` тест + help позиционно | I6 (+ тест I7) |
| R4-S5 dangling/loop семантика walk | I1 |
| E-R4-E1 `run.json.model` | DR2 (`PLAN.md:1005`) |

## Допущения, на которых держится закрытие

1. Оператор same-uid; токен — advisory UX-guard от случайного stale-delete, не аутентификация (`PLAN.md:162-164`). Освежение `issued` правкой при неизменном снимке возможно по дизайну; чужой процесс с правом запуска CLI не чинится ни TTL, ни хешем. Грамматика+диапазон проверяются до сверки хеша (`PLAN.md:159-161`), часы одной машины, future-issued от skew падает в безопасную сторону (exit 1 → новый dry-run).
2. Доска вниз на delete — source-error конструктивно: `openBoard({readonly})` без доски бросает `not_found` (`src/v2/board.ts:1470-1475`). Состав `sourcesOk` задаёт I1/I2 (`PLAN.md:651-653,665`).
3. Recheck сессии — `get(candidate)` + `list(parentID=candidate, archived=вкл)`; окно после recheck до `remove` сужено до миллисекунд, но не закрыто конструктивно (client create lock prune не берёт) — принято как допущение, тест пинит «между снимком и remove».
4. Seen-set, гейт `sourcesOk`, walk — требования реализации к ещё не существующему `prune.ts`/парсеру (greenfield, Write-scope I1 `PLAN.md:663`), а не существующие механизмы; сверка r4 это прямо фиксирует, пины выше закрывают пробел до кода.
5. Цепочка DR3: одна shell-сессия оператора с заданными `BASE/FIX/OUT` и раскрытием `$OUT` в двойных кавычках `--board-goal` (`PLAN.md:1036`), git-идентификатор для initial commit — обычные предусловия exploratory-карточки, не дефект плана.

## Вердикт по гейту S6 (build)

**VERDICT: pass — Critical×0, Major×0, Minor×5 после дедупа (×6 сырых).**

«C/M нет → переход в S6 разрешён; Minor не блокируют, фиксируются для исполнителей карточек».

- Все три угла r4 — pass; чеклист r3 закрыт таблицей ×14 (closed×13, partial×1 на литеральном пути E-R3-2, open×0), Major E-R3-1 закрыта существом.
- Пять Minor после дедупа обязаны войти в карточки I1/I3/I4/I5/I6/DR2 однострочными пинами из записей выше в той же build-волне (плюс тест `--board-actor main` в I7 из R4-S4); повторного полного fan-in для них не требуется — достаточно сверки внесённых строк и тестов на этапе verify. Ни один Minor не открывает удаление живого и не блокирует переход в S6.
