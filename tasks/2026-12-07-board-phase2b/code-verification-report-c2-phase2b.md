# Code verification — C2 phase 2b: `updateCard` + все write-пути `card.json` под lock

> **Внимание:** лимит шагов агента исчерпан до вызова `write`. Файл
> `.context/code-verification-report-c2-phase2b.md` **не создан**; по контракту
> возвращаю полный Markdown в ответе.
>
> Baseline: `/mnt/disk-e/vibecoding/Project-Systems/deus`, HEAD `ded3253` + C1 + C2 в рабочем дереве
> Date: 2026-12-08
> Verifier: subagent (independent)

## Verdict

**fail** (по C2 acceptance — все пункты executed-проверки зелёные; fail из-за
регрессии против SPEC §11.3/§11.7, внесённой размещением `card.lock` в каталоге
карточки)

```text
Defect class: code
```

## Изменённые файлы / границы

```
 M src/__tests__/v2/card-checkpoint.test.ts | 360 +++++
 M src/__tests__/v2/card-stack.test.ts      |  23 ++
 M src/__tests__/v2/cli-board.test.ts       |   5 +
 M src/__tests__/v2/lock.test.ts            |  64 ++   (C1, pass)
 M src/v2/card-checkpoint.ts                | 296 ++-
 M src/v2/card-stack.ts                     |  66 ++-
 M src/v2/cli.ts                            |  16 +-
 M src/v2/lock.ts                           | 325 ++-  (C1, pass)
 M src/v2/team.ts                           |  22 +-
?? PLAN.md
?? SPEC.md
```

- `README.md`, `SYSTEM_INVARIANTS.md`, `package.json` не менялись.
- `lock.ts`/`lock.test.ts` — рабочее дерево C1 (C1 verified pass, отдельный отчёт).
- C2 отмечена: `PLAN.md:389` `Status: [x] done — 2026-12-08`.
- C3 не начат: нет `src/__tests__/v2/card-lock.test.ts` и `fixtures/card-lock-worker.ts`; у C3 нет `Status`.
- C4+ не начаты. Live/платные прогоны не запускались.

## Исполненные проверки

| # | Команда | Exit | Итог |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-board.test.ts src/__tests__/v2/team.test.ts` | 0 | tests 291 / suites 25 / pass 291 / fail 0 |
| 2 | `npm run typecheck` (`tsc --noEmit`) | 0 | без ошибок |
| 3 | `git diff --check` | 0 | пробельных ошибок нет |
| 4 | `npm test` | 0 | tests 1003 / suites 141 / pass 1003 / fail 0 / cancelled 0 / skipped 0 (~33.5 s) |
| 5 | `grep -rn "writeCard(" src/v2 --include='*.ts'` | 0 | только `card-checkpoint.ts` (648 definition, 688/726 внутренние); вне тестов/`card-checkpoint` — ноль |
| 6 | `grep -rn "writeCardFile(" src/v2` | 0 | только `card-checkpoint.ts` |
| 7 | `grep -rn 'card.json' src/v2 | grep -v card-checkpoint.ts` | 1 | только чтение/ошибки, записи файла нет |
| 8 | Smoke `/tmp/opencode/deus-c2-smoke/smoke.ts` | 0 | `trailing newline: true`, `2-space: true`, lock после init/update отсутствует, stale hash → `CardConflictError` + файл не изменён (`planRework=1`), прямой `writeCard` с устаревшим hash → `CardConflictError` |

Число 1003 совпадает с C1 (997) + 6 новыми: 5 `updateCard`-тестов и 1
`card-stack` cancel-тест.

## Acceptance C2

