# Верификация C5 phase 2b — implementing/verifying/closing, Q5-preflight, transition budget

- Репозиторий: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- HEAD: `ded3253` + незакоммиченные C1–C5
- Дата: 2026-12-08 (финальная правка: model routing check)
- Scope: PLAN.md C5 (строки 610–751), SPEC §3.5, §5 S2/S5–S7, §6, §7, §8, §11.4, §15

## Verdict

> **Актуальный статус:** Major `Model routing check` закрыт в rework 1. Итоговый verdict — `pass`, `Defect class: none`; см. `## Re-verify (2026-12-08)` в конце файла. Раздел ниже сохранён как история первой проверки (fail до rework 1).

**fail** (исторический verdict первой проверки, до rework 1)

Defect class: code (исторический; актуальный — `none`, см. `## Re-verify (2026-12-08)`)

Причина fail: confirmed Major по N4/Q5 — `routeImplementer` запускает implementer-сессию
с `options.runModel`, тогда как availability preflight валидирует
`agentModel(implementer) ?? options.model`. Модель, проверенная preflight, и
модель, реально ушедшая в сессию, расходятся.

## Команды, exit code, числа

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/team.test.ts src/__tests__/v2/stack.test.ts` | 0 | `tests 243`, `pass 243`, `fail 0`, `suites 27`, `duration_ms ~17690` |
| 2 | `npm run typecheck` | 0 | `tsc --noEmit`, без вывода ошибок |
| 3 | `git diff --check` | 0 | пусто |
| 4 | `git log --oneline -8` | 0 | HEAD `ded3253`, C1–C5 в рабочем дереве |
| 5 | `git status --short` | 0 | изменены C1–C5 файлы; `SPEC.md`, `PLAN.md` — untracked; README/SYSTEM_INVARIANTS не изменены |
| 6 | `node --import tsx /tmp/opencode/c5-model-check.ts` | 0 | focused model-routing check: implementer получил `run/model#high` вместо `impl/model#high` (см. раздел ниже) |

`npm test` целиком не запускался (бюджет); live/paid не запускались (запрещено).

## Acceptance C5

### Transition budget — PASS

- `src/v2/card-stack.ts:146` — `export const MAX_PHASE_TRANSITIONS = 128;`
- `src/v2/card-stack.ts:148` — `MIN_PHASE_TRANSITIONS = 16`
- `src/v2/card-stack.ts:154-158` — `phaseTransitionBudget = min(128, max(16, 8*count + 8))`.
- Тест `computes floor 16 for one card and 72 for eight, capped at 128`:
  `phaseTransitionBudget(1)===16`, `(8)===72`, `(100)===128`, `MAX_PHASE_TRANSITIONS===128`.
- Бюджет после `plan_review pass`: `dispatch` при переходе в `implementing` с `card.plan !== undefined` перечитывает план и выставляет `budget = phaseTransitionBudget(pair.plan.cards.length)` (`card-stack.ts:2044-2055`); `runCardStack` для resume делает то же до `dispatch` (`2122-2129`).
- Floor 16: `dispatch(options, snapshot, initialBudget = MIN_PHASE_TRANSITIONS)` (`2001-2004`).
- Инъекция бюджета 3 ловит cap: тест `still trips the emergency cap with an injected budget of 3` → `blocked`, `/phase transition limit exceeded/`, `executor.calls.length === 3`.
- 8 карточек: тест `runs 8 cards to succeeded without the transition limit` → `succeeded`, `currentCard===7`, `phase===closing`, ошибки лимита нет.

### Durable state до paid-вызова — PASS (по коду + тестам)

- Поля состояния: `CardProgress` (`1036-1047`), `progressOf` (`1049-1062`): `currentCard`, `cardRework`, `cardPlanRework`, `gateAttempt`, `cardEscalated`, обратная связь/`verifiedPlanHash`/`preCardFingerprint`.
- Implementer: `persist(... gateAttempt: nextAttempt, preCardFingerprint ...)` **до** `execute` (`1272-1295`).
- Verifier: durable `phase=verifying`, `status=running`, `cardImplementation` пишется в конце implement (`1427-1442`) до запуска verifier-сессии в следующей итерации `dispatch`.
- Closing: `persist(... phase closing, gateAttempt ...)` до `execute` (`1886-1914`).
- Счётчики независимы: отдельные поля; при переходе к следующей карточке `cardRework=0`, `cardPlanRework=0`, `cardEscalated=false`, `gateAttempt=0` (`1609-1625`); при rework сохраняется `cardPlanRework` (`1591-1606`).
- Тесты `retries the gate and records gateAttempt`, `allows exactly one card rework...`, replan-тесты, escalation-тест подтверждают значения счётчиков.

