# Верификация карточки C5 — инварианты C18 + документация финального гейта

VERDICT: pass
Defect class: none

Проект: `/mnt/disk-e/vibecoding/Project-Systems/deus`. Проверено независимо (не по evidence исполнителя):
SPEC.md §8 (строки 220–222), PLAN.md C5 строки 621–712 целиком, дифф C5, код C1–C4
(`src/v2/final-gate.ts`, `src/v2/team.ts`, `src/v2/cli.ts`, `src/v2/sessions.ts`, `src/v2/team-state.ts`, `src/v2/board.ts`).

## Таблица проверок (команда → exit → хвост)

| # | Команда | Exit | Результат |
|---|---|---:|---|
| 1 | `grep -n "финальн" invariants/team.md src/v2/docs/team.md` | 0 | 6 совпадений: invariants/team.md:165 (заголовок C18), :167 (первое правило); src/v2/docs/team.md:57,59,82,94. Литерал «финальный гейт» есть в тексте. |
| 2 | `grep -n "C18" SYSTEM_INVARIANTS.md invariants/team.md INDEX.md` | 0 | 3 совпадения: SYSTEM_INVARIANTS.md:11, invariants/team.md:165, INDEX.md:33 — карта, раздел и индекс совпадают. |
| 3 | `grep -n "C18\|финальн" src/v2/README.md` | 0 | 1 совпадение: src/v2/README.md:44 «C18 финальный гейт» в однострочнике про team.md. |
| 4 | `grep -n "Финальный гейт\|финального гейта" src/v2/docs/team.md` | 0 | 3 строки (≥2): :57 (абзац exit-кодов), :79 (раздел «Финальный гейт»), :94. |
| 5 | `grep -c "final gate" src/__tests__/v2/team.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | team.test.ts: 38, cli-team.test.ts: 3. |
| 6 | Скрипт извлечения всех цитат из `Check:` раздела C18 (python3, regex по `**Check:**`) и поиска каждого имени в team.test.ts/cli-team.test.ts | 0 | Всего цитат: 27, уникальных: 27, missing: [] (пуст). Все имена найдены; атрибуция по файлам проверена отдельно: расхождений нет (имена под `cli-team.test.ts` действительно в cli-team.test.ts, включая «prints no final gate line for a skipped gate» и «returns exit 2 for an unverified final gate and 1 for errors»). |
| 7 | `grep -n "final-gate: fail" src/v2/docs/team.md` | 0 | 1 строка (:91): `final-gate: fail — check "readme" failed; failed=readme; report=.deus/runs/run-…/final-gate.json` — содержит `failed=` и `report=`, формат совпадает с `finalGateLine` в cli.ts:2222–2226. |
| 8 | `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет. |
| 9 | `npm test` | 0 | `tests 1308, suites 173, pass 1308, fail 0, skipped 0` (duration ~53s). |
| 10 | `git diff --name-only -- INDEX.md SYSTEM_INVARIANTS.md invariants/team.md src/v2/README.md src/v2/docs/team.md` | 0 | Ровно 5 файлов карточки C5; соседние разделы не переписаны (в docs/team.md изменён только абзац exit-кодов :53–61 и вставлен раздел «Финальный гейт» :79–111). |

## Фактическая сверка текстов против кода C1–C4 (выборочное чтение)

