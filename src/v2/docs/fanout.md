# Fan-out режим A

Opt-in режим: `plan_review` и `verify` могут выполниться N read-only сессиями
одной волной, а их вердикты сводит код. Настраивается только через `deus.json`;
CLI-флагов у fan-out нет. `n=1` (или отсутствие блока) выключает режим для фазы
и оставляет прежнее поведение.

## Config

```json
{
  "fanout": {
    "review": { "n": 3, "partition": "area", "seed": 0 },
    "verify": {
      "n": 3,
      "partition": "angle",
      "angles": ["spec", "regressions", "state", "security"],
      "seed": 1
    }
  }
}
```

- `n` — целое `1..5`, по умолчанию `1`. `review` и `verify` независимы.
- `review.partition` — `"area"` (по умолчанию, пул — id карточек принятого
  плана) или `"angle"`. `verify.partition` — только `"angle"`.
- `seed` — `null` или целое `≥0` (по умолчанию `0`). Это **сдвиг раскладки, а
  не seed модели**: в `ExecutorInput` он не передаётся.
- `angles` — 1–8 уникальных непустых строк без переводов строки. У `verify`
  по умолчанию четыре угла: `spec`, `regressions`, `state`, `security`.
  `review.angles` обязателен при `partition="angle"` и `n>1`; при `n=1` не
  требуется.
- `n <= размер пула` проверяется до первой fan-out-сессии. Для `angle` — уже
  в `loadConfig`; для `area` — после planning, когда известны карточки. Тихого
  уменьшения `n` нет.
- Неизвестные ключи внутри `fanout`/`review`/`verify` — ошибка. `fanout.plan`
  и `fanout.implement` не принимаются: режимы B/C1 не входят в этот срез.
- Смена `n`/`partition`/`seed`/`angles` при активном манифесте на resume —
  `invalid_input` до сессии; манифест авторитетен.

## Раскладка

Пул циклически сдвигается на `seed mod len(pool)` и делится на `n` непрерывных
кусков: `start_i = floor(i * len / n)`, `end_i = floor((i + 1) * len / n)`.
Каждый элемент пула попадает ровно в один узел, размеры кусков отличаются не
более чем на единицу. Одинаковые `(pool, n, seed)` дают одинаковую раскладку;
`seed` меняет только то, какой узел получает какой кусок. Раскладка пишется в
checkpoint до первой сессии и на resume не пересчитывается.

## Исполнение

1. Runner резолвит N шагов той же роли (`reviewer`/`verifier`) и тех же прав
   (`stackPermissions`); новых агентов и permissions нет. Все сессии read-only.
2. При `--max-cost` до первой сессии выполняется preflight **всех N моделей**
   через `modelFor` и `preflightCostCap`; неизвестная цена — отказ до любой
   сессии.
3. До волны проверяются бюджеты: `budget.maxSteps`
   (`usage.sessions + runnable.length <= maxSteps`, где `runnable` — только
   незавершённые узлы: pending/in-flight/failed/interrupted; на resume успешные
   узлы не считаются), per-agent `agentBudgetError` (остаток `maxCost` должен
   быть `> 0`, неизвестный расход — fail-closed) и run cap
   (`isRunCostKnown(state)` и `totalCost(state) < maxCost`).
4. В `run.json` пишутся манифест фазы и pending-слоты всех узлов, затем N сессий
   запускаются одной волной в одном worktree. Перед каждым `executor.run` слот
   переводится в in-flight.
5. Каждый результат коммитится в checkpoint через один последовательный
   commit-queue внутри `runStack`: замена слота, `writeStepArtifact`,
   `persistRunState`. Узлы не пишут `run.json` и не пишут файлы проекта.
6. Cap мягкий: проверка идёт до волны, поэтому волна может перерасходовать
   лимит не более чем на N сессий. Это расширение правила «одна сессия может
   перерасходовать» на волну.

## Стоимость и checkpoint

- Pending-слот до запуска — известный ноль (`cost=0`, `costKnown=true`).
  In-flight слот (сессия началась, ответа нет) — unknown (`costKnown=false`).
- Provisional sticky `state.costKnown` снимается пересчётом только когда
  `state.steps.every(isStepCostKnown)`: известная волна не оставляет ложный
  unknown. Настоящий unknown (`priorCostKnown=false` или unknown-результат)
  пересчёт не проходит.
- Crash в окне сессии оставляет на диске unknown. Под `--max-cost` resume
  отказывает до сессии (`checkpoint cost is unknown`); без cap узел
  повторяется с `priorCostKnown=false`, поэтому поздний известный результат не
  стирает unknown прошлой попытки (R3a).
- `generation` входит в step id: `plan-review-g<gen>-node-<i>`,
  `verify-<card>-g<gen>-node-<i>`. Новый вход после rework создаёт новое
  поколение и новые слоты; старые остаются evidence.
- Manifest-поля и инварианты resume: активный манифест, совпадающий `phase`,
  сохранённые назначения, `hashBefore`/`fingerprintBefore`; чужой
  `generation`/конфиг — `invalid_input`, узел без манифеста или лишний/пропавший
  node-слот — `invalid_checkpoint`.
