VERDICT: pass

# Plan review B2 — угол «покрытие SPEC, C5–C8» (повторное независимое ревью)

> Итог по шкале задания: **clean** — Critical/Major в этом угле не осталось;
> остались только Minor (код не блокируют).
> Объект: переработанные `PLAN.md` §4 (покрытие), C5 observability, C6 фикстура,
> C7 docs, C8 финальный гейт; сверка построчно с `SPEC.md` §8.1–§8.5 заново,
> плюс проверка закрытия каждой находки прошлого отчёта
> (`.context/plan-review-b-coverage.md`: 4 Major + 8 Minor).
> Метод: чтение SPEC/PLAN, grep по именам тестов и полям payload, сверка
> названных файлов/строк с деревом кода (`config.md`, `files.md`, `README.md`,
> `INDEX.md`, `invariants/`, `cli.ts`, `fanout.ts`, тесты). Код не правился.
> Критерий SPEC нигде не ослаблен: честное «урезание» критерия вместо теста
> засчитывалось бы как незакрытая находка — таких мест не найдено.

## 1. Закрытие прошлых находок (по каждой, с доказательствами)

| # | Прошлая находка | Статус | Доказательство в PLAN / коде |
|---|---|---|---|
| 1 | **[Major] §8.3 preflight без именованных тестов в C3** | **Закрыта** | C3 «Как проверить» (PLAN:599-606) содержит все четыре имени: «aborts before any session when the planner price is unknown under --max-cost» (`executor.calls.length === 0`), «...judge price is unknown...», «rejects a wave when maxSteps leaves fewer sessions than runnable» (`invalid_input`, 0 сессий), «fails the phase when the judge session cost is unknown under --max-cost». §4 строка §8.3 (PLAN:1021) цитирует те же имена; инвариант №7 (PLAN:123) — тоже. Реализация привязана: preflight кандидатов+судьи (PLAN:497-503), `maxSteps` до волны (468-474), бюджет судьи (509-513), unknown-cost судьи после сессии (532-535). |
| 2 | **[Major] Нет теста упавшей сессии кандидата при валидных** | **Закрыта** | C3 (PLAN:591-594): «continues selection when one candidate session fails and others are valid» — в том же прогоне судья получает двух валидных, победитель записан, слот failed сохранён, фаза не падает, `planLimitRework` не выставлен. §4 (PLAN:1020, 1026). Отдельный код-путь зафиксирован в C3 (PLAN:487-488: сбой сессии → слот failed, `valid=false`) — от invalid-response он отделён. |
| 3 | **[Major] C6 тест 2 разрешал ослабление** | **Закрыта** | C6 тест 2 (PLAN:882-888): три Deferred-ответа fake executor, прогоны с порядками завершения 0-1-2 / 2-0-1 / 1-2-0, ассерты — одинаковый `winner` и одинаковый hash `PLAN.md`; ослабление «вызвать чистую selectPlanWinner» прямо удалено с обоснованием. Реализуемость подтверждена кодом: `FakeExecutor` в `stack.test.ts:94-105` принимает handler с возвратом `StepExecution \| Promise<StepExecution>`, `run()` await-ит результат — порядок завершения реально управляется тестом. §4 (PLAN:1015, 1028). |
| 4 | **[Major] Payload C3↔C5 не зафиксирован, нет теста кли-проводки** | **Закрыта** | Таблица payload в C3 (PLAN:553-564): точные поля по каждому событию + структурный `PlanFanoutProgressResult` (PLAN:560-564), который байт-в-байт повторяет существующий `FanoutProgressResult` (`src/v2/fanout.ts:636-643`, проверено). C5 (PLAN:804-815) определяет union строго по этой таблице и точные строки по всем формам. Кли-проводка: `printStackProgress` экспортируется (PLAN:823-825; сейчас `cli.ts:893` не экспортирован — план это чинит правкой), тест «prints plan fan-out progress through printStackProgress» в `cli-stack.test.ts` (PLAN:845-849) через mock на `console.error`; `log()` в `cli.ts:813-815` действительно пишет в `console.error`, mock сработает. Остаток — см. новый Minor N1. |
| 5 | [Minor] Нет assert содержимого артефактов | **Закрыта** | C3 (PLAN:612-614): тест «writes candidate and phase artifacts with validation reasons and chosen scores» читает файлы: `plan-candidate-<idx>.json` (idx, accent, сырой текст, valid/причина, модель, sessionID, cost/costKnown, attempt), `plan-fanout.json` (judge, scores, winner, tieBreak, `hashBefore`). §4 строка §8.2 (PLAN:1017). |
| 6 | [Minor] В сводке `lastPlanFanout` нет `accent` | **Закрыта** | §1.1 (PLAN:107-110): `nodes[{..., accent, ...}]`; C3 запись сводки (PLAN:543-544); `assertPlanFanoutSummary` включает accent (PLAN:679-680); C5 рендер: акцент из манифеста, после очистки — из сводки, idx 0 → `—` (PLAN:818-820). |
| 7 | [Minor] Слабость asserts C6 тестов 1 и 3 | **Закрыта** | Тест 1 (PLAN:878-881): ровно 3 вызова planner с ids `plan-g1-node-0..2`, permissions read-only, ровно 1 судья `plan-g1-judge`, `run.md` таблица B, `PLAN.md` = победитель. Тест 3 (PLAN:891-892): assert `executor.calls` не содержит судейской сессии (0 вызовов reviewer). |
| 8 | [Minor] C7: несуществующий раздел fanout в config.md; нет README/files/INDEX:58 | **Закрыта** | Всё проверено по дереву: `docs/config.md` — grep `fanout` = 0 совпадений, раздела нет → C7 (PLAN:931-934) прямо требует **создать** раздел. `docs/files.md:24` — строка `fanout.ts` есть, `plan-fanout.ts` нет → C7 добавляет строку рядом (PLAN:935-937). `src/v2/README.md:40` — «Fan-out режим A» → C7 (PLAN:938-939). `INDEX.md:58` — строка DESIGN-FANOUT «B — дизайн» → C7 (PLAN:945-947) заменяет на «B — реализовано (C19)». Files C7 (PLAN:910-912) включает все 7 мест; grep-проверки PLAN:953-962 покрывают каждое. |
| 9 | [Minor] C7: двусмысленное «B-аналоги P10/P11» | **Закрыта** | C7 (PLAN:926-930): явно «без копирования запрета A-P11: для B `n=1` после завершённой волны допустим»; отдельная grep-проверка (PLAN:961-962). |
| 10 | [Minor] C8: самос противоречивый grep `live`/`paid` | **Закрыта** | C8 (PLAN:986-989): evidence обязано содержать строку «live/paid прогоны не запускались»; проверка (PLAN:995-999) — не grep по слову, а состав evidence (только test/typecheck-команды + явное утверждение). §4 строка §8.5 (PLAN:1030) согласована. |
| 11 | [Minor] Откаты C4/C5 для untracked + тест-файлы C5 | **Закрыта частично** (остаток — Minor N3) | C5 (PLAN:855-862): тест-файлы включены в checkout; untracked-ветка названа честно («снятие только добавленных C5-кейсов»). C4 (PLAN:779-787): ветки tracked/untracked разведены, no-op checkout по untracked больше не предлагается молча. Остаток: tracked-ветка C4 молча предполагает HEAD на границе после C3 — см. N3. |
| 12 | [Minor] Дрейф имён тестов §4 ↔ C1/C2 | **Закрыта** | C1 (PLAN:321-330) и C2 (PLAN:393-405) теперь цитируют точные имена в кавычках, включая существующий «rejects unknown fan-out keys and phases» (подтверждён в `config.test.ts:306`) и «leaves fanout undefined when the block is absent» (`config.test.ts:187`). Grep по §4 (PLAN:1003-1030): ни одного сокращения «…» в именах; все имена §4 сверены с карточками дословно (см. §2 ниже). Сокращение «…» осталось только вне §4 (PLAN:121 — §1.2 summary, не гейт). |

