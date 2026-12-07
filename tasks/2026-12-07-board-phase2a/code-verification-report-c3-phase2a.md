# Verification — C3 phase 2a: `card-checkpoint` (единственный writer `card.json`)

- Task: `2026-12-07-board-phase2`, C3 / SPEC stage 2a
- Repo: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- Baseline: HEAD `9e1a07c` + uncommitted C1–C3
- Scope: `src/v2/card-checkpoint.ts`, `src/__tests__/v2/card-checkpoint.test.ts`; C1/C2 changes (`board.ts`, `store.ts`) только как регрессионный фон
- Date: 2026-12-07
- Verifier: independent subagent; код/тесты/SPEC/PLAN не менялись

## Verdict

**pass** — C3 реализована в границах карточки и плана. Все executed-проверки зелёные; отдельно зафиксирован residual risk по межпроцессному CAS (вне acceptance C3, см. ниже).

Defect class: none

## Executed checks

| # | Command | Exit | Evidence |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, без вывода ошибок |
| 2 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 40`, `pass 40`, `fail 0`, `duration_ms 163` |
| 3 | `npm test` | 0 | `tests 882`, `suites 129`, `pass 882`, `fail 0`, `duration_ms 20398` |
| 4 | `git diff --check` | 0 | пусто |
| 5 | Smoke `/tmp/opencode/c3-smoke.mts` | 0 | `SMOKE PASS: 15 checks, 0 failed` |
| 6 | Stale-approval probe `/tmp/opencode/c3-stale.mts` | 0 | см. раздел «approveSpec / известная заметка» |
| 7 | Cross-process race `/tmp/opencode/c3-race.mts` | 0 | `{"rounds":30,"bothWin":16,"oneWin":14,"none":0,"torn":0}` |

Smoke (15 checks): missing read без `.deus`; 4 варианта traversal (`../`, `/`, пробел, неверный префикс) → `invalid_input`; init → файл + нет `.tmp`; второй init → conflict, файл байт-в-байт; stale CAS → conflict, файл не изменён; два write с одним snapshot последовательно → один win, второй conflict, файл валиден; approve draft→confirmed с точными хэшами; approve no-op без записи; tamper SPEC → `invalid_checkpoint`; битый JSON → `invalid_checkpoint`; `.tmp` не остаётся.

## Acceptance C3

| Пункт C3 | Результат | Evidence |
|---|---|---|
| `cardDirFor` → `.deus/runs/<stackRun>/<taskId>/`; `card.json`; regex `run-…`/`bt-…`; нет `..`/разделителей | pass | tests «card paths»; smoke traversal; код `cardDirFor`/`assertIdentifier` |
| `readCard`: нет файла → `undefined` без создания каталогов; битый JSON/схема/чужой taskId/stackRun/version → `invalid_checkpoint`; `fileHash` = SHA-256 прочитанных байтов | pass | tests «readCard» (8); smoke missing/corrupt; test exact-bytes hash |
| `writeCard` CAS: stale hash → `CardConflictError` (`invalid_checkpoint`) без записи; missing при ожидаемом hash → conflict; успешный CAS обновляет `fileHash`; `expectFileHash: undefined` требует отсутствия файла | pass | tests «writeCard CAS» (6); smoke cas-stale/two-writers/init-conflict |
| Атомарная запись `card.json.tmp` → rename; `.tmp` не остаётся | pass | tests «initCard»/«writeCard CAS»; smoke; код `writeAtomic` (fs 203–208) |
| Неизвестные top-level ключи сохраняются при update | pass | test «preserves unknown top-level keys on update»; код `KNOWN_KEYS`/merge fs 481–492 |
| `initCard`: version 1, `discover/running`, пустые questions/usage, нулевые счётчики, timestamps; второй init → conflict | pass | tests «initCard» (3); smoke |
| `appendUsage`: ключ `${stackRun}/${taskId}/${usage.length+1}`; append-only; `costKnown=true` требует конечный `cost>=0`; unknown cost не становится 0 | pass | tests «appendUsage» (3); код fs 541–584; validateUsage fs 242–277 |
| `approveSpec`: draft→confirmed, hash точных утверждённых байтов, `spec.hash === approval.hash`, mode; approval уже есть → hash check + no-op без записи (в т.ч. `implementing`); mismatch → `invalid_checkpoint`; `cancelled`/`succeeded` → ошибка до записи; missing/empty SPEC → ошибка | pass | tests «approveSpec» (7); smoke; stale-approval probe; код fs 603–648 |
| `validateCard`: version/taskId/stackRun/flow; phase/status enum; `waiting` только `awaiting_spec`; `awaiting_spec` только waiting/cancelled; `succeeded` только `closing`; approval для planning/plan_review/implementing/verifying/closing; `spec.hash == approval.hash`; plan для plan_review+; questions ≤20×≤2000; usage keys уникальны и позиционны | pass | tests «validateCard» (10); код fs 283–387 |
| Модуль не импортирует `board.ts` runtime и не открывает SQLite | pass | `import type { TaskFlow } from "./board.ts"` + `import { confirmSpecStatus } from "./stack.ts"`; `grep` по `node:sqlite`/`better-sqlite3` пуст; модуль загружается (`loaded exports: …`) |
| Конкурентность: два write с одним snapshot — один выигрывает, второй conflict; файл не повреждён | pass в процессной модели плана; residual risk межпроцессно | Sequential smoke/test: один win, второй `CardConflictError`, файл валиден. Cross-process probe: 16/30 оба «win» (потерянный update), `torn=0` — см. Risk R1 |
| Границы: C4+ не начаты, phase-1 не сломана | pass | `PLAN.md` C4+ без `Status: [x]`; `git status` не содержит `cli.ts`/`cli-board.test.ts`; полный `npm test` 882/882 |

## SPEC conformance

- **§7.2 `card.json`**: все поля примера производятся/валидируются (`version`, `taskId`, `stackRun`, `flow`, `phase`, `status`, `attempt`, `worktree`, `spec`, `questions`, `approval`, `plan`, счётчики, `usage`, `createdAt`, `updatedAt`). `spec.path` пишется как `SPEC.md` (относительный); `card.json` только в каталоге карточки, не в корне/worktree. `approval` обязателен для 5 фаз, `spec.hash == approval.hash`, `plan` — с `plan_review`. `questions`/`usage` лимиты соблюдены. Запись — tmp→rename; битый файл → `invalid_checkpoint`. Других писателей `card.json` в `src` нет (`grep`).
- **§8.1 п.5**: API создаёт начальный checkpoint `discover/running` с taskId/stackRun/attempt/worktree атомарно; `readCard` валидирует version/taskId/stackRun. Сам порядок «до первой сессии» — C6/C8, здесь только API.
- **§8.3**: approval меняет только строку `Status:` через существующий `confirmSpecStatus`, затем хэширует уже утверждённые байты; mismatch-сообщение совпадает с SPEC: `SPEC.md changed after approval; restore it or reset the stack`.
- **§11.2/§11.3 (часть, реализуемая C3)**: approval/hash/phase и отказ на чужой/битый/неподдерживаемый checkpoint выполнены на уровне модуля. End-to-end `spec-ready`/board/team — C5/C6/C8, здесь не проверялись.
- **Non-goals**: нет записи `spec_hash` на доску, нет runtime-импорта `board.ts`/SQLite, нет второго writer, phase-1 `spec-ready` не затронут (C3 не подключён в runtime), нет auto-accept/merge/graph-полей.

## Regressions (G)

- **Кто вызывает**: в production-коде `card-checkpoint` пока не импортируется нигде (`grep -rn "card-checkpoint" src` — только тест). Поэтому C3 не меняет поведение phase 1; подключение — C5+.
- **`stack.ts`**: `git diff -- src/v2/stack.ts` — 0 строк; используется существующий `confirmSpecStatus` (fs 808+), контракт не менялся.
- **Зависимости**: цепочка `stack.ts → gate/pricing/pipeline/roles/registry/stack-plan/verdict/block` не содержит runtime `board/store/wake/sqlite`; модуль загружается без доски/БД.
- **Полный прогон**: 882 теста зелёные, включая C1/C2 board/store и phase-1 тесты. Регрессий не выявлено.
- **Скрытое состояние**: модуль stateless; единственные глобалы — константы `PHASES`/`STATUSES`/regex/лимиты.
- **Контракты ошибок**: `CardCheckpointError.code` ∈ `invalid_checkpoint|invalid_input`; `CardConflictError` наследует `invalid_checkpoint`, как в плане.

## State/complexity (H)

- Phase/status — enum + централизованный `validateCard`; запрещённые комбинации отвергаются в одном месте (read/init/write/approve).
- Один writer: файл `card.json` пишется только модулем; `writeCard` — единственная точка записи.
- CAS-токен — hash прочитанных байтов; запись атомарна на уровне rename; старый файл остаётся при ошибке CAS (проверено байт-сравнением).
- Нет отладочного мусора (`console`/`TODO` — 0), нет пустых catch; ошибки чтения конвертируются в `invalid_checkpoint` с путём.

## Findings / residual risks

1. **[Risk R1, вне acceptance C3] Межпроцессный CAS не атомарен.** `writeCardFile` делает read → compare → rename; два процесса с одним snapshot могут оба пройти проверку. Измерено: 30 раундов, два параллельных процесса с общим snapshot — `bothWin=16`, `oneWin=14`, `torn=0`. In-process (синхронный API) и stale-snapshot CAS работают корректно. Plan review уже отмечал это (`.context/plan-review-report-phase2a.md`, M2/A3/A6) и закрыл M2 с оговоркой «в 2a активного runner на этих статусах нет»; §7.2 требует только атомарную запись, поэтому C3 не блокируется. До C5/C6 (CLI `spec-ready`/`cancel` + runner в разных процессах) нужен lock (например, `O_EXCL` lock-файл на карточку) либо явная фиксация, что writer сериализован. Если трактовать I14 как строгий межпроцессный CAS — это plan-level вопрос, а не правка C3-кода.
2. **[Info] `approveSpec` при stale snapshot + draft SPEC**: сначала подтверждает SPEC, затем CAS отклоняет `card.json`. Воспроизведено: `conflictOnStale=true`, `phaseAfterFail=discover`, `approval=null`, `planRework=5`, `specConfirmed=true`; повторный вызов с fresh snapshot → `phase=planning`, approval есть, `spec.hash==approval.hash`. Карточка не повреждена, approval не дублируется; поведение соответствует порядку из карточки (SPEC → hash → CAS). Цена — side effect SPEC до conflict; caller обязан повторить.
3. **[Info] `pending` в `CardUsageState` объявлен, но producer'а нет; `sessionId` обязателен для любой записи.** Для 2c pre-session pending потребуется отдельная схема/поле. Pending явно вне C3, на acceptance не влияет.
4. **[Info] `approveSpec(snapshot, cardDir, mode)` доверяет `cardDir`**: модуль не сверяет его с `snapshot.card.stackRun/taskId`. Сигнатура задана планом; C5 должен передавать `cardDirFor(...)`, иначе возможна запись card.json не в тот каталог.
5. **[Info] `writeCard` мутирует `updatedAt` входного объекта** (`merged = card` при отсутствии файла). Безвредно, но side effect не описан; вызывающий не должен переиспользовать объект как «старый snapshot».
6. **[Info] `validateCard` проверяет равенство хэшей, но не hex-формат sha256**; фактические байты проверяет hash guard C5/C7. План для C3 hex не требует.
7. **[Info] Нет `fsync`** перед rename; атомарность против torn-write есть, durability при потере питания не гарантирована. Это совпадает с существующим паттерном `pipeline.ts`/`team-state.ts`.

## Not verified / why

- **C5+ интеграция**: `spec-ready` CLI/board, planning/plan_review, team recovery/order, cancel guards — C4–C9 не реализованы; production-вызовов `card-checkpoint` пока нет.
- **Настоящий crash/power-loss**: проверено только отсутствие `.tmp` и сохранность старого файла при CAS-ошибке; убийство процесса в середине write не моделировалось.
- **Строгий межпроцессный CAS**: измерен и описан как R1; не считается acceptance C3 (см. выше).
- **Windows/не-Linux пути**: проверка на Linux; regex запрещает разделители, но поведение ФС на Windows не тестировалось.
- **Live paid runs**: запрещены условиями; не запускались.
- **`plan.json`/StackPlan**: C3 валидирует только наличие строковых путей/хэшей; семантика плана — C7.
- **Документация**: C16/SYSTEM_INVARIANTS и README — C11/2c; для C3 docs delta не требуется.
