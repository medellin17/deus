# Code verification — agent workspace and budget

> Дата: 2026-12-01
> Задача: `SPEC.md` / `PLAN.md` — runtime-поведение `workspace` и `budget`
> Метод: реализация C1–C4 в основном контексте, точечные прогоны по карточкам,
> затем полный suite; независимый review плана — 3 прохода (`plan-reviewer`).

## F. Соответствие SPEC/PLAN

| Карточка | Что сделано | Файлы |
|---|---|---|
| C1 | `resolveSessionDirectory` с `realpath` и проверкой вложенности; `isWriteStep` (read-only только при полном `edit * deny`); preflight в executor до `session.create`; `step.workspace` сильнее реестра; apply-resolver `inherit`; `cwd` в результате и `- Cwd:` в артефакте | `src/v2/workspace.ts` (новый), `executor.ts`, `types.ts`, `pipeline.ts`, `apply.ts` |
| C2 | `agentUsage` в чекпоинте; проверки `maxCost`/`maxSteps` в `executeStackStep`; clamp к `--max-cost`; legacy-сборка с предупреждением; стоимость до сессии = 0/known | `src/v2/stack.ts` |
| C3 | `agentPolicies(registry)`; проводка в executor и `runStack`; предупреждение для агентов без файла (stack и legacy шаги) | `src/v2/registry.ts`, `cli.ts` |
| C4 | README (что работает, team/apply вне области, soft cap, probe, источник полей), C14 из шести правил, ARCHITECTURE, next-steps | `src/v2/README.md`, `SYSTEM_INVARIANTS.md`, `ARCHITECTURE.md`, `.context/next-steps-deus.md` |

Публичный CLI, exit codes, `deus.json`, team/board/swarm не менялись.

## G. Регрессионный анализ

- Legacy-чекпоинт без `agentUsage`: `assertStackState` не требует поля; при resume
  реестр собирается из `state.steps` и пишется предупреждение; тест зелёный.
- Legacy-артефакты не меняются: `- Cwd:` печатается только для path-workspace;
  `inherit` возвращает исходный `workDir` даже при symlink.
- `--max-cost` не отравляется pre-session ошибкой: executor возвращает `cost: 0`,
  `costKnown: true` при `sessionID === ""`; resume после исправления пути стартует.
- Эскалация: стоимость локала остаётся у локала, платного — у платного; unknown у
  локала не делает unknown у платного (отдельный тест, который отличает
  `isCostKnown` от `isStepCostKnown`).
- `maxSteps` не считает попытку, упавшую до открытия сессии.
- Бюджетный стоп детерминирован на resume: новая сессия не создаётся, причина та же.
- Team не затронут: свой executor, `team.ts` без изменений.
- Apply-resolver работает в `projectDir` независимо от `workspace` агента `build`.

## H. Безопасность и наблюдаемость

- Новых сетевых вызовов, прав и зависимостей нет.
- `workspace` проверяется по `realpath` и вложенности в `workDir`: `..`, абсолютный
  путь и симлинк наружу дают ошибку до сессии.
- `agentUsage` валидируется на resume: конечные неотрицательные числа, целые
  сессии, запрещены `__proto__`/`constructor`/`prototype`; реестр пишется в объект
  без прототипа.
- Наблюдаемость: причина бюджетного стопа содержит агента, сумму и лимит и
  попадает в `run.md`; предупреждение о legacy-реестре идёт в лог; step-артефакт
  печатает `- Cwd:`.
- `[Critical]`: нет.
- `[Major]`: нет.
- `[Minor]`: `isWriteStep` не требует `shell deny` и не учитывает `subagent allow`
  — латентно только для кастомных overlay; auto-planner `plan` в `auto` не входит
  в список предупреждения о глобальном агенте; лимит мягкий (одна сессия может
  перерасходовать), это описано в README и C14.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | без ошибок |
| `node --import tsx --test src/__tests__/v2/workspace.test.ts` | 0 | 11/11 |
| `node --import tsx --test src/__tests__/v2/executor.test.ts` | 0 | 21/21 |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | 66/66 |
| `node --import tsx --test` (workspace, executor, stack, pipeline, apply, registry) | 0 | 186/186 |
| `npm test -- --test-reporter=dot` | 0 | 725/725, fail 0, skipped 0 |
| `git diff --check` | 0 | без вывода |

Покрытые сценарии:

- cwd сессии для path-workspace; inherit/read-only; symlinked workDir не меняет артефакт;
- отсутствующий каталог, файл, `..`, симлинк наружу → `failed` до `session.create`, `cost: 0`;
- read-only + write-шаг → `failed` до сессии; read-only + read-only шаг → сессия;
  `deny *` + `allow` считается write;
- `step.workspace` переопределяет реестр в обе стороны; apply-resolver `inherit`;
- бюджет агента: остановка перед следующей сессией, нижний агентский лимит,
  `maxSteps`, unknown cost, clamp к `--max-cost`;
- pre-session ошибка не считается сессией и не отравляет бюджет; resume стартует;
- эскалация: атрибуция расходов и local-unknown/paid-known;
- legacy-checkpoint rebuild + предупреждение;
- registry → `agentPolicies` → `session.create` цепочка.

## Docs delta

- `src/v2/README.md` — «Что уже действует»/«Что пока только данные», Cwd, agentUsage,
  team/apply вне области, soft cap и probe.
- `SYSTEM_INVARIANTS.md` — новый C14 (6 правил).
- `ARCHITECTURE.md` — `workspace.ts`, `agentUsage`.
- `.context/next-steps-deus.md` — задача закрыта, team/legacy бюджет и `reports_to`
  вынесены в follow-up.

## Ограничения

Live-прогон не выполнялся: сценарии покрыты детерминированными executor'ами.
Проверить реальную семантику `workspace` на живом сервисе и цену локальной модели
можно только отдельным smoke.