## 2. Построчный проход: SPEC §8 против PLAN §4 заново

| SPEC | Пункт | Карточка + проверка в §4 | Вердикт |
|---|---|---|---|
| §8.1 | нет блока/`n=1` → прежние сессии, step `plan`, артефакты, `planLimitRework`, стоимость; манифеста нет | C1+C3: «keeps strict n=1 behavior when plan fan-out is configured off» + существующие suites без правок ожиданий (PLAN:621-622, 628-629, 1009); существующий assert `planLimitRework` есть в `stack.test.ts:2219` | Покрыто |
| §8.1 | `n` 1..5; `0`/`6`/дробное/строка, неизвестный ключ, `fanout.implement` — ошибка | C1: «rejects invalid plan fan-out n and select», «rejects unknown fan-out keys and phases» (PLAN:1010; состав негативов PLAN:304-310) | Покрыто |
| §8.1 | `select` только `rubric`; отсутствие = `rubric`; `off/synthesis/human` при `n>1` — ошибка | C1 тот же тест + дефолты в «parses plan fan-out settings and applies defaults» (PLAN:325-326: `{plan:{}}`/`{n:3}` → rubric) | Покрыто |
| §8.1 | suites зелёны; `npm test`/`typecheck` | C8 прогон + evidence (PLAN:1012, 977-981) | Покрыто |
| §8.2 | `n=3` → ровно 3 read-only planner-сессии, одна модель, акценты 0/1/2; никто не пишет файлы/`run.json` | C3: «runs exactly n planner sessions with deterministic accents and one model» (PLAN:580-584, 1013) | Покрыто |
| §8.2 | только победитель в workdir; hash = победитель; проигравших нет | C3: «writes only the winner plan and its hash» (PLAN:585-587, 1014) | Покрыто |
| §8.2 | детерминизм при разном порядке завершения; равные баллы → меньший idx | C2 «selects the highest total with lowest-index tie-break» (перемешанный вход, все нули → idx 0; PLAN:403-405) + C6 Deferred-перемешивание (PLAN:882-888); §4 PLAN:1015 | Покрыто |
| §8.2 | судейский JSON невалиден → failed, план не записан, exit 1 | C3: «fails the phase on invalid judge scores» (PLAN:597-598, 1016); failed-статус маппится в exit 1 существующим routing | Покрыто |
| §8.2 | артефакт на кандидата; `totalCost` = сумма; unknown ≠ `$0` | C3 два теста + чтение файлов (PLAN:607-614) и C5 «renders unknown cost as unknown» (PLAN:844); §4 PLAN:1017 | Покрыто |
| §8.3 | смесь [валиден, не-JSON, >8] → выбор среди валидных; причины; `planLimitRework` не выставлен | C3: «excludes invalid candidates while at least one is valid» — `[валиден, проза, 9 карточек]` (PLAN:588-590, 1018) | Покрыто |
| §8.3 | все невалидны → failed/exit 1/`PLAN.md` не перезаписан; упавшая сессия при ≥1 валидном → продолжается; при 0 валидных → failed | C3: «fails the phase when every candidate is invalid without touching PLAN.md» (595-596) + «continues selection when one candidate session fails...» (591-594); срединная фраза SPEC трактуется планом корректно (примечание PLAN:1032-1037: валиден = succeeded+parseable) | Покрыто |
| §8.3 | preflight unknown-цены planner/судьи → 0 сессий; `maxSteps` < остатка → отказ до волны | C3 четыре теста (PLAN:599-606, 1021) — см. находку №1 | Покрыто |
| §8.3 | `changes_requested` → один `planRework` одиночным планером; повтор → blocked/exit 2; счётчик не ×N | C3 «routes a changes_requested plan to one single-planner rework» (615-617) + C4 «runs one planner rework even when fan-out is configured» (762-763); §4 PLAN:1022 | Покрыто |
| §8.4 | crash: succeeded не повторяется; pending/in-flight добираются; failed — только при 0 валидных, `attempt+1` | C4 три теста (PLAN:732-738, 764-766, 1023); имя «retries only pending and in-flight...» + тело C4 (708-710) фиксируют `attempt+1` | Покрыто |
| §8.4 | судья отработал, crash до записи → без новой судейской сессии, тот же победитель | C4 пять тестов: reparse, invalid stored text, failed judge retry, selected без судьи, recomputed winner mismatch (PLAN:739-755, 1024) | Покрыто (сильнее SPEC) |
| §8.4 | смена `fanout.plan` на resume → `invalid_input` до сессии; тот же конфиг → та же волна | C4 «rejects a changed plan fan-out config on resume» (PLAN:760-761) + вторая половина доказана всеми resume-тестами C4 на том же конфиге (732-766) | Покрыто |
| §8.4 | упавшие при ≥1 валидном не блокируют; resume после failed (0 валидных) повторяет только упавшие | C3 failed-session тест + C4 «retries only failed candidates after an all-invalid failure» (PLAN:1026) | Покрыто |
| §8.5 | fake-фикстура 3 планера + судья; детерминизм; SPEC-hash guard во время волны | C6 три теста с усиленными asserts (PLAN:876-892, 1028) — см. находки №3, №7 | Покрыто |
| §8.5 | docs delta: fanout.md, invariants (C17/C19), индекс; AGENTS без причины не трогать | C7 grep-проверки по 7 файлам (PLAN:1029, 952-962); `AGENTS.md` в Files C7 отсутствует, что и требуется. `C19` свободен — проверено grep по `invariants/` и `SYSTEM_INVARIANTS.md` (0 совпадений); C18 занят team (`SYSTEM_INVARIANTS.md:11`) | Покрыто |
| §8.5 | live/paid не запускается и не заявляется | C8 состав evidence (PLAN:1030, 995-999) — см. находку №10 | Покрыто |

