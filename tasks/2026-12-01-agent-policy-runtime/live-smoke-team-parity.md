# Live smoke: workspace/budget в stack и team

Дата: 2026-12-02. Модель: `opencode-go/deepseek-v4.1-flash`. Потолки: stack `--max-cost 0.25`,
team `--max-cost 0.2`; фактический суммарный расход **~$0.082** (три прогона).

Репозитории: `/tmp/opencode/deus-live-a` (stack), `/tmp/opencode/deus-live-b` (team).
Оба — одноразовые git-репозитории с `npm test` (`node --test`) и `.deus/` в `.gitignore`.

## A. Stack: planner, budget, apply

### A1 — первый заход (отклонён ревьюером, полезный сигнал)

Конфиг: `implementer` и `implementer-local` с `workspace: src`, `budget { maxCost: 0.12, maxSteps: 3 }`.
Задача — добавить `greet` + тест. Прогон: `run-20261201T205956161Z`.

- Planner вернул **1 mechanical карточку** на однокарточную задачу — размер ведёт себя по смыслу.
- `agentUsage` уже на planning: architect 1 сессия, planner 2, reviewer 2, все `costKnown: true`.
- Reviewer дважды `changes_requested` → `blocked` (`plan rework limit reached`). Findings:
  SPEC остался `Status: draft` после `--approve-spec`; проверки от корня при `workspace: src`
  он считает неисполнимыми для mechanical-карточки.
- Расход $0.0319.

Вывод: `--approve-spec` фиксирует approval в checkpoint, но не меняет текст `SPEC.md`.
Редактор SPEC (документированный путь) снимает это; без него ревьюер видит «draft».

### A2 — успешный прогон (workspace убран, проверяется отдельно в B)

Перед approval `SPEC.md` вручную переведён в `Status: confirmed` и дописаны ответы на 3 вопроса.
Агенты: только `budget { maxCost: 0.12, maxSteps: 3 }`, без `workspace`. Прогон `run-20261201T210610755Z`.

| Проверка | Факт |
|---|---|
| Карточки | **2 mechanical**, по 3 checks; `PLAN.md` + `plan.json` записаны runner'ом |
| Rework плана | 1 (первый review → `changes_requested`, второй → `pass`) |
| Implement | `implementer-local` 2 сессии: `implement-create-greet-module`, `implement-add-greet-test` |
| Close | `implementer` 1 сессия |
| `agentUsage` | implementer-local `sessions=2, cost=0.00728, known=true`; implementer `1/0.00374`; verifier `2/0.01072`; planner `2`, reviewer `2` |
| Бюджет не сработал ложно | `sessions=2 < 3`, `cost 0.00728 < 0.12` |
| Итог | `succeeded`, apply `deus/run-20261201T210610755Z -> 8bd158a`, `src/greet.js`/`greet.test.js` в проекте, `npm test` зелёный |
| Стоимость | $0.0447 |

`cwd` в step-artifact пуст — это ожидаемо, у этих агентов нет `workspace`.

## B. Team: read-only и workspace

Репозиторий `deus-live-b`: агенты `reviewer` (`workspace: read-only`) и `implementer`
(`workspace: services/api`, `budget.maxSteps: 2`); две задачи; `--team-parallel 1`.
Прогон `run-20261201T211633251Z`.

| Проверка | Факт |
|---|---|
| read-only | `bt-c145efe262c8` → `blocked`, reason `executor failed: reviewer: workspace is read-only, but step bt-… requires write access`, cost `$0.0000`, `sessionID` нет |
| `maxSteps` не съеден | в `team.json.agentUsage` записи `reviewer` нет |
| workspace | `bt-2b200c7ef174` → `merged`; коммит `852e4c5` добавил `services/api/greet.js`, `services/api/greet.test.js` (+ локальный `package.json` от агента) |
| Сессия в подкаталоге | агент писал относительные файлы и читал `../../package.json` — cwd действительно `services/api` |
| Бюджет и цена | `agentUsage.implementer = { sessions: 1, cost: 0.00536, costKnown: true }` |
| Гейт | `npm test` в корне worktree: 2 теста, 0 fail |
| Итог | `merged=1, blocked=1`, exit 2 (`waiting`), общий cost $0.0054 |

## Найденный дефект (исправлен)

В A2 первый plan и первый plan-review были перезаписаны повторной попыткой:
`step-01-plan.md` и `step-01-plan-attempt-2.md` оказались идентичны (Attempt: 2), первый
review с `changes_requested` исчез. Причина: `executeStackStep` пишет `*-attempt-N.md`,
а следующий вызов `writeStepArtifact` без суффикса перезаписывает файл первой попытки.

Фикс: `writeStepArtifact` перед записью последней попытки копирует вытесняемый файл в
`*-attempt-<n-1>.md`, если его ещё нет. Тест расширен в
`stack.test.ts` («sends changes_requested back to planner once…»): проверяются оба attempt-файла
и canonical = `pass`. 738/738, typecheck 0.

## Что не проверено

- Перерасход на параллельном пуле (`--team-parallel 3` + один агент + тесный лимит).
- Эскалация `implementer-local` → `implementer` по живому `BLOCKED`.
- Stop по agent budget в реальном прогоне (`maxSteps`/`maxCost` сработали бы — проверено юнит-тестом).
- Модель с неизвестной ценой (probe).
- `workspace` — это cwd, не sandbox: агент читал файлы выше своего каталога.
