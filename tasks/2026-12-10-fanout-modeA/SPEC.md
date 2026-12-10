# SPEC: fan-out режим A — read-only `plan_review`/`verify` ×N

> Task: 2026-12-10-fanout-a
> Status: active — confirmed (2026-12-10, пользователь подтвердил как есть)
> Дата: 2026-12-10
> Проект: deus V2 runner (`src/v2`)
> Источник задачи: [`DESIGN-FANOUT.md`](DESIGN-FANOUT.md) §5, §9, §10, §11,
> §13.1, §14. Режим A, только он; B/C1/C2 не входят.
> Базовая линия: HEAD `0362061` (`docs(index): refresh tasks table …`),
> `git status --short` пуст.
> Канон поведения: [`src/v2/README.md`](src/v2/README.md),
> [`SYSTEM_INVARIANTS.md`](SYSTEM_INVARIANTS.md),
> [`AGENTS.md`](AGENTS.md).
> Это SPEC, а не PLAN: карточки реализации, порядок работ и конкретные
> сигнатуры здесь не задаются. Каждый факт о коде ниже помечен
> `ПОДТВЕРЖДЕНО` и прочитан в указанном месте; проектные решения помечены
> `РЕШЕНИЕ SPEC`.

## 1. Проблема

Сейчас `stack` проверяет план и результат одной сессией reviewer/verifier:

- `plan_review` делает один `reviewer`-шаг и один `parseVerdict`;
- `verify-<card>` делает один `verifier`-шаг и один `parseVerdict`.

Одна модель даёт одну выборку суждений. При этом стек уже умеет ровно то,
что нужно для fan-out: strict verdict, read-only overlay, hash guard,
checkpoint по шагам и `attempt-N`-артефакты. Не хватает только:

1. N независимых read-only сессий над одним артефактом;
2. детерминированного **кодового** fan-in, который сводит N вердиктов в один
   валидный `Verdict` и не может отдать `pass` при дырке в покрытии;
3. честного бюджета/стоимости по каждому узлу и resume, который не повторяет
   уже оплаченные успешные узлы.

Без этого параллельное ревью либо останется ручным, либо появится
«синтез-агент», который принимает решение вместо кода и ломает
воспроизводимость.

## 2. Пользователи и сценарии

### S1. `verify` ×N по углам (основной)

Пользователь включает в `deus.json`:

```jsonc
{
  "fanout": {
    "verify": { "n": 3, "partition": "angle", "angles": ["spec", "regressions", "state", "security"] }
  }
}
```

Триггер: stack доходит до `verifying` карточки.
Действие: runner запускает 3 read-only verifier-сессии, каждая получает весь
diff, gate evidence и свой набор углов (при `seed=0` — например,
`[spec, regressions]`, `[state]`, `[security]`).
Результат: aggregate проходит `parseVerdict`; `pass` — только если все узлы
`pass` и покрытие полное; любой `blocked` — run останавливается по C12;
`changes_requested` маршрутизируется по `defect` существующим правилом
verify.

### S2. `plan_review` ×N по карточкам плана

Пользователь включает:

```jsonc
{
  "fanout": {
    "review": { "n": 3, "partition": "area", "seed": 0 }
  }
}
```

Триггер: план принят, stack входит в `plan_review`.
Действие: 3 reviewer-сессии, каждая видит весь `PLAN.md`, но фокусируется на
своём непрерывном диапазоне карточек.
Результат: aggregate; `pass` переводит в `implementing`; `changes_requested`
один раз возвращает в planning; `blocked` останавливает run.

### S3. `n=1` / конфига нет (совместимость)

Триггер: `fanout` отсутствует или `review.n`/`verify.n` равен 1.
Действие: работает текущий одиночный reviewer/verifier.
Результат: поведение, артефакты, checkpoint, стоимость и exit codes не
меняются. Fan-out-манифест не создаётся.

### S4. Partial fail и resume

Триггер: один узел вернул невалидный JSON/таймаут, остальные — валидные
вердикты.
Действие: узел `failed`, фаза `failed`; успешные узлы остаются в checkpoint.
Результат: `--resume` повторяет только `failed`/`interrupted` узлы, успешные
не оплачивает снова; после успеха aggregate пересчитывается детерминированно.

### S5. `blocked(environment)` и неполное покрытие

Триггер: в `area`-режиме один узел вернул `blocked(environment)` (не смог
проверить свою область) или покрытие неполное.
Действие: aggregate — `blocked(environment)` с evidence о непокрытой области.
Результат: run `blocked`, exit 2, apply/merge не запускаются. Исключения
«environment с независимым evidence не блокирует» нет — это другой стек.

### S6. Ошибка конфигурации

Триггер: `n=0`/`n=6`, `verify.partition=area`, `seed=-1`, `n` больше размера
пула, неизвестный ключ `fanout`.
Действие: ошибка до первой сессии. Для ошибок, известных из конфига
(диапазон `n`, `partition`, `seed`, `angles`, ключи), — до любой сессии run.
Для `n > числа карточек` в `review.area` размер пула известен только после
planning: ошибка — до первой fan-out-сессии (discover/planning уже могли
отработать).
Результат: ни одной fan-out-сессии; понятная ошибка `invalid_input` (exit 1).

## 3. Текущее состояние (ПОДТВЕРЖДЕНО кодом)

