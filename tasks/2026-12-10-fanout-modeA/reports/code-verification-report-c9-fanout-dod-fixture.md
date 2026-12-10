## VERDICT: fail

Defect class: code

Все 5 заявленных команд зелёные, числа совпадают. Блокер один: фикстура 1
C9 не создаёт **critical**-находку, хотя карточка и M7/R3 требуют именно
`critical` вне focus. `review()` жёстко ставит `severity: "major"`, а тест
проверяет только текст `/outside focus/`, не severity. Поэтому evidence для
пункта «critical-находка вне focus доходит до aggregate» отсутствует.

## Команды (прогнаны лично)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test --test-name-pattern "fanout DoD" src/__tests__/v2/stack.test.ts` | 0 | tests 4, pass 4, fail 0, suites 1 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 50, pass 50, fail 0, suites 3 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 124, pass 124, fail 0, suites 14 |
| 4 | `npm run typecheck` | 0 | пусто, 0 ошибок |
| 5 | `npm test` | 0 | tests 1273, pass 1273, fail 0, suites 171 |

Дополнительно: `config.test.ts` 21/21, `cli-stack.test.ts` 10/10,
`card-stack.test.ts` 82/82 — все exit 0.

## Дефект (точная локализация)

- `src/__tests__/v2/stack.test.ts:4402` — фикстура 1 вызывает
  `review("changes_requested", "Critical regression outside focus in alpha", "code")`.
- `src/__tests__/v2/stack.test.ts:162-188` — helper `review()`; на `:179`
  severity жёстко `"major"`. Параметра severity у helper'а нет.
- `src/__tests__/v2/stack.test.ts:4439` — ассерт проверяет только
  `/outside focus/` в `finding.problem`; `finding.severity` не проверяется.
- Следствие: тест доказывает, что finding вне focus доходит до aggregate, но
  **не** доказывает, что это critical-finding. Карточка C9 «Что»: «один узел
  возвращает critical-находку вне focus — она в aggregate (R3)»; SPEC §9 R3 /
  PLAN M7: «возвращать critical вне focus finding'ом с пометкой `outside
  focus`».
- Severity дефекта: Minor (поведение aggregate от severity не зависит), но
  acceptance C9 не доказан, поэтому `pass` ставить нельзя.

Исправление: добавить severity-параметр в `review()` или собрать verdict
inline с `severity: "critical"` и ассертить `finding.severity === "critical"`
в aggregate.

## Карта DoD §8.5 / C9 ↔ evidence

| Пункт | Тест / ассерты | Итог |
|---|---|---|
| Фикстура 1: 3 карточки, `review.n=3`, `partition=area` | `stack.test.ts:4418`; `manifest.pool` `[alpha,beta,gamma]`, `n=3`, `partition=area`, focus по одной карточке | подтверждено |
| Фикстура 1: 3 валидных вердикта, aggregate `blocked(environment)` | `:4399-4404` pass / changes_requested(code) / blocked(environment); `:4436-4437` blocked+environment | подтверждено |
| Фикстура 1: aggregate проходит `parseVerdict` | `:4449` `parseVerdict(slot.text)` deepEqual aggregate.verdict | подтверждено |
| Фикстура 1: fingerprint/hash до == после | `:4452-4454` `fingerprintBefore===After`, `hashBefore deepEqual hashAfter` | подтверждено |
| Фикстура 1: cost/model/sessionID у каждого узла | `:4459-4465` cost 0.001, costKnown true, model `test/model#high`, sessionID `ses-<stepId>` | подтверждено |
| Фикстура 1: ровно 3 сессии, aggregate 0 сессий | `:4457-4466` 3 node-слота, 3 node-input, `plan-review` не вызывался; `:4446-4447` sessionID `""`, cost 0 | подтверждено |
| Фикстура 1: critical finding вне focus доходит до aggregate | `:4402` helper даёт `severity:"major"`; `:4439` проверяет только текст `/outside focus/` | **НЕ подтверждено** |
| Фикстура 1: детерминизм при разном порядке завершения | `:4419-4420` sleep-порядки `[0,10,20]` / `[20,0,10]`, `:4470-4473` равный `aggregateHash`; `runFanoutPhase` использует `Promise.all` (`stack.ts:1996`) | подтверждено |
| Фикстура 2: `verify.n=3`, 4 угла, непустые наборы, полное покрытие | `:4505`, `:4529-4532` 3 node, focus непустые, union == `defaultAngles` | подтверждено |
| Фикстура 2: `[pass, blocked(environment)]` → `blocked`, exit 2, без apply/close | `:4492` index1 blocked(environment), остальные pass; `:4511-4516` blocked, stackExitCode 2, apply undefined, close/apply не вызывались | подтверждено |
| Фикстура 2: aggregate `parseVerdict`, 3 сессии, 4-й нет | `:4530-4542` 3 node, 3 input, `verify-card-one` не вызывался; `:4538` parseVerdict | подтверждено |
| Фикстура 2: детерминизм перестановок | `:4506-4507`, `:4545-4548` равный `aggregateHash` | подтверждено |
| Фикстура 3: verify pass → closing, close-prompt `Verdict: pass`, не missing | `:4551-4583` status succeeded, phase closing, aggregate pass, prompt `Verdict: pass`, `### 1. card-one`, no `Verdict evidence is missing` | подтверждено |
| Фикстура 3: close-report pass + model, без missing/unknown | `:4585-4589` строка `| 1 | card-one | pass |`, `test/model#high`, no `missing|unknown` | подтверждено |
| Фикстура 3: aggregate по legacy-id `verify-card-one`; run.md одна таблица + `Closed at:` | `:4575-4577`, `:4591-4594` | подтверждено |
| Фикстура 4: non-git crafted `plan_review`, failed до fan-out-сессий, `-node-` 0 | `:4597-4657`; копия без `.git`, SPEC/PLAN/plan.json есть, legacy slot удалён, status failed, fanout undefined, node-calls 0 | подтверждено |
| `npm test` / `typecheck` зелёные | команды 4–5 | подтверждено |
| Live/paid не заявляется как evidence | не запускалось, в тестах только FakeExecutor | подтверждено |

