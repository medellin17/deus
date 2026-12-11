# Verification: fan-out B, карточка C1 (config fanout.plan)

VERDICT: pass
Defect class: none

## Проверено

- SPEC.md §4.1, S2, S6, §8.1 (Q1/Q2) ↔ PLAN.md карточка C1 целиком.
- Дифф исполнителя: только `src/v2/config.ts` (+42/−1) и
  `src/__tests__/v2/config.test.ts` (+55/−1) — совпадает с Files карточки C1,
  scope creep не выявлено (untracked SPEC.md/PLAN.md — артефакты задачи, не код).
- `parseFanoutPlan` (config.ts:335-364): whitelist `FANOUT_PLAN_KEYS=[n,select]`,
  `n` через `parseFanoutN` (целое 1..5, `undefined`→1), `select` по умолчанию
  `"rubric"`, значения кроме `rubric`/`off` → ошибка всегда,
  `n>1 && select==="off"` → ошибка; все ошибки — `invalidFanout` =
  `FanoutInputError` с кодом `invalid_input` (config.ts:214-215), до сессий.
- `plan` в `FANOUT_KEYS`; поле `FanoutSettings.plan?` опционально и в результат
  попадает только спредом при `value.plan !== undefined` (config.ts:381) —
  без блока/`fanout:{}` поля нет, существующие deepEqual не переписаны.
- `fanout.implement` по-прежнему не в `FANOUT_KEYS` → ошибка неизвестной фазы.

## Таблица проверок (перезапущено верификатором)

| Команда | Exit | Число | Хвост вывода |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/config.test.ts` | 0 | tests 23, pass 23, fail 0 | `✔ parses plan fan-out settings and applies defaults`, `✔ rejects invalid plan fan-out n and select`, `✔ rejects unknown fan-out keys and phases`, `✔ reads and validates fan-out defaults`, `✔ leaves fanout undefined when the block is absent` |
| `npm run typecheck` | 0 | 0 ошибок | `> tsc --noEmit` (пустой вывод) |

Evidence исполнителя (config.test 23/23 exit 0, typecheck exit 0) подтверждено
повторным прогоном.

## Карта DoD C1 / acceptance ↔ evidence

| Пункт (PLAN C1 / SPEC §8.1) | Evidence |
|---|---|
| `FanoutPlanSettings {n, select:"rubric"\|"off"}`, `plan?` опционально (P1) | Тип в config.ts:28-40; тест: `fanout:{}` → `plan` undefined, проходит |
| Блок отсутствует → resolve как раньше, deepEqual не переписан | Существующий тест `reads and validates fan-out defaults` (deepEqual без `plan`) зелёный в том же прогоне; `leaves fanout undefined…` зелёный |
| `{plan:{}}` → `{n:1,select:"rubric"}`; `{plan:{n:3}}` → `{n:3,select:"rubric"}`; `{n:1,select:"off"}` принимается | Новый тест `parses plan fan-out settings and applies defaults` — зелёный |
| `n=0/6/1.5/"2"/null` → `invalid_input` | Новый тест `rejects invalid plan fan-out n and select` (assert instanceof `FanoutInputError` + `code==="invalid_input"`); `parseFanoutN` config.ts:244-250 |
| `select=synthesis/human/other` → ошибка; `n=3,select=off` → ошибка; `off` только при `n=1` | Тот же негативный тест; ветки config.ts:350-361 |
| Неизвестный ключ внутри `fanout.plan` → ошибка | Тот же тест (`plan:{foo:1}`); whitelist config.ts:341-345 |
| `fanout.implement` по-прежнему отклоняется; `{fanout:{plan:{n:2}}}` убран из отклоняемых | Обновлённый тест `rejects unknown fan-out keys and phases` — зелёный; `FANOUT_KEYS` config.ts:207 |
| `fanout.plan` независим от review/verify (B+A разрешена) | `parseFanout` парсит фазы независимо (config.ts:378-382); комбинация покрыта чтением кода, отдельного теста в C1 не требуется |
| Типчекаемость потребителей без `plan` | `npm run typecheck` exit 0 (stack.ts строит `FanoutSettings` без `plan`) |

## Регрессии (проходы F/G/H)

- F (план): реализация соответствует карточке C1 полностью; лишнего кода нет.
- G (регрессии): единственный изменённый резолв — добавление опционального
  поля; поведение без `fanout.plan` бит-сохранено (defaults/deepEqual тесты
  зелёны в том же прогоне). Контракт `loadConfig` для старых конфигов не
  изменён; ошибка — fail-closed `invalid_input` до сессий, как требует S6.
- H (качество/безопасность): секретов нет, отладочного вывода нет по диффу;
  новых зависимостей/флагов нет; поле `plan` никем ещё не читается (C3 вне
  scope этой верификации — не вердиктится).

## Не удалось проверить

- Полный `npm test`: не запускался — карточка C1 задаёт только config-тест и
  typecheck (выполнены выше); соседние карточки C2+ в scope этой проверки не
  входят и по условию не вердиктятся.