| Кирпич | Где | Что реально есть |
|---|---|---|
| Stack-фазы `plan_review`/`verify` | `src/v2/stack.ts:1628-1710`, `:2052-2212` | Один reviewer/verifier-шаг на фазу; `pass`/`changes_requested`/`blocked` обрабатываются существующим routing. |
| Strict verdict | `src/v2/verdict.ts:83-138` | Один JSON-объект; `pass` без findings; `changes_requested` ≥1 finding; `blocked` finding или evidence; `blocked` не может нести `plan`. |
| `parseVerdict` в stack | `src/v2/stack.ts:1658`, `:2006`, `:2112` | Verdict парсится только в этих местах (плюс card-stack). |
| `parseVerdict` в card-stack | `src/v2/card-stack.ts:1275`, `:1892`, `:2143` | Тот же контракт в mini-stack. |
| Read-only overlay | `src/v2/roles.ts:40-42`, `src/v2/pipelines.ts:3-7` | `stackPermissions("reviewer"\|"verifier")` → `READ_ONLY_RULES`: `edit * deny`, `shell * deny`, `subagent * deny`, `read` разрешён. |
| `executeStackStep` | `src/v2/stack.ts:1143-1257` | Проверяет per-agent budget и `--max-cost` до сессии, пишет `attempt`, `priorCost`, `costKnown`, step artifact и `run.json` после сессии. |
| Стартовый preflight | `src/v2/stack.ts:1261-1282` | `preflightCostCap` по моделям discover/planner/reviewer/implement/local/verify до первой сессии. |
| Hash guard | `src/v2/stack.ts:841-921` | `readApprovedSpec`/`readCheckedPlan` проверяют SHA-256 `SPEC.md`, `PLAN.md` и соответствие `plan.json`; `assertStackDocumentsUnchanged` — общая проверка. |
| Fingerprint | `src/v2/stack-card.ts:26-67` | `stackFingerprint` хеширует HEAD/status/tracked diff/untracked contents, исключая `.deus`, `SPEC.md`, `PLAN.md`, `plan.json`. |
| Swarm fingerprint | `src/v2/swarm.ts:522`, `:706`; `src/v2/gitflow.ts:387-408` | `gitFingerprint` до/после read-only run; изменение делает результат `failed`. |
| Swarm-узлы | `src/v2/swarm.ts:589-624` | **Последовательные** read-only узлы: один `executor.run` за итерацию, `READ_ONLY_RULES`. |
| `StackPlan` | `src/v2/stack-plan.ts:23-40`, `:75-141` | `goal` + 1–8 карточек; поля `id/title/why/what/how/dependsOn/degradation/checks/rollback/kind?`; **нет** `acceptance`/`risks`/`workspace`. |
| Team-параллель | `src/v2/team.ts:84-85`, `:1033`, `:1141` | `DEFAULT_MAX_PARALLEL=3`, `MAX_PARALLEL=8`, serial `mergeLock`; это parallel **writers** в разных worktree, не режим A. |
| Pipeline | `src/v2/pipeline.ts:780` | Последовательный цикл по шагам; DAG/join нет. |
| Config | `src/v2/config.ts:17-37`, `:196-233` | `deus.json` знает `swarm`, `stepModels`, `pipelineAgents`, но **не знает** `fanout`. |
| Workspace | `src/v2/workspace.ts:38-72` | `workspace: path` меняет только cwd; границей записи не является. |

**Чего нет (ПОДТВЕРЖДЕНО):** N сессий в одной фазе, кодового fan-in,
`fanout`-конфига, fan-out-checkpoint, агрегата findings/evidence, preflight
N моделей фазы, hash/fingerprint guard вокруг fan-out. Всё это добавляет
режим A.

## 4. Целевое поведение

### 4.1. Config

Добавляется `deus.json.fanout` только с `review` и `verify`:

```jsonc
{
  "fanout": {
    "review": { "n": 1, "partition": "area", "seed": 0 },
    "verify": {
      "n": 1,
      "partition": "angle",
      "angles": ["spec", "regressions", "state", "security"]
    }
  }
}
```

Правила:

- `n` — целое `1..5`, по умолчанию `1`; `n=1` = выкл, поведение не меняется.
  `0`, `6`, `1.5`, строка — ошибка до сессии.
- `review` и `verify` независимы: `n=1` у одной фазы не отключает fan-out
  другой. `n=1` — это отсутствие fan-out именно для этой фазы.
- `review.partition` — `"area"` (по умолчанию) или `"angle"`.
  `verify.partition` — только `"angle"`; `"area"` отклоняется.
- `review.seed`, `verify.seed` — `null` или целое `≥0`, по умолчанию `0`.
  Это **не seed модели**: в API модели он не передаётся. Это сдвиг раскладки
  (см. §4.2). `verify.seed` — минимальное расширение §9 по тому же правилу:
  без него нельзя ротировать назначение углов verify; семантика идентична
  `review.seed`.
- `verify.angles` — непустой массив уникальных непустых строк без переводов
  строки, 1–8 элементов; по умолчанию четыре угла из §9.
- `review.angles` — **РЕШЕНИЕ SPEC:** добавлено опциональное поле, потому что
  §9 разрешает `review.partition="angle"`, но не задаёт пул углов. Оно
  обязательно при `review.n > 1` и `partition="angle"`; при `n=1` не
  требуется. Валидация как у `verify.angles`.
- Для `n > 1` требуется `n <= размер пула` (карточки плана для `area`,
  элементы `angles` для `angle`). Иначе — ошибка до первой fan-out-сессии,
  без тихого уменьшения `n`. Для `area` размер пула известен только после
  planning.
- Неизвестные ключи внутри `fanout`/`review`/`verify` — ошибка. `fanout.plan`
  и `fanout.implement` из §9 в этом SPEC **не принимаются**: B/C1 не входят;
  молча игнорировать их нельзя.
- Конфиг меняется только между фазами. Если в checkpoint есть активный
  fan-out-манифест, а эффективный `n`/`partition`/`seed`/`angles` на resume
  отличаются — `invalid_input` до сессии; манифест авторитетен.
- CLI-флагов для fan-out в A нет: только `deus.json`. Это осознанно
  уменьшает поверхность; `--max-cost`, `--model`, `--timeout` действуют как
  раньше.

### 4.2. Раскладка и `seed` (ответ на §13.1)

**РЕШЕНИЕ SPEC.** Пул — упорядоченный список:

- `plan_review` + `area`: `id` карточек принятого плана в порядке `PLAN.md`;
- `plan_review` + `angle`: `fanout.review.angles`;
- `verify` + `angle`: `fanout.verify.angles`.

Пул циклически сдвигается на `seed mod len(pool)`, затем делится на `n`
непрерывных кусков:

```text
start_i = floor(i * len / n)
end_i   = floor((i + 1) * len / n)
node_i.focus = rotatedPool[start_i .. end_i)
```

Свойства:

- каждый элемент пула попадает ровно в один узел; размеры кусков отличаются
  не более чем на 1;
- `n=1` не создаёт fan-out;
- одинаковые `(pool, n, seed)` дают одинаковую раскладку; раскладка
  записывается в checkpoint до первой сессии и не пересчитывается на resume;