## Аудит SPEC §4.4 / §8.2 (каждая строка)

| Строка §4.4 | Отдельный тест | Итог |
|---|---|---|
| все `pass` → `pass/none`, `findings=[]` | `fanout.test.ts:154` (decision), `:517` (parseVerdict/all rows), `stack.test.ts:4551` (integration) | есть |
| любой `blocked` → `blocked`, precedence §4.5 | `fanout.test.ts:166`, `:174`, `:272`, `:312`; integration `stack.test.ts:2839`, `:3874` | есть |
| любой `changes_requested` (нет blocked) → `changes_requested` | `fanout.test.ts:185`; integration `stack.test.ts:3912` | есть |
| любой узел `failed` → фаза `failed` | `fanout.test.ts:197`, `:202`, `:210`; integration `stack.test.ts:2940`, `:4135` | есть |
| неполное покрытие (`area`) → `blocked(environment)` | `fanout.test.ts:218`, `:235`, `:261`; angle `:335`, `:349` | есть |
| `[pass, blocked(environment)]` → `blocked` | `fanout.test.ts:218`; integration `stack.test.ts:4505` | есть |
| aggregate проходит `parseVerdict` | `fanout.test.ts:517` (все строки), `:512`, `:638`; integration `stack.test.ts:4449`, `:4538` | есть |

Замечание по форме: `:517` — один табличный тест на все строки, а не отдельный
`parseVerdict`-вызов внутри каждого отдельного decision-теста. Строки при этом
имеют отдельные невакуумные decision-тесты, а `parseVerdict` покрыт табличным
тестом и интеграционными фикстурами. Считаю покрытие §4.4 достаточным, кроме
critical-severity дефекта выше.

## Регрессии и границы

- Числа дельт: `fanout` pattern 50 = 46 (C8) + 4; stack 124 = 120 + 4;
  suite 1273 = 1269 + 4. Совпадает с C8-отчётом.
- `stack.test.ts` numstat сейчас `2069/1`; C8-отчёт фиксировал `+1726`.
  Дельта C9 = +343 строки, все — новый `describe` в конце файла
  (`:4321-4659`) + импорты `parseVerdict`/`stackExitCode`. Существующие
  ожидания не правились: в диффе только импорты и один непрерывный вставочный
  hunk после `:2590`.
- Код C9 не менял: mtimes `fanout.ts`/`stack.ts`/`cli.ts`/`pipeline.ts` —
  19:09–19:10, `stack.test.ts` — 19:29, `PLAN.md` — 19:30; `fanout.ts` 803
  строки (как в C8). C8-отчёт создан 19:25, то есть код не трогали после
  верификации C8.
- `.only`/`.skip`/`console.log`/`debugger` в `stack.test.ts` не найдены.
- `config.test.ts` 21/21, `cli-stack.test.ts` 10/10, `card-stack.test.ts`
  82/82 — без регрессий.
- `git diff --name-only` показывает также изменения C1–C8 (`config.ts`,
  `config.test.ts`, `cli.ts`, `pipeline.ts`, `stack.ts`), потому что между
  карточками нет коммитов. C9-скоуп установлен по дельте numstat, mtimes и
  расположению вставки, а не по чистому git-диффу.

