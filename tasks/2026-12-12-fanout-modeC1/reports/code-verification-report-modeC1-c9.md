# C9 Final gate — независимая верификация fan-out C1 (SPEC §8 целиком)

Дата: 2026-12-12. Верификатор: независимый (перепроверка заново, чужим числам не верил).
Объект: карточка C9 (PLAN.md:1242-1280) + таблица покрытия §4 (PLAN.md:1284-1301);
evidence-отчёт исполнителя `.context/fanout-modeC1-verification.md`.
Код не правился, коммитов не делалось.

VERDICT: pass
Defect class: none

## Таблица проверок (команда → exit → число)

| Команда | Exit | Ключевое число / хвост |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `npm test` (полный, перепрогнан верификатором) | 0 | tests 1422, suites 188, pass 1422, fail 0, cancelled 0, skipped 0, todo 0, duration_ms 58758.557393 |
| `node --import tsx --test src/__tests__/v2/plan-board-metric.test.ts` | 0 | tests 1 pass 1 fail 0; диагностика: layers 2, maxParallel serial 1 / layered 2, proxy serial 3 / layered 2, outcomesEqual true; intervals serial a[0,1) b[1,2) c[2,3), layered a[0,1) b[0,1) c[1,2) |
| `git status --porcelain` / `-sb` | 0 | только ожидаемые файлы C1–C9 (см. ниже); `PLAN.md` и `SPEC.md` untracked; ahead/behind нет |
| программная проверка таблицы PLAN §4 (строки 1288–1301) | 0 | 14 строк, пустых ячеек нет (строка 1: 5 колонок из-за `|` в `off|C1`, пустых нет) |
| grep имён кейсов §8 в `src/__tests__` | 0 | все поименованные кейсы §4/evidence найдены дословно (см. карту) |
| grep старого утверждения в `src/v2/docs/fanout.md` («не принимается» и аналоги) | 1 (не найдено) | старого отказа нет; C1/`--board-from-plan`/`partial_set` описаны |

Совпадение с докладом исполнителя: typecheck 0, `npm test` tests 1422 / pass 1422 / fail 0 —
числа совпали точно (duration_ms отличается — тайминг, не критерий).

## Карта SPEC §8.1–14 ↔ карточки / тесты / evidence

