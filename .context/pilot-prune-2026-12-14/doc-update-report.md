# Documentation Update Report — I8 (`--prune`, A4)

- Изменённые файлы кода (факт-основа, эта карточка код не трогает): `src/v2/prune.ts`, `src/v2/cli.ts` (карточки I1–I6, HEAD `5ee97db`).
- Профиль входа: standard, файл `AGENTS.md` (не менялся — вход при update-mode не трогаем).
- Метод: doc-builder update-mode, `apply=true` (дельта применена, waiver не нужен: CP3 расширил mission workspace — `SYSTEM_INVARIANTS.md`, `invariants/**` разрешены, sha256 mission `038a6b2e…3960c0`).
- Факты сверены с кодом перед записью: `cli.ts` (`runPrune`, allowlist, `PRUNE_TOKEN_TTL_SEC=3600`, порог по умолчанию 30d), `prune.ts` (`selectPruneCandidates`, `buildPruneSnapshot` readonly-доска, `PRUNE_BASE_REF=refs/heads/master`, `git worktree remove` без флагов, `git branch -d` argv-массивом).

## Что обновлено

| Файл | Дельта |
|---|---|
| `src/v2/README.md` | Новая секция «--prune: чистка старых worktree и веток» в существующей структуре (после «Быстрый старт»): форма `npm run v2 -- --cwd … --prune [--older-than <N[smhd]>] [--dry-run] [--prune-token <token>]`, dry-run по умолчанию (без `--older-than` / с `--dry-run`, 30d) с примером вывода (`kind\|id\|basisTs\|reason`, `skipped\|…`, строка `prune-token:`), двухшаговый токен (TTL 60 мин, пересчёт снимка, повтор → mismatch), что удаляет (только listed worktree без `--force`; только смерженные в `master` локальные `deus/*` через `-d`), что НЕ удаляет (живые, немерженные, не-`deus/*`, чекаунутые, remote, грязные/detached/locked, сессии не перечисляются), нюанс доски (readonly-источник живости; битая доска ⇒ dry: ноль кандидатов + `skipped(source-error)` exit 0, delete: exit 1 ноль удалений) и пустого списка (dry печатает только токен; delete свежим токеном exit 0 без удалений), exit-коды кратко (dry 0, delete ok 0, токен/ввод/источник/lock 1; allowlist `--prune`). Плюс `очистка --prune` в буллете `team.md` списка «Документация V2». |
| `src/v2/docs/files.md` | Строка карты исходников: `src/v2/prune.ts` (селектор, снимок, удаление только перечисленных по токену). |
| `src/v2/docs/team.md` | Короткий раздел «Очистка старых worktree и веток (--prune)» перед футером: ручная уборка вне sweep'а прогона, pointer на канон в README и табу C23; детали команды не дублируются. |
| `invariants/team.md` | Домен team/board (worktree/ветки/доска); новый раздел C23 (4 правила ниже). |
| `SYSTEM_INVARIANTS.md` | Строка домена Team дополнена `C23` по формату индекса (имя → ссылка; тел правил в индексе нет). |

## Инварианты C23 и их проверяемые носители

