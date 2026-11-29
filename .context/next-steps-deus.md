# deus: что дальше (состояние на 2026-11-29)

> Точка входа для продолжения работы. Baseline commit: `eddbd3c` (C0–C5 запушены);
> Runtime P1/P1b — `6e71206`. Текущие тесты: 592, `typecheck` 0, `v2:smoke` ok,
> live same-id probe OpenCode 2.4.2 — один durable admission.

## Где мы сейчас

Закрыты 8 кирпичей, аудит и два runtime-усиления:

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
| Orchestration C6 | done; CLI/artifacts/safe apply, 592 теста, live Hy4 + DeepSeek, не закоммичена |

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

## Активная задача

`SPEC.md + PLAN.md`: пятиролевый pipeline, model routing, teams и
bounded swarm. SPEC активирован, PLAN готов после ручного review без `[Critical]`/`[Major]`;
отчёт `.context/plan-review-report.md`. C0–C5 запушены; C5 — коммит `eddbd3c`.
C6 (stack CLI/artifacts/apply integration) завершён: 592 теста, typecheck и smoke
зелёные. CLI печатает точную resume-команду, сохраняет явный `--model`, отклоняет
несовместимые stack-флаги и возвращает `2` при ожидающем merge. `run.md` содержит
phase/hashes/current card/verdict, а `applyRun` сам отказывает не-`succeeded`
checkpoint. Контролируемые stack-циклы Hy4 Free и DeepSeek V4.1 Flash `high` прошли
approval → plan review → card → gate → verify → close → merge. HungerG исключён
пользователем. Следующий шаг — C7 (team task agent/model и policy).
`workspace/budget/reports_to` остаются follow-up.

## Отложенные follow-up

1. Оптимизация/pagination followUp transcript polling после замера нагрузки.
2. `--prune`: уборка старых деревьев/веток/сессий, `--prune --older-than`.
3. Пагинация вместо `limit: 1000` в `selectReadyTasks`/`waiting`.
4. Индекс `wake_events(board_task_id, status)` и профилирование `stats()`.
5. Автоматический backup перед миграциями; rollback P1b — backup/restore.
6. Санитайз всех заметок (CLI/БД/wake), не только авто-лида.
7. Разрезать `cli.ts` и `team.ts` до второго раннера.
8. Логи с `runId`/`taskId`; `--board` печатает lease/blocked reason/ветки.
9. `workspace.path`, `budget` и runtime-поведение `reports_to` агентов.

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
