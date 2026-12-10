# Code verification — C6 stack-fanout-verify

Дата: 2026-12-10
Объект: `PLAN.md` C6 (заявлен `Status: done`), `SPEC.md` §4.3/4.6/4.8–4.12, §2 S1/S5, §8.2–8.4.
Режим: verify-only, код/PLAN/SPEC не менялись.

## VERDICT: fail

Defect class: code

Причина (единственная): отсутствует обязательный тест из C6 «Как» п.4 —
`verify` fanout `changes_requested(code)` при исчерпанном `cardRework` →
`blocked` → resume 0 сессий (PLAN R9, SPEC §4.8/§8.4). Ветка поведения
реализована (`src/v2/stack.ts:1694-1696`, `keepBlocked`), но ни один тест её не
исполняет; ближайший тест (`stack.test.ts:1109`) — это n=1-ветка, не fan-out.
Severity: [Minor]; поведенческого бага не найдено, требуется добавить тест.

## Команды (запущены лично)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test --test-name-pattern "verifying fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 11, pass 11, fail 0, suites 1 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 32, pass 32, fail 0, suites 2 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 106, pass 106, fail 0, suites 13 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | без вывода (0 ошибок) |
| 5 | `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`) | 0 | tests 1247, pass 1247, fail 0, suites 168 |
| + | `--test-name-pattern "fanout" src/__tests__/v2/config.test.ts` | 0 | tests 1, pass 1 |
| + | `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` | 0 | tests 10, pass 10 (в т.ч. `stackExitCode(blocked) === 2`) |

Хвосты: команда 1 — все 11 имён `✔` включая `runs exactly n verifier sessions…`,
`blocks when cardPlanRework is exhausted…`; команда 2 — `ℹ pass 32 / fail 0`;
команда 3 — `ℹ pass 106 / fail 0`; команда 5 — `ℹ pass 1247 / fail 0`.
Примечание: в прогоне №3 служебный `grep -c '^✖|not ok'` вернул 0 совпадений
(exit 1 grep), это не провал тестов — сам node-процесс вернул exit 0.

## Карта C6/SPEC ↔ код ↔ evidence