- `seed` меняет только то, какой узел получает какой кусок. Модель, промпт
  и sampling от `seed` не зависят;
- непрерывные куски выбраны вместо round-robin, чтобы соседние карточки
  плана/углы оставались вместе; `seed` позволяет человеку ротировать
  назначение, не меняя покрытие.

Обоснование: это детерминированно, проверяется чистой функцией, не требует
новых зависимостей и отвечает на вопрос §13.1 «разделение seed и раскладка
angles по N» без второго источника истины.

### 4.3. Исполнение: N read-only сессий

Для `n > 1` фаза `plan_review`/`verifying`:

1. Строит раскладку (чистая функция) и валидирует конфиг.
2. Резолвит N шагов с тем же агентом роли (`reviewer`/`verifier`) и
   `stackPermissions(role)`; новых агентов и прав нет.
3. Делает preflight **всех** N моделей через `modelFor` и
   `preflightCostCap` до первой сессии run. Неизвестная цена при
   `--max-cost` — отказ до любой сессии.
4. Проверяет `--max-cost`/per-agent budget до волны:
   - `isRunCostKnown(state)` и `totalCost(state) < maxCost`;
   - `budget.maxSteps`: `usage.sessions + N <= maxSteps`, иначе отказ;
   - `budget.maxCost`: остаток > 0; точная стоимость N сессий заранее
     неизвестна, поэтому лимит остаётся мягким.
5. Пишет fan-out-манифест и pending-слоты узлов в `run.json` **до** первой
   сессии. Pending-слот до запуска — известный ноль (`cost=0`,
   `costKnown=true`): сессии ещё не было.
6. Запускает N сессий одной волной (параллельно) в одном worktree. Перед
   каждым `executor.run` его слот переводится в `costKnown=false`: сессия
   могла начаться, и её стоимость до ответа неизвестна. Phase-level проверка
   cap/budget из п.4 — авторитетна для всей волны; она не повторяется для
   каждого узла, иначе in-flight unknown соседей заблокирует волну. После
   ответа слот заменяется фактическим результатом (known/unknown).
   Все сессии read-only; запись в worktree запрещена overlay'ем.
7. Каждый результат коммитится в checkpoint через один последовательный
   commit-queue: замена pending-слота, `writeStepArtifact`, `persistRunState`.
   Ни один узел не пишет `run.json` и не пишет файлы проекта.
8. После завершения волны проверяет hash/fingerprint (см. §4.9), считает
   aggregate (см. §4.4–4.7) и применяет routing (§4.8).

Стоимость:

- каждая нода — отдельный `StepExecution` с `role`, `agent`, `model`,
  `sessionID`, `attempt`, `cost`, `costKnown`, `priorCost`, `priorCostKnown`;
- aggregate-шаг синтетический: `sessionID=""`, `cost=0`, `costKnown=true`;
  он не создаёт сессию и не попадает в `agentUsage`;
- `totalCost(run.json)` = сумма узлов; unknown узла не превращается в `$0`;
- pending-слот до запуска — известный ноль; слот in-flight (сессия началась,
  ответа нет) — unknown. Crash в этом окне оставляет unknown и при
  `--max-cost` требует `--no-max-cost`/нового run; crash до запуска не
  отравляет cap;
- retry неизвестного in-flight слота несёт `priorCostKnown=false`: поздний
  известный результат не стирает unknown прошлой попытки (R3a);
- при `--max-cost` unknown стоимость любого узла после волны — фаза `failed`
  (fail-closed); без cap unknown допустим и отображается как `unknown`;
- мягкий лимит: волна из N сессий может перерасходовать cap/бюджет не более
  чем на N сессий, потому что проверка идёт до волны. Это то же правило
  «одна сессия может перерасходовать», расширенное на волну; документируется
  в README и артефактах.

Параллельность не меняет контракт: N read-only сессий в одном worktree
безопасны, потому что никто не пишет. Писателей в одном worktree по-прежнему
нет (см. §5).

### 4.4. Fan-in: полная таблица §5

Aggregate — **чистая функция в коде**, без LLM и без дополнительной сессии.
На вход — только валидированные `Verdict` успешных узлов и статусы узлов.

| Исход узлов | Aggregate | Defect |
|---|---|---|
| все `pass` | `pass` | `none` |
| любой `blocked` | `blocked` | precedence §4.5 |
| любой `changes_requested` (и нет `blocked`) | `changes_requested` | precedence §4.5 |
| любой узел `failed` (invalid JSON / timeout / executor error) | фаза `failed` | — (fail-closed; aggregate не выдаётся) |
| покрытие неполное (`area`: область не проверена; `angle`: узел не смог проверить свои углы) | `blocked` | `environment` |

Уточнения, обязательные для реализации:

- `failed` узла — это **исполнение** узла (сессия упала/таймаут/невалидный
  JSON), а не валидный verdict `blocked`. `failed` сильнее дырки в покрытии:
  фаза `failed`, а не `blocked`. Это сохраняет fail-closed и строку 4. Это
  осознанное уточнение пересечения строк 4 и 5 §5: упавшая сессия не
  маскируется под human checkpoint `blocked`; `blocked(environment)` — только
  валидный verdict.
- `blocked(environment)` — валидный verdict: узел отработал, но не смог
  проверить назначенную область/углы. Это делает покрытие неполным и даёт
  `blocked(environment)`, даже если остальные узлы `pass`.
- `blocked` любого узла всегда останавливает run (C12), включая
  `blocked(environment)`.
- `failed`/`interrupted` узлы не участвуют в aggregate; их результаты
  остаются evidence, resume повторяет только их.
- `pass` невозможен, если есть `failed`, `blocked`, `changes_requested` или
  неполное покрытие.

### 4.5. Precedence aggregate defect

Порядок силы: `spec > environment > plan > code`.

- Для aggregate `pass` defect = `none`.
- Для `changes_requested` берётся сильнейший defect среди всех узлов с
  валидными вердиктами; `environment` у `changes_requested` невозможен по
  контракту `parseVerdict`.
