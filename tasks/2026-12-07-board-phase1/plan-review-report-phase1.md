VERDICT: fail

# План-ревью phase 1 — board core

> Дата: 2026-12-06
> SPEC: [`SPEC.md`](../SPEC.md) — `Status: confirmed`, `Scope: phase 1 — board core`
> PLAN: [`PLAN.md`](../PLAN.md) — `Status: ready for review — phase 1`
> Baseline: HEAD `60c3c8f`
> Defect class: **plan**
> Метод: проходы 0, A–E3 и F выполнены последовательно в контексте субагента
> `reviewer`; делегирования не было. Мини-стек и Q1/Q3/Q4/Q5 не переоткрывались.

## Итог

**0 [Critical], 1 [Major], 5 [Minor].** План не готов к коду, пока не закрыт
Major 1: главный критерий phase 1 — точное равенство ready-множества графа и
`selectReadyTasks` — не гарантирован на доске с более чем 1000 задач, потому что
`selectReadyTasks` читает `board.list({ teamId, limit: 1_000 })`
(`src/v2/team.ts:408`), а граф по SPEC/PLAN получает полный
`Board.list()`/`list({ teamId })`. План не фиксирует, какой список получает
builder и что делать с этим потолком.

Остальное — тестовые/документационные мелочи; архитектурных противоречий
phase 1 не найдено. Мини-стек в активной части отсутствует.

## 0. Соответствие SPEC

- Сужение scope выполнено: §0 SPEC и §0/Deferred PLAN согласованы; активные
  требования — graph, message, `awaiting_spec`/v6, CLI, README/C15.
- Non-goals SPEC §7 не нарушены: нет `flow`, `stack_run`, `card.json`,
  `card-stack`, approval hash, cost reconciliation, Q1/Q3/Q4/Q5, baseline
  team run, внутренних карточек и внешнего merge/accept мини-стека.
- Каждый acceptance-пункт SPEC §9 имеет карточку и проверку, кроме явно
  отмеченных ниже: `--board-message` на `awaiting_spec` (Minor 2) и точный
  parity-тест на реальной v6-доске с `awaiting_spec` (Minor 5).

## A–E3 (кратко)

- **A. Логика и поверхность атаки.** Новые входы локальные:
  `--board-graph` (+`--board-status`, `--board-team`), `--board-message`
  (+`--board-id`, `--board-actor`), `--board-task await-spec|spec-ready`.
  Новых сетевых путей, ролей, токенов, scopes и зависимостей нет. Read-only
  команды открывают доску через `openBoard(..., { readonly: true })`; доска
  остаётся доверенной (SPEC §3, README «Границы доверия»). Валидация входа
  описана на границе CLI/Board.
- **B. Зависимости.** Внутренние: `board-ready.ts` → `board-graph.ts` →
  `cli.ts`; `team.ts` делегирует ready-helper. Циклов импортов в плане нет;
  единственная неоднозначность — `taskIds`/`not_found` (Minor 3). Внешних
  зависимостей не добавляется. Graceful degradation: цикл/missing/invalid JSON —
  диагностика + exit 1; пустая доска — exit 0; v5 — read-only.
- **C. Конкуренция.** `Board.write()` уже использует `BEGIN IMMEDIATE`
  (`board.ts:330-332`); `await-spec`/`spec-ready` — одна транзакция статуса и
  события; `spec-ready` не имеет файлового окна. Read-only команды не пишут.
  Окно между read-only проверкой существования и writable-открытием
  `--board-message`/`--board-task` теоретическое: если доску удалить в этот
  момент, `openBoard` создаст новую; практического риска для phase 1 нет.
- **D. Деплой и кросс-домен.** Деплоя нет; миграция v5→v6 — единственное
  необратимое действие, копия `board.db` описана (Minor 5 — документирование
  в README). Старые `team.json` без `awaitingSpec` читаются как 0; v5
  read-only; V1/`src/dag` не трогаются.
- **E1. Верификация.** Стратегии разнообразны: characterization/parity,
  unit, CLI, integration с fake executor, typecheck, `git diff --check`,
  read-only smoke. Платные live-прогоны не требуются.
