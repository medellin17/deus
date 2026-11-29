# План 10: Runtime P1 — async gate, HTTP deadlines, честная стоимость

> Дата: 2026-11-28.
> Статус: implemented/verified; R1–R4 завершены в рабочем дереве, коммит pending. Отчёты: `code-verification-report-r1-2026-11-28.md`, `code-verification-report-r2-2026-11-29.md`, `code-verification-report-r3a-2026-11-29.md`, `code-verification-report-r3b-2026-11-29.md`, `code-verification-report-r4-2026-11-29.md`.
> Основание: `../../.context/next-steps-deus.md`, `../../DESIGN-LONG-HORIZON.md` §10.1, остановка пилота `--prune` и `plan-review-report-runtime-p1-2026-11-28.md`.
> Модель для локальных smoke-прогонов: `opencode-go/hungerg-free`.
> Baseline: `npm run typecheck` — 0; `npm test` — 420/420; локальный OpenCode 2.4.2; `opencode-go/hungerg-free` активен, provider price = 0.

---

## 1. Зачем

Текущий runtime имеет три подтверждённых дефекта:

1. `gate.ts` использует `spawnSync`; медленная проверка блокирует event loop всего team-run. Другие сессии не получают poll/permission-обслуживание, а затем могут получить ложный `step timed out`.
2. Клиентские вызовы OpenCode не получают `RequestOptions.signal`; зависший HTTP-запрос может оставить процесс живым с занятым project lock.
3. `estimateCost()` возвращает `0` для неизвестной модели. Поэтому `--max-cost` может молча не срабатывать, а отчёты показывают `$0.0000` вместо неизвестной стоимости.

Пилот `--prune` остановился до первой правки после двух одинаковых implementation-зависаний. Runtime P1 не доказывает, что зависание было именно в HTTP, но закрывает проверяемые дефекты, без которых повторять пилот нельзя.

---

## 2. Контракт результата и границы

После Runtime P1:

- `runCheck`/`runGate` асинхронны; последовательность checks и `stopOnFirstFailure` сохранены.
- Все runner-owned HTTP/service вызовы имеют конечный deadline и внешний abort.
- Медленный check не блокирует другие задачи в том же процессе.
- Неизвестная цена ≠ ноль. Hard cost cap работает для pipeline, team, planner, advisor и conflict resolver.
- Известная бесплатная модель даёт честный `$0.0000`; известная табличная цена — `~$…`; неизвестная — `cost=unknown`.
- Старые checkpoints читаются; при cap legacy unknown стоимость приводит к явному отказу.
- Timeout `session.prompt` после отправки даёт `deliveryUnknown`; wake не повторяет сообщение автоматически после **наблюдаемого** `deliveryUnknown`. Exactly-once при crash между успешным prompt и записью outbox остаётся residual и вынесен в P1b.

Не входит:

- новая публичная HTTP-конфигурация CLI (внутренние defaults + test seam);
- process-tree kill проверок, sandbox/container, сетевые ФС;
- изменение gate baseline, merge, rollback, board schema;
- plugin, native subagents, mission contract, `--prune`;
- **Runtime P1b**: durable tri-state стоимость wake (`pending/known/unknown`), schema migration, честный soft cap wake и exactly-once prompt protocol. В P1 wake получает HTTP deadlines и защиту от дубля после наблюдаемого `deliveryUnknown`, но crash-окно между prompt и outbox commit остаётся документированным residual;
- гарантия, что любой provider loop исчезнет; это проверяется live smoke.

---

## 3. Карточка R1 — Async gate и abort boundaries

### 3.1. Зачем

Убрать блокировку event loop и ложные timeout в `--team-parallel`, а также не позволить abort дойти до commit/merge/accept.

### 3.2. Ожидаемое поведение

- `await runCheck(...)` и `await runGate(...)` сохраняют прежнюю семантику, но не блокируют процесс.
- Checks внутри одного gate идут последовательно.
- `stopOnFirstFailure` работает как раньше; baseline timeout остаётся ненадёжным сравнением.
- Abort до/во время check даёт interrupted outcome, а не успешный gate и не обычный retry.
- Abort в окне `gate → commit`, `commit → merge`, `post-gate → accept` не выполняет следующий side effect.
- Top-level `applyRun` получает общий signal, а не только resolver; перед `commitWorktree`/`attemptMerge` и после merge действуют те же guards.
- Если abort произошёл после собственного merge, runner пытается безопасно откатить только этот merge по существующим правилам; если откат небезопасен, останавливается с явной причиной.
- Aborted baseline не сохраняется как red baseline: он помечается skipped/unavailable и при resume запускается заново либо проверки идут strict.