- Для `blocked` берётся сильнейший defect среди всех узлов, включая
  `blocked` и `changes_requested`-узлы. Если сильнейший — `plan`, aggregate
  не может нести `blocked+plan` (запрещено `verdict.ts`), поэтому defect
  нормализуется в `code`, а в evidence добавляется детерминированная строка
  `fanout: aggregate defect plan normalized to code (blocked cannot carry plan)`.
  Это не ослабляет C12: run всё равно `blocked`; нормализация только
  сохраняет валидность strict-контракта.
- Precedence определяет routing verify по C12: `spec`/`environment` →
  `blocked`; `plan` → `replanning`; `code` → card rework. Для plan_review
  routing не меняется: любой `changes_requested` → один plan rework,
  `blocked` → stop (см. §4.8).

### 4.6. Покрытие

- `angle`: раскладка по построению покрывает весь пул углов; каждый узел
  видит весь артефакт. Узел с `blocked(environment)` делает свои углы
  непроверенными → `blocked(environment)`.
- `area`: область — карточка плана (для plan_review). Покрытие полное только
  если все области назначены и ни один узел с назначенной областью не вернул
  `blocked(environment)`. `failed` узла → фаза `failed` (сильнее).
- Ложный `pass` из-за дырки запрещён: если покрытие неполное, aggregate —
  `blocked(environment)` с synthetic evidence по каждой непокрытой области.
- Synthetic evidence детерминирован: области в порядке раскладки, формат
  `fanout coverage: area "<id>" was not verified by node <index> (<причина>)`.
- `area` с файлами для `verify` в A не используется: §9 фиксирует
  `verify.partition="angle"`; file-area — вне scope.

### 4.7. Сведение findings и evidence

- Findings дедуплицируются по `(file, line ?? 0, problem)`.
- Severity = максимум по дублям: `critical > major > minor > info`.
- `required_change` при конфликте берётся у «сильнейшего» узла: сначала
  больше severity finding, затем сильнее defect узла по precedence §4.5,
  затем меньший индекс узла.
- Findings сортируются канонически: severity (critical→info), `file` по
  возрастанию, `line` по возрастанию (`undefined` = 0), `problem` по
  возрастанию. Это полный детерминированный порядок после дедупа.
- Evidence конкатенируется в порядке узлов (индекс узла, затем исходный
  порядок внутри узла), точные дубли после `trim` удаляются; synthetic
  evidence покрытия и нормализации добавляются в конец в детерминированном
  порядке.
- Aggregate обязан проходить `parseVerdict`. Поэтому:
  - `pass` — findings пуст;
  - `changes_requested` — ≥1 finding;
  - `blocked` — finding или evidence (synthetic evidence покрытия
    гарантирует это для дырки).
- Aggregate сериализуется канонически (фиксированный порядок ключей,
  компактный JSON). SHA-256 этих байтов — `aggregateHash`; одинаковый вход →
  одинаковый hash. Детерминизм aggregate относится к заданным вердиктам;
  воспроизводимость самих моделей не обещается.

### 4.8. Routing и C12

Aggregate подставляется вместо одиночного verdict; переходы фаз остаются
существующими:

**plan_review**
- `pass` → `implementing` (как сейчас).
- `changes_requested` → один `planRework` (planning); повторный или
  `planRework=1` → `blocked`. Defect фиксируется, но routing остаётся
  прежним.
- `blocked` (любой defect, включая `environment`) → run `blocked`, exit 2,
  без apply/merge.
- фаза `failed` (узел упал) → run `failed`, exit 1; resume повторяет
  failed/interrupted узлы.

**verify**
- `pass` → следующая карточка или `closing`.
- `changes_requested + code` → один card rework; повторный → `blocked`.
- `changes_requested + plan` → `replanning` один раз; повторный plan-дефект →
  `blocked`.
- `changes_requested + spec|environment` → `blocked`.
- `blocked` (любой defect) → `blocked`, exit 2.
- `failed` узла → phase `failed`; resume.

**C12 явно:** любой `blocked`, включая `blocked(environment)`, останавливает
run; исключение gemini-skills «environment с независимым evidence не
блокирует» не применяется. `failed` тоже не пропускает к apply. Никакой
`pass` при неполном покрытии.

### 4.9. Hash guard и fingerprint

Перед первой сессией fan-out и после последней:

- `SPEC.md`: SHA-256 точных байтов; `PLAN.md`: SHA-256 точных байтов;
  `plan.json` должен рендериться в тот же `PLAN.md` (существующий
  `readCheckedPlan`);
- `stackFingerprint(workDir)` — HEAD/status/tracked diff/untracked contents
  без `.deus`, `SPEC.md`, `PLAN.md`, `plan.json`.

Любое расхождение до/после:

- hash `SPEC.md`/`PLAN.md`/`plan.json` → фаза `failed` с сообщением, какой
  файл изменён; aggregate не выдаётся, apply не запускается;
- fingerprint изменился → фаза `failed` с evidence «read-only violation»;
  это независимая проверка, даже если verdict узла был `pass`;
- fingerprint недоступен (не git/ошибка git) → фаза `failed`: доказательство
  read-only обязательно, молчаливого пропуска нет.

Hash/fingerprint до/после и `aggregateHash` пишутся в fan-out-артефакт
(§4.11) как обязательное evidence.

### 4.10. Checkpoint и resume

`run.json` — единственный source of truth; writer — только `runStack`.

**Манифест фазы** (в `state.stack`, рядом с `plan`/`currentCard`) содержит:

- `generation` — номер входа в fan-out-фазу; увеличивается при новом входе
  после rework/перехода, не меняется при resume той же фазы;
- `phase` (`plan_review` | `verifying`), `card` (для verify), `n`,
  `partition`, `seed`, `pool`, назначения узлов (`stepId`, `index`,
  `focus[]`);
- `status`: `planned` | `running` | `aggregated`;
- `hashBefore` (`spec`, `plan`), `fingerprintBefore`;
- `aggregate?` — канонический verdict + `aggregateHash`;
- `hashAfter`, `fingerprintAfter`, `coverage`.

**Узлы** — отдельные `StepExecution`-слоты в `state.steps`:

- слоты резервируются до первой сессии: `status="failed"`,
  `error="fanout node pending"`, `cost=0`, `costKnown=true`, `attempt=1`;
- перед `executor.run` слот переводится в `costKnown=false`; после ответа
  заменяется реальным результатом. Retry несёт `priorCostKnown=false`, если
  предыдущая попытка была in-flight/unknown; иначе priorCost известен нулю;
