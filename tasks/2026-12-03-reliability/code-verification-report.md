# Code verification — reliability: team cost on resume + SPEC approval

> Дата: 2026-12-03
> Задача: `SPEC.md` / `PLAN.md` — `2026-12-03-reliability`
> Метод: реализация C1–C2 в основном контексте, точечные тесты, затем полный suite;
> план review — последовательно в основном контексте, без субагентов по текущему
> ограничению пользователя.

## F. Соответствие SPEC/PLAN

| Карточка | Что сделано | Файлы |
|---|---|---|
| C1 | Team resume восстанавливает total work/lead cost из `team.json.summary`, не удваивает сумму, блокирует новую работу при исчерпанном/неизвестном prior cost; битые числа — `invalid_checkpoint` | `src/v2/team.ts`, `src/v2/team-state.ts`, `team.test.ts` |
| C2 | `confirmSpecStatus` переписывает `Status:` на `confirmed` (или вставляет), hash считается после записи; вопросы пишутся в `questions.md`, печатаются CLI и передаются planner/reviewer | `src/v2/stack.ts`, `src/v2/cli.ts`, `stack.test.ts`, `cli-stack.test.ts` |
| C3 | README, C3/C8, next-steps, INDEX обновлены | `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `.context/next-steps-deus.md`, `INDEX.md` |
| C4 | Верификация и отчёт | этот файл |

Публичный CLI, exit codes, `deus.json`, board/team/swarm/wake не менялись.

## G. Регрессионный анализ

- Team: схема `team.json` не менялась; resume старого чекпоинта с существующими
  `summary.cost`/`leadCost` работает. Новые поля не добавлены.
- Team: `summary.cost` теперь whole-run; два resume подряд дают 0.101 → 0.102, а не
  0.101 → 0.201. Проверено тестом.
- Team: unknown prior cost блокирует новый claim только при `--max-cost`; без cap
  поведение прежнее.
- Stack: approval меняет только строку `Status:`; golden-тесты проверяют точные байты.
  Post-approval tamper по-прежнему блокируется.
- Stack: approval без строки статуса вставляет `> Status: confirmed` после заголовка;
  hash совпадает в `spec` и `approval`.
- Stack: вопросы не блокируют approval; они видимы в `questions.md`, CLI и prompt.
- Legacy stack-чекпоинт, утверждённый до задачи, продолжает работать: approval уже
  хранит hash; повторный `--approve-spec` не требуется.

## H. Безопасность и наблюдаемость

- Новых сетевых вызовов, прав и зависимостей нет.
- Approval пишет только `SPEC.md` (строка статуса) и `questions.md` в `.deus/runs/<runId>/`;
  оба пути runner-owned. `writeAtomic` используется и для SPEC, и для questions.
- Вопросы — данные от архитектора; CLI печатает их как текст, не исполняет. Это не
  граница безопасности, а отображение.
- Team resume логирует накопленную стоимость или `unknown`; причина cost-stop
  по-прежнему содержит сумму и потолок.
- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]`: `confirmSpecStatus` ищет `Status:` только в первых 20 строках; строка
  ниже считается отсутствующей, и добавляется новая. Это осознанный компромисс против
  случайной замены в коде/примере. `questions.md` не санитайзится: это evidence, не
  исполняемый ввод.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | без ошибок |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/stack.test.ts src/__tests__/v2/cli-stack.test.ts` | 0 | 158/158 |
| `npm test -- --test-reporter=dot` | 0 | 747/747, fail 0, skipped 0 |
| `git diff --check` | 0 | без вывода |

Покрытые сценарии:

- team resume с prior cost = cap: сессии 0, причина `cost cap reached`, summary не 0;
- team resume с prior `costKnown=false`: сессии 0, причина `cost is unknown`;
- два resume: 0.101 → 0.102, без удвоения;
- team checkpoint с `NaN` в `summary.cost`: `invalid_checkpoint`, сессий 0;
- approval с `Status: draft`: файл `Status: confirmed`, hash = spec = approval;
- approval без строки статуса: строка добавлена, hash совпадает;
- approval с вопросами: `questions.md`, CLI, planner prompt и reviewer note;
- правка SPEC после approval: `changed after approval`;
- существующий `Status: confirmed`: байты не меняются.

## Live CLI smoke (2026-12-03)

- `npm run v2:smoke -- --model 'opencode-go/deepseek-v4.1-flash#high'` — `smoke: ok`, exit 0.
- Team resume с заранее заполненным чекпоинтом (`summary.cost = 0.15`, cap `0.15`):
  `--team-run --resume run-costlive --max-cost 0.15` напечатал
  `continuing with cost ~$0.1500`, затем `cost budget stopped: cost cap reached`;
  задача осталась `backlog`, сессия не открывалась, `summary.cost` остался `0.15`,
  `costCapped=true`; exit 1 — ожидаемый cost-stop.
- Это проверка живого CLI/checkpoint пути, а не реального накопления трат: чекпоинт
  был подготовлен вручную. Реальный spend и approval live не проверялись.

## Docs delta

- `src/v2/README.md` — stack шаг 5, team resume, `questions.md`.
- `SYSTEM_INVARIANTS.md` — C3 approval-status/hash/questions, C8 team cost resume.
- `.context/next-steps-deus.md` — follow-up №11 закрыт.
- `INDEX.md` — активная задача.

## Ограничения

- Live-матрикс не запускался: нужен отдельный бюджет и провайдер. Unit-тесты
  доказывают арифметику и байты, но не реальную семантику `--max-cost` на сервисе.
- Не проверены live: эскалация `implementer-local`, budget stop, unknown price,
  параллельный переполнение пула.
- `questions.md` не проверялся на нестандартные кодировки; `SPEC.md` с CRLF
  покрыт отдельным тестом `confirmSpecStatus`.