- **E2. Scope.** План не расширяет phase 1: `Board.claim` strict parse и
  `dependsOnValid` прямо следуют из SPEC §5.1; `board-ready.ts` — реализация
  общего предиката, а не новая фича. C1–C9 — один заход на карточку, без
  параллельного мини-стека.
- **E3. Дизайн и сложность.** State machine доски описана: `awaiting_spec` —
  отдельный статус, переходы только `backlog ↔ awaiting_spec` и
  `awaiting_spec → cancelled`; claim/lease не создаются. Один writer —
  `Board`; `SPEC.md` не читается. Бюджет сложности соблюдён: один helper, один
  builder, rebuild одной таблицы; без нового уровня иерархии. Альтернативы в
  §1.7 обоснованы. Замечания к контракту helper — Minor 3, к v4-тексту — Minor 4.

## F. Находки

### Major

1. **[Major] Ready parity ломается на доске >1000 задач: `selectReadyTasks` и граф получают разные списки задач.**
   - Где: `PLAN.md` C1 (ready-helper, parity-тест), C2 (`buildTeamGraph`/CLI);
     `SPEC.md` §5.1 «Ready — тот же предикат», §9 «Граф»; код:
     `src/v2/team.ts:408` — `board.list({ teamId, limit: 1_000 })`,
     `src/v2/board.ts:821-846` — `list` без limit по умолчанию.
   - Суть: `selectReadyTasks` строит `byId` и `done` только по первым 1000
     задачам команды (сортировка `priority DESC, created_at ASC`). Граф по
     SPEC §5.1 и PLAN C2 берёт `Board.list()`/`list({ teamId })` без потолка.
     На доске >1000 задач:
     - `done`-зависимость, не попавшая в первые 1000, не видна
       `selectReadyTasks`; граф видит её `done` и может пометить зависимую
       задачу `ready`, которую team не возьмёт;
     - ready-задача за пределами первых 1000 попадает в `team.ready` графа,
       но отсутствует в `selectReadyTasks`.
     Это прямое нарушение главного критерия SPEC §9 и инварианта §8.3
     «один ready-предикат»; parity-тест на малой доске этого не ловит.
   - Почему важно: long-lived доска с `prune` 30/90 дней реально может
     перевалить 1000 задач; пользователь увидит ready, а `--team-run` её не
     возьмёт. Это ровно класс «граф врёт», который phase 1 должен устранить.
   - Что исправить: зафиксировать один источник списка задач команды —
     например, `listTeamTasks(board, teamId)` с тем же limit, который
     используют `selectReadyTasks`, `planTeamTasks` и graph; либо убрать
     `limit: 1_000` из `selectReadyTasks` и явно принять изменение поведения
     team. Добавить parity-тест на 1001 задаче: done-зависимость и ready-задача
     за пределами потолка; проверить `team.ready`, `nodes[].ready` и порядок.
     Если граф сознательно показывает всю доску — это должно быть записано в
     SPEC/PLAN, а не следовать из кода.

### Minor

2. **[Minor] `--board-message` на `awaiting_spec` не имеет отдельного теста, хотя это acceptance-пункт.**
   - Где: `SPEC.md` §9 «Заметка» («разрешено на `blocked`/`done`/`cancelled`/
     `awaiting_spec`»), §5.3 («`--board-message` на `awaiting_spec` разрешён»);
     `PLAN.md` C3 тесты — только `blocked`/`done`/`cancelled`; C5/C7 тесты
     сообщений на `awaiting_spec` не добавляют.
   - Суть: `addHumanMessage` по плану не проверяет статус, поэтому поведение,
     вероятно, будет верным. Но если исполнитель добавит в метод проверку
     статуса (по аналогии с переходами), все текущие тесты останутся зелёными,
     а acceptance-пункт сломается.
   - Что исправить: в C5 (после v6) или C7 добавить тест: карточка в
     `awaiting_spec` → `--board-message` → статус не изменился, событие
     `task/human-message` есть, `--board` печатает заметку в блоке.

