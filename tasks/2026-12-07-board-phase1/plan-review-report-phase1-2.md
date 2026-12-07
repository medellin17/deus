VERDICT: pass

# Повторное ревью PLAN.md — phase 1 (board core)

> Дата: 2026-12-06
> SPEC: [`SPEC.md`](../SPEC.md) — `Status: confirmed`, `Scope: phase 1 — board core`
> PLAN: [`PLAN.md`](../PLAN.md) — `Status: reworked — ready for re-review`
> Baseline: HEAD `60c3c8f`
> Предыдущий отчёт: `.context/plan-review-report-phase1.md`
> Defect class: — (fail не требуется; новых Critical/Major нет, новые Minor — plan-level)
> Метод: повторная сверка фактического текста плана с находками первого отчёта,
> затем проходы 0/A–E3 и сведение в F. Делегирования не было; мини-стек и
> Q1/Q3/Q4/Q5 не переоткрывались.

## Итог

**0 [Critical], 0 [Major], 3 [Minor] (новые).** Все находки первого отчёта
закрыты фактическим текстом `PLAN.md`: Major 1 (ready parity и потолок 1000) и
Minor 2–5b. План готов к реализации. Новые Minor не блокируют карточки: два из
них касаются точности границ C1/C6, один — traceability печати
`awaiting_spec=<n>`.

Первый отчёт требовал один источник списка задач команды и parity-тест на
большой доске. В C1 это теперь зафиксировано: `listTeamTasks(source, teamId)`
без `limit`, им пользуются `selectReadyTasks`, `planTeamTasks` и graph-путь C2;
`limit: 1_000` в плане остался только в описании старого поведения и отката.

## Закрытие находок первого отчёта

| # | Находка первого отчёта | Статус | Где закрыто в `PLAN.md` |
|---|---|---|---|
| Major 1 | Ready parity ломается на доске >1000: `selectReadyTasks` и граф получают разные списки задач | **Закрыта** | C1 «Что?» (стр. 225–241) и «Как?» шаги 4–6 (стр. 278–302): единый `listTeamTasks(source, teamId)` = `source.list({ teamId })` без `limit`; `selectReadyTasks`/`planTeamTasks` только через него; parity-тест на 1001+ задаче с `done`-зависимостью и ready-задачей за старым потолком, проверка ID/порядка/`nodes[].ready`; C2 (стр. 333–334, 355–357, 392–394) — graph-путь тоже через `listTeamTasks`; §1.8 (стр. 168–181) — потолок снят осознанно; C6 (стр. 712–714, 738–739) — team видит все задачи, `awaitingSpec` считается по полной доске. `grep "limit: 1_000"` по PLAN даёт только описание старого поведения/отката/инварианта (стр. 171, 310, 867 и т.п.), не контракт helper'а. |
| Minor 2 | Нет теста `--board-message` на `awaiting_spec` | **Закрыта** | C5 тест (стр. 664–667): статус остаётся `awaiting_spec`, событие ровно `task/human-message`, `task/message` не пишется, `--board` печатает заметку внутри блока `awaiting spec`; §3 (стр. 981). |
| Minor 3 | `readyTasks(tasks, { taskIds?, now? })` с `not_found` конфликтует с запретом импорта `team.ts` | **Закрыта** | C1 «Что?» (стр. 231–234): `readyTasks(tasks, { now })` принимает уже выбранных кандидатов, не валидирует `taskIds` и не бросает `TeamError`; C1 (стр. 238–241) и §1.4 (стр. 121–124): валидация `taskIds`/`not_found` остаётся в `selectReadyTasks`/`team.ts`. |
| Minor 4 | C4 неверно описывает v4-путь: `model` отсутствует, нужен порядок `ensureBoardTaskColumns` → v6-rebuild | **Закрыта** | §1.5 (стр. 136–138) и C4 (стр. 528–530, 533–534): `v6-rebuild` после `ensureBoardTaskColumns`, `model` копируется как есть (`NULL` на v4), без `COALESCE`; C4 тесты (стр. 567–569): колонки `model` нет до миграции, после — `NULL`, старый v4-тест зелёный. |
| Minor 5 | C8 не разводит stack-фазу `run.json.phase=awaiting_spec` и board-статус `awaiting_spec`; не описана копия `board.db` | **Закрыта** | C8 (стр. 855–860): явный абзац «два разных `awaiting_spec`» — stack-фаза снимается `--approve-spec`, board-статус — `--board-task spec-ready`; там же backup `board.db` перед первой миграцией с примером и пометкой forward-only; C4 (стр. 543–544) ссылается на README, не на карточку C4 как на пользовательскую доку. |
| Minor 5b | Нет одного parity-теста на реальной v6-доске с `awaiting_spec` | **Закрыта** | C7 тест (стр. 810–813): реальная v6-доска после C4–C5 с `done`/`backlog`/`blocked`/`awaiting_spec`/просроченным `claimed`; `--board-graph --json ready` === `selectReadyTasks` по ID и порядку, `nodes[].ready` совпадает, `awaiting_spec` не ready. |

