# Code verification — C1 fanout-config

- Репозиторий: `/mnt/disk-e/vibecoding/Project-Systems/deus`
- Дата: 2026-12-10
- Карточка: `PLAN.md` C1 (Type: mechanical), решения P1/P5/P6, M1
- Спека: `SPEC.md` §4.1, §2 S6, §3, §6, §8.1, §4.12
- Метод: чтение SPEC/PLAN/кода/диффа + личный прогон checks карточки + CLI smoke
  fail-closed. Live/paid прогоны не запускались.

**VERDICT: pass**

**Defect class: none**

## Команды и evidence

| Команда | Exit | Ключевое число | Хвост вывода |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/config.test.ts` | 0 | tests 21, pass 21, fail 0, suites 2 | `ℹ pass 21 / ℹ fail 0 / duration_ms 98` |
| `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок | пусто (успех) |
| `npm test` | 0 | tests 1178, pass 1178, fail 0, suites 163, 38.0 s | `ℹ pass 1178 / ℹ fail 0` |
| CLI smoke (`node --import tsx src/v2/cli.ts --cwd <tmp с bad fanout> "noop task"`) | 1 | 0 сессий, 0 run-артефактов | `error: invalid_input: deus.json: "fanout.verify.partition" must be "angle"`; `.deus/runs` пуст |

Числа implementer'а (21/21, typecheck 0, 1178/1178) воспроизведены лично.

## F. Соответствие PLAN C1

Files карточки (`src/v2/config.ts`, `src/__tests__/v2/config.test.ts`) — единственные
изменённые файлы (`git diff --name-only`; `git status`: только `PLAN.md`/`SPEC.md`
untracked-доки). Новых файлов нет — совпадает с rollback-предпосылкой.

Что заявлено в карточке → что сделано:

- `DeusConfig.fanout?: FanoutSettings`; типы `FanoutSettings`/`FanoutPhaseSettings`
  в `config.ts` (P1), `export` есть.
- `fanout` отсутствует → `parseFanout` возвращает `undefined` (`config.ts:326-342`).
- Присутствие блока → обе фазы резолвятся независимо с дефолтами
  (`parseFanoutPhase:271-324`, ветка `value === undefined`).
- Strict-парсеры `parseFanoutAngles/N/Seed/Partition/Phase` по образцу `parseSwarm`
  (whitelist ключей → ошибка на неизвестный).
- `FanoutInputError` с `readonly code: "invalid_input"` объявлен в `config.ts`
  рядом с парсером (`:34-42`), хелпер `invalidFanout` (`:205-207`).
- Подключение в `loadConfig` — `fanout: parseFanout(CONFIG_FILE, raw.fanout)`
  (`:399`).

Scope creep: нет (только additive-поля/парсер/тесты; сигнатуры существующих
функций не менялись).

## G. Регрессии и деградация

- Потребители `loadConfig`: `cli.ts:2154/2241/2481`, `config.test.ts`,
  `cli-pipeline.test.ts:85` (только `pipelineAgents`). Добавление опционального
  поля — additive; `...config`/`Object.keys(config)`/сериализация конфига в
  состоянии нет (grep пуст) → `fanout` не утекает в артефакты/`run.json`.
- `config.test.ts:28` `assert.deepEqual(loadConfig(tempDir()), {})` не изменён и
  зелёный: отсутствие `deus.json` возвращает `{}` до парсинга fanout (`:373`).
- Существующие ожидания тестов не правились: в диффе тест-файла единственная
  удалённая строка — import (заменён эквивалентным multi-line), 180 insertions /
  1 deletion.
- Ни один существующий фикстур/`deus.json` не содержит `fanout` (grep), поэтому
  новое strict-отклонение не ломает текущие конфиги. Корневой `deus.json` —
  без fanout.
- Новый отказ для `fanout`-блока срабатывает до сессии: smoke → exit 1,
  `.deus/runs` пуст, сообщение в формате `error: <code>: <message>`
  (top-level `main().catch`, `cli.ts` в конце файла) — S6 выполняется уже на C1,
  без ожидания C8.
- Полный `npm test` — 1178/1178, регрессий в stack/card-stack/team/swarm/
  verdict/board нет.

## H. Качество реализации

- `git diff --check` — чисто; в добавленных строках нет `console.*`, `TODO`,
  `FIXME`, `debugger`.
- Ошибки не глотаются: все нарушения → `FanoutInputError("invalid_input", msg)`
  с путём ключа (`fanout.<phase>.<field>`) в сообщении.
- Инварианты: одна функция-парсер на правило, чистая (без I/O), состояние не
  вводится; пул/углы нормализуются в новые массивы (`[...defaults]`), внешние
  ссылки не мутируются.
- Скрытого состояния/второго писателя нет; новых флагов/слоёв без потребителя
  нет, кроме самого поля `fanout` — его потребители запланированы в C5/C8, это
  штатный линейный порядок плана.
- Наблюдаемость: CLI печатает `invalid_input` (проверено smoke).

## Карта SPEC §4.1 / §8.1 ↔ тест ↔ код