- `blocked`/`failed`/`interrupted` сохраняют манифест; resume повторяет только
  failed/interrupted узлы. Узел с валидным `blocked` — `succeeded` и повторно не
  запускается.

## Fan-in

Aggregate — **чистая функция в коде**, без LLM и без дополнительной сессии.
Она принимает только валидированные `Verdict` успешных узлов и статусы слотов:

| Исход узлов | Aggregate | Defect |
|---|---|---|
| все `pass` | `pass` | `none` |
| любой `blocked` | `blocked` | сильнейший defect |
| любой `changes_requested`, нет `blocked` | `changes_requested` | сильнейший defect |
| любой `failed`/`interrupted` узел | фаза `failed` | aggregate не выдаётся |
| неполное покрытие | `blocked` | `environment` |

Precedence: `spec > environment > plan > code`. Для `blocked` defect `plan`
нормализуется в `code` (strict-контракт запрещает `blocked+plan`) с
детерминированной строкой evidence; run всё равно остаётся `blocked`.
Findings дедуплицируются по `(file, line ?? 0, problem)`, severity — максимум;
evidence идёт в порядке узлов, synthetic evidence покрытия — в конце.
Aggregate сериализуется каноническим компактным JSON, его SHA-256 —
`aggregateHash`, и он обязан проходить `parseVerdict`.

Детерминизм относится к заданным вердиктам: одинаковый вход в разном порядке
завершения даёт одинаковые JSON и hash. Воспроизводимость самих моделей не
обещается.

## Routing, blocked и resume

- `plan_review`: `pass` → `implementing`; `changes_requested` → один plan
  rework, повторный — `blocked`; `blocked` → run `blocked`.
- `verify`: `pass` → следующая карточка или `closing`; `changes_requested+code`
  → один card rework; `changes_requested+plan` → `replanning`; `spec`/
  `environment` → `blocked`; `blocked` → `blocked`.
- C12 не ослабляется: любой `blocked`, включая `blocked(environment)`,
  останавливает run; `failed` не пропускает к apply. `blocked` — терминальный
  human checkpoint; `blocked-by-routing` (исчерпан rework, `spec`/`environment`)
  тоже терминален: манифест остаётся `aggregated`, resume возвращает тот же
  `blocked` без сессий.
- Aggregate получает legacy-id (`plan-review` или `verify-<card>`) и
  `attempt = generation`. Поэтому `acceptedCardsEvidence` и `close-report.md`
  видят aggregate без отдельных lookup'ов.

## Артефакты и наблюдаемость

- `fanout-<phase>[-<card>].json` и `.md`: назначения и `focus`, per-node
  verdict/defect/cost/model/sessionID, aggregate и `aggregateHash`, coverage,
  `hashBefore`/`hashAfter`, `fingerprintBefore`/`After`, `n`/`partition`/`seed`/
  `generation`.
- Step artifacts узлов — существующий `step-NN-<stepId>.md` (+ `-attempt-N.md`);
  legacy-имена (`plan-review.md`, `card-NN-*-verification.md`) сохраняются.
- `run.md`: блок `## Fan-out` с таблицей `index | focus | verdict | defect |
  cost | model` и строкой aggregate. Источник — активный манифест и все сводки
  `state.stack.lastFanout` (замена по `(phase, card)`) с dedupe по
  `(phase, card)` и приоритетом активного манифеста. На blocked-прогоне
  активный манифест хранит `index`/`focus`/`state`, поэтому узловые
  `verdict`/`defect`/`cost`/`model` в fan-out таблице могут быть `—`; реальные
  вердикты узлов остаются в штатной таблице Steps. Строка aggregate при
  `aggregated` содержит вердикт.
- Progress: `[stack] plan review node i/N — …` и
  `[stack] verify <card> node i/N — …`; агрегат — отдельная строка.
- Exit codes не меняются: `blocked` — `2`, `failed`/`interrupted` — `1`,
  успех — `0` (если нет pending merge).
- Исключение P7: добавление fan-out блока в `writeRunSummary` меняет только
  рендер `run.md`, но не pipeline/DAG-исполнение.

## `n=1` и ограничения

`n=1` — строгая совместимость: один шаг, старые step id (`plan-review`,
`verify-<card>`), старые артефакты, старый resume и старая стоимость. Никаких
манифестов, pending-слотов, synthetic aggregate и дополнительных сессий.

Ограничения mixed-mode:

- P10: включить fan-out (`n>1`) на legacy-checkpoint, где уже есть одиночный
  слот `plan-review`/`verify-<card>` без сводки, нельзя — `invalid_input` до
  сессии. Проверка выполняется только при эффективном `n>1`.
- P11: вернуться с `n>1` на `n=1` на уже завершённой fan-out-фазе нельзя —
  `invalid_input` до сессии, иначе n=1-ветка переиспользовала бы aggregate как
  одиночный вердикт.

Не поддерживаются: режим B (best-of-N), adapter C1 «план → доска», шарды C2,
aggregate post-merge gate, `card-stack` mini-stack и V1. Live/paid прогоны в
приёмке не используются; доказательство — unit/integration с fake executor.


---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
