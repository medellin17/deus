# Code verification — C3 (follow-ups, S3): один bounded re-discovery retry + README

- Task: 2026-12-09-board-phase2c-followups
- Card: PLAN §C3 (S3), OQ3 п.4–5, SPEC S3/A3/D3
- Verdict: **pass**
- Defect class: **none**
- Date: 2026-12-09

## 1. Команды и evidence

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок |
| 2 | `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 37, pass 37, fail 0 |
| 3 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 202, pass 202, fail 0 |
| 4 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts` | 0 | tests 84, pass 84, fail 0 |
| 5 | `git diff --check` | 0 | whitespace errors: 0 |
| 6 | `npm test` | 0 | tests 1167, pass 1167, fail 0 |

Все проверки — локальные, live/paid-вызовов нет (сценарии C3 — unit-тесты чистого
helper'а; остальные тесты — существующий harness).

## 2. DoD ↔ evidence

| Требование | Evidence | Итог |
|---|---|---|
| `roles.ts missingStackRoles` — только 5 фиксированных ролей | `roles.ts:34–37`: `STACK_ROLES.filter(...)`, `STACK_ROLES` = architect/planner/reviewer/implementer/verifier; `IMPLEMENTER_LOCAL` не входит; тест `does not retry when only implementer-local is missing` | ✅ |
| `discoverTeamAgentsWithRetry(discover, needStack)` — инъецируемый discovery | `cli.ts:2221–2236`; сигнатура `discover: () => Promise<{agents: AgentRef[]; plan: PlanAgent[]}>` | ✅ |
| Ровно один повтор | максимум два вызова `discover()`; тесты 1–2 assert `calls === 2` | ✅ |
| Перезапрашивает оба источника, возвращает согласованные `{agents, plan}` | closure вызывает `listAgentRefs` и `loadAgents` в каждой попытке; возвращается `second` (не смесь); тест 1 проверяет обновление и `agents`, и `plan` | ✅ |
| `needStack=false` → без повтора | `cli.ts:2226`; тест `does not retry for a session-only selection` (`calls === 1`) | ✅ |
| После повтора при отсутствии роли — та же фактическая ошибка, без цикла | `cli.ts:2231–2234`: `stack role agent "<role>" is not available` (ровно как `resolveStackAgents`, `roles.ts:58`, без суффикса); тест 2: `calls === 2`, точное сообщение | ✅ |
| `runTeam` использует `agents` для `knownAgents`, `plan` для `resolveStackAgents` | `cli.ts:2313` (`const agents = discovery.agents`), `cli.ts:2318` (`resolveStackAgents(discovery.plan, registry)`), `agents` уходит в `runCodingTeam` → `assertStackAvailability`/`planTeamTasks` knownAgents | ✅ |
| `validateStepModels` остаётся до клиента | `cli.ts:2289–2304` (до `createOpenCodeClient` на `:2305`) | ✅ |
| README-пункт про холодный старт | `src/v2/README.md`, раздел «Ограничения текущего среза»: один повтор `agent.list`+список агентов, та же ошибка до claim, сессий/трат/мутаций нет | ✅ |

Acceptance A3: helper-тест с инъецируемым discovery (два вызова, полный набор) —
выполнен; при реально отсутствующей роли — ровно два вызова и та же ошибка;
README-пункт есть. Non-goals S3 соблюдены: нет ретрая «до успеха» (max 2),
сообщение `resolveStackAgents` не изменено, ретрай только при `needStack` и
непустом `missingStackRoles(plan)`, новые флаги/exit-коды не добавлены,
`board.db`/форматы/`flow=session`/gate/merge/accept не затронуты.

## 3. Не-тавтологичность новых тестов (mutation testing в /tmp)

Копия `src` + `package.json` + `tsconfig.json` в `/tmp/c3-mut` (node_modules
симлинком), baseline: 37 pass. Мутации только в /tmp:

| Мутация | Результат |
|---|---|
| M1: игнорировать `needStack` | fail 3, в т.ч. `does not retry for a session-only selection` |
| M2: два вызова, но вернуть `first` | fail 1 — `retries discovery exactly once...` (agents/plan stale) |
| M3: проглотить отсутствие роли после повтора | fail 1 — `keeps the same error after one retry...` |
| M4: считать `implementer-local` обязательной | fail 2 — `retries...`, `does not retry when only implementer-local is missing` |

После восстановления исходников: 37 pass. Каждый из 4 тестов ловит свой класс
регрессии; тесты не тавтологичны.

## 4. Наблюдения (не блокеры)

1. **minor.** Discovery теперь всегда собирает и `agents`, и `plan` (в т.ч. при
   `needStack=false`), поэтому session-only `--team-run` делает дополнительный
   `agent.list`-запрос (ранее — только `listAgentRefs`). Функциональный контракт
   session-задач не изменён, полный прогон зелёный; это следствие
   plan-предписанной сигнатуры `discover() → {agents, plan}`. Крайний случай:
   если все видимые агенты скрыты (`plan` пуст, а `agents` нет), прежний путь мог
   дойти до run, новый — упадёт на `no agents available` до run. Детерминированно
   не воспроизводилось; отмечено как info-риск.
2. **info.** SPEC S3 в скобках цитирует `stack role agent "..." is not available;
   available agents: ...`, но фактическое сообщение `resolveStackAgents` (и до
   C3) — без суффикса; OQ3 п.6 фиксирует именно его, A3 суффикса не требует.
   Реализация соответствует PLAN/OQ3 и прежнему поведению.
3. **info.** Условие повтора — `missingStackRoles(plan)` (по PLAN), а
   `assertStackAvailability` валидирует роли по `agents` из того же attempt. При
   гонке двух отдельных запросов внутри одной попытки (`refs` раньше `plan`)
   теоретически возможен случай «plan полон, refs нет» → без повтора, ошибка
   `assertStackAvailability` с суффиксом. Окно узкое, план фиксирует источник
   (`plan`); на практике refs ⊇ plan из одного fetch.
4. **info.** Четыре теста проверяют helper, а не wiring `runTeam`; wiring
   подтверждён чтением кода (`cli.ts:2307–2318`) и `typecheck`. A3 явно
   допускает helper-уровень.

## 5. Scope

C3-дифф: `src/v2/cli.ts` (helper + wiring + импорты), `src/v2/roles.ts`
(`missingStackRoles`), `src/__tests__/v2/cli-team.test.ts` (4 теста), `src/v2/README.md`.
`src/v2/team.ts`, `src/v2/card-stack.ts`, `src/__tests__/v2/team.test.ts` содержат
изменения других карточек (C1/C2) в общем worktree; C3-специфичных строк там нет
(`grep` по cold/discovery/retry/missingStack — пусто). `DESIGN-DECISIONS.md` и
архив 2c не изменены.
