# STATUS — Mission-гейт на реальных change-волнах (кирпич 1 после пилота)

status: done
created: 2026-12-18
completed: 2026-12-19

Причина завершения: кирпич закрыт по [`SPEC.md`](SPEC.md) и [`PLAN.md`](PLAN.md):
одна настоящая change-волна `run-20261218T202811200Z` в рабочей копии
`satella2` (`/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`)
под runner mission v1, с реальными `deus.json` checks и реальным изменением
(карточка 2 плана 32 — `external_workers` в `satella/config.py`,
`config.example.yaml`, `tests/test_config.py`). Все 4 пункта кирпича и
acceptance миссии A1–A4 — PASS; evidence и отчёты лежат в
`.context/mission-gate-real-waves-2026-12-18/` (tracked через `git add -f`).

## Что доказано (кратко)

1. **Неодобренная миссия** → `waiting`, exit 2, `contractVersion: 0`,
   `planner: null`, `steps: []`; 0 сессий в `run.json`/логе и в `session_v2`
   (SQL read-only; контрольный LIKE-запрос непустой). `phase1.*`, `phase1.md`.
2. **Resume с `--approve-mission`** → `approval-v1` `contractVersion: 1`
   (hash = sha256 тела), planner-сессия и модель в `run.json`. `phase2.*`,
   `phase2.md`.
3. **`load_bearing + unverified` (S1)** → ведущий read-only analyze выполнен
   (`succeed`, своя сессия), затем блокер ровно на первом change-шаге:
   `waiting`/exit 2, `error: mission gate: load-bearing assumptions unverified:
   S1 (checkpoint before_first_change)`, change-сессии нет (лог + `run.json` +
   БД). Флаг без правки тела блокер не снимает (тот же `waiting`, 3→3).
   После S1 → `verified` + evidence: resume без флага → `mismatch` (3→3);
   resume с `--approve-mission` → `contractVersion: 2`, change-шаги идут.
   `phase2-nochange.*`, `phase3-precheck.*`, `phase3.*`.
4. **Пин модели на каждой сессии:** каждый вызов с явным `--model` `#max`:
   `opencode-go/subq-savant-1.4-free#max` (планировщик/read-only) и
   `opencode-go/beam-contributor#max` (change/review). Per-step `model` в
   `run.json` пинит все 5/5 записей (`planner` + 4 шага; из них 3 `subq`, 2
   `beam`), а в `session_v2` все 6/6 сессий `<runId>` (5 из них + 1 DB-only
   прерванная analyze-сессия, тоже `subq #max`) совпадают с пинами
   (`model-audit.md`). `--board-model` в этой волне не применим — mission v1
   только auto (C12), team/board отклоняют `--mission`; зафиксировано явно.
- **Реальный change:** diff `c371c0d..HEAD` — 3 файла, +254 строки; gate
  change-шагов `passed`; apply `merged deus/run-20261218T202811200Z -> 3a58f67`
  (`8d143b3` — change-коммит); post-merge targeted pytest **34 passed**
  (baseline 28); `acceptance.md` A1–A4 — PASS.

## Найденные и исправленные баги V2 (C6)

- **A:** auto-пайплайн не сохранял `modelExplicit`, из-за чего напечатанная
  resume-команда миссионного `waiting` теряла явный `--model` (живые
  `phase1.log`/`phase2b.log`). Фикс: `RunPipelineOptions.modelExplicit` +
  persist/adopt в `src/v2/pipeline.ts`, проброс из `src/v2/cli.ts`; тест в
  `pipeline.test.ts`; живая перепроверка `bugfix-live-after.*`.
- **B:** прерванный/упавший шаг не писал `model` в `StepExecution` (catch-ветка
  `src/v2/executor.ts`). Фикс: `model` в catch-результате; assertion в
  `executor.test.ts`.
- Обновлены `invariants/stack.md` (C0), `src/v2/docs/pipelines.md`,
  `knowledge/bugs.md` (`bugfix.md`).

## Проверки

- Plan review (через litellm `subq-savant-1.4-free#max`, два раунда): r0 —
  `VERDICT: fail` (4 Major/9 Minor), после правок r1 — `VERDICT: pass`,
  `ARCHITECTURE: ready` (`plan-review-report-*` в evidence; 2 новых Minor
  учтены в PLAN).
- Code verification (независимый litellm-субагент + собственные прогоны):
  `VERDICT: pass`, `Defect class: none`, `ARCHITECTURE: ready`; 4 Minor
  просмотрены и закрыты/задокументированы (`code-verification-report.md`).
- `npm run typecheck` — exit 0; `npm test` — **1662 pass / 0 fail** (67.5 s,
  было 1661); V1-пути не изменены.

## Следующий шаг

Подтверждённый владельцем 2026-12-15 первый кирпич после пилота закрыт.
Следующий кирпич/задача владельцем не назначены; кандидаты — в
[`BACKLOG.md`](../../BACKLOG.md) («Потом»: сравнение deus с голым
оркестратором, оптимизация deus по токенам).

## Не делать (non-goals, SPEC §5)

Миссия в team/board/stack, остальные карточки плана 32, платные модели,
изменения V1, правка исходного `Project-Systems/satella2`, откат/смешение чужих
незакоммиченных доков от 2026-12-18.

## Артефакты

- [`SPEC.md`](SPEC.md), [`PLAN.md`](PLAN.md).
- Evidence: `.context/mission-gate-real-waves-2026-12-18/` — `evidence.md`
  (матрица), `phase1/2/3.md`, `bugfix.md`, `model-audit.md`, `acceptance.md`,
  `plan-review-report-*`, `code-verification-report.md`, `closure-verification.md`,
  `phase1.log/.exit`, `phase2-interrupted.log`, `phase2b.*`, `phase2-nochange.*`,
  `phase3-precheck.*`, `phase3.log/.exit`, `run-phase*.json`,
  `approval-v1/v2.json`, `mission-v1/v2.json`, `sessions-phase*.txt`,
  `db-schema.txt`, `db-sessions.txt`, `wave-diff.patch`, `target-log.txt`,
  `hashes.txt`, `deus-code.diff`, `task.txt`.
- Целевой клон (вне репо, сохраняется): `/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`
  (setup `c371c0d`, change `8d143b3`, merge `3a58f67`; ветка
  `deus/run-20261218T202811200Z`).
