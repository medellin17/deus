# Code verification — C4 fanout-aggregate-merge (independent, 2026-12-10)

VERDICT: pass
Defect class: none

> Этот файл заменяет отчёт implementer'а: прежнее содержимое (self-report
> implementer'а с теми же числами) прочитано, числа воспроизведены лично,
> выводы проверены по коду и SPEC. Implementer-отчёт не считается evidence.

Карточка: `PLAN.md` C4 (fanout-aggregate-merge), SPEC §4.7 (merge findings /
evidence / canonical JSON / hash), SPEC §4.4 (aggregate проходит
`parseVerdict`), SPEC §8.2 (приёмка), PLAN §1.6 (бюджет `fanout.ts`), PLAN §4
(аудит покрытия §4.4), m2 (text — только канонический JSON, human-render — в
artifact). Live/paid прогоны не запускались.

## Команды (запущены лично)

| Команда | Exit | Ключевое число | Хвост вывода |
|---|---|---|---|
| `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | tests 37, pass 37, fail 0, suites 3 | `ℹ tests 37 / ℹ suites 3 / ℹ pass 37 / ℹ fail 0 / ℹ duration_ms 106.6` |
| `npm run typecheck` | 0 | `tsc --noEmit`, 0 ошибок | пусто после `> tsc --noEmit` |
| `npm test` | 0 | tests 1215, pass 1215, fail 0, suites 166 | `ℹ tests 1215 / ℹ suites 166 / ℹ pass 1215 / ℹ fail 0 / ℹ duration_ms 36928.6` |

Разбивка 37 = 11 `planFanout` (C2) + 16 `decideFanoutAggregate` (C3) +
10 `aggregateFanout` (C4) — проверено чтением `fanout.test.ts`, ровно
37 `void it(`. C3-прогон фиксировал 27/1205; полный suite вырос ровно на 10
(1205 → 1215), значит ни один существующий тест не удалён/не отключён.

## Изменённые файлы (сверка с Files карточки)

| Файл | Статус | Evidence |
|---|---|---|
| `src/v2/fanout.ts` | untracked (новый, C2-база + C3 + C4) | mtime 17:25:41, `wc -l` = **350** |
| `src/__tests__/v2/fanout.test.ts` | untracked (C2-база + C3 + C4) | mtime 17:24:46, 660 строк, 37 тестов |
| `PLAN.md` | untracked (весь план), C4 `Status: done` | mtime 17:25:44 |
| `src/v2/config.ts`, `src/__tests__/v2/config.test.ts` | modified vs HEAD — это C1/C2, **не C4** | mtime 16:58:40 / 16:59:01, раньше C3-отчёта (17:19) и C4-правок |
| `package.json`, `package-lock.json` | без изменений | `git diff --name-only -- package.json package-lock.json` пусто |

`src/v2/stack.ts` (Dec 8), `src/v2/verdict.ts` (Nov 30) не тронуты C4.

## Карта SPEC §4.7 / §4.4 / §8.2 ↔ код ↔ тест

| Требование | Код (`src/v2/fanout.ts`) | Тест (`fanout.test.ts`) |
|---|---|---|
| Дедуп по `(file, line ?? 0, problem)` | `mergeFindings` 304–316, ключ 307 | `:403` dedupes findings … |
| Severity = максимум по дублям | 311 (`min` ранга = max severity) | `:403` (major/critical/minor → critical) |
| `required_change` от сильнейшего узла: severity → defect precedence → меньший индекс | `strongerFinding` 287–292, применение 312–313 | `:417` (defect и индекс), `:403` (severity-приоритет) |
| Каноническая сортировка severity→file→line(`undefined`=0)→problem | `compareFindings` 294–301 | `:454` sorts findings canonically … |
| Evidence в порядке узлов (индекс, затем исходный порядок внутри), точные дубли после `trim` удалены | `mergeEvidence` 318–326; вход уже отсортирован по index (338) | `:444` merges evidence in node order … |
| Synthetic coverage/normalization — в конце, детерминированно; формат §4.6 | 323–324 + `coverageGaps` 191–205 | `:613` synthetic evidence; `:623` normalization evidence |
| `text` — один компактный канонический JSON, ключи `verdict, defect, findings, evidence`, без markdown | `canonicalAggregateJson` 329–332 (fixed literal order, `JSON.stringify` без пробелов) | `:637` один JSON, без `\n`/```/`Verdict:`; порядок ключей; `JSON.stringify(JSON.parse(text)) === text` |
| Human-rendering только в `artifact` | 348 `formatVerdict(verdict)` → `rendered` | `:637` `artifact.rendered.startsWith("Verdict: pass")` |
| `aggregateHash` = SHA-256 байтов `text` через `node:crypto` | 1, 347 (`update(text,"utf8").digest("hex")`) | `:478` 3 перестановки → один hash; `:495` `^[0-9a-f]{64}$`; `:650` artifact hash == result hash |
| Выход проходит `parseVerdict`: pass без findings / changes ≥1 finding / blocked finding\|evidence | 341–346 (parseVerdict как gate) | `:498` каждая строка §4.4 через `parseVerdict` |
| Невалидный вход → `kind:"failed"`, без «починки» verdict | 343–346 | `:654` fails the phase instead of repairing … |
| `aggregateFanout` делегирует решение C3, логика не дублируется | 336 `decideFanoutAggregate(request)` | `:498`, `:613`, `:623` (решение совпадает с C3-тестами) |
| Детерминизм: 3 перестановки → одинаковые `text`/`aggregateHash` | сортировки nodes/findings/uncovered | `:478` byte-identical for three node arrival orders |
| Нет `blocked+plan`; normalization не ломает `parseVerdict` | `decideFanoutAggregate` 272–280 + evidence 324 | `:623` never emits blocked+plan … |
| Бюджет `fanout.ts` ≤ ~350 строк | — | `wc -l` = 350 (лично) |
| Чистота: без I/O, кроме crypto; `stack.ts` не импортируется; новых зависимостей нет | imports 1–4: `node:crypto`, `./config.ts`, `./verdict.ts`; grep time/random/fs/process/fetch — пусто | typecheck + full suite; `package.json`/lock без diff |

## SPEC §4.4 / §8.2 — построчное покрытие

| Строка | Ожидание | Evidence |
|---|---|---|
| все `pass` | `pass/none/findings=[]`, parseVerdict ok | `:498` row "all pass"; `:150` (C3) |
| `[pass, blocked(spec)]` | `blocked(spec)` | `:498` row "pass + blocked(spec)" (C3 `:162`) |
| `[changes(code), blocked(environment)]` | `blocked(environment)` | `:498`; C3 `:170` |
| `[pass, changes(plan), changes(code)]` | `changes_requested(plan)`, ≥1 finding | `:498`; C3 `:181` |
| узел failed | фаза `failed`, aggregate нет | `:498` row "pass + failed node"; C3 `:193`,`:198` |
| `[pass, blocked(environment)]` в `area` | `blocked(environment)` + synthetic evidence | `:498`; C3 `:214`; `:613` |
| `area` с пропущенной областью при всех pass | `blocked(environment)` | `:498`; C3 `:231` |
| precedence 4 комбинации §8.2 | по §4.5 | `:498` (все 4); C3 `:253` |
| findings dup/severity/required_change/evidence/sort | §4.7 | `:403`, `:417`, `:444`, `:454` |
| тот же вход в разном порядке | одинаковые JSON и hash | `:478` |
| нет `blocked+plan`; normalization проходит parseVerdict | — | `:623` |

## Усиленный C3-тест

`fanout.test.ts:206` «ranks a failed node above a coverage gap»: пул
`["a","b","c"]`, узлы `ok(0,["a"])` + `failed(1,["b"])` — область `c` реально
непокрыта. Ожидание `{kind:"failed", error:"node 1 crashed"}` корректно:
`decideFanoutAggregate` возвращает `failed` до расчёта покрытия (fanout.ts
218–225), т.е. failed строго сильнее дырки (SPEC §4.4, уточнение). Тест
зелёный в личном прогоне. Усиление соответствует замечанию C3-отчёта
(«тест слабее названия — можно усилить в C4/C7»); это единственная правка
существующего C3-теста, ожидания других тестов не менялись (27 → 37 без
удалений).

## Регрессии (проход G)

- Production-потребителей у `fanout.ts` пока нет (`grep -rn 'from ".*fanout"' src`
  вне самого модуля/теста — пусто); `stack.ts` не импортирует его. Значит
  runtime-регрессий C4 внести не может; интеграция — C5.
- Импортный цикл исключён: `fanout.ts` → `config.ts`/`verdict.ts`;
  `config.ts` не импортирует `fanout.ts` (только собственные поля `fanout.*`).
- Публичные контракты C2/C3 не сломаны: их 27 тестов (включая `deepEqual` на
  решения) зелёные без правок ожиданий.
- Новых зависимостей/флагов/кэшей/скрытого состояния нет; `fanout.ts` —
  чистые функции + `node:crypto`.
- `npm test` 1215/1215, `typecheck` 0 — регрессий не выявлено.

## Наблюдения (non-blocking, не дефект C4)

1. `coverageGaps` (fanout.ts:199–204, код C3) сортирует synthetic-покрытие по
   `area` (алфавит), тогда как SPEC §4.6 буквально говорит «области в порядке
   раскладки». C4-требование («в конце, детерминированно») выполнено; порядок
   детерминирован. Расхождение с буквой §4.6 наследовано от C3 (там принято
   верификацией) и не входит в критерии C4/§8.2; стоит уточнить в C7 или
   follow-up, если важен именно порядок пула.
2. `aggregateFanout` пока без production-вызова (C5 — первый потребитель).
   Соответствует PLAN §1.6 (deletion test) и последовательности карточек.
3. `changes_requested` worst-case: невалидный узел `changes_requested` без
   findings даёт `kind:"failed"` через `parseVerdict` (`:654`) — это требуемый
   fail-closed, а не дефект.

## Что не удалось проверить

- Live/paid прогоны — запрещены условием задачи (не запускались).
- Интеграция с `stack.ts`/`run.json`/artifact-записью — C5/C7 (вне C4).
- Multi-gap порядок synthetic-строк dedicated-тестом не покрыт; проверен
  чтением `coverageGaps` + тестами `:613` (один gap); см. наблюдение 1.
- Дрейф `fanout.test.ts` относительно C3 нельзя показать `git diff`
  (файл untracked); сверено по числу тестов (27 → 37, +10), C3-отчёту и
  отсутствию удалений.

## Вердикт

VERDICT: pass
Defect class: none

C4 соответствует PLAN-карточке и SPEC §4.4/§4.7/§8.2; m2 закрыт; бюджет 350
строк; регрессий и scope creep нет. Можно переходить к C5.
