# Deus: параллельный fan-out (режимы A/B/C)

> Статус: **A реализован (C17, commit 8dc45a9); B реализован (C19); C1 — дизайн, кода нет; C2 исключён.** Ревью 2026-12-09: 4 Critical / 10 Major
> учтены (см. §12 «Что исправлено после ревью»).
> Дата: 2026-12-09.
> Решение: нужны все три режима — A (read-only review/verify), B (best-of-N план),
> C (параллельная реализация); независимые opt-in режимы, которые можно миксовать.
> Связанные: [`DESIGN-LONG-HORIZON.md`](DESIGN-LONG-HORIZON.md) §8,
> [`DESIGN-BOARD-IDEAS.md`](DESIGN-BOARD-IDEAS.md),
> [`DESIGN-CONDUCTOR-MODE.md`](DESIGN-CONDUCTOR-MODE.md),
> [`SYSTEM_INVARIANTS.md`](SYSTEM_INVARIANTS.md), [`src/v2/README.md`](src/v2/README.md).

## 1. Задача

Прогнать одну фазу несколькими агентами параллельно и свести результат
детерминированно:

- **A** — 2–3 ревьюера/верификатора на узкие области или углы.
- **B** — 2–3 планера: из N планов получить один.
- **C** — несколько исполнителей, только там, где это не мешает.

## 2. Что уже есть (ПОДТВЕРЖДЕНО по коду)

| Кирпич | Где | Что реально даёт |
|---|---|---|
| Stack с вердиктами | `stack.ts`, `card-stack.ts` | фазы `plan_review` и `verify` уже парсят strict verdict (`parseVerdict` только в `stack.ts` и `card-stack.ts`); overlay read-only (`stackPermissions("reviewer"|"verifier")` → `READ_ONLY_RULES`, `src/v2/roles.ts`) |
| Параллельные change-карточки | `team.ts:84-85` | `DEFAULT_MAX_PARALLEL=3`, `MAX_PARALLEL=8`, свой worktree на задачу, serial `mergeLock`, post-merge gate на HEAD |
| Swarm | `swarm.ts:589-624` | **последовательные** read-only узлы (один `executor.run` за итерацию, `maxIterations`), JSON-отчёт; переиспользуемы `READ_ONLY_RULES`, `gitFingerprint`, sweep артефактов |
| План | `stack-plan.ts` | `StackPlan { goal, cards[] }`, `MAX_CARDS=8`; карточка: `id/title/why/what/how/dependsOn/degradation/checks/rollback/kind?` — **нет** `acceptance`/`risks`/`workspace` |
| Строгий вердикт | `verdict.ts:83` | один JSON-объект, fail-closed; `pass`→`none`, `changes_requested`→`code|plan|spec`, `blocked`→`code|spec|environment` |

Чего **нет** в коде (важно): Pipeline DAG (кирпич 2) не реализован — `pipeline.ts`
последовательный цикл, параллельного executor/join нет; `PlanNode.workspace.allow/deny`
из §8.2 — только дизайн; `AgentWorkspace` = `inherit|read-only|path`, где `path`
лишь меняет cwd (`workspace.ts:38-69`), а не границу записи.

## 3. Хост режимов

Режимы не живут в несуществующем слое.

| Режим | Хост | Почему |
|---|---|---|
| **A** | **stack**: фазы `plan_review` и `verify` | там уже strict verdict + read-only overlay; N сессий внутри фазы |
| **B** | **stack**: фаза planning | `plan.json`/hash и `planRework` уже там |
| **C** | **team/board**: отдельный run kind | change-параллель уже в `--team-run` (свой worktree, serial merge); склеить нельзя (`cli.ts:672-687`: `--team-run` несовместим с `--pipeline`) |

Pipeline DAG — будущий слой (`DESIGN-LONG-HORIZON.md` §8, кирпич 2), в этом
документе не хост. Если A/B позже переедут в него — отдельный SPEC.