| Пункт | Статус | Evidence |
|---|---|---|
| `updateCard` pre-lock `expectedFileHash` | **pass** | Код `card-checkpoint.ts:669-692`; тест «rejects a stale caller hash without changing the file» |
| re-read под lock | **pass** | `withCardLock` читает `readCard` после `acquireFileLock`, до `fn` (`:526-570`) |
| conflict semantics (строка/undefined) | **pass** | строка ≠ hash → `CardConflictError`; `undefined` → «файла быть не должно»; тесты stale/absent/omitted |
| CAS по текущему snapshot | **pass (code)** | `updateCard` → `writeCard(..., {expectFileHash: current.fileHash})` (`:688`); direct `writeCard` CAS остался и проверен smoke |
| `mutate→undefined` без записи | **pass** | тест «skips the write when mutate returns undefined» (байты до/после равны) |
| все call-site под lock | **pass** | `initCard` (`:722`), `approveSpec` (`:813`), `card-stack.persist` (`:438`), `appendSessionUsage` (`:486`), `team.blockRunningCard`/`markCardBlocked` (`:611`,`:653`), `cli.cancelCardWithCas` (`:1661`), stack `spec-ready` через `prepareStackSpecReady`→`approveSpec` (`cli.ts:1759,1763`) |
| нет прямых `writeCard` вне `card-checkpoint.ts` | **pass** | grep #5/#6/#7 |
| `approveSpec` одна секция, без nested lock, идемпотентность | **pass** | Один `withCardLock`; внутри только `writeCardFile`/`writeAtomic`/`confirmSpecStatus` (не берут lock). Идемпотентность: тесты «is a no-op without a write…», «is a no-op in implementing…». Nested lock дал бы `CardBusyError` мгновенно — такие тесты зелёные |
| корректность `projectDir` из `cardDir` | **pass** | `resolve(cardDir, "..","..","..","..")` = `<projectDir>` для `<p>/.deus/runs/<r>/<t>`; `runCardStack` валидирует `cardDir === cardDirFor(...)`; все тесты `approveSpec`/`spec-ready` читают карточку именно по выведенному пути (иначе был бы conflict) |
| `appendSessionUsage` сохраняет `cancelled` | **pass** | тест «keeps cancelled and appends usage when the card is cancelled mid-session»: `status=cancelled`, `usage.length=1` |
| usage не теряется/не дублируется | **pass** | `mutate` вызывается только после hash-проверки; конфликтный attempt не пишет; тест usage=1 |
| retry не маскирует второго writer | **pass** | `for attempt=1;;` с `attempt>=2 → throw`; второй `CardConflictError`/`CardBusyError` уходит наверх (`card-stack.ts:495`) |
| `blockRunningCard` не оставляет `card=running`/board=blocked | **pass** | при ошибке возвращает строку, caller не делает `board.block` (`team.ts:852-865`); тест «C9: recovery closes the C7-pass↔board.block window» |
| `markCardBlocked` | **pass (по карточке)** | переведён на `updateCard`, mutate пишет только из `running`; см. наблюдение N2 |
| `cancelCardWithCas` tombstone | **pass** | mutate `cancelled`/no-op; idempotent guard; битые/missing пути обрабатываются как раньше |
| stack `spec-ready` | **pass** | `prepareStackSpecReady` → `approveSpec` (одна lock-секция); cli-board suite зелёный |
| read-only `--board` не создаёт `card.lock` | **pass** | тест `cli-board.test.ts:2079-2083` (в прогоне 291/291); `--board` не вызывает `approveSpec`/`updateCard` |
| single-process формат не изменился | **pass** | `writeCardFile` сериализация не тронута; smoke: 2-space + `\n` |
| CAS не ослаблен | **pass** | `writeCard` сохранён и проверяет hash; smoke direct-CAS → conflict |

## Defect [Major]

**Stale `card.lock` в карточке без `card.json` превращает auto-recovery в
`blocked` + `reset-stack`.**

- `cardDirHasFiles` (`team.ts:589-601`) = `fs.readdirSync(cardDir).length > 0`.
- `runStackTask` (`team.ts:776-781`): `readCard === undefined && cardDirHasFiles`
  → `fail("card.json is missing but the card directory has artifacts; use reset-stack", "blocked")`.
- Recovery (`team.ts:~1593`) делает ту же проверку и ставит `blocked`/…,
  `initCard` при этом не вызывается.
