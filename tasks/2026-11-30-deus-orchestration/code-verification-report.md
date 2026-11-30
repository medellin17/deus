# Code verification — orchestration C0–C11

> Дата: 2026-11-30
> Карточки: C0–C11 из `PLAN.md`
> Метод: ручной review в основном контексте по `code-verifier`; субагенты не вызывались.

## F. Соответствие плану

**Реализация соответствует C0.**

Реализовано:

- `src/v2/model.ts`: единый model ref parser, профили `default/local`, resolver,
  копирование steps при применении профиля, валидация `stepModels`.
- `PipelineStepDef.model` и `StepExecution.model`.
- `deus.json.modelProfile` и `deus.json.stepModels` с ранней валидацией.
- `SessionExecutor.modelFor(step)` и фактическая модель в session/evidence.
- CLI preflight effective models до первой сессии; unknown step id/invalid ref/
  unknown price при cap отклоняются.
- `auto`/`--from-plan` не получают `stepModels` и profile overrides.
- Artifacts `step-*.md`, `planner.md`, `run.md` показывают фактическую модель.
- Документация и `SYSTEM_INVARIANTS.md` обновлены.

Подключение stack/team/swarm к resolver отнесено следующим карточкам C3/C7/C9, как
и предусмотрено порядком PLAN; публичные функции уже готовы.

## G. Регрессионный анализ

- `parseModelRef` сохранён через re-export из `client.ts`; старые import paths
  продолжают работать.
- `SessionExecutor.modelFor` — внутренний контракт; оба call site обновлены,
  typecheck и полный test suite проходят.
- Старые `build/fix/audit` используют agent id `plan/build` с role `worker`, поэтому
  default profile не меняет их модель.
- `runPlanOnly` сохраняет frontmatter → run fallback; explicit `--model` прежний.
- Resume использует тот же resolver; `state.model` остаётся fallback.
- Unknown price с `maxCost` по-прежнему hard fail; unknown cost без cap не
  превращается в ноль.
- Внешние сервисы/БД не добавлялись.

Регрессии не выявлены.

## H. Качество, безопасность, наблюдаемость

- Новые пользовательские входы (`modelProfile`, `stepModels`, model refs)
  валидируются до сессии.
- `profileModel` использует `Object.hasOwn`, поэтому role вроде `constructor` не
  трактуется как inherited model.
- `parseStepModels` строит объект через `Object.fromEntries`, без prototype setter.
- Ошибки не проглатываются; невалидная модель даёт явную ошибку.
- Отладочного мусора и новых зависимостей нет.
- Модель логируется при override и сохраняется в artifacts/checkpoint.
- Diff ограничен C0, тестами, документацией и ранее активированными SPEC/PLAN.

Проблемы `[Critical]`/`[Major]` не выявлены.

## Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 527`, `pass 527`, `fail 0` |
| `npm run v2:smoke` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Дополнительная проверка: CLI-тесты подтверждают, что invalid model, unknown step
id, dynamic `stepModels` и unknown capped step model отклоняются до service/session.

## Документация и инварианты

- `src/v2/README.md`: новые config-поля, приоритет, ограничения dynamic modes.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C0 — model policy`.
- `PLAN.md`: C0 отмечен выполненной.
- `.context/next-steps-deus.md`: следующая карточка C2.

## C1. Пять ролей и permission overlay

**Реализация соответствует C1.**

- Добавлены `.opencode/agents/{architect,planner,reviewer,implementer,verifier}.md`
  с `mode: all`, `role`, моделями и инструкциями, адаптированными из `gemini-skills`.
- `src/v2/roles.ts` резолвит live agent id, проверяет optional local role metadata
  и выдаёт read-only overlay для всех фаз кроме implementer/close.
- Reviewer/verifier дополнительно запрещают edit/write/shell/subagent в frontmatter.
- Старые пайплайны не переведены на новые роли.
- `workspace/budget/reports_to` не применяются согласно решению владельца.

Регрессии не выявлены: новые agent files не меняют существующие id, а resolver
используется только stack-карточками C3–C5. Typecheck и полный suite зелёные.

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 532`, `pass 532`, `fail 0` |
| `npm run v2:smoke` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

## C2. Structured verdict parser

**Реализация соответствует C2.**

- `src/v2/verdict.ts` принимает только один JSON object или один fenced block.
- Валидируются verdict enum, severity, file/line, problem, required_change и evidence.
- `pass`/`changes_requested`/`blocked` имеют fail-closed правила согласованности.
- Duplicate `verdict` keys, prose и несколько объектов отклоняются.
- `formatVerdict` готовит actionable findings для rework.
- Интеграция с переходами выполняется в C4–C5; старые review шаги не менялись.

