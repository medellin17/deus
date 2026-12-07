# Code verification — C8 phase 2a (team recovery / routing / ordering / cross-run)

- Repo: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- Baseline: HEAD `9e1a07c` + незакоммиченные C1–C8
- SPEC: `SPEC.md` (`confirmed`), §3.4, §5, §6, §7.3, §8.1–8.2, §11.3(2a)
- PLAN: `PLAN.md`, `Status: accepted — phase 2a`, C8 отмечена
- Первичная проверка: 2026-12-07 (найдены 2 дефекта)
- Повторная проверка после rework: 2026-12-07 (дефекты закрыты, verdict `pass`)

## Verdict

**pass**

```text
Defect class: none
```

Оба дефекта первичной проверки воспроизведены повторно на fake executor и
закрыты в коде. Targeted 135/135, полный `npm test` 965/965, typecheck 0,
`git diff --check` 0. C9+ не начаты, phase-1 не сломана.

## Re-verify (2026-12-07, после rework)

### Что изменилось

- `src/v2/team.ts`: новая функция `blockRunningCard` (CAS-запись
  `card.status=running → blocked` с одним re-read после конфликта); в
  `runStackTask` кейс `blocked/failed/interrupted` вызывает её **до**
  `board.block`, при ошибке CAS доска не блокируется, возвращается `error`.
- `src/v2/team.ts`: в `recoverStackTasks` проверка
  `if (task.status === "blocked") continue;` перенесена **до** ветки
  `phase === "implementing"` и до общего `running`-блока.
- `src/__tests__/v2/team.test.ts`: добавлены два теста —
  «leaves a blocked staging card alone instead of blocking it again» и
  «blocks the card with the board when a guard stops after retry».

### Closure дефекта 1 — повторный `board.block` на валидном blocked

Код: `team.ts:1607` `if (task.status === "blocked") continue;` стоит перед
`card.phase === "implementing"` (`team.ts:1609`). Для blocked-карточки recovery
больше не вызывает `board.block`.

Evidence:
- новый тест 3049–3085: `result.errors=0`, `result.blocked=0`, exit 0,
  статус `blocked`, число `task/blocked`-событий не изменилось, `fileHash`
  card.json не изменился.
- Smoke A (blocked + `implementing/blocked` + следующий `runCodingTeam`):
  `SMOKE-A board: blocked card: blocked`, `errors: 0`, `exit: 0`,
  progress без `stack recovery failed` → **DEFECT CLOSED**.

### Closure дефекта 2 — пара board `blocked` + card `running` после guard

Код: `team.ts:835–850` — `blockRunningCard(...)` до `board.block`; при
`cardError !== undefined` возвращается `status="error"` **без** `board.block`.
`blockRunningCard` (`team.ts:631–663`) читает card, пишет `status=blocked` через
CAS (`writeCard` + `expectFileHash`), при `CardConflictError` делает один
re-read, при повторном конфликте возвращает ошибку.

Evidence:
- новый тест 3087–3127: после `retry` и mismatch SPEC —
  `board=blocked`, `card.status=blocked`, `stackCalls=0`, reason содержит
  `SPEC.md changed after approval`, явная проверка `card.status !== "running"`.
- Smoke B (planning + approval, SPEC изменён, block+retry, затем прогон):
  `SMOKE-B board: blocked card: blocked phase: planning`, exit 2 →
  пары `blocked`+`running` нет → **DEFECT CLOSED**.
- CAS-неудача: путь «`cardError` → `error` без `board.block`» проверен по коду
  (`team.ts:841–850`); отдельным e2e-тестом не исполнялся (см. «Что не проверено»).

### Команды re-verify

| # | Команда | Exit | Результат |
|---|---|---|---|
| R1 | `npm run typecheck` | 0 | `tsc --noEmit`, без вывода |
| R2 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `tests 135 / pass 135 / fail 0` |
| R3 | `npm test` | 0 | `tests 965 / pass 965 / fail 0` |
| R4 | `git diff --check` | 0 | пробельных ошибок нет |
| R5 | `grep -n "blockRunningCard\|status === \"blocked\"" src/v2/team.ts` | 0 | `blockRunningCard` L631; вызов L841; `status === "blocked"` L1607 |
| R6 | Smoke A: blocked + card `implementing/blocked` → `runCodingTeam` | 0 (скрипт) | `errors: 0`, `exit: 0`, card/board `blocked`, без второго block |
| R7 | Smoke B: retry, `phase=planning` + approval, SPEC изменён | 0 (скрипт) | `board: blocked card: blocked phase: planning`, exit 2, пары нет |

## Первичная проверка (2026-12-07) — историческая часть

### Найденные дефекты (оба закрыты rework'ом)

1. **Валидная blocked-карточка со staging ломала каждый следующий прогон.**
   `recoverStackTasks` обрабатывал `card.phase=implementing` для `blocked` как для
   `running` и вызывал `board.block(...)`; `Board.block` из `blocked` бросает
   `invalid_transition`, исключение пушилось как `status="error"`, давая
   `summary.errors>0`, `run.status=failed`, exit 1.
   *Закрыто*: проверка `blocked` перенесена до implementing.

2. **C7-note не закрыт: durable пара board `blocked` + card `running`.**
   В `runStackTask` кейс `blocked/failed/interrupted` делал только `board.block`.
   Guard-ветки `card-stack.ts` (SPEC/PLAN mismatch до сессии) возвращают
   `blocked(card, ...)` при `card.status=running`, оставляя запрещённую пару.
   *Закрыто*: `blockRunningCard` CAS-записью переводит card в `blocked` до
   `board.block`; при неудаче доска не блокируется.

