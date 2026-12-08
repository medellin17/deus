# Code verification — card-lock test stabilization (before 2b commit)

- **Task:** `2026-12-07-board-phase2b` — стабилизация флейка `card-lock`
- **Дата:** 2026-12-08
- **Корень:** `/mnt/disk-e/vibecoding/Project-Systems/deus`
- **Baseline:** HEAD `ded3253` + незакоммиченные C1–C13
- **Режим:** только чтение и прогон проверок. Код/тесты/`SPEC.md`/`PLAN.md`/
  конфиги не правились; записан только этот отчёт (+ короткий раздел в
  `code-verification-report-board-phase2b.md`).
- **Окружение:** Linux, Node `v26.13.1`, `tsx` (devDependency)

## Verdict

```text
Verdict: pass
Defect class: none
```

Стабилизация устраняет только ложное требование атрибуции `tookOverStale` в
гонке. Mutual exclusion не ослаблена; все числа исполнителя воспроизведены.

## 1. Что изменено (diff/строки)

`git status` показывает `src/__tests__/v2/card-lock.test.ts` как **untracked**,
поэтому байтового `git diff` против HEAD нет. Границы изменения подтверждены
двумя независимыми фактами:

- `stat` mtime: `card-lock.test.ts` — `2026-12-08 21:13:55`; все остальные
  `src`-файлы старше (`card-stack.ts` 20:43, `cli.ts` 20:42, `team.ts` 20:31,
  `card-checkpoint.ts` 18:21, `lock.ts` 17:36, fixture `18:14`). То есть после
  C13-отчёта (20:53) менялся **только** `card-lock.test.ts`.
- Предыдущий отчёт C3 (`code-verification-report-c3-phase2b.md:140`) прямо
  документировал старое требование: `… ровно 1 acquired, tookOverStale===true,
  второй busy, lock снят`. В текущем файле проверки `tookOverStale===true` нет.

Конкурентный stale-takeover тест, текущие строки `:352-380`:

```text
:369  const winners = [a, b].filter((result) => result.status === "acquired");
:370  const losers  = [a, b].filter((result) => result.status !== "acquired");
:371  assert.equal(winners.length, 1, ...)            // ровно один acquired — СОХРАНЕНО
:372-376 // комментарий: победитель не обязательно тот, кто делал stale-rename
:377  assert.equal(losers.length, 1, ...)              // ровно один проигравший — СОХРАНЕНО
:378  assert.equal(losers[0]?.status, "busy", ...)     // проигравший busy — СОХРАНЕНО
:379  assert.equal(fs.existsSync(cardLockPath(...)), false) // lock снят — СОХРАНЕНО
```

Удалено ровно одно: `assert.equal(winners[0]?.tookOverStale, true)`. Добавлен
4-строчный комментарий с причиной. Остальные инварианты теста на месте.

`grep` по файлу: `tookOverStale` встречается только в типе `:38` и в
комментарии `:374`; `skip`/`only`/`todo` — нет.

Production не менялся: `lock.ts`/`card-checkpoint.ts` не правились в окне
стабилизации (mtime выше). `card-checkpoint.ts` 18:21 — это окно C4, покрытое
`code-verification-report-c4-phase2b.md`, а не этой правкой.

## 2. Проверки: команды, exit code, числа

Все прогоны — без live/paid, во временных каталогах `os.tmpdir()`.

### 2.1. Один прогон (контроль)

```bash
node --import tsx --test src/__tests__/v2/card-lock.test.ts
```

- exit `0`; `tests 6`, `pass 6`, `fail 0`, `skipped 0`;
- `card-lock probe summary: {"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}`

### 2.2. Стресс: 20 последовательных прогонов

```bash
for i in $(seq 1 20); do node --import tsx --test src/__tests__/v2/card-lock.test.ts; done
```

- **20/20** exit `0`; каждый прогон `pass 6 / fail 0`;
- каждый прогон `bothWin=0, oneWin=30, noneWin=0, torn=0`;
- суммарно `20 × 30 = 600` раундов, `oneWin=600/600`.

### 2.3. Стресс: 24 параллельных прогона

```bash
for i in $(seq 1 24); do (node --import tsx --test src/__tests__/v2/card-lock.test.ts &) ; done; wait
```

- **24/24** exit `0`; каждый прогон `fail=0`;
- каждый прогон `bothWin=0, oneWin=30, noneWin=0, torn=0`;
- суммарно `24 × 30 = 720` раундов, `oneWin=720/720`.

Итог по двум стрессам: **44 прогона, 1320 раундов**, `bothWin=0`,
`oneWin=1320`, `noneWin=0`, `torn=0`. Флейк не воспроизведён.

### 2.4. Полный набор, typecheck, whitespace

| Команда | Exit | Результат |
|---|---|---|
| `npm test` (прогон 1) | 0 | **1068 tests / 1068 pass**, 147 suites, 0 fail, 0 cancelled, 0 skipped, 0 todo, 35535 ms |
| `npm test` (прогон 2) | 0 | **1068 tests / 1068 pass**, 147 suites, 0 fail, 0 cancelled, 0 skipped, 0 todo, 38737 ms |
| `npm run typecheck` (`tsc --noEmit`) | 0 | ошибок нет |
| `git diff --check` | 0 | whitespace-ошибок нет |