Регрессии не выявлены: модуль новый, существующие call site не затронуты.

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 538`, `pass 538`, `fail 0` |

## C3. Stack checkpoint, discover и SPEC approval

**Реализация соответствует C3.** Реализован skeleton отдельного stack runner;
выполнение `planning` явно отнесено к C4 и не имитируется успехом.

### F. Соответствие плану

- `RunState` совместимо расширен статусами `waiting|blocked`, optional `stack` и
  `StepExecution.role/verdict`; version checkpoint остался `1`.
- `src/v2/stack.ts` владеет discriminated `discover|awaiting_spec|planning`,
  архитектурным JSON-parser, атомарным `SPEC.md` и `run.json` checkpoint.
- Discover работает через `architect` с read-only overlay, сохраняет вопросы и
  SHA-256, завершается `waiting` без planner/implementation.
- `--pipeline stack` и `--approve-spec --resume` подключены к CLI; approval
  пересчитывает hash текущего SPEC и сохраняет timestamp/hash.
- Resume не повторяет завершённый discover; незавершённый discover повторяет
  попытку и переносит стоимость/attempt.
- CLI использует существующий project lock, печатает готовую resume-команду и
  возвращает exit `2` для `waiting|blocked`.
- После approval C3 сохраняет `planning` и возвращает `blocked` с сообщением `C4`;
  это граница карточки, а не скрытый успех или запуск implementation.

### G. Регрессионный анализ

- Старые `build/fix/audit/auto/from-plan` идут по прежнему `runPipeline`; ветка stack
  выбирается только по `pipelineName === "stack"`.
- Новые поля checkpoint optional; `loadRunState` version/format не менялись.
- `totalCost` и `writeStepArtifact` экспортированы без изменения поведения;
  optional role добавляет строку только реальным stack steps.
- `RunState.status` расширен, но существующие consumers сравнивают лишь
  `succeeded/failed/interrupted`; полный suite подтверждает отсутствие регрессий.
- Модель stack идёт через существующий `resolveStepModel`/profile; `stepModels`
  отклоняется до первой сессии, как для динамических id.
- Ошибки OpenCode по-прежнему обрабатывает `SessionExecutor`; stack сохраняет
  failed/interrupted checkpoint и не начинает apply/commit/merge.
- Скрытого глобального состояния нет: checkpoint и worktree принадлежат одному
  `runId`, lock защищает проект, stack state пишет только `runStack`.

### H. Качество, безопасность, наблюдаемость

- Architect output принимается только как один JSON object; prose/partial JSON/
  неверная schema дают failed, SPEC не пишется.
- Permission overlay запрещает `edit/shell/subagent`; runner, а не агент, пишет SPEC.
- Approval path фиксирован как `SPEC.md`; hash проверяется после approval.
- Resume-команда shell-quote-ит executable, CLI path, project path и run id.
- Атомарная запись использует temp + rename; lock исключает конкурентного писателя.
- Abort сохраняет interrupted checkpoint; unknown cost не превращается в ноль.
- Progress содержит discover start/end, phase change и run end; run.md показывает
  фазу, SPEC hash, approval и вопросы.
- Отладочного мусора, новых зависимостей и изменений вне C3 нет.

Проблемы `[Critical]`/`[Major]` не выявлены.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 557`, `pass 557`, `fail 0` |
| `npm run v2:smoke` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Точечные `stack.test.ts` + `cli-stack.test.ts`: 19/19. Живой stack/team/swarm
smoke остаётся A16/C11; C3 проверяет состояние и переходы fake executor, а сервисный
resume/live semantics — общий `v2:smoke` и последующие controlled smoke.

### Документация и инварианты

- `src/v2/README.md`: stack usage, approval/resume, exit codes и граница C3/C4.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C3`.
- `PLAN.md`: C3 отмечена выполненной.
- `.context/next-steps-deus.md`: следующая карточка C4.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C3.

## C4. Planner, plan review и один rework

**Реализация соответствует C4.** `implementing` — сохранённая граница приёма
плана; выполнение кода намеренно отнесено к C5.

### F. Соответствие плану

- `src/v2/stack-plan.ts` задаёт строгую stack-only схему 1–8 карточек, unique id,
  зависимости только на ранние карточки, нормализацию и deterministic Markdown/JSON.
- `stack.ts` построен prompt для planner/reviewer, сохраняет `PLAN.md`, `plan.json`,
  plan hash и reviewer artifact `plan-review.md`.
- Reviewer использует существующий strict `parseVerdict`; `pass` переводит в
  `implementing`, `blocked` останавливает run.
- Первый `changes_requested` сохраняет `planRework=1` и formatted findings, затем
  повторяет planner/reviewer; второй `changes_requested` даёт `blocked`.
- Invalid plan/verdict даёт `failed`; implementation session не создаётся.
- Каждая платная попытка planner/reviewer сохраняется до парсинга с role, attempt,
  prior cost и cost knowledge.
- SPEC/PLAN hashes проверяются до review, после review и при входе в `implementing`.
- C4 после `pass` возвращает `blocked` с явным `C5`, а не имитирует успешный build.

### G. Регрессионный анализ

- Legacy `build/fix/audit/auto/from-plan` по-прежнему используют `runPipeline` и
  legacy `planner.ts`; stack-only schema живёт в отдельном модуле.
- `RunState.plan` для stack заполняется совместимыми `PlanStep` только для summary;
  transitions и permissions остаются в `runStack`.
- `writeStepArtifact` получил optional structured verdict section; старые steps без
  verdict сохраняют прежний формат.
- `executeStackStep` использует тот же cost resolver и cap semantics, что Runtime P1;
  rework/resume не теряют и не удваивают стоимость.
- Resume `plan_review` не повторяет успешный planner; resume `planning` повторяет
  только planner с сохранёнными findings.
- Ошибки OpenCode и abort по-прежнему дают failed/interrupted checkpoint; apply,
  commit и merge не вызываются.
- Полный suite 572/572 подтверждает отсутствие регрессий старых пайплайнов и team.

### H. Качество, безопасность, наблюдаемость

- Planner/reviewer получают read-only overlay; runner единственный писатель
  SPEC/PLAN/checkpoint.
- `plan.json` и `PLAN.md` сверяются между собой и с сохранённым hash; подмена во
  время review также отклоняется до acceptance.
- Rework counter хранится в checkpoint и ограничен `0|1`; recursion происходит
  только после сохранённого verdict/findings.
- Невалидный JSON/schema не считается pass; findings форматируются для planner.
- Artifact содержит verdict, plan hash, raw output, role/model/session; run.md
  показывает plan hash, rework и acceptance timestamp.
- Resume-команда остаётся shell-quoted; stack phases используют существующий lock.
- Новых зависимостей, отладочного мусора и изменений вне C4 нет.

Проблемы `[Critical]`/`[Major]` не выявлены.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 572`, `pass 572`, `fail 0` |
| `npm run v2:smoke` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Точечные `stack-plan.test.ts` + `stack.test.ts` + `cli-stack.test.ts`: 34/34.
Живой controlled stack smoke остаётся A16/C11; C4 проверяет реальные transitions и
артефакты через fake executor, а сервисную adapter-семантику — общий `v2:smoke`.

