# Верификация C1 — угол «контракт вердикта и типы»

VERDICT: fail
Defect class: code

Задача: `2026-12-10-board-step4-final-gate`, карточка C1 (PLAN.md:139–236),
дизайн-бриф §1 (таблица состояний, exit-семантика), I7/I9, находка m1
(`.context/plan-review-report.md`), SPEC §4.1–4.2, §7.
Объект: незакоммиченные изменения (`git status`: модифицированы
`src/v2/team.ts`, `src/v2/team-state.ts`, тесты; новый `src/v2/final-gate.ts`).
Все проверки ниже прогнаны верификатором заново; evidence исполнителя не
использовалось как доказательство.

## Находка

| # | Severity | Локализация | Проблема |
|---|---|---|---|
| F1 | Minor | `src/v2/final-gate.ts:29` | Возвращаемый тип `finalGateDecision` — `{ run: false; reason: string }`, а карточка C1 (PLAN.md:179) предписывает литеральное объединение `reason: "no run baseline" \| "run interrupted" \| "head unreadable" \| "head unchanged"`. Рантайм-значения верны (доказано пробником), но тип расширен до `string`: потребитель не может исчерпывающе свитчиться по причине без `default`, а опечатка в литерале у вызывающего не ловится компилятором. Поведенческого дефекта нет; фикс — одна строка (тип возврата). Именно поэтому класс `code`, а не `plan`: карточка задавала сигнатуру явно. |

Других дефектов по углу не выявлено; пункты 1–6 DoD поведенчески доказаны
(см. карту). Вердикт fail — только из-за F1: реализация не дословно
соответствует механической карточке.

## Свои прогоны: команда → exit → результат

| Команда | Exit | Результат |
|---|---|---|
| `npm run typecheck` | 0 | ошибок нет (executor заявлял 0 — совпало) |
| `./node_modules/.bin/tsc --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --allowImportingTsExtensions --esModuleInterop --skipLibCheck /tmp/opencode/c1-contract/c1-type-probe.ts` | 0 | 4 валидные комбинации компилируются; 8 запрещённых — под `@ts-expect-error` (неиспользуемая директива = ошибка, exit 0 ⇒ все 8 реально ошибки) |
| тот же пробник с директивы сняты (негативный контроль, `c1-type-probe-negative.ts`) | 2 | ровно 8 ошибок TS2322/TS2353 по запрещённым веткам (passed без heads, passed+error, skipped+report, skipped без reason, failed без error/failedChecks/heads, skipped+error) |
| `node --import tsx /tmp/opencode/c1-contract/c1-runtime-probe.ts` | 0 | `C1_RUNTIME_PROBE_OK` (decision-порядок при конфликтующих входах, nextFinalGate, headMovedDuringGate, verdictOf, путь, собственная таблица exit с costCapped) |
| `node --import tsx /tmp/opencode/c1-contract/c1-load-probe.ts` | 0 | `C1_LOAD_PROBE_OK` (легаси ок, 10 веток assertFinalGate, `TeamRecordError.code === "invalid_checkpoint"`) |
| `node --import tsx --test src/__tests__/v2/cli-team.test.ts` | 0 | tests 38, pass 38, fail 0 (совпало с executor) |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 207, pass 207, fail 0 (совпало с executor); новые тесты на месте: legacy без finalGate, malformed finalGate, nextFinalGate, headMovedDuringGate |

Пробники исполнителя не сверялись построчно: свой тип-пробник шире заявленного
(3 запрещённые комбинации у исполнителя против моих 8 + негативный контроль).
Расхождений с его числами (typecheck 0, 38/38, 207/207) нет.

## Карта DoD угла ↔ evidence

1. **Discriminated union, запрещённые комбинации непредставимы** — свой
   тип-пробник exit 0 + негативный контроль exit 2 с 8 ошибками по веткам.
   Union: `src/v2/final-gate.ts:9–19` (passed требует heads, failed — heads +
   error + failedChecks, skipped — reason и без `report`).
