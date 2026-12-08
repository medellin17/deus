# Code verification — C6 phase 2b (hash guard SPEC/PLAN + `case "succeeded"`)

Date: 2026-12-08
Verifier: subagent (code-verifier)
Repo: `/mnt/disk-e/vibecoding/Project-Systems/deus`
HEAD: `ded3253` + C1–C5 (pass) + C6 (working tree, uncommitted)
Scope: C6 только. Код/тесты/SPEC/PLAN не менялись.

Verdict: **pass**

Defect class: **none**

---

## 1. Executed checks (команда / exit / числа / хвост)

### 1.1 card-stack + team (из «Как проверить?» C6)
```
node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/team.test.ts
EXIT=0
ℹ tests 180
ℹ pass 180
ℹ fail 0
```
Раздельно:
```
node --import tsx --test src/__tests__/v2/card-stack.test.ts
EXIT=0   ℹ tests 64   ℹ pass 64   ℹ fail 0
node --import tsx --test src/__tests__/v2/team.test.ts
EXIT=0   ℹ tests 116  ℹ pass 116  ℹ fail 0
```
Совпадает с заявленным 64/64 и 116/116.

### 1.2 typecheck
```
npm run typecheck   (tsc --noEmit)
TC_EXIT=0   (пустой вывод ошибок)
```

### 1.3 diff hygiene
```
git diff --check
EXIT=0
```

### 1.4 full suite (регрессия)
```
npm test   (node --import tsx --test "src/__tests__/**/*.test.ts")
TEST_EXIT=0
ℹ tests 1046
ℹ suites 147
ℹ pass 1046
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
```

Ни один прогон не упал; все exit=0.

---

## 2. Acceptance C6 (по DoD в PLAN §C6, SPEC §8.3 / §11.4)

### 2.1 Helper читает точные байты и сверяет три хэша — ПОДТВЕРЖДЕНО
`src/v2/card-stack.ts:414` `export function assertCardDocumentsUnchanged(card, cardDir)`:
- SPEC: `fs.readFileSync(specFile(cardDir))` → `hashBytes(buffer)`; сверка `card.spec.hash !== specHash || card.approval.hash !== specHash` (строки 421–436). Точные байты, не текст.
- PLAN: `readPlanPair(cardDir)` (строки 444–450) — тот же путь, что 2a: `validateStackPlan(JSON.parse(plan.json))`, затем `markdown !== renderStackPlanMarkdown(plan)` → error (строки 391–404); hash markdown `hashBytes(Buffer.from(markdown,"utf-8"))`.
- Сверка plan hash: `pair.hash !== card.plan.hash` → throw (строки 451–456).
- Все три (`spec.hash`, `approval.hash`, `plan.hash`) сверяются.

### 2.2 Mismatch → `invalid_checkpoint` с понятным текстом — ПОДТВЕРЖДЕНО
- SPEC: `CardCheckpointError("invalid_checkpoint", "SPEC.md changed after approval; restore it or reset the stack")` (строки 432–435).
- PLAN hash: `"PLAN.md changed after approval; restore it or reset the stack"` (451–455).
- plan.json несовпадение: `"PLAN.md does not match plan.json; restore the runner-owned plan files"` (399–403), оборачивается в `invalid_checkpoint` (448–449).
Тесты `assert.match(result.error, /SPEC\.md changed after approval/)`, `/PLAN\.md/`, `/does not match/` — проходят.

### 2.3 Guard перед implementer/verifier/closing — ПОДТВЕРЖДЕНО
`guardCardDocuments` (`card-stack.ts:206`) превращает mismatch в durable `status:"blocked"` через `persist` (CAS `expectedFileHash`, строки 571–587) и возвращает `blocked(...)`.
- Implementer: `runImplementing` guard на входе (1300) и перед каждой сессией в цикле (1362), `execute` — только после (1375).
- Verifier: guard на входе (1550) и перед `execute` (1582→1585).
- Closing: guard на входе (1955) и перед `execute` вну��ри цикла (2008→2011).