### Implementer/verifier/closing на fake executor — PASS

- 1 карточка: множество тестов (Q5, gate, rework, escalation, cancel).
- 2 карточки: `runs 2 cards sequentially to succeeded`, порядок вызовов
  `["implement-card-1","verify-card-1","implement-card-2","verify-card-2","close"]`.
- 8 карточек: см. выше.
- Строгая последовательность: `dispatch` — единый `for`-цикл с `await` по фазам; тест проверяет порядок.
- Один worktree: `card-stack.ts` не импортирует/не вызывает `prepareWorkdir`/`removeWorkdir`, все сессии идут в `options.workDir`; team создаёт ровно один worktree в `runStackTask`. (Подтверждено чтением кода; отдельного assert на число worktree нет.)
- Артефакты: `writeCardDiffArtifact`, `writeCardVerificationArtifact`, `writeCardCloseReport`; team-тест проверяет `card-01-card-1-diff.md`, `card-01-card-1-verification.md`, `close-report.md`.
- `succeeded` только в `runClosing` (`1990-1997`); тесты assert `phase=closing`, `status=succeeded` только там.

### Defect-маршрут — PASS

- `spec` → `blocked` сразу (`1355-1361`); тест `blocks immediately on a spec defect` (`cardPlanRework===0`, один implement).
- `plan` / `needs-exploration` / `impossible` → `cardPlanRework=1`, `cardReplan`, planner → card review → pass/blocked (`1363-1384`, `1630-1806`); повторный предел → blocked; тесты для всех трёх defect.
- local block → `cardEscalated=true`, повтор на paid (`1329-1353`); уже эскалированная local-карточка → `failed` (`1330-1339`).
- `changes_requested`/`code` → ровно один `cardRework=1`, повтор implement (`1583-1607`); второй → `blocked` (`card rework limit reached`); тест.
- Verifier `plan` → `cardPlanRework` (предел 1) (`1560-1581`); `spec`/`environment`/`blocked` → `blocked` (`1546-1559`).

### Gate retry / gateAttempt / fingerprint — PASS

- `gateAttempt` растёт до `maxAttempts`; на пределе `blocked` (`1262-1266`, `1447-1458`); closing аналогично (`1877-1881`, `1967-1981`).
- Fingerprint `requireChanges` (`1214`): `cardPlanRework===0 && cardEscalated!==true`; проверка «нет изменений» (`1387-1400`).
- Тест `retries the gate and records gateAttempt`: второй implement, `gateAttempt` на verify === 2.

### Q5 — PASS, кроме model routing (см. fail ниже)

- `routeImplementer` (`1139-1181`): `assignee`/`cardModel` применяются только к implementer; override → paid; иначе `cardAgent` (mechanical → local).
- Verifier: `agent: options.agents.verifier` (`1486-1498`), card override не подставляется; тест `Q5: board assignee/model affect only the implementer` проверяет `implement.agent=custom-agent`, `implement.model=custom/model#high`, `verify.agent=verifier`, `verify.model !== custom`.
- `implementerLocal` mechanical без override: тест escalation `agentsSeen === ["implementer-local","implementer"]`.
- Card override всегда paid: override → `executor="paid"` (`1153-1155`).
- **Но:** default (без card override) paid implementer берёт run-модель, а не модель implementer-агента; это N4-дефект (раздел `Model routing check`).

### N4 / preflight до claim — FAIL (model routing)

