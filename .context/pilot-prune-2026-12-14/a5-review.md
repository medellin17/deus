# A5 — diff-review ветки пилота против контракта (I9, стадия A)

- Карточка: I9 (PLAN.md:910-931), A5 manual из SPEC §8.
- Стадия: **A** — артефакт ревью. Запись CP4 в `drift.md` и коммит — стадия B, только после подтверждения владельца. На стадии A они **не выполнены** (см. блок CP4 ниже).
- Ревьюер: orchestrator session implementer, сессия `ses_d89aed870ffeljBRO6VwURrm3P` (текущая, свежая на эту задачу).
- Дата: 2026-12-14.
- Модель ревьюера: `opencode-go/muse-ember-1.1-free`.
- Независимость: ревьюер ≠ авторы I1–I8. Эта сессия код пилота не писала; ревью — только чтение diff/evidence и прогоны проверок. Ограничение PLAN I9 («если нет — фиксируется как ограничение») не понадобилось: свежая сессия доступна.
- Ветка: `pilot/prune-2026-12-14`, HEAD `d78e068ac95073de8c3e1af8d9fe9001f262b57f` (`d78e068 fix(docs): I8 README absent board fail-closed`).
- Источники контракта: SPEC §6 (защищённые поверхности, границы), §7/§8 (инварианты, A5), PLAN §0 + Scope I1–I8, mission invariants (`mission.json`/`contract.approved.json`), `adr.md` (пины CP2).

## 1. База diff (обе отметки)

- **Первичная база — запись B1 в `drift.md`:** `51f868760198ac3277476228a4f0f2f5d84cb98c`. Дословно из B1 (`drift.md:63`): «база HEAD до ветки: `51f868760198ac3277476228a4f0f2f5d84cb98c`». Именно эта база использована как основная (пин m-03 по заданию I9A).
- **Хеш коммита PLAN.md:** `39ef189bfd5afde03ab257bac46c7d7812a8b7ea` (коммит `39ef189 docs(pilot): утвердить PLAN.md пилота deus --prune (review pass)`). PLAN.md в формулировке I9 Scope называет базу «хеш коммита PLAN.md, записанный в B1/drift.md» — честно фиксирую расхождение формулировок: в B1 записан не сам хеш PLAN, а более поздний HEAD до ветки.
- Отношение баз: `39ef189` → `f62eaa4` (CP1) → `51f8687` (CP2, база B1) → `e5d1c89` (CP3) → волны I1–I8 → HEAD `d78e068`. Между хешем PLAN и базой B1 лежат только CP1/CP2-коммиты; их новые файлы — `.context/pilot-prune-2026-12-14/{adr.md,options.md,recon.md}` (плюс правки `drift.md`/`mission.json`, уже входящие в обе дельты).
- Следствие: основной diff `51f8687...HEAD` — 21 файл; diff от хеша PLAN `39ef189...HEAD` — те же 21 плюс 3 evidence-файла CP1/CP2 выше (всего 24). Вердикт от выбора базы не меняется: лишние три файла — evidence того же пилота, вне Scope I1–I8 нарушений нет ни в одной из дельт. Ниже предъявлен основной список целиком; дельта баз поименована.

### Полный список файлов основного diff

Команда: `git diff 51f868760198ac3277476228a4f0f2f5d84cb98c...HEAD --name-only` (21 файл, предъявлен целиком):

```
.context/pilot-prune-2026-12-14/baseline-tests.txt
.context/pilot-prune-2026-12-14/board-events.jsonl
.context/pilot-prune-2026-12-14/contract.approved.json
.context/pilot-prune-2026-12-14/contract.sha256
.context/pilot-prune-2026-12-14/doc-update-report.md
.context/pilot-prune-2026-12-14/drift.md
.context/pilot-prune-2026-12-14/merge-ledger.md
.context/pilot-prune-2026-12-14/mission.json
.context/pilot-prune-2026-12-14/model-snapshot.md
.context/pilot-prune-2026-12-14/plan.json
.context/pilot-prune-2026-12-14/wave-tests.log
SYSTEM_INVARIANTS.md
invariants/team.md
src/__tests__/v2/cli-prune.test.ts
src/__tests__/v2/prune.test.ts
src/v2/README.md
src/v2/cli.ts
src/v2/docs/files.md
src/v2/docs/team.md
src/v2/lock.ts
src/v2/prune.ts
```