### 3.3. Шаги реализации

1. В `src/v2/gate.ts` заменить `spawnSync` на Promise-обёртку над `execFile`:
   - сохранить `shell: true`, `cwd`, `encoding`, `env`, `maxBuffer`, timeout и порядок checks;
   - `ETIMEDOUT`/сигнал процесса → `timedOut`;
   - `AbortError` → `failed` + `aborted: true` в `GateResult`;
   - output обрезается `truncateCheckOutput`.
2. Сделать `runCheck(): Promise<CheckResult>` и `runGate(): Promise<GateResult>`.
3. Добавить `signal?: AbortSignal` в `RunGateOptions` и `aborted?: boolean` в `GateResult`.
4. Передать signal во все шесть call sites:
   - `pipeline.ts`: baseline и pre-merge gate;
   - `apply.ts`: checks после conflict resolution;
   - `team.ts`: baseline, task pre-merge gate, post-merge `gateAtHead`.
5. Сделать `gateAtHead` async; `removeWorkdir` остаётся в `finally` после `await`.
6. После каждого gate и перед side effect проверять `options.signal?.aborted`:
   - pipeline: не retry, не объявлять step succeeded;
   - team: не commit/merge/accept; уже замерженное — безопасный откат;
   - apply: не commit merge; при необходимости `git merge --abort`.
7. Добавить top-level `signal?: AbortSignal` в `ApplyOptions`; CLI передаёт его в `applyRun`. Guards стоят перед `commitWorktree`, `attemptMerge` и после merge; post-merge abort использует существующий safe rollback.
8. Если baseline прерван, не сохранять частичный red baseline: записать skipped/unavailable и при resume перезапустить baseline или включить strict mode.
9. Обновить тесты на async и добавить abort-window тесты.

### 3.4. Альтернативы

- Worker thread/child process для gate — отклонено: лишний IPC и сложнее отмена.
- Поднять timeout вместо async — отклонено: маскирует дефект.
- `spawn` с ручным output — возможно, но `execFile` уже даёт timeout/maxBuffer/signal.

### 3.5. Зависимости и деградация

- Внутренняя: R1 нужен для live team smoke; R2/R3 могут идти после стабилизации типов.
- Внешняя: Node.js `child_process.execFile`; новых зависимостей нет.
- ENOENT/упавший check → `failed`, merge не продолжается.
- Abort → interrupted/blocked с причиной, а не успешный результат.
- Откат: отдельный коммит R1; все call sites меняются вместе.

### 3.6. Как проверить

- `gate.test.ts`: pass/fail/timeout/output/cwd; concurrent gates; abort до и во время check.
- `pipeline.test.ts`/`apply.test.ts`/`team.test.ts`: abort в окнах gate→commit, commit→merge, post-gate→accept.
- Heartbeat-тест: пока один gate спит, `setTimeout`/другой gate завершается; это доказывает отсутствие блокировки event loop.
- Команды: `npm run typecheck`, `npm test`.

---

## 4. Карточка R2 — HTTP/service deadlines и delivery safety

### 4.1. Зачем

Не позволить молчащему HTTP/service вызову удерживать runner и project lock, не создать дубль сообщения после потерянного ответа.

### 4.2. Ожидаемое поведение

- Каждый вызов OpenCode, который делает runner, получает `AbortSignal`.
- Defaults:
  - `DEFAULT_HTTP_TIMEOUT_MS = 30_000`;
  - `DEFAULT_CLEANUP_TIMEOUT_MS = 5_000` — общий budget на весь cleanup;
  - `DEFAULT_SERVICE_TIMEOUT_MS = 120_000` — discovery/ensure.