## Что не удалось проверить и почему

- Точный per-card git-diff C9: в репозитории нет коммита-базы между C8 и C9;
  проверял по C8-отчёту (46/120/1269, `+1726`), текущему numstat (`2069/1`)
  и mtimes.
- Live/paid smoke: по SPEC §8.5 и ограничению пользователя не запускался и
  как evidence не заявляется.

## Переход к C10

Нельзя: сначала исправить critical-severity в фикстуре 1 (или явно
согласовать снятие требования), затем перепрогнать 5 команд и обновить
Status C9.

---

## Повторная верификация C9 (rework=1, 2026-12-10)

### VERDICT: pass

Defect class: none

Дефект прошлого fail снят. Helper `review()` получил optional-параметр
`severity` с дефолтом `"major"`; фикстура 1 узел 1 возвращает finding с
`severity:"critical"`; ассерт проверяет critical-находку в aggregate и
сверяется с распарсенным verdict через `parseVerdict`. Код C9 не менялся,
регрессий нет. Все 5 команд зелёные, числа совпадают с заявкой implementer'а.

### Команды (прогнаны лично, 2026-12-10)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test --test-name-pattern "fanout DoD" src/__tests__/v2/stack.test.ts` | 0 | tests 4, pass 4, fail 0, suites 1 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 50, pass 50, fail 0, suites 3 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 124, pass 124, fail 0, suites 14 |
| 4 | `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок |
| 5 | `npm test` | 0 | tests 1273, pass 1273, fail 0, suites 171 |

Дополнительно: `config.test.ts` 21/21, `cli-stack.test.ts` 10/10,
`card-stack.test.ts` 82/82 — все exit 0.

### Evidence снятия дефекта

1. Helper `review()` — optional severity с прежним дефолтом (`stack.test.ts:170`):
   ```ts
   severity: "critical" | "major" | "minor" | "info" = "major",
   ```
   Тело использует `severity,` (стр. 181) вместо прежнего жёсткого
   `severity: "major",`. Diff: `- severity: "major",` → `+ severity,`,
   добавлена строка параметра с `= "major"`. Дефолт сохранён.

2. Единственный вызов с 4-м аргументом — фикстура 1, узел 1 (`stack.test.ts:4403`):
   ```ts
   return ok(input, review("changes_requested", "Critical regression outside focus in alpha", "code", "critical"));
   ```
   Остальные `review(...)` вызываются с ≤3 аргументами (grep по всему файлу:
   только `:4403` содержит `"critical"`), значит severity у них по-прежнему
   `"major"` — поведение остальных тестов не изменилось.

3. Ассерт по aggregate (`stack.test.ts:4439-4444`):
   ```ts
   assert.ok(
     aggregate.verdict.findings.some(
       (finding) => finding.severity === "critical" && /outside focus/.test(finding.problem),
     ),
     "the outside-focus critical finding is missing from the aggregate",
   );
   ```
   Ассерт не вакуумный: при `severity:"major"` `.some()` вернёт false и
   `assert.ok` упадёт.

4. Critical проверяется на распарсенном verdict (`stack.test.ts:4452`):
   ```ts
   assert.deepEqual(parseVerdict(slot.text), aggregate.verdict);
   ```
   `aggregate.verdict` — распарсенная структура `Verdict` с `findings[]`
   (`fanout.ts:85`); `parseVerdict` текста legacy-слота `plan-review`
   deepEquals ей, то есть critical-finding присутствует и в распарсенном
   aggregate, а не только в тексте `problem`. End-to-end сохранение severity
   доказывает сам прошедший DoD-тест (узел 1 critical → aggregate contains
   critical), merge в `fanout.ts` не менялся.

### Карта DoD §8.5 / C9 ↔ evidence (fixtures 2–4 перепроверены)

| Пункт | Тест / ассерты | Итог |
|---|---|---|
| Фикстура 1: 3 карточки, `review.n=3`, `partition=area` | `:4419`, `manifest.pool [alpha,beta,gamma]`, `n=3`, `partition=area`, focus по одной карточке | подтверждено |
| Фикстура 1: 3 валидных вердикта, aggregate `blocked(environment)` | `:4400-4405` pass / changes_requested(code,critical) / blocked(environment); `:4437-4438` | подтверждено |
| Фикстура 1: aggregate проходит `parseVerdict` | `:4452` deepEqual | подтверждено |
| Фикстура 1: fingerprint/hash до == после | `:4455-4457` | подтверждено |
| Фикстура 1: cost/model/sessionID у каждого узла | `:4460-4468` cost 0.001, costKnown true, `test/model#high`, `ses-<stepId>` | подтверждено |
| Фикстура 1: ровно 3 сессии, aggregate 0 сессий | `:4459-4470` 3 node-слота, `plan-review` не вызывался; `:4449-4450` sessionID `""`, cost 0 | подтверждено |
| Фикстура 1: critical finding вне focus доходит до aggregate | `:4403` helper → `severity:"critical"`; `:4439-4444` `.some(severity==="critical" && /outside focus/)`; `:4452` parseVerdict deepEqual | **подтверждено** |
| Фикстура 1: детерминизм при разном порядке завершения | `:4420-4421` sleep-порядки `[0,10,20]`/`[20,0,10]`; `:4473-4476` равный `aggregateHash` | подтверждено |
| Фикстура 2: `verify.n=3`, 4 угла, непустые наборы, полное покрытие | `:4508-4535` 3 node, focus непустые, union == `defaultAngles` | подтверждено |
| Фикстура 2: `[pass, blocked(environment)]` → `blocked`, exit 2, без apply/close | `:4495` index1 blocked; `:4514-4519` blocked, `stackExitCode` 2, apply undefined, close/apply не вызывались | подтверждено |
| Фикстура 2: aggregate `parseVerdict`, 3 сессии, 4-й нет | `:4537-4545` 3 node, 3 input, `verify-card-one` не вызывался; `:4541` parseVerdict | подтверждено |
| Фикстура 2: детерминизм перестановок | `:4509-4510`, `:4548-4551` равный `aggregateHash` | подтверждено |
| Фикстура 3: verify pass → closing, close-prompt `Verdict: pass`, не missing | `:4554-4597` status succeeded, phase closing, aggregate pass, prompt `Verdict: pass`, `### 1. card-one`, no `Verdict evidence is missing` | подтверждено |
| Фикстура 3: close-report pass + model, без missing/unknown | `:4588-4592` строка `| 1 | card-one | pass |`, `test/model#high`, no `missing|unknown` | подтверждено |
| Фикстура 3: aggregate по legacy-id `verify-card-one`; run.md одна таблица + `Closed at:` | `:4578-4580`, `:4594-4597` | подтверждено |
| Фикстура 4: non-git crafted `plan_review`, failed до fan-out-сессий, `-node-` 0 | `:4600-4661`; копия без `.git`, SPEC/PLAN/plan.json есть, legacy slot удалён, status failed, fanout undefined, node-calls 0 | подтверждено |
| `npm test` / `typecheck` зелёные | команды 4–5 | подтверждено |
| Live/paid не заявляется как evidence | не запускалось, только FakeExecutor | подтверждено |