Diff от хеша PLAN (`git diff 39ef189...HEAD --name-only`, 24 файла) = список выше + `.context/pilot-prune-2026-12-14/adr.md`, `.context/pilot-prune-2026-12-14/options.md`, `.context/pilot-prune-2026-12-14/recon.md`.

Статистика основного diff: 21 файл, 4838 insertions(+), 4 deletions(-) — все 4 удаления в файлах `mission.json` (1), `SYSTEM_INVARIANTS.md` (1), `src/v2/README.md` (1), `src/v2/lock.ts` (1); прод-поведение чужих модулей правками существующих строк не затронуто (см. §3).

## 2. Пофайловая сверка со Scope I1–I8 ∪ evidence ∪ PLAN.md

Проверка из карточки I9: `git diff --name-only <base>...HEAD` ⊆ Scope I1–I8 ∪ evidence ∪ `PLAN.md`. Результат по группам:

| Группа | Файлы | Основание в Scope |
|---|---|---|
| Прод-код (3) | `src/v2/prune.ts` (новый, 1175+), `src/v2/cli.ts` (256+/0−, только `--prune`), `src/v2/lock.ts` (1 строка: `RunKind` + `"prune"`) | I1 (селектор/типы), I2 (перечисление + lock-хелпер, только добавление `"prune"` в `lock.ts:17`), I3/I4 (удаления в том же модуле), I6 (CLI wiring) |
| Тесты (2) | `src/__tests__/v2/prune.test.ts` (1594+), `src/__tests__/v2/cli-prune.test.ts` (758+) | I1–I4 точечные тесты в тех же файлах; I6 — новый `cli-prune.test.ts`; I7 — `prune.test.ts` + `cli-prune.test.ts` |
| Docs (5) | `src/v2/README.md`, `src/v2/docs/files.md`, `src/v2/docs/team.md`, `SYSTEM_INVARIANTS.md`, `invariants/team.md` (C23) | I8: README всегда; `src/v2/docs/**` и инварианты — после расширения mission `workspace` на CP3 (пин 7 ADR, waiver отвергнут) |
| Evidence (11) | `.context/pilot-prune-2026-12-14/{baseline-tests.txt, board-events.jsonl, contract.approved.json, contract.sha256, doc-update-report.md, drift.md, merge-ledger.md, mission.json, model-snapshot.md, plan.json, wave-tests.log}` | CP3 (baseline/contract/model-snapshot/board-снимки), B1 (plan/board-events), волны W3 (wave-tests.log, merge-ledger, drift budget_50/80), I8 (doc-update-report) |
| PLAN.md (0) | — | Разрешён проверкой I9, но в diff от обеих баз отсутствует: PLAN.md закоммичен самим базовым коммитом `39ef189` и после этого не менялся |

Итого: 3 + 2 + 5 + 11 = 21 файл основного diff; каждый отнесён выше к карточке/evidence. Файлов вне объединения Scope ∪ evidence ∪ PLAN.md нет.

Замечания по составу:

- Day0-evidence `metrics.md` и `acceptance.md` в основной diff **не входят**: они закоммичены ещё до базы (Day0-коммит `b6349ed`), трекаются (`git ls-files` их показывает) и в пилоте не менялись. Это не пробел: сверка drift/metrics Day0 — drift в diff есть (CP3 + budget_50/80), metrics неизменен с базы.
- `mission.json` в diff — одна строка замены: расширение `workspace.allow` на `+SYSTEM_INVARIANTS.md`, `+invariants/**` на CP3 (пин 7 ADR), с новым хешем в `contract.sha256`. Расширение санкционировано CP3, не молчаливое.
- Незакоммиченное рабочее дерево (в `<base>...HEAD` **не входит**, зафиксировано как постороннее, не тронуто):
  - ` M .context/pilot-prune-2026-12-14/merge-ledger.md` — одна строка волны 9 (rework `d78e068`); относится к пилоту, но коммита HEAD не содержит — уйдёт на стадии B после CP4.
  - ` M BACKLOG.md` — чужие идеи вне пилота (сравнение с оркестратором, оптимизация токенов); в diff-ревью как постороннее, не тронуто.
  - `?? RESEARCH-CONDUCTOR-OPENCODE.md` — untracked, вне пилота, не тронут.