## Новые находки

### Minor

| Severity | Часть плана | Проблема | Почему важно / что исправить |
|---|---|---|---|
| [Minor] | §1.4 (стр. 121–122), §1.3 (стр. 94) и C6 (стр. 702–704) | §1.4 говорит: «`team.ts` … не вызывает `board.list` для списка команды — только `listTeamTasks`», а C6 предписывает `board.list({ teamId }).filter(status === 'awaiting_spec')`. Плюс §1.3 обещает «team видит все задачи команды», но существующий `team.ts:1683` (`waiting`) и другие `limit: 1_000` в `team.ts` (recovery/review, строки 1036/1252/1265/1562) планом не меняются. | Ready parity и acceptance SPEC §9 не страдают: C6 считает `awaitingSpec` без лимита и корректно. Но инвариант сформулирован шире фактического изменения; правка «только `listTeamTasks`» буквально противоречит C6. Исправить: либо сузить §1.4 до ready/planning-пути, либо считать `awaitingSpec` через `listTeamTasks` и явно записать, что `waiting`/review/recovery-потолки — вне phase 1. Если нужен буквальный «team видит все задачи», это отдельное изменение C1/C6, а не только текст. |
| [Minor] | C6 (стр. 697–698, 725–730; Files стр. 685–687) и C7 (Files стр. 764; стр. 820–821) | SPEC §9 требует, чтобы `--team-run` печатал `awaiting_spec=<n>`. C6 «Что?»/«Как?» это требует (итоговая строка), но в Files C6 нет `src/v2/cli.ts`; C7 владеет `cli.ts`, но его «Что?» не перечисляет эту строку. Тест на stdout ни в C6, ни в C7 явно не назван. | Критерий приёмки может потеряться между карточками: C6 не может править незаявленный файл, C7 не обязан печатать счётчик. Исправить: добавить `src/v2/cli.ts` в C6 (или явно в C7 с формулировкой «итоговая строка team»), проверить `awaiting_spec=<n>` в `cli-team.test.ts`. |
| [Minor] | C1 (стр. 235–237; Files стр. 204) | `BoardTask` получает `dependsOnValid`; полный литерал `BoardTask` есть в `src/__tests__/v2/lead.test.ts:15–32`, но этого файла нет в C1 Files. | Если поле сделать обязательным, `npm run typecheck` упадёт на `lead.test.ts`. Исправить: либо объявить поле optional с fail-closed проверкой `=== true`, либо добавить `lead.test.ts` в Files/проверки C1. Это не ломает архитектуру, но typecheck-гейт C1/C9 должен быть зелёным. |

## Проверка структуры и активной части

