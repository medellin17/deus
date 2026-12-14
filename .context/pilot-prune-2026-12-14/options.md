# Пилот prune — варианты O1/O2 (CP2)

- Пилот: `pilot-prune-2026-12-14`
- HEAD: `f62eaa4`
- Дата: 2026-12-14
- O1/O2 собраны CP2 единолично из возвратов сессий; O2 — следующая стадия.

## O1 — Минимальный вариант
2026-12-14T18:56:46Z / 2026-12-14T18:58:09Z (сессия `ses_d8a15f5beffeS17PRa1dh6GaKr`)

### Состав

- Только worktree в `<project>/.deus/worktrees/<id>` (`worktree.ts:112`, `gitflow.ts:372-374`, `team.ts:2211-2212`; `recon.md:105`).
- Перечисление — porcelain; исключения до кандидатов: main worktree toplevel, bare, путь вне realpath `<project>/.deus/worktrees` → `skipped(outside-worktree-root)` (PLAN:682-683). Сейчас кандидатов 0: `.deus/worktrees` пуст, 7 внешних detached вне корня — R2.2.
- `pruneWorktrees` не используется (только админ-записи исчезнувших, `gitflow.ts:93-95` R1.7).
- Базис M-14: новейший mtime файла рекурсивно, walk no-follow симлинков, `.git` по имени на любой глубине исключён, ошибка входа → `skipped(invalid-basis)`, не mtime корня и не HEAD-дата; кандидат ⇔ `age > threshold` строго, ровно порог не кандидат; невалидный/будущий базис → `skipped`. Носители: каталог создаётся `worktree.ts:112,118`; age-примитива в раннере нет (R1.11 уточн. `recon.md:28`).
- Живость: чеклист CP1 fail-closed полностью (`recon.md:115-128`), доска readonly `openBoard` (`board.ts:1471-1475`); отсутствие/битость доски ⇒ inconclusive fallback git+card, ошибка источника на delete ⇒ 0 удалений exit 1, на dry-run `skipped` с причиной.
- Dry-run B (решён владельцем S5): без `--older-than` dry-run default 30d, ничего не мутирует/не создаёт `.deus/`/без lock (M-15, ветка до `ensureDeusDir` R1.2), печатает listed `kind|id|basisTs|reason` + threshold в хеше + prune-token `<issued>.<sha256>`; delete требует токен грамматика `^\d{1,12}\.[0-9a-f]{64}$`, `0 ≤ now−issued ≤ 3600` (3600 валиден, 3601/future/NaN exit 1 ноль удалений), TTL advisory, защита пересчёт под lock+recheck; `sourcesOk=false` abort до токена incl пустой; повтор старым токеном → mismatch exit 1.
- Удаление I3: `removeWorkdir` запрещён (`worktree.ts:149-166` `--force`+`rmSync`); только `git worktree remove` без `--force`, `rmSync` запрещён, ошибка git → `skipped`; предусловия: realpath внутри корня+porcelain+не main/bare; `status --porcelain` пуст; HEAD attached `symbolic-ref` и tip==HEAD; нет locked; per-item recheck под lock RunKind `prune` (`lock.ts:17` новое значение), занят → exit 1. Recheck: state-failure → `skipped`+continue exit 0; source-error → abort остатка exit 1 (уже удалённое не откатывается).
- Seam: новый `src/v2/prune.ts` селектор `selectPruneCandidates` чисто + адаптеры; union только kind `worktree`; CLI только парсит/печатает (SPEC §7 deletion test).
- CLI минимальная: `deus --prune [--cwd][--dry-run][--older-than][--prune-token][--help]`; без `--service-url`; точка вставки по R1.2; exit-матрица сокращённая (dry 0; delete валидным токеном 0; токен нет/чужой/протух/mismatch → 1 ноль; источник ошибка → 1 ноль; ввод/грамматика `^([1-9][0-9]*)([smhd])$` мусор → 1; lock занят → 1; allowlist всё прочее с `--prune` → 1, prune-флаги без `--prune` → 1).
- Чего нет: ветки `deus/*` не перечисляются/удаляются; сессии нет; merged-база в коде не нужна (пин master факт репо); внешние worktree не трогаются.

### Инварианты и цена

Инварианты держит:

- живые worktree не удаляются;
- зависимости не ломаются (unresolved ⇒ живы);
- main чист (только внутри `.deus/worktrees`);
- секреты не в артефактах (формат kind/id/путь/возраст/причина);
- без `--older-than` не удаляет;
- только listed предшествующего dry-run.

Цена — файлы:

- `prune.ts` новый;
- `cli.ts` правки;
- `lock.ts` одна строка enum;
- тесты `prune.test.ts`+`cli-prune.test.ts` новые;
- README A4.
- Без новых зависимостей. `gitflow`/`worktree`/`board` правки не нужны (`worktreePath`, конвенция, readonly `openBoard`). Docs вне allow — CP3.

Цена — тесты (ГИПОТЕЗА счёт): селектор ~6, перечисление ~5, удаление ~5, false-old 1-2, CLI таблично ~7; итого 25–35 кейсов + `npm test` (baseline 1572) + typecheck на волнах. Паттерны temp git `gitflow.test.ts:20-47`/`worktree.test.ts:12-45`, CLI spawnSync `cli-model.test.ts:12-29`.

Цена — часы (ГИПОТЕЗА): потолки PLAN W0≤1.5 W1≤1 W2≤0.5 W3≤8 W4≤4 W5≤2 итого ≤17; W3 мин: селектор/базис 1-1.5, перечисление+живость 1.5-2, I3 1-1.5, CLI+токен 1-1.5, I7 1-1.5, I8 0.5; W3≈5-8ч; W4 2-3, W5 1-2; итого ≤17 с запасом, но ядро (живость/базис/токен/lock) не сокращается.

### Риски

- Ложное удаление — главный (мягчение: ветка остаётся, восстанавливаемо из ветки в отличие от ветки/сессии; fallback отсутствие доски не доказывает смерть).
- Базис+симлинки (`node_modules` линк `worktree.ts:145` no-follow обязателен, иначе никогда не кандидат — безопасная сторона; реальный каталог с файлами делает базис свежим после сборки).
- Orphan-ветки копятся (вариант сдвигает проблему).
- Гонки закрыты хеш+TTL+lock+recheck, advisory не аутентификация same-uid.
- Горячий lock → exit 1 (под занятым lock никогда не выполнится).
- Walk цена на больших деревьях/`EACCES` → `skipped` массово безопасно.
- Живой список пуст объективно — доказательство в фикстурах.

### Обратимость

- Код — revert коммитов волн, хеш в merge-ledger, ветка пилота B1, push/merge запрещены до G-FINAL.
- Данные — worktree каталог необратим, но при предусловиях I3 код в ветке (porcelain пуст, tip==HEAD).
- Откат I1/I2/I3/I6 по карточкам.

### Условия правды

1. CP2 ратифицирует базис M-14 дословно.
2. Чеклист CP1 запинен, S3 verified как пин при 0 инстансов — применимость фикстурами.
3. Источники читаются или fail-closed (`sourcesOk` до токена, доска readonly).
4. `--cwd`==toplevel realpath иначе dry `skipped`/delete exit 1.
5. `git worktree remove` без `--force` поведение на фикстурах ГИПОТЕЗА до I3.
6. Токен B принят владельцем.

### Не закрывает A1-A5

По A1-A5 (SPEC:189-197):

- A1 только суженно (кандидаты worktree; на живом пусто).
- A2 НЕ закрыт в исходной формулировке — требуется сужение решением объёма CP2 (отказ от веток — решение объёма CP2, не D3-про-сессии; добровольное, S2 verified и база master есть), плюс пара dry-run→delete с токеном вместо одиночной команды; остаток ветки+сессии ручная уборка частично.
- A3 worktree-срез только.
- A4 полностью.
- A5 легче (нет `branch -d`/`session.remove`, поверхность prune+cli+lock строка).

## O2 — Полный вариант
2026-12-14T18:56:51Z / 2026-12-14T18:57:53Z (сессия `ses_d8a15f58fffeloH3ONNQGx6VP6`)

### Состав и seam

- Состав: 3 вида: worktree `.deus/worktrees` (S1); локальные `deus/*` смерженные в master; сессии условно только при подтверждённом I5 CP2+disposable. Вне состава: remote, vacuum `Board.prune` (доска только readonly-источник), cron, V1.
- Seam `prune.ts`: селектор чистый (вход порог/now/снимок/live CP1/merged/sourcesOk → candidate/protected/skipped с причинами; вид session в union только если CP2 подтвердил I5) + адаптеры перечисления (porcelain worktree; ветки for-each-ref+is-ancestor tip→master; доска readonly; сессии клиент §disposable) + удаления под lock per-item recheck (worktree remove без `--force`, `rmSync` запрещён; ветки только `-d` никогда `-D`/remote; сессии `session.remove`). CLI `cli.ts` ранний dispatch до `ensureDeusDir` рядом board (R1.2), форма `npm run v2 -- --prune`. State model без изменений; один писатель delete-путь.

### CLI-контракт