Строка §4 PLAN:1027 (generation↔counter/orphan) — сверх SPEC §8.4, из §4.6; вреда нет.

## 3. Новые находки (только Minor, блокирующих нет)

Формат: `[Severity] | Часть плана | Проблема | Почему важно`

### [Minor] | C3/C5, эмиссия событий | Нет названного интеграционного assert, что `runPlanFanout` реально эмитит четыре события с payload из таблицы PLAN:553-564. Тесты C5 (PLAN:839-849) — синтетические: форматтер и `printStackProgress` на ручных объектах | Забытая эмиссия в C3 пройдёт все именованные тесты зелёной. Для режима A такой assert есть (`stack.test.ts:2703` — фильтр событий волны); для B его не хватает. SPEC §8 progress-строки не требует (требует артефакты и `run.md`, а `run.md` покрыт C6 тест 1), поэтому Minor, не Major. Лечится одним assert в стиле A по ходу C3/C5.

### [Minor] | C5 строки (PLAN:810-815) | Две микро-недосказанности формата: (1) ветка failed в node-end — источник `<error>` не назван (`result.error` vs `invalidReason`); при failed-сессии `invalidReason` по C3 не выставляется (PLAN:487-488), так что источник выводится, но не зафиксирован; (2) selected: `candidate 2` (PLAN:815) при 1-based нумерации node-строк (`1/3`) не сказано, это `winner+1` или `winner` | Байт-в-байт тест C5 зафиксирует выбор исполнителя, SPEC нумерацию не нормирует — риск только в том, что тест закрепит несогласованную с node-строками нумерацию. Одна фраза в C5 снимает оба вопроса.