### Документация и инварианты

- `src/v2/README.md`: stack planner/review, rework, hashes, resume и граница C4/C5.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C4`.
- `PLAN.md`: C4 отмечена выполненной.
- `.context/next-steps-deus.md`: следующая карточка C5.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C4.

Коммит C4 `497dcc9` создан и запушен по явной команде пользователя.

## C5. Карточки implement → gate → verify, close

**Реализация соответствует C5.**

### F. Соответствие плану

- `StackState` расширен фазами `verifying`/`closing` и checkpoint-полями карточки:
  `currentCard`, `cardRework`, `gateAttempt`, fingerprint и resumable feedback.
  Старые C4 checkpoints в `implementing` без card progress принимаются и инициализируются.
- Для каждой карточки создаётся отдельный `implement-<id>` шаг с approved SPEC/PLAN,
  контекстом карточки и `requireChanges`; verifier получает отдельный `verify-<id>` шаг.
- Перед каждой paid implement/close попыткой сохраняется fingerprint. В git он хеширует
  HEAD, status, tracked diff и содержимое untracked-файлов, исключая `.deus`, SPEC, PLAN
  и `plan.json`; поэтому runner-owned документы не удовлетворяют `requireChanges`.
- После implement работает существующий `runGate` + `applyBaseline`; baseline берётся
  до первой карточки. Gate retry имеет отдельный `gateAttempt` и сохраняет feedback,
  attempt, prior cost и cost knowledge.
- Verifier получает SPEC, PLAN, card, diff с содержимым untracked-файлов, gate evidence и
  строгий verdict contract. Invalid verdict — failed; `blocked` — blocked.
- Первый `changes_requested` возвращает findings той же карточке implementer один раз,
  второй блокирует run. Rework counter хранится в checkpoint.
- После последней карточки close использует implementer без `requireChanges`, повторно
  запускает gate и проверяет SPEC/PLAN hashes. Runner пишет `close-report.md` и только
  затем выставляет `closedAt`/`succeeded`.
- CLI получает `checks`/`baseline`, вызывает `applyRun` только после `succeeded` и ещё
  одной проверки SPEC/PLAN hashes. Abort/failure не доходят до apply.
- Card artifacts содержат model/session, gate, verdict/findings, diff evidence и ссылки
  между diff/verification; close report содержит evidence всех принятых карточек.

### G. Регрессионный анализ

- Legacy `build/fix/audit/auto/from-plan` продолжают использовать `runPipeline`; его
  execution loop, permission policy и apply semantics не менялись. В `pipeline.ts`
  только экспортирован существующий `formatGateFeedback` и расширены optional stack
  строки summary.
- `RunState.version` остался `1`; новые поля optional. C4 `implementing` checkpoint без
  card metadata resume-ится через legacy boundary и запускает baseline до реализации.
- Resume verifying не повторяет успешный implement/gate; resume close не повторяет
  принятые карточки. Paid attempts reuse существующего step id и переносят стоимость.
- Gate retry и verifier rework имеют независимые счётчики; provider retry не расходует
  лишний gate cycle, а verifier rework не переиспользует старый verdict. Перед новым
  gate/card retry checkpoint помечает старый результат pending, поэтому crash до
  session.create не принимает прежний gate и не теряет повтор.
- Ошибки `runGate`/abort сохраняются как failed/interrupted evidence; внешний провайдер
  и check timeout не превращаются в успех. Unknown cost остаётся unknown при cap.
- `collectStackDiff` ограничивает размер и не меняет legacy `collectDiff`; новые файлы
  теперь видны verifier по содержимому, а не только по `git status`.
- Полный suite 584/584 подтверждает отсутствие регрессий старых пайплайнов, team, wake,
  worktree/apply и model policy.

### H. Качество, безопасность, наблюдаемость

- SPEC/PLAN hash guards стоят перед review, implement, verify, close и apply; подмена во
  время implement/review/verify отклоняется до принятия verdict.
- Verifier получает read-only overlay; implementer/close не получают документы runner'а
  для записи по prompt contract, а hashes ловят нарушение контракта.
- Empty card diff в git fail-closed. В non-git fallback fingerprint недоступен, поэтому
  `requireChanges` не может доказать изменение; это сохранённое ограничение старого
  runner, а не новый способ обхода gate.
- Diff и untracked contents ограничены по размеру; binary/too-large файлы обозначаются,
  runtime `.deus` и runner-owned SPEC/PLAN исключаются из evidence.
- Check output, verdict, model, session, attempt, cost knowledge, phase/card/rework и
  close evidence сохраняются в checkpoint/artifacts/progress.
- Новых зависимостей, секретов, отладочного мусора и автоматических commit/push нет.
- Живой controlled stack smoke с реальным OpenCode сервисом остаётся A16/C11; C5 проверяет
  transitions, permissions, artifacts, resume и abort через fake executor и git repo.

Проблемы `[Critical]`/`[Major]` не выявлены.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 584`, `pass 584`, `fail 0` |
| `npm run v2:smoke` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Точечные `stack-plan.test.ts` + `stack.test.ts` + `cli-stack.test.ts`: 46/46.
Изменения C5 закоммичены как `eddbd3c` и запушены по явной команде пользователя.