## 3. Проверка protected surfaces и неизменности gate/merge/V1

Protected surfaces по SPEC §6: `.git`, `.deus/board.db`, `.env*`, `*.pem`, `*.key`.

- `git diff 51f8687...HEAD --name-only | rg "\.git/|\.deus/board\.db|\.env|\.pem$|\.key$|board\.db"` → exit 1 (нет совпадений): ни одного защищённого файла в diff нет.
- `git ls-files | rg "board\.db|\.env|\.pem|\.key$"` → exit 1 (нет совпадений); `git ls-files --error-unmatch .deus/board.db` → exit 1 («did not match any file(s) known to git»): `board.db` в git не трекается. `.deus/` и `.context/` в `.gitignore` (строки 3 и 7) — доступ доски менялся только через CLI на B1/CP3, не правкой файла.
- Упоминания `board.db` в тестах/evidence — имена фикстур во временных каталогах тестов и список `protected_surfaces` в контракте, не сам файл поверхности.

Gate/merge-поведение:

- Файлов gate/merge-контура в diff нет: `rg "gate|pipeline|team\.ts|board\.ts|gitflow|mission\.ts"` по name-only → exit 1. Не тронуты: `pipeline.ts`, `team.ts`, `board.ts`, `gitflow.ts`, `mission.ts`, `worktree.ts`, `executor.ts`.
- V1 не тронут: `rg "orchestrator\.ts|src/dag/|src/state/|src/kb/"` по name-only → exit 1. Заморозка V1 по AGENTS.md соблюдена.
- В `prune.ts` удаление веток — только `["branch", "-d", name]` (`prune.ts:1161`): `rg -n -F '"-D"' src/v2/prune.ts` → exit 1; `rg "session"` по `prune.ts` + обоим тестам → exit 1 (пин 1 ADR: узла I5 нет, вида `session` в union нет).
- `lock.ts`: единственная правка — добавлен элемент `"prune"` в тип `RunKind`; логика `acquireProjectLock` не изменена.

### `cli.ts` — только `--prune` (huncks)

`git diff 51f8687...HEAD -- src/v2/cli.ts`: **256 insertions(+), 0 deletions(-)** — ни одна существующая строка не изменена и не удалена; gate/merge-логика файла физически не могла измениться. Все 8 hunks:

| # | Hunk | Что добавлено |
|---|---|---|
| 1 | `@@ -97,6 +97,15 @@` | Импорт из `./prune.ts` (`buildPruneSnapshot`, `deleteListedBranches/Worktrees`, `selectPruneCandidates`, `withPruneLock`, типы) |
| 2 | `@@ -179,6 +188,13 @@` | Поля `CliOptions`: `prune`, `olderThan`(+`Explicit`), `pruneDryRun`(+`Explicit`), `pruneToken`(+`Explicit`) |
| 3 | `@@ -266,6 +282,10 @@` | Строки help для `--prune/--older-than/--dry-run/--prune-token` |
| 4 | `@@ -309,13 +329,25 @@` | Дефолты новых полей + `seenFlags` (детект явного присутствия флага, не значения) в `parseArgs` |
| 5 | `@@ -602,6 +634,21 @@` | `case` парсера: `--prune`, `--older-than`, `--dry-run`, `--prune-token` |
| 6 | `@@ -613,6 +660,29 @@` | Allowlist-guard после разбора: с `--prune` разрешены только `--cwd/--prune/--older-than/--dry-run/--prune-token` (+`--help/-h` внутри парсера); обратно prune-флаги без `--prune` → `CliInputError` |
| 7 | `@@ -1781,6 +1851,186 @@` | Новый блок `runPrune` (+`parsePruneThresholdMs`, `buildPruneListing`, `printPruneListing`, TTL 3600, source-gate до токена) после `reportBoardError` |
| 8 | `@@ -2654,6 +2904,12 @@` | Диспатч в `main()`: `if (options.prune)` **до** `ensureDeusDir` и до board-ветки, `process.exitCode = runPrune(options)` |