### 2.4 Guard на входе `case "succeeded"` (`team.ts`) — ПОДТВЕРЖДЕНО
`team.ts:1050` `case "succeeded"`:
- re-read durable card (1056), затем `assertCardDocumentsUnchanged(closingSnapshot.card, cardDir)` (1063) **до** комментария о внешнем финализаторе C10 (1087–1089).
- На mismatch: `blockSucceededCard` → CAS `succeeded → blocked` (784–816), `board.block(...)` (1074), возврат `status:"blocked"` (1078–1084). Внешний путь не вызывается (в C6 его нет; прогон останавливается на `"card succeeded; external submit is stage 2b"`).

### 2.5 Mismatch → card/board blocked, сессия не вызвана — ПОДТВЕРЖДЕНО
- card-stack: `blocked` status + `executor.calls.length === 0` в тестах implementer/closing (card-stack.test.ts:775, 834); verifier — calls обрываются на `implement-card-1` до verify (793, 815).
- team: `guardCalls.length === 0`, `board` → blocked, `card.status === "blocked"`, `blocked===1`, exit 2 (team.test.ts:3379–3387).

### 2.6 Подмена `plan.json` при совпадающем `PLAN.md` ловится — ПОДТВЕРЖДЕНО
Тест card-stack.test.ts:797 «blocks the verifier when plan.json no longer matches PLAN.md»: во время implementation пишется другой валидный `plan.json` при неизменном `PLAN.md` → `readPlanPair` возвращает `does not match`, verifier не вызван, card `blocked`. Тот же механизм отсекает и подмену `PLAN.md` при неизменном `plan.json` (render mismatch), и согласованную подмену пары с чужим hash (`pair.hash !== card.plan.hash`).

### 2.7 Восстановление байтов → retry продолжает — ПОДТВЕРЖДЕНО
Тест card-stack.test.ts:838: edit SPEC → `blocked`, 0 сессий; restore approved bytes → второй прогон `succeeded`, calls `[implement-card-1, verify-card-1, close]`, card `succeeded`.

### 2.8 `flow=session` не затронут — ПОДТВЕРЖДЕНО (код-трассировка)
Guard живёт только в `runCardStack` (stack-путь). `runStackTask` вызывается лишь при `task.flow !== "session"` (`team.ts:1158`); `flow=session` идёт другим путём и `assertCardDocumentsUnchanged`/`guardCardDocuments` не вызывает. Валидация `flow` ограничена `CARD_STACK_FLOWS = ["stack","stack_strict"]` (`card-stack.ts:146,501`).

### 2.9 Helper экспортирован для C10; merge guard в C10, не потерян — ПОДТВЕРЖДЕНО
- `export function assertCardDocumentsUnchanged` (`card-stack.ts:414`), импортируется в `team.ts:22`.
- C6, как и предписано, **не** содержит/не тестирует `commitWorktree`/`mergeBranch` (их до C10 нет).
- PLAN §C10 (строки ~1095–1125 C10) явно закрепляет: hash guard перед `commitWorktree` и `mergeBranch` через `assertCardDocumentsUnchanged`/`guardCardDocuments` (helper экспортирован), mismatch → `blocked`, merge не запускается. Требование не потеряно, перенесено в C10.

### 2.10 Статусы карточек — ПОДТВЕРЖДЕНО
- C6: `**Status:** [x] done — 2026-12-08` (PLAN.md:757).
- C7 (PLAN.md:835) и C10 (PLAN.md:1077) — строки `Status` нет = не начаты.
- C1–C5 отмечены done (PLAN.md:295,389,486,549,612).

---

## 3. Границы (scope / invariants)