3. **[Minor] `readyTasks(tasks, { taskIds?, now? })` с `not_found` конфликтует с запретом `board-ready.ts` импортировать `team.ts`.**
   - Где: `PLAN.md` C1 «Что?» (валидация `taskIds` с `not_found`) и §1.4
     («`board-ready.ts` не импортирует `board.ts`/`team.ts`, чтобы не создать
     цикл»); текущий `TeamError("not_found", …)` живёт в `team.ts:68`.
   - Суть: чистый helper не может бросить `TeamError`, не нарушив границу;
     если он бросит свой `Error`, `selectReadyTasks` потеряет контракт
     `not_found` для `--team-tasks`. План не говорит, где остаётся валидация.
   - Что исправить: оставить проверку `taskIds` в `selectReadyTasks` (helper
     принимает уже выбранные кандидаты и `now`), либо определить локальный
     `ReadyError` и явно транслировать его в `TeamError` на границе `team.ts`.
     Это не блокирует C1, но должно быть решено до кода.

4. **[Minor] C4 неверно описывает v4-путь: `model` в v4 не nullable-колонка, а отсутствует; порядок `ensureBoardTaskColumns` → v6-rebuild не зафиксирован.**
   - Где: `PLAN.md` C4 «Что?» («`COALESCE` для `model` (v4-путь, nullable
     `model`)») и «Как?» шаг 1; `src/v2/store.ts:147-155` — v5 добавляет
     колонку через `ensureBoardTaskColumns`, v4 её не имеет; старый тест
     `board.test.ts:105-128` удаляет `model` и ставит `user_version=4`.
   - Суть: `INSERT ... SELECT ... COALESCE(model, …)` упадёт, если колонки
     `model` ещё нет. Существующий `migrate` вызывает `ensureBoardTaskColumns`
     до версионной ветки; план должен явно потребовать, чтобы v6-rebuild шёл
     после этого, либо копировать `NULL AS model` для v4. Тест C4 это поймает,
     но текст плана вводит исполнителя в заблуждение.
   - Что исправить: переформулировать «v4: колонки `model` нет; v5 добавляет
     nullable; rebuild выполняется после `ensureBoardTaskColumns`» и оставить
     v4→v6 тест с проверкой `model IS NULL`.

5. **[Minor] C8 не разводит stack-фазу `awaiting_spec` и board-статус `awaiting_spec`; не описана процедура копии `board.db` перед миграцией.**
   - Где: `PLAN.md` C8 «Что?»; `SPEC.md` §5.3 («перед первой миграцией
     рабочей БД — копия `board.db`»), §9 «CLI, документация»; существующий
     `src/v2/README.md:129-151, 353-358` уже использует `awaiting_spec` для
     stack-фазы и `--approve-spec`, а новая phase 1 вводит другой
     `awaiting_spec` (board-статус) с `spec-ready`.
   - Суть: README после C8 может содержать два разных `awaiting_spec` без
     явного разделения; читатель решит, что board-статус лечится
     `--approve-spec`. Плюс C4 требует копию БД, но C8 не перечисляет её в
     README; C4 говорит «процедура в README/карточке C4», а карточка C4 — не
     пользовательская документация.
   - Что исправить: в C8 явно добавить абзац «stack `run.json.phase` ≠
     board `awaiting_spec`; board-статус снимается `spec-ready`, stack-фаза —
     `--approve-spec`» и строку про backup `board.db` перед первой миграцией.
   - Дополнительно (Minor 5b, traceability): точный acceptance «parity на
     доске с `awaiting_spec`» сейчас покрыт C1 unit (fake `ReadyCandidate`),
     C6 team-тестом и C7 filter-тестом, но не одним parity-тестом на реальной
     v6-доске. Поведение закрыто, отдельного теста нет; при правке C1/C5
     дешево добавить.

## Покрытие acceptance SPEC §9