### [Minor] | C6 тест 2 (PLAN:882-888) | Не описан барьер синхронизации: как тест дожидается создания трёх Deferred (handler вызывается после in-flight persist в волне, PLAN:475-484) и не await-ит `runStack` до resolve | Без барьера наивная реализация либо висит (await до resolve), либо резолвит до вызова handler (тогда порядок наблюдаем не будет). Образца Deferred в `stack.test.ts` нет, но сигнатура `FakeExecutor` (строки 94-105) Promise поддерживает — барьер (poll по `calls`/заранее созданные deferred по idx) пишется штатно. Для Type: mechanical одна строка-подсказка в карточке была бы уместна.

### [Minor] | C4 откат, tracked-ветка (PLAN:780-782) — остаток прошлой Minor №11 | Условие «был коммит после C1+C2» недостаточно: `git checkout -- src/v2/stack.ts ...` при HEAD = границе C1+C2 молча снесёт незакоммиченную работу C3 | Откат C4 превратится в откат C3+C4 с потерей незакоммиченной работы C3. Нужно либо «HEAD = граница после C3», либо явная пометка «chain-rollback». На критерии приёмки не влияет — только на безопасность отката.

## 4. Допущения, на которых держится план (и когда ломаются)

1. Исполнитель C6 напишет барьер для Deferred сам (см. Minor выше). Ломается при наивном `await runStack` до resolve — тест зависнет до таймаута, что видно сразу, а не тихо.
2. В C6 тест 2 порядок resolve промисов = наблюдаемый порядок завершения. Ломается, если commit-очередь волны сериализует коммиты строго по idx: тогда тест зелёный, но доказывает только привязку idx→план (что и есть суть §8.2), а не порядок коммитов. Критерий SPEC при этом не страдает — победитель по-прежнему функция от idx и баллов.
3. Номера строк в C7 (`INDEX.md:58`, `README.md:40`, `files.md:24`, `docs/fanout.md:175`) сверены с текущим деревом и верны на момент ревью; ломаются при параллельных docs-правках вне этой задачи. Grep-проверки C7 по содержимому (а не по номерам) это переживут.
4. `printStackProgress` экспортируется без побочных эффектов для прочих импортов `cli.ts` (образец экспортов в файле есть, напр. `stackExitCode`, `cli.ts:977`). Ломается только если у цикла импортов появятся новые рёбра — typecheck C5 это покажет.