- `knownModels = options.agents[].model + options.model` (`team.ts:331-335`) — PASS.
- Effective implementer model в preflight: `modelExplicit → card.model → agentModel(assignee||implementer) → options.model` (`team.ts:356-363`), `assertModelRef` (`320`) — PASS как формула.
- Preflight вызывается в `runStackTask` **до** `board.claim`: `assertStackAvailability(...)` (`team.ts:792`) → `board.claim` (`796`) — PASS.
- Неизвестный assignee/модель → `TeamError invalid_input`; тесты `C5: an unknown stack assignee fails before claim without mutations`, `C5: unknown stack model ...`: board `backlog`, `stack_run === undefined`, число событий не изменилось, `calls.length===0`, каталог карточки не создан — PASS.
- **FAIL:** `routeImplementer` (`card-stack.ts:1164-1178`) для paid-ветки выбирает `explicit ?? cardModel ?? options.runModel` и **не берёт** `agents.find(agent).model`; `team.ts:915` передаёт `runModel: options.model` (run-wide модель). Значит preflight валидирует `agentModel(implementer)`, а сессия запускается с `options.model`. Подробности и focused-проверка — ниже.

### appendSessionUsage / cancelled / внутренний blocked — PASS

- `appendSessionUsage` перечитывает текущий `card.json` и добавляет usage, сохраняя `cancelled`; при конфликте один retry (`525-567`).
- Тест `keeps cancelled and appends usage when cancelled mid-implement`: `status=cancelled`, usage содержит implementer, `phase=implementing`.
- Внутренний `blocked` → `CardStackResult blocked`; team в ветке `blocked/failed/interrupted` делает `board.block`, merge не вызывается (`team.ts:953-984`).

### Helper extraction — PASS

- `stack-card.ts` содержит `stackFingerprint`, `collectStackDiff`, `formatGateEvidence`, `cardKind`, `cardAgent`, `assertMechanicalAgents`, artifact writers.
- `stack.ts` импортирует их, локальные дубликаты удалены (диффом проверено); `stack.test.ts` в общем прогоне зелёный → `runStack`/`run.json` не сломаны.

### Границы — PASS

- C6 не начат: `grep` не находит `assertCardDocumentsUnchanged`; в PLAN.md у C6 нет `Status: [x]`.
- C7 не начат: `plan accepted; implementing is stage 2b` и ветка `plan_accepted` живы (`team.ts:1012-1040`, `1771`).
- C5 отмечена: `PLAN.md:612` — `Status: [x] done — 2026-12-08`.
- `README.md`, `SYSTEM_INVARIANTS.md`, `ARCHITECTURE.md` не изменены (`git status`). `SPEC.md`/`PLAN.md` — untracked (новый активный комплект), поэтому diff против HEAD недоступен.

## Model routing check (2026-12-08)

### Verdict по вопросу: **confirmed defect** (Major, `code`)

Условие: `flow=stack`, `options.agents` содержит implementer-агента с собственной
`model`, card `model` отсутствует, `--model`/`modelExplicit` нет.

- Preflight (`team.ts:356-369`) вычисляет
  `effective = agentModel(assignee ?? agents.implementer) ?? options.model`,
  т.е. для нашего случая — модель implementer-агента из `options.agents`.
- `routeImplementer` (`card-stack.ts:1164-1178`) для paid-ветки:
  ```ts
  const explicit = options.modelExplicit === true ? options.runModel : undefined;
  const chosen =
    explicit ??
    (cardModel !== undefined && cardModel.length > 0 ? cardModel : undefined) ??
    options.runModel;            // <-- нет agentModel(...)
  ```
- В team-пути `runModel` — это team-wide `options.model`
  (`team.ts:915`: `runModel: options.model`), а не модель implementer-агента.
- `CardStackOptions.agents` имеет тип `StackAgents` (`roles.ts:11-14`) — только
  id ролей, без `model`. Поэтому `routeImplementer` в принципе не может
  разрешить agent model, даже если бы захотел.
- Сравнение с single-run stack: `stack.ts:1790` для paid implementer ставит
  `model: undefined`, чтобы модель резолвилась через `modelFor`/registry
  (agent model). Card-stack вместо этого жёстко ставит `options.runModel`,
  перекрывая `modelFor`.
- Дополнительно: closing-шаг также ставит `model: options.runModel`
  (`card-stack.ts:1906`), т.е. и закрытие идёт на run-модели, а не на
  stack-профиле implementer-агента.

### Focused check

