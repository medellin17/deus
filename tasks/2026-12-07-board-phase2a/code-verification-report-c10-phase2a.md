# C10 phase 2a — независимая верификация

**Вердикт: `pass`**
**Defect class: none**

## 1. Команды и evidence

| # | Команда | Exit | Хвост вывода |
|---|---|---|---|
| 1 | `git log --oneline -5; git rev-parse HEAD` | 0 | HEAD `9e1a07c3ae211dc12656edcfa8e0679020a35df1`; C1–C10 в рабочем дереве |
| 2 | `git diff --check` | 0 | пусто |
| 3 | `npm run typecheck` | 0 | `tsc --noEmit`, без диагностик |
| 4 | `node --import tsx --test src/__tests__/v2/cli-board.test.ts src/__tests__/v2/board-graph.test.ts` | 0 | `tests 97 / suites 8 / pass 97 / fail 0 / duration_ms 26727.9` |
| 5 | `npm test` | 0 | `tests 980 / suites 138 / pass 980 / fail 0 / duration_ms 30938.8` |
| 6 | `grep -n "stack: missing\|stack: invalid\|stack_run=\|spec:\|approve:" src/v2/cli.ts` | 0 | 1296 `stack_run=`, 1302/1310 warnings, 1304 `stack: missing`, 1312 `stack: invalid`, 1317 `stack=`, 1318 `spec:` path, 1346 `approve:` |

## 2. Соответствие acceptance C10 / SPEC §7.4, §11.6 (2a)

Все пункты подтверждены тестами (запуск #4) и ручным smoke в `/tmp/opencode`.

| Пункт C10 | Статус | Evidence |
|---|---|---|
| stack: `flow=`, `stack=<phase>`, `stack_run=`, `spec:` | ПОДТВЕРЖДЕНО | test `shows flow, stack phase, run, SPEC and one approve`; smoke: `flow=stack stack=discover stack_run=run-smoke1` + `spec: .deus/runs/run-smoke1/bt-…/SPEC.md` |
| stack: ровно один `approve:` | ПОДТВЕРЖДЕНО | тест считает `match(/approve:/g).length === 1`; smoke — один блок |
| session вне awaiting — прежний вывод | ПОДТВЕРЖДЕНО | test `keeps the phase-1 block…`; smoke `add` → `[backlog] bt-… sess card (attempt 1)`, без `flow/stack/stack_run/spec/approve` |
| session awaiting — phase-1 блок + `approve:` без flow/stack/spec | ПОДТВЕРЖДЕНО | test `keeps the session awaiting_spec block…` (executed в #4) |
| stack awaiting — один блок, один `approve:` | ПОДТВЕРЖДЕНО | smoke: `awaiting spec:` + `flow=stack stack=discover stack_run=…` + один `approve:` |
| `stack_run` set, card нет → `stack: missing` + warning, exit 0 | ПОДТВЕРЖДЕНО | test + smoke: stdout `flow=stack stack: missing stack_run=run-smoke1`, stderr `warning: stack: missing card.json…`, exit 0 |
| битый card → `stack: invalid` + warning, exit 0 | ПОДТВЕРЖДЕНО | test + smoke: stdout `stack: invalid`, stderr warning, exit 0, файл `{not json` сохранён байт-в-байт |
| `--board` read-only (user_version/events/.deus/файлы) | ПОДТВЕРЖДЕНО | smoke до/после: `{"version":7,"events":5,"cardHash":"d193b7…"}` идентично; empty dir → `.deus` не создан |
| v6 read-only | ПОДТВЕРЖДЕНО | test + smoke на v6-фикстуре: задачи печатаются, stack-полей нет, `user_version` остался `6` |
| graph v7 без обязательных flow/stack_run | ПОДТВЕРЖДЕНО | test + smoke: JSON узла без `flow`/`stack_run`, `status=awaiting_spec`, exit 0 |
| v6 graph не ломается | ПОДТВЕРЖДЕНО | smoke `--board-graph` на v6 → готовый граф, exit 0 |

## 3. Код (проход F)

`showBoard` (`src/v2/cli.ts:1258-1374`) читает `card.json` строго read-only через `readCard` из `card-checkpoint`; отсутствие → `undefined`, `CardCheckpointError` → `stack: invalid`; прочие ошибки пробрасываются. `awaiting`-блок и `rest` разделены, `approve:` печатается только в awaiting-блоке один раз. Для `stack_run=null` stack-card выводит только `flow=<flow>` без `stack`/`spec` — это не противоречит C10 (пункт явно про `stack_run` set).

`readCard`/`openStoreReadonly` не пишут: `fs.readFileSync`, `new Database({readonly:true})`, `busy_timeout`; `.deus` не создаётся. Граф (`board-graph.ts`) не менялся.

## 4. Регрессии и границы (проход G)

- `flow=session` и phase-1 CLI-поведение покрыты тестами и полным `npm test` (980/980) — регрессий нет.
- `--board`/`--board-graph` не мутируют: проверены `user_version`, число событий, байты `card.json`, отсутствие `.deus`.
- Границы C11+: `src/v2/README.md`, `SYSTEM_INVARIANTS.md` не изменены (`git status` чист по ним), у C11 нет Status — документация 2a не начата. C12 — это сама верификация. Scope creep в C10 не выявлен.
- C10 card упоминает `board-graph.test.ts` в Files, но этот файл не изменён: тест v7-графа добавлен в `cli-board.test.ts`. Покрытие есть; расхождение с списком файлов — не функциональный дефект, отмечаю как неточность плана.
- В рабочем дереве C1–C10 не разделены коммитами; проверка C10 функциональная, атомарную изоляцию диффа по карточке подтвердить нельзя.

## 5. Что не проверено и почему

- Ручной smoke session `awaiting_spec` не выполнялся отдельно — поведение подтверждено executed-тестом в #4, но не отдельным CLI-прогоном.
- Stack-карточка с `stack_run=NULL` (только `flow=stack`) не проверена smoke/тестом на предмет отображения `stack: missing` — C10 этот случай не требует.
- Live/paid-прогоны не запускались (запрещено контрактом).
- `SOURCE`/`SYSTEM_INVARIANTS` drift не аудировался — C11 не начат, это вне C10.

## 6. Итог

C10 phase 2a реализована по SPEC §7.4 и §11.6 (2a): stack-строки и `spec:`/`approve:` корректны, session-вывод не изменён, missing/invalid дают warning и exit 0, read-only v6/v7 сохранён, граф не получил обязательных полей. Typecheck 0, targeted 97/0, полный suite 980/0, `git diff --check` 0.

`Defect class: none`