| Правило | Носитель (проверка) |
|---|---|
| Dry-run readonly (без lock, без создания `.deus`, доска readonly, exit 0 даже при всех `skipped`); delete только по токену предшествующего dry-run того же порога под lock, TTL 3600 с, пересчёт снимка → drift/repeat = mismatch exit 1, ноль удалений | `cli-prune.test.ts`: «dry-run on a repo without .deus leaves the tree identical and creates no .deus», «dry-run with a board leaves board.db bytes and mtime unchanged», «delete without a token exits 1 and deletes nothing», «a valid token deletes exactly the listed objects; repeat and fresh-empty cycles follow §1.2», «a snapshot that changed after the dry-run mismatches the token», «became live between dry-run and delete…», «lock-busy delete…» |
| Fail-closed источники: `sourcesOk=false` ⇒ ноль кандидатов, всё `skipped(source-error)`; delete abort до токена (даже при пустом списке); смерть источника внутри цикла abort-ит остаток обоих видов; объектное состояние — per-item skip | `prune.test.ts`: «sourcesOk=false yields no candidates…», «a broken source at recheck aborts…» (worktree), «board dying after the first branch deletion aborts the rest of the loop (source-error)», «a worktree-phase source error leaves the branch phase to abort itself (cross-kind)»; `cli-prune.test.ts`: «broken board on dry-run fails closed…», «a broken board aborts delete before the token check, with zero deletions», «empty snapshot plus dead board: delete hits the source gate before the token, exit 1», «worktree-phase source death aborts the branch phase itself…» |
| Только listed, без force: worktree — один `git worktree remove` без флагов (clean/attached/not-locked/inside-root + per-item recheck); ветка — один argv `git branch -d` (никогда `-D`, никогда remote), только listed локальные `deus/*`, не чекаунутые, tip — ancestor `refs/heads/master` в момент удаления | `prune.test.ts` (I3/I4): «a clean old dead attached worktree is deleted…», «a dirty worktree is skipped…», «a detached…», «a locked…», «a worktree that became live after listing is skipped(live)…», «a branch merged into master is deleted; an unlisted merged branch stays», «an unmerged branch is skipped(unmerged)…», «a branch checked out in a live worktree is skipped(checked-out)…», «the remote ref and remote-tracking ref of the deleted branch are untouched»; греп `rg -n -- "-D" src/v2/prune.ts` → exit 1 (нет совпадений) |
| Базис возраста строгий: кандидат ⇔ валидный базис ∧ age > порог строго (ровно порог — absent); worktree — новейший mtime регулярного файла (walk без следования за симлинками, `.git` пропускается, ошибка walk ⇒ invalid-basis), ветка — committer date tip'а; невалидный/будущий базис — `skipped(invalid-basis)`; старый-но-живой — protected | `prune.test.ts`: «age exactly at the threshold is not a candidate», «future basis is skipped with invalid-basis», «NaN and missing bases…», «author-old/committer-fresh merged branch is young; author-fresh/committer-old is a candidate», «dangling and loop symlinks do not break the basis…», «an unreadable subdirectory invalidates the basis…»; `cli-prune.test.ts`: «CLI threshold edge: 60s short of 30d is unlisted, 60s past is a candidate», «false-old worktree at CLI level…» |

Все имена тестов сверены с реальными файлами (`rg` по `prune.test.ts`/`cli-prune.test.ts` — все совпали на момент записи).

## Что намеренно не тронуто

- `INDEX.md` — вне write-scope карточки I8 и вне mission workspace allow; строки-триггеры существующих документов не менялись (новый документ не создавался, таблица навигации не пострадала). Отмечено как известное ограничение дельты: триггер team.md в INDEX `--prune` не называет.
- ADR/options (исторические): упоминания `--service-url` там — история решения (пин ADR 1: сессий нет), не пользовательские доки; не переписывались.
- `knowledge/` — новых записей нет: грабель/багов вне кода пилота не зафиксировано (принцип один факт — один файл; опыт пилота живёт в evidence `.context/pilot-prune-2026-12-14/`).
- Код `src/v2/*.ts` — не тронут (docs-only карточка).
- Чужие изменения рабочего дерева: `M BACKLOG.md`, `?? RESEARCH-CONDUCTOR-OPENCODE.md` — не трогались.

## Проверки карточки

- `rg -n -- "--prune" src/v2/README.md` → 10 совпадений (≥3: команда, dry-run, пример — есть).
- `npm run typecheck` → exit 0.
- `sha256sum .context/pilot-prune-2026-12-14/mission.json` → `038a6b2e…3960c0` (совпал с CP3).
- `git diff --stat` — только docs-scope файлы (README, docs/files.md, docs/team.md, invariants/team.md, SYSTEM_INVARIANTS.md + evidence).
- Аудит (`doc-auditor`): отложен следующим шагом — причина: write-scope карточки ограничен дельтой A4 (INDEX.md вне скоупа), полный аудит структуры доков — отдельная задача после пилота (I9/A5 смотрит diff пилота целиком); этот отчёт фиксирует обязательство явно.