| Пункт C6 / SPEC | Код | Тест / evidence |
|---|---|---|
| `verify.n>1`, только `partition:"angle"` | config.ts:255-261 (не-angle → ошибка C1); stack.ts:1416,1442-1448 | npm test (config 1/1 по pattern); stack.test.ts:3352 |
| Узел: весь diff + gate evidence + свой focus | stack.ts:1456-1465 (`buildStackVerifierPrompt` c diff/gate), 1475-1480 (`fanoutNodePrompt`) | 3352: `## Focus`, `## Gate evidence`, `outside focus` на каждом узле |
| step id P3 `verify-<card>-g<gen>-node-<i>` | stack.ts:1543 | 3352 (g1-node-0..2), 3439 (g2-node-0..2) |
| Агент `verifier`, `stackPermissions("verifier")` | stack.ts:1411-1412,1479 | 3352: deny edit/shell/subagent |
| Ровно N сессий, 4-й (aggregate) нет | stack.ts:1552-1565,1810-1907 | 3352: три node-id, `verify-card-one` не вызывался |
| Манифест `verifying` + `card` | stack.ts:1533-1550 | 3352: `summary.card === "card-one"`; blocked-тесты проверяют `fanout` |
| Артефакты `fanout-verifying-<card>.json|.md` | stack.ts:2132-2197 | 3352: оба файла существуют |
| Legacy `card-NN-<id>-verification.md` / `-diff.md` | stack.ts:2079-2087, 3038-3045 | 3352: файлы есть, verdict pass в verification |
| Aggregate legacy-id `verify-<card>`, `attempt=generation`, `priorCost:0`, `priorCostKnown:true`, `sessionID:""`, `cost:0`, `writeStepArtifact` | stack.ts:1994-1996,2042-2072 | 3352 (`sessionID`, `cost`, `attempt`, verdict), 3439 (`attempt===2`) |
| Lookup `acceptedCardsEvidence`/`writeCloseReport` не менялись, находят aggregate | stack.ts:1130-1155 (не менялись) | 3352: `close-report.md` содержит `card-one | pass` |
| `verifiedPlanHash` после aggregate | stack.ts:1660 (blocked), 1703/1733 (rework/pass сбрасывают, как n=1) | инспекция кода; отдельного assert нет |
| generation +1, старый манифест/вердикты не переиспользуются | stack.ts:1532,1616,1631,1688,1711,1741 | 3439/3481: g1→g2, aggregate `attempt 2`, `lastFanout.length === 1`, `fanoutGeneration===2` |
| Routing `pass` → следующая карточка/`closing` | stack.ts:1724-1746 | 3352 (одна карточка → closing → close-report) |
| `changes+code` → один card rework | stack.ts:1694-1721 | 3439: implement 2 раза, g2 pass |
| `changes+code` повтор → `blocked` | stack.ts:1694-1696 | **нет теста (дефект)** |
| `changes+plan` → `replanning`, повтор → blocked | stack.ts:1675-1692 | 3481 (gen2 pass), 3582 (исчерпан `cardPlanRework` → blocked → resume 0 сессий — minor #3) |
| `changes+spec|environment` → blocked | stack.ts:1672-1674 | 3519: spec → blocked, `lastFanout` undefined, resume 0 сессий |
| `blocked` → `finish("blocked")`, apply/merge нет | stack.ts:1666-1667,2280-2286 | 3401: blocked, `apply===undefined`, close не звался; cli-stack: blocked→exit 2 |
| `failed` узла → phase failed, resume | stack.ts:1866-1881,1958-1960 | 3553: status failed, phase verifying, manifest running, 2 succeeded + 1 failed |
| R9: routing до очистки; blocked сохраняет манифест, сводку не пишет; resume без сессий | stack.ts:1647-1664, 1751-1762 | 3401, 3519, 3582: `fanout.status==="aggregated"`, `lastFanout===undefined`, resume calls `[]` |
| P11 mixed `n>1→n=1` → `invalid_input`, 0 сессий | stack.ts:3050-3060 | 3620 (ручная мутация checkpoint на verifying) |
| P10 mixed `n=1→n>1` → `invalid_input`, 0 сессий | stack.ts:1505-1516 | 3646: legacy `verify-card-one` без сводки |
| Pre-wave `agentBudgetError` для verifier (maxCost исчерпан/unknown) | stack.ts:1770-1784 | 3674: оба случая, resume calls `[]`, status failed |
| M7 prompt: verifier prompt + `## Focus` + critical вне focus | stack.ts:1321-1359, 707-717 | 3352: regex `## Focus`, `outside focus` |
| n=1-ветка verify не тронута | stack.ts:3081-3216; в git diff нет удалений в этом регионе | 3722 (legacy id, нет артефактов fan-out), существующие тесты зелёные |
| Переиспользование C5-механики (без нового слоя) | stack.ts:1402-2012 — одна `runFanoutPhase`, вызовы 2583 и 3062; `commitFanoutAggregate`, `writeFanoutArtifacts` общие | 5/11 C6-тестов + 106 stack |

## Ранняя проверка манифеста (R2)

Для verify выполняется внутри `runFanoutPhase` (stack.ts:1482-1516), которая
вызывается при `activeManifest !== undefined || verifyN > 1` (3061) — то есть до
n=1-ветки. При активном манифесте и `verify.n=1` срабатывает
`manifest.n !== effectiveN` → `invalid_input` до сессий (тот же shared-код, что
покрыт C5-тестом для `review.n=1`, stack.test.ts:3148). Отдельного
verify-специфичного теста нет, но ветка одна и та же.

## Правка хелпера `baseBehavior`

`baseBehavior` — новый локальный хелпер блока `runStack verifying fanout`
(stack.test.ts:3337-3350), используется 4 тестами. Условие
`id === "verify-card-one" || id.startsWith("verify-card-one-g")` — одна строка,
покрывает и n=1 (3722, 3646), и fan-out. В диффе тестов удалена ровно одна
строка (импорт `loadRunState/runDirFor`, заменён расширенным импортом); ни одно
существующее ожидание не изменено. Два других похожих места — inline-лямбды
n>1-тестов (plan review), им правка не нужна. Ослабления ожиданий нет:
`baseBehavior` — дефолтное поведение, все ключевые свойства проверяются явными
assert'ами.

## Регрессии

- 21 C5-тест + 11 C6 = 32/32 по pattern; 106/106 stack; 1247/1247 suite; config
  pattern 1/1; cli-stack 10/10.
- Единственная удалённая строка в `stack.ts` — `assertStackState(resume.stack)`
  → `assertStackState(resume.stack, resume.steps)` (C5, R4); в verify-ветке
  удалений нет.
- Контракты n=1: старый step id, старые артефакты, старый resume — без правок,
  тесты 3722 и существующий блок зелёные.
- Деградация: `fingerprint === undefined` → `failed` до сессий (1525-1531);
  unknown cost при `--max-cost` → `failed` (1913-1924); исключений для
  `blocked(environment)` нет.
- Скрытое состояние: писатель `run.json` один (`runFanoutPhase` через
  `persistRunState`); aggregate не попадает в `agentUsage`/`totalCost`
  (`commitFanoutAggregate` не зовёт `recordAgentUsage`).
- Отладочный мусор: в добавленных строках `stack.ts` нет `console.*`, TODO,
  `@ts-ignore`, пустых `catch`; в тестах нет `.only/.skip`.

## Реально изменённые файлы (working tree)

- `src/v2/stack.ts` (+1005/−2), `src/__tests__/v2/stack.test.ts` (+1147/−1) — C6.
- `src/v2/config.ts` (+176), `src/__tests__/v2/config.test.ts` (+180/−1) — C1
  (mtime 16:58/16:59, раньше C6-правок 18:15/18:20; содержимое — парсинг
  fan-out конфига).
- `PLAN.md` — отметка C6 (untracked, mtime 18:21).
- `SPEC.md`, `src/v2/fanout.ts`, `src/__tests__/v2/fanout.test.ts` — untracked
  артефакты предыдущих карточек; `fanout.ts` = 647 строк, mtime 17:40 (старше
  C6), в C6 не менялся.
- `src/v2/pipeline.ts`, `src/v2/cli.ts`, `package.json` — без изменений
  (git status clean, mtime 2026-12-02/12-09/11-22).

## Отнесение `run.md` к C8 — корректно

`writeRunSummary` живёт в `pipeline.ts:340` (C8-файл), рендер — C8
(`renderFanoutRunSummary` в `fanout.ts`). C6 не может проверить `run.md` без
C8-кода; C8-карточка явно содержит тест «plan_review-сводка + последняя
verify-сводка после rework» и dedupe `(phase, card)`. C6 проверил свою часть:
`lastFanout` заменяется по `(phase, card)`, generation 2, ровно одна сводка
(тесты 3439/3481). Замечание к формулировке C6 «Как» п.4: пункт про `run.md`
следовало явно отнести к C8 сразу; фактическое отнесение не создаёт дыры.

## Не удалось проверить / ограничения

1. **Поведение ветки `cardRework === 1` в fanout verify** — нет теста
   (причина fail). Код прочитан (1694-1696), выглядит корректно, но это
   [ГИПОТЕЗА] без прогона.
2. **Прямой CLI exit 2 для blocked(environment) в verify-fanout** — проверен
   только unit `stackExitCode(blocked)==2` (cli-stack.test.ts:56-62); e2e этого
   сценария — C8/C9.
3. **`fanout.ts` «не менялся»** — git-базы нет (untracked), доказательство
   косвенное: 647 строк, mtime старше C6, 32 fanout-теста зелёные.
4. `assertFanoutNodeSlots` пропускает проверку при пустом `steps` — C5-код вне
   scope C6, не влияет на вердикт (при активном манифесте слоты есть).

## Мелочи (не дефекты)

- `fanoutNodePrompt` (stack.ts:1346-1349): ветки `angle`/`area` для `outside`
  дают идентичную строку — мёртвое условие, косметика.
- Для verify `partition:"area"` не отсекается в `stack.ts` defense-in-depth;
  PLAN это осознанно оставляет C1-валидации (`deus.json` — единственный вход).

## Можно ли переходить к C7

Нет — сначала добавить недостающий тест C6 (исчерпан `cardRework` в fanout
verify → `blocked` → resume 0 сессий); после зелёного прогона C7 можно начинать.

---

## Повторная верификация C6 (rework=1, 2026-12-10)

Режим: verify-only; код, `PLAN.md`, `SPEC.md` не менялись. Предыдущий fail и
карта DoD выше сохранены как история.

### VERDICT: pass

Defect class: none

Дефект снят: добавлен тест, который исполняет fan-out-ветку `stack.ts:1694-1696`
(`cardRework === 1` → `keepBlocked`) для `changes_requested(code)`. Регрессий
не выявлено. Бюджет S9 не исчерпан (fail был один, повторный — pass).

### Команды (запущены лично, после rework)

| # | Команда | Exit | Ключевое число |
|---|---|---|---|
| 1 | `node --import tsx --test --test-name-pattern "verifying fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 12, pass 12, fail 0, suites 1 |
| 2 | `node --import tsx --test --test-name-pattern "fanout" src/__tests__/v2/stack.test.ts` | 0 | tests 33, pass 33, fail 0, suites 2 |
| 3 | `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | tests 107, pass 107, fail 0, suites 13 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | без вывода (0 ошибок) |
| 5 | `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`) | 0 | tests 1248, pass 1248, fail 0, suites 168 |
| + | `--test-name-pattern "fanout" src/__tests__/v2/config.test.ts` | 0 | tests 1, pass 1 |
| + | `node --import tsx --test src/__tests__/v2/cli-stack.test.ts` | 0 | tests 10, pass 10 |