- завершение заменяет слот реальным результатом; `attempt` первого реального
  запуска = 1, retry увеличивает;
- успешный узел (`status="succeeded"`) при resume не повторяется;
  `failed`/`interrupted` повторяются;
- узел с валидным `blocked` — `succeeded` (сессия отработала); resume его не
  повторяет, aggregate blocked воспроизводится без новой сессии;
- `*.attempt-N`-артефакты пишутся существующим `writeStepArtifact`;
- aggregate — отдельный синтетический `StepExecution` после узлов, с
  `sessionID=""`, `cost=0`, `costKnown=true`, `verdict` и каноническим
  `text`; на resume `parseVerdict(text)` должен совпадать с `verdict`, иначе
  `invalid_checkpoint`/`failed`.

**Переходы:**

| Состояние | Событие | Дальше | Эффект |
|---|---|---|---|
| нет манифеста | вход в фазу, `n>1` | `planned` | раскладка + hashBefore + pending-слоты, 0 сессий |
| `planned` | старт/resume | `running` | запуск pending-узлов |
| `running` | узел завершился | `running` | commit-queue: слот, artifact, persist |
| `running` | все узлы terminal | `aggregated` | hash/fingerprint guard → aggregate |
| `aggregated` + pass | routing | фаза уходит | манифест очищается, generation++ на следующий вход |
| `aggregated` + changes | rework | фаза уходит | манифест очищается, generation++ |
| `aggregated` + blocked | C12 | run `blocked` | манифест остаётся; resume возвращает blocked без сессий |
| `running` + failed узел | fail-closed | run `failed` | манифест остаётся; resume повторяет failed |
| `running` + abort | interrupt | run `interrupted` | манифест остаётся; resume повторяет interrupted |

**Запрещённые состояния:** aggregate без всех terminal-узлов; `pass` при
`failed`/`blocked`/неполном покрытии; узел без манифеста; два writer'а
`run.json`; `blocked+plan` в aggregate; in-flight слот с `costKnown=true`
(сессия могла потратить); успешный узел, перезаписанный без нового attempt;
resume с другим `generation`/конфигом при активном манифесте.

**Resume:**

- манифест есть, `phase` совпадает → используются сохранённые назначения;
  hash/fingerprint сверяются с `hashBefore`; несовпадение — `failed` до
  сессии;
- манифест есть, конфиг/`generation` не совпадает → `invalid_input` до
  сессии;
- манифест отсутствует, но в `state.steps` есть узлы этого поколения →
  `invalid_checkpoint` (не восстанавливать догадкой);
- `n=1` не создаёт манифест и не использует этот код.

### 4.11. Артефакты и наблюдаемость

- Step artifacts узлов: существующий `step-NN-<stepId>.md` (+
  `-attempt-N.md`), с verdict и стоимостью.
- Fan-out artifact: `fanout-<phase>[-<card>].json` и `.md`:
  - назначения и `focus` каждого узла;
  - per-node verdict/defect/cost/model/sessionID;
  - aggregate verdict и `aggregateHash`;
  - coverage (полное/неполное, непокрытые области);
  - `hashBefore`/`hashAfter` SPEC/PLAN, `fingerprintBefore`/`After`;
  - `n`, `partition`, `seed`, `generation`.
- `run.md`: таблица узлов (index, focus, verdict, defect, cost, model) и
  строка aggregate; существующие stack-поля сохраняются.
- Progress: `fanout-node-start/end`, `fanout-aggregate`, `phase-change`;
  CLI печатает `[stack] plan review node i/N — …` / `[stack] verify … node i/N`.
- Exit codes: `pass`/succeeded — 0 (если нет pending merge); `blocked` — 2;
  `failed`/`interrupted` — 1. Это существующие `stackExitCode`; fan-out их
  не меняет.
- `run.json` остаётся валидным JSON после каждого commit; артефакты не
  содержат секретов.

### 4.12. `n=1` — строгая совместимость

- `fanout` отсутствует / `review.n=1` / `verify.n=1` → старый код: один шаг,
  старый step id (`plan-review`, `verify-<card>`), старые артефакты, старый
  resume, старая стоимость.
- Никаких fan-out-манифестов, pending-слотов, synthetic aggregate и
  дополнительных сессий.
- Существующие `stack.test.ts`, `card-stack.test.ts`, `cli-stack.test.ts`
  должны остаться зелёными без правок ожиданий.

## 5. Non-goals

- Режим B (best-of-N план) и любые правки planning.
- Adapter C1 «план → доска» и режим C.
- C2 (шарды одной карточки) и любые параллельные писатели в одном worktree.
- Aggregate post-merge gate (после нескольких merge).
- LLM-дирижёр/синтез-агент, который решает fan-out или пишет aggregate.
- Неограниченный fan-out и fan-out без бюджета/preflight.
- Новые агенты, новые permission-правила, изменение ролей.
- Изменение strict verdict contract (`verdict.ts`) и C12.
- Изменение `pipeline.ts` DAG (его нет) и `swarm.ts` (swarm остаётся
  последовательным; переиспользуются только идеи read-only/fingerprint).
- `card-stack` mini-stack (team `flow=stack|stack_strict`) — **OQ1**;
  в этом SPEC не меняется.
- V1 (заморожен) и legacy pipelines.
- Live/paid прогоны в приёмке: только unit/integration с fake executor,
  `npm test`, `npm run typecheck`.

## 6. Ограничения и инварианты

- Один writer на worktree; в режиме A пишут только runner-owned артефакты
  вне проекта. N узлов — read-only.
- Reviewer/verifier в stack всегда read-only overlay
  (`SYSTEM_INVARIANTS.md:110`); fan-out не добавляет прав.
- `SPEC.md`/`PLAN.md`/`plan.json` — runner-owned; узлы их не пишут;
  hash guard до/после fan-out обязателен.
- Verdict — strict JSON, fail-closed; aggregate проходит `parseVerdict`.
- C12: `blocked` (включая `environment`) останавливает run; `failed` не
  пропускает к apply.
- Opt-in: `n=1` = выкл; `n` и `seed` задаёт человек (config), не LLM.
- Бюджет: preflight всех N моделей до первой сессии; unknown cost при
  `--max-cost` — fail-closed; мягкий cap может перерасходоваться на волну.
