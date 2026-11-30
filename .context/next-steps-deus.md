# deus: что дальше (состояние на 2026-11-30)

> Точка входа для продолжения работы. Baseline commit: `5221883` (C0–C11 запушены);
> Runtime P1/P1b — `6e71206`. Текущие тесты: 663, `typecheck` 0, `v2:smoke` ok
> на Hy4 Free и DeepSeek V4.1 Flash `high`, live same-id probe OpenCode 2.4.2 —
> один durable admission.

## Где мы сейчас

Закрыты кирпичи C0–C11, аудит и два runtime-усиления:

| Кирпич | Коммит |
|---|---|
| Реестр агентов, доска, адресные сессии, wake, пилот | `a8f38fe` … `edfdc02` |
| Мутации доски из CLI | `3d455f9` |
| Кодинговая команда (worktree/gate/merge) | `5cd2974` |
| Цикл доработки (rework → новая попытка → gate) | `a0041c0` |
| Авто-лид (советник без инструментов) | `3814168` |
| Целостность состояния (лок, восстановление, откат) | `0422c7e` |
| Runtime P1 | done, `6e71206` |
| Runtime P1b | done, `6e71206` |
| Orchestration C0–C2 | done, `a493850` |
| Orchestration C3 | done, `0641c23`; discover/SPEC approval |
| Orchestration C4 | done, `497dcc9`; planner/plan review/rework |
| Orchestration C5 | done, `eddbd3c`; cards/gate/verify/close |
| Orchestration C6 | done, `f7cab87`; CLI/artifacts/safe apply, live Hy4 + DeepSeek |
| Orchestration C7 | done, `320dd9c`; schema v5 task model, agent/policy routing |
| Orchestration C8 | done, `512ebe1`; team resume, team.json, безопасный retry |
| Orchestration C9 | done, `512ebe1`; bounded read-only swarm, fingerprint, partial report |
| Orchestration C10 | done, `301285e`; opt-in pipelineAgents, live agent check, docs delta |
| Orchestration C11 | done, 2026-11-30; полная верификация и controlled stack/team/swarm smoke |

Аудит: `.context/deep-audit-report.md` (4 направления, TOP-3 угрозы).
Планы P1: `.context/plan-06…09-*.md`. Дорожная карта:
`.context/team-roadmap-deus-2026-11-22.md`.

**Решение по модели угроз (принято):** личный инструмент, агенты доверенные. Поэтому доска и
гейт не считаются границей безопасности; граница записана в `src/v2/README.md` → «Границы
доверия». Изоляция процесса (контейнер/uid) остаётся единственным настоящим путём, если это
изменится.

---

## Runtime P1: завершён

Артефакты: `tasks/2026-11-28-deus-runtime-p1/`.

- async gate и abort boundaries;
- абсолютные HTTP/service/cleanup deadlines и `deliveryUnknown`;
- трёхзначная стоимость, legacy checkpoints и сохранение unknown через retries;
- hard cost cap, `--no-max-cost`, `cost=unknown` и сохранение team evidence при early stop;
- real socket/subprocess smoke и live team smoke на `hungerg-free` (2/2 done, lock отсутствует).

## Runtime P1b: завершён

Артефакты: `tasks/2026-11-29-deus-runtime-p1b/`.

- schema v4 и `wake_batches`;
- устойчивый `prompt_id`, точный текст и baseline сохраняются до prompt;
- crash/unknown retry использует тот же id; live probe подтвердил один durable admission;
- `pending/known/unknown` cost states, unknown warning и known soft cap;
- read-only v3 status, миграция/backfill и prune orphan batches;
- claim-lost race не включает kill-switch.

## Завершённая задача

`SPEC.md + PLAN.md`: пятиролевый pipeline, model routing, teams и
bounded swarm. Архив: `tasks/2026-11-30-deus-orchestration/` (`STATUS.md: done`,
commit `5221883`). Там же лежат `SPEC.md`, `PLAN.md`, `plan-review-report.md`,
`code-verification-report.md` и `c11-smoke/`.

C11 (полная верификация) завершён 2026-11-30: typecheck 0, 663/663 тестов,
`v2:smoke` на Hy4 Free и DeepSeek V4.1 Flash `high`, `git diff --check` чистый.
Controlled smoke в temp git-репозиториях подтвердил:

- stack: discover → SPEC approval → resume → plan review → card → gate → verify →
  close → merge; успешный run `run-20261130T092551607Z`, apply `merged`;