- `git status --short` изменённые/новые файлы: `card-checkpoint.ts`, `card-stack.ts`, `cli.ts`, `lock.ts`, `stack.ts`, `team.ts` + соответствующие тесты (`card-stack`, `team`, `card-checkpoint`, `cli-board`, `lock`, новый `card-lock`, `fixtures/`), новый `stack-card.ts`, а также `SPEC.md`/`PLAN.md` (артефакты задачи, untracked).
- `README.md`, `SYSTEM_INVARIANTS.md`, `AGENTS.md`, `ARCHITECTURE.md`, `DESIGN-*.md` — **не изменялись** (в `git status` отсутствуют), т.е. реализация не правила доки/инварианты под себя).
- Изменённое множество соответствует C1–C6 (cumulative uncommitted); C7-специфичных файлов/изменений не добавлено.
- `grep console.log|TODO|FIXME|XXX|debugger` по `card-stack.ts`/`team.ts` — пусто (нет отладочного мусора).

---

## 4. Проход F (соответствие плану)

Все запланированные C6-изменения реализованы ровно в объёме:
- helper + обёртка + экспорт;
- вызовы перед implementer/verifier/closing и в `case "succeeded"`;
- mismatch → fail-closed (`blocked`), сессия/внешний путь не запускаются;
- commit/merge сознательно не в C6 — закреплено в C10.

Кода вне плана в C6 не выявлено. **Реализация соответствует плану.**

## 5. Проход G (регрессии / контракты / деградация)

- Изменённый код изолирован в stack-пути; `flow=session` не вызывает guard (2.8).
- Контракт `assertCardDocumentsUnchanged` новый (экспорт), обратной совместимости не нарушает; `runCardStack`/`runStackTask` сигнатуры не менялись.
- Fail-closed деградация: при недоступном/битом SPEC/PLAN/plan.json — `invalid_checkpoint` → `blocked`, платная сессия/merge не запускаются (не проглатывает ошибку молча).
- Один писатель `card.json`: `persist`/`blockSucceededCard` пишут через `updateCard` с `expectedFileHash` (CAS), единственный владелец — `card-checkpoint`. Скрытого разделяемого состояния guard не вводит.
- Полный suite 1046/1046 — регрессий не выявлено.
`[Регрессии/контракты]: не выявлено.`

## 6. Проход H (безопасность / ошибки / наблюдаемость)

- Пойманы только `CardCheckpointError`; прочие исключения пробрасываются (`guardCardDocuments:213-214`, `team.ts:1065`, `blockSucceededCard`). Пустых catch с проглатыванием нет — там, где catch пуст (board write best-effort), причина уже записана в card/reason.
- Debug-мусора нет.
- guard стоит на всех точках расхода (до `execute`) — платная сессия при drift не тратится.
`[Безопасность/ошибки]: не выявлено.`

---

## 7. Что НЕ проверено и почему

1. **Реальные платные/live-сессии и провайдер** — по ограничению задачи не запускались; используется FakeExecutor. Поведение перед `execute` проверено тестами (calls.length), сам факт `execute` — мок.
2. **Сам merge/commit guard (C10)** — C10 не начат; проверен только контракт экспорта helper и закрепление требования в PLAN §C10. Исполняемость guard'а перед `commitWorktree`/`mergeBranch` будет верифицирована в C10.
3. **Кросс-процессная конкуренция guard'а** — для C6 не требуется (guard — read-only проверка + CAS-запись через существующий lock/CAS из C2); конкурентность CAS покрыта тестами C2, отдельно для C6 не гонялась.
4. **Edge `closingSnapshot === undefined`** в `case "succeeded"` (`team.ts:1061`): если `readCard` вернёт `undefined` (а не бросит), guard пропускается и код уходит в ветку `"external submit is stage 2b"`. В C6 внешнего пути нет → безопасно (fail-safe, ничего не коммитится). Отмечено как наблюдение, не дефект C6; в C10 при вставке finalizer'а этот путь надо перепроверить (finalizer всё равно требует durable card).

---

## Итог

- Проверено исполняемо: 64/64 + 116/116 (unit по C6), 1046/1046 (full suite), typecheck 0, `git diff --check` 0.
- Все acceptance-пункты C6 и DoD выполнены; границы соблюдены; `flow=session` не затронут; C6 отмечена, C7/C10 не начаты; helper экспортирован, merge guard закреплён за C10.
- `Defect class: none` — pass.