| Правило | Тест `config.test.ts` | Код `config.ts` | Статус |
|---|---|---|---|
| нет блока → `undefined` | «leaves fanout undefined…» | `parseFanout:327` | ✅ |
| дефолты review `{n1, area, seed0}`, verify `{n1, angle, seed0, 4 угла}` | «reads and validates fan-out defaults» | `parseFanoutPhase:282-289` | ✅ |
| `n` int 1..5; `0/6/1.5/"2"` — ошибка (обе фазы) | «rejects an invalid fan-out n» | `parseFanoutN:235-241` | ✅ |
| `review.partition` ∈ area\|angle; `verify.partition` только angle | «rejects invalid fan-out partitions» (+ дефолты/позитив angle) | `parseFanoutPartition:251-269` | ✅ |
| `seed` null/целое ≥0; `null→0`; -1/1.5/«1» — ошибка | «…normalizes null seed», «rejects an invalid fan-out seed» | `parseFanoutSeed:243-249` | ✅ |
| `angles` 1..8, непустые уникальные без `\n` | «rejects malformed fan-out angles» (`[]`, `""`, dup, non-string, `\n`, 9 шт.) | `parseFanoutAngles:209-233` | ✅ |
| `review.angles` обязателен только при angle+n>1 | «requires review angles for an angle partition with n > 1» (throw/n=2 ok/n=1 ok) | `parseFanoutPhase:310-315` | ✅ |
| `n > len(angles)` — ошибка при n>1 (M1 fix), n=1 и n=len проходят | «rejects an angle pool smaller than n» (review 3>2, verify 5>4, verify 4=4 ok) | `parseFanoutPhase:316-321` | ✅ |
| неизвестный ключ `fanout`/review/verify, вкл. `fanout.plan`/`fanout.implement`; не-object | «rejects unknown fan-out keys and phases» | `parseFanout:332-336`, `parseFanoutPhase:294-298`, `isRecord` | ✅ |
| `FanoutInputError`, `code invalid_input` (P1/P5) | assert `instanceof` + `error.code === "invalid_input"` | `config.ts:34-42` | ✅ |
| `fanout`/`n=1` не меняет поведение (§4.12) | дефолты n=1; полный suite зелёный | нет потребителей `fanout` вне config.ts (grep) | ✅ (C1-часть; e2e — C5/C8/C9) |

## DoD §8.1 ↔ evidence (только C1-пункты)

- `fanout` нет / `n=1` → те же шаги: C1-часть — `fanout===undefined` + отсутствие
  потребителей; e2e-часть — C5/C9.
- `n` 1..5, отказы `0/6/1.5/"2"` — тест + код (подтверждено).
- partitions review/verify — тест + код (подтверждено).
- `seed` null/≥0, отказы, `null→0` — тест + код; «seed не в `ExecutorInput`» —
  C2/C5 (кода ещё нет), typecheck зелёный.
- `angles`-валидация, обязательность `review.angles` — тест + код.
- `n > len(pool)` для angle — на конфиге (до любой сессии), тест + код;
  `area`/раскладка — C5/C2.
- неизвестные ключи и `fanout.plan`/`implement` — тест + код.
- смена конфига на resume — C7.

## Что не удалось проверить и почему

- Seed вне `ExecutorInput`/model API — соответствующий код появляется в C2/C5;
  на C1 проверяется только разбор и хранение.
- End-to-end «n=1 → те же сессии/артефакты» — потребитель `config.fanout`
  подключается в C5/C8; C1 доказывает отсутствие влияния (grep: 0 потребителей,
  полный suite зелёный).
- Resume-инварианты (`invalid_input` при смене конфига) — C7.
- `planFanout`/покрытие/размеры кусков — C2.
- Live/paid прогоны — запрещены условиями верификации; не запускались.
- Позитивные границы, не покрытые тестами (код обрабатывает, проверено чтением):
  `n=5` для `review.area`; массив ровно из 8 углов; `\r` в угле; отрицательный
  `n`; `fanout: null`. Это пробелы тест-покрытия, не нарушение acceptance.

## Non-blocking наблюдения (не влияют на verdict, действий для C2 не требуют)

1. Углы молча `trim()`-ятся до проверки уникальности/хранения — нормализация,
   которую SPEC/PLAN не описывают; пустые/дубли после trim отклоняются.
2. `review.angles` принимается и сохраняется при `partition="area"` (в раскладке
   не используется) — SPEC поле разрешает и не запрещает; потенциальный тихий
   no-op для будущих карточек.
3. PLAN §8.1 ссылается на тест «n=1 defaults»; фактическое имя —
   «reads and validates fan-out defaults» — косметический drift документации.
4. `n=-1` и `\r` не покрыты тестами (код отклоняет).

## Итог

VERDICT: pass. Defect class: none. Реализация C1 соответствует PLAN-карточке и
SPEC §4.1/§8.1 (C1-пункты); регрессий нет; strict fail-closed до сессии
подтверждён smoke-прогоном (exit 1, ноль run-артефактов).

Можно переходить к C2.