### Документация и инварианты

- `src/v2/README.md`: полный stack lifecycle, fingerprints, gate/verify/rework/close,
  artifacts, resume и apply guard.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C5`.
- `PLAN.md`: C5 отмечена выполненной.
- `.context/next-steps-deus.md`: baseline `497dcc9`, следующая карточка C6.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C5.

## C6. Stack CLI, artifacts и safe apply integration

**Реализация соответствует C6.**

### F. Соответствие плану

- Help получил stack usage и явные exit codes. `--pipeline stack` теперь отклоняет
  `--plan-only`, `--from-plan`, `--direct` и `--agent` до service discovery; выбор
  stack через `deus.json` также несовместим с `--plan-only` и `--agent`.
- `printHumanResult` печатает stack status/hash/card/verdict и точную resume-команду
  для каждого terminal checkpoint. `--approve-spec` добавляется только в
  `awaiting_spec`. Явный `--model` сохраняется в `RunState.modelExplicit`, поэтому
  resume не подменяет выбранную модель role-profile.
- `run.md` содержит stack phase, SPEC/PLAN hashes, acceptance, current card, rework,
  close timestamp и latest structured verdict; таблица шагов получила колонку
  `Verdict`. Старые checkpoint summaries без stack/verdict читаются без миграции.
- `applyRun` сам отказывает checkpoint со статусом не `succeeded`. CLI, как и раньше,
  дополнительно проверяет SPEC/PLAN hashes перед apply. Успешный stack run с
  ожидающим merge возвращает `2`, без ожидающего apply — `0`.
- `src/v2/README.md` и `ARCHITECTURE.md` описывают текущий V2 lifecycle, CLI,
  artifacts, resume и apply semantics.

### G. Регрессионный анализ

- Единственный runtime-вызов `applyRun` находится в CLI после проверки
  `status === "succeeded"`, поэтому новый guard не меняет успешный путь. Прямой
  вызов с `waiting`/`failed` теперь fail-closed вместо коммита частичной работы.
- `RunState.modelExplicit` optional и не меняет `version: 1`. Старые C3–C5
  checkpoints читаются; без marker resume сохраняет прежнюю profile-семантику.
  `runStack` синхронизирует `state.model` с effective run model, как это уже делал
  `runPipeline`.
- Legacy `build/fix/audit/auto` не используют новый marker и не меняют model
  resolution. `run.md` только расширен additive-полями; старые файлы не
  перегенерируются.
- `--no-merge` по-прежнему возвращает `0` для намеренно оставленной ветки; `2`
  возникает только когда merge ожидается, но не завершён.
- Полный suite 592/592 подтверждает отсутствие регрессий stack, team, wake,
  worktree/apply, model policy и legacy pipelines.

### H. Качество, безопасность, наблюдаемость

- Модель в resume-команде проходит через существующий `shellQuote`; `#variant`
  не интерпретируется shell. В команду не попадают секреты или окружение.
- Несовместимые stack-режимы падают до discovery/session, а не игнорируются молча.
- `applyRun` возвращает структурированный `skipped`, не проглатывает ошибку и не
  создаёт commit/merge для не-`succeeded` checkpoint.
- Новых зависимостей, фоновых процессов, отладочного мусора и auto commit/push нет.
- Наблюдаемость усилена latest verdict в CLI и `run.md`, verdict по каждому шагу,
  hashes/current card и точной командой продолжения.

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Controlled live stack smoke

Выполнен в отдельных git-репозиториях через реальный OpenCode service и настоящий
CLI. Первый, более широкий сценарий (`hello.js`) был корректно заблокирован после
второго `changes_requested` на plan review: модели нашли реальные `[minor]` дыры в
плане, что подтвердило fail-closed и лимит одного rework. Для проверки полного
C6 lifecycle SPEC был сужен до byte-exact `hello.txt` с явными runner-owned путями.

| Модель | Run | Результат | Apply |
|---|---|---|---|
| `opencode-go/hy4-flash-free#high` | `run-20261129T174823858Z` | `succeeded`, 6/6 шагов, plan/verify `pass`, close `passed` | merged `6792a9e` |
| `opencode-go/deepseek-v4.1-flash#high` | `run-20261129T175049172Z` | `succeeded`, 6/6 шагов, plan/verify `pass`, close `passed`, ~$0.0195 | merged `6872640` |

Для обоих циклов подтверждено: phase 1 → `waiting`/exit `2` с `--approve-spec`;
точная resume-команда содержит исходный `--model`; все роли фактически работают на
выбранной модели; gate зелёный после implementation; `run.md` содержит phase/hashes/
current card/latest verdict. `hello.txt` в обоих репозиториях — 6 байт
`68 65 6c 6c 6f 0a`. HungerG исключён пользователем из цикла.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 592`, `pass 592`, `fail 0` |
| `npm run v2:smoke -- --model opencode-go/hy4-flash-free#high` | 0 | `smoke: ok` |
| `npm run v2:smoke -- --model opencode-go/deepseek-v4.1-flash#high` | 0 | `smoke: ok` |
| controlled stack Hy4 | 0 | `succeeded`, apply merged `6792a9e` |
| controlled stack DeepSeek | 0 | `succeeded`, apply merged `6872640` |
| `git diff --check` | 0 | без вывода |

