# Plan review — defect class for verify

> Дата: 2026-11-30
> Объект: `SPEC.md`, `PLAN.md` (задача `defect class for verify`)
> Метод: проходы 0, A–E3 и свод в основном контексте по skill `plan-reviewer`.
> Субагенты не вызывались по ограничению пользователя.

## Проход 0. Соответствие SPEC

- Покрытие acceptance: §8.1–8.12 разложены по C1–C6, у каждого пункта есть
  тест или команда.
- Non-goals SPEC (team/board, legacy pipelines, swarm, автоправка SPEC) не
  размыты: PLAN не меняет `team.ts`, `board.ts`, `swarm.ts`.
- Scope creep не выявлен: новые поля и фаза обслуживают только §5 SPEC.

## Находки до доработки

| Severity | Часть плана | Проблема | Почему важно |
|---|---|---|---|
| [Major] | C3/C4 | `readSpec`, `readApprovedSpec`, `readCheckedPlan` не включали `replanning` в allowlist | любая проверка документов в новой фазе падала бы «stack checkpoint has no SPEC»; фаза была бы недостижима |
| [Major] | C3/C4 | `cardProgress()` требует `cardRework`/`gateAttempt`, которых нет в `replanning` | либо невалидный тип фазы, либо фиктивные поля; нужен отдельный accessor |
| [Major] | C4 | Не было сброса `cardPlanRework`/`verifiedPlanHash` при переходе на следующую карточку | следующая карточка стартовала бы с исчерпанным plan-бюджетом и получала `blocked` на первом же plan-дефекте |
| [Major] | C4 | Не решён `step produced no changes` после правки карточки | корректная новая карточка могла требовать нулевого diff; run падал бы ложно |
| [Minor] | C1 | `formatVerdict` для legacy-вердикта без `defect` печатал бы `undefined` | `run.md` и resume-отчёт теряли бы класс дефекта |
| [Minor] | C6 | `pipeline.ts` не показывал `replanning` в hash/счётчиках `run.md` | отчёт resume выглядел бы как run без плана |
| [Minor] | C5 | Не описано поведение блокера в фазе `closing` | implementer в close мог бы увести run в plan-rework, которого там нет |

## Внесённые правки

- SPEC §5.2: `requireChanges` выключается для пересмотренной карточки; gate и
  verifier остаются; сброс счётчиков при переходе на следующую карточку.
- SPEC §6: `replanning` добавлен в allowlist чтения документов, отдельный
  accessor, отображение в `run.md`, legacy-формат.
- PLAN C3: явные allowlist/accessor; C4: нормализация legacy-вердикта,
  `requireChanges`, сброс полей; C6: `pipeline.ts`; границы обновлены.
- C5: `closing`-блокер зафиксирован как `blocked` без plan-rework.

## Проход A. Архитектура и поверхность атаки

- Новых сетевых точек входа, прав, эндпоинтов и зависимостей нет.
- Ввод агента (verdict/BLOCKED/plan JSON) валидируется строго; неизвестное —
  `failed`, не дефолт.
- `stack.ts` остаётся единственным писателем `PLAN.md`/`plan.json` и фаз.
- Поверхность атаки: JSON от модели может быть большим; существующие лимиты
  `MAX_*` в `stack-plan.ts` и обрезка diff сохраняются.

## Проход B. Зависимости

- Внутренние: `verdict.ts` → `stack.ts`; `block.ts` → `stack.ts`; новых внешних
  пакетов нет.
- Отказ planner/reviewer/provider → `failed` с сохранённым старым планом.
- Таймаут/abort → существующий `interrupted`; платёжная попытка чекпоинтится.

## Проход C. Конкуренция

- Один процесс, project lock и один писатель `run.json` уже действуют.
- Crash между planner и targeted review: план на диске старый, phase
  `replanning`, planner-шаг переиспользуется из checkpoint.
- Crash после review pass до записи плана: повторный review, без повторной
  оплаты planner.
- Двойной запуск resume блокируется существующим project lock.

## Проход D. Деплой и откат

- CLI, exit codes и формат `deus.json` не меняются; миграции нет.
- Legacy `run.json` читается: новые поля опциональны, отсутствие → `0`.
- Откат: C1–C5 изолированы; снятие wiring оставляет парсеры неиспользуемыми.
- Наблюдаемость: `run.md`, step artifacts, `blocked`-текст с классом дефекта.

## Проход E. Верификация и scope

- E1: типы + unit-матрицы + stack transition-тесты + full suite; live smoke
  опционален и явно отделён от «verified».
- E2: scope не расширен; team/board исключены обоснованно (stack не board-driven).
- E3: состояние выражено union-фазой, инварианты имеют точку проверки, счётчики
  разделены, альтернативы (LLM-судья, полный re-review) отклонены в SPEC.

## Свод

- [Critical]: нет.
- [Major]: 4 найдены и закрыты правками SPEC/PLAN до начала кода.
- [Minor]: 3 найдены и закрыты; открытых нет.

**Вердикт: план готов к реализации.**

Допущения, на которых держится план:
- verifier действительно соблюдает prompt-классификацию; машинно проверяется
  только схема, не семантика;
- targeted reviewer видит SPEC и причину дефекта и способен отличить плохую
  карточку от плохого SPEC;
- planner возвращает полный `StackPlan`, а не патч; структурная проверка ловит
  изменение чужих карточек;
- `PLAN.md`/`plan.json` остаются runner-owned, агенты их не пишут.