Скрипт `/tmp/opencode/c5-model-check.ts` (вне репозитория, не коммитился):
`flow=stack`, `options.model = "run/model#high"`,
`options.agents` implementer model = `"impl/model#high"`, card `model` нет,
`--model` нет, карточка `kind: "exploratory"`.
Захвачен `input.step.model` на входе executor.

Фактический вывод:

```json
{
  "resultBlocked": 1,
  "boardStatus": "blocked",
  "blockedReason": "card succeeded; external submit is stage 2b",
  "stepCalls": [
    { "id": "discover", "agent": "architect" },
    { "id": "plan", "agent": "planner" },
    { "id": "plan-review", "agent": "reviewer" },
    { "id": "implement-card-1", "agent": "implementer", "model": "run/model#high" },
    { "id": "verify-card-1", "agent": "verifier" },
    { "id": "close", "agent": "implementer", "model": "run/model#high" }
  ],
  "implementAgent": "implementer",
  "implementModel": "run/model#high",
  "expectedImplementerModelPerResolveTaskModel": "impl/model#high",
  "runModel": "run/model#high"
}
```

Интерпретация:

- Preflight видел `impl/model#high` (agent model) и пропустил задачу.
- Реальная implementer-сессия получила `run/model#high` (run model).
- Ожидание `resolveTaskModel` (`team.ts:248-264`) для этого входа —
  `task.model → agent.model → runModel` = `impl/model#high`.
- `verifier` получил `model: undefined` на уровне step; это делегировано
  executor'у/`modelFor`, отдельного дефекта здесь нет (`card.model` в verifier
  не протекает).
- `close` также получил `run/model#high`, подтверждая ту же проблему для
  closing-сессии.

Примечание: `knownModels` строится из `options.model` + всех
`options.agents[].model` (`team.ts:331-335`), поэтому ветка «agent model» не
может быть отвергнута — preflight не падает, а просто проверяет не ту модель,
которая реально уйдёт в сессию. Это не отменяет расхождения: N4 требует
`resolveTaskModel`-порядок, а сессия его не соблюдает.

### Точный fix (не выполнялся — только отчёт)

Вариант A (соответствует N4 и single-run stack):

- Передавать в `CardStackOptions` модели агентов (например,
  `agentModels: ReadonlyMap<string, string>` или готовый
  `implementerModel`), и в `routeImplementer` резолвить:
  `modelExplicit ? options.runModel : cardModel ?? agentModel(route.agent) ?? options.runModel`.
- Для closing использовать модель stack implementer-агента (не card override),
  либо оставить `model: undefined`, чтобы `modelFor`/registry разрешил
  agent model, как в `stack.ts:1790`.
- Preflight и `routeImplementer` должны использовать один и тот же резолвер
  (общий helper), чтобы значения не могли разойтись.

Вариант B (если по дизайну implementer должен идти на run-модели):

- Тогда preflight обязан валидировать именно `options.runModel` (и это должно
  быть явно записано в SPEC/PLAN), а не `agentModel(implementer)`. Сейчас
  preflight и `CardStackOptions.agents` — мёртвая проверка agent model.

Рекомендуется Вариант A: он совпадает с `resolveTaskModel`, `stack.ts:1790` и
формулировкой C5 N4.

## Проходы

- **F (соответствие плану):** все пункты C5, кроме N4 model routing, соответствуют
  плану. Model routing — confirmed Major.
- **G (регрессии):** `stack.test.ts` зелёный; `runStack` использует те же тела helper'ов
  (перемещены дословно); `team.ts` переведён с `writeCard` на `updateCard` (C2-lock)
  без изменения семантики; новых вторых writer'ов `card.json` нет.
- **H (качество/ошибки):** пустых catch в изменённом C5-коде не выявлено (есть
  осознанные best-effort блоки в `team.ts` с комментариями); отладочного мусора нет.

## Residual risk / не проверено

1. **Cross-run `gateAttempt` (не проверено).** `normalizeResumable` переводит
   `blocked→running`, но не сбрасывает `gateAttempt`. После исчерпания
   `maxAttempts` человеческий `retry` может сразу снова получить
   `gate attempt limit reached`, хотя сообщение говорит «retry the task to
   resume». Возможно, это зона C8 (resume/attempt), C5-тестами не закрыто.