| SPEC §8 | Карточка(и) | Тест/кейс (найден grep'ом) | Evidence этой проверки |
|---|---|---|---|
| 1 config `implement` | C1 | «parses implement fan-out settings and applies defaults», «rejects invalid implement fan-out settings» (config.test.ts:361,386) | зелёны в составе полного прогона 1422/0 |
| 2 adapter off → 0 задач | C5 | «does nothing when the adapter is disabled» (cli-board-from-plan.test.ts:164) | полный прогон 0 |
| 3 fixture 3 задачи session, mapping | C3,C4,C5 | «creates one session task per card with pinned depends_on and mapping» (plan-board.test.ts:167), «creates tasks from an accepted plan and prints mapping» (cli-board-from-plan.test.ts:124), «normalizes missing kind to exploratory» / «builds a deterministic task snapshot with marker, kind and files» (plan-board-core.test.ts:158,176) | полный прогон 0 |
| 4 сериализация при overlap/нет files | C3,C6 | «treats undeclared or overlapping files as serial within a layer» (plan-board-core.test.ts:62), «serializes unordered overlapping pairs across layers» (plan-board-core.test.ts:86), «serializes overlapping or undeclared files in one layer» (plan-board-run.test.ts:154) | полный прогон 0 |
| 5 повтор/другой hash при live | C4,C5 | «refuses a second run with the same hash without touching tasks» (plan-board.test.ts:215), «refuses a changed plan while old tasks are live» (:228), «refuses a foreign partial set left by a crash, creating 0 new tasks» (:250) | полный прогон 0 |
| 6 crash-окно §4.8 | C4,C5a | «refuses a partial set left by a simulated crash before any claim» (plan-board-guard.test.ts:384), «stale lock takeover does not mask the guard» (:404), «recovery by the adapter clears the guard» (:427), «accepts a recovered set with cancelled predecessors of the same hash16» (:142), «accepts a complete mapping with done and backlog members» (:156) | полный прогон 0 |
| 7 невалидный план → 0 задач | C2,C5 | «rejects malformed files declarations» (stack-plan.test.ts:93), «refuses before writing on an invalid plan» (cli-board-from-plan.test.ts:177) | полный прогон 0 |
| 8 kind в mapping/контексте, без роутинга | C3,C4,C6 | «builds a deterministic task snapshot…» (plan-board-core.test.ts:176), «creates no stack runs and no verify steps» (plan-board-run.test.ts:414) | полный прогон 0 |
| 9 team-run слои/merge/gate | C6 | «runs the layer in parallel and waits for both before the next layer» (plan-board-run.test.ts:112), «keeps merge serialized and runs the per-card post-merge gate» (:240) | полный прогон 0 |
| 10 изоляция падения | C6 | «isolates one failing card» (plan-board-run.test.ts:334) | полный прогон 0 |
| 11 aggregate → C18 exit 1 | C6,C9 | «keeps C18 final gate semantics on aggregate failure» (plan-board-run.test.ts:377) + suites team/cli-team в полном прогоне | полный прогон 0 |
| 12 метрика | C7 | «layered proxy beats serial under virtual clocks, outcomes equal, rerun identical» (plan-board-metric.test.ts:163) | отдельный прогон верификатора: serial proxy 3 / maxParallel 1, layered proxy 2 / maxParallel 2, layers 2, outcomesEqual true — в точности числа evidence C9 |
| 13 совместимость | C1,C9 | C1 deepEqual + полный прогон | мой `npm test` 1422/0 fail, typecheck 0 |
| 14 доки | C8 | grep C8 | мой grep: старого «не принимается» нет (exit 1), раздел «Режим C1» и crash-guard в fanout.md на месте |

## Проходы F / G / H

- F (план): C9 механическая, правок кода нет — подтверждено git status. Таблица §4: 14/14 строк с карточкой и названным тестом, пустых ячеек нет. Evidence-отчёт содержит команды, exit codes, числа C7 и строку «live/paid прогоны не запускались» (строка 6) — соответствует PLAN C9 п.5.
- G (регрессии): suites stack/team/board/fanout/plan-fanout/card-stack/pipeline входят в полный прогон 1422/0 — регрессий, выявившихся в моей сессии, нет. Несвязанных файлов в git status нет; `DESIGN-FANOUT.md` не изменён (non-goal SPEC §5 соблюдён).
- H (качество/безопасность): C9 кода не добавляет; scope creep нет — modified/untracked только ожидаемые файлы (config, stack-plan, stack, lock, plan-board*, team, cli, тесты, доки; SPEC.md untracked — не коммитить, как в карточке).

## Git status (сверено с evidence)

Modified: INDEX.md, SYSTEM_INVARIANTS.md, invariants/fanout.md, invariants/team.md,
src/v2/{config,stack-plan,stack,lock,team,cli}.ts, src/v2/README.md,
src/v2/docs/{board,config,fanout,files,team}.md, src/__tests__/v2/{config,stack-plan,stack}.test.ts.
Untracked: PLAN.md, SPEC.md, src/v2/plan-board{,-core,-guard}.ts,
src/__tests__/v2/{cli-board-from-plan,plan-board,plan-board-core,plan-board-guard,plan-board-metric,plan-board-run}.test.ts, plan-board-fixture.ts.
Совпадает с разделом «Git status» evidence-отчёта; лишних файлов нет.

## Что не удалось проверить / не проверено отдельно

- Поименованные 18 сьютов не перегонялись по отдельности верификатором: их тесты целиком входят в перепрогнанный полный `npm test` (1422 pass / 0 fail), а metric-съют дополнительно перегнан отдельно с совпадением диагностики. Точные per-suite счётчики из evidence (config 25, team 231 и т.д.) отдельно не вымерялись.
- Live/paid прогоны не запускались — по SPEC §4.6/§5 это не критерий приёмки; в evidence это зафиксировано строкой.
- Пути артефактов метрики в `/tmp` эфемерны и справочны (у верификатора свой `/tmp/deus-fanout-metric-cLYiWV/…`) — числа, а не путь, являются evidence, и они воспроизвелись точно.

## Вердикт

VERDICT: pass
Defect class: none

Реализация соответствует плану (C9 + таблица §4) и приёмке SPEC §8 целиком; дефектов не выявлено.