- `seed` — только раскладка, не sampling seed модели.
- Детерминизм aggregate: для одного и того же набора входных вердиктов
  результат и `aggregateHash` одинаковы независимо от порядка завершения
  узлов.
- Никаких новых зависимостей: Node `crypto`, существующие helper'ы.
- V1 не трогаем; B/C1/C2 не смешиваем с A.

## 7. Design brief

### 7.1. Границы модулей

- **Новый чистый модуль `src/v2/fanout.ts`** (имя — предложение для PLAN):
  - `planFanout(pool, n, seed)` → раскладка; чистая, без I/O, ошибки на
    невалидных входах;
  - `aggregateFanout({ phase, partition, pool, nodes })` → `{ verdict, text,
    artifact }`; чистая, без I/O; вход — discriminated union
    `succeeded(verdict) | failed(error) | interrupted`; выход либо aggregate,
    либо явная ошибка фазы;
  - `validateFanoutConfig` может жить в `config.ts` (граница `deus.json`) и
    возвращать типизированный `FanoutSettings`.
  - Модуль не знает про `run.json`, executor, git, CLI. Это тестовое
    покрытие без моков.
- **Адаптер в `stack.ts`**: `runFanoutPhase` — preflight, манифест, запуск N
  `executor.run`, commit-queue, hash/fingerprint, вызов aggregate и routing.
  Он владеет состоянием фазы; узлы состояния не трогают.
- **Переиспользовать, не дублировать:** `verdict.ts` (parse), `roles.ts`
  (`stackPermissions`), `pipelines.ts` (`READ_ONLY_RULES`),
  `stack-card.ts` (`stackFingerprint`), `pipeline.ts`
  (`writeStepArtifact`, `persistRunState`, `totalCost`, `isRunCostKnown`),
  `pricing.ts` (`preflightCostCap`, `isCostKnown`), `registry.ts`
  (`budgetFor`, `agentBudgetError`).
- **Не трогать:** `pipeline.ts` (DAG нет), `team.ts` (parallel writers — не
  A), `swarm.ts` (последовательный handoff), `card-stack.ts` (OQ1),
  `.opencode/agents/*` (новых ролей нет).

### 7.2. Состояние и переходы

См. таблицу §4.10. Состояние живёт в `state.stack.fanout` + `state.steps`;
других источников истины нет. `generation` — ключ от stale-вердиктов после
rework. `pending`-слоты — способ пережить crash без потери уже оплаченных
узлов; unknown cost pending'а никогда не равен нулю.

### 7.3. Инварианты (проверяемые)

1. `n=1` ⇒ нет fan-out-манифеста и дополнительных сессий.
2. `n>1` ⇒ ровно N сессий на фазу; aggregate — 0 сессий.
3. Все узлы используют `stackPermissions(role)`; ни один не пишет.
4. Aggregate проходит `parseVerdict`; `pass` только при полном покрытии и
   всех `pass`.
5. Любой `blocked` ⇒ run `blocked`; любой `failed` узел ⇒ phase `failed`.
6. `aggregateHash` и сортировка findings/evidence детерминированы при любом
   порядке завершения.
7. `SPEC.md`/`PLAN.md`/`plan.json` hash и fingerprint до/после совпадают;
   иначе `failed`.
8. `run.json` — единственный writer; commit-queue сериализует записи.
9. Resume: succeeded не повторяется; failed/interrupted повторяется; смена
   конфига/generation при активном манифесте — `invalid_input`.
10. `totalCost` = сумма узлов; aggregate cost 0; unknown ≠ 0; pending до
    запуска — known zero, in-flight — unknown.

### 7.4. Альтернативы и почему отклонены

| Вариант | Почему нет |
|---|---|
| N последовательных узлов (как swarm) | Проще state, но нет выигрыша latency; A — про параллельное ревью. |
| LLM-синтез aggregate | Недетерминирован, нарушает «fan-in — код», добавляет сессию/стоимость. |
| Fan-in только в памяти, без checkpoint | Crash теряет оплаченные узлы, resume повторяет работу. |
| Переиспользовать `swarm.ts` | Swarm последовательный, handoff-протокол, нет stack-фаз/verdict; общие только read-only/fingerprint. |
| Pipeline DAG как host | DAG нет; stack уже имеет verdict/overlay/hash guard. |
| Разные модели на узлы | Не в §9; diversity моделей — отдельное решение, не A. |
| Автоматически уменьшать `n` при малом пуле | Скрытая подмена конфига; лучше ошибка до сессии. |
| Игнорировать `fanout.plan`/`implement` | Молчаливый no-op выглядит как применение; fail-closed лучше. |

### 7.5. Бюджет сложности

- Один новый модуль (`fanout.ts`) + один адаптер в `stack.ts` + поля
  `config.ts` + типы `types.ts`/`stack.ts` + тесты.
- Новых зависимостей, миграций БД, run kind, CLI-флагов, агентов и
  permission-правил нет.
- Функции раскладки/aggregate — ≤ ~40 строк каждая, без I/O; сложность
  спрятана за маленьким интерфейсом.
- Deletion test: удалить `fanout.ts` — раскладка, дедуп, precedence,
  coverage и canonical hash размажутся по `stack.ts` и тестам; модуль
  оправдан.
- Второй источник истины не создаётся: `state.stack.fanout` + `state.steps`,
  артефакты — evidence.

## 8. Критерии приёмки

Все проверки — unit/integration с fake executor, без live/paid прогонов.
`fake executor` возвращает заданные `StepExecution`/`Verdict` и умеет
писать файл в worktree для проверки fingerprint. Команды: `npm test`,
`npm run typecheck`.

### 8.1. Config и раскладка

- [ ] `fanout` отсутствует и `n=1` → те же сессии/шаги/артефакты, что до
      изменения; fan-out-манифеста нет.
- [ ] `n` принимает 1..5; `0`, `6`, `1.5`, `"2"` отклоняются до сессии.
- [ ] `review.partition` принимает `area|angle`; `verify.partition` — только
      `angle`; `area` у verify отклоняется.