## 4. Общая модель: fan-out + fan-in

```text
fan-out:  N × ExecuteStep(role, partition|seed)  ──┐
                                                    ├─► fan-in = чистая функция в коде
fan-in:   validated JSON от каждого узла      ─────┘        └─► один валидный артефакт
```

- **N и seed задаёт человек** (флаг/конфиг), не LLM.
- **fan-in — код.** Модели дают только strict JSON; сведение/дедуп/выбор —
  детерминированная функция, проходящая `parseVerdict`/валидацию схемы.
- **N ограничен** (`n ∈ 1..5`, дефолт 1 = выкл); с team-`maxParallel` (≤8) не
  смешивать (см. §9).
- **Бюджет:** preflight **всех** сессий фазы (N + fan-in-агент) до первой сессии;
  лимит проверяется между волнами; unknown cost — fail-closed.
- **Partial fail:** невалидный JSON/таймаут узла → узел `failed`, фаза не
  становится `pass` (см. таблицу A).
- **Hash guard:** SHA-256 артефакта до и после fan-out; fingerprint дерева как в
  swarm — обязательный evidence (§10).
- **Checkpoint:** состояние по id узла, `*.attempt-N`; resume пропускает
  `succeeded`, повторяет `interrupted` (`DESIGN-LONG-HORIZON.md` §8.4).

## 5. Режим A — read-only fan-out в stack

**Что.** N ревьюеров (`plan_review`) или N верификаторов (`verify`) над одним
артефактом; деление `area` (по карточкам/файлам) или `angle` (spec-контракт,
регрессии, состояние/гонки, безопасность).

**Host.** `stack.ts` фазы review/verify; read-only overlay, `gate evidence` даёт
runner, узел не запускает изменяющих команд.

**Fan-in — полная функция (агрегат обязан проходить `parseVerdict`):**

| Исход узлов | Aggregate | Defect |
|---|---|---|
| все `pass` | `pass` | `none` |
| любой `blocked` | `blocked` | precedence §5.1 |
| любой `changes_requested` (и нет `blocked`) | `changes_requested` | precedence §5.1 |
| любой узел `failed` (invalid JSON / timeout) | фаза `failed` | — (fail-closed) |
| покрытие неполное (area: узел не отработал) | `blocked` | `environment` |

**5.1. Precedence aggregate defect:** `spec > environment > plan > code`. Берётся
самый сильный по этому порядку; он и определяет routing C12 (`stack.ts`).

**5.2. Покрытие.** `angle`-партиция покрывает артефакт по построению (каждый
видит весь дифф). `area`-партиция покрывает только при успехе всех узлов; любой
`failed`/`blocked(environment)` делает покрытие неполным → `blocked`. Ложный
`pass` из-за дырки в покрытии запрещён.

**5.3. Сведение.** Findings дедуп по `(file,line,problem)`, severity = максимум,
`required_change` при конфликте — от сильнейшего узла; `evidence` конкатенировать
без дублей; findings отсортировать канонически (`severity, file, line`). Aggregate
обязан проходить `parseVerdict` (поэтому `blocked` с finding/evidence, а не пустой).

**C12.** Любой `blocked` (включая `environment`) останавливает run — как в
`invariants/stack.md` (C12). Правило gemini-skills «environment с независимым
evidence не блокирует» здесь **не применяется**: это другой стек.

**Не synthesis-агент.** `join: synthesize` из §8.2 не используем для fan-in:
aggregate — код. Если нужен синтез текста, это отдельный валидируемый шаг.

**DoD.** 3 ревьюера и 3 верификатора на фикстуре; aggregate детерминирован и
проходит `parseVerdict`; таблица §5 покрыта тестом на каждую строку (в т.ч.
`[pass, blocked(environment)]` → `blocked`); fingerprint до/после совпадает;
стоимость по узлу.