### Первичный evidence (для истории)

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit` |
| 2 | `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `tests 133 / pass 133 / fail 0` |
| 3 | `npm test` | 0 | `tests 963 / pass 963 / fail 0` |
| 4 | `git diff --check` | 0 | чисто |
| 5 | Smoke A (старый код) | 0 (скрипт) | `errors: 1 exit: 1`, `cannot block a task in status blocked` → defect |
| 6 | Smoke B (старый код) | 0 (скрипт) | `board: blocked card: running` → defect |

## Соответствие C8 (acceptance, итог после rework)

| Пункт | Статус | Evidence |
|---|---|---|
| session-путь без регрессии | PASS | тест «keeps the session path untouched»; полный `npm test` 965/965 |
| stack без runtime → `invalid_input`, exit 1, без мутаций | PASS | тест «refuses a stack card without a runtime»; CLI `TeamError`→exit 1 (`cli.ts:2276–2278`) |
| n2: flow-guard раньше cost-guard | PASS | тест «orders the flow guard before the cost guard (n2)»; проверка до `planTeamTasks`/claim (`team.ts:1632–1643`) |
| session + stack с неизвестным assignee | PASS | тест «runs a session card even when a stack card has an unknown assignee»; `planTeamTasks` пропускает `flow !== session` |
| attach после start; init card до executor | PASS | тест «attaches after start…»: card `phase=discover` уже внутри executor |
| cross-run B: каталог A, без второго attach/card | PASS | тест «cross-run B…»; `stackRun = task.stackRun ?? options.runId` |
| R1(a): missing card + пустой каталог → `recoverStack` → backlog | PASS | тест R1(a); 0 `task/blocked`, один discover |
| R2(б): blocked + `stack_run` без card → backlog | PASS | тест R2(b) |
| R2(в): повторный `recoverStack` на backlog — no-op | PASS | тест R2(c) |
| R2(г): backlog продолжает тот же checkpoint | PASS | тест R2(d) |
| R1(д): awaiting_spec recovery → `awaitSpec` | PASS | тест R1(d) |
| артефакты/битый/чужой card → blocked, без сессии | PASS (частично) | тест «blocks artifacts… broken card»; чужой card идёт тем же `CardCheckpointError`-путём |
| `implementing/running` → блокировка staging | PASS | тест «normalizes a running implementing card…» |
| retry/cancel сохраняют `stack_run`; reset очищает | PASS | тест «retry and cancel keep stack_run; reset-stack clears it» |
| recovery до `selectReadyTasks` | PASS | `team.ts:1771–1775` до `selectReadyTasks` L2019 |
| нет промежуточного durable `blocked` | PASS | `board.recoverStack` одним вызовом; тесты R1(a)/R2(b) |
| валидный blocked не трогается | PASS | новый тест 3049–3085 + Smoke A |
| `plan_accepted` не блокирует доску (C9) | PASS (по коду) | `runStackTask` возвращает `skipped` без `board.block` |
| C7-note: нет пары board `blocked` + card `running` | PASS | новый тест 3087–3127 + Smoke B |

## Границы и регрессии

- **C9+ не начаты:** в `PLAN.md` `Status: [x]` есть только у C1–C8; C9–C12 без
  отметки. `plan_accepted` по-прежнему только `skipped`.
- **Phase 1:** `npm test` 965/965 (включая V1 и board phase 1), регрессий нет.
- **CLI:** `cardStack` в `cli.ts` не передаётся (feature off); live stack-flow
  отклоняется, как требует 2a.
- **Контракты:** `Board` не читает card; `card-checkpoint` не пишет board;
  recovery и `runStackTask` используют `Board.recoverStack`/`awaitSpec`/`block`
  и `readCard`/`writeCard`/CAS. Второго писателя нет.
- **Скрытое состояние:** recovery стал идемпотентным для
  `blocked+implementing`; `blockRunningCard` идемпотентен
  (`status !== "running"` → no-op).
- **Doc drift (info, не блокирует):** `PLAN.md:1182` в статусе C8 всё ещё
  указывает «team+cli 133 tests», после rework их 135. Поведение не затронуто;
  правка — при следующем обновлении PLAN (не входит в rework).

## Что не проверено

- Live paid-прогоны — запрещены условием; использован fake executor и
  `/tmp/opencode`.
- Чужой card (`taskId`/`stackRun` mismatch) — отдельным e2e-тестом не покрыт;
  проверен по коду (тот же `CardCheckpointError` → `blocked`).
- CAS-неудача `blockRunningCard` (два конфликта подряд) — проверена по коду:
  возврат `error` без `board.block`; детерминированно воспроизвести конфликт
  без подмены часов/файловой гонки нельзя, отдельного теста нет.
- Реальный SIGKILL в окнах attach↔card / card↔awaitSpec не симулировался;
  окна проверены тестами со stale lock/crash marker.
- `--resume` с тем же `runId` для stack-карточки (§11.3 2a) не выделен отдельным
  C8-тестом; покрыт общими resume-тестами phase 1.

## Итог по проходам

- **F (соответствие плану):** все пункты «Что?»/«Как?» C8 реализованы, оба
  замечания первичной проверки закрыты; лишнего кода вне C8 нет.
- **G (регрессии):** полный набор зелёный, session-путь и phase-1 не изменились,
  контракты Board/card-checkpoint соблюдены, новых зависимостей нет.
- **H (качество):** ошибки не глотаются, при CAS-сбое возвращается явный `error`,
  файловые эффекты ограничены cardDir; наблюдаемость через `onProgress`.
