# SPEC: board phase 2c — follow-up fixes

> Task: 2026-12-09-board-phase2c-followups
> Status: active — confirmed 2026-12-09
> Решения пользователя 2026-12-09: OQ1 (#3) → один bounded re-discovery retry
> в CLI + документация; OQ2 (#1) → строгая валидация `stepModels` на
> team-stack пути.
> Базовая линия: HEAD `91d1b52de42653f1dc721c209950623a5223088e`, ветка `master`,
> дерево чистое (`git status --short` пуст)
> Дата SPEC: 2026-12-09
> Проект: deus V2 runner (`src/v2`)
> Источник истины: `DESIGN-DECISIONS.md` § «Board phase 2c — follow-ups (2026-12-09)»
> (строки 650–658)
> Архив 2c: `tasks/2026-12-08-board-phase2c/` (`SPEC.md`, `PLAN.md`, `STATUS.md`,
> `reports/`)
> Контракт phase 2: `tasks/2026-12-07-board-phase2b/SPEC.md`
> Этот документ не переоткрывает закрытый scope 2c и не меняет архив/DESIGN-DECISIONS.

## 1. Проблема и цель

2c закрыта: live smoke прошёл, две stack-карточки дошли до `done`, C16 и README
обновлены. Остались четыре узких residual и один тестовый пробел, которые не
блокировали закрытие 2c, но оставляют систему в нечестном состоянии:

1. **Preflight и executor видят разные модели.** `assertStackAvailability`
   резолвит роль синтетическим `step.id` (`architect`, `planner`, …), а
   card-stack исполняет реальные шаги (`discover`, `plan`, `plan-review`, …).
   `stepModels` по реальному id не виден cap-preflight; на team-stack пути
   `stepModels` вообще не проходит `validateStepModels`. Это позволяет
   preflight-у пропустить неизвестную/дорогую модель, которую затем возьмёт
   сессия.
2. **`CardStackOptions.modelFor` optional с fallback.** `CodingTeamOptions.cardStack.modelFor`
   необязателен, а `runStackTask` подставляет `?? stackModelFor(options)`. Этот
   fallback не получает `stepModels`/`profile`, поэтому API-путь и CLI-путь
   резолвят модели по-разному; отсутствие обязательного резолвера скрыто.
3. **Холодный старт `--team-run`.** Первый запуск на новом каталоге может упасть
   до claim с `stack role agent "..." is not available`: scoped `agent.list`
   вернул неполный непустой список. Повтор помогает; сессий, трат и мутаций нет.
   Решение — один bounded re-discovery retry в CLI плюс документация (S3).
4. **README (2 формулировки).** `--max-cost` назван «hard cap», хотя это порог
   остановки; про `appliedUsageKeys` сказано «отсутствие/дубликат —
   `invalid_checkpoint`», хотя отсутствие = `[]`, ошибка только у битой формы
   (и дубликата по C16).
5. **Нет mid-run fail-closed e2e (C4).** Есть тест только на отказ записи
   `team.json` до первой сессии; отказ после завершённой сессии не покрыт.

**Цель:** сделать модель на preflight, в executor и ledger одной и той же;
валидировать `stepModels` на team-stack пути; убрать неявный fallback
резолвера; добавить один bounded re-discovery retry для холодного старта и
документировать его; привести README в соответствие с контрактом; доказать
mid-run fail-closed тестом. Не менять gate/merge/accept, `flow=session` и схему
доски.

## 2. Подтверждено ранее и не переоткрывается

| Решение | Подтверждено | Что follow-up не меняет |
|---|---|---|
| 2c закрыта | `tasks/2026-12-08-board-phase2c/STATUS.md`: `done`, коммит `149aa1c`, live smoke pass, 2 карточки `done`, `$0.05031453` known | Scope 2c, Q1–Q5, C16, live evidence |
| Gate/merge/accept, sequential, lock+CAS, hash guard, resume, cancel, external merge | 2b/2c verified | Не ослабляются и не переделываются |
| `flow=session` parity | phase 1/2a/2b/2c | Одна executor-сессия, прежние prompt/gate/merge/accept |
| #5 cross-actor resume | DESIGN-DECISIONS #5: `won't-fix` | Не чиним; escape §8.3 п.8 остаётся ограниченным `assignee === actor` |
| Архив 2c и `DESIGN-DECISIONS.md` | заморожены | Не редактируются |

## 3. Факты текущего кода (HEAD `91d1b52`)

| # | Факт | Где |
|---|---|---|
| 1a | `assertStackAvailability` принимает `modelFor`, но при `maxCost` строит роли синтетически: `modelFor({ id: role, agent, task: "" })`, где `role` = `architect`/`planner`/`reviewer`/`implementer`/`verifier` | `src/v2/team.ts:583`, `:683-705` |
| 1b | `resolveStepModel` ищет `stepModels[step.id]`; реальные id card-stack — `discover`, `plan`, `plan-review`, `close` (id `implement`/`verify` надо зафиксировать в PLAN) | `src/v2/model.ts:94-118`; `src/v2/card-stack.ts:880-882`, `:1063-1074`, `:2281-2282` |
| 1c | `effective` implementer-модель резолвится отдельно через `resolveImplementerModel`, без `stepModels`; preflight проверяет и её, и синтетический `modelFor({id:"implementer"})`, но не реальный implement-шаг | `src/v2/team.ts:619-627`, `:683-705` |
| 1d | На `--team-run` `config.stepModels` передаётся в `stackModelFor` и используется, но `validateStepModels` не вызывается | `src/v2/cli.ts:2212`, `:2275-2281`; единственный вызов `validateStepModels` — `:2515` |
| 1e | На pipeline-пути `validateStepModels` вызывается только при `staticSteps !== undefined`; для `pipeline=stack` `staticSteps` undefined → `stepModels is not supported for pipeline "stack"` | `src/v2/cli.ts:2488-2516` |
| 2a | `CodingTeamOptions.cardStack.modelFor?:` optional; `runStackTask` делает `cardStack.modelFor ?? stackModelFor(options)` | `src/v2/team.ts:150-154`, `:1554` |
| 2b | Fallback `stackModelFor(options)` не получает `stepModels`/`profile`: их нет в `CodingTeamOptions` | `src/v2/team.ts:758-774`, `:1554` |
| 2c | `CardStackOptions.modelFor` уже required и проверяется | `src/v2/card-stack.ts:93`, `:601-602`, `:682` |
| 3a | `fetchAgents` использует scoped `agent.list`; fallback на default только если видимый scoped-список пуст | `src/v2/agents.ts:53-92` |
| 3b | Неполный непустой scoped-список проходит проверку и даёт `stack role agent ... is not available` до claim | `src/v2/agents.ts:82`; `src/v2/team.ts:651-657`; отчёт 2c, строки 466–472 |
| 3c | Повтор помогает; сессий/трат/мутаций доски и card нет | отчёт 2c, строки 466–472 |
| 3d | В CLI сейчас нет ретрая discovery: `listAgentRefs`/`loadAgents` вызываются по одному разу до claim | `src/v2/cli.ts:2266-2274` |
| 4a | README называет `--max-cost` «hard cap» | `src/v2/README.md:1282` |
| 4b | README говорит «отсутствие/дубликат ключей — `invalid_checkpoint`», что противоречит `:836` и C16:484 (отсутствие = `[]`) | `src/v2/README.md:836`, `:1290`; `SYSTEM_INVARIANTS.md:484` |
| 4c | CLI help уже формулирует «stop threshold, not a hard cap» | `src/v2/cli.ts:219` |
| 6a | Есть e2e fail-closed только для bootstrap до первой сессии (`team.json` — каталог) | `src/__tests__/v2/team.test.ts:758-786` |
| 6b | Mid-run отказ `onUsageRecorded`/`beforeSession` описан в коде, отдельного e2e нет | `src/v2/team.ts:1725-1790` |

## 4. Scope

### S1 (#1). Preflight ↔ `stepModels`: одна модель, одна валидация

**Что должно стать правдой:**

- Preflight резолвит модель каждой роли через тот же реальный
  `PipelineStepDef` (тот же `id` и `agent`), который использует card-stack для
  этой роли. Синтетические role-id больше не являются единственным источником.
- Набор моделей preflight покрывает все шаги, которые карточка может запустить,
  включая условные (local implementer, closing); если шаг условный —
  preflight over-approximates, а не пропускает.
- `stepModels`-override по реальному id шага влияет на preflight-цену и
  knownness ровно так же, как на сессию и ledger. При `--max-cost` неизвестная
  цена такой модели — отказ до claim.
- На team-stack пути `config.stepModels` проходит `validateStepModels` против
  набора stack-шагов; неизвестный ключ — `invalid_input` до claim, без сессии и
  мутаций доски.
- Если среди выбранных задач нет stack-карточки, `stepModels` не используется и
  не блокирует session-задачи (решение D1).
- Порядок `explicitModel → stepModels → step.model → profile → agent model →
  fallback` не меняется.

**Трассировка:** DESIGN-DECISIONS #1; `team.ts:583-715`; `model.ts:94-137`;
`cli.ts:2275-2281`; C16:492.

### S2 (#2). `CardStackOptions.modelFor` обязателен на team-stack пути

**Что должно стать правдой:**

- `CodingTeamOptions.cardStack.modelFor` — required в типе; fallback
  `?? stackModelFor(options)` удалён.
- Preflight и card-stack получают один и тот же резолвер (одна ссылка на
  функцию), а не два независимо построенных.
- Для не typed/JS-вызова отсутствие резолвера — `invalid_input` до claim, без
  сессии и мутаций (решение D2).
- CLI уже передаёт резолвер; остальные call sites (тесты, API) обновлены.

**Трассировка:** DESIGN-DECISIONS #2; `team.ts:150-154`, `:1554`;
`card-stack.ts:93`, `:601-602`.

### S3 (#3). Холодный старт `--team-run`: один bounded re-discovery retry + документация

**Решение D3:** при выбранных stack-задачах CLI делает ровно один повтор
discovery, если обязательной stack-роли нет в живом списке агентов; после
повтора — та же ошибка, если роль так и не появилась. Документация в README
тоже добавляется.

**Что должно стать правдой:**

- Условие срабатывания: среди выбранных задач есть stack-карточка
  (`stackTasks.length > 0`) и в результате discovery отсутствует хотя бы одна
  обязательная stack-роль (`architect`/`planner`/`reviewer`/`implementer`/
  `verifier`, а также `implementer-local`, если он обязателен для выбранного
  профиля). Вне этого условия ретрая нет.
- Повтор ровно один: CLI повторяет scoped discovery (`listAgentRefs` и
  `loadAgents`/общий путь discovery) один раз, затем заново проверяет роли.
  Бесконечных циклов и повторов «до успеха» нет.
- Если после повтора роль всё ещё отсутствует — возвращается та же ошибка, что
  и сейчас (`stack role agent "..." is not available; available agents: ...`),
  до claim.
- До и после повтора: ни одной сессии, ни одной траты, ни одной мутации доски,
  worktree или `card.json`. Ошибка остаётся pre-claim/pre-spend.
- Повтор не маскирует реальную ошибку конфигурации: если роль действительно не
  определена, пользователь видит тот же список доступных агентов и то же имя
  отсутствующей роли; ретрай не превращает ошибку в «успех».
- Причина неполного scoped `agent.list` по-прежнему не установлена; ретрай —
  bounded-компенсация, а не утверждение о причине.
- README, раздел «Ограничения текущего среза» (или team-run): первый запуск на
  новом каталоге может получить неполный scoped-список; CLI повторяет
  discovery один раз; если роль реально отсутствует — та же ошибка; трат и
  мутаций нет.

**Трассировка:** DESIGN-DECISIONS #3; `agents.ts:53-92`; `cli.ts:2266-2274`;
`team.ts:651-657`; отчёт 2c:466-472.

### S4 (#4). README: `--max-cost` и `appliedUsageKeys`

**Что должно стать правдой:**

- `src/v2/README.md:1282`: `--max-cost` — агрегатный **порог остановки**
  (stop threshold), не жёсткий потолок; новая платная сессия не стартует при
  известной трате ≥ cap; unknown останавливает; возможен перелёт одной сессии;
  `maxCost=0` не запускает работу; `--no-max-cost` снимает глобальный cap.
- `src/v2/README.md:1290`: `appliedUsageKeys` — optional; **отсутствие = `[]`**;
  ошибка только у битой формы (не массив строк) и дубликата; это согласовано с
  `:836` и C16:484.
- Формулировки не противоречат CLI help (`cli.ts:219`) и C16:488.

**Трассировка:** DESIGN-DECISIONS #4; `README.md:836`, `:1282`, `:1290`;
`SYSTEM_INVARIANTS.md:484`, `:488`.

### S5 (#6). Mid-run fail-closed e2e (C4)

**Что должно стать правдой:**

- Новый e2e-тест: две stack-карточки в одном team-run; bootstrap `team.json`
  успешен; после завершения сессии первой карточки `team.json` становится
  неwritable (тест меняет файл/каталог из executor или эквивалентно).
  Reconciliation в `onUsageRecorded` падает.
- Тест доказывает: ровно одна сессия открыта; вторая карточка не стартует и не
  claim-ится; run останавливается fail-closed с `invalid_checkpoint` (throw или
  blocked — по текущему контракту C4, зафиксировать в PLAN); `card.json`
  сохраняет complete-ledger как audit; частичной записи `team.json` нет;
  `done` ни у одной карточки нет.
- Если тест вскрывает реальный fail-open, фикс ограничен приведением поведения
  к уже заявленному C4; новый scope не открывается.

**Трассировка:** DESIGN-DECISIONS #1 (последняя фраза); `team.ts:1725-1790`;
`team.test.ts:758-786`.

## 5. Non-goals

- **#5 cross-actor resume — `won't-fix`.** Escape §8.3 п.8 покрывает только
  `assignee === actor` текущего прогона; claim чужим actor → `invalid_input`.
- Не переоткрывать закрытый scope 2c, Q1–Q5, C16, live evidence.
- Не менять `flow=session`, gate/merge/accept, sequential, lock+CAS, hash guard,
  resume/cancel, external merge.
- Не менять схему `board.db` (v7), формат `card.json`/`team.json`.
- Не добавлять CLI-команды, флаги, exit-коды.
- Не добавлять ретрай «до успеха», повторные циклы или ретрай вне условия S3
  (выбранные stack-задачи + отсутствие обязательной роли); разрешён ровно один
  bounded re-discovery.
- Не запускать live/paid прогон; проверка — тесты и typecheck.
- Не трогать V1, `DESIGN-DECISIONS.md`, архив 2c, `deus.json`, `.opencode/**`.
- Не чинить residual 2b (`tookOverStale`, deferred-Promise cancel,
  `stackFinalIdentity mismatch`) и прочие известные ограничения.
- Не добавлять новых зависимостей и нового writer-а состояния.

## 6. Контракты данных

- **Форматы не меняются.** `card.json.version=1`, `team.json.summary` и
  `board.db` schema v7 остаются прежними. Миграций нет.
- **`stepModels`:** ключ — id шага, значение — model ref; семантика не
  меняется, но на team-stack пути ключи валидируются против реального набора
  stack-шагов. Ошибка — `invalid_input` до claim.
- **`CardStackOptions.modelFor`:** остаётся required.
  **`CodingTeamOptions.cardStack.modelFor`:** становится required; fallback
  удаляется. Ошибка отсутствия — `invalid_input` до claim.
- **Коды ошибок:** `invalid_input` для preflight/валидации,
  `invalid_checkpoint` для reconciliation. Новых кодов нет.
- **Docs-контракт:** `--max-cost` — stop threshold; `appliedUsageKeys` —
  absence = `[]`; битая форма/дубликат = `invalid_checkpoint`.
- **Тестовый контракт:** новый mid-run тест не заменяет существующий
  pre-first-session тест; оба остаются зелёными.

## 7. Сценарии

### L1. `stepModels` по реальному шагу (happy path)

1. В `deus.json` есть `stepModels: { discover: "cheap/model#high" }`.
2. `--team-run` выбирает stack-карточку, `--max-cost` задан.
3. CLI валидирует ключ `discover` против stack-шагов и строит `modelFor`.
4. Preflight резолвит `discover` тем же `PipelineStepDef`, что и executor, и
   видит `cheap/model#high`; цена известна — proceed.
5. Сессия discover и ledger используют `cheap/model#high`; cap видит ту же цену.

### L2. Опечатка в `stepModels`

1. `stepModels: { discovr: "..." }`, выбрана stack-карточка.
2. `validateStepModels` падает до claim: `stepModels refers to unknown step
   "discovr" for pipeline "stack"`.
3. Доска, worktree и card не мутированы; сессий нет.

### L3. Неизвестная цена override

1. `stepModels: { discover: "unknown/model#high" }`, `--max-cost`.
2. Preflight видит неизвестную цену реального discover-шага и отказывает до
   claim.
3. Без `--max-cost` сессия может стартовать, но `costKnown=false`; unknown не
   превращается в `$0`.

### L4. Team-API без резолвера

1. Вызывающий передаёт `cardStack: { agents, executor }` без `modelFor`.
2. `runStackTask` отказывает `invalid_input` до claim; сессий нет.

### L5. Холодный старт

1. Новый каталог, первый `--team-run` со stack-карточкой; discovery вернул
   неполный список.
2. CLI видит отсутствие обязательной роли и делает ровно один повтор discovery.
3. Если повтор вернул полный список — preflight/claim продолжаются; если роль
   всё ещё отсутствует — та же ошибка до claim.
4. Трат и мутаций нет; README объясняет поведение.

### L6. Mid-run отказ `team.json`

1. Две stack-карточки; bootstrap `team.json` успешен.
2. Первая сессия завершается; перед `onUsageRecorded` `team.json` становится
   неwritable.
3. Reconciliation падает; run останавливается fail-closed; вторая карточка не
   стартует; `card.json` хранит complete-ledger; частичной записи `team.json`
   нет.
4. После восстановления файла повторная сверка применяет ключ ровно один раз.

## 8. Инварианты

1. **Одна модель на шаг.** Preflight, executor и ledger используют один
   резолвер и один реальный `step.id`; synthetic role-id не является
   единственным источником модели.
2. **`stepModels` валидируется.** На team-stack пути неизвестный ключ —
   `invalid_input` до claim; молчаливого игнорирования нет.
3. **Нет неявного fallback.** `cardStack.modelFor` обязателен; preflight и
   card-stack получают одну функцию.
4. **Холодный старт безопасен.** При выбранных stack-задачах и отсутствии
   обязательной роли CLI делает ровно один bounded re-discovery; ошибка,
   сессии и траты остаются pre-claim; после повтора — та же ошибка, без
   маскировки конфигурационной ошибки.
5. **Docs = behavior.** `--max-cost` — порог остановки; absence
   `appliedUsageKeys` = `[]`; ошибка только у битой формы/дубликата.
6. **Mid-run fail-closed.** Отказ записи reconciliation после сессии не
   открывает следующую сессию/карточку, не оставляет частичный `team.json`;
   card-ledger остаётся audit.
7. **2c/2b сохраняются.** Gate/merge/accept, `flow=session`, schema, exit-коды
   и внешний merge не меняются.

## 9. Design brief (кратко)

**Состояние.** Нового состояния нет. Резолв модели — чистая функция; preflight
и executor — два call site одного резолвера. Ошибка cold start — существующее
pre-claim состояние; добавлен один bounded retry в CLI, а не новый слой
состояния.

**Границы.**
- `card-stack.ts` владеет реальными `PipelineStepDef` шагов; preflight должен
  потреблять их (или экспортированный id/def-набор), а не дублировать имена
  ролей.
- `model.ts` владеет порядком precedence; не менять.
- `team.ts` владеет preflight и wiring; `cli.ts` — сборкой `cardStack`,
  валидацией конфига и одним повтором discovery.
- Нового writer-а `card.json`/`team.json`/`board.db` нет.

**Альтернативы.**
- Маппинг role→step id в preflight: отклонён — дублирование, снова разъедется.
- Запретить `stepModels` на stack полностью: отклонён — теряется существующая
  возможность и ломается симметрия с pipeline.
- Оставить optional `modelFor` с fallback: отклонён — скрытое расхождение
  call paths.
- Только документация без ретрая для cold start: отклонена пользователем.
- Один bounded re-discovery: принят (только missing-role при выбранных
  stack-задачах). Ретрай «до успеха»/цикл отклонён — неограничен, маскирует
  реальную ошибку конфигурации и зависит от таймингов.

**Бюджет сложности.** Один общий источник step-def/id для preflight и
card-stack; один вызов `validateStepModels`; одно обязательное поле; один
runtime-guard; один bounded re-discovery; один e2e-тест. Новых модулей,
зависимостей и схем нет.

## 10. Acceptance

| ID | Пункт | Проверка |
|---|---|---|
| A1 | #1 preflight ↔ `stepModels` | `team.test.ts`: override по реальному `discover` виден preflight (unknown price при `--max-cost` → отказ до claim) и попадает в executor/ledger; `stepModels` с неизвестным ключом на team-stack → `invalid_input` до claim; session/worktree/card не мутированы; regression precedence `stackModelFor` зелёный |
| A2 | #2 обязательный `modelFor` | `npm run typecheck` — 0; в `team.ts` нет `?? stackModelFor`; вызов без `modelFor` → `invalid_input` до claim; preflight и card-stack получают одну функцию; все call sites обновлены |
| A3 | #3 cold start | CLI-тест с инъецируемым discovery: первый результат без обязательной stack-роли, второй — полный → ровно два вызова discovery, run проходит дальше (или helper возвращает полный набор); если оба результата без роли → ровно два вызова, та же ошибка `stack role agent ... is not available`, ни одной сессии/траты/мутации; README-пункт про cold start и один повтор есть |
| A4 | #4 README | В `README.md` нет утверждения «`--max-cost` включает hard cap»; есть «порог остановки»; `appliedUsageKeys`: absence = `[]`, битая форма/дубликат = `invalid_checkpoint`; согласовано с `:836`, `cli.ts:219`, C16:484/488 |
| A5 | #6 mid-run e2e | Новый тест: две stack-карточки; после первой сессии `team.json` неwritable; ровно одна сессия; вторая карточка не стартует; run fail-closed с `invalid_checkpoint`; `card.json` complete; `team.json` без частичной записи; существующий pre-first-session тест зелёный |
| A6 | Regression/scope | `npm test` — полный зелёный; `npm run typecheck` — 0; diff не трогает `board.db`/форматы/`flow=session`/gate/merge/accept; нет новых CLI-флагов/exit-кодов; архив и `DESIGN-DECISIONS.md` не изменены |

## 11. Деградация и откат

- S1/S2 — код без миграций; откат = revert карточки, поведение 2c
  восстанавливается. Если строгая валидация `stepModels` ломает существующий
  общий `deus.json`, это осознанное изменение (D1), а не тихий обход.
- S3 — код + docs; откат = убрать повтор и оставить README-пункт (или наоборот);
  поведение при реально отсутствующей роли не меняется, данных не появляется.
- S4 — только docs; откат = удалить/поправить абзац, поведение не меняется.
- S5 — тест; если он вскрывает fail-open, фикс ограничен C4. Ослаблять
  fail-closed, чтобы тест стал зелёным, запрещено.
- Live/paid прогон не требуется; при желании — отдельное подтверждение и
  бюджет, вне этого scope.

## 12. Решения и PLAN-вопросы

- **D1 (принято 2026-12-09, бывший OQ2):** строгая валидация `stepModels` на
  team-stack пути; неизвестный ключ — `invalid_input` до claim. Если среди
  выбранных задач нет stack-карточки, `stepModels` не используется и не
  блокирует session-задачи.
- **D2 (принято):** `cardStack.modelFor` required + runtime-guard
  `invalid_input` до claim.
- **D3 (принято 2026-12-09, бывший OQ1):** холодный старт — один bounded
  re-discovery retry в CLI (только при выбранных stack-задачах и отсутствии
  обязательной роли) плюс README-пункт; не только документация.
- **OQ3 (PLAN, не пользователь):** точная поверхность mid-run отказа (throw vs
  blocked) и точные id `implement`/`verify` фиксируются в PLAN по текущему коду.
