# Пилот `--prune` — acceptance ledger (Day0, 2026-12-14)

> Источник пунктов — PILOT §2 (A1–A5) и S1–S3. Статус пункта выводится из
> evidence, а не правится руками (PILOT §9, M1). Секреты в ledger не пишутся.

## Acceptance пилота A1–A5

| ID | Check | Требуемое evidence | Manual | Статус Day0 | Evidence |
|---|---|---|---|---|---|
| A1 | `deus --prune --dry-run` | список кандидатов, exit 0, ничего не изменено | — | pass (CL1, 2026-12-15) | `npm run v2 -- --prune --dry-run` (cwd=deus) → exit 0; кандидатов 0, `skipped\|worktree\|base\|outside-worktree-root` ×7, токен выдан; снапшоты `git worktree list --porcelain` и `git branch --list 'deus/*'` до/после идентичны (diff → exit 0); вывод целиком — `wave-tests.log` раздел CL1 |
| A2 | `deus --prune --older-than 30d` | удалены только кандидаты; живые задачи и их worktree на месте | — | pass (CL1, 2026-12-15) | фикстура с манифестом (раздел CL1 ниже): delete без токена → exit 1, всё цело; dry-run `--older-than 30d` → exit 0, список+токен; delete с токеном → exit 0, printed listed == dry-списку (diff → exit 0), судьбы == манифесту; обе команды и снапшоты до/после — `wave-tests.log` раздел CL1 |
| A3 | `npm test` | exit 0; новые тесты на retention, live-protection, dry-run | — | pass (CL1, 2026-12-15) | I7: `npm test` → exit 0 (tests 1661, pass 1661, fail 0) — `wave-tests.log` раздел I7; RB1 merge-node в disposable → exit 0 (1661 pass) — `drills.md:509,535` |
| A4 | `manual` | `src/v2/README.md` обновлён | — (как в PILOT §2) | pass (CL1, 2026-12-15) | I8 (`doc-update-report.md`, `wave-tests.log` раздел I8): `rg -n -- "--prune" src/v2/README.md` → exit 0 (10 строк); обновлены `src/v2/docs/team.md`, `src/v2/docs/files.md`, `invariants/team.md` (C23), `SYSTEM_INVARIANTS.md`; плюс INDEX-правка CL1 по указанию владельца 2026-12-15 (2 строки, раздел CL1 ниже) |
| A5 | `diff review` | нет изменений в gate/merge поведении | `true` | pass (CL1, 2026-12-15) | `a5-review.md` (manual: true) + запись CP4 в `drift.md:119-123` — подтверждено пользователем 2026-12-15; ссылки, без переделки |

`manual: true` стоит только у A5 — как в PILOT §2 и как разрешает строгая схема
`mission.ts` (поле `manual` может быть только `true` при наличии).

## CL1 — заполнение по evidence (2026-12-15)

Статусы выше выведены из evidence карточки CL1 (PLAN.md:1089-1130), а не проставлены
руками: каждая строка имеет команду, exit и artifact-ссылку. Полные выводы A1/A2 —
в `wave-tests.log` (раздел CL1, строка 521+).

### A1 — живой репозиторий, только dry-run (delete не запускался)

- До: `git worktree list --porcelain` → exit 0 (основное дерево ветки пилота +
  7 внешних detached benchmark worktree); `git branch --list 'deus/*'` → exit 0 (пусто).
- `npm run v2 -- --prune --dry-run` (cwd=deus) → **exit 0**: кандидатов нет;
  7 строк `skipped|worktree|base|outside-worktree-root` (внешние worktree вне
  `.deus/worktrees`); `prune-token: 1797287941.3d9deb4e…` выдан. Источники живости
  при этом не биты (существующая доска пилота), но вывод dry-run показывает только
  skippedExtra — факт зафиксирован как есть.
- После: те же две команды → exit 0; `diff` до/после по обеим → **exit 0 (пуст)**;
  `git status` до/после одинаков. Живой репозиторий не изменён.

### A2 — фикстура с манифестом (временный git-проект вне репозитория, удалён после фиксации)

Доска создана CLI в фикстуре: `--team-add --team-name fixture`, затем
`--board-task add … --board-team fixture` → задача `bt-048b2f28fc17` в статусе
`backlog` (нефинальная; `--board-graph` → `[backlog] live fixture task`).
Живой worktree лежит по пути `.deus/worktrees/t-live-bt-048b2f28fc17` — basename
содержит id этой CLI-созданной задачи, что по живой логике `prune.ts`
(`addBoardLiveKeys`: entry.id включает boardTaskId защищённой задачи) и есть ссылка
задачи. Подтверждено read-only probe снимка до запусков: `sourcesOk=true`,
`liveKey worktree:t-live-bt-048b2f28fc17` присутствует. Базисы возраста: файлы
worktree — mtime 2020-02-01; committer dates старых веток — 2020-01-02
(`GIT_COMMITTER_DATE`), база смерженности — локальный `master`.