### Документация и инварианты

- `src/v2/README.md`: stack CLI/approval/resume, explicit model persistence, `run.md`,
  exit codes и safe apply.
- `ARCHITECTURE.md`: актуальный V2-native раздел и граница с legacy V1.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C6`.
- `PLAN.md`: C6 отмечена выполненной.
- `.context/next-steps-deus.md`: baseline `eddbd3c`, следующая карточка C7.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C6.

## C7. Team task agent/model и policy

**Реализация соответствует C7.**

### F. Соответствие плану

- Schema v5: `board_tasks.model TEXT` добавлен в DDL и идемпотентным
  `ALTER TABLE` для старых баз; существующие строки остаются NULL, задачи и события
  не пересоздаются. `openStore` по-прежнему отказывает базе новее билда.
- `BoardTask.model`, `CreateTaskInput.model`, `--board-model` и вывод `--board`
  (`@assignee model=…`) добавлены. Невалидная model reference отклоняется
  `BoardError("invalid_input")` до INSERT.
- `runTask` выбирает `task.assignee ?? --agent`; до claim раннер валидирует все
  незавершённые задачи команды по live `agent.list` (`AgentRef`): неизвестный
  assignee — `unknown_agent`, битая сохранённая модель — `invalid_input`.
  Доска сама пишет в `assignee` держателя claim, поэтому значение, равное actor
  прогона и не являющееся живым агентом, откатывается к `--agent`.
- Модель задачи: `--model` → `board_tasks.model` → модель агента из live
  `agent.list` → модель прогона. Явный `--model` сохраняется в
  `CodingTeamOptions.modelExplicit` и отключает оба override.
- `CodingTeamOptions.policy` передаётся в `SessionExecutor` через
  `teamSessionOptions`; `--team-run --policy` разрешён, `config.policy` и
  `.deus/policy.json` читаются через общий `resolvePolicyPath`. Ошибка policy
  падает до service discovery.
- `--max-cost` preflight покрывает модель прогона и все эффективные модели
  задач/агентов до первого claim.

CLI-покрытие: `--board-model` проверяется в `cli-board.test.ts` (флаг принадлежит
`--board-task add`), `--policy` и `teamRunFlags.modelExplicit` — в
`cli-team.test.ts`.

### G. Регрессионный анализ

- Без `assignee`/`model` и без модели у агента команда работает как раньше:
  `--agent` (по умолчанию `build`) и run-level model. Старые задачи v4 читаются
  с `model: undefined`.
- `planTeamTasks` проверяет только `backlog`, `claimed` и `review`; терминальные
  задачи, `running` (он восстанавливается) и `blocked` (нужен явный `retry`) не
  блокируют новые прогоны.
- `listAgents` сохранён поверх общего `fetchAgents`: scoped/default fallback и
  фильтрация hidden не изменились, stack/planner не затронуты.
- Советник авто-лида остаётся под `LEAD_POLICY` (deny-all), политика проекта его
  не расширяет.
- Полный suite 607/607 подтверждает отсутствие регрессий stack, wake,
  worktree/apply, model policy и legacy pipelines.

### H. Качество, безопасность, наблюдаемость

- Assignee и модели проверяются до claim/worktree/session; ошибки типизированы
  (`unknown_agent`, `invalid_input`).
- `--model` из CLI не может быть перекрыт строкой из БД; policy-файл не
  подменяется молча и проверяется до discovery.
- В `TaskRunResult` пишутся фактические `agent` и `model`; CLI-строка задачи
  по-прежнему не добавляет новых секретов.
- Новых зависимостей, фоновых процессов, auto commit/push нет.

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 607`, `pass 607`, `fail 0` |
| `git diff --check` | 0 | без вывода |

### Документация и инварианты

- `src/v2/README.md`: task model/assignee precedence, `--board-model`, `--policy`
  в команде и preflight.
