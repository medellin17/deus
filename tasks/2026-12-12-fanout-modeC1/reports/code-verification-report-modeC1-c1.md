# Verification — C1 fan-out C1 (`fanout.implement` config)

VERDICT: pass
Defect class: none

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/config.test.ts` | 0 | tests 25, pass 25, fail 0 (хвост: `ℹ tests 25 / pass 25 / fail 0`) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `git diff --stat` / `--name-only` | 0 | +109/−2, только `src/v2/config.ts`, `src/__tests__/v2/config.test.ts` |
| `git diff --check` | 0 | чисто |
| Проба `/tmp/opencode/c1-probe.mts` (`node --import tsx`, абсолютный import `loadConfig`) | 0 | combo/defaults/invalid — см. DoD |

SPEC.md/PLAN.md — untracked (`??`), в diff карточки не входят; scope diff подтверждён по tracked-изменениям.

## Карта DoD карточки (PLAN 430–479) ↔ evidence

| Пункт | Evidence |
|---|---|
| `FanoutImplementSettings {mode:"off"\|"C1"; maxParallel:number}`, `FanoutSettings.implement?` | config.ts:35-46 (diff); typecheck 0 |
| Блока нет → `implement` отсутствует; `fanout:{}` deepEqual не меняется | Тест «parses implement…» (assert undefined) + существующий «reads fan-out defaults» зелёны в прогоне 25/25; проба: `fanout:{}` → keys `review,verify`, implement undefined |
| `{implement:{}}` → `{off,3}`; `{C1,5}` как задано; `{C1}` → maxParallel 3 | Тест «parses implement fan-out settings and applies defaults» ✔ |
| `mode` вне off/C1 (`C2`/`on`/1), `maxParallel` 0/9/1.5/"3"/null, `{foo:1}`, `implement:"C1"` → `FanoutInputError invalid_input` | Тест «rejects invalid implement…» ✔ (проверяется instanceof + code + message pattern); проба дополнительно: `select`/`n`/null-mode/null-maxParallel — все `FanoutInputError invalid_input` |
| Неизвестный ключ — ошибка (whitelist mode/maxParallel) | `parseFanoutImplement` config.ts:378-388; проба `select`/`n` |
| `"implement"` в `FANOUT_KEYS`; spread в `parseFanout` | config.ts:216, 432-434 |
| Ошибки до сессии/записи | `invalidFanout` бросает внутри `parseFanoutImplement`, вызываемого из чистого парсера `loadConfig` (config.ts:465); сессий/записей в парсере нет — fail-closed по построению |
| `review`/`verify`/`plan` не меняются; комбинация с `implement` разрешена | Diff не трогает `parseFanoutPhase`/`parseFanoutPlan`; существующие тесты plan/review/verify зелёны; проба combo: implement `{C1,2}` + review/verify present + plan `{n:1,select:rubric}` |
| Тест «rejects unknown fan-out keys» обновлён (implement убран из отклоняемых) | Diff test: удалён payload `{fanout:{implement:{n:2}}}`; оставлены `review.foo`, `verify.bar` ✔ |
| Только файлы карточки | `git diff --name-only` = 2 файла карточки; +109/−2 |

## Проходы F/G/H

- F (соответствие плану): реализация соответствует карточке C1 полностью.
- G (регрессии/контракты): изменён только `parseFanout` (добавлен opt-in ключ) и новый pure-парсер; контракты review/verify/plan не тронуты, существующие deepEqual-тесты зелёны; `mode!=C1` = прежнее поведение (дефолт off, ключ отсутствует при отсутствии блока); скрытого состояния нет.
- H (качество): проглоченных исключений нет (throws с кодом invalid_input), отладочного мусора нет, diff в границах карточки.

## Что не удалось проверить

- Полный `npm test` не запускался: карточка требует только config-тесты + typecheck; оба прогнаны. SPEC §8.1 (config-критерий) покрыт именно этими тестами. Остальные acceptance SPEC (adapter, team-run) — карточки C2–C8, вне C1.
- Поведение adapter при `mode!=C1` → `invalid_input` до создания задач: это C3+ (adapter ещё не существует), вне scope C1.

Итог для пользователя: конфиг `fanout.implement` теперь принимается с дефолтами off/3 и строгой валидацией; поведение без блока не изменилось.
