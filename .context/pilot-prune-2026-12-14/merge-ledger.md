# Пилот `--prune` — merge ledger (Day0, 2026-12-14)

> Регламент — PILOT §5 (День 2: финальный gate + post-gate, merge) и §9 C4
> (rollback по ledger в обратном топологическом порядке). Секреты не пишутся.

## Записи merge

Merge-пилота в Day0 нет: код не писался, ветки не смержены, коммитов пилота нет.
Строки появятся при исполнении (порядок откатывается строго обратный).

| # | Merge-коммит | Задачи пилота | Gate / post-gate | Откат (`git revert` в обратном порядке) |
|---|---|---|---|---|
| — | — | — | — | — |

## Baseline (не merge пилота)

| Поле | Значение |
|---|---|
| HEAD на Day0 | `29a36b8c23fcff599c6232677b031c10987e5940` (`feat(mission): enforce auto-run mission contract`) |
| Грязный файл до baseline | ` M INDEX.md` (1 строка, `:32`) — Day0-исключение из `metrics.md`; в S0 не трогается, не коммитится и в ledger как merge пилота не входит |
| `src/` на Day0 | не изменён (`git status --short -- src/` пуст на момент S0-проверки) |

## Процедура (на будущее, PILOT §5 День 2)

1. Финальный gate + post-gate до merge; каждая запись — только после зелёного gate.
2. Rollback drill: отдельный worktree с symlink `node_modules` (не голый клон),
   `git revert -m 1 --no-edit <commit>` по одному в обратном порядке ledger,
   после каждого — `npm test` или быстрый smoke; конфликт — зафиксировать и стоп.
3. Целевое время rollback — ≤30 мин (метрика PILOT §6, `metrics.md`).

## Волна W3

