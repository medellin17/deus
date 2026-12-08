# Верификация C4 phase 2b — optional-поля прогресса `card.json`

- **Дата:** 2026-12-08
- **Базовая линия:** HEAD `ded3253`
- **Рабочее дерево:** C1–C4 (кумулятивно), задача не закоммичена
- **Verdict:** `pass`
- **Defect class:** `none`

## Команды и evidence

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts src/__tests__/v2/card-stack.test.ts` | `0` | `tests 111`, `pass 111`, `fail 0`, `skipped 0` |
| 2 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` | `0` | `tests 69`, `pass 69`, `fail 0` |
| 3 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | `0` | `tests 42`, `pass 42`, `fail 0` |
| 4 | `npm run typecheck` (`tsc --noEmit`) | `0` | без вывода |
| 5 | `git diff --check` | `0` | без замечаний |

Хвост тестов (комбинированный прогон):
```text
ℹ tests 111
ℹ suites 17
ℹ pass 111
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
```

## Соответствие acceptance C4

### 1. Все 9 optional-полей в типе и валидации — PASS
`src/v2/card-checkpoint.ts:155-164`:
`cardEscalated?`, `escalationFeedback?`, `verifiedPlanHash?`,
`preCardFingerprint?`, `reworkFeedback?`, `gateFeedback?`,
`worktreeBranch?`, `worktreeBaseCommit?`, `worktreeBaseBranch?`.

Валидация `validateCard` (`:344-370`):
- `cardEscalated` — `typeof === "boolean"`, если задано (`:356-358`);
- 8 строковых полей — `isNonEmptyString`, если заданы (`:359-370`).

### 2. Невалидные значения → `invalid_checkpoint` — PASS
Тесты в `card-checkpoint.test.ts`:
- `:612-617` `currentCard`: 0 и 7 проходят; 8, -1, 1.5 → `expectInvalidCheckpoint`;
- `:620-627` `cardRework`/`cardPlanRework`: 0/1 проходят; 2, -1 → invalid;
- `:629-633` `gateAttempt`: 0/42 проходят; -1, 1.5 → invalid;
- `:636-641` `cardEscalated`: true/false проходят; `"yes"` → invalid;
- `:644-658` все 8 строковых полей: `"value"` проходит; `""` и `42` → invalid.
`invalid()` бросает `CardCheckpointError("invalid_checkpoint", ...)`; `expectInvalidCheckpoint` проверяет именно `code === "invalid_checkpoint"`.

### 3. Границы — PASS
- `currentCard`: `isCount(value.currentCard)` (неотрицательное целое) и `<= MAX_CURRENT_CARD = 7` (`:62-63`, `:344-345`).
- `cardRework` / `cardPlanRework`: `<= 1` (`:347-351`).
- `gateAttempt`: `isCount` → целое `>= 0` (`:353-355`). `isCount` = `Number.isInteger && >= 0` (`:265-267`).
- `cardEscalated`: boolean (`:356`).
- worktree/feedback: непустые строки (`:359-370`).

### 4. `KNOWN_KEYS` дополнен; unknown-поля переживают RMW — PASS
- `KNOWN_KEYS` содержит все 9 новых ключей (`:623-631`), плюс прежние.
- `writeCardFile` сливает неизвестные ключи: `extra[key] = value` для `!KNOWN_KEYS.has(key) && !(key in card)`, затем `merged = { ...extra, ...card }` (`:671-677`).
- Тест `:722-748` «preserves worktree fields and unknown keys across RMW»: после RMW сохранены `worktreeBranch`, `worktreeBaseCommit`, `worktreeBaseBranch` и `futureField` (`deepStrictEqual`), `currentCard` обновился до 3.

### 5. Инварианты approval/plan/phase/succeeded не ослаблены — PASS
Диф `validateCard` — только аддитивные проверки. Блоки без изменений:
- `approval` обязателен для `planning…closing` (`:422-432`);
- `plan` обязателен с `plan_review` (`:433-441`);
- `status=succeeded` только с `phase=closing` (`:417-419`);
- `waiting` только `awaiting_spec`, `awaiting_spec` → `waiting|cancelled` (`:411-416`).
Тест `:661-675` «keeps approval/plan invariants with the new fields present»: с новыми полями удаление `approval` и `plan` при `plan_review` → invalid.