- `ARCHITECTURE.md`: team-маршрутизация по задаче и живой список агентов.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C7`.
- `PLAN.md`: C7 отмечена выполненной.
- `.context/next-steps-deus.md`: следующая карточка C8.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C7.

## C8. Team resume и безопасный retry

**Реализация соответствует C8.**

### F. Соответствие плану

- `--team-run` принимает `--resume <runId>`: формат id проверяется до discovery
  (`invalid_input`), failure-пути pipeline `--resume` не изменены.
- `.deus/runs/<runId>/team.json` (`team-state.ts`) пишется атомарно после recovery,
  после каждой задачи и в конце: teamId, model, checks, запрошенные `--team-tasks`,
  итог каждой задачи и terminal summary. Доска остаётся source of truth статуса.
- Resume валидирует владельца: `team.json` другой команды — `invalid_input`,
  pipeline `run.json` — `invalid_checkpoint`; валидный id без checkpoint идёт по
  доске с предупреждением.
- Resume переиспользует run id (`teamRunIdFor`) и вызывает существующий
  `recoverRunningTasks` с фильтром по своему run id; stale lock/crash marker
  по-прежнему дают project-wide recovery.
- `done` задачи не выбираются (`selectReadyTasks`), поэтому accept/merge не
  повторяются; ветка, влитая до падения, не даёт второго merge-коммита.
- Retry после `blocked` создаёт новый attempt; diff прошлой ветки берётся из
  artifacts, а если `block` их очистил — из git (`deus/t-<task>-*`, старшая попытка).
- Worktree упавшей попытки того же run id сохраняется: resume добавляет их в
  `preserveWorktrees`, sweep убирает только созданное текущим вызовом.
- При непустом exit code CLI печатает `resume:`-команду и `artifacts:`.

### G. Регрессионный анализ

- Без `--resume` поведение прежнее: новый run id, recovery только по stale
  lock/crash marker, список задач и exit codes не изменены.
- `team.json` — новый файл; `run.json` (sessions) не перезаписывается, поэтому
  `--wake`/`resolveTaskSession` работают как раньше.
- `previousBranch` сначала читает artifacts, как раньше; git-fallback включается
  только при их отсутствии.
- Запись checkpoint best-effort: сбой ФС даёт warning, а не потерю уже сделанных
  merge.
- Полный suite 619/619 подтверждает отсутствие регрессий stack, wake,
  worktree/apply, model policy и legacy pipelines.

### H. Качество, безопасность, наблюдаемость

- Чужой run id не блокируется и не переиспользуется: resume трогает только свои
  runner-owned `running` задачи.
- Ошибки типизированы (`invalid_input`, `invalid_checkpoint`) и падают до сессии.
- В team.json нет секретов: только id, модели, checks, ветки, причины и стоимость.
- Новых зависимостей, фоновых процессов, auto commit/push нет.

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 619`, `pass 619`, `fail 0` |
| `npm run v2:smoke -- --model opencode-go/hy4-flash-free#high` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

### Документация и инварианты

- `src/v2/README.md`: resume-команда, team.json, recovery, retry-diff и сохранение
  worktree упавшей попытки.
- `ARCHITECTURE.md`: team-state и resume-контракт.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C8`.
- `PLAN.md`: C8 отмечена выполненной.
- `.context/next-steps-deus.md`: следующая карточка C9.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C8.

## C9. Bounded read-only swarm

**Реализация соответствует C9.**

### F. Соответствие плану

- `deus.json.swarm` принимает четыре лимита; CLI — `--swarm`, `--swarm-agents`,
  `--swarm-max-handoffs`, `--swarm-max-iterations`, `--swarm-execution-timeout`,
  `--swarm-node-timeout`. CLI-флаги перекрывают конфиг, дефолты 3/8/900000/120000;
  нулевые и нецелые значения падают до первой сессии.
- `src/v2/swarm.ts` — отдельный `runSwarm`, не переиспользующий `team.ts`. Общий
  контекст передаётся через историю узлов, каждая сессия изолирована, overlay
  `READ_ONLY_RULES` запрещает `edit`, `shell` и `subagent`.
- Ответ узла — один JSON-объект `continue|handoff|final`. `handoff` требует `to`
  из allowlist; `final` проходит strict-валидацию `SwarmReport`
  (`summary/findings/evidence/openQuestions`). Невалидный ответ — `failed`.
- Allowlist проверяется по живому `agent.list` до первой сессии; входной агент
  обязан быть в списке; неизвестный id — `unknown_agent`.
- Лимиты: handoffs, iterations, общий deadline и deadline узла. Повтор
  ориентированного handoff `from→to` останавливает прогон; `continue` не является
  edge, поэтому один агент может итерировать.
- Любой лимит без `final`, падение узла, неизвестная стоимость под `--max-cost` —
  `failed` с partial report, не `succeeded`.
- `swarm.json`/`swarm.md` пишутся атомарно после каждого узла, session id
  сохраняются в `run.json`. Board не открывается, worktree/merge/claim отсутствуют.
- Fingerprint `HEAD`/status/diff/untracked до и после (`.deus` исключён); изменение
  дерева — `failed` с warning. Общий project lock удерживается на время прогона.

### G. Регрессионный анализ

- Новый режим opt-in: без `--swarm` парсинг и поведение прежних команд не меняются.
- `RunKind` расширен значением `swarm`; существующие team/pipeline локи и их
  сообщения не изменены.
- `teamRunIdFor` делегирует новому `freshRunIdFor`; формат id и тесты resume
  остались прежними.
- `stripJsonFence` вынесен из `verdict.ts` без изменения поведения verdict-парсера.
- `gitFingerprint` — новая read-only функция, не влияющая на apply/merge.
- Полный suite 648/648 подтверждает отсутствие регрессий pipeline, stack, team,
  wake, board, worktree и model policy.

### H. Качество, безопасность, наблюдаемость

- Swarm не может писать в проект через сервер (overlay) и не может незаметно
  изменить дерево (fingerprint).
- Чужие сессии не затрагиваются: swarm не открывает board и не делает recovery.
- Ошибки типизированы (`invalid_input`, `unknown_agent`); preflight моделей и
  стоимости выполняется до первой сессии.
- В артефактах нет секретов: задача, агенты, модели, session id, отчёты и стоимость.
- Новых зависимостей, фоновых процессов, auto commit/push нет.

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 648`, `pass 648`, `fail 0` |
| `npm run v2:smoke -- --model opencode-go/hy4-flash-free#high` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Controlled swarm smoke в temp repo (Hy4 Free):

- `--swarm --agent build --model opencode-go/hy4-flash-free#high --swarm-max-iterations 2`;
- 1 узел, `final`, exit `0`, `cost=~$0.0000`, дерево `git status --porcelain` пустое;
- `swarm.json`: `status=succeeded`, `git.changed=false`, session id записан;
- `swarm.md` содержит summary, findings, evidence и таблицу узлов.

### Документация и инварианты

