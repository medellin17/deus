# Code verification — C2 fanout-layout (2026-12-10)

VERDICT: pass
Defect class: none

Карточка: `PLAN.md` C2 (fanout-layout), SPEC §4.2/§8.1 (пункты про `planFanout`), §6.
Проверено лично: код, тесты, typecheck, полный suite, git-состояние, независимый
property-check 648 комбинаций. Live/paid не запускались (запрещено условиями).

## Команды

| Команда | Exit | Ключевое число | Хвост вывода |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 11, pass 11, fail 0, suites 1 | `ℹ pass 11 / ℹ fail 0 / duration_ms 87.5` |
| `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок | пусто (успех) |
| `npm test` | 0 | tests 1189, pass 1189, fail 0, suites 164 | `ℹ pass 1189 / ℹ fail 0 / duration_ms 39145` |
| `node --import tsx /tmp/c2-prop-check.ts` (мой property-check) | 0 | combos=648 | `PROP-CHECK-OK combos=648` |

Числа implementer'а (11/11, typecheck 0, 1189/1189) воспроизведены.

## Карта DoD/acceptance ↔ evidence

| Правило (SPEC §4.2/§8.1, PLAN C2) | Код | Тест |
|---|---|---|
| `planFanout(pool, n, seed)` детерминирован | `fanout.ts:19-51`, без состояния/времени/random | `fanout.test.ts:53`; property-check повторяет вызов |
| Пул циклически сдвигается на `seed mod len(pool)` | `fanout.ts:42-43` | `fanout.test.ts:58-67` (seed 1 = rot 1, seed 4 = seed 0, seed 5 = seed 1) |
| Куски `start_i=floor(i*len/n)`, `end_i=floor((i+1)*len/n)` | `fanout.ts:47-49` | `fanout.test.ts:25-34` (len 7, n 3 → `[a,b],[c,d],[e,f,g]`); property-check сверяет формулу побайтово |
| Каждый элемент ровно в одном узле | непрерывные `slice`, `rotated` — перестановка | `fanout.test.ts:32-33` (flat = pool, Set size = len); property-check: все len 1..8 |
| Размеры кусков отличаются ≤1 | floor-границы | `fanout.test.ts:36-43` (n=1..len); property-check: все комбинации |
| `n=1` → один узел с целым пулом | `fanout.ts:46-50` | `fanout.test.ts:20-23` |
| Одинаковые `(pool,n,seed)` → одинаковая раскладка | чистая функция | `fanout.test.ts:53-56`; property-check |
| `n` нецелый/<1 → `FanoutInputError(invalid_input)` | `fanout.ts:28-30` | `fanout.test.ts:69-76`; property-check (0, −1, 1.5, NaN, Infinity) |
| `n > len(pool)` → ошибка | `fanout.ts:31-35` | `fanout.test.ts:78-80` |
| Пустой пул → ошибка | `fanout.ts:25-27` | `fanout.test.ts:82-84` |
| `seed` нецелый/<0 → ошибка | `fanout.ts:36-40` | `fanout.test.ts:86-89`; property-check (0.5, −1, NaN) |
| `n <= len(pool)` → корректен | границы | `fanout.test.ts:36-43` и `:45-51` (n = len → по одному) |
| Чистый модуль: без I/O/crypto/git/executor | единственный импорт `./config.ts`; grep запрещённых токенов — `none` | — |
| `FanoutInputError` переиспользован, не дублирован | `config.ts:35-44`, импорт `fanout.ts:1` | `fanout.test.ts:4,11-17` проверяет `instanceof` + `code` |
| `fanout.ts` не импортирует `stack.ts`; нет цикла | grep: `stack.ts` в `fanout.ts` отсутствует; `config.ts` не импортирует `fanout.ts` | — |
| Новых зависимостей нет (SPEC §6) | `package.json`/lock не изменены (`git diff` пуст) | — |
| Модуль ≤ ~350 строк (PLAN §1.6) | `fanout.ts` — 52 строки | — |

## Изменённые файлы (git, факт)

```
 M src/__tests__/v2/config.test.ts   (C1, mtime 16:59)
 M src/v2/config.ts                  (C1, mtime 16:58)
?? PLAN.md                            (runner-owned)
?? SPEC.md                            (runner-owned)
?? src/__tests__/v2/fanout.test.ts    (C2, mtime 17:07)
?? src/v2/fanout.ts                   (C2, mtime 17:07)
```

`git diff --name-only` = только `config.ts` и `config.test.ts` — это незакоммиченный
хвост C1 (diff содержит `FanoutSettings`/`FanoutInputError`/`parseFanout`), mtime
старше файлов C2. Полный suite вырос ровно на 11 тестов относительно C1
(1178 → 1189), т.е. C2 не менял C1-тесты. `stack.test.ts`, `card-stack.test.ts`,
`cli-stack.test.ts` не изменены.

## Заметка implementer'а: валидация содержимого пула

Scope-вопрос, **не дефект карточки**. C2 — чистая функция над уже
подготовленным списком строк; карточка явно выносит построение/уникальность пула
в C1 (`angles`) и C5 (`area` = id карточек плана, уникальны по построению);
SPEC §4.2 не требует от `planFanout` проверки дублей/пустых строк. Рекомендация
на C5: не ослаблять проверку происхождения пула (id карточек/углы), но менять
C2/PLAN не нужно.

## Наблюдения (не блокируют)

- Формулировка C2 «модуль импортирует только типы» неточна: импорт
  `FanoutInputError` — runtime. Это ровно решение PLAN P5 (класс в `config.ts`,
  `fanout.ts` его импортирует, чтобы не было цикла), т.е. соответствует плану.
- Локальный helper `invalidFanout` (3 строки) есть и в `config.ts:205`, и в
  `fanout.ts:9`. Сам класс переиспользован; дублирование тривиально, правка не
  требуется.
- При `seed>0` и `n=1` функция вернёт пул в сдвинутом порядке; это не влияет на
  поведение, т.к. C5 не вызывает раскладку при `n=1`. Отмечаю на будущее, чтобы
  C5 не полагался на порядок для `n=1`.

## Что не удалось проверить и почему

- Live/paid прогоны и интеграция с `stack.ts` (C5/C6): запрещены условиями
  задачи и не входят в C2 (этих вызовов ещё нет — grep подтверждает, что
  `fanout.ts` импортируется только своим тестом).
- Валидация уникальности/непустоты содержимого пула: вне scope C2 (см. выше).
- Поведение `seed` сверх `Number.MAX_SAFE_INTEGER`: SPEC не ограничивает верхнюю
  границу; практически недостижимо, не проверялось.

## Вердикт по переходу

Можно переходить к C3: fanout-тесты 11/11, typecheck 0, полный suite 1189/1189,
чистота модуля и границы P1 подтверждены; новых зависимостей нет.