- Per-call timeout не превышает остаток абсолютного deadline операции.
- `followUp` вычисляет `deadlineAt` **до snapshot**; snapshot, prompt, polling, boundary read и finish используют тот же deadline. `firstOutputMs` ограничен остатком.
- Верхний предел executor: `step.timeoutMs + CLEANUP_TIMEOUT_MS`; followUp — `followUp.timeoutMs` от входа в функцию; wave — `maxWallMs` и lease, включая reconciliation.
- Poll sleep клампится остатком deadline и является abortable; выход за deadline допустим только на микроскопический scheduling overhead.
- Внешний abort проверяется до вызова и отменяет ожидание.
- Даже не cooperative клиент не удерживает Promise благодаря `Promise.race`; при этом честно сказано, что удалённая операция могла продолжиться.
- Cleanup использует свежий signal и один общий deadline, а не уже отменённый parent signal.
- Timeout `session.prompt` после отправки даёт `deliveryUnknown=true`; wake помечает событие terminal failed и не повторяет его автоматически.
- Успешный prompt с последующим сбоем `complete` ретраивает DB-запись и продлевает lease в пределах wave deadline; если запись всё равно не удалась, wake останавливается и включает `.deus/wake.disabled` с причиной «delivery may have happened, outbox commit failed», чтобы pending событие не стало claimable. Exactly-once при crash остаётся P1b.
- Claim lease wake покрывает worst-case delivery **и запись результата**; две волны не могут одновременно отправить одно событие из-за истёкшего lease.

### 4.3. Шаги реализации

1. Добавить `src/v2/http.ts`:
   - `RequestTimeoutError` с `operation`, `elapsedMs`, `deadlineMs`;
   - `withRequestDeadline<T>(parentSignal, deadlineAt, perCallMs, operation, call)`;
   - абсолютный deadline, `Promise.race`, abort controller, снятие timer/listener в `finally`;
   - pre-aborted parent не вызывает client;
   - late reject проигравшего Promise не создаёт unhandled rejection.
2. `createOpenCodeClient(signal?, timeoutMs?)`:
   - обернуть `Service.discover()/ensure()` тем же helper;
   - client создаётся **до** `acquireProjectLock` в pipeline и `--plan-only`;
   - team уже создаёт client до lock.
3. В `SessionExecutorOptions` добавить `httpTimeoutMs?: number` и cleanup timeout test seam.
4. Обернуть все вызовы `executor.ts`:
   - `session.create/prompt/get/interrupt/remove`;
   - `permission.list/reply`;
   - `message.list`.
5. В `sessions.ts` вычислить абсолютный deadline до snapshot и прокинуть его через snapshot/prompt/listMessages/boundary/finish/followUp. `firstOutputMs` не выходит за deadline; sleep клампится и прерывается abort. Добавить `httpTimeoutMs` в inputs.
6. В `wake.ts`:
   - обернуть `session.get` в `sessionBaseline` и `reconcileCosts`;
   - передать абсолютный wave deadline в reconciliation; число групп ограничено остатком времени, финальный reconcile тоже bounded;
   - передать deadline в `followUp`;
   - claim lease рассчитывается от worst-case delivery + outbox commit;
   - `deliveryUnknown` → terminal failure без retry; terminal DB transition имеет bounded retry и lease renewal;
   - если terminal transition или `complete` после успешного prompt не удались, wave останавливается и включает `.deus/wake.disabled` с причиной, чтобы pending событие не стало claimable; exactly-once при crash остаётся P1b.
7. В `agents.ts` и CLI `--wake-register` обернуть `agent.list`/`session.get`.
8. В executor catch не делать metadata get, если cleanup deadline истёк; cleanup-вызовы делят один budget; sleep не выходит за deadline.
9. Добавить structured log/progress: operation, runId/taskId/sessionID если известны, elapsed, timedOut, cleanup outcome.

### 4.4. Альтернативы

- Только `AbortSignal.timeout` без race — отклонено: не cooperative client может повесить Promise.
- Один timeout на весь шаг — уже есть step timeout, но он не отменяет текущий HTTP-вызов.
- Глобальный fetch wrapper — отклонено: сложнее тестировать и отличить cleanup/abort.
- Идемпотентный повтор prompt через неподтверждённый SDK `id` — отклонено до живой проверки контракта; безопасный вариант — не повторять после `deliveryUnknown`.

### 4.5. Зависимости и деградация

- Внутренняя: helper готов до обновления call sites.
- Внешняя: `@opencode/client` 2.3.2 поддерживает `RequestOptions.signal`; `Service` signal не принимает, поэтому только outer deadline.
- Read/poll timeout → существующая retry-политика или явная ошибка.
- Prompt timeout → interrupt/remove в cleanup budget; доставка помечается неизвестной.
- Wake delivery unknown → terminal failed, без автоматического дубля.
- Cleanup failure не скрывает исходную ошибку.
- Откат: отдельный коммит; checkpoint schema не меняется.