## 5. Что проверено и верно (не находки)

- **C5 не изобрёл архитектуру заново**: чистые `format*`/`render*` в `plan-fanout.ts`, render-only `pipeline.ts:447` рядом с A-блоком, ветки в `printStackProgress` по образцу A (`cli.ts:959-963`); второго писателя `run.md` нет. Payload теперь зафиксирован до C5, а не «формат — C5» как раньше.
- **C6 тест 2 усилен честно**: убрано именно разрешённое ослабление прошлой версии; Deferred на существующем `FakeExecutor` реален, а не декларативен.
- **C7 бьёт точно в существующие места**: все семь файлов существуют, строки-анкеры сверены, несуществующий раздел config.md признан и предписано создать, B-исключение из A-P11 записано явно, C19 свободен.
- **C8 не подменяет evidence**: проверка live — состав команд, а не grep слова; красная карточка возвращается владельцу (PLAN:992-993).
- **Откаты C2/C5 приведены к реальной семантике untracked**: `rm -f` для новых файлов C2 (PLAN:417), тест-файлы в откате C5 (PLAN:855-858).

## 6. Итог

**clean** (нет [Critical]/[Major]). Все 4 прошлые Major закрыты с именованными
тестами и привязкой к реализации; из 8 прошлых Minor одна закрыта частично
(остаток Minor N3 про откат C4). Новые находки — 4 Minor выше; ни одна не
блокирует код.

Что исправить до кода (не блокирует, дешевле всего в самих карточках):
1. C4 откат: уточнить условие tracked-ветки («HEAD после C3» или пометка chain-rollback) — Minor N3.
2. C5: одной фразой зафиксировать источник `<error>` и нумерацию selected; C3/C5 — assert эмиссии событий по образцу A — Minor N1, N2.
3. C6 тест 2: одна фраза про барьер/unawaited runStack — Minor выше.