## 6. Режим B — best-of-N план (stack planning)

**Что.** N планеров дают N кандидатов `StackPlan`; выбирается один.

**Кандидат.** Artifact на кандидата (idx) + `usage/attempts`; схема — существующий
`StackPlan` (не `PlanNode`). Невалидный кандидат: **исключить** из выбора, если
остальных ≥1 и они валидны; иначе фаза `failed`.

**Выбор (решить до SPEC, но детерминизм обязателен):**

| Вариант | Как детерминируется |
|---|---|
| Code-ранжирование по фиксированной рубрике | judge даёт строгие scores (validated schema), выбор и tie-break — код по `id` |
| Синтез-merge | отдельный валидируемый шаг + reviewer, а не «доверься модели» |
| Человек | durable checkpoint: exit 2, `--resume`, кандидаты на диске |

**DoD (суженный).** При одинаковых выходах планеров и судьи победитель одинаков
(выбор — код); судейский JSON валидируется и fail-closed; runner пишет **только**
выбранный `PLAN.md`/`plan.json` и plan hash; счётчики `planRework`/`planLimitRework`
под N описаны и протестированы. Репродуцируемость самой судейской модели **не**
обещается — она фиксируется в артефакте.

## 7. Режим C — параллельная реализация (team/board)

### C1 — adapter «план → доска» (не «уже есть»)

`--team-run` читает **доску**, не `PLAN.md` (`team.ts:902`); session-task теряет
`kind/dependsOn` (`team.ts:1995`), stack-task запускает вложенный mini-stack. Значит
нужен adapter, а не «связать»:

- кто создаёт задачи из принятого плана (карточка → board task), какой flow
  (`session` vs `stack`), как переносятся `depends_on`, `kind`/роль, plan hash/snapshot;
- поведение при изменении плана (invalidate / re-create);
- параллель только по слоям `dependsOn`; для карточек одного слоя — проверка
  **непересечения файлов** по плану/диффу; иначе последовательно (§8.6: не скрывать
  file deps).

### C2 — шарды одной карточки: убрано

`workspace.allow/deny` в коде нет; `path` не запрещает писать вне каталога; один
worktree на карточку. Два писателя в одном дереве запрещены (§8.1/§8.6). C2 —
спекулятивно, вне scope (если возвращать — отдельный SPEC на изоляцию шардов).

### Aggregate post-merge gate

Per-card gate есть; aggregate (после нескольких merge) нет. Политика (§8.6-safe):
прогон останавливается `blocked` с evidence (диапазон коммитов, failing команда);
автоматический revert диапазона/bisect — отдельное решение. Baseline, exit code и
тест «3 карточки, падение агрегата» — в DoD.

**DoD.** Adapter создаёт задачи с `depends_on` и без file-overlap в слое; serial
merge + post-merge gate каждого; падение одной изолировано (тест `team.ts`
«one failing stack card is isolated»); aggregate-провал → `blocked` + evidence.

## 8. Миксование и границы прогонов

B и A-review живут в **stack** run; C — в **team** run; это разные run kind, склеить
их CLI нельзя (`cli.ts:672-687`). Комбинация B+C+A — это **handoff**, а не один
прогон:

- контракт handoff stack→team: артефакт плана, plan hash, exit code, что происходит
  при `--resume` (`invariants/team.md`: team resume отвергает pipeline `run.json`);
- хост A-verify **после** C: в session-flow verifier-фазы нет — либо A-verify остаётся
  в stack-фазе до C, либо нужен новый run kind. **Открытый вопрос.**

Пока не решено — только handoff stack→team и хост A-verify после C; A уже
реализован и закрыт (C17). Рабочие комбинации: A, B, C, B+A (внутри stack),
B→C как handoff; «B+C+A одним прогоном» в DoD не входит.

## 9. Config и валидация