2. **finalGateDecision порядок причин** — рантайм-пробник с конфликтующими
   входами: нет baseline (+aborted+нет head) → `no run baseline`; aborted
   (+нет head) → `run interrupted`; нет head → `head unreadable`;
   head = baseline → `head unchanged`; иначе run. Код: `final-gate.ts:30–34`.
   Исключение — тип `reason: string` вместо литералов (F1).
3. **teamExitCode** — код `src/v2/team.ts:184–191`: `failed` → 1 первой
   строкой; `skipped` (reason ≠ `head unchanged`) → 2 после errors и
   costCapped. Собственный пробник: failed бьёт review, errors/costCapped бьют
   skipped, `head unchanged` падает в прежние правила (0 пусто / 2 с review),
   passed → 0, нет вердикта → прежние правила. Репозиторный тест
   `returns exit 2 for an unverified final gate and 1 for errors` зелёный в
   составе cli-team 38/38.
4. **loadTeamRun** — свой load-пробник: без `finalGate` ок; валидные
   passed/failed/skipped принимаются; битые значения (status вне трёх,
   passed без heads, passed с `error`, failed без error/failedChecks,
   failedChecks не массив строк, failed с `reason`, skipped без reason,
   skipped с `report`) — `invalid_checkpoint` (fail closed). Код:
   `src/v2/team-state.ts:171–222, 264`. Репозиторные тесты легаси/malformed
   зелёные в team 207/207.
5. **nextFinalGate** — рантайм-пробник + репозиторный тест: skipped/undefined
   сохраняет прошлый `failed`, passed/failed заменяют, без прошлого —
   skipped/undefined как есть. Код: `final-gate.ts:41–47`.
6. **Гейт не вызывается, отчёт не пишется (C2–C3)** — `git diff` по
   `src/v2/team.ts` = только импорт типа, поле в `TeamRunResult` и две строки в
   `teamExitCode`; единственный вызов `gateAtHead` в файле — пост-мерж
   `team.ts:1169` внутри merge-потока (прежний, не тронут). Строка
   `final-gate.json` во всём `src/` встречается один раз — внутри
   `finalGateReportPath` (`final-gate.ts:77`); записи файла нет. Поле
   `finalGate` никем не заполняется (ожидаемо до C2).

## Регрессии / состояние (проходы F/G/H — кратко)

- F (план): дифф угла минимален и в скоупе C1; лишний скоуп в файлах угла не
  выявлен. Отступление одно — F1.
- G (регрессии): `completeExternalTask`/пост-мерж путь диффом не тронуты;
  `TeamRunRecord.finalGate` опционален, легаси-чекпоинты читаются (доказано
  пробником и тестом); `teamExitCode` без вердикта ведёт себя как раньше
  (пробник). Скрытого состояния нет: `finalGateDecision`/`nextFinalGate`/
  `verdictOf` чисты, единственный писатель маркера по плану — C4.
- H (качество/безопасность): пустых catch и отладочного мусора в диффе угла
  нет; `assertFinalGate` строже типа (непустые строки) — fail closed, приемлемо.

## Что не удалось проверить и почему

- `src/v2/sessions.ts` (durable baseline: `readRunBaseline`/`writeRunBaseline`/
  перенос в `recordStepSession`) — вне угла «контракт вердикта и типы» этой
  проверки; вердикт по нему не выносится.
- Живые прогоны команды — запрещены заданием (это C6), не запускались.
- Запуск гейта, запись отчёта, маркер в `team.json`, заметки — C2–C4, в C1
  отсутствуют по дизайну (пункт 6).

## Прочее

- Первый запуск тип-пробника дал exit 2 из-за отсутствия
  `--allowImportingTsExtensions` (флаг tsconfig проекта); повтор с флагами
  проекта — exit 0. Первый запуск рантайм-пробника из `/tmp` упал на формате
  модуля (нет `package.json`); пробники переложены в
  `/tmp/opencode/c1-contract/` с `{"type":"module"}` — после этого exit 0.
  Оба — особенности окружения пробников, не дефекты кода; на вердикт не влияют.
- Временные пробники: `/tmp/opencode/c1-contract/{c1-type-probe.ts,
  c1-type-probe-negative.ts, c1-runtime-probe.ts, c1-load-probe.ts}` и логи
  `cli-team.log`, `team.log` там же. Репозиторий пробниками не модифицировался.