| Объект | Живой маркер | Ожидаемая судьба | Факт |
|---|---|---|---|
| worktree `t-old` (attached `deus/t-old`, чистый) | нет | deleted | deleted (`deleted\|worktree\|t-old`) |
| worktree `t-live-bt-048b2f28fc17` (attached `deus/t-live`, чистый) | basename ⊃ `bt-048b2f28fc17` | protected | на месте после delete; в кандидаты не попал |
| branch `deus/old-merged` (старая, в `master`) | нет | deleted | deleted (`deleted\|branch\|deus/old-merged`) |
| branch `deus/old-unmerged` (старая, не в `master`) | нет | skipped | `skipped\|branch\|deus/old-unmerged\|unmerged`, на месте |
| branch `deus/young-merged` (молодая, в `master`) | молодая | не кандидат | отсутствует в listing, на месте |
| branches `deus/t-old`, `deus/t-live` (checked-out) | checked-out | остаются | `skipped …\|checked-out`, на месте |

Последовательность и выходы (целиком — в `wave-tests.log` раздел CL1):
delete **без токена** до валидного запуска → **exit 1**, снапшоты идентичны до
(всё цело); dry-run `--older-than 30d` → exit 0, список
(`branch|deus/old-merged|1577923200000|old`, `worktree|t-old|1580515200000|old`)
+ `prune-token`; delete `--older-than 30d --prune-token <t>` → **exit 0**,
напечатанный listed == dry-списку (diff кандидат-строк → exit 0), судьбы ==
манифесту выше; снапшоты worktree/веток до/после — в `wave-tests.log` раздел CL1.

### A3 / A4 / A5 — ссылки на существующее evidence (без переделки)

- A3: I7 `npm test` exit 0, 1661 pass (`wave-tests.log` раздел I7) + RB1
  merge-node в disposable exit 0, 1661 pass (`drills.md:509,535`).
- A4: I8 (`rg` по README → exit 0, 10 строк; `src/v2/docs/team.md:245`,
  `invariants/team.md:185` C23, `SYSTEM_INVARIANTS.md:11`). Дополнительно —
  **owner-directed docs fix вне mission workspace** по указанию владельца
  2026-12-15 «доки проверь, что обновлены»: в `INDEX.md` две строки — строка
  `src/v2/docs/team.md` += очистка `--prune`; строка `invariants/team.md`
  += `C23 (prune)`. Только эти две строки, формат таблицы INDEX соблюдён.
- A5: `a5-review.md` (manual: true) + CP4 в `drift.md:119-123`
  (подтверждено пользователем 2026-12-15).

### Перескан секретов после выводов CL1

Выполнен тем же паттерном, что I9 (`a5-review.md` §4), по всей evidence-папке после
записи CL1-выводов; перечисление совпадений — в отчёте CL1: значениями секретов
совпадения не являются (только имена защищённых поверхностей, ложные подстроки
в benchmark-путях снапшота A1 и цитаты паттерна прошлых волн).

## Допущения S1–S3

| ID | Текст | Status | Load-bearing | Evidence |
|---|---|---|---|---|
| S1 | worktree лежат в .deus/worktrees, ветки — deus/* | `unverified` | `true` | `null` (закроет recon Дня 1) |
| S2 | сессии можно перечислять и удалять через клиент | `unverified` | `true` | `null` (закроет recon; провал = D3 по PILOT Приложению B) |
| S3 | ни одна живая задача не ссылается на старый worktree | `unverified` | `true` | `null` (закроет recon Дня 1) |

Пока S1–S3 не имеют статуса `verified`/`risk` с evidence, первый change-шаг
не стартует (H1; блокер `load_bearing + unverified` в mission v1).

## Гейт завершения S0 (не приёмка продукта)

| Пункт | Статус Day0 |
|---|---|
| `SPEC.md` в корне repo, Status: draft (не confirmed) | создан в S0 |
| Evidence: `metrics.md`, `drift.md`, `acceptance.md`, `merge-ledger.md` | созданы в S0 |
| Draft `mission.json` в этой папке, DRAFT (не approved), схема `mission.ts` | создан в S0 |
| `src/` не изменён; `PLAN.md` не создан; `INDEX.md` не тронут и не закоммичен | проверяется `git status --short` после S0 (см. отчёт S0) |

Покрытие acceptance пилота на Day0: 0/5 с evidence — это нормальное стартовое
состояние, а не провал: заполнение — День 2 по PILOT §5.

CL1 (2026-12-15): 5/5 с evidence — A1–A5 заполнены по фактическим прогонам
(раздел CL1 выше); Day0-запись 0/5 выше сохранена как историческая.
