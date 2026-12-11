# Code verification — C6 fan-out C1 (adapter ↔ team-run, test-only)

VERDICT: pass
Defect class: none

Scope checked independently (перезапуск своими командами, не по докладу исполнителя):
`SPEC.md` §2/§7/§8 (пункты team-run), `PLAN.md` C6 (строки 1009–1097),
новые файлы `src/__tests__/v2/plan-board-fixture.ts` +
`src/__tests__/v2/plan-board-run.test.ts`, дифф рабочего дерева.

## Таблица проверок (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/plan-board-run.test.ts` (прогон 1) | 0 | tests 7, pass 7, fail 0; хвост: все 7 имён карточки ✔, duration ~2.9s |
| `node --import tsx --test src/__tests__/v2/plan-board-run.test.ts` (прогон 2, против flaky) | 0 | tests 7, pass 7, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | tests 271, pass 271, fail 0 (без правок ожиданий) |
| `node --import tsx --test src/__tests__/v2/board-graph.test.ts` | 0 | tests 18, pass 18, fail 0 |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx --test src/__tests__/v2/plan-board-core.test.ts` (доп., не из карточки) | 0 | tests 10, pass 10 — serial-рёбра слоя (unstated/overlapping) |

Совпадает с докладом исполнителя (7/7 plan-board-run, 271/271, 18/18, typecheck 0);
flaky между двумя прогонами plan-board-run не проявился.

## Prod-дифф по C6 пуст

Всё дерево задачи не закоммичено, поэтому `git diff` суммарно показывает C1–C5a.
C6-пустота доказана иначе: mtime prod-файлов ≤ 02:24 (`team.ts` 02:24 — только
C5a guard-hunk `detectPartialPlanSet`, больше диффа нет; `plan-board*.ts` 02:09–02:24),
а C6-файлы и отметка PLAN — 02:30–02:31. Новые по C6 ровно два тест-файла + статус
в `PLAN.md:1012-1013`. Scope creep в prod не выявлено.

## Карта DoD/acceptance ↔ evidence (PLAN C6 проверки 1–7)

| # | Проверка карточки | Evidence в тесте |
|---|---|---|
| 1 | Слой параллельно, C после done обоих | barrier A+B с fail-таймаутом 5s (`plan-board-fixture.ts:231-252`, явный reject с `arrived x/y`); `maxConcurrency≥2`, `c.startSeq > a/b.finishSeq`, все done, taskId из mapping (`plan-board-run.test.ts:112-152`) |
| 2 | Serial при общем/незадекларированном файле в слое | вариант без `files[]`: `serialDependsOn B→[a]`, graph ready=[A], `b.startSeq > a.finishSeq`, детерминированные `src/<card>.ts` (`:154-191`). Перекрывающийся вариант в слое покрыт тестом C3 `plan-board-core.test.ts:62` «undeclared or overlapping…», перепрогнан мной 10/10 |
| 3 | Кросс-слоевое ребро | B dependsOn P + `serialDependsOn [a]`; graph edge A→B, B not ready; `b.startSeq > a.finishSeq` (`:193-238`) |
| 4 | Serial merge `--no-ff` + per-card gate | ровно 3 merge (2 parents, `parents.length==3`), ancestor-цепочка, first-parent == merges; gate-лог: dedup==merges и монотонность (`:274-317`); `merged`-progress в порядке цепочки (`:319-326`); `final-gate.json` passed, exit 0. Утверждения «нет 2-parent merge» нет — как требует карточка |
| 5 | Изоляция падения | merged=1, exit 2, A `done`+файл на месте, B `review/blocked`, C не стартовала, `team.json` содержит A и B (`:334-375`) |
| 6 | C18 aggregate exit 1 без отката | внешняя поломка после 1-го merge, `finalGate failed`, exit 1, HEAD == finalGate.head == externalHead (`:377-412`) |
| 7 | Нет stack runs | все `flow=session`, `.deus/runs` без `card.json`, только run-level файлы глубиной 2, sanity `found.length>0` (`:414-456`) |

SPEC §8 пп. 9–11 (team-run по слоям, изоляция, C18 без изменений) закрыты этими
тестами; п. про serial-наблюдаемость (§8) — проверками 2–3 + board-graph 18/18.

## Отдельные оценки (подсказки задания)

**autoLead-seam — честный документированный шов, не скрытый обход.**
`runFanoutTeam` по умолчанию `autoLead:true` + fake advisor, который эскалирует
только review-задачи (`plan-board-fixture.ts:277-310`, комментарий со ссылкой на
`src/v2/docs/team.md`). Механика: rounds перечитывают ready каждый раунд
(`team.ts:3380`), без advisor цикл рвётся после 1-го раунда (`team.ts:3444`);
CLI-эквивалент — штатный `--team-auto-lead` (`cli.ts:2125`).
Мой probe (скрипт в /tmp, `autoLead:false`, та же фикстура): один plain-прогон
слил A,B (merged=2), C остался `backlog` — зависимость соблюдена, слой 1
доезжает вторым прогоном, ровно как задокументировано `docs/team.md:128-130`.
Это предсуществующий контракт team, который SPEC §7 прямо сохраняет
(«за seam не меняют контрактов, кроме crash-guard»), а PLAN C6 запрещает
менять prod. Дефекта C6 здесь нет; граница зафиксирована: one-run завершение
всех слоёв доказано для autoLead-режима, plain-режим завершает набор повторным
запуском. Операторский путь стоит явно назвать в доках при close (C9), но это
не блокер карточки.

**Gate-лог не ослаблен до тавтологии.** Отклонение от буквы PLAN есть: gate-
команда пишет только HEAD (`:256`), taskId не пишется — он недоступен из
check-команды (env без taskId, `gate.ts:35`), а связь HEAD↔задача строится
постфактум через `result.tasks[].commit` (`:298-305`) + порядок `merged`-progress
(`:319-326`). Утверждение содержательно: dedup голов gate-лога обязан равняться
всей merge-цепочке по порядку — пропущенный/перемешанный post-merge gate
тест уронит. Слабость (minor): журнал fixture в проверке 4 используется лишь как
`length==3`, а сэмпл HEAD берётся в начале check-команды; компенсируют
progress-порядок и git-цепочка. Не тавтология.

**Барьер с fail-таймаутом** — есть (`Promise.race`, reject через 5s в тесте 1,
3000ms default), зависания нет: отсутствие параллели = явный fail.

## Проходы F/G/H

- F (план): 7/7 проверок карточки реализованы в полном объёме; prod не тронут.
- G (регрессии): team/cli-team 271/271 и board-graph 18/18 без изменений
  ожиданий; тест-only код никого в prod не вызывает, контракты не меняются.
- H (качество): секретов/мусора в диффе C6 нет; env `DEUS_GATE_LOG` чистится в
  `finally` (`:328-330`); мелочь — `${repo}.gate.log` вне temp-каталога репо
  не удаляется уборкой fixture (остаётся в tmp, не в проекте).

## Что не удалось проверить и почему

- Live/paid прогоны — вне scope по SPEC §5/§8 (приёмка только fake-executor).
- Plain `--team-run` одним вызовом все слои — не проходит by design (probe выше,
  exit 2, C в backlog); карточка это не требует, граница — документированный
  второй прогон / `--team-auto-lead`.
- Полная регрессия `npm test` целиком не гонялась: карточка предписывает
  team+cli-team+board-graph+typecheck (все зелёны); соседние suites C1–C5a
  приняты ранее, точечно перепрогнан только plan-board-core (10/10).

**Реализация соответствует плану** — по карточке C6 и SPEC §8 пп. 9–11.