> Реализованы A (C17) и B (C19): `fanout.plan` принимается, но `select` при `n>1` — только `rubric` (остальные значения — `invalid_input` до сессии). Ключ `fanout.implement` в текущем срезе
> отклоняется как `invalid_input` (`src/v2/config.ts`); актуальная схема — [`src/v2/docs/fanout.md`](src/v2/docs/fanout.md).

```jsonc
{
  "fanout": {
    "plan":      { "n": 1, "select": "rubric" },
    "review":    { "n": 1, "partition": "area|angle", "seed": null },
    "verify":    { "n": 1, "partition": "angle", "angles": ["spec", "regressions", "state", "security"] },
    "implement": { "mode": "off|C1", "maxParallel": 3 }
  }
}
```

- Один cap для `n` (`1..5`); `implement.maxParallel` — `team.ts` (`≤8`). Разные
  величины, не смешивать (ревью Minor 14).
- `seed` — partition/раскладка углов, не seed модели.
- `n=1`/`off` = текущее поведение. Никаких новых агентов/прав из плана (§8.6).

## 10. Инварианты, которые режим не ломает

- Один writer на worktree; параллельный change — только в разных worktree.
- Reviewer/verifier в stack read-only (`invariants/stack.md`, C1).
- SPEC/PLAN/plan.json runner-owned + hash guard до/после fan-out.
- Вердикты — strict JSON, fail-closed (`verdict.ts:83`).
- C12: `spec`/`environment` останавливают run.
- Источник истины — контракт + доска + evidence, не план.
- Opt-in, явный `n`; fingerprint дерева как evidence.

## 11. Не-цели

- LLM-дирижёр, сам решающий про fan-out (`DESIGN-CONDUCTOR-MODE.md`).
- Параллельные писатели в одном worktree; C2.
- Неограниченный fan-out, fan-out без бюджета.
- Изменение прав/агентов из плана.
- Один run kind для B и C.

## 12. Что исправлено после ревью

- A переехал из несуществующего Pipeline DAG в **stack** (Critical 1).
- A-verify подчинён **C12**; правило про `environment` убрано; добавлено покрытие
  и полная таблица fan-in (Critical 2, Major 4, 5).
- `join: synthesize` заменён на code-aggregate (Major 6).
- B: выбор детерминирован, DoD сужен, схема кандидата = `StackPlan`, checkpoint
  (Major 7, 8).
- C1 переписан как adapter; C2 убран; aggregate gate политика (Major 3, 10, 11, 12).
- Композиция B/C/A — handoff, хост A-verify открыт (Major 13).
- Cost/preflight/unknown/`cost_not_ready`/resume (Major 9).
- Minors: cap, seed/angles, канонический merge findings/evidence, swarm
  последовательный, hash/fingerprint evidence.

## 13. Открытые вопросы (до SPEC)

1. ~~A: разделение `seed` и раскладка `angles` по N.~~ Закрыт: `seed` только
   ротирует раскладку, пул `angles` — 1–8 (C17; `tasks/2026-12-10-fanout-modeA/`).
2. ~~B: `rubric` vs `synthesis` vs `human`; репродуцируемость судьи.~~ Закрыт: выбран только `rubric`, воспроизводимость судьи-модели не обещается (C19; tasks/2026-12-11-fanout-modeB/ — каталог появится после архивации задачи).
3. C1: mapping plan→board (`session` vs `stack`) и источник file-overlap.
4. Handoff stack→team и хост A-verify после C.
5. Метрика до/после на фикстуре (качество находок и latency).

## 14. Следующие шаги

Приоритет **B → C1** выполнен в части B: B реализован (C19) — поведение в [src/v2/docs/fanout.md](src/v2/docs/fanout.md), инвариант C19 в [invariants/fanout.md](invariants/fanout.md). A закрыт: SPEC/PLAN и evidence — `tasks/2026-12-10-fanout-modeA/` (C17). Следующая задача — C1 (дизайн, кода нет). C2 исключён, не включать.