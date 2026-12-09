# PLAN: board phase 2c — follow-up fixes

> Task: 2026-12-09-board-phase2c-followups
> Source: `SPEC.md` (active, confirmed 2026-12-09), `DESIGN-DECISIONS.md` § follow-ups
> Base: HEAD `91d1b52`, branch `master`
> Scope: S1–S5 только. Полировка, не переписывание 2c.

## 0. Scope / Non-goals

**Scope (ровно S1–S5):**

| SPEC | Карточка | Суть |
|---|---|---|
| S1 (#1) | C1 | preflight ↔ `stepModels`: один реальный step-def, строгая валидация |
| S2 (#2) | C2 | `cardStack.modelFor` обязателен, fallback удалён |
| S3 (#3) | C3 | один bounded re-discovery retry + README |
| S4 (#4) | C4 | README: `--max-cost` stop threshold, `appliedUsageKeys` absence=`[]` |
| S5 (#6) | C5 | mid-run fail-closed e2e (C4) |

**Non-goals (не делать):**

- #5 cross-actor resume — `won't-fix`; escape §8.3 п.8 остаётся ограниченным `assignee === actor`.
- Никаких новых CLI-команд, флагов, exit-кодов.
- Никаких live/paid прогонов; проверка — тесты + typecheck.
- Не менять `board.db` v7, `card.json`/`team.json` форматы, `flow=session`, gate/merge/accept, sequential, lock+CAS, hash guard, resume/cancel, external merge.
- Не добавлять ретрай «до успеха» или вне условия S3 (выбранные stack-задачи + отсутствие обязательной роли).
- Не трогать V1, `DESIGN-DECISIONS.md`, архив 2c, `deus.json`, `.opencode/**`, новые зависимости.

## Resume (2026-12-09)

- **Готово:** C1–C4 — `[x] done`, все прошли verify (`pass`).
- **Осталось:** **C5** (mid-run fail-closed e2e) — единственная незакрытая карточка (`[ ] planned`).
- **База:** `git rev-parse --short HEAD` = `91d1b52`. В рабочем дереве незакоммичены
  C1–C4 (код + тесты) + `SPEC.md`/`PLAN.md`.
- **Тесты на момент:** `npm test` — 1167/1167, `tsc --noEmit` (typecheck) — 0.
- **Следующий шаг:** C5 → verify (`verifier`) → финальный гейт
  (`npm test` / `typecheck` / `git diff --check`) → коммит **только по команде пользователя**.

## OQ3 — зафиксированные решения (PLAN-level)

1. **Точные step id (card-stack):**
   - `discover` — architect (`card-stack.ts:882`)
   - `plan` — planner (`:1065`)
   - `plan-review` — reviewer (`:1074`)
   - `implement-<cardId>` — implementer (`:1539`)
   - `verify-<planCardId>` — verifier (`:1837`)
   - `close` — implementer (`:2282`)
2. **`stepModels` статически адресует только** `discover`/`plan`/`plan-review`/`close`
   через `STACK_STEP_MODELS_IDS` (новый экспорт из `card-stack.ts`). Голые
   `implement`/`verify` — unknown → `invalid_input` до claim: id зависят от карточки,
   которой до claim ещё нет.
3. **Preflight покрытие cap:** `discover`/`plan`/`plan-review`/`close` — через общий
   `modelFor` по реальному def; implement — через `resolveImplementerModel`
   (включая local); verify — через `modelFor({ id: "verify", agent: verifier, task: "" })`.
   Ключ `verify` невалиден для `stepModels`, поэтому цена совпадает с runtime.
   Динамические `card-plan-<planCardId>` (planner, `card-stack.ts:~2014`) и
   `card-plan-review-<planCardId>` (reviewer, `:~2095`) по той же причине не
   адресуются override'ом; cap видит их через preflight-модели planner/reviewer
   (тот же agent/profile/fallback), поэтому цена совпадает с runtime.
4. **Поверхность mid-run отказа:** `throw TeamError("invalid_checkpoint", …)` из
   `onUsageRecorded` (`team.ts:1784–1790`), **не** `blocked`.
5. **S3 helper'ы:** `discoverTeamAgentsWithRetry(discover, needStack)` (cli) и
   `missingStackRoles(plan)` (roles); discovery инъецируемый, ровно 1–2 вызова,
   helper возвращает **согласованные** `agents` и `plan` из одной попытки.
   Условие повтора — только 5 фиксированных ролей; `implementer-local` не триггерит.
6. `resolveStackAgents` бросает `stack role agent "..." is not available` **без**
   суффикса `available agents` — сохранить фактическое сообщение (суффикс есть только
   в `assertStackAvailability`).

---

## C1 = S1. Preflight ↔ `stepModels`: одна модель, одна валидация

**Status:** [x] done

- **Type:** exploratory
- **Трассировка:** SPEC S1, A1; DESIGN-DECISIONS #1; `team.ts:583–715`, `model.ts:94–137`, `card-stack.ts:880–887/1063–1079/2281–2296`, `cli.ts:2275–2281`
- **Files:** `src/v2/team.ts`, `src/v2/card-stack.ts`, `src/v2/cli.ts`, `src/__tests__/v2/team.test.ts`, `src/__tests__/v2/cli-team.test.ts`
- **Зачем:** preflight и executor видят разные модели; `stepModels` по реальному id не виден cap-preflight и не валидируется на team-stack пути.
- **Что:**
  - `card-stack.ts` экспортирует `STACK_STEP_MODELS_IDS = ["discover","plan","plan-review","close"]` и билдер/набор preflight-def'ов, которые использует и executor, и preflight (один источник id/agent).
  - `assertStackAvailability` резолвит роли по реальным def'ам (`discover`/`plan`/`plan-review`/`close`), а не только по синтетическим `architect`/`planner`/…; implement/local/verify/close покрываются для cap по OQ3 п.3.
  - CLI на `--team-run` при `stackTasks.length > 0` вызывает `validateStepModels(config.stepModels, STACK_STEP_MODELS_IDS → defs, "stack")` **до discovery** (сразу после `selectedStackTasks`, до `createOpenCodeClient`): id-набор статический, `validateStepModels` читает только `step.id`, поэтому def'ы собираются с placeholder-агентами (`agent: ""`, `task: ""`). Неизвестный ключ — `invalid_input` до claim и до сервисных вызовов.
  - Precedence `explicit → stepModels → step.model → profile → agent → fallback` не меняется.
- **Как проверить:**
  - `team.test.ts`: обновить существующие preflight-тесты (сейчас `modelFor` проверяет `step.id === "architect"` — заменить на `discover`).
  - Новый тест `preflights stepModels override by the real discover step` — override виден preflight; unknown price при `--max-cost` → отказ до claim.
  - Новый тест `rejects an unknown stepModels key on the team-stack path` — `invalid_input`, доска/worktree/card не мутированы, сессий нет.
  - Regression: `C8 stackModelFor profile/stepModels` зелёный.
  - Команды: `node --import tsx --test src/__tests__/v2/team.test.ts` и `npm run typecheck`.
- **DoD:** A1 целиком; override по `discover` влияет на preflight-цену и ledger одинаково; неизвестный ключ отклонён до claim; precedence-тест зелёный.
- **Деградация:** revert C1 возвращает поведение 2c. Строгая валидация может отклонить общий `deus.json` — это осознанное D1, не обход.
- **Риски:** переусложнить общий билдер; держать его минимальным (id/agent/model), без prompt-логики. Не менять runtime-id implement/verify.

## C2 = S2. `CodingTeamOptions.cardStack.modelFor` обязателен

**Status:** [x] done

- **Type:** exploratory
- **Трассировка:** SPEC S2, A2; DESIGN-DECISIONS #2; `team.ts:150–154/1554`, `card-stack.ts:93/601–602`
- **Files:** `src/v2/team.ts`, `src/__tests__/v2/team.test.ts`, прочие call sites тестов
- **Зачем:** неявный fallback не получает `stepModels`/`profile`, API- и CLI-путь резолвят по-разному.
- **Что:** сделать поле required; удалить `?? stackModelFor(options)`; preflight и card-stack получают одну ссылку на резолвер; runtime-guard на отсутствие (JS/не typed вызов) — `invalid_input` до claim.
- **Как проверить:** `npm run typecheck` — 0; grep: в `team.ts` нет `?? stackModelFor`; новый тест `fails before claim when cardStack.modelFor is missing` (вызов через `as never`/JS-shape) → `TeamError("invalid_input")`, `calls.length === 0`, карточки в `backlog`; все call sites обновлены; `team.test.ts` зелёный.
- **DoD:** A2; одна функция у preflight и card-stack; 0 ошибок типов; отсутствие резолвера не доходит до claim; **все** `cardStack:` литералы в `team.test.ts` (≈75 call-site) получают `modelFor` — механическая, но обязательная правка, без неё `typecheck` не пройдёт.
- **Деградация:** revert C2 восстанавливает optional+fallback; данных не появляется.
- **Риски:** механическая правка ≈75 call-site в `team.test.ts` — только добавить `modelFor`, логику тестов не менять; объёмная, но безопасная правка, не смешивать с C1.

## C3 = S3. Холодный старт: один bounded re-discovery retry + README

**Status:** [x] done

- **Type:** exploratory
- **Трассировка:** SPEC S3, A3; DESIGN-DECISIONS #3; `agents.ts:53–92`, `cli.ts:2266–2274`, `team.ts:651–657`
- **Files:** `src/v2/cli.ts`, `src/v2/roles.ts`, `src/__tests__/v2/cli-team.test.ts` (или `roles.test.ts`), `src/v2/README.md`
- **Зачем:** первый запуск на новом каталоге может получить неполный непустой scoped `agent.list` и упасть до claim.
- **Что:**
  - `roles.ts`: pure `missingStackRoles(plan): string[]` — **только 5 фиксированных ролей** `architect`/`planner`/`reviewer`/`implementer`/`verifier`. `implementer-local` в условие повтора **не входит**: роль опциональна, её отсутствие не должно стоить лишнего discovery.
  - `cli.ts`: `discoverTeamAgentsWithRetry(discover, needStack)` — `discover: () => Promise<{ agents: AgentRef[]; plan: PlanAgent[] }>` инъецируемый; возвращает **согласованные** `{ agents, plan, discoveries }` из одной и той же попытки. Ровно один повтор, только при `needStack` и непустом `missingStackRoles(plan)`; обе части (`listAgentRefs` и `loadAgents`) перезапрашиваются вместе.
  - CLI использует `agents` из результата helper'а для `options.agents` (иначе `assertStackAvailability` упадёт на неполном `knownAgents`), `plan` — для `resolveStackAgents`. После повтора при отсутствии роли — фактическое сообщение без суффикса.
  - README: пункт «холодный старт — один повтор discovery; трат и мутаций нет; реально отсутствующая роль — та же ошибка».
- **Как проверить:**
  - Тест `retries discovery exactly once when a required stack role is missing` — fake discover: 1-й неполный, 2-й полный → ровно 2 вызова; проверяется, что после повтора обновились **и** `agents`, **и** `plan` (в обоих появился отсутствовавший агент), run проходит.
  - Тест `keeps the same error after one retry when the role is truly absent` — оба неполные → ровно 2 вызова, `stack role agent "..." is not available`, сессий/трат/мутаций нет.
  - Тест `does not retry when only implementer-local is missing` — 5 ролей на месте → 1 вызов.
  - Тест `does not retry for a session-only selection` — `needStack=false` → 1 вызов.
  - Команда: `node --import tsx --test src/__tests__/v2/cli-team.test.ts`; `npm run typecheck`.
- **DoD:** A3; ровно 1–2 вызова; после повтора обновлены оба источника; ошибка pre-claim; README-пункт есть.
- **Деградация:** убрать повтор или README-пункт независимо; поведение при реально отсутствующей роли не меняется.
- **Риски:** не превратить в цикл; не менять сообщение `resolveStackAgents`; не ретраить вне условия S3.

## C4 = S4. README: `--max-cost` и `appliedUsageKeys`

**Status:** [x] done

- **Type:** exploratory
- **Трассировка:** SPEC S4, A4; DESIGN-DECISIONS #4; `README.md:836/1282/1290`, `cli.ts:219`, `SYSTEM_INVARIANTS.md:484/488`
- **Files:** `src/v2/README.md` (только docs)
- **Зачем:** README противоречит контракту: «hard cap» и «отсутствие ключей = invalid_checkpoint».
- **Что:** `:1282` — «агрегатный порог остановки (stop threshold), не жёсткий потолок»: unknown останавливает, возможен перелёт одной сессии, `maxCost=0` не запускает работу, `--no-max-cost` снимает cap. `:1290` — `appliedUsageKeys` optional, отсутствие = `[]`, ошибка только у битой формы/дубликата. Согласовать с `:836`, help `cli.ts:219`, C16.
- **Как проверить:** grep по `README.md`: нет «hard cap» в утверждении о `--max-cost`; есть «порог остановки»; у `appliedUsageKeys` есть «отсутствие = `[]`» и «битая форма/дубликат = `invalid_checkpoint`». `npm test` не затронут (docs), но обязателен в общем прогоне.
- **DoD:** A4; формулировки не противоречат CLI help и C16.
- **Деградация:** revert абзаца; поведение не меняется.
- **Риски:** не переписать соседние разделы; минимальный дифф.

## C5 = S5. Mid-run fail-closed e2e (C4)

**Status:** [x] done

- **Type:** exploratory
- **Трассировка:** SPEC S5, A5; DESIGN-DECISIONS #1; `team.ts:1715–1790`, `team.test.ts:758–786`
- **Files:** `src/__tests__/v2/team.test.ts` (при выявлении fail-open — минимальный фикс в `team.ts`)
- **Зачем:** есть только pre-first-session тест; отказ reconciliation после завершённой сессии не покрыт.
- **Что:** e2e: две stack-карточки, `maxParallel: 1`, bootstrap `team.json` успешен; после первой сессии `team.json` становится неwritable (из executor/эквивалентно); reconciliation в `onUsageRecorded` падает. Ожидание: `throw TeamError("invalid_checkpoint")` (OQ3 п.4), ровно одна сессия, вторая карточка не claim-ится и не стартует, `card.json` хранит complete-ledger, частичной записи `team.json` нет, `done` ни у одной карточки нет.
- **Как проверить:** новый тест `fails closed after a session when team.json becomes unwritable`; существующий `does not open the next session when team.json cannot be written` остаётся зелёным; `node --import tsx --test src/__tests__/v2/team.test.ts`.
- **DoD:** A5; оба теста зелёные; при вскрытом fail-open фикс ограничен приведением к C4, без нового scope.
- **Деградация:** тест можно revert независимо; ослаблять fail-closed ради зелёного теста запрещено.
- **Риски:** ненадёжный способ сделать файл неwritable на Linux (atomic rename игнорирует права файла) — блокировать каталог/подменять путь; фиксировать в тесте детерминированно, без sleep.

---

## 2. Карта зависимостей

```
C1 (S1) ──► C2 (S2) ──► C3 (S3) ──► C4 (S4)
  │
  └────────► C5 (S5)   (независим по коду, но идёт после C1:
                        один preflight/resolver-контракт)
```

- C1 первым: задаёт общий step-def/id источник и `STACK_STEP_MODELS_IDS`.
- C2 после C1: убирает fallback уже при готовом едином резолвере.
- C3 после C2: трогает тот же участок сборки `cardStack` в CLI.
- C4 независим по коду, но после C3 — оба правят README.
- C5 после C1; если вскроет fail-open — отдельный шаг внутри C5, без расширения scope.

## 3. Финальный гейт

`npm test` — полный зелёный; `npm run typecheck` — 0. Diff не трогает `board.db`/форматы/`flow=session`/gate/merge/accept; нет новых CLI-флагов/exit-кодов; `SPEC.md`, `DESIGN-DECISIONS.md`, архив 2c не изменены.