Сверка с повесткой «парсер/allowlist/dispatch/runPrune»: hunks 4–6 — парсер/allowlist, hunk 8 — dispatch, hunk 7 — `runPrune`; hunks 1–3 — сопутствующие импорт/поля/help. Иного в `cli.ts` нет.

Зафиксированное отклонение (не gate-правка): `--service-url` отсутствует в парсере и allowlist `cli.ts`, хотя буквальный allowlist плана I6 его содержал. Основание — пин 1 ADR (сессий нет, фабрики сессий нет); отклонение задокументировано в `merge-ledger.md` (строка I6) и запинено тестом `cli-prune.test.ts` (unknown option → exit 1 в обеих комбинациях). Молчаливым не является — ниже как Minor/Info M-2.

## 4. Скан секретов по evidence

Команда (как в карточке I9): `rg -n "\.env|BEGIN .*PRIVATE KEY|api[_-]?key|ghp_|sk-|Bearer " .context/pilot-prune-2026-12-14` → exit 0, всего 4 строки. По паттернам честно:

| Паттерн | Совпадений | Что это |
|---|---|---|
| `\.env` | 2 | `mission.json:49` и `contract.approved.json:49` — имя `.env*` в списке `protected_surfaces` контракта. Упоминание имени, не значение. |
| `BEGIN .*PRIVATE KEY` | 0 | — |
| `api[_-]?key` | 0 | — |
| `ghp_` | 0 | — |
| `sk-` | 2 (ложные) | `recon.md:32` и `recon.md:36` — подстроки `disk-e` (di**sk-e**) и `task-01` (ta**sk-**01); проверено `rg -o`: только `disk-e`, `task-01`. Токенов нет. |
| `Bearer ` | 0 | — |

Итог: значений секретов в evidence нет; все совпадения — имена/упоминания и ложные подстроки. Спорного для steward нет, флаг steward не требуется. Скан выполнен до создания этого артефакта; сам артефакт цитирует паттерны как текст — будущие сканы будут матчить его как упоминания. Инвариант SPEC §7 п.4 («секреты не попадают в артефакты») по evidence пилота соблюдён.

## 5. Финальный аудит моделей W3

Источник по плану: строки dispatch «вызов: карточка, модель» в `wave-tests.log`. Факт: таких строк 7; для I3 и I4 строки нет (проверено `rg -n "вызов:"` и поиском по всему evidence — упоминаний модели для I3/I4 нет). Поэтому сверка двухслойная: лог-строки — где есть; реконструкция из секций лога + `merge-ledger.md` — где строки отсутствуют, источник указан честно.

| Карточка | Dispatch-строка в wave-tests.log | Реконструкция (если строки нет) | Модель по источнику |
|---|---|---|---|
| I1 | `:1` «вызов: карточка I1, модель opencode-go/muse-ember-1.1-free» | — | ✅ лог-доказано |
| I2 | `:26` «вызов: карточка I2, модель …» | — | ✅ лог-доказано |
| I2-rework | `:123` «вызов: карточка I2-rework, модель …» | — (сверх I1–I8, коммит `057edeb`) | ✅ лог-доказано |
| I3 | **отсутствует** | секция `## I3` (`:225`), ledger строка 4, коммит `f3e40c4` | ⚠️ по логу не доказано; противоречащих данных нет, пин заявлен оркестратором (механизм пина ADR пин 2) |
| I4 | **отсутствует** | секция `## I4` (`:338`), ledger строка 5, коммит `ea1af3b` | ⚠️ по логу не доказано; противоречащих данных нет |
| I5 | узла нет | удалён пином 1 ADR CP2 (сессии вне объёма) | вызовов не ожидается |
| I6 | `:458` «вызов: карточка I6, модель …» | — | ✅ лог-доказано |
| I7 | `:488` «вызов: карточка I7, модель …» | — | ✅ лог-доказано |
| I8 | `:501` «вызов: карточка I8, модель …» | — | ✅ лог-доказано |
| I8-rework | `:512` «вызов: карточка I8-rework, модель …» | — (сверх I1–I8, коммит `d78e068`) | ✅ лог-доказано |