### 4.6. Как проверить

- `http.test.ts`: pre-abort, timeout, signal-aware client, игнорирующий signal client, late reject, listener/timer cleanup.
- `executor.test.ts`: nonresponding `create/prompt/get/list`; все cleanup зависают; шаг укладывается в `timeout + cleanupBudget`.
- `sessions.test.ts`/`wake.test.ts`: followUp deadline считается до snapshot; медленные snapshot/prompt/finish укладываются в общий budget; baseline/reconcile не зависают; delivery unknown не повторяется; injected DB failure после `deliveryUnknown`/успешного prompt останавливает wave и включает kill-switch; короткий `maxWallMs` ограничивает финальный reconcile.
- Реальный socket smoke: локальный HTTP/TCP-сервер принимает соединение и не отвечает; настоящий `OpenCode.make`; subprocess watchdog; проверка выхода, отсутствия socket и снятия lock.
- Subprocess smoke для `Service.discover/ensure`: timeout/abort приводит к выходу runner; внутренний цикл SDK может завершиться с документированным небольшим residual interval, но project lock не удерживается.
- Команды: `npm run typecheck`, `npm test`.

---

## 5. Карточка R3a — Семантика и хранение стоимости

### 5.1. Зачем

Сделать стоимость трёхзначной: известный ноль, известное число, неизвестно. Сейчас `0` смешивает все три.

### 5.2. Ожидаемое поведение

- `estimateCost(model, tokens): number | undefined`.
- Явный `FREE_MODELS` включает:
  - `opencode-go/hungerg-free`;
  - `opencode-go/hy4-flash-free` (default CLI);
  - `tokenharbor/deepseek-v4.1-flash:free`.
- `costKnown` определяется по данным:
  - finite reported cost > 0 → known;
  - reported 0 + известный free → known zero;
  - reported 0 + известная price + finite non-negative tokens → known estimate;
  - известная paid model без tokens → unknown;
  - неизвестная модель без reported cost → unknown;
  - NaN/negative/Infinity в cost/tokens → unknown + предупреждение.
- `StepExecution` получает `costKnown?: boolean` и `priorCostKnown?: boolean`.
- `RunState`/`TeamRunResult`/`LeadVerdict` получают aggregate `costKnown`; `TaskRunResult` получает собственный `costKnown`, team summary — `leadCostKnown`.
- Каждая оплаченная попытка сохраняется до запуска следующей.

### 5.3. Легаси-матрица checkpoints

| Запись | Трактовка |
|---|---|
| `costKnown=true` | known |
| `costKnown=false` | unknown |
| flag отсутствует, `cost` finite > 0 | known amount |
| flag отсутствует, `cost=0`, `costEstimated=false` | unknown (free и missing tokens неразличимы) |
| flag отсутствует, `cost=0`, `costEstimated=true` | unknown |
| `cost` отсутствует/невалиден | unknown |
| `priorCostKnown=true` | known aggregate |
| `priorCostKnown` отсутствует, `attempt>1` | unknown, даже если `priorCost>0`: legacy сумма может маскировать unknown-попытку |
| `priorCost` отсутствует при `attempt>1` | unknown |
| resume без cap | работает, unknown показывается явно |
| resume с cap и любым unknown | отказ до новой сессии |

Для явного продолжения без cap добавляется `--no-max-cost`; он перекрывает `deus.json.maxCost`.

### 5.4. Шаги реализации

1. `pricing.ts`: `estimateCost`, `isFreeModel`, `isCostKnown`, `assertCostKnown`.
2. `types.ts`: `costKnown`, `priorCostKnown`, aggregate flags.
3. `executor.ts`: единый helper `resolveStepCost(info, model)` с validation.
4. `pipeline.ts`:
   - aggregate known subtotal + unknown flag;
   - сохранять `state.steps[index]` после каждой failed gated attempt до retry;
   - переносить `priorCostKnown` в следующую попытку;
   - planner retries сохраняют накопленный spend/unknown через callback/checkpoint.
5. `lead.ts`: `LeadVerdict.costKnown`, передача из executor.
6. `team.ts`: aggregate flags по workers и advisor.
7. Legacy-фикстуры и тесты матрицы.

### 5.5. Альтернативы

- Полный `CostValue` объект везде — семантически чище, но слишком широкий diff.
- Считать любой id с `free` бесплатным — отклонено; только явный список.
- Считать legacy zero известным — отклонено: cap bypass.

