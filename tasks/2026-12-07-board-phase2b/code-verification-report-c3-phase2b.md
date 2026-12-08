# Code verification — C3 phase 2b (cross-process probe)

- **Verdict:** `pass`
- **Defect class:** `none`
- **Дата:** 2026-12-08
- **Корень:** `/mnt/disk-e/vibecoding/Project-Systems/deus`
- **HEAD:** `ded3253` (`chore(tasks): archive board phase 2a`) + незакоммиченные C1/C2/C3
- **Окружение:** Linux, Node `v26.13.1`, `tsx` (devDependency)
- **Проверяемый объём:** `src/__tests__/v2/card-lock.test.ts`, `src/__tests__/v2/fixtures/card-lock-worker.ts` (C3)

> Рабочее дерево грязное: C1/C2/C3 ещё не закоммичены. `SPEC.md`/`PLAN.md` —
> untracked активные артефакты задачи, поэтому их нельзя продиффить против HEAD;
> проверка велась по содержимому и по PLAN C3.

## 1. Команды, exit code, вывод

### 1.1. C3 probe, 3 прогона подряд

Команда (каждый прогон отдельно, логи в `/tmp/opencode/c3-run-N.log`):

```bash
node --import tsx --test src/__tests__/v2/card-lock.test.ts
```

| Прогон | exit | tests | pass | fail | skipped | summary | duration |
|---|---|---|---|---|---|---|---|
| 1 | 0 | 6 | 6 | 0 | 0 | `{"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}` | 4492 ms |
| 2 | 0 | 6 | 6 | 0 | 0 | `{"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}` | 4594 ms |
| 3 | 0 | 6 | 6 | 0 | 0 | `{"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}` | 4641 ms |

Хвост прогона 1 (идентичен по составу остальным):

```text
card-lock probe summary: {"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}
▶ cross-process card lock
  ✔ keeps bothWin=0, oneWin=1, torn=0 across 30 racing rounds (3337.65697ms)
  ✔ takes over a dead owner's lock from exactly one update process (110.457074ms)
  ✔ refuses a live owner's lock and leaves it untouched (97.024565ms)
  ✔ honours the unreadable-owner grace, then takes over after utimes (196.964949ms)
  ✔ lets exactly one contender win a concurrent stale takeover (510.034216ms)
  ✔ rejects a stale caller hash without touching the file (112.051765ms)
✔ cross-process card lock (4365.66575ms)
ℹ tests 6
ℹ pass 6
ℹ fail 0
ℹ skipped 0
ℹ todo 0
```

**Итог:** требование §11.7/§15.4 (`bothWin=0`, `oneWin=1` на раунд, `torn=0`)
воспроизведено 3 из 3 прогонов (90 раундов суммарно: `oneWin=90/90`).

### 1.2. Targeted регрессия

```bash
node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts \
  src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-board.test.ts \
  src/__tests__/v2/team.test.ts
```

- exit `0`
- `tests 293`, `pass 293`, `fail 0`, `skipped 0`, `todo 0`, `duration_ms 27725`
- хвост: `✔ team stack phase 2a — routing, guards, recovery`

### 1.3. Typecheck

```bash
npm run typecheck   # tsc --noEmit
```

- exit `0`, вывод пустой (только npm-шапка). Файл-фикстура `fixtures/card-lock-worker.ts` попадает под `tsc`, ошибок нет.

### 1.4. Пробелы/whitespace

```bash
git diff --check
```

- exit `0`, вывода нет.

### 1.5. Статический grep по тесту

```bash
grep -nE "skip|todo|bothWin|oneWin|torn" src/__tests__/v2/card-lock.test.ts
```

- Совпадений `skip`/`todo` нет. Найдены только `bothWin`/`oneWin`/`torn` —
  счётчики и asserts внутри теста.
- `grep -c "void it"` → `6` (ровно 6 тестов, как заявлено).

## 2. Acceptance C3 (по пунктам)

### 2.1. Helper — реально дочерний процесс с pre-lock snapshot и hash

`src/__tests__/v2/fixtures/card-lock-worker.ts`:

- запускается из родителя через `spawn(process.execPath, ["--import","tsx", workerPath, JSON.stringify(args)], { cwd: repoRoot })`
  (`card-lock.test.ts:51-56`) — это обычный `node`-процесс с `tsx`, не
  in-process функция; PID у каждого свой;
- `runUpdate` читает `readCard(...)` **до** lock (`:114`), пишет `readyPath`,
  ждёт `goPath`, затем вызывает `updateCard` с
  `expectedFileHash = args.expectedFileHash ?? snapshot.fileHash` (`:122-133`);
- мутация — `attempt: card.attempt + 1` + `lastWriter: marker` (`:128`);
- родитель ждёт появления обоих `ready`-файлов, затем пишет общий `go`
  (`card-lock.test.ts:138-139`) — барьер даёт обоим процессам **один и тот же**
  стартовый snapshot. Без барьера тест выродился бы в последовательную
  сериализацию; здесь это исключено конструктивно.