- C2 размещает lock **в этом же каталоге** (`cardLockPath` =
  `…/<stackRun>/<taskId>/card.lock`) и создаёт его **до** `card.json`
  (`withCardLock` → `acquireFileLock` → `mkdirSync` + `tryCreate`; release только
  в `finally`).
- Падение/kill между созданием lock и `writeCard` (окно инициализации) оставляет
  в каталоге ровно `card.lock` без `card.json`. Следующий прогон видит «artifacts»
  и блокируется, хотя lock stale и `withCardLock` взял бы его без ручного
  вмешательства.

Противоречит SPEC:
- §11.3 (2a): «падение между `attachStackRun` и `card.json` не оставляет вечный
  `blocked`: следующий прогон создаёт checkpoint…»;
- §11.7: «Stale lock (pid мёртв) восстанавливается без ручного удаления».

Это регрессия, внесённая C2 (раньше каталог в этом окне оставался пустым).
Ущерб: `blocked` + ручной `reset-stack`, потери платной работы нет.

**Рекомендация:** не считать `card.lock` (и `card.lock.stale.*`) артефактом в
`cardDirHasFiles` либо снимать stale lock до решения «artifacts»; добавить тест
«attach → в каталоге только stale `card.lock` → recovery создаёт `card.json` и
идёт дальше».

**Статус подтверждения:** механизм — `ПОДТВЕРЖДЕНО` чтением кода
(`readdirSync(...).length > 0` при наличии файла; оба call-site стоят до
`initCard`). End-to-end прогон `ПОДТВЕРЖДЕНО` не получено: мой temporary-probe
(`/tmp/opencode/deus-c2-smoke/recover.ts`) дошёл до создания каталога
(`cardDir entries: ['card.lock']`) и упал на моей же ошибке в run-id
(`RUN_ID` не принимает `run-probe-next`), до вызова `runCodingTeam` не дошёл —
лимит шагов закончился. Рекомендуется воспроизвести одну итерацию до закрытия C2.

## Прочие наблюдения (не дефекты C2)

1. **N1.** `approveSpec` на идемпотентной ветке возвращает pre-lock `snapshot`,
   а не `current`. Безопасно: до ветки hash уже проверен, значит содержимое
   байт-идентично. Не дефект.
2. **N2.** `markCardBlocked` ловит все ошибки, включая новый `CardBusyError`;
   recovery может оставить `board=blocked` + `card=running` при транзиентном
   lock-busy. Унаследованная best-effort семантика 2a (раньше так же глотался
   CAS-conflict); учесть в C9/recovery hardening.
3. **N3.** `appendSessionUsage`'s `mutate` берёт `phase`/`attempt` из
   перечитанной карточки, а не из сессионного snapshot. Семантическая мелочь,
   тестами не зафиксирована.
4. **N4.** Явного теста «approveSpec не берёт lock дважды» нет, но nested lock
   дал бы мгновенный `CardBusyError`, а все `approveSpec`/`spec-ready` тесты
   зелёные; структурно двойного lock нет.
5. **N5.** CAS-по-текущему-snapshot не покрыт unit-тестом напрямую (нужен
   writer в обход lock); это цель C3 cross-process probe.
