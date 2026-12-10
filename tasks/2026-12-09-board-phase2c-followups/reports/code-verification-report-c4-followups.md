# Проверка карточки C4 (follow-ups): README `--max-cost` / `appliedUsageKeys`

> Задача: follow-ups, карточка C4 = SPEC S4 / A4
> Проверял: независимый верификатор. Код, SPEC, PLAN и конфиги не правились.
> Дата: 2026-12-09

**VERDICT: pass**

```text
Defect class: none
```

## 1. Команды и evidence

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `grep -n "hard cap" src/v2/README.md` | 1 | совпадений нет |
| 2 | `grep -n "порог остановки\|stop threshold" src/v2/README.md` | 0 | 838, 1282, 1295 |
| 3 | `grep -n "appliedUsageKeys" src/v2/README.md` | 0 | 723, 835, 1291, 1293 |
| 4 | `npm run typecheck` (`tsc --noEmit`) | 0 | ошибок нет |
| 5 | `node --import tsx --test --test-name-pattern="appliedUsageKeys\|legacy team.json\|rejects applied\|does not re-apply\|imports a prior ledger\|does not double-count\|resume does not double" src/__tests__/v2/team.test.ts` | 0 | 11 pass, 0 fail |
| 6 | `npm test` | 0 | 1167 pass, 0 fail, 0 skipped |

Ключевые строки README:

- 1282: `--max-cost 0.05` задаёт агрегатный порог остановки (stop threshold), а не жёсткий потолок.
- 1286–1287: перелёт одной сессии возможен, жёсткий потолок не обещается.
- 1293–1294: `appliedUsageKeys` optional: отсутствие = `[]`; `invalid_checkpoint` только у битой формы (не массив строк) и дубликата.

## 2. Acceptance A4

| Критерий | Вердикт | Evidence |
|---|---|---|
| В README нет утверждения «`--max-cost` включает hard cap» | PASS | grep #1 — пусто; формулировка 1282 отрицает жёсткий потолок |
| Есть «порог остановки» | PASS | README 838, 1282, 1295 |
| `appliedUsageKeys` optional, отсутствие = `[]` | PASS | README 1293; тест `reads a legacy team.json without appliedUsageKeys` (входит в 11 pass) |
| Битая форма/дубликат = `invalid_checkpoint` | PASS | README 1294; тесты `refuses a malformed appliedUsageKeys`, `refuses a checkpoint with duplicate appliedUsageKeys` |
| Согласовано с `cli.ts:219` (help) | PASS | `cli.ts:220`: `maxCost is a stop threshold, not a hard cap`; флаг `--no-max-cost` (239) и `configuredMaxCost` (`noMaxCost` → `undefined`) |
| Согласовано с C16:488 | PASS | `SYSTEM_INVARIANTS.md:488`: aggregate stop threshold, unknown stops, overshoot at most one session, no hard ceiling |
| Согласовано с C16:484 | PASS (minor note) | C16:484 называет три причины `invalid_checkpoint` (malformed, duplicate, applied key без complete card entry); README перечисляет две. Код и тест `rejects appliedUsageKeys that have no matching complete card entry` подтверждают третью. Формулировка «битая форма» читается широко, но третья причина не названа явно — minor, не блокер |

## 3. Соответствие плану и scope

- C4 в `PLAN.md` — `Status: [x] done`; `Files: src/v2/README.md (только docs)`.
- C4-attributable дифф — только hunk README 1279–1297: `hard cap` → «порог остановки», `appliedUsageKeys` absence = `[]`, malformed/duplicate. Поведение не менялось.
- Остальные незакоммиченные изменения (`team.ts`, `cli.ts`, `roles.ts`, `card-stack.ts`, тесты) относятся к C1–C3: обязательный `modelFor`, synthetic/real step ids, cold-start retry; C4 их не трогал.
- C3-хунк README 1336–1340 (cold start) — из C3, не C4.
- C5 не затронут: нового теста `fails closed after a session when team.json becomes unwritable` нет, C5 в PLAN не отмечен `[x]`. Существующий pre-first-session тест `does not open the next session when team.json cannot be written` на месте.
- Рабочее дерево не чисто из-за C1–C3 (некоммичены), поэтому C4-дифф изолирован по hunk, а не по git-ревизии. Это процессное замечание, не дефект C4.

## 4. Замечания (non-blocking)

1. **README 1293–1294 не называет третью причину `invalid_checkpoint`** — applied key без matching complete card entry (C16:484, тест `rejects appliedUsageKeys that have no matching complete card entry`). Не блокер: «битая форма» может покрывать этот случай, а критерий A4 перечисляет только malformed/duplicate.
2. **Из абзаца 1297 удалена фраза** «Per-agent budget mini-stack входит в 2c и проверяется до claim/сессии». Информация не потеряна: per-agent budget описан в 836–839 и C16. Minor.
3. **`cli.ts:219` в SPEC указывает на строку `--board-flow`, а help про stop threshold — 220** (сдвиг на одну строку). Содержание согласовано; info.

## 5. Регрессии

- `npm run typecheck` — 0.
- `npm test` — 1167/1167 pass, fail 0.
- C4 — docs-only; код и поведение не менялись. Регрессий не выявлено.

## Итог

C4 выполнена: README больше не заявляет `hard cap`, `--max-cost` описан как порог остановки, `appliedUsageKeys` optional с absence = `[]` и `invalid_checkpoint` для битой формы/дубликата. Формулировки согласованы с CLI help и C16:488; C16:484 покрыт с minor-оговоркой. Scope C5 не затронут. **Defect class: none.**