- `mode: "lock"` отдельно проверяет сырой `acquireFileLock` и `tookOverStale`.

**Статус:** ПОДТВЕРЖДЕНО чтением кода и запуском.

### 2.2. 30 раундов: ровно один win, второй conflict/busy, одна мутация, валидный файл

`card-lock.test.ts:187-241`:

- `rounds=30`; на раунд — свой `taskId` (`bt-r0…bt-r29`), `initCard` (attempt=1),
  pre-lock `readCard`;
- `wins.length === 2` → `bothWin++`; `===1` → `oneWin++`; иначе `noneWin++`;
- проигравший обязан быть `conflict` или `busy` (`:215-221`) — PLAN C3 прямо
  допускает ограниченный lock-timeout;
- «ровно одна мутация»: `after.card.attempt === before.card.attempt + 1`, иначе
  `torn++` (`:226`); маркер `A|B` и совпадение маркера с победителем (`:227-229`);
- валидность после каждого раунда: `readCard` (schema validation) + `JSON.parse`
  (`:223-231`);
- lock-файл удалён после раунда (`:232`).

Asserts: `bothWin=0`, `oneWin=rounds`, `noneWin=0`, `torn=0` (`:237-240`).
Фактические числа — §1.1: 30/30 один победитель во всех трёх прогонах.

**Статус:** ПОДТВЕРЖДЕНО executed-прогонами.

### 2.3. Stale / live / grace / takeover / stale caller hash

| Сценарий | Тест | Проверка | Итог |
|---|---|---|---|
| dead pid → takeover ровно одним | `:243-270` | `wins.length===1`, loser conflict/busy, `attempt+1`, `lastWriter=winner`, lock снят | ✔ pass |
| live pid → busy, lock не изменён | `:272-303` | owner = `process.pid` родителя; `status==="busy"`; байты lock и card до/после равны | ✔ pass |
| unreadable owner: свежий → busy | `:305-327` | lock `"{not json\n"`, без `utimes` → `busy`, файл не перезаписан | ✔ pass |
| unreadable owner: после `utimes` → takeover | `:329-349` | `utimes(-120s)` > grace 60 s → `win`, `attempt===2`, lock снят; без реального сна 60 c | ✔ pass |
| конкурентный takeover — один победитель | `:352-376` | `mode:"lock"`, `acquireFileLock`; ровно 1 `acquired`, `tookOverStale===true`, второй `busy`, lock снят | ✔ pass |
| stale caller hash → conflict, файл не изменён | `:378-402` | `expectedFileHash="0"*64` → `conflict`; байты card равны; lock снят | ✔ pass |

Производственный код под это: `withCardLock` берёт lock **до** чтения snapshot,
сверяет `expectedFileHash` внутри секции, `finally release()`
(`card-checkpoint.ts:526-568`); `updateCard` пишет с CAS по текущему snapshot
(`:669-692`); `acquireFileLock` — атомарный `link`-create + `rename`-steal с
проверкой живого/неоднозначного owner (`lock.ts:185-365`).

**Статус:** ПОДТВЕРЖДЕНО чтением и прогонами.

### 2.4. Тест не тавтологичен

- Барьер: оба читают до `go`, родитель ждёт оба `ready` — одинаковый snapshot
  гарантирован (§2.1).
- Проверки не подменяются одним процессом: `spawn` двух отдельных `node`
  процессов на каждый раунд; `readyPath` содержит `process.pid`.
- Нет `skip`/`todo`/`.only`; `skipped 0` в отчёте node:test.
- Тест ловит именно lost update: при отсутствии сериализации оба процесса прошли
  бы с pre-lock hash и дали `bothWin>0`/`attempt+2`; именно это фиксировала 2a
  (`bothWin=16/30`, SPEC §15.1). Тест проверяет исход, а не наличие lock-файла.

**Статус:** ПОДТВЕРЖДЕНО структурно + зелёными прогонами. Эмпирический прогон
этого же теста на откаченном 2a-коде не выполнялся (см. §5) — это было бы
изменением кода.

### 2.5. 3 прогона стабильны

3/3 exit 0, одинаковый summary, 6/6 тестов каждый раз (§1.1).

## 3. Проход F — соответствие PLAN C3

- Files совпадают: `src/__tests__/v2/card-lock.test.ts` (новый),
  `src/__tests__/v2/fixtures/card-lock-worker.ts` (новый). Других новых файлов
  C3 нет; `fixtures/` содержит только worker.
- «Как?» п.1-4 реализованы: helper принимает путь/режим/pre-lock hash/payload;
  родитель стартует оба одновременно; инварианты + summary; 3 прогона.
- «Что?» все пять сценариев присутствуют (см. §2.3).
- Probe не создаёт paid-сессий и не трогает реальную доску: только временные
  каталоги `os.tmpdir()/deus-card-lock-*`, `initCard`/`updateCard`, `after()`
  удаляет каталоги (`card-lock.test.ts:25-33`). `.deus` проекта не создаётся.
