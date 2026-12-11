VERDICT: pass

# Точечное ревью r2 — fan-out C1, crash-guard (C1 guard, целевой объём)

Объект: `SPEC.md` (active — confirmed, без изменений с прошлого ревью),
переработанный `PLAN.md` (§1.9, карточка C5a, сигнатура `TeamMappingsRead` в C4),
прошлый отчёт `.context/plan-review-c1-guard-targeted.md` (FAIL, 1 Major +
3 Minor). Остальные углы (contract-r2, cards-r2: pass) целиком не
перепроверялись; новые находки искались только в изменённых местах — предикате
§1.9 и его тестах C5a. HEAD `1f195c9`, дерево чисто кроме untracked
`SPEC.md`/`PLAN.md` (проверено `git status`).

## Единственный Major прошлого отчёта → статус

| Остаток | Статус | Локализация |
|---|---|---|
| §1.9 считал множество marker-группы целиком (включая `cancelled`), поэтому после успешного adapter-recovery guard навсегда блокировал полный набор и recovery-путь не замыкался | **Закрыт.** Сравнение с mapping — по маркерам группы без `cancelled` (`done`+live): PLAN §1.9:344-362, C5a:919-925; инвариант замкнутости запинен там же:399-405. Противоречия предиката инварианту «recovery-путь замкнут» не осталось | §1.9:344-355, 359-360; C5a:920-923, тесты 950-961 |

## Три сценария по тексту переработанного PLAN

Обозначения: `G` — marker-группа одного hash16; `S = G \ cancelled` — множество
сравнения из §1.9:344-345,359-360; `M` — множество taskId mapping.

| Сценарий | Ход по предикату | Guard | Тест C5a |
|---|---|---|---|
| **1. Recovery с cancelled-предшественниками того же hash16.** Adapter-recovery отменяет backlog-маркеры старого набора, создаёт новый набор того же hash16, пишет mapping только с taskId нового набора (§1.9:345-348). `G` = старые `cancelled` + новый live-набор; live есть → группа не закрыта (§1.9:340-343,356); `S` = новый набор; `M` = новый набор → равенство | **ok, guard проходит** | «accepts a recovered set with cancelled predecessors of the same hash16» (C5a:950-953; без исключения `cancelled` тест красный — прямо сказано в плане) + интеграционный «recovery by the adapter clears the guard» (C5a:981-985) |
| **2. Прерванный полный набор: часть `done`, часть `backlog`, mapping полон.** `done` входит в `S` (§1.9:349-350); `S` = `done`+`backlog` = все не-cancelled; `M` покрывает все не-cancelled → равенство. Группа не закрыта (есть live `backlog`), но partial нет | **ok, guard не запирает** | «accepts a complete mapping with done and backlog members» (C5a:954-956) |
| **3. Live-группа без mapping.** Live есть → частичный статус по первому условию §1.9:358 независимо от `S`; `done` в группе это не лечит (done-remedy кейс: live+`done` без mapping → finding с `doneMarkerIds`, сообщение «новая команда», C5a:967-969) | **`partial_set` до claim** | «refuses a live marker group without a mapping» → `no_mapping` (C5a:946-948) + интеграционный «refuses a partial set left by a simulated crash before any claim» (C5a:974-977) |

Различение сценариев 2 и 3 по предикату корректно: `done` включён в множество
сравнения, но отсутствие/неполнота mapping остаётся partial в обоих пунктах
§1.9:358-360. Смешения нет.

## Сверка предиката §1.9 с тестами C5a (поимённо)

| Пункт предиката / запиненная семантика | Тест C5a | Итог |
|---|---|---|
| Сравнение без `cancelled`: recovery проходит (§1.9:344-350,400-402) | «accepts a recovered set with cancelled predecessors of the same hash16» (950-953) | OK |
| `done`+live с полным mapping валиден (§1.9:349-350,402-403) | «accepts a complete mapping with done and backlog members» (954-956) | OK |
| Cancel-семантика: оператор отменил одну задачу полного набора → taskId в `M`, исключён из `S` → несовпадение → `incomplete_mapping`, fail-closed (§1.9:351-355) | «refuses when one task of a complete set is cancelled» (959-961) | OK, направление несовпадения то же |
| Несовпадение в любую сторону (§1.9:359-360) | «refuses an incomplete or foreign mapping»: без одного / с лишним taskId → `incomplete_mapping` (957-958) | OK |
| Live без mapping (§1.9:358) | «refuses a live marker group without a mapping» (946-948) | OK |
| Закрытая группа игнорируется (§1.9:340-343) | «ignores closed marker groups»: все `cancelled` (или `done`) → ok (962-963) | OK |
| Битый/неоднозначный mapping живой группы; битый без совпадения не блокирует (§1.9:361-364) | «refuses a corrupt or ambiguous mapping for a live group» (964-966) | OK |