| Критерий SPEC §9 | Карточка / проверка | Статус |
|---|---|---|
| Ready-множество и порядок = `selectReadyTasks` на доске с done/backlog/blocked/`awaiting_spec`/просроченным claimed | C1 parity + C1 unit на `ReadyCandidate("awaiting_spec")`; C7 filter | **PASS на малой доске; GAP >1000 (Major 1)** |
| Живой claimed не ready; просроченный lease ready; `awaiting_spec` не ready | C1 unit; C7 после v6 | PASS |
| Граф печатает слои, ready, waiting, mermaid; все рёбра, `n0…`, экранирование | C2 mermaid/text тесты | PASS |
| `--json` парсится; `teams/nodes/edges/layers/ready/waiting/cycles/diagnostics`; `boardCreated`; нет `flow` | C2 | PASS |
| `--board-status blocked,review`: только эти статусы; ready-флаги узлов не меняются; скрытые зависимости не missing | C2 | PASS |
| `--board-status awaiting_spec` после v6 | C7 | PASS |
| Цикл self-loop и A↔B → exit 1, `cycle:`, JSON `cycles`/diagnostic | C1 + C2 | PASS |
| Missing dependency и битый `depends_on_json` → diagnostic, exit 1, не ready | C1 + C2 | PASS |
| Пустая доска/нет БД → exit 0; `.deus` не создан; `user_version`/события не изменены | C2, C9 | PASS |
| v5-доска: `--board-graph` read-only без миграции | C2, C4, C9 | PASS |
| `--board-message` пишет ровно `task/human-message`; `task/message` отдельно | C3 | PASS |
| Статус не меняется; разрешено на `blocked`/`done`/`cancelled`/`awaiting_spec`; пустой текст/неизвестный id → exit 1 | C3 покрывает blocked/done/cancelled; **`awaiting_spec` — нет теста** | **NOTE (Minor 2)** |
| `block → --board-message → retry` → заметка до `Цель:`; `gate failed` не попал | C3 integration | PASS |
| `--board` до 3 заметок; после рестарта на месте | C3 | PASS |
| `--board-message` без `.deus` → `not_found`, exit 1, `.deus`/`board.db` не созданы | C3 | PASS |
| `--board-message` без сессии/wake/расхода; `--board` read-only | C3 | PASS |
| v5→v6: строки/статусы/индексы/`execution_ref`/`model`; повторное открытие идемпотентно | C4 | PASS |
| v4→v6; старый v4-тест `board.test.ts` | C4 | PASS (см. Minor 4) |
| `PRAGMA table_info` без `flow`/`stack_run`; CHECK принимает `awaiting_spec` | C4 | PASS |
| `await-spec` из backlog; `spec-ready` → backlog, `attempt` не изменён; `cancel`; запрещённые переходы | C5 | PASS |
| `spec-ready` без файла SPEC; без модели/сессии/расхода | C5 | PASS |
| Team: `awaiting_spec` не создаёт сессию, не в `waiting`, `awaiting_spec=<n>`, exit 2; только такие — тоже exit 2; `team.json.status=waiting`; `summary.awaitingSpec=n`; старый 0; битый `invalid_checkpoint` | C6 | PASS |
| `awaiting_spec` + ошибка/потолок → `failed`, exit 1 | C6 | PASS |
| `--resume` не меняет паузу; обычный resume продолжает другие; `closeTeam` отказывает | C6 | PASS |
| `--board` блок `awaiting spec` с `spec-ready`, без пути к SPEC/`spec: missing`, read-only | C5 | PASS |
| `--board-graph` показывает `awaiting_spec` статусом и фильтрует | C7 | PASS |
| `--board-flow` отсутствует в help/README; `flow`/`stack_run` нет в схеме | C4, C7, C8 | PASS |
| CLI help/README: ровно phase 1-флаги; блок `awaiting spec` описан | C7, C8 | PASS |
| README «Доска задач»: `awaiting_spec`, graph, message, v6, exit 2 | C8 | PASS (см. Minor 5) |
| `SYSTEM_INVARIANTS.md` C15 | C8 | PASS |
| `npm run typecheck`; полный `npm test`; `git diff --check` | C9 | PASS |
| Unit/CLI-тесты не создают `.deus` у read-only и не делают платных вызовов | C2, C3, C9 | PASS |

## Структурная проверка