- team: `assignee=implementer`, task model `deepseek-v4.1-flash#high`, custom policy,
  gate/merge и `done`; resume не переиграл готовую задачу;
- swarm: `architect → reviewer` handoff и strict final, exit 0; отдельный
  `maxIterations=1` без final дал ожидаемый exit 1 и partial report;
- git fingerprint swarm неизменён; собрано 13 session traces.

Evidence: `tasks/2026-11-30-deus-orchestration/code-verification-report.md` и
`tasks/2026-11-30-deus-orchestration/c11-smoke/`.

## Prompt hardening: завершён

Planner prompt явно исключает runner-owned `SPEC.md`, `PLAN.md`, `plan.json` из diff
карточек и критериев чистоты git. Публичный контракт не менялся.

- typecheck 0, полный suite 663/663, stack suite 36/36;
- controlled stack `run-20261130T102121902Z` на Hy4 Free: plan review `pass` с первой
  попытки, rework 0/1, gate/verify/close успешны;
- 6 session traces подтверждают новый prompt в реальной planner-сессии;
- evidence: `.context/code-verification-report.md`, `.context/planner-hardening-smoke/`.

## Defect class in verify: реализован

- `SPEC.md` / `PLAN.md` в корне `deus`: classify `code|plan|spec|environment|none`.
- Plan review: `.context/plan-review-report.md` — готов после внесённых правок.
- C1–C6 реализованы; typecheck 0, full suite 678/678, stack/verdict/block 57/57.
- Evidence: `.context/code-verification-report-defect-class.md`.
- Live provider-прогон не выполнялся: сценарии покрыты детерминированным executor.

## Implementer split: plan review fail

- Активная задача: `SPEC.md` / `PLAN.md` в корне `deus` (`2026-12-01-implementer-split`).
- `kind: mechanical|exploratory`, опциональный `implementer-local`, эскалация
  `needs-exploration` без траты rework.
- Независимый review: **fail**, 9 `[Major]` (M1–M9) и 9 `[Minor]`.
- Отчёт: `tasks/2026-12-01-implementer-split/plan-review-report.md`.
- Следующий шаг: закрыть M1–M9 правками SPEC/PLAN до кода; главное — legacy
  plan-rework с optional `kind` (M1), один источник маршрута (M2), A4 на resume
  (M3), класс BLOCKED по фактическому агенту (M4), источник модели локала (M5),
  сброс `gateAttempt` при эскалации (M6), fingerprint после локала (M7),
  владелец перехода (M8), противоречия C1/C4/C5/C12 (M9).

Следующая отдельная SPEC — `workspace.path`, `budget` и runtime `reports_to`;
после неё вернуться к отложенным follow-up.

## Отложенные follow-up

1. Оптимизация/pagination followUp transcript polling после замера нагрузки.
2. `--prune`: уборка старых деревьев/веток/сессий, `--prune --older-than`.
3. Пагинация вместо `limit: 1000` в `selectReadyTasks`/`waiting`.
4. Индекс `wake_events(board_task_id, status)` и профилирование `stats()`.
5. Автоматический backup перед миграциями; rollback P1b — backup/restore.
6. Санитайз всех заметок (CLI/БД/wake), не только авто-лида.
7. Разрезать `cli.ts` и `team.ts` до второго раннера.
8. Логи с `runId`/`taskId`; `--board` печатает lease/blocked reason/ветки.
9. `workspace.path`, `budget` и runtime-поведение `reports_to` агентов — отдельная
   SPEC после текущей задачи defect class.

## Осознанно не чиним (при выбранной модели угроз)

- доска подделываема (`submit --board-gate passed`, актор — строка);
- гейт исполняет код агента (`npm test` из его worktree, `deus.json` из влитой ветки);
- `.deus`/`.git/hooks` доступны агенту, shell не изолирован;
- фильтр секретов — эвристика по именам;
- `node_modules` линкуется симлинками в проект (проверки должны быть read-only);
- сетевые ФС и несколько хостов не поддерживаются.

## Рабочие правила

- коммит и push — только по явной команде; решение по каждому коммиту спрашивать отдельно;
- субагенты не вызываются по текущему ограничению пользователя;
- живая проверка обязательна: unit-тесты не видят семантику реального сервиса;
- статусы в отчётах: ПОДТВЕРЖДЕНО / ГИПОТЕЗА / ОПРОВЕРГНУТО.
