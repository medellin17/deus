# Code verification — board phase 2c, карточка C1 (ledger pending/complete)

> Дата: 2026-12-08
> Объект: незакоммиченные изменения C1 поверх HEAD `352ad5c` (ветка `master`):
> `src/v2/card-checkpoint.ts` (+141/−2), `src/__tests__/v2/card-checkpoint.test.ts`
> (+182/−0). `PLAN.md`/`SPEC.md` — untracked, поэтому диффом не сверяются
> (см. «Не проверено»).
> Вход: `SPEC.md` §7.1, §9, §11 (A1/A11/A13), §9.2 п.1–2/5 из
> `tasks/2026-12-07-board-phase2b/SPEC.md`; `PLAN.md` C1 (строки 473–559).
> Роль: независимая верификация; код, тесты, PLAN/SPEC не правились, коммитов нет.

## Вердикт

**Verdict: pass**

Defect class: none

Реализация C1 соответствует карточке и контракту §7.1/§9.2: `sessionId`
optional, запрещённые состояния непредставимы (`invalid_checkpoint`), добавлены
чистые `reserveUsage`/`completeUsage` без файлового I/O, ключ позиционный и не
переиспользуется, `appendUsage` сохранён и новыми helper'ами не вызывается,
байтовый формат и `version=1` не изменились, lock/CAS и второй писатель не
затронуты, 8 заявленных тестов существуют и проверяют названное, старые тесты
не ослаблены. Блокирующих дефектов нет; ниже — только неблокирующие наблюдения.

## Команды и evidence