- `src/v2/README.md`: секция Swarm, лимиты, флаги, exit codes, ограничения.
- `ARCHITECTURE.md`: `swarm.ts` и контракт read-only прогона.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C9`.
- `PLAN.md`: C9 отмечена выполненной.
- `.context/next-steps-deus.md`: 648 тестов, следующая карточка C10.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C9.

## C10. Совместимость текущих пайплайнов

**Реализация соответствует C10.**

### F. Соответствие плану

- `deus.json.pipelineAgents` — объект `stepId → agentId`; ключ и значение обязаны быть
  непустыми строками, иначе `loadConfig` падает с именем поля.
- `validatePipelineAgents` принимает только шаги выбранного статического пайплайна:
  unknown step id — ошибка до service discovery; `auto`, `--from-plan`, `stack` и
  `direct` отклоняются (`direct` — с указанием на `--agent`), а не игнорируются.
- `applyPipelineAgents` вызывается сразу после `getPipeline` и до
  `applyModelProfile`/`resolveStepModel`: меняется только `agent`, а step id, промпт,
  permissions, `gate`/`requireChanges` и формат checkpoint остаются прежними.
  Поэтому шаг берёт профильную модель роли нового агента.
- `assertPipelineAgentsAvailable` сверяет mapped id с живым `agent.list` после service
  discovery и до project lock, worktree и первой сессии.
- Built-ins `build/fix/audit` не переключены на `reviewer`/`verifier`; structured
  verdict остаётся контрактом stack, review-шаги старых пайплайнов advisory.
- Без поля конфига `getPipeline` и весь прежний путь не меняются.

### G. Регрессионный анализ

- Новый код opt-in: `pipelineAgents === undefined` — все три функции возвращаются
  сразу, CLI не делает дополнительный `agent.list`.
- `stepModels` и его валидация не тронуты; порядок проверок сохранён.
- `getPipeline`/`PIPELINES` не мутируются: mapping возвращает новые объекты шагов.
- Полный suite 663/663 зелёный, включая stack/team/swarm/pipeline/wake/board.

### H. Качество, безопасность, наблюдаемость

- Ошибка конфига не создаёт worktree, ветку и сессию; live-проверка стоит один
  `agent.list` и только при наличии mapping.
- Permission overlay берётся из шага, а не из агента, поэтому mapping не расширяет
  права review/verify шагов.
- Секретов и новых зависимостей нет; сеть — только существующий `agent.list`.

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 663`, `pass 663`, `fail 0` |
| `npm run v2:smoke -- --model opencode-go/hy4-flash-free#high` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |

Controlled live smoke (temp repo, Hy4 Free), `deus.json` =
`{"pipelineAgents":{"review":"reviewer"}}`, `--pipeline build --no-worktree`:

- шаги выполнились как `plan→plan`, `implement→build`, `review→reviewer`, exit `0`;
- `run.json`: `[('plan','plan'), ('implement','build'), ('review','reviewer')]`,
  модель у всех — явный `--model` (он по-прежнему выше профиля);
- `hello.md` создан implement-шагом, review вернул отчёт.

Negative live smoke: `pipelineAgents` → `ghost` дал
`error: pipelineAgents uses unknown agent "ghost"; available agents: architect, build,
explore, general, implementer, orchestrator, plan, planner, reviewer, verifier`
до lock/worktree/сессии; `git branch` — только `master`, `.deus/worktrees` нет.

### Документация и инварианты

- `src/v2/README.md`: поле в примере конфига и правила привязки, приоритет модели,
  актуализирован раздел ролей.
- `ARCHITECTURE.md`: контракт `pipelineAgents` и границы advisory review.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C10`.
- `PLAN.md`: C10 отмечена выполненной.
- `.context/next-steps-deus.md`: 663 теста, следующая карточка C11.
- Workspace `Project-Systems/INDEX.md`: активный статус C0–C10.

## C11. Полная верификация и controlled smoke

**Верификация завершена 2026-11-30. A13–A16 подтверждены реальными запусками.**

### F. Соответствие плану

- A1–A12 покрыты unit/integration/CLI-тестами C0–C10; полный suite прошёл
  `663/663`, включая model routing, verdicts, stack transitions, team routing/resume,
  swarm limits/fingerprint и legacy pipelines.
- A13: `npm run typecheck` — exit `0`.
- A14: `npm test -- --test-reporter=dot` — exit `0`, `tests 663`, `pass 663`,
  `fail 0`, `skipped 0`.
- A15: `npm run v2:smoke` — exit `0` на обеих разрешённых моделях:
  `opencode-go/hy4-flash-free#high` и `opencode-go/deepseek-v4.1-flash#high`.
- A16: в temp git-репозиториях выполнены controlled stack с approve/resume, team с
  `assignee`/task model/custom policy и swarm с handoff/limit. Артефакты и session
  traces собраны в `c11-smoke/`.
- `git diff --check` — exit `0`. C11 не менял продуктовый код; diff
  `6e71206..HEAD` не затрагивает `package.json`/lockfile, новых зависимостей нет.

### G. Регрессионный анализ

- Полный suite зелёный; legacy 510+ тестов не пропущены.
- Новые режимы остаются opt-in, старые `build/fix/audit` и default team-run не
  переключены. `v2:smoke` подтверждает прежний service/session путь на двух моделях.
- Stack resume сохранил явную модель и не повторил discover; team resume не
  переиграл `done`-задачу и не создал второго merge.
- Негативный stack plan review остановился после одного rework и не сделал apply —
  fail-closed переход работает. Негативный swarm limit вернул `failed`/exit `1`
  с partial report, а не ложный success.