- Definition of Done C3: воспроизводимо, 3 зелёных прогона, все сценарии
  покрыты. Evidence будет перенесён в C13 — это следующий шаг, не C3.

**Реализация соответствует плану C3.** Расхождений, отсутствующего кода или
кода вне плана в C3 не выявлено.

## 4. Проход G — регрессии и контракты

- **Кто вызывает изменённый код:** C3 не меняет production-код — только новый
  тест и fixture. Worker импортирует существующие публичные API
  `readCard/updateCard/CardConflictError/CardBusyError/cardLockPath` и
  `acquireFileLock/isAlive`; сигнатуры не менялись.
- **Контракты:** тест не экспортирует ничего в `src/v2`; tsconfig видит fixture,
  typecheck 0.
- **Скрытое состояние:** тест изолирован по каталогам/`taskId`; lock-файлы и
  карточки — во временных каталогах; глобального состояния нет.
- **Деградация:** `spawn` имеет 30-секундный watchdog с `SIGKILL` и ошибкой
  (`:67-70`); `waitForFiles` — 20-секундный дедлайн (`:98-106`); зависание
  невозможно.
- **Побочные эффекты:** `after()` чистит `tempDirs`; `git status` после прогонов
  не показывает новых файлов в репозитории (только ожидаемые C1/C2/C3).

**Регрессии:** не выявлено. Targeted 293/293 подтверждает, что соседние
card/team/CLI-контракты не задеты.

## 5. Проход H — качество

- Обработка ошибок: worker различает `CardConflictError`/`CardBusyError`/`error`;
  `runPair` падает на `status==="error"` и на exit code ≠ 0; JSON-парсинг вывода
  с понятной ошибкой.
- Отладочный мусор: только один намеренный `console.log` со summary probe —
  это требование PLAN C3 п.3; `TODO`/закомментированного кода нет.
- Границы: diff не выходит за `src/v2` + `src/__tests__`; форматирование чужого
  кода не тронуто.
- Наблюдаемость: summary `{rounds,bothWin,oneWin,noneWin,torn}` печатается —
  evidence читаем.

**Проблем безопасности/производительности/надёжности:** не выявлено.

## 6. Границы задачи

- **C4+ не начаты:** в `PLAN.md` статус `[x]` только у C1 (стр. 295), C2 (389),
  C3 (486); у C4-C13 строки `Status` нет. В `card-checkpoint.ts` нет маркеров
  C4 (`cardEscalated`, `worktreeBranch`, `verifiedPlanHash` — grep пуст).
- **C3 отмечена:** `PLAN.md:486` — `**Status:** [x] done — 2026-12-08`.
- **C4 не отмечена:** статуса нет (§6.1).
- **SPEC/README/инварианты не менялись под C3:** `git status` не содержит
  `src/v2/README.md` и `SYSTEM_INVARIANTS.md` — они не модифицированы.
  `SPEC.md`/`PLAN.md` — untracked активные артефакты задачи; C3 не добавляет в
  них новых пунктов (пункты §11.7/§15 — предусловие 2b, зафиксированное до C3);
  чекбоксы §11.7 остаются `- [ ]` до финального C13, что соответствует плану.

## 7. Что не проверено и почему

1. **Полный `npm test`** не запускался: карточка C3 требует targeted-набор
   (293/293) + новый probe; полный прогон — scope C13. Риск: не покрыты
   остальные тестовые файлы, не затронутые C3.
2. **Эмпирический контроль тавтологичности** (тот же probe на коде без lock,
   ожидаем `bothWin>0`) не выполнялся: это требует отката production-кода, что
   запрещено контрактом верификатора. Опора — замер 2a `bothWin=16/30`
   (SPEC §15.1) и разбор пути `updateCard`/`withCardLock`.
3. **Дифф SPEC/PLAN против HEAD** невозможен: оба untracked. Проверено
   содержимое (C3-пункты, статусы), а не git-diff.
4. **Другие ОС/ФС** (Windows, NFS/сетевые ФС с ограничением hard link) не
   проверялись: `acquireFileLock` требует hard links; на проверенной локальной
   Linux-ФС работает.
5. **Длительный stress** (тысячи раундов, много параллельных процессов >2) не
   гонялся: вне Definition of Done C3.
6. **CI** не запускался: проверки выполнены локально, exit-коды зафиксированы.

## 8. Сводка

| Проверка | Результат |
|---|---|
| C3 probe ×3 (6/6, 30 раундов) | pass, `bothWin=0, oneWin=30, torn=0` каждый прогон |
| Targeted 4 файла | 293/293 pass |
| `npm run typecheck` | exit 0 |
| `git diff --check` | exit 0 |
| Skip/todo в тесте | нет |
| Helper — child process + pre-lock hash + barrier | подтверждено |
| 5 cross-process сценариев + stale caller hash | подтверждено |
| Границы C4+ / docs | не начаты / не менялись |

**Вердикт: `pass`. Defect class: `none`.**