Хвосты: №1 — `✔ blocks a repeated changes_requested(code) once cardRework is
exhausted and resumes without sessions (160.1ms)` в списке 12 `✔`,
`ℹ pass 12 / fail 0`; №2 — `ℹ pass 33 / fail 0`; №3 — `ℹ pass 107 / fail 0`;
№4 — пустой вывод, exit 0; №5 — `ℹ pass 1248 / fail 0`.

### Evidence снятия дефекта

Тест `src/__tests__/v2/stack.test.ts:3481-3530`, блок
`runStack verifying fanout` (describe с 3286; тест попадает под pattern
`"verifying fanout"` — виден в прогоне №1). Сценарий:

- gen1: все `verify-card-one-g*` → `changes_requested("Still misses…", "code")`;
- routing gen1: `stack.cardRework === 1` (только после первого rework
  `stack.ts:1702`) → `implement-card-one` вызывается второй раз (`implementCalls=2`);
- gen2: повторный `changes_requested(code)` → routing `stack.ts:1694-1696` →
  `keepBlocked("card rework limit reached…")`.

Ассерты (строки 3501-3529): `status === "blocked"`, error
`/card rework limit reached/`, `implementCalls === 2`, node-id ровно
`g1-node-0..2` + `g2-node-0..2`, манифест `fanout.status === "aggregated"`,
`fanout.generation === 2`, `aggregate.verdict.verdict === "changes_requested"`,
`defect === "code"`, `lastFanout.length === 1` и `lastFanout[0].generation === 1`
(R9 — сводка на blocked не пишется), `close` не вызывался, `apply === undefined`;
resume → тот же `blocked` и `resumeExecutor.calls === []`.