- Внешние service/git/SQLite ошибки остаются видимыми в логах/checkpoint; молчаливой
  деградации не выявлено.

### H. Качество, безопасность, наблюдаемость

- Все live-прогоны выполнялись в `/tmp/opencode/deus-c11/*-repo`; рабочий репозиторий
  deus не менялся агентами, push не выполнялся.
- Team custom policy реально ответила `deny` на shell-команды вне read-only allowlist;
  задача продолжила через файловые инструменты, gate и merge прошли.
- Swarm read-only overlay и fingerprint подтверждены: `git.changed=false`, проект
  чистый до и после обоих swarm-прогонов.
- Артефакты содержат run/step/session id, агентов, фактические модели, verdict,
  gate/apply и cost state. Секретов в evidence нет.
- Пустых `catch` и отладочного `TODO/console.log` в новых orchestration-модулях не
  выявлено.

**Находки:**

| Severity | Наблюдение | Статус |
|---|---|---|
| Minor | Planner может выдумать критерий «пустой git status», противоречащий runner-owned `SPEC.md/PLAN.md/plan.json`. Reviewer поймал это и заблокировал run; успешный rerun потребовал явно оговорить исключения в задаче. | Зафиксировано как follow-up prompt hardening; unsafe apply не произошёл. |
| Minor | В live team/swarm наблюдался `Permission request not found` при reply; bounded retry восстановился, run завершился корректно. | Не блокирует; видимый warning, без потери состояния. |

`[Critical]`: не выявлено. `[Major]`: не выявлено.

### Evidence

| Команда | Exit | Хвост/результат |
|---|---:|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `npm test -- --test-reporter=dot` | 0 | `tests 663`, `pass 663`, `fail 0` |
| `npm run v2:smoke -- --model opencode-go/hy4-flash-free#high` | 0 | `smoke: ok` |
| `npm run v2:smoke -- --model opencode-go/deepseek-v4.1-flash#high` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без вывода |
| stack discover, run `run-20261130T092551607Z` | 2 | `awaiting_spec`, готовая approve/resume команда |
| stack `--resume ... --approve-spec`, тот же run | 0 | `succeeded`, `apply: merged ... -> 4041459` |
| team-run, run `run-20261130T093228065Z` | 0 | `merged=1`, `done`, `gate: passed`, `cost=~$0.0034` |
| team resume того же run | 0 | `merged=0`, `rounds=0`, повторного merge нет |
| swarm handoff, run `run-20261130T093349397Z` | 0 | `iterations=2`, `handoffs=1`, `final`, `git.changed=false` |
| swarm limit, run `run-20261130T093518861Z` | 1 | `failed`, `no final report after 1 iteration(s)`, partial report |

### Controlled stack

Негативный первый run `run-20261130T092023354Z` завершился exit `2` в
`plan_review`: reviewer дважды вернул `changes_requested`, потому что planner
требовал невозможной чистоты git при служебных артефактах. Apply не вызывался.

Уточнённый run `run-20261130T092551607Z`:

- discover → `awaiting_spec` (exit `2`), SPEC вручную проверен и утверждён;
- resume → `plan_review(pass)` → implement → baseline/gate passed → verify `pass`
  → close → `succeeded` → merge `4041459`;
- все шесть шагов использовали явный `opencode-go/hy4-flash-free#high`;
- `greeting.txt` после merge: 12 байт `68 65 6c 6c 6f 20 73 74 61 63 6b 0a`;
- `run.json`, `run.md`, `close-report.md` и step artifacts сохранены.

### Controlled team

- Задача `bt-0da9d927180c`: `assignee=implementer`,
  `model=opencode-go/deepseek-v4.1-flash#high`;
- fallback run model — Hy4 Free, но task model подтверждён в `team.json` и логе;
- custom policy разрешила read-only shell и отклонила остальные shell-команды;
- gate passed, commit `032ddd1`, merge `ab0683d`, board status `done`;
- resume того же run id: `merged=0`, новая сессия/merge не создавались.

### Controlled swarm

- Handoff run: `architect → reviewer`, затем strict `final`; `iterations=2`,
  `handoffs=1`, exit `0`.
- Limit run: один узел `continue`, `maxIterations=1`; exit `1`, partial
  `swarm.json`/`swarm.md`, reason `no final report after 1 iteration(s)`.
- Оба fingerprint до/после совпали:
  `4e1a8c079a5886018e8af2ae3599f2a9e0e84d047c3a3906dca5561e7092894f`.

### Session trace и ограничения

- Через реальный `session.get`/`message.list` собрано 13 traces:
  `c11-smoke/session-traces.json` (684 KiB), лог —
  `c11-smoke/session-traces.log`.
- Trace включает успешный и заблокированный stack, team и оба swarm-run.
- Live smoke проверяет текущий сервис и выбранные модели; это не гарантия поведения
  других провайдеров/моделей. Permission policy остаётся предохранителем, не sandbox.

### Документация и инварианты

- `PLAN.md`: C11 отмечена выполненной, устаревший HungerG заменён на одобренные модели.
- `SYSTEM_INVARIANTS.md`: секция `Orchestration C11 — verification gate`.
- `.context/next-steps-deus.md`: C0–C11 done, актуальные коммиты и follow-up.
- Workspace `Project-Systems/INDEX.md`: статус `done`, `last_verified: 2026-11-30`.
- `ARCHITECTURE.md` и `src/v2/README.md` не менялись: C11 не меняет API,
  команды, конфиг или продуктовое поведение.