| # | Команда | Exit | Ключевые числа / хвост вывода |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 77`, `suites 11`, `pass 77`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 390.7` |
| 2 | `npm run typecheck` (`tsc --noEmit`) | 0 | вывод без ошибок |
| 3 | `git diff --check` | 0 | пробельных/whitespace-ошибок нет |
| 4 | `git diff --stat` | 0 | `2 files changed, 323 insertions(+), 2 deletions(-)` |
| 5 | `git diff --numstat` | 0 | тест `182 0`; исходник `141 2` → **старые тесты не удалялись** |
| 6 | `npm test` (вне списка C1, как регрессия общего suite) | 0 | `tests 1076`, `suites 148`, `pass 1076`, `fail 0`, `skipped 0`, `todo 0`, `duration_ms 33551`; 2b-база была 1068 → +8 ровно |
| 7 | probe `/tmp/opencode/probe-c1.ts` (позитивные/негативные контроли валидации и helper'ов) | 0 | см. «Пробы поведения» |
| 8 | probe `/tmp/opencode/probe-bytes.ts` (байтовый формат RMW) | 0 | `endsWithNewline: true`, `twoSpaceCanonical: true`, `version: 1`, `tmpLeftover: false` |
| 9 | probe `/tmp/opencode/probe-pending.ts` (pending записан и читается 2c-reader'ом) | 0 | `pending persisted+readable: pending`, `sessionId absent: true`, `costKnown: false`, первые байты `{` / `  "version": 1` |

Примечание к #8: первая версия пробы упала с `card.attempt must be a positive
integer`, потому что сама проба вызвала `initCard` без `attempt` (обязательное
поле, не связанное с C1). После добавления `attempt: 1` проба прошла exit 0;
это дефект пробы, не продукта.

## Сверка C1 / DoD

| # | Пункт C1 / DoD | Статус | Evidence |
|---|---|---|---|
| 1 | `CardUsage.sessionId` optional | PASS | дифф `card-checkpoint.ts:120-123` (`sessionId?: string` + doc); typecheck 0 |
| 2 | pending: `sessionId` отсутствует или `""` | PASS | `validateUsage:303-309`; тест `accepts a pending usage entry without sessionId`; проба «pending with empty sessionId» — валидно, «pending with sessionId» — `invalid_checkpoint` |
| 3 | pending: `cost` отсутствует, `costKnown=false`, `state=pending` | PASS | `validateUsage:306-311`; тест `rejects a pending entry that carries cost`; проба подтвердила запрет `cost: 0` |
| 4 | complete: `sessionId` непустой | PASS | `validateUsage:313-315`; тест `rejects a complete entry without sessionId` (и `""`); контрольная проба: complete без `cost`, но с `sessionId` — валиден → тест изолирует именно правило `sessionId` |
| 5 | `costKnown=true` требует finite non-negative `cost`; `false` — запрещает `cost` | PASS | `validateUsage:316-325`, `completeUsage:906-920`; тест `rejects costKnown=true without cost`; проба: `cost: 0` known → валидно, `costKnown=false` + `cost` → `invalid_input`, `cost: -1` → `invalid_input` |
| 6 | `usageKey` позиционный `${stackRun}/${taskId}/${index+1}`, дубликаты запрещены | PASS | `validateUsage:286-292` (жёсткое сравнение с `expectedKey` + `seen`); тест `enforces ordered, unique usage keys` (старый, не изменён) |
| 7 | `role/agent/model/attempt>=1/phase/recordedAt` обязательны для обоих состояний | PASS | `validateUsage:294-301` — проверки до ветвления по `state`; новые тесты гоняют оба состояния |
| 8 | `reserveUsage` добавляет pending в конец, ключ = `usage.length+1`, без `sessionId`/`cost`, `costKnown=false` | PASS | `reserveUsage:853-882`; тест `completes the same key exactly once` проверяет `!('sessionId' in pending)` и `!('cost' in pending)`; проба: входная карточка не мутирована |
| 9 | `reserveUsage`/`completeUsage` не пишут файл | PASS | тела helper'ов не содержат `fs`/`writeCard`/`updateCard` (только чтение диффа `841-961`); тесты вызывают их на in-memory карточке без `dir`; проба «input card mutated? false» |
| 10 | `completeUsage` требует `pending`, ставит `sessionId`/`cost`/`costKnown`/`state`, сохраняет `recordedAt` | PASS | `completeUsage:922-957`; тест проверяет `recordedAt` и итоговые поля; проба: состояние/цена/`recordedAt` подтверждены, входная карточка не мутирована |
| 11 | Порядок записей не меняется, записи не удаляются | PASS | `usage[index] = completed`, `slice()`, длина сохраняется; тест `completed.usage.length === 1` и `allocates a new key after a pending retry` (`[1, 2]`) |
| 12 | Повторный complete — не успех; missing/чужой ключ — ошибка | PASS | `completeUsage:935-951`: `state !== pending` → `invalid_checkpoint`; `index === -1` → `invalid_input`. Тест `completes the same key exactly once` (повтор + `/9`); проба: чужой префикс `run-zzz/bt-zzz/1` → `invalid_input` |
| 13 | `appendUsage` не удалён, новыми helper'ами не используется, второго пути записи complete нет | PASS | `appendUsage` на месте (`787-834`), `reserveUsage`/`completeUsage` его не вызывают; `grep appendUsage` в `src/v2` даёт только legacy `card-stack.ts:638` (существующий call-site, не новый); production-писателей `card.json` вне `card-checkpoint` нет |
| 14 | `version` остаётся 1; unknown-поля сохраняются при RMW; 2a-фикстура читается | PASS | `CARD_VERSION = 1` не менялся; `writeCardFile:681-694` merge unknown-ключей не менялся; тесты `keeps the 2a fixture readable`, `preserves unknown fields across reserve/complete` (`futureField` на диске); проба #8 `version: 1`, канонический JSON 2-space + `\n` |
| 15 | Байтовый формат `card.json` (2-space + newline) не изменён | PASS | `writeCardFile:694` `${JSON.stringify(merged, null, 2)}\n`; дифф не трогает сериализацию; проба #8 `twoSpaceCanonical: true`, `tmpLeftover: false` (атомарная запись tmp→rename) |
| 16 | Lock/CAS не ослаблены; только `updateCard`/`withCardLock` | PASS | дифф `card-checkpoint.ts` не содержит изменений в lock/`expectedFileHash`/CAS (единственное совпадение по слову `lock` — новый doc-комментарий); `withCardLock:612`, `updateCard:745` не тронуты |
| 17 | Никаких прямых `writeCard` из helper'ов | PASS | `grep "writeCard\b"` в `src`: production-вызовы только `card-checkpoint.ts:745/783`; остальное — тесты и `writeCardDiffArtifact`/`writeCardVerificationArtifact` из `stack-card.ts` (другой артефакт) |
| 18 | Восемь заявленных тестов существуют и названы точно | PASS | каждый из 8 имён встречается ровно 1 раз (`grep -c`), все внутри `describe("pending/complete ledger")`, прогон 77/77 |
| 19 | Тесты не проходят вхолостую | PASS | каждый негативный тест ловит `CardCheckpointError` с нужным `code`; для `rejects a complete entry without sessionId` есть контрольная проба, что при наличии `sessionId` тот же вход валиден → тест не срабатывает по посторонней причине. `skipped 0`, `todo 0` |
| 20 | Старые тесты `card-checkpoint` не ослаблены | PASS | `git diff --numstat`: 182 вставки / **0 удалений** в тестовом файле; 69 → 77 `it()`; полный suite 1076/1076 |
| 21 | `npm run typecheck` — 0 | PASS | команда #2 |
| 22 | `git diff --check` — 0 | PASS | команда #3 |

## Пробы поведения (дополнительно к тестам)

Все пробы — отдельные скрипты в `/tmp/opencode`, прод-код не менялся.

| Проба | Результат |
|---|---|
| complete без `cost`, с `sessionId` (контроль) | валиден |
| pending с непустым `sessionId` | `invalid_checkpoint` |
| pending с `sessionId: ""` | валиден |
| complete `costKnown=true, cost: 0` (known zero) | валиден |
| `reserveUsage` мутирует вход? | нет; `sessionId`/`cost` отсутствуют в pending |
| `completeUsage` мутирует вход? | нет; `recordedAt` сохранён; `state=complete`, `cost=0.25` |
| чужой ключ `run-zzz/bt-zzz/1` | `invalid_input` |
| `costKnown=false` + `cost` | `invalid_input` |
| пустой `sessionId` в complete | `invalid_input` |
| `cost: -1` при `costKnown=true` | `invalid_input` |
| pending записан через `updateCard` и прочитан `readCard` | читается, `sessionId` отсутствует, `costKnown=false` |
| байты после reserve→complete | канонический JSON 2-space + `\n`, `version: 1`, `.tmp` не остаётся |

## Найденные дефекты

Блокирующих (Critical/Major/Minor по карточке и SPEC) — **нет**.

Неблокирующие наблюдения (не требуют правки для C1, стоит учесть в C2/C9):

1. **[doc, не C1-код]** `PLAN.md:10` всё ещё содержит
   `Status: planned — awaiting /review-plan (r3; не accepted; код не начат)`,
   хотя `.context/plan-review-report-phase2c-r3.md` (23:45) даёт `VERDICT: pass`,
   а C1 помечен `[x] done`. Заголовок плана устарел; на гейт это не влияет
   (r3 = pass), но перед C10 его нужно привести в актуальное состояние.
2. **[purity, соответствует букве карточки]** `reserveUsage` ставит
   `recordedAt: new Date().toISOString()`. Карточка определяет «чистые» как
   «без файлового I/O», поэтому формально ок (так же делает legacy
   `appendUsage`), но функция недетерминирована; передача `now`/`recordedAt`
   параметром сделала бы её тестируемой на фиксированном времени.
3. **[кросс-карточная нестыковка плана]** `PLAN.md` C2 вызывает
   `completeUsage(usageKey, { sessionId, cost, costKnown, attempt, phase })`, а
   `CompleteUsageInput` в C1 содержит только `sessionId`/`cost`/`costKnown`
   (attempt/phase берутся из резерва, что и требует §9.2 п.2). C2 должен либо
   расширить input, либо поправить текст плана — иначе typecheck C2 упадёт.
   На C1 это не влияет: C1-карточка таких полей не требует.
4. **[покрытие]** Нет *закоммиченных* тестов на: (а) отказ при pending с
   непустым `sessionId`; (б) отсутствие мутации входной карточки; (в) точный
   байтовый формат/отсутствие `.tmp`. Всё это проверено пробами вручную и
   проходит, но регрессию не защищает.
5. **[ожидаемое состояние]** До C2 production-путь `card-stack.ts:638`
   продолжает писать complete без pending через legacy `appendUsage` — карточка
   C1 это прямо разрешает («остаётся временно … после C2 удаляется»), но
   «второй путь записи complete» физически существует до C2.

## Регрессия (проход G)

- **Потребители изменённого контракта.** `CardUsage` используется только в
  `card-checkpoint.ts` (объявления, `appendUsage`, `reserveUsage`,
  `completeUsage`) и в тесте; ни `team.ts`, ни `card-stack.ts`, ни `cli.ts` не
  читают `usage[].sessionId`, поэтому optional-поле не ломает ни одного
  читателя. Подтверждено `grep "CardUsage"` и `grep "sessionId"` по `src/v2` +
  `tsc --noEmit` exit 0.
- **Валидатор общий.** `validateUsage` вызывается для любой карточки
  (`readCard`/`writeCard`/`updateCard`), поэтому ужесточение complete-ветки
  могло сломать старые фикстуры. Не сломало: полный suite 1076/1076, включая
  2a/2b-фикстуры и `enforces ordered, unique usage keys`.
- **Lock/CAS и единственный писатель.** Дифф не касается `withCardLock`,
  `updateCard`, `writeCardFile` (кроме merge, который не менялся); CAS-тесты
  (`writeCard CAS`, `updateCard`, `card lock` × 14) зелёные. Второго
  production-писателя `card.json` не появилось.
- **Legacy `appendUsage`.** Сигнатура и поведение не менялись (дифф не
  затрагивает тело функции), его тесты `appendUsage` (3 шт.) зелёные;
  `card-stack` использует его как раньше.
- **Деградация.** Новый код не делает сетевых/файловых вызовов; ошибки
  выражаются типизированными `CardCheckpointError` (`invalid_input` /
  `invalid_checkpoint`), без проглоченных исключений.
- **Скрытое состояние.** Единственная недетерминированность — `new Date()`
  (см. наблюдение 2); глобального состояния нет.

## Проход H (качество/безопасность)

- Отладочного мусора (`console.log`, `TODO`, закомментированный код) в диффе
  нет.
- Границы задачи соблюдены: изменены ровно 2 файла из карточки, чужие участки
  не переформатированы (`numstat`: 0 удалений в тестах, 2 удаления в исходнике
  — это строки, заменённые в `CardUsage`/`validateUsage`).
- Секретов, платных вызовов, `.deus`-мутаций в тестах нет: все тесты работают
  в `mkdtemp` и удаляют каталог в `after`.
- Наблюдаемость: ошибки несут `code` и локализующее сообщение с `usage[index]`
  или `usageKey` — для 2c-пути этого достаточно.

## Что не проверено и почему

| Не проверено | Причина |
|---|---|
| Дифф `PLAN.md` (якобы только статус C1) | `PLAN.md`/`SPEC.md` untracked, базы для диффа нет; проверено только содержимое: C1 `[x] done`, C2–C10 `[ ] planned` → других изменённых статусов нет |
| Поведение C2 (reserve до сессии, complete после, падение/retry, cancel) | C2 не реализован: `reserveUsage`/`completeUsage` пока не вызываются из `card-stack`, `team.json` reconciliation отсутствует |
| Reconciliation/`appliedUsageKeys`, cap, per-agent budget, live CLI (C3–C8) | Вне scope C1 |
| Полный A12-набор 2b и 30-раундовый lock-probe | Вне scope C1; lock-код не менялся, `card-checkpoint` lock-тесты (14) зелёные |
| Чтение 2c-pending-карточки бинарём 2b | Требует сборки старого бинаря; SPEC §9/OQ7 a уже фиксирует `invalid_checkpoint` как известное ограничение |
| Live/paid вызовы | Запрещены условиями задачи |
| `git diff` по всему репозиторию за пределами двух файлов | Изменений нет (`git status --porcelain`: только 2 M-файла + 2 untracked артефакта задачи) |

## Границы

- Проверялась только карточка C1. Другие карточки (C2–C10), их DoD и
  acceptance A1–A13 целиком **не** проверялись.
- Коммиты и правки не выполнялись; отчёт — единственный записанный файл.
- `npm test` запускался как регрессия общего suite (A11), а не как приёмка 2c.