- Вариант B: dry-run default 30d без мутаций/lock/`.deus`, listed+prune-token `<issued>.<sha256>` (хеш строки `kind|id|basisTs|reason` + `threshold=<ms>`, now/issued вне хеша); delete `--older-than`+`--prune-token` требует валидный токен предшествующего dry-run того же порога, пересчёт под lock RunKind `prune` (занят → exit 1); mismatch/нет/чужой/другой порог/протух → exit 1 ноль удалений; `sourcesOk=false` abort до токена incl пустой; повтор тем же токеном → mismatch exit 1, новым пустым dry-run → exit 0.
- Грамматика `^([1-9][0-9]*)([smhd])$` мусор → exit 1; `=`-формы unknown exit 1. Allowlist с `--prune`: `--cwd`/`--prune`/`--older-than`/`--dry-run`/`--prune-token`/`--service-url`/`--help`, прочее exit 1 тест на флаг; обратно prune-флаги без `--prune` → exit 1; детект по explicit-полям; help/`-h` exit 0 всегда.
- `--service-url` new URL http/https непустой иначе exit 1 до перечисления; фабрика по `serviceUrl!==undefined`.
- Exit: dry 0 (пусто/skipped), delete валидным завершён 0 (пусто/per-item skipped), токен проблемы 1 ноль, ошибка источника delete 1 ноль всех видов, ввод 1, lock 1; recheck source-error после частичных → abort остатка exit 1 уже удалённое без отката, state-failure → skipped continue exit 0.
- Формат листа kind/id/возраст/причина без title/тел.

### Таблица: вид × базис × условие × инвариант

| Вид | Базис (timestamp) | Условие кандидата | Инвариант / защита |
|---|---|---|---|
| worktree | Новейший mtime файла рекурсивно, no-follow симлинков, `.git` по имени на любой глубине исключён, ошибка входа → `skipped(invalid-basis)`, не mtime корня и не HEAD-дата | porcelain + realpath внутри `<project>/.deus/worktrees` + не main/bare/не снаружи (симлинк-уход наружу → `skipped(outside-worktree-root)`) + `age > threshold` строго + не живой по чеклисту CP1 + `sourcesOk` + базис валиден и не будущий | Предусловия I3: `status --porcelain` пуст, HEAD attached `symbolic-ref`, tip==HEAD, нет locked, per-item recheck под lock; удаление `git worktree remove` без `--force`, `removeWorkdir` запрещён (`rmSync` запрещён) |
| ветки `deus/*` | committer date tip (не author date) | Только локальные; `age > threshold` строго; `is-ancestor(tip, refs/heads/master)`; не чекаунута ни в одном worktree (чекаунутая → `skipped` уже на перечислении); не живая по CP1; базис валиден и не будущий | Несмерженная никогда не кандидат, вкл. смерженную только в пилотную ветку; база master — пин CP1 (литерал `main` в PLAN переподписать на CP2); удаление только `branch -d`, никогда `-D`/remote; recheck под lock: живость ∧ ancestor ∧ не чекаунута |
| сессии (условно) | `time.updated` | `age > threshold` строго; целевой проект (list-фильтр + пост-фильтр `projectID`+`location.directory`, пины I2); не привязана к живому прогону (`executionRef` → run.json steps `sessionID`, R3); `parentID` пуст И нет перечисленных детей incl archived (корень с детьми protected); сама не archived (сама archived → protected; `time.archived` отсутствует) | Ошибка перечисления сессий на delete → abort до первого удаления всех видов exit 1; per-item recheck свежим get/list: parent пуст, детей нет incl archived, не привязана к живому, `time.archived` нет, `time.updated==basisTs` снимка — расхождение → `skipped`; вызовы с AbortSignal-дедлайном; удаление `session.remove` |

### Disposable-оговорка и подвариант без сессий

- S2 verified по типам (client 2.3.2 + `remove` прод) с runtime-пинами I2 (archived оба, parent по `Info.parentID` не входному null, cursor до falsy next, пост-фильтр проекта, fail-closed).
- Механизма в deus нет (`prune.ts` нет, флагов нет, `createOpenCodeClient` `client.ts:18-46` discover/ensure общий сервис, комментарий never spawns).
- Путь: `OpenCode.make({baseUrl})` при `serviceUrl!==undefined` + `--service-url` + внешне поднятый изолированный сервер (порт/temp HOME/auth в репо не описаны, R3 S2-4). Общий сервис запрещён для пилотного A2.
- CP2 обязан подтвердить доказанным внешним запуском до I5 или удалить узел+подписать D3.
- Подвариант без сессий: CP2 удаляет I5 из графа и board T2 до W3, union без session, A2 сужается D3-записью в `drift.md`, сессии non-goals, предикат `rg "session" prune.ts/prune.test.ts/cli-prune.test.ts` exit 1 нет совпадений = pass; экономия — I5+disposable-гейт.
- Зависимость S2/D3: гейт 1 — S2 типами закрыт CP1, пины I2; гейт 2 — disposable CP2 до W3 (подтвердить I5 доказанным запуском или удалить+D3); при риске в I5 эскалация steward, новое D3, не тихий объём; независимые ветки при D3 идут, I6 от I4 напрямую после перерисовки графа.