2. **Новые durable-поля без потребителя в C5.** `verifiedPlanHash` и
   `preCardFingerprint` пишутся, но в C5-логике не читаются (задел под C6/C8).
   Не дефект, но C6/C8 должны их реально использовать.
3. **`succeeded` блокирует доску (известное ограничение).** `team.ts:993-1011`
   ставит board `blocked` с причиной `card succeeded; external submit is stage
   2b`; это осознанный мост до C10, но SPEC §6.2/§7.2 ожидают `running` до
   внешнего merge. Заменяется в C10, не дефект C5.
4. **`npm test` целиком не запускался** — только три целевых файла (243 теста) +
   typecheck + `git diff --check` + focused model-check.
5. **Live/paid не запускались** — запрещено условиями; проверка только на fake
   executor.
6. **`SPEC.md`/`PLAN.md` untracked** — нельзя доказать отсутствие правок против
   предыдущей версии, только что файлы новые в рабочем дереве.
7. **Один worktree** подтверждён чтением кода (нет `prepareWorkdir` в
   `card-stack.ts`), но отдельного assert на количество worktree в C5-тестах нет.

## Итог для чата

- Verdict: **fail**
- Defect class: **code** (Major)
- Суть: `routeImplementer` (`card-stack.ts:1164-1178`) игнорирует модель
  implementer-агента и берёт `options.runModel`; preflight
  (`team.ts:356-363`) валидирует `agentModel(implementer)`. Focused check:
  implementer получил `run/model#high` вместо `impl/model#high`.
- Числа: targeted 3 файла — `243/243 pass`, `0 fail`; `typecheck` exit 0;
  `git diff --check` exit 0; focused model-check показал расхождение.
- Не проверено: `npm test` целиком; live/paid; cross-run reset `gateAttempt`;
  отсутствие правок `SPEC.md`/`PLAN.md` относительно прошлой версии (untracked).

---

## Re-verify (2026-12-08)

### Verdict

**pass**

Defect class: none

Major «Model routing check» (первая проверка: `routeImplementer` игнорировал
модель implementer-агента) **закрыт**. Новых Critical/Major не выявлено.

### Closure Major — evidence

1. **Единый resolver.** `src/v2/stack-card.ts:296-346` —
   `resolveImplementerModel`:
   - paid: `modelExplicit → card.model → agentModels[agent] → runModel`;
   - local: `modelExplicit → implementerLocalModel → runModel`;
   - каждая ветка проходит `assertModelRef`; пустой результат — `undefined`.
2. **Paid implementer использует resolver и `agentModels`.**
   `src/v2/card-stack.ts:1141-1185`: override (`assignee`/card model) → paid;
   `resolveImplementerModel({ modelExplicit, runModel, cardModel: override ?
   cardModel : undefined, agent, agentModels })`. Agent model теперь третьим
   приоритетом, как в `resolveTaskModel`.
3. **Local implementer.** Тот же resolver с `local: true`,
   `localModel: agents.implementerLocalModel` (`card-stack.ts:1167-1174`) —
   local-модель не подменяется paid-моделью.
4. **Closing — stack implementer, без card override.**
   `src/v2/card-stack.ts:1907-1915`: `agent: options.agents.implementer`,
   передаётся `agentModels`; `cardModel` не передаётся, поэтому card override
   не протекает в closing.
5. **Preflight валидирует ту же модель, что уйдёт в сессию.**
   `src/v2/team.ts:357-393`: строится `agentModels` из `options.agents`; paid
   `effective = resolveImplementerModel({ modelExplicit, runModel, cardModel,
   agent: assignee ?? agents.implementer, agentModels })` и сверяется с
   `knownModels`; для mechanical-ветки отдельно проверяется `localModel` тем же
   resolver. `src/v2/team.ts:807-810` строит `agentModels`, `935` передаёт его в
   `runCardStack`.
6. **Focused re-run** `/tmp/opencode/c5-model-check.ts` (вне репозитория):
   `flow=stack`, `options.model="run/model#high"`,
   implementer-agent model `"impl/model#high"`, без card model/`--model`,
   карточка exploratory. Результат:
   ```json
   { "id": "implement-card-1", "agent": "implementer", "model": "impl/model#high" }
   { "id": "close",          "agent": "implementer", "model": "impl/model#high" }
   { "implementModel": "impl/model#high",
     "expectedImplementerModelPerResolveTaskModel": "impl/model#high",
     "runModel": "run/model#high" }
   ```
   Preflight и сессия теперь совпадают; прежний дефект (`run/model#high`)
   больше не воспроизводится.