| # | Коммит | Карточка | Gate | Откат (`git revert`) |
|---|---|---|---|---|
| 1 | `623b22926821ceec9aad6dca0e34bf9e229267a0` (`feat(prune): I1 pure candidate selector`) | I1 prune core: чистый селектор кандидатов | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/prune.test.ts` exit 0 (14 pass / 0 fail); sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` | `git revert 623b22926821ceec9aad6dca0e34bf9e229267a0` |
| 2 | `e5437522fd9ae7b5a446a3bb6ad94c7fb34692c4` (`feat(prune): I2 enumeration snapshot`) | I2 перечисление и dry-run список (без удалений) + lock-хелпер | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/prune.test.ts` exit 0 (31 pass / 0 fail); `lock.test.ts` 12/12; sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` | `git revert e5437522fd9ae7b5a446a3bb6ad94c7fb34692c4` |
| 3 | `057edeb1506106485b00889b9da9bac2b214879f` (`fix(prune): I2 transitive reverse-deps`) | I2-rework: транзитивное замыкание обратных зависимостей (verifier Major) | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/prune.test.ts` exit 0 (33 pass / 0 fail); `lock.test.ts` 12/12; sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` (секция I2-rework) | `git revert 057edeb1506106485b00889b9da9bac2b214879f` |
| 4 | `f3e40c459e45fe866a1b0dc61ef9554df1d1db45` (`feat(prune): I3 worktree deletion`) | I3 удаление перечисленных worktree: предусловия 1–5, per-item recheck, source-error abort остатка | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/prune.test.ts` exit 0 (41 pass / 0 fail); `lock.test.ts` 12/12; sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` (секция I3) | `git revert f3e40c459e45fe866a1b0dc61ef9554df1d1db45` |
| 5 | `ea1af3b8e56ea1842e08ac02882f0df34ba29b10` (`feat(prune): I4 merged branch deletion`) | I4 удаление перечисленных смерженных веток `deus/*`: per-item recheck под вызывающим lock (список, живость, `is-ancestor` в master, не чекаунута), только `-d`, remote не тронут; запись `budget_50` в drift.md | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/prune.test.ts` exit 0 (49 pass / 0 fail); `lock.test.ts` 12/12; sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` (секция I4) | `git revert ea1af3b8e56ea1842e08ac02882f0df34ba29b10` |
| 6 | `91bb9195341d3af6d00c3248fe39a524ce129cf8` (`feat(prune): I6 CLI wiring`) | I6 CLI wiring `--prune`: allowlist по seen-флагам, токен §1.2 (dry без порога/--dry-run, delete по токену под lock, sourcesOk-гейт до токена), ранний dispatch до ensureDeusDir; ADR-отклонение: `--service-url` не в парсере (пин ADR 1) | `npm run typecheck` exit 0; `node --import tsx --test src/__tests__/v2/cli-prune.test.ts` exit 0 (15 pass / 0 fail); `prune.test.ts` 49/49 регрессия; sha256 mission == CP3 `038a6b2e…3960c0` — см. `wave-tests.log` (секция I6) | `git revert 91bb9195341d3af6d00c3248fe39a524ce129cf8` |
| 7 | `5ee97db129070675e2e2d96a49deed43d07e9be7` (`test(prune): I7 full suite A3`) | I7 полный набор тестов A3: retention-граница, live-protection по всем нефинальным статусам × оба вида, dry-run FS-снапшот (без .deus и неизменность board.db), пустой запуск, false-old, стал-живым между dry и delete, токен-классы и lock-busy на CLI, mid-loop и cross-kind source-abort | `prune.test.ts` exit 0 (62 pass / 0 fail, было 49); `cli-prune.test.ts` exit 0 (27 pass / 0 fail, было 15); полный `npm test` exit 0 (1661 pass / 0 fail = 1572 + 64 + 25); `npm run typecheck` exit 0; sha256 mission == CP3 `038a6b2e…3960c0`; rg "session" по трём файлам пина → exit 1; запись `budget_80` в drift.md (18.3% от ≤17ч, гейт ≥80% не сработал) — см. `wave-tests.log` (секция I7) | `git revert 5ee97db129070675e2e2d96a49deed43d07e9be7` |
| 8 | `2ff558b` (`docs(prune): I8 README and invariants`) | I8 docs-дельта A4: секция `--prune` в `src/v2/README.md` (команда/dry-run по умолчанию 30d/пример с `kind|id|basisTs|reason`+токеном, двухшаговый токен TTL 60мин с пересчётом снимка, только listed без `--force` и смерженные в `master` `deus/*` через `-d`, что не удаляет, нюансы доски readonly/fail-closed и пустого списка, exit-коды) + `src/v2/docs/files.md` строка `prune.ts` + короткий раздел в `src/v2/docs/team.md` + инварианты C23 в `invariants/team.md` (dry readonly/токен, fail-closed источники, только listed без force, строгий базис возраста — каждое с носителем-тестом) + строка C23 в `SYSTEM_INVARIANTS.md`; полный отчёт `.context/pilot-prune-2026-12-14/doc-update-report.md` | `rg -n -- "--prune" src/v2/README.md` exit 0 (10 совпадений ≥3); `npm run typecheck` exit 0; sha256 mission == CP3 `038a6b2e…3960c0` (дельта применена в diff, waiver не нужен); `rg -n -- "-D" src/v2/prune.ts` exit 1; `git diff --stat` только docs-scope — см. `wave-tests.log` (секция I8) и `doc-update-report.md` | `git revert 2ff558b` |
| 9 | `d78e068` (`fix(docs): I8 README absent board fail-closed`) | I8-rework по verifier fail (verify_rework 0→1): README исправлен — отсутствие доски = тот же fail-closed, что битая доска (dry: 0 кандидатов, все `skipped(source-error)`, exit 0; delete: exit 1 до токена, ноль удалений); код не тронут (носители `prune.test.ts` missing-board + `cli-prune.test.ts`); в коммит включён ранее лежавший фикс опечатки wave-tests.log; строка I8 (#8) в коммите | `rg -n -- "--prune" src/v2/README.md` exit 0 (10 ≥3); `npm run typecheck` exit 0; sha256 mission == CP3 `038a6b2e…3960c0`; diff только README + evidence — см. `wave-tests.log` (секция I8-rework) | `git revert d78e068` |
| 10 | `56eba6cb548d9818e1e3d3e43708b0f490129d03` (`docs(pilot): drills DR1-DR3 evidence`) | DR1 kill drill evidence (H4): канонический `drills.md` раздел `## DR1` — дословно из `drills-dr1.md` без его первого заголовка; исходник и сводка в одном коммите | `grep -c "H4: PASS" drills.md` = 1 (exit 0); тело `drills-dr1.md` целиком присутствует в `drills.md` (substring-check, порядок DR1→DR2→DR3); verifier pass по исходнику до сборки | `git revert 56eba6cb548d9818e1e3d3e43708b0f490129d03` |
| 11 | `56eba6cb548d9818e1e3d3e43708b0f490129d03` (`docs(pilot): drills DR1-DR3 evidence`) | DR2 mission gate drill evidence: канонический `drills.md` раздел `## DR2` — дословно из `drills-dr2.md` без его первого заголовка; исходник и сводка в одном коммите | `grep -c` по вердиктам (а)/(б)/(в)/(г) в `drills.md` = 1/1/1/1 (каждый exit 0); тело `drills-dr2.md` целиком присутствует в `drills.md` (substring-check); verifier pass по исходнику до сборки | `git revert 56eba6cb548d9818e1e3d3e43708b0f490129d03` |
| 12 | `56eba6cb548d9818e1e3d3e43708b0f490129d03` (`docs(pilot): drills DR1-DR3 evidence`) | DR3 team crash drill evidence (H4-team, вариант A): канонический `drills.md` раздел `## DR3` — дословно из `drills-dr3.md` без его первого заголовка; исходник и сводка в одном коммите | `grep -c "H4-team PASS" drills.md` = 2, `grep -c "exit 2 + review" drills.md` = 2 (каждый exit 0); тело `drills-dr3.md` целиком присутствует в `drills.md` (substring-check); verifier pass по исходнику до сборки | `git revert 56eba6cb548d9818e1e3d3e43708b0f490129d03` |
| 13 | `615aeee7dfd25703ca4e2badf4547eb07c6b1fdd` (`docs(pilot): I9 A5 review, CP4 confirmed`) | I9 diff-review A5 (стадии A+B): `a5-review.md` — diff от базы B1 21 файл (24 от хеша PLAN), `cli.ts` только аддитивные `--prune` hunks, gate/merge/V1 не тронуты, скан секретов только имена/ложные подстроки, аудит моделей 7/7 muse + Minor M-1 (нет dispatch I3/I4); запись CP4 в `drift.md` — подтверждено пользователем 2026-12-15, done-условие I9 выполнено, A5 закрыт для CL1, RB1 разблокирован; в коммит ушли накопленные строки ledger волн 9–12 | `rg -n "CP4" drift.md` → запись подтверждения :119/:123 (exit 0, отлична от старых CP0–CP4 упоминаний); `rg "подтверждено пользователем 2026-12-15"` drift+a5 → exit 0; sha256 mission == CP3 `038a6b2e…3960c0`; `npm test` на стадии A exit 0 (1661 pass) — см. `a5-review.md` §6 | `git revert 615aeee7dfd25703ca4e2badf4547eb07c6b1fdd` |
| 14 | `93d4605c77b2805441bb59ce5d72b6824f8215a2` (`docs(pilot): RB1 rollback drill evidence`) | RB1 rollback drill (merge-симуляция в disposable worktree от main-tip `51f8687…`): merge пилотной ветки (disposable-коммит `9635749acd44d9072d986fdb878eb5895bb36653`, exit 0) → полный `npm test` exit 0 (1661 pass / 0 fail) → `revert -m 1` (disposable-коммит `5dca58c2ea0ebbf23df9204145a2e383856c21b3`, exit 0) → полный `npm test` exit 0 (1572 pass / 0 fail) → `git diff <main-tip> -- src/` пуст (0 байт; общий diff vs tip тоже пуст); суммарно 147 с ≤30 мин — цель §6 выполнена; хеши merge/revert — только в disposable, в ветках пилота их нет; disposable удалён, основная ветка/`master` не тронуты — см. `drills.md` §RB1 | `git rev-parse master` до drill = `51f868760198ac3277476228a4f0f2f5d84cb98c` (pre-hash записан в секцию RB1 ниже до drill); merge/revert exit 0 без конфликта; `npm test` ×2 exit 0; diff по `src/` пуст; setup→diff 147 с — см. `drills.md` §RB1 | `git revert 93d4605c77b2805441bb59ce5d72b6824f8215a2` |

## RB1 — pre-hash (записан до drill, вход негативной проверки G-FINAL m-07)

| Поле | Значение |
|---|---|
| Основная ветка репозитория | `master` (ветки `main` в этом репо нет; карточка RB1 говорит «main» — фактический эквивалент `master`) |
| main-tip / master-tip (`git rev-parse master`, до drill) | `51f868760198ac3277476228a4f0f2f5d84cb98c` (`51f8687 docs(pilot): CP2 ADR confirmed, options O1/O2`) — совпал с ожидаемым на входе RB1, сдвига нет |
| Pilot tip (`git rev-parse pilot/prune-2026-12-14`) | `615aeee7dfd25703ca4e2badf4547eb07c6b1fdd` |
| Форма drill | merge-симуляция в disposable worktree: merge пилотной ветки в main-tip → `npm test` → `revert -m 1` → `npm test` → дерево == main-tip по `src/`; конфликт = провал drill, по ходу не чинить |
| Кап CP3 | wave-коммитов ≤10 (кодовых 9: I1, I2, I2fix, I3, I4, I6, I7, I8, I8fix); forecast 2×`npm test` + merge/revert ≪30 мин |