### 5.6. Как проверить

- `pricing.test.ts`: price, variant, free, unknown, invalid tokens.
- `executor.test.ts`: reported cost >0 перекрывает таблицу; paid without tokens → unknown; free without tokens → known zero.
- Legacy fixture tests: resume без cap и с cap; `attempt=3`, `priorCost>0` без `priorCostKnown` остаётся unknown; known+unknown prior attempts не маскируются.
- Retry tests: unknown attempt 1 → known attempt 2 сохраняет unknown; crash между попытками сохраняет обе попытки.
- Команды: `npm run typecheck`, `npm test`.

---

## 6. Карточка R3b — Cost cap enforcement и display

### 6.1. Зачем

Не дать неизвестной или промежуточной стоимости обойти лимит в реальных spend-путях.

### 6.2. Ожидаемое поведение

- До первой сессии проверяются run model и все registry model overrides при заданном cap.
- Unknown + cap → явный отказ/остановка.
- Перед **новой** работой `knownSpent >= cap` → стоп.
- После завершения executor текущей задачи: unknown или `knownSpent > cap` → fail текущей задачи; точное `knownSpent == cap` позволяет завершить gate/merge, но новые задачи не стартуют.
- `maxCost=0` → ничего не запускать, включая free-задачи.
- Планировщик проверяет cap между retries.
- Team проверяет budget сразу после executor и до gate/merge; уже запущенные задачи могут завершиться, но новые не стартуют.
- Ранний cost/unknown stop сохраняет diff: attempt branch/worktree остаётся либо задача переводится в review с артефактами; непроверенные изменения не удаляются sweep.
- Advisor и conflict resolver включают unknown в aggregate.
- Без cap unknown не мешает работе, но display показывает `cost=unknown`.

### 6.3. Шаги реализации

1. CLI preflight:
   - pipeline/plan-only: run model + registry overrides;
   - team: выбранная run model;
   - `--no-max-cost` и help/tests.
2. `runPipeline`/`generatePlan`: preflight и post-spend checks, включая planner retries.
3. `team.ts`: центральный `budgetStopped` flag; post-executor comparator (`unknown` или `> cap` останавливает текущую, `>= cap` не запускает новые); aggregate `costKnown`, `TaskRunResult.costKnown`, `leadCostKnown`; ранний stop сохраняет branch/worktree/review evidence.
4. `apply.ts`: conflict resolver проверяет `state.costKnown` и `resolution.costKnown`.
5. Display: `formatCost`, run summary, artifacts, per-task team output, team summary, lead cost, planner/resolution не печатают `$0.0000` для unknown.
6. Wake HTTP/cost calls компилируются с новым `estimateCost`; `undefined` оставляет стоимость неразрешённой/`NULL`, без zero-coercion. Durable wake cost semantics остаются P1b.

### 6.4. Альтернативы

- Проверять cap только после пула — отклонено: лишние spend.
- Остановить уже запущенные задачи принудительно — отклонено: опаснее и не требуется; overshoot ограничен `parallel`.

### 6.5. Зависимости и деградация

- Внутренняя: R3a обязателен.
- Внешняя: локальная таблица цен и provider metadata.
- Unknown без cap → soft degradation.
- Unknown с cap → hard fail.
- Откат: R3b отдельно от R3a; optional JSON fields совместимы.

### 6.6. Как проверить

- Unknown model + cap → отказ до `session.create`.
- `hungerg-free --max-cost 0` → отказ без сессии; с `--no-max-cost` → разрешено.
- Default `hy4-flash-free` + cap проходит preflight.
- Planner retry, последняя team-задача, advisor, resolver: unknown не обходит cap.
- Team early stop после executor: diff/branch/worktree сохранён, sweep не удаляет улики.
- Точное равенство cap: текущая задача завершает gate/merge; новая не стартует; после работы fail только при `>`.
- Wake `estimateCost() === undefined`: стоимость остаётся `NULL`, не превращается в 0.
- Команды: `npm run typecheck`, `npm test`.

---

## 7. Карточка R4 — Интеграция, evidence и документация

### 7.1. Зачем

Доказать исходные дефекты, а не только наличие новых функций.

### 7.2. Ожидаемое поведение

Три независимых evidence:

1. **Concurrency/heartbeat**: медленный gate не блокирует event loop.
2. **Real socket/subprocess**: молчащий HTTP не удерживает процесс/socket/lock.
3. **Live team smoke**: две задачи на `hungerg-free` проходят параллельно; это дополнительная проверка, не единственное доказательство.

### 7.3. Шаги реализации

1. Temp repo `/tmp/opencode/deus-runtime-p1-smoke-*`, две независимые задачи, checks с коротким controllable delay.
2. Concurrency smoke с `parallel=2` и коротким step timeout, синхронизированным с gate.
3. Real socket smoke с настоящим client и внешним watchdog.
4. `hungerg-free --max-cost 0`: exit 1, session count 0; `--no-max-cost`: запуск разрешён.
5. Замер request rate при `parallel=8` как наблюдение; оптимизация polling — follow-up, если нет регрессии.
6. Обновить:
   - `src/v2/README.md`: async gate, deadlines, abort, cost states, `--no-max-cost`, остаточный wake P1b;
   - `.context/next-steps-deus.md`: Runtime P1 закрыт/осталось;
   - `DESIGN-LONG-HORIZON.md`: статус Runtime P1 и ссылка на P1b;
   - этот план и review report: фактические результаты.
7. `code-verifier` и два финальных ревью до коммита.

### 7.4. Альтернативы

- Только unit-тесты — отклонено.
- Сразу повторять `--prune` — отклонено: сначала implementation smoke.
- VPS — отклонено: добавляет SSH-переменные, задача локальная.

### 7.5. Зависимости и деградация

- Внутренняя: R1–R3b зелёные.
- Внешняя: локальный OpenCode service и `hungerg-free`.
- Provider недоступен → smoke blocked; unit/typecheck не выдаются за полную готовность.
- Temp repo удаляется; основной `master` не меняется.
- Если живой provider всё ещё зависает, фиксируется новый факт; Runtime P1 не объявляется полностью закрытым без анализа.

### 7.6. Как проверить

- Heartbeat срабатывает во время медленного gate.
- Socket smoke: процесс завершается, socket закрыт, lock отсутствует.
- Team smoke: обе задачи `done`, lock отсутствует, нет ложного timeout.
- Unknown model + cap: exit 1, новая сессия не создана.
- `npm run typecheck`, `npm test`, `npm run v2:smoke`.
- Diff review: baseline/merge/rollback semantics не изменены, кроме явных abort guards.

---

## 8. Порядок исполнения

1. R1 + тесты.
2. R2 + тесты + real socket smoke.
3. R3a + legacy fixtures.
4. R3b + spend-path tests.
5. R4 + docs + final review.
6. Коммит только по отдельной команде пользователя; push не выполняется без явной команды.

---

## 9. Откат

- Остановить активные прогоны.
- Reverse order: R4 → R3b → R3a → R2 → R1.
- После downgrade: `npm run typecheck`, `npm test`, legacy resume fixture.
- Не менять сборку во время live run.
- Checkpoint optional fields допускают downgrade; неизвестная стоимость после downgrade снова может выглядеть как ноль — это документированная цена отката.

---

## 10. Критерии готовности Runtime P1

- [x] Медленный check + две параллельные задачи: ни одного ложного timeout.
- [x] Heartbeat доказывает отсутствие блокировки event loop.
- [x] Real socket/subprocess: шаг завершается, socket закрыт, lock снят.
- [x] Abort во всех gate call sites и side-effect boundaries.
- [x] Unknown model + cap: отказ до первой сессии.
- [x] `hungerg-free` и default free распознаются как известный ноль.
- [x] Paid model без tokens и invalid numerics → unknown.
- [x] `priorCost`, planner retries, advisor, resolver и team aggregate сохраняют unknown.
- [x] Legacy checkpoints: матрица покрыта тестами; `--no-max-cost` работает.
- [x] `cost=unknown` вместо нуля.
- [x] `npm run typecheck` зелёный.
- [x] `npm test` зелёный.
- [x] `npm run v2:smoke` ok.
- [x] Документация обновлена.
- [x] Wake P1b явно вынесен в остаточный долг.

---

## 11. Осознанно отложено: Runtime P1b

1. Durable wake cost states `pending/known/unknown` и migration `wake_events`.
2. Сохранение модели/baseline и честный soft cap wake.
3. Пагинация/оптимизация followUp transcript polling при ×10 нагрузке.
4. Идемпотентный prompt protocol после живой проверки SDK `id` semantics.