| Проверка | Результат |
|---|---|
| Карточки `^## C` | 9 (C1–C9) |
| `Type:` | 9 |
| `### Как проверить` | 9 |
| Зависимости без циклов | C1→C2; C3→C7/C8; C4→C5→C6; C7→C8; C8→C9; циклов нет |
| Deferred не в активной части | `flow=stack`, `stack_run`, `card.json`, `card-stack`, `spec_hash`, `board-flow` только в §0/§1.7, в исключениях C5/C8/C9 и в `Deferred: phase 2` |
| `Type: mechanical` с известными файлами/образцом | C2 (SPEC §5.1 sample + C1 builder), C7 (C5 API + C3 CLI-паттерн), C8 (docs), C9 (report/commands) — Major нет |

## Спорные места планировщика

1. **`ReadyCandidate.status: string`** — принимаю. `BoardTask.status` остаётся
   `BoardStatus`; helper — allowlist (`backlog`/просроченный `claimed`), новый
   статус не ready по построению. Второго источника истины нет. Ослабление
   типизации ограничено входом чистого helper'а и fail-closed. Отдельно —
   Minor 3 про `taskIds`.
2. **C1/C5 split** — критерий «`awaiting_spec` не ready» закрыт C1 unit
   (`ReadyCandidate`), C6 team-тестом и C7 graph/CLI-тестом после v6. Точный
   parity-тест на реальной v6-доске с `awaiting_spec` не выделен; это
   traceability-мелочь, не Major.
3. **`TaskRunResult` не расширяется** — верно. `awaiting_spec` — не результат
   задачи, а агрегат доски; `TeamRunResult.awaitingSpec` и
   `team.json.summary.awaitingSpec` — правильный уровень. Контракт не теряется.
4. **`await-spec`/`spec-ready` без доски → `not_found`** — SPEC явно требует
   это только для `--board-message`, но план строже и не создаёт `.deus` на
   переходе, который не может удаться. Противоречия нет; стоит записать как
   осознанное допущение.
5. **`--board-status awaiting_spec` до v6** — принимаю: фильтр-проекция,
   allowlist не является проверкой схемы. После v6 C7 проверяет реальные
   строки; раннее принятие значения не маскирует отсутствие статуса.
6. **C5 render vs C7 help** — правка `showBoard` одна (C5); C7 трогает только
   help/взаимоисключения. Двух правок одной функции нет.

## Архитектурные допущения и условия их нарушения

- **Потолок 1000 задач — часть team-вселенной.** План держится, только если
  граф получает тот же список, что `selectReadyTasks`. Если граф получает
  полный `Board.list()`, Major 1 становится реальным расхождением; если
  `selectReadyTasks` перестаёт caps'ить — меняется поведение team на больших
  досках, что нужно явно принять.
- **Доска доверенная.** `--board-message`, `await-spec`, `spec-ready` — UX-гейт,
  не граница безопасности; `SPEC.md` пишет человек, доска его не читает.
- **Read-only команды не создают `.deus`.** Проверка существования до writable
  открытия — единственная защита; окно гонки с удалением доски теоретическое.
- **Старые данные совместимы.** v5/v4 мигрируют, старые `team.json` без
  `awaitingSpec` читаются как 0; обратный downgrade не поддерживается.
- **Платных прогонов в phase 1 нет.** Unit/integration с fake executor —
  основной гейт; live smoke не требуется.

## Что исправить до кода

1. **Major 1:** выбрать и зафиксировать один список задач команды для
   `selectReadyTasks`, `planTeamTasks` и `buildTeamGraph` (общий helper с тем
   же limit либо снятие caps'а); добавить parity-тест на 1001 задаче с
   done-зависимостью и ready-задачей за потолком.
2. **Minor 2:** добавить тест `--board-message` на `awaiting_spec` (C5/C7).
3. **Minor 3–5:** уточнить владельца `not_found` для `taskIds`; исправить
   формулировку/порядок v4→v6 (`model` отсутствует, rebuild после
   `ensureBoardTaskColumns`); в C8 развести stack-фазу и board-статус
   `awaiting_spec` + документировать backup `board.db`.

После закрытия Major 1 нужен точечный повторный проход по C1/C2; остальные
Minors не блокируют C1–C3, но должны быть закрыты до C4/C8.
