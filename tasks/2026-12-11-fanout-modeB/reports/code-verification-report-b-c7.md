# Verification — C7 fan-out B (документация)

VERDICT: pass
Defect class: none

Scope: только карточка C7 (docs delta). Код/тесты C1–C6 не вердиктились;
они сверялись лишь как источник фактов для утверждений документации.
Полный `npm test` не запускался — это C8 final gate, вне scope этой проверки.

## Проверки (команда → exit → число/хвост)

| Команда | Exit | Результат |
|---|---|---|
| `grep -n "fanout.plan\|режим B\|C19" src/v2/docs/fanout.md src/v2/docs/config.md invariants/fanout.md SYSTEM_INVARIANTS.md INDEX.md src/v2/README.md` | 0 | 17 строк / 6 файлов: fanout.md 6, config.md 3, invariants/fanout.md 4, SYSTEM_INVARIANTS.md 1, INDEX.md 2, README.md 1 (пересчитано вторым скриптом — совпало) |
| `grep -n "plan-fanout.ts" src/v2/docs/files.md` | 0 | строка 25: модуль с чистых функций B рядом с `fanout.ts` |
| `grep -n "B — реализовано" INDEX.md` | 0 | строка 58: `B — реализовано (C19)`, C по-прежнему «дизайн» |
| `grep -n "Не поддерживаются: режим B\|режим B не поддерживается" src/v2/docs/fanout.md` | 1 | совпадений нет (ожидаемо); строка 278 «Не поддерживаются:» режима B не содержит |
| `grep -n "n=1 после завершённой волны" src/v2/docs/fanout.md` | 0 | строка 260: исключение из A-P11 записано явно |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет, хвост пуст |
| Python-скрипт: quoted-имена из **Check:** строк раздела C19 (`invariants/fanout.md`) → поиск литерала в `config.test.ts`/`plan-fanout.test.ts`/`stack.test.ts` | 0 | Check-строк: 7; уникальных имён тестов: 49; missing=0 |
| `git diff --stat HEAD -- <7 файлов карточки>` / `git diff --name-only HEAD -- AGENTS.md` | 0 | 7 файлов, 179+/15−; AGENTS.md не изменён |

Примечание по числу 53 у исполнителя: это все quoted-строки раздела C19
целиком (54 с дублем → 53 уникальных), включая 4 не-тестовых литерала
(`"2"`, `"off"`, `"planner"`, `"rubric"` из Rule-текстов). Корректный
подсчёт по Check:-строкам — 49 уникальных имён тестов, missing=0.
На документы это не влияет.

## Карта DoD (PLAN C7 / SPEC §8.5) ↔ evidence

| Пункт | Чем доказан |
|---|---|
| `docs/fanout.md`: заголовок «режимы A и B», раздел B (config, кандидаты/акценты, рубрика/шкала/строгий JSON, выбор/tie-break, артефакты, стоимость/preflight, resume/mixed-mode, planRework/planLimitRework, «live не критерий») | Прочитан раздел (строки 165–281); grep выше; сверка с кодом ниже |
| `docs/config.md`: создан раздел `fanout` (A+B) | Строки 77–103; `fanout.plan {n, select}`, дефолты, ошибки, B+A, `fanout.implement` отклоняется |
| `docs/files.md`: строка `plan-fanout.ts` | grep, строка 25; описание соответствует содержимому модуля |
| `src/v2/README.md`: «Fan-out режимы A и B…» | grep, строка 40 |
| `invariants/fanout.md`: новый C19 (правило/почему/проверка ×7) со ссылками на тесты C1–C6; scoping A (`plan-g*` не слот A) в C17 | Строки 39–69; строка 27 (C17); скрипт имён тестов missing=0 |
| `SYSTEM_INVARIANTS.md`: «C17 режим A, C19 режим B» | grep, строка 14 |
| `INDEX.md`: fanout.md «режимы A и B», invariants «C17/C19», DESIGN-FANOUT строка 58 «B — реализовано (C19)» | grep, строки 22/36/58 |
| Старый отказ «режим B не поддерживается» убран | grep exit 1 (выше) |
| B mixed-mode без копирования запрета A-P11: `n=1` после завершённой волны допустим; legacy `plan`+`n>1` и смена конфига при манифесте — ошибка; closed-поколение — evidence | fanout.md строки 256–261; C19 правило 6; код: `stack.ts:2317-2322`, `2302-2306`, `assertNoOrphanPlanFanoutSlots` (`plan-fanout.ts:599-611`, вызов `stack.ts:486`) |
| AGENTS.md не меняется без причины (SPEC §8.5) | `git diff --name-only HEAD -- AGENTS.md` — пуст |
| Live/paid не критерий (Q6) | fanout.md:236-237, C19 правило 7; в проверках выше live-команд нет |