### Тестовое покрытие (проверено чтением и прогоном)

- `src/__tests__/v2/card-stack.test.ts`:
  - `paid implementer and closing use the stack agent model` — exploratory без
    override: implement/close = `impl/model#high`, при `runModel="run/model#high"`;
  - `card model overrides the agent model and forces the paid implementer` —
    implement = `card/model#high`, close = `impl/model#high` (card override не
    течёт в closing);
  - `--model overrides card and agent models` — implement/close = `run/model#high`;
  - `local implementer still uses implementerLocalModel` — implement =
    `local/model#high`, close = `impl/model#high`.
- `src/__tests__/v2/team.test.ts`:
  - `C5: implementer and closing use the known stack agent model` — team-уровень,
    implement/close = `impl/model#high`, card доходит до `phase=closing`.

### Команды / exit / числа

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/team.test.ts src/__tests__/v2/stack.test.ts` | 0 | `tests 248`, `pass 248`, `fail 0`, `suites 28`, `duration_ms ~17024` |
| `npm run typecheck` | 0 | `tsc --noEmit`, без ошибок |
| `git diff --check` | 0 | пусто |
| `node --import tsx /tmp/opencode/c5-model-check.ts` | 0 | implement/close = `impl/model#high` (совпадает с preflight/ожиданием) |

### Прежние C5-пункты — не сломаны

- 1/2/8 карточек, budget/floor/cap, инъекция 3, defect-маршрут, gate retry,
  card/plan rework, escalation, Q5, cancel usage — все в общем прогоне
  `248/248 pass` (включая прежние C5-тесты).
- `stack.test.ts` зелёный → helper extraction и `runStack`/`run.json` без
  регрессии.

### Границы

- C6 не начат: `assertCardDocumentsUnchanged` отсутствует (`grep -c` → 0), у C6
  нет `Status: [x]`.
- C7 не начат: staging-сообщение живо (`team.ts:1035`, `1790`).
- C5 отмечена: `PLAN.md:612` — `[x] done — 2026-12-08 (rework 1: model routing)`.
- `README.md`, `SYSTEM_INVARIANTS.md`, `ARCHITECTURE.md` не изменены; `SPEC.md`/
  `PLAN.md` — untracked (активный комплект).

### Остаточные риски

1. **Cross-run `gateAttempt` (C8-scope).** `normalizeResumable` по-прежнему не
   сбрасывает `gateAttempt`; после исчерпания `maxAttempts` human retry может
   сразу снова блокироваться. Не входит в rework 1, не новый дефект.
2. **Forward state.** `verifiedPlanHash`/`preCardFingerprint` пишутся, но в C5 не
   читаются (задел под C6/C8).
3. **`succeeded` → board `blocked`** — известный мост до C10.
4. **Local без `implementerLocalModel`.** Resolver вернёт `runModel`, но
   `assertMechanicalAgents` всё равно заблокирует mechanical-карточку без
   local-модели; preflight этот случай отдельно не ловит (падает позже, до
   сессии). Не новый Major, стоит учесть в C6/C8.
5. **`SPEC.md`/`PLAN.md` untracked** — нельзя доказать отсутствие правок против
   предыдущей версии.

### Что не проверено

- Полный `npm test` — не запускался (бюджет); только три целевых файла.
- Live/paid-прогон — запрещён условиями; проверка на fake executor.
- Реальная CLI-проводка `cardStack` (stack-flow в live-CLI отключён до 2c) —
  focused check использует `runCodingAgent`-эквивалент на fake executor.

### Итог re-verify

- Verdict: **pass**
- Defect class: **none**
- Major закрыт: paid/local implementer и closing резолвят модель единым
  `resolveImplementerModel`, preflight валидирует ту же модель.
- Числа: `248/248` targeted tests, typecheck 0, `git diff --check` 0,
  focused model-check — совпадение `impl/model#high`.
