# Верификация карточки C7 fan-out C1 (метрика layered vs serial)

**VERDICT: pass**
Defect class: none

## Таблица проверок

| Команда | Exit | Ключевое число / хвост |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-metric.test.ts` (прогон 1) | 0 | `tests 1, pass 1, fail 0`; diagnostic: `layers:2, maxParallel{serial:1,layered:2}, proxy{serial:3,layered:2}, outcomesEqual:true`; intervals serial a[0,1] b[1,2] c[2,3], layered a[0,1] b[0,1] c[1,2] |
| `node --import tsx --test src/__tests__/v2/plan-board-metric.test.ts` (прогон 2) | 0 | `tests 1, pass 1, fail 0`; те же числа и интервалы, что в прогоне 1 (байт-в-байт по diagnostic) |
| `node --import tsx --test src/__tests__/v2/plan-board-run.test.ts` (C6 регрессия) | 0 | `tests 7, pass 7, fail 0` |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |

## Карта DoD/acceptance ↔ evidence

| Пункт PLAN C7 / SPEC §8.12 | Evidence |
|---|---|
| `serial.proxy===3`, `layered.proxy===2`, `layered.proxy < serial.proxy` | Точный ассерт metric-теста (стр.179-181) + diagnostic обоих независимых прогонов: `{serial:3, layered:2}` |
| `serial.maxParallel===1`, `layered.maxParallel===2` | Ассерт стр.182-183 + diagnostic `{serial:1, layered:2}`; посчитано по half-open интервалам `[start,finish)` (стр.91-102), `finish` at t не пересекается со `start` at t |
| `layers===2` | Ассерт стр.166,184 (layeredLayout из `planBoardLayout`, слои карт `[0,0,1]`); diagnostic `layers:2` |
| `outcomesEqual` (равные gate/verdict) | Стр.186-190: JSON-равенство per-card исходов (status/gate/checks, сортировка по cardId) + `finalGate==="passed"` у обеих веток; diagnostic `outcomesEqual:true` |
| Детерминизм / повторный прогон даёт те же числа | Внутри теста вторая пара прогонов `deepEqual` proxy/maxParallel/интервалов (стр.193-200); снаружи два моих независимых запуска дали идентичные интервалы |
| Артефакт: JSON в `t.diagnostic`, числа в evidence | Payload стр.202-220: `{layers, maxParallel{serial,layered}, proxy{serial,layered}, cards, outcomesEqual}` + reference-путь в `os.tmpdir()` |
| Виртуальные часы: start читает `clock.now` без мутации до finish | fixture стр.234-241: `start: options.clock ? options.clock.now : Date.now()` внутри journal-mutation, присваивания `now` там нет |
| Единственная мутация часов: `now=max(now, finish)` на завершении под mutex-очередью журнала | fixture стр.280-286: в `finally` через `enqueueJournalMutation` (очередь `journalTail`, стр.206-214): `finish = start+1`, `clock.now = Math.max(clock.now, finish)`. Других присваиваний `clock.now` в fixture нет (grep по файлу) |
| Барьер ровно на a,b только в layered; в serial отсутствует | metric стр.135: спред `barrierCards:["a","b"], barrierTimeoutMs:5_000` только при `kind==="layered"`; serial — пустой объект опций → `barrierCards=[]` (fixture стр.215,222: барьер сразу отпущен, `includes` ложно) |
| Таймаут барьера = явный fail, не hang | fixture стр.257-273: `Promise.race([barrier, timeout])`, таймер reject-ит с сообщением `journal barrier timeout … параллель не наблюдена`, `finally` чистит таймер; `finally` журнала (стр.280) всё равно пишет finish, исключение идёт в catch team-рана (`team.ts:2504-2506` → `fail(reason,"error")` с этим reason в задачах), после чего ассерты `merged===3`/exit==0 (metric стр.139-140) падают — зависания нет |
| Нет wall-clock/`setTimeout` в логике метрики | grep metric-теста: 0 совпадений `Date.now/setTimeout/performance.now`. В fixture при заданных часах `Date.now()` не вызывается (стр.241,281 — обе ветки тернарные по `options.clock`); единственный `setTimeout` в активном пути — таймаут барьера (допустим по PLAN); `delayMs`-путь (стр.275-277) метрикой не используется; `succeeded()` не участвует в proxy |
| Fixture без часов сохраняет прежнее поведение (C6) | `clock?` необязателен (стр.147); без него start/finish = `Date.now()` (стр.241,281), мутация часов пропускается (стр.282-284). C6 suite зелён 7/7 (см. таблицу) |
| Prod не меняется в C7; нет prod-хуков метрики | grep `VirtualClock\|journalExecutor\|barrierCards\|plan-board-metric` по `src/v2` — 0 совпадений; C7-дельта — только новые тест-файлы (`plan-board-metric.test.ts` untracked, fixture расширена опцией `clock`). mtime prod-файлов старше fixture/metric (cli 02:19 < fixture 02:35 < metric 02:36) — в пользу «prod в C7 не трогали» |
| SPEC §4.6/Q6: детерминированная fake-фигстура, без live | Оба прогона — `journalExecutor` + `runFanoutTeam` (fake executor/advisor), сеть/модель не нужны; числа воспроизведены локально дважды |

## Проходы F/G/H (skill code-verifier)

- **F (соответствие плану):** все пункты карточки C7 реализованы; scope creep не выявлено — метрика живёт только в тесте, prod-хуков/таймеров в prod нет.
- **G (регрессии):** изменён только тестовый fixture (добавлена необязательная опция `clock`); без неё поведение прежнее, доказано C6 7/7. Контракты prod не тронуты (grep 0). Скрытого состояния нет: часы локаны в одном `VirtualClock` на прогон, журнал — один писатель через `journalTail`-очередь; `arrived++` барьера синхронно между await-точками (стр.253-255), гонки в JS нет.
- **H (качество/безопасность):** отладочного мусора в дельте нет; таймаут барьера очищается в `finally` (стр.271-273); ошибка барьера не глотается — превращается в fail задачи с reason. Наблюдаемость метрики — diagnostic JSON + reference-артефакт в tmp (по плану).

## Что не удалось проверить и почему

- Полный `npm test` не запускался: гейт карточки C7 — metric + typecheck (+ C6-регрессия); prod в C7 не менялся, риск регрессии вне C6 минимален. Это не блокирует вердикт по карточке, но полный suite остаётся на совести общего гейта задачи.
- Поведение «таймаут барьера» не воспроизводилось отдельным красным прогоном (не стал ломать тест модификацией): fail-путь доказан по коду (`Promise.race` + reject + catch в `team.ts:2504` + падающие ассерты стр.139-140), а не запуском.
- Дифф C7 изолированно от C1–C6 из git не выделяется (вся ветка незакоммичена, файлы untracked): вывод «prod пуст в C7» опирается на grep отсутствия метричных символов в `src/v2` + mtime + состав дельты (только тест-файлы), а не на чистый git-diff по карточке.