### 6. version 1, формат, 2a-совместимость — PASS
- `CARD_VERSION = 1`, `validateCard` требует `version === CARD_VERSION` (`:15`, `:322`).
- Запись: `JSON.stringify(merged, null, 2) + "\n"` (`:680`) → 2-space + завершающий newline.
- 2a-фикстура `card2aFixture()` (`card-checkpoint.test.ts:95-131`) — форма §7.2 без 2b-полей.
  - `:679-699` читается, `version === 1`, `phase === awaiting_spec`, все 9 полей отсутствуют в прочитанной карточке.
  - `:701-720` продолжается через `updateCard` (RMW `planRework: 0→1`) без миграции: на диске `version: 1`, `currentCard: 0`, `worktreeBranch` отсутствует.

## Проход G — регрессии

- **Кто читает/пишет `card.json`:** `card-checkpoint` — единственный писатель; `card-stack.ts`, `team.ts`, `cli.ts` вызывают его API (`readCard`/`updateCard`/`initCard`). По `grep` `currentCard` в `card.json` нигде не пишется, кроме `initCard` (0); bound `<= 7` не может отвергнуть существующие 2a-данные. [ПОДТВЕРЖДЕНО]
- **Деградация:** изменение чисто схемное (optional-поля + границы), внешних сервисов/BД нет. [ПОДТВЕРЖДЕНО]
- **Контракты:** `card.json` 2a читается (фикстура); новые поля опциональны, сохраняются; `version` не меняется. [ПОДТВЕРЖДЕНО]
- **Скрытое состояние:** новых глобальных/кэшевых состояний C4 не вводит. [ПОДТВЕРЖДЕНО]

Найдено: регрессий не выявлено.

## Проход H — качество

- Проглоченных исключений / `console.log` / `TODO` в изменённых C4-файлах не выявлено.
- Валидация на входе (`validateCard`) и на записи (`writeCardFile`) — одинаковая схема.
- Наблюдаемость: ошибки — типизированный `invalid_checkpoint`, как в 2a.

Найдено: не выявлено. Наблюдение (не дефект): `stack.ts` (внутренний checkpoint) требует `verifiedPlanHash`/`preCardFingerprint` как hash-формат, а `card.json` в C4 принимает непустую строку. Это не противоречит C4/SPEC: §7.2 не задаёт hash-формат для этих 2b-полей карточки, а PLAN C4 требует лишь «непустые строки, если заданы».

## Границы / scope

- **C5+ не начаты:** `src/v2/stack-card.ts` отсутствует; у C5 в PLAN нет `Status: [x]` (только заголовок и Type). [ПОДТВЕРЖДЕНО]
- **C4 отмечена:** `PLAN.md:549` `**Status:** [x] done — 2026-12-08`. [ПОДТВЕРЖДЕНО]
- **SPEC/README/инварианты не менялись:** `git status --short README.md SYSTEM_INVARIANTS.md docs` — пусто; `SPEC.md`/`PLAN.md` в корне — active-task артефакты (untracked), не правки 2a-документов. [ПОДТВЕРЖДЕНО]
- **Изменённые `card-stack.ts`/`team.ts`/`cli.ts`/`lock.ts`** — не C4, а кумулятивные C1–C3 (lock/RMW/`updateCard`); C1–C3 отмечены pass. C4-диф ограничен типами/валидацией/KNOWN_KEYS в `card-checkpoint.ts` и тестами.

## Что не проверено

- Полный прогон suite репозитория (не запускался; C4 DoD требует только targeted + typecheck — они зелёные).
- Live/paid smoke — по ограничению задачи не запускался.
- Функциональное поведение implementing-цикла (использование 9 полей потребителями) — вне scope C4; реализуется в C5+, поля пока объявлены только в схеме.
- 2a-фикстура лежит inline в тесте (`card2aFixture()`), а не отдельным файлом в `src/__tests__/v2/fixtures/`. Для acceptance это не дефект (фикстура есть, отсутствие 2b-полей проверяется), но если PLAN подразумевал отдельный JSON-файл — это стилистическое расхождение, не влияющее на результат.

## Неявные правила проекта (предложить в `SYSTEM_INVARIANTS.md`)

- `card.json` пишется только `card-checkpoint.ts`; `currentCard` — zero-based индекс, `0..7` (PLAN ≤ 8 карточек).
- `cardRework`/`cardPlanRework` — счётчики `0..1` (один rework на уровни карточки и плана).
- Новые optional-поля карточки обязаны попадать в `KNOWN_KEYS`, иначе слой слияния `writeCardFile` обработает их как unknown (сохранит, но семантика не зафиксирована).