Ассерт: все 7 имеющихся dispatch-строк — ровно `opencode-go/muse-ember-1.1-free`, иных моделей в логе нет. CP2-освобождения не существует: пин 2 ADR выбрал субъекта-оркестратора **с** пином модели на каждый вызов (не освобождение от пина). Для I3/I4 модель логом не доказана — это пробел evidence (Minor M-1), а не доказанное нарушение: секции и ledger подтверждают сами волны, но не модель их исполнителя; опора остаётся на механизм пина харнесса оркестратора. Полный аудит «все вызовы, включая deus-сессии drills» — карточка CL2 по плану; здесь сверены только вызовы карточек I1–I8 (волны W3).

## 6. Прогоны на ветке

- `npm test` → **exit 0**; tests 1661, suites 231, pass 1661, fail 0 (`duration_ms 71304.80775`, ≈71 с). Совпадает с I7-числом: baseline 1572 + пилотные 89 = 1661 (I8-rework тестов не добавлял).
- `npm run typecheck` → exit 0 (дополнительная сверка ревьюера).
- sha256-sweep миссии: `sha256sum .context/pilot-prune-2026-12-14/mission.json` = `038a6b2e2f766c86698f93c345667736c08504322f9611114d668ce03d3960c0` — совпадает с CP3 (`drift.md`, `contract.sha256`). Хеш миссии в ходе волн не дрейфовал.

## 7. Вердикт ревью (стадия A)

**Чисто по контракту A5**, с Minor-замечаниями (ни одно не блокирует CP4 само по себе; решение — за владельцем на CP4):

- **M-1 (Minor, evidence):** в `wave-tests.log` нет dispatch-строк для I3 и I4; модель этих двух волн логом не доказана (остальные 7 строк — пин соблюдён; CP2-освобождения нет). Рекомендация на будущее: писать dispatch-строку для каждой волны; задним числом строки не дописываются.
- **M-2 (Minor/Info, задокументированное отклонение):** `--service-url` отсутствует в парсере/allowlist `cli.ts` против буквального allowlist плана I6; основание — пин 1 ADR, запинено тестом и строкой ledger I6. Поведение fail-closed (unknown option, exit 1), риска нет.
- **M-3 (Info, формулировки):** I9 Scope называет базу «хеш коммита PLAN.md, записанный в B1», а B1 записал поздний HEAD до ветки (`51f8687`). В артефакте обе базы приведены, основная — B1 (m-03); дельта баз — только 3 evidence-файла CP1/CP2, вердикт не меняется.

Подтверждено ревью: diff ⊆ Scope I1–I8 ∪ evidence ∪ PLAN.md (21 файл поименно в §1–2); protected surfaces не тронуты, `board.db` вне git; `cli.ts` — только аддитивные `--prune` hunks (парсер/allowlist/dispatch/runPrune), gate/merge-логика не изменена; V1 не тронут; секретов-значений в evidence нет; `npm test` exit 0 (1661 pass); sha миссии совпадает с CP3.

## 8. Блок CP4

**CP4 confirmed пользователем 2026-12-15 (подтверждение ознакомления с diff-review A5).**

- Стадия A: этот артефакт был ПРОЕКТом, блок CP4 ожидал подтверждения, запись в `drift.md` и коммит не делались.
- Стадия B: подтверждение владельца зафиксировано записью CP4 в `drift.md` («подтверждено пользователем 2026-12-15»). Done-условие карточки I9 (m-02) выполнено парой «артефакт `a5-review.md` + запись CP4 в `drift.md`». Замечания §7, включая Minor M-1 (нет dispatch-строк I3/I4 в `wave-tests.log`), сохранены как есть — история не переписывается.
- A5 manual закрыт для CL1 ссылкой на этот артефакт и запись CP4; RB1 теперь разблокирован (граф PLAN: I9+CP4 → RB1).