| Проверка | Результат |
|---|---|
| Карточки `^## C` | 9 (C1–C9) |
| `Type:` | 9 |
| `### Как проверить` | 9 |
| Зависимости | C1→C2; C3→C7/C8; C4→C5→C6; C7→C8; C8→C9; циклов нет |
| Активная часть без deferred-терминов | `flow=stack`, `stack_run`, `card.json`, `card-stack`, `spec_hash`, `--board-flow` встречаются только в «Deferred: phase 2». `stack` в C8 — обязательное разведение stack-фазы и board-статуса (Minor 5); `flow` — только mermaid/«flow-полей нет» |
| `Type: mechanical` с известными файлами и образцом | C2 (SPEC §5.1 + builder C1), C7 (API C5 + CLI-паттерн C3), C8 (docs), C9 (report/commands) — Major нет |
| Deferred не стал активным | Да; карт C10+ нет, deferred-пункты не входят в карту зависимостей |
| Спорные места §4 | Не переоткрывались; решения первого отчёта (`ReadyCandidate.status: string`, C1/C5 split, `TaskRunResult`, `not_found` без доски, ранний `--board-status awaiting_spec`, C5 render vs C7 help) остаются в силе |

## Покрытие SPEC §9 (phase 1)

| Блок SPEC §9 | Карточки / проверки | Статус |
|---|---|---|
| Граф: parity, 1001, v6 parity, слои, mermaid, JSON, фильтр, циклы, missing/invalid, read-only v5 | C1 parity/edge; C2 render/CLI/JSON; C7 v6 parity и `--board-status awaiting_spec` | Покрыто; 1001 — C1/C2, v6 parity — C7 |
| Заметка: `task/human-message`, статус не меняется, `block → message → retry`, `--board` до 3, нет `.deus`, read-only | C3; `awaiting_spec`-случай — C5 | Покрыто |
| `awaiting_spec`: v5→v6, v4→v6, PRAGMA без `flow`/`stack_run`, переходы, `spec-ready` без файла, team/exit/team.json, resume/closeTeam, `--board`-блок, фильтр графа | C4, C5, C6, C7 | Покрыто |
| CLI/доки: help ровно phase 1-флаги, README, C15, два `awaiting_spec`, backup | C7, C8 | Покрыто |
| Проверки: typecheck, полный test, `git diff --check`, read-only/без платных вызовов | C9 | Покрыто |
| Печать `awaiting_spec=<n>` | C6 «Что?», но нет явного файла/теста | **Traceability-щель — Minor N2** |

## Допущения, на которых держится pass

- **Единый список нужен ready-пути.** `selectReadyTasks`, `planTeamTasks` и граф
  — те потребители, где parity обязателен; `waiting`/review/recovery-потолки —
  существующее поведение вне acceptance phase 1 (N1). Если требование «team
  видит все задачи» понимать буквально для всех счётчиков, N1 становится
  изменением кода, а не формулировки.
- **`dependsOnValid` можно сделать optional** с fail-closed `=== true`; иначе
  `lead.test.ts` нужно добавить в C1 (N3).
- **Печать `awaiting_spec=<n>` живёт в `cli.ts`** и будет добавлена C6 или C7 с
  тестом stdout (N2).
- **v5-фикстура C4 — реальная старая CHECK-схема**, а не v6-таблица с
  `user_version = 5`; иначе тест миграции не доказывает смену CHECK.
- **Read-only команды** используют `openBoard(..., { readonly: true })` и не
  создают `.deus`; гонка между read-only проверкой существования и writable
  открытием остаётся принятой, как в первом отчёте.
- **Платных прогонов в phase 1 нет**; unit/integration с fake executor и
  read-only smoke — основной гейт.

## Что исправить до кода

Critical/Major нет; цикл можно продолжать. Перед или внутри соответствующих
карточек стоит закрыть новый Minor:

1. **N1:** сузить §1.4/§1.3 до ready-пути или провести `awaitingSpec`-счётчик
   через `listTeamTasks`; отдельно зафиксировать, что `waiting`/review/recovery
   с `limit: 1_000` остаются вне phase 1.
2. **N2:** назначить `src/v2/cli.ts` владельцем печати `awaiting_spec=<n>` и
   добавить проверку строки в `cli-team.test.ts`.
3. **N3:** сделать `dependsOnValid` optional (fail-closed) или включить
   `lead.test.ts` в C1 Files/проверки.