### Регрессии и границы rework

- Числа совпадают с заявкой и прошлым отчётом: DoD 4, fanout pattern 50,
  stack 124, suite 1273; плюс config 21 / cli-stack 10 / card-stack 82 — зелёные.
- Дельта rework: `git diff --numstat` `stack.test.ts` был `2069/1`, стал
  `2073/2` → ровно +4/-1 строки (helper severity param + `severity,` замена +
  critical-аргумент фикстуры + строка ассерта). Существующие ожидания не
  правились: изменены только 4 точки внутри нового `describe`/helper'а.
- Код не трогали: mtimes `fanout.ts` 19:09:44, `stack.ts` 19:09:56,
  `pipeline.ts` 19:09:49, `cli.ts` 19:10:13 — все ДО rework; `stack.test.ts`
  19:40:10, `PLAN.md` 19:41:17 — после. `fanout.ts` 803 строки (как в C8).
  Merge/precedence severity не теряет: DoD-тест проходит end-to-end
  (critical-узел → critical в aggregate).
- `.only`/`.skip`/`console.log`/`debugger`/`TODO`/`FIXME` в `stack.test.ts`
  — не найдены (grep NONE).
- Реально изменённые после rework файлы: `src/__tests__/v2/stack.test.ts`,
  `PLAN.md` (отметка C9). Прочие tracked-изменения — C1–C8, не rework.

### Что не удалось проверить и почему

- Точный per-card git-diff rework: в репозитории по-прежнему нет коммита-базы
  между проходами; скоуп установлен по numstat (2073/2 против 2069/1),
  mtimes и расположению правок.
- Live/paid smoke: по SPEC §8.5 и ограничению пользователя не запускался и
  как evidence не заявляется.

### Переход к C10

Можно. Дефект C9 снят, acceptance (critical вне focus → aggregate) доказан,
регрессий нет, `Defect class: none`. S9 stop не применяется.