Цитата кода ветки (не менялась, `src/v2/stack.ts:1694-1696`):

```ts
      if (stack.cardRework === 1) {
        return keepBlocked(`card rework limit reached\n\n${formatVerdict(verdict)}`);
      }
```

`keepBlocked` (stack.ts:1655-1665) сохраняет `fanout: current` (aggregated),
`fanoutGeneration: current.generation`, не пишет сводку —
ровно SPEC §4.8 («повторный → blocked»), §8.4 («Повторный plan/card rework
после aggregate → blocked»), R9/OQ3 (resume blocked без сессий).

### Регрессии и состояние

- 12 = 11 прежних C6 + 1 новый; 33 = 21 C5 + 12 C6; stack 107; config pattern
  1/1; cli-stack 10/10; полный suite 1248/1248; typecheck 0.
- `stack.ts` после временной мутации восстановлен: `grep "if (false"` — none,
  ветка 1694-1696 цела, `git diff --numstat` = `1005 2` — совпадает с
  дореворковым значением из прошлого отчёта (+1005/−2); в диффе только две
  прежние deletions (`assertStackState`). mtime 18:33 — след mutation/revert,
  содержимое идентично.
- `git diff --numstat`: `config.test.ts 180/1` (mtime 16:59), `stack.test.ts
  1198/1` (mtime 18:31, +51 строка = ровно новый тест + пустая строка),
  `config.ts 176/0` (mtime 16:58), `stack.ts 1005/2` (mtime 18:33). После
  rework менялись только `src/__tests__/v2/stack.test.ts` и `PLAN.md`
  (mtime 18:34).
- `pipeline.ts` (12-02), `cli.ts` (12-09), `package.json` (11-22) — git clean,
  mtime прежние. `fanout.ts` 647 строк, mtime 17:40 (старше rework).
- Мусора нет: в `stack.ts` и `stack.test.ts` нет `console.log`, `@ts-ignore`,
  `TODO`, `.only`/`.skip`.
- Отметка C6 в PLAN.md: `Status: done (2026-12-10) — verify-fanout tests 12/12,
  fanout pattern 33/33, stack tests 107/107, typecheck 0, npm test 1248/1248` —
  соответствует фактическим прогонам.
- Один писатель состояния сохранён (`keepBlocked` → `persistRunState`); новых
  флагов/слоёв rework не добавил.

### Ограничения

1. Доказательство исполнения ветки — по манифесту (generation 2, aggregated),
   node-id g1/g2 и уникальному fan-out маршруту; мутация не запускалась
   (verify-only, код не трогался).
2. CLI exit 2 e2e для этого blocked — по-прежнему C8/C9 (unit
   `stackExitCode(blocked) === 2` в cli-stack зелёный).

### Можно ли переходить к C7

Да — дефект снят, C6 подтверждён на 5 проверках; можно начинать C7.
