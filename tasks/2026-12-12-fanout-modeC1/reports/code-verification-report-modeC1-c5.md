# Verification: C5 fan-out C1 (CLI --board-from-plan)

VERDICT: pass
Defect class: none

## Команды (повторный прогон верификатором, workdir=deus)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/cli-board-from-plan.test.ts` | 0 | tests 8, pass 8, fail 0 (6.3s) |
| `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | tests 124, pass 124, fail 0 (31.8s) |
| `npm run typecheck` | 0 | tsc --noEmit, ошибок нет |

## Независимые spawn-пробы (temp-проект, CLI через spawnSync/spawn)

- Успех: exit 0; stdout: `plan: <hash>`, `team: coding (team-…)`, `mapping: …/.deus/fanout/<team>/<hash>.json`, строки `a -> bt-… layer=0 kind=exploratory files=1 depends_on=-`, `c -> bt-… layer=1 kind=mechanical files=1 depends_on=a,b`.
- БД напрямую (sqlite, board_tasks): 3 задачи, у всех `flow=session`, `status=backlog`; C: `depends_on_json=["bt-a…","bt-b…"]`; команд до=2 (main+coding), после=2 — adapter команду не создаёт.
- Mapping-файл: version/team/teamId/planHash/maxParallel + tasks[] с cardId/taskId/kind/layer/dependsOn/files[] по каждой карточке.
- `--board`: печатает только `[backlog] bt-… <title> (attempt 1)`; `depends_on` и `flow=` отсутствуют (подтверждено пробой: contains depends_on=false, flow==false) — см. оценку п.6 ниже.
- Побочки: `run.json` под `.deus` отсутствует; `.runs/` не создано.
- Repeat (тот же hash): exit 1 `error: invalid_input: plan <hash> was already created…`, задач по-прежнему 3.
- Нет команды: exit 1 `error: not_found: team not found: nope; create it with --team-add first (the adapter never creates a team)`.
- Несовместимые флаги (`--board-from-plan` + `--team-run`): exit 1 `error: invalid_input: --board-from-plan cannot be combined with --team-run`.
- Disabled (`mode:"off"`, предсуществующая 1 задача): exit 1 `error: invalid_input: adapter is disabled; set fanout.implement.mode="C1"`, задач 1, каталога `.deus/fanout` не создано.

Покрыто тестами (spawn, 8/8 зелёные): drift при живых задачах (pinned hash в stderr, статусы не тронуты), run_busy при занятом project lock (exit 1, `error: run_busy:`, 0 задач), два конкурентных spawn (коды [0,1], ровно 3 задачи, 1 mapping), битый JSON / 9 карточек / dangling dependsOn (exit 1, 0 задач), нет `--team-name` → exit 1, stray-guard не отклоняет `--board-from-plan --team-name` (доходит до config-gate).

## Карта DoD/acceptance ↔ evidence

| Пункт карточки C5 / SPEC §8 | Evidence |
|---|---|
| Опция `boardFromPlan`, парсинг как `--from-plan`, help-строка | diff cli.ts: поле, `case "--board-from-plan"` с `path.resolve(next())`, help |
| Требует `--team-name`; запрет с --team-run/--team-add/--board-task/--board/--board-graph/--resume/--from-plan/--pipeline/--smoke/позиционной задачей | diff cli.ts (список вместе все 10) + тест «rejects incompatible flags» + проба INCOMPAT |
| `config.pipeline` сам не мешает (запрет только явный `--pipeline`) | в списке только `options.pipelineExplicit` |
| Stray-guard: `--team-name` не отклоняется при `--board-from-plan` | diff: `&& options.boardFromPlan === undefined` + тест (доходит до config-gate, не «only valid») |
| Диспетчеризация до `ensureDeusDir` | main(): ветка `boardFromPlan` перед `showBoard` и перед ensure-контуром (cli.ts:2541-2545) |
| Config-gate `mode!=C1` → `invalid_input` до доски | `runBoardFromPlan`: loadConfig → печать ошибки → return 1 до adapter; тест disabled (0/1 задач неизменно) + проба DISABLED (нет fanout-каталога) |
| Делегирование в `runPlanBoardAdapter` (C4), maxParallel из конфига ?? 3 | diff; mapping maxParallel=3 в пробе |
| Печать `lines` в stdout; успех 0 | проба ADAPTER stdout |
| Отказы: `error: <code>: <msg>`, exit 1, свой обработчик (не reportBoardError), PlanBoardError+RunBusyError | diff `runBoardFromPlan`; пробы repeat/not_found/run_busy-тест |
| Adapter не запускает сессий, не пишет run.json, не создаёт команду | проба: run.json отсутствует, teams 2→2 |
| Тест 1: создаёт 3 задачи flow=session, depends_on C→{A,B}, mapping, stdout `cardId -> bt-…` | проба (sqlite+mapping+stdout) и тест «creates tasks…» |
| Тест: disabled → exit 1, число задач неизменно | проба DISABLED + тест |
| Тест: невалидный план (битый JSON, 9 карточек, dangling) → 0 задач | тест «refuses before writing on an invalid plan» |
| Тест: repeat тот же hash / drift при живых → отказ, неизменно | проба REPEAT + тест |
| Тест: run_busy | тест «refuses while a team run holds the project lock» |
| Тест: два конкурентных → один набор | тест «two concurrent adapters create exactly one set» |
| Тест: нет --team-name / нет команды → not_found + подсказка --team-add | тест + проба NOTEAM |
| П.6: `--board` показывает 3 задачи с depends_on/flow=session | Частично дословно невыполним (см. ниже): `--board` показывает 3 задачи, но полей depends_on/flow для session не печатает. flow/depends доказаны сильнее: sqlite `flow=session`+`depends_on_json`, mapping, stdout adapter (`depends_on=a,b`) |

## Оценка отклонения по п.6 карточки

Приемлемо, не дефект кода и не блокер pass:

- Предпосылка карточки «существующий вывод `--board` показывает depends_on/flow=session без правок» фактически ложна для session-задач: `showBoard` (cli.ts:1339-1341) возвращает пустой суффикс для не-stack flow, depends_on не печатает никому. Проба подтвердила: вывод не содержит ни `depends_on`, ни `flow=`.
- SPEC §8 требует не текст `--board`, а: 3 задачи `flow=session`, `depends_on` C→{A,B}, mapping с planHash/kind/files, stdout печатает mapping. Все четыре доказаны пробой напрямую по БД/mapping/stdout adapter — это сильнее терминального рендера.
- Исполнитель отклонение раскрыл в отчёте, а не замаскировал; тест дополнительно проверяет, что `--board` показывает ровно 3 задачи.
- Менять `showBoard` ради п.6 — scope creep за пределы карточки («без правок board»); если нужен человекочитаемый depends_on в `--board` — отдельная карточка.

## Регрессии / scope

- `git diff --name-only HEAD` по cli-board.test.ts, cli-team.test.ts, team.ts, board.ts — пусто: ожидания не менялись; 124/124 зелёные повторным прогоном.
- Дифф C5 ограничен `src/v2/cli.ts` (+67/-2, только C5-ханки: импорт, поле, help, parse, валидация, stray-guard, `runBoardFromPlan`, диспетчеризация) и новым `cli-board-from-plan.test.ts`. Остальные модифицированные/новые файлы — принятые C1–C4.
- Отладочного мусора в диффе нет; чужие ошибки пробрасываются (`throw error`), не глотаются.

## Не удалось проверить

- Ничего из DoD C5: все три команды карточки и spawn-пробы выполнены верификатором заново. Live/paid прогоны не требовались (SPEC §5, fake/локальные фикстуры).