- Exit failed→1, приоритет над 2: `teamExitCode` (team.ts:192) — `failed` возвращает 1 первым, раньше review/blocked (200) и skipped (197). Подтверждено.
- Skipped ≠ head unchanged → 2: team.ts:197–199; skipped кроме `head unchanged` включает no-baseline / interrupted / head-unreadable / head-moved-during-gate (finalGateDecision final-gate.ts:37–40, team.ts:3606,3611). Подтверждено; `head unchanged` → прежний exit.
- Источник baseline: `run.json` (`baselineHead`+`baselineGate`) — `writeRunBaseline` sessions.ts:795, `readRunBaseline` sessions.ts:734–741; на resume читается исходный, не пересчитывается (team.ts:2985–2986, 3004). Подтверждено.
- Маркер: `team.json.finalGate` — `persistRun` team.ts:3204,3220 через `nextFinalGate` (final-gate.ts:48–54: skip не прячет прошлый fail). Подтверждено.
- Отката мержей нет: блок финального гейта team.ts:3587–3719 не двигает HEAD (гейт в одноразовом worktree через `gateAtHead` team.ts:1065–1079 с `applyBaseline`), reset/rollback отсутствует; HEAD не меняется. Подтверждено.
- Путь в промпт done не заявляется: заметка пишется `addHumanMessage` → `task/human-message` (board.ts:1203, «journal only… never changes status»), читается `humanNotes`; done-карточка не ретраится. Подтверждено.
- Состояния «уже отчитано» нет: `finalGateDecision` не смотрит на прошлый вердикт; resume при изменённом HEAD проверяет заново против исходного baseline (team.ts:3591–3595), прошлый fail лишь предупреждает (team.ts:2868–2873). Подтверждено.
- Формат stdout-строки в docs совпадает с `finalGateLine` cli.ts:2213–2227 (fail: error + `; failed=` + `; report=`; skipped → пустая строка). Подтверждено.
- Отчёт `final-gate.json`: runId-путь `finalGateReportPath` final-gate.ts:83–85; диапазон и `rangeWarning` team.ts:3641–3642; при неудаче записи ссылка опускается, вердикт/exit не теряются (team.ts:3667–3673) — как в docs. Подтверждено.
- Маскировка baseline: `gateAtHead` → `applyBaseline(baseline, current)` team.ts:1075. Подтверждено.

## Карта DoD/acceptance ↔ evidence

| Пункт (PLAN C5 §2/§5, SPEC §8) | Evidence |
|---|---|
| Раздел C18 в invariants/team.md, 3 правила Rule/Why/Check, литерал «финальный гейт» | Diff + grep №1: заголовок :165, Rule/Why/Check ×3 (скрипт: Rule=3, Why=3, Check=3) |
| Правило 1: гейт при HEAD≠baseline из run.json, skipped-условия, exit 2 кроме head unchanged | Текст C18 правило 1 ↔ finalGateDecision/teamExitCode (чтение кода выше); Check-цитаты найдены (grep №6) |
| Правило 2: fail → exit 1, final-gate.json, team.json.finalGate, заметки, без отката | Текст ↔ team.ts:192, 3696–3719, final-gate.ts; Check-цитаты найдены |
| Правило 3: нет «уже отчитано», resume заново, пост-мерж не изменён, done не ретраятся | Текст ↔ team.ts:2985, 3591, 2868; Check-цитаты найдены |
| SYSTEM_INVARIANTS.md +C18; INDEX.md:33 +C18; README.md:44 +C18/финальный гейт | Grep №2, №3 — все exit 0 с находками |
| docs/team.md: абзац exit-кодов (приоритет 1 над 2, «дерево не проверено → 2») + раздел «Финальный гейт» | Grep №4 (3 строки ≥2); чтение docs/team.md:53–111 |
| Пример `final-gate: fail` в формате C3 (`failed=`, `report=`) | Grep №7; сверка с cli.ts finalGateLine |
| Каждое имя из Check: находит тест; missing пуст | Grep №5, №6: 27/27 найдено, missing=[], атрибуция по файлам без расхождений |
| SPEC §8 документация: `grep -n "финальн" invariants/team.md src/v2/docs/team.md` находит записи | Grep №1: 6 совпадений в обоих файлах |
| npm test / typecheck код 0 | Grep №8 typecheck exit 0; №9 npm test 1308/1308 exit 0 |
| Non-goals C5: без переписывания соседних разделов и новых design-документов | Grep №10: дифф ровно в 5 файлах карточки |

## Проходы F/G/H

- F (соответствие плану): реализация соответствует карточке C5 §2 дословно по составу файлов и содержанию; лишних файлов в диффе C5 нет.
- G (регрессии): C5 — только документация, кода не меняет; полный `npm test` 1308/1308 подтверждает отсутствие регрессий C1–C4, включая пост-мерж гейт. Контракты/состояние не затронуты.
- H (качество/безопасность): в диффе C5 нет кода, секретов, отладочного вывода; scope creep не выявлено.

## Что не удалось проверить

- Живой прогон `--team-run` (SPEC §8 сценарии 1–2) и карточка C6 в эту проверку не входят (C5 — документация; живая проверка — C6 по PLAN). Не является блокером C5.
- Всё остальное по PLAN C5 §5 прогнано лично с exit-кодами выше.

VERDICT: pass; Defect class: none.