- [ ] `seed` принимает `null`/целое ≥0; отрицательное/дробное/строка
      отклоняются; seed не попадает в `ExecutorInput`/model API.
- [ ] `angles` валидируются (непустые уникальные строки, 1–8, без `\n`);
      `review.angles` обязателен для `review.angle` при `n>1`.
- [ ] `n > len(pool)` → ошибка до первой fan-out-сессии (для `angle` — до
      любой сессии); `n <= len(pool)` → каждый элемент пула ровно в одном
      узле, размеры кусков отличаются ≤1.
- [ ] `planFanout(pool, n, seed)` детерминирован; `seed+1` циклически
      сдвигает пул; результат не зависит от `seed` модели.
- [ ] Неизвестный ключ `fanout`/`review`/`verify` и `fanout.plan`/
      `fanout.implement` → ошибка до сессии.
- [ ] Смена конфига на resume при активном манифесте → `invalid_input` до
      сессии; тот же конфиг → та же раскладка.

### 8.2. Fan-in таблица §5 (каждая строка — отдельный тест)

- [ ] `[pass, pass, pass]` → `pass`, `defect=none`, `findings=[]`;
      `parseVerdict` проходит.
- [ ] `[pass, blocked(spec)]` и `[changes_requested(code), blocked(environment)]`
      → `blocked`; defect по precedence; `parseVerdict` проходит.
- [ ] `[pass, changes_requested(plan), changes_requested(code)]` (нет
      `blocked`) → `changes_requested(plan)`; ≥1 finding.
- [ ] `[pass, invalid JSON/timeout]` → фаза `failed`, не `pass`; успешный
      узел сохранён; aggregate не выдаётся.
- [ ] `[pass, blocked(environment)]` в `area` → `blocked(environment)` с
      synthetic evidence о непокрытой области; `parseVerdict` проходит.
- [ ] `area` с пропущенной областью (чистая функция) →
      `blocked(environment)`, даже если все узлы `pass`.
- [ ] Precedence: `blocked(code)+changes(spec)` → `blocked(spec)`;
      `blocked(environment)+changes(plan)` → `blocked(environment)`;
      `changes(code)+changes(plan)` → `changes(plan)`;
      `blocked(code)+changes(plan)` → `blocked(code)` + normalization
      evidence.
- [ ] Findings-дубль `(file,line,problem)` → одна запись, severity=max,
      `required_change` от сильнейшего узла; evidence без дублей;
      каноническая сортировка.
- [ ] Одинаковый вход в разном порядке завершения → одинаковые
      canonical JSON и `aggregateHash`.
- [ ] Aggregate с `blocked+plan` не появляется; normalization не ломает
      `parseVerdict`.

### 8.3. Исполнение, стоимость, checkpoint

- [ ] `n=3` создаёт ровно 3 сессии; каждая с `stackPermissions(role)`;
      `edit/shell/subagent` deny; 4-й сессии (aggregate) нет.
- [ ] Preflight: `--max-cost` + неизвестная модель reviewer/verifier →
      ноль сессий (включая discover/planning).
- [ ] `budget.maxSteps < N` → отказ до сессии; `= N` → проходит.
- [ ] `--max-cost` + unknown cost узла после волны → phase `failed`;
      без cap unknown отображается `unknown`, не `$0`.
- [ ] Per-node cost/model/sessionID записаны; `totalCost` = сумма узлов;
      aggregate step cost 0; `agentUsage` не считает aggregate.
- [ ] Fake executor пишет файл из узла → fingerprint изменился → phase
      `failed`; verdict `pass` не спасает.
- [ ] Узел меняет `SPEC.md`/`PLAN.md`/`plan.json` → hash guard → phase
      `failed`.
- [ ] `run.json` валиден после каждого коммита; pending-слот до запуска —
      known zero, перед сессией — unknown; успешный узел не перезаписывается
      без attempt; retry unknown-слота несёт `priorCostKnown=false`.
- [ ] Crash до запуска сессии → resume под `--max-cost` возможен (pending
      known zero); crash в окне сессии (in-flight unknown) → resume под
      `--max-cost` отказывает fail-closed, `--no-max-cost` повторяет узел с
      unknown prior.
- [ ] Crash-симуляция: node 2 failed, node 1 succeeded → resume не вызывает
      node 1, вызывает node 2 с attempt 2; aggregate пересчитан; стоимость
      не удвоена.
- [ ] Abort во время волны → `interrupted`; resume повторяет interrupted,
      не succeeded.
- [ ] После rework (`changes_requested`) новый вход в фазу получает новый
      `generation`; старые node-вердикты не переиспользуются.
- [ ] `blocked` aggregate: resume не открывает сессий и возвращает
      `blocked` (терминальный human checkpoint).
- [ ] `n=1` не создаёт манифест/pending/aggregate; существующие stack-тесты
      зелёные.

### 8.4. Routing и C12

- [ ] plan_review `pass` → `implementing`; `changes_requested` → planning
      один раз; второй/`blocked` → `blocked`.
- [ ] verify `pass` → next card/closing; `changes_requested(code)` → card
      rework один раз; `changes_requested(plan)` → `replanning` один раз;
      `changes_requested(spec|environment)` → `blocked`; `blocked` → exit 2.
- [ ] `blocked(environment)` от fan-out → run `blocked`, exit 2, apply/merge
      не вызываются; исключения для environment нет.
- [ ] `failed` узла → run `failed`, exit 1, apply/merge не вызываются.
- [ ] Aggregate `changes_requested(spec)` в verify останавливает run, а не
      уходит в implementer.
- [ ] Повторный plan/card rework после aggregate → `blocked`.

### 8.5. DoD §5 на фикстуре

- [ ] Фикстура: план из 3 карточек, `review.n=3, partition=area`; fake
      executor даёт 3 валидных вердикта; aggregate детерминирован и проходит
      `parseVerdict`; fingerprint до/после совпадает; у каждого узла есть
      cost/model/sessionID.
- [ ] Фикстура: verify-фаза, `verify.n=3`, 4 угла; 3 узла получают
      непустые наборы, покрывают все 4 угла; aggregate детерминирован;
      `[pass, blocked(environment)]` → `blocked`.