Покрытие SPEC §8.6 в таблице §4 (PLAN:1274) называет оба новых equality-кейса
поимённо — след тестов не потерян при переносе между секциями.

## Прошлые Minor того же отчёта (в изменённых местах)

- **Remedy при `mode != "C1"`** — закрыт: вторая ветка сообщения в §1.9:375-379
  и C5a:934-937 («включите C1 и запустите adapter или отмените marker-задачи»).
- **Сигнатура без `problems`** — закрыта: `findPartialPlanSets(tasks,
  mappings: TeamMappingsRead)` (§1.9:385-387; C5a:907-911), тип C4 —
  `TeamMappingsRead { mappings: PlanBoardMapping[]; problems: {file, hash64,
  reason}[] }` (PLAN:685-689). Reason `invalid_mapping` детерминирован из
  `problems` совпавшей с живой группой (§1.9:386-387,363-364).
- **done-remedy без теста** — закрыт: поле `doneMarkerIds` в findings
  (C5a:914-917) и тест «names the new-team remedy when a live group contains a
  done marker» (C5a:967-969).

## F. Сводка (только изменённые места)

`[Minor] | §1.9:353-354, cancel-семантика | Выход из incomplete_mapping назван как «отменить остальные … либо новый набор после смены плана», но вторая ветка сама по себе недостижима: при живых остальных задачах старого набора adapter с новым hash откажет stale-live (§1.1 строка 2, PLAN:96), а после их done — stale-terminal (§1.1 строка 5, PLAN:99); новый набор возможен только после отмены остальных, т.е. после первой ветки | Почему важно — не блокирует реализацию guard (тест C5a:960-961 называет выход верно: «отменить остальных»), но операторская подсказка в §1.9 обещает путь, которого нет без первой ветки; достаточно уточнить вторая ветка условием «после закрытия группы».`

Critical/Major в точечном объёме не осталось: предикат §1.9:344-362 и тесты
C5a:946-969 согласованы взаимно и с инвариантом §1.9:399-405.

## Допущения, на которых держится закрытие (ломаются при нарушении)

- Adapter-recovery пишет mapping только с taskId нового набора (не включая
  отменённых предшественников) — запинено §1.9:346-348; если recovery начнёт
  включать cancelled в mapping, guard корректно упадёт в fail-closed
  `incomplete_mapping`, но recovery-путь снова замкнётся только правкой C4.
- `readTeamMappings` на отсутствующем каталоге возвращает пустые
  `mappings`/`problems` (вынуждено состоянием `absent` в C4, тип PLAN:685-689);
  иначе сценарий 3 падал бы исключением вместо `no_mapping`.
- Marker в первой строке `goal` неизменяем после создания; коллизия 16-hex
  префикса между разными планами — только ручная подделка, ловится правилом
  «>1 mapping» fail-closed (§1.9:361-362).
- Статус `cancelled` после recovery сохраняется в листинге доски (`listTeamTasks`
  без статусного фильтра — подтверждено прошлым отчётом по коду); сам предикат
  от присутствия cancelled в листинге не зависит — вычитание пустого множества
  даёт тот же `S`.

## Вердикт

**VERDICT: pass** (точечный объём). Единственный прошлый Major закрыт текстом
плана: сравнение `S = G \ cancelled` (§1.9:344-350,359-360) проходит все три
сценария — recovery с cancelled-предшественниками, прерванный полный набор
`done`+`backlog` и live-группу без mapping — и каждый запинен поименованным
тестом C5a. До кода нужен лишь Minor-текст cancel-remedy в §1.9:353-354;
остальные углы плана настоящим ревью не перепроверялись (прежние pass).