6. **N6.** `updateCard` по отсутствующей карточке создаёт пустой каталог
   run/task (side effect `acquireFileLock`'s `mkdirSync`); `cardDirHasFiles`
   считает только файлы, так что пустой каталог не мешает. Не дефект.
7. `CardBusyError` — `invalid_checkpoint`, маппится в `blocked`
   (`card-stack.ts:1067-1082`), соответствует §15.2.4.

## Что не проверено и почему

- **Cross-process 30-раундовый probe `bothWin=0`/`torn=0`** — карточка C3, не
  начата; §11.7 пока не закрыт (ожидаемо для C2).
- **End-to-end stale-lock-without-card recovery** — probe оборван (см. выше).
- **Relative `projectDir` в `projectDirFromCardDir`** — все реальные call-site
  передают `process.cwd()`/абсолютный путь, `runCardStack` валидирует `cardDir`;
  отдельно не гонял.
- **Windows/симлинки `cardDir`** — цель Linux, не проверял.
- **Live/платные прогоны** — запрещены.

## Итог

Все заявленные проверки C2 executed и зелёные: 1003/1003, typecheck 0,
`git diff --check` 0, все write-пути под lock, CAS сохранён, формат карточки не
изменён, C3+ не начаты. Но C2 внесла [Major] регрессию: `card.lock` в каталоге
карточки ломает auto-recovery «attach → нет card.json» и требование «stale lock
без ручного удаления». Нужен минимальный фикс `cardDirHasFiles`/снятия stale
lock и регрессионный тест до pass.

---

## Re-verify (2026-12-08)

> Повторная проверка после rework по [Major] выше. Изменён только `src/v2/team.ts`
> и `src/__tests__/v2/team.test.ts`; остальные файлы рабочего дерева те же, что в
> первичной проверке (diffstat `card-checkpoint` 296, `card-stack` 66, `cli` 16,
> `lock` 325 — совпадает).

### Verdict re-verify

**pass** — Major закрыт, новых Critical/Major нет.

```text
Defect class: none
```

### Closure [Major]

**Stale `card.lock` без `card.json` больше не блокирует auto-recovery.**

- `src/v2/team.ts:599-601` — новый предикат:
  `isCardLockArtifact(name) = name === "card.lock" || name.startsWith("card.lock.")`.
  Покрывает сам lock, tmp-файл `tryCreate` (`card.lock.<pid>.<ts>.tmp`) и grave
  `stealFile` (`card.lock.stale.<pid>.<ts>`).
- `src/v2/team.ts:604-611` — `cardDirHasFiles` теперь
  `readdirSync(cardDir).some((name) => !isCardLockArtifact(name))`. Игнорируются
  **только** имена, производные от `card.lock`; любой другой файл (`SPEC.md`,
  `PLAN.md`, `plan.json`, `questions*`, `*-attempt-*.md`, что угодно) даёт
  `true` — «artifacts» по-прежнему блокируют создание checkpoint поверх чужой
  работы.
- Оба call-site используют одну функцию: `team.ts:786` (`runStackTask`) и
  `team.ts:1594` (recovery) — grep `cardDirHasFiles` даёт ровно эти два вызова
  плюс определение; дублирующих `readdirSync`-проверок нет.
- Stale lock снимается не вручную: recovery возвращает карточку в стадию, где
  `initCard` → `withCardLock` → `acquireFileLock` видит мёртвый pid, делает
  takeover и пишет `card.json`; release — в `finally`. Тест подтверждает
  `existsSync(cardLockPath(...)) === false` после прогона.
- Регрессионные тесты:
  - `team.test.ts:3067` «recovers a missing card when only stale lock files are
    left behind»: создаёт `card.lock` + `card.lock.<pid>.1.tmp` +
    `card.lock.stale.<pid>.1` с мёртвым pid, гоняет полный fake stack и проверяет:
    `blockedReason !== "...has artifacts"`, `card.json` создан и
    `phase=implementing`, lock удалён, `discover` вызван, `result.blocked=1`
    (только штатный staging-стоп 2b).
  - `team.test.ts:3108` «still blocks when a stale lock sits next to a real
    artifact»: lock + `SPEC.md` → `calls.length=0`, board `blocked`,
    `invalid_checkpoint`, `card.json` не создан.

### Исполненные проверки (re-verify)

| # | Команда | Exit | Итог |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 112 / suites 7 / pass 112 / fail 0 |
| 2 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/card-stack.test.ts src/__tests__/v2/cli-board.test.ts` | 0 | tests 181 / suites 18 / pass 181 / fail 0 |
| 3 | `npm run typecheck` (`tsc --noEmit`) | 0 | без ошибок |
| 4 | `git diff --check` | 0 | пробельных ошибок нет |
| 5 | `npm test` | 0 | tests 1005 / suites 141 / pass 1005 / fail 0 / cancelled 0 / skipped 0 (~31.5 s) |
| 6 | `grep -rn "writeCard(" src/v2 --include='*.ts'` | 0 | только `card-checkpoint.ts`: 648 (definition), 688, 726; вне — ноль |
| 7 | `grep -rn "cardDirHasFiles" src/v2` | 0 | определение 604 + вызовы 786, 1594 |
| 8 | `grep -n "isCardLockArtifact" src/v2/team.ts` | 0 | определение 599 + использование 606 |
| 9 | `grep -n "isCardLockArtifact\\|card.lock.*artifact" PLAN.md SPEC.md` | 1 | совпадений нет — SPEC/PLAN под фикс не правились |
| 10 | `git status --short README.md SYSTEM_INVARIANTS.md SPEC.md PLAN.md package.json` | 0 | только `?? PLAN.md`, `?? SPEC.md` (untracked с начала задачи); README/INVARIANTS/package.json не менялись |

Рост 1003 → 1005 совпадает с заявленными +2 тестами; team 110 → 112.

### C2 acceptance после rework

Не ослаблены:

- `writeCard` по-прежнему только в `card-checkpoint.ts` (grep #6); `updateCard`/
  `withCardLock` call-site не менялись — rework затронул только предикат
  «каталог содержит артефакты» и `updateCard`-перевод двух функций, уже
  входивших в C2 (см. ниже).
- CAS/lock/format: `card-checkpoint.ts`, `lock.ts`, `card-stack.ts`, `cli.ts`
  в diffstat не изменились относительно первичной проверки; `writeCardFile`
  сериализация не тронута. Предыдущие evidence (291 targeted, stale-hash
  conflict, direct-CAS conflict, read-only `--board` без `card.lock`) остаются
  валидны — в re-verify перезапущены 181 тест этих трёх файлов и весь `npm test`.
- C2 acceptance не деградировал: `team.test.ts` теперь 112/112 (включая прежние
  recovery/C9-тесты), `npm test` 1005/1005.

### Новые проблемы

Нет Critical/Major. Наблюдения:

- **R1.** `card.lock.*` временные/grave-файлы после аварии теперь не блокируют
  recovery, но и не удаляются: каталог может накапливать литеральные
  `card.lock.<pid>.<ts>.tmp` / `.stale.*`. Вред только косметический (игнорируются
  проверкой), уборка — кандидат в C9/C13, не блокер.
- **R2.** Тест «lock + artifact» использует owner без `taskId`/`stackRun`
  (`{pid, runId:"run-dead", kind:"card"}`), т.е. при достижении lock он был бы
  `ambiguous` и fail-closed; до lock дело не доходит из-за `SPEC.md`. Это не
  ослабляет проверку (сценарий именно про artifact-gate), а ambiguous-owner путь
  отдельно покрыт в `card-checkpoint.test.ts`.
- **R3.** В `src/v2/team.ts` rework-диф включает перевод `markCardBlocked`/
  `blockRunningCard` на `updateCard` (это часть C2, не нового объёма); поведение
  и тесты не изменились.

### Границы

- C3 не начат: нет `src/__tests__/v2/card-lock.test.ts`, нет
  `src/__tests__/v2/fixtures/` с lock-worker; у C3 в `PLAN.md` нет `Status`.
- C4+ не начаты. `SPEC.md`/`PLAN.md` не правились под фикс (grep #9; оба
  untracked с начала задачи, поэтому git-диффа по ним нет — проверено по
  содержимому). README/`SYSTEM_INVARIANTS.md` не менялись.
- Live/платные прогоны не запускались.

### Что не проверено (re-verify)

- **Реальный SIGKILL в окне init** — тест имитирует оставшийся `card.lock` с
  мёртвым pid, а не убивает процесс; для инварианта эквивалентно, но фактического
  kill-прогона нет.
- **Cross-process 30-round probe `bothWin=0`/`torn=0`** — C3, не начат.
- **Относительный `projectDir`** в `projectDirFromCardDir` и Windows/симлинки —
  как и в первичной проверке, не гонял (цель Linux, реальные call-site дают
  абсолютный путь).