- [ ] Все строки §5 покрыты отдельными тестами (см. 8.2).
- [ ] `npm test` — зелёный; `npm run typecheck` — 0.
- [ ] Docs delta: `src/v2/README.md` (config, fan-out, checkpoint, artifacts,
      limits, n=1), `SYSTEM_INVARIANTS.md` (новый C17: read-only N, code
      fan-in, coverage/precedence, hash/fingerprint, single writer, resume,
      C12), `AGENTS.md` не меняется (ссылка на README уже есть).
- [ ] Live/paid smoke не запускается и не заявляется как evidence; это
      ограничение пользователя, а не «уже проверено».

## 9. Риски и открытые вопросы

| # | Риск/вопрос | Решение/владелец |
|---|---|---|
| OQ1 | **Scope `card-stack`.** DESIGN-FANOUT §5 называет host `stack.ts`; в team `flow=stack` есть отдельный `card-stack.ts` с `card.json`/ledger/внешним merge. Включать ли A туда в этом SPEC? | **Подтверждено пользователем 2026-12-10:** только `runStack` в `stack.ts`; `card-stack` — отдельный SPEC (другой checkpoint/ledger). |
| OQ2 | **`review.angles`.** §9 разрешает `review.partition="angle"`, но не задаёт пул углов. | **Подтверждено пользователем 2026-12-10:** добавить `review.angles` — опциональный пул углов для `review.partition="angle"`, обязателен при `n>1`. |
| OQ3 | **Resume после `blocked`.** Повторять ли блокированные узлы на `--resume`? | **Подтверждено пользователем 2026-12-10:** нет; `blocked` — терминальный human checkpoint, resume не тратит сессии/деньги; повтор — новый run. |
| OQ4 | **Параллельность волны.** N сессий одновременно могут упереться в rate limit провайдера. | **Подтверждено пользователем 2026-12-10:** одна волна N сессий одновременно; мягкий cap, overshoot ≤ N; при rate-limit узел `failed` → resume. Bounded concurrency — отдельное решение. |
| R1 | Гонка записей `run.json` при параллельных узлах | Один commit-queue; pending-слоты (known zero до старта, unknown in-flight); phase-level cap check; тест на валидный checkpoint и crash-окно. |
| R2 | Модели не воспроизводимы | Детерминизм только aggregate по заданным вердиктам; это явно в отчёте. |
| R3 | Area-партиция может пропустить межкарточные проблемы | Каждый узел видит весь план и обязан сообщать критичное вне фокуса; angle-режим — альтернатива. |
| R4 | `n=5` при 4 углах по умолчанию | Ошибка `n > len(angles)` до сессии; пользователь добавляет 5-й угол или ставит `n=4`. |
| R5 | Расхождение с card-stack | Явно non-goal/OQ1; docs фиксируют, что team mini-stack A не получает. |

## 10. Решения и альтернативы

| Решение | Почему | Что отклонили |
|---|---|---|
| Host — `runStack` (`stack.ts`), фазы `plan_review`/`verifying` | Там уже strict verdict, read-only overlay, hash guard, checkpoint; §5 называет этот host | Pipeline DAG (нет), team/board (parallel writers, другой run kind), swarm (последовательный) |
| Fan-in — чистая кодовая функция | Детерминизм, тестируемость, нет лишней сессии/стоимости | LLM-синтез, «доверься модели» |
| `seed` — циклический сдвиг пула и непрерывные куски | Детерминированно, покрытие, локальность карточек, ответ на §13.1 | Round-robin (разрывает соседние карточки), hash-shuffle (сложнее объяснить), seed модели (не тот смысл) |
| `n=1` = выкл, без манифеста | Строгая совместимость и отсутствие скрытой стоимости | Всегда N сессий, даже при `n=1` |
| Одна волна N, commit-queue | Латентность A; один writer состояния | Последовательные узлы (нет выигрыша), N писателей в `run.json` (гонка) |
| `review.angles` — опциональное расширение §9 | Иначе review-angle неопределён | Запрет review-angle (теряет §9), жёсткий встроенный список (негибко) |
| `verify.seed` — расширение §9 | Иначе нельзя ротировать углы verify; семантика как у review | Фиксированный seed=0 (нет ротации), общий `fanout.seed` (смешивает фазы) |
| `blocked+plan` нормализуется в `blocked+code` | `parseVerdict` запрещает `blocked+plan`; run всё равно blocked | Ослабить verdict contract (нельзя), отдать `changes_requested(plan)` (потерять stop) |
| `blocked` — терминальный human checkpoint | C12, отсутствие скрытого spend на resume | Авто-retry blocked-узлов (тратит деньги без явного решения) |
| `fanout.plan`/`implement` отклоняются | Fail-closed: B/C1 не реализованы, no-op врёт | Молча игнорировать (тихий no-op) |

## Appendix A. Трассировка таблицы §5

| Строка DESIGN-FANOUT §5 | Где в SPEC | Тест |
|---|---|---|
| все `pass` → `pass/none` | §4.4, §4.5 | 8.2 п.1 |
| любой `blocked` → `blocked`, precedence §5.1 | §4.4, §4.5, §4.8 | 8.2 п.2, 8.4 |
| любой `changes_requested` (нет blocked) → `changes_requested`, precedence | §4.4, §4.5, §4.8 | 8.2 п.3, 8.4 |
| любой узел `failed` → фаза `failed` (fail-closed) | §4.4, §4.10 | 8.2 п.4, 8.3 |
| покрытие неполное (`area`) → `blocked(environment)` | §4.4, §4.6 | 8.2 п.5–6 |
| `[pass, blocked(environment)]` → `blocked` | §4.4, §4.6 | 8.2 п.5 |
| precedence `spec > environment > plan > code` + routing C12 | §4.5, §4.8 | 8.2 п.7, 8.4 |
| findings dedup/severity/required_change/sort | §4.7 | 8.2 п.8 |
| aggregate проходит `parseVerdict` | §4.4, §4.7 | 8.2 все |
| hash guard + fingerprint evidence | §4.9 | 8.3 |
| checkpoint/resume, `*.attempt-N` | §4.10 | 8.3 |
| стоимость по узлу | §4.3, §4.11 | 8.3, 8.5 |
| C12: любой blocked останавливает run | §4.8 | 8.4 |
| DoD: 3 reviewer + 3 verifier на фикстуре | §8.5 | 8.5 |
