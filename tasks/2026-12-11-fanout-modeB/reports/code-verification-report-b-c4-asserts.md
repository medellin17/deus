# Verification — C4 fan-out B, угол «asserts, scoping и инварианты» (fan-out B)

VERDICT: pass
Defect class: none

Scope: только assert-строгость `plan-fanout.ts` + подключение в `assertStackState`
(`stack.ts:454-487`) + A-scoping (`stack.ts:549-588`). Семантика переходов
resume (угол 1) не вердиктилась. Файлы проекта не правились; пробы — `node -e`
против чистых ассертов, без записи в проект.

## Команды → exit → числа

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test --test-name-pattern="rejects stored scores\|rejects scores for candidates\|rejects a plan manifest\|rejects an orphan\|keeps planFanoutGeneration" src/__tests__/v2/stack.test.ts` | 0 | 5 pass / 0 fail |
| `node --import tsx --test src/__tests__/v2/stack.test.ts` | 0 | 157 pass / 0 fail |
| `node --import tsx --test src/__tests__/v2/fanout.test.ts` | 0 | 45 pass / 0 fail (режим A цел; файл в диффе не тронут) |
| `npm run typecheck` | 0 | ошибок нет |
| adversarial-пробы batch 1 (`node --import tsx --input-type=module -e`, 34 кейса) | 0 | см. ниже |
| adversarial-пробы batch 2 (15 кейсов: summary + манифест) | 0 | см. ниже |

## Adversarial-пробы (прямые вызовы ассертов, exit 0 у скрипта)

Ловятся (`FanoutCheckpointError`, код `invalid_checkpoint`):

- `scores` при `running` → throw; `judge` при `running` → throw; `judge` отсутствует при `judging` → throw.
- `judge.sessionID=""` + `costKnown=true` → throw; `+ cost>0` → throw; легитимный `cost=0/costKnown=false` → проходит.
- `valid` на `pending`-узле → throw (valid только у done).
- `scores` не по возрастанию → throw «must be canonical»; индекс вне valid → throw; `winner` ≠ пересчитанный → throw; `tieBreak` ≠ пересчитанный → throw.
- `hashBefore.spec` не SHA-256 / `summary.specHash` не SHA-256 → throw.
- `generation`: манифест gen=1 при counter=0 и при counter=undefined → throw; summary gen≠counter → throw; совпадение → проходит.
- Слоты: лишний `plan-g1-node-99` → throw; дубль node-слота → throw; дубль judge-слота → throw; отсутствует node-слот → throw; judge-слот при `running` → throw.
- Winner-слот: текст не парсится → throw; статус не `succeeded` → throw; слота нет в steps → throw.
- Orphan без манифеста: `plan-g9-node-0` без сводки → throw; `plan-g1-node-0` без сводки → throw; `plan-g2-judge` при summary gen=1 → throw; `plan-g1-*` при summary gen=1 → проходит (evidence закрытой волны, по карточке).
- Summary: winner mismatch → throw; `nodes[].total` ≠ сумме скора → throw; scores с invalid-узлом → throw; accent mismatch → throw; неканоничные scores → throw.
- Манифест: `generation=0`, `n=1`, node `stepId` чужого поколения, accent mismatch → throw.

Наблюдения за рамками буквальной карточки (tamper-only, не блокируют):

- P8: `scores` — строгое подмножество valid (нет скора на одного валидного) проходит: карточка C4 и §1.1 требуют именно `⊆` («индексы scores ⊆ индексы done+valid»); равенство проверяется на входе судьи (`parsePlanJudgeScores`, C2), не в stored-assert.
- P13/P13b: слот чужого поколения (`plan-g2-node-0`) или мусорный суффикс (`plan-g1-foo`) при активном манифесте gen=1 не ловится `assertPlanFanoutNodeSlots` (префикс своего поколения; orphan-assert по карточке работает только без манифеста). В нормальном потоке недостижимо (волна одна, сводка пишется атомарно с очисткой манифеста); зеркалит дизайн A.
- M7: `assertPlanFanoutManifest` без аргумента `steps` пропускает winner-parse; в интеграции `stack.ts:473` steps всегда передаются.
- P19/P20: неизвестный top-level ключ манифеста и `valid=true`+`invalidReason` не отклоняются (карточка их не требует).

## Карта DoD (C4, угол asserts) ↔ evidence

| Пункт карточки C4 | Evidence |
|---|---|
| `scores`/`winner`/`tieBreak` ровно при `selected`; каноничны, `⊆ valid`, winner/tieBreak пересчитываются | Пробы P2/P6/P7/P7b/P7c; тесты `rejects stored scores whose recomputed winner differs`, `rejects scores for candidates outside the valid set` (0 сессий, invalid_checkpoint) |
| `valid` только у `done` | Проба P5; код `plan-fanout.ts:433-437` |
| `judge` ровно в `judging\|selected`; `sessionID=""` ⇒ cost 0 + unknown | Пробы P3/P4a/P4b/P4c, M6; код `:455-476` |
| `hashBefore.spec` — SHA-256 hex | Пробы P10/S5; код `:451-453`, `:609-611` |
| `generation == counter` манифеста и сводки | Пробы P11a–d; тест `keeps planFanoutGeneration equal to the active manifest` (counter 0 → reject; 1 → ok; слот gen1 + summary gen1 → evidence ok; без сводки → reject) |
| Лишние/дубли/пропущенные `plan-g<gen>-node-*` | Пробы P12a–e; код `assertPlanFanoutNodeSlots:548-579` |
| Мусорный `plan-g*` без манифеста: gen>last ловится, gen≤last — evidence | Пробы P14a–d; тесты `rejects an orphan candidate generation without a manifest`, `keeps planFanoutGeneration…` |
| Манифест только в `planning`; при `planRework=1`/`reworkFeedback`/`planLimitRework` → invalid_checkpoint; summary на любой фазе | Тест `rejects a plan manifest outside the planning phase`; rework-guard — чтение `stack.ts:461-470` (отдельного исполняемого теста нет, см. ниже); summary-assert до phase-returns `stack.ts:459` + пробы S1–S7 |
| A-scoping: B-слоты не считаются слотами A и наоборот | Код `stack.ts:556-567` (generationTag фазы/карты + anchored regex `^(?:plan-review\|verify-.+)-g(\d+)-node-`); пробы P15a/P15b (B-asserts игнорируют A-слоты); тест `keeps mode A fan-out working after a mode B wave`; `fanout.test.ts` 45/45, файл не тронут |

## Не удалось проверить и почему

- Rework-guard манифеста (`planRework=1`/`reworkFeedback`/`planLimitRework` → `invalid_checkpoint`) исполнением не подтверждён: отдельного теста в `stack.test.ts` нет, а `assertStackState` не экспортируется. Подтверждено чтением кода `stack.ts:464-470`; это же поведение заявлено в контексте диффа. На вердикт не влияет: ветка из трёх условий читается однозначно и бросает тот же `FanoutCheckpointError`.
- Live/paid прогоны не запускались (Q6 — не критерий приёмки, SPEC §8.5).