## Фактическая сверка ключевых утверждений с кодом

- `n` 1..5, `select` только rubric (отсутствие = rubric), `off` только при `n=1`,
  неизвестные ключи/`fanout.implement` — `invalid_input` до сессии:
  `config.ts:244-250` (`parseFanoutN`), `335-364` (`parseFanoutPlan`), `372-376`.
- Волна только initial planning; переделка — одиночный планер (Q7):
  `stack.ts:3482-3491` (`planSinglePath`: n≤1 | planRework≥1 | reworkFeedback | planLimitRework).
- Акценты idx 0..4 (0 пустой, 1 минимальность/откат, 2 проверяемость,
  3 риски/деградация, 4 декомпозиция): `plan-fanout.ts:18-24`; промпт idx0
  байт-в-байт — `planAccentBlock` (`:131-134`).
- Рубрика: ровно `{index,specCoverage,atomicity,verifiability,riskAndRollback,comment}`,
  целые 0..5, без `total`, comment одна строка ≤500, проза/лишнее/недостающее → ошибка → failed:
  `plan-fanout.ts:209-291`; шкала/критерии в промпте — `:165-178`.
  Победитель — чистая функция, tie-break меньший idx: `selectPlanWinner` `:297-323`.
- Failed/interrupted повторяются только при 0 валидных на входе в волну;
  pending/in-flight/missing — всегда; succeeded не повторяются:
  `stack.ts:2519-2529`. Из `judging` кандидаты не запускаются — только
  судья/reparse: `:2515-2518`, `:2764-2813` (reparse `slot.text` без сессии,
  сохранённые scores запрещают новую судейскую сессию).
- Scoping A: unexpected-слот A = префикс фазы/карты + generation-тег текущего
  манифеста, orphan-regex A не матчит `plan-g*`: `stack.ts:549-588` —
  совпадает с формулировкой в C17:27 и C19.
- Preflight кандидатов и судьи до сессий: `stack.ts:2337-2343`;
  SPEC SHA-256 до судьи и перед записью: `:2726-2737`, `:2404-2414`;
  `assertMechanicalAgents` на победителе → failed без перевыбора: `:2429-2433`;
  пишется только победитель: `:2435`, `:2501-2512`.
- Артефакты `plan-candidate-<idx>.json`/`-attempt-<N>`, `plan-fanout.json|.md`,
  `## Plan fan-out` в run.md: `stack.ts:2227-2255`, `:2477-2499`;
  `pipeline.ts:451` + `plan-fanout.ts:753-800`; unknown-cost ≠ `$0`:
  `plan-fanout.ts:704-707`, `:738-740`.
- C17 ↔ C19 противоречий не найдено: C17:7 теперь говорит `fanout.plan` —
  режим B (C19), а не неизвестный ключ; A-P11 (`n=1` после A-сводки запрещён)
  и B-исключение разведены явно (C19 правило 6, fanout.md:260-261).

## Что не удалось проверить и почему

- Поведение C1–C6 тестами не вердиктилось (scope задачи: «код/тесты не
  вердиктить кроме фактической сверки доков»); имена тестов из C19 только
  найдены в файлах тестов (missing=0), их фактический прогон — C8.
- Live/paid прогоны не запускались: запрещены как критерий приёмки (Q6).
- Утверждение «`n=1` после завершённой волны допустим» сверено по коду
  (путь `planSinglePath` при очищенном манифесте, `stack.ts:3483-3491`,
  `:2506-2508`) и тесту в C19-списке; отдельного runtime-сценария в scope C7 нет.

Defect class: none
