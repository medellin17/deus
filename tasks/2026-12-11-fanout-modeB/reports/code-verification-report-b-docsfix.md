# Code Verification Report — docs/prompt fix (fan-out B, класс а)

VERDICT: fail
Defect class: code

Scope: только фикса документации и промптов по итогам doc-builder (DESIGN-FANOUT,
ARCHITECTURE, .context/doc-update-report.md секция B, planner/verifier/stack-промпты).
Поведение фичи B (C1–C8) не вердиктилось — pass ранее принят как данность.

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `git diff HEAD -- DESIGN-FANOUT.md ARCHITECTURE.md .opencode/agents/planner.md .opencode/agents/verifier.md` | 0 | дифф ровно по заявленным местам; INDEX.md в диффе — более ранние карточки B, в scope этого прохода не требуется |
| `git diff HEAD -- src/v2/stack.ts \| grep -C3 doc-builder` | 0 | строка 167 диффа: зеркальная строка в `buildStackPlannerPrompt` (stack.ts:739) |
| `grep -n "B и C1 — дизайн" DESIGN-FANOUT.md` | 1 | пусто — старый статус B убран точно |
| `grep -n "B.*дизайн, кода нет" DESIGN-FANOUT.md` (паттерн из doc-update-report:108) | 0 | **2 совпадения** (строки 3 и 249: «B реализован (C19); C1 — дизайн, кода нет») — заявленное «пусто» неверно |
| `grep -c C19 DESIGN-FANOUT.md` | 0 | 4 |
| `grep -n "B реализован (C19)" DESIGN-FANOUT.md` | 0 | строки 3, 249 |
| `grep -n "Реализован только A\|fanout.plan.*synthesis" DESIGN-FANOUT.md` | 1 | пусто — старая §9 снята |
| `grep -n plan-fanout.ts ARCHITECTURE.md` | 0 | строка 31 |
| `grep -n doc-builder .opencode/agents/planner.md .opencode/agents/verifier.md src/v2/stack.ts` | 0 | все три файла (planner.md:27, verifier.md:23, stack.ts:739) |
| `grep -n docs-delta .opencode/agents/verifier.md .opencode/agents/planner.md src/v2/stack.ts` | 0 | только verifier.md:23 (docs-delta заявлен только там — соответствует) |
| `ls tasks/2026-12-11-fanout-modeB/` | 2 (ls error) | каталога нет; активные SPEC/PLAN ещё в корне, PLAN.md:1118 — архивация после закрытия |
| `node --import tsx --test src/__tests__/v2/stack.test.ts src/__tests__/v2/stack-plan.test.ts` | 0 | tests 170, pass 170, fail 0, suites 17 |
| `npm run typecheck` (tsc --noEmit) | 0 | без вывода ошибок |
| `git diff --check` по файлам фикса | 0 | чисто |

Тестов, ассертящих строку doc-builder в промпте, нет (grep по stack.test.ts/
stack-plan.test.ts/planner.test.ts — 0); промпт-строка покрыта только чтением и grep.

## Карта по пунктам фикса

| Пункт | Evidence | Итог |
|---|---|---|
| DESIGN-FANOUT статус: B реализован (C19), C1 дизайн, C2 исключён (строка 3) | чтение + grep; не противоречит INDEX.md:58 «B — реализовано (C19)» | OK |
| §9: `fanout.plan` принят, `select` при `n>1` только `rubric`, остальное `invalid_input` до сессии (строки 187–188); пример конфига `select: "rubric"` | чтение; согласовано с каноном src/v2/docs/fanout.md:178–181 (при `n=1` select не влияет — DESIGN этого не искажает) | OK (косметика: «Ключ … отклоняются» — ед./мн. не согласованы) |
| §13 п.2 закрыт (rubric, C19) | строка 242 зачёркнута и закрыта | OK по существу, но ссылка `tasks/2026-12-11-fanout-modeB/` — висячая: каталога нет (см. ниже) |
| §13 целиком закрыт | строки 243–245: пп. 3 (C1 mapping), 4 (handoff), 5 (метрика) открыты | НЕ закрыт целиком; закрыты только B-пункты — формулировка задачи в этой части неточна, файл не врёт |
| §14: B реализован, следующая задача C1, C2 исключён (строка 249) | чтение + grep | OK |
| ARCHITECTURE.md:31 `plan-fanout.ts` | grep, строка 31 | OK |
| ARCHITECTURE.md:43 поток B одной фразой со ссылкой на fanout.md | одно предложение в конце абзаца: волна, судья-rubric, winner (max total, tie-break меньший index), ровно один PLAN; resume явно отдан в fanout.md «Режим B» (здесь не дублируется) | OK — канон (fanout.md:165–262) не дублируется, только архитектурная сводка |
| .context/doc-update-report.md секция B (строки 65–112): формат по update-mode, намеренно нетронутые с причинами | operations/pipelines, knowledge, CHANGELOG, docs/adr, INDEX.md — каждый с причиной; «Новые записи knowledge: 0»; следующий шаг doc-auditor | OK по форме |
| Проверки в отчёте (строки 108–110) | п.2 и п.3 воспроизвелись; п.1 (`grep "B.*дизайн, кода нет" — пусто`) не воспроизводится: 2 совпадения на C1 | **FAIL (minor)** |
| planner.md:25–28 docs-карточка по умолчанию | строки 26–28, diff +3 | OK |
| stack.ts:739 зеркало в buildStackPlannerPrompt | строка 739, текст совпадает с planner.md (бектики опущены) | OK |
| verifier.md:23–25 docs-delta | строки 23–25: docs-delta + doc-builder, каждый док из INDEX.md актуален или намеренно не тронут с причиной | OK |

## Defects (minor, класс code — правится текст фикса, не фича B)

1. `.context/doc-update-report.md:108` — заявленный grep не даёт «пусто» (2 совпадения, exit 0). Точная старая фраза `B и C1 — дизайн` действительно пуста (exit 1); поправить паттерн или формулировку в отчёте.
2. `DESIGN-FANOUT.md:242` — ссылка на ещё не существующий `tasks/2026-12-11-fanout-modeB/` (архивация по PLAN.md:1118 — после закрытия). Либо создавать каталог при архивации и держать ссылку, либо пометить как будущий путь.

## Что не удалось проверить

- Поведение фичи B (C1–C8) — вне scope по задаче, не вердиктилось.
- INDEX.md в этом проходе не трогался (по задаче не требуется); строка 58 прочитана только как источник сверки статуса.
- Влияние промпт-строк на живые сессии планера/верификатора — не проверялось (нет live-прогона; точечные тесты и typecheck зелёны).

Главные заявления фикса подтверждены; fail — только из-за двух неточностей выше в самих проверяемых артефактах.