### Цена

- Прод: 3 файла (`prune.ts` новый, `cli.ts`, `lock.ts` строка) + 2 теста; без новых зависимостей; паттерны temp git + fake client sessions/executor тесты.
- Часы (ГИПОТЕЗА), W3 по карточкам: I1 0.75-1.25, I2 1.5-2.25, I3 0.75-1.25, I4 0.5-0.75, I5 1.5-2.5 (+0.5-2 disposable proof), I6 1.25-2, I7 1-1.75, I8 0.5-1, I9 0.5-1; итого W3 полный ≈8.3-13.8ч (с disposable до 15.8), без сессий ≈6.8-11.3ч.
- Кап миссии `max_hours` 18 wall W0→G-FINAL; пин плана W3≤8 итого≤17 (PLAN §1.7); полный в нижнем краю еле ≤8 W3, середина ломает пин к границе 18; рычаги CP2: D3 без сессий, переразбивка W3 на два батча с гейтом, бюджетный D3 пересмотр W4/W5; `max_waves=3` считает только change/drill батчи W3/W4.

### Риски и обратимость

Риски:

- Гонки: токен+пересчёт под lock+recheck, TOCTOU окно сужено до операции, окно дочерней сессии — тест.
- False-old: worktree свежий файл ⇒ молодой безопасно, активность без mtime/часы ⇒ ложные против предпосылок+чеклист; ветки committer устойчив к author-правкам, rebase омолаживает безопасно; сессии семантика `updated` runtime не доказана.
- Project-скоуп сессий: `project` vs `projectID` в `.d.ts` не раскрыт, пост-фильтр обязателен, ошибка = чужие сессии, тест «чужая не перечислена» в I5/I7 fake.
- Disposable — единственный внешний неизвестный.
- Пин master vs литерал `main` в PLAN.
- Доски нет — fail-closed даст dry-run пустой+`skipped(source-error)` на живом, A1 не ломает, нюанс в README.
- Токен не секрет/не аутентификация same-uid.

Обратимость:

- W0-W2 revert evidence; I1-I2 revert без удаляющей способности у I2; I3-I6 коммит-единицы revert в ledger, delete только фикстуры до A1/A2 (данные пересоздаваемы).
- Необратимо только удалённые объекты: worktree восстанавливается из ветки (I3 раньше I4), ветка `-d` достижима из master/reflog но без гарантии, `session.remove` необратима (только disposable).
- После G-FINAL код revert, удалённые живые объекты — нет.

### Покрытие A1-A5

- A1: I2+I6, фикстурный FS-снапшот (CL1).
- A2: I2-I6, пара dry-run токен→delete только фикстура `--cwd`, сессии только disposable, сужение при D3, merge только пользователь; F4: A2-чек = dry-run+токен+delete.
- A3: тесты I1-I6+I7, полный ≥1572+новые, typecheck.
- A4: I8 README всегда + docs гейт CP2/CP3: расширить `workspace` (новый хеш) или waiver+follow-up CP3, иначе I8 падает.
- A5: diff 3 прод файла, gate/merge не тронуты, I9 a5-review+скан секретов+аудит моделей, CP4 человек, ревьюер≠автор где совместимо.

### Факты-опоры и ГИПОТЕЗА

Факты-опоры: см. ссылки в составе/таблице (S1/S2/S3 CP1, R1.2, R3, `client.ts:18-46`, пины I2, PLAN §1.7).

ГИПОТЕЗА:

- часы — диапазоны, не замер;
- committer-базис: механизм `for-each-ref` — гипотеза пина, сам базис запинен;
- runtime умолчания сессий file-only не доказаны;
- рецепт disposable отсутствует — гипотеза выполнимости;
- false-old сценарии — рассуждение.

Условие выбираемости на CP2: S1-S3 как есть; CP2 переподписывает master одной строкой; CP2 решает I5/disposable до W3 доказанным запуском или D3; прогноз §1.7 либо подтверждён меньшим планом CP3, либо D3-пересмотр. Без любого — описание, не одобренная ветка.