Полный прогон также печатает
`card-lock probe summary: {"rounds":30,"bothWin":0,"oneWin":30,"noneWin":0,"torn":0}`.
`grep -cE '^not ok|^✖'` по логу полного прогона → `0`.

## 3. Mutual exclusion не ослаблена

- 30-раундовый update-probe (не тронут) утверждает `bothWin=0`, `oneWin=30`,
  `noneWin=0`, `torn=0`: ровно одно применение (`attempt+1`, не `+2`), один
  маркер, файл валиден, lock снят.
- Конкурентный тест после удаления assert по-прежнему утверждает: ровно один
  `acquired`, ровно один проигравший, проигравший `busy`, lock-файл удалён.
- Причина флейка корректна и не связана с эксклюзивностью:
  `acquireFileLock` делает stale-захват как `rename(dead → grave)` + повторный
  `tryCreate`; второй претендент может выиграть уже **создание** нового lock и
  вернуть `tookOverStale=false`. Эксклюзивность держат атомарные `rename`
  (`stealFile`) и hard-link `tryCreate`; `stealFile` перечитывает перемещённый
  файл и возвращает живой lock на место (`lock.ts:218-258`). То есть «кто
  победил» — вопрос атрибуции, а «сколько держат одновременно» — нет.
- `withCardLock` (`card-checkpoint.ts:560-602`) флаг `tookOverStale` не читает;
  на корректность RMW/CAS он не влияет.

## 4. Single-contender takeover сохранён

- dead-pid: `card-lock.test.ts:243-270` — `mode:"update"`, dead-owner lock;
  ровно один `win`, `attempt+1`, `lastWriter=winner`, lock снят.
- unreadable/`utimes`: `:305-350` — свежий нечитаемый owner → `busy`, после
  `utimes(-120s)` → `win`, `attempt===2`, lock снят.
- Оба проверяют takeover **поведенчески**. Сам boolean `tookOverStale`
  детерминированно ассертится в generic-тесте `lock.test.ts:92`
  (`assert.equal(lock.tookOverStale, true)` на мёртвом owner). В
  `card-lock.test.ts` отдельного assert флага больше нет — см. §5.1.

## 5. Остаточный риск (не блокер)

1. **Атрибуция `tookOverStale` в гонке.** Комментарий говорит, что флаг
   «asserted deterministically in the single-contender dead-pid test». Строго:
   этот тест проверяет takeover по поведению (win/attempt/lock), а не boolean;
   детерминированный assert флага живёт в `lock.test.ts:92`. Формулировка
   комментария чуть неточна, функционально ничего не ломает.
2. **Поле `tookOverStale` стало неиспользуемым в card-lock test.** В
   `WorkerResult` (`:38`) и worker-выводе (`fixtures/card-lock-worker.ts:189,195`)
   оно осталось, но ни один assert его не читает. Мёртвый выход, безопасно.
3. **Многопретендентный (3+) rename-TOCTOU** не стрессирован в этом тесте; для
   двух претендентов эксклюзивность подтверждена. Вне scope стабилизации.
4. Сама гонка атрибуции в `lock.ts` остаётся; она задокументирована в residual
   `code-verification-report-board-phase2b.md` (оговорка 1) как кандидат на
   отдельную карточку/усиление C3. Стабилизация теста её не маскирует:
   mutual exclusion по-прежнему проверяется.

## 6. Границы 2b / C13

- Изменение не расширяет scope 2b: production `src/v2/*`, `SPEC.md`,
  `PLAN.md`, `SYSTEM_INVARIANTS.md`, README, CLI не тронуты этой правкой
  (mtime и `git status`).
- C13-границы целы: live-CLI `flow=stack|stack_strict` по-прежнему отказ,
  `costKnown=false`, нет `appliedUsageKeys`/reconciliation; правка тестовая.
- Тест не создаёт `.deus` проекта и платных сессий: только `initCard`/
  `updateCard`/`spawn` во временных каталогах, `after()` чистит.

## 7. Что не проверено и почему

1. **Байтовый diff untracked-файла** против состояния до стабилизации
   невозможен: файл не в git. Опора — старый отчёт C3 (`:140`), текущее
   содержимое и изоляция по mtime.
2. **Эмпирическое воспроизведение флейка до правки** не выполнялось: требует
   возврата удалённого assert, что запрещено контрактом верификатора.
3. **Live/paid** не запускались (запрещено). **Windows/сетевые ФС** не
   проверялись (`acquireFileLock` требует hard links).
4. Полный `npm test` прогнан 2 раза (оба зелёные); больше — не требовалось.

## 8. Сводка

| Проверка | Результат |
|---|---|
| Изменён только `card-lock.test.ts` | подтверждено (mtime + untracked) |
| Удалён только ложный `tookOverStale` assert | подтверждено (C3 report + файл) |
| Один winner / loser busy / lock снят | сохранено |
| Single-contender dead-pid + utimes takeover | сохранено (поведенчески); флаг — `lock.test.ts:92` |
| 20 последовательных | 20/20, `bothWin=0, oneWin=30, torn=0` |
| 24 параллельных | 24/24, `bothWin=0, oneWin=30, torn=0` |
| `npm test` ×2 | 1068/1068 оба |
| `npm run typecheck` | exit 0 |
| `git diff --check` | exit 0 |
| C13/2b границы | не расширены |

**Вердикт: `pass`. Defect class: `none`.**
