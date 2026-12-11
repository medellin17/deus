# C4 — угол «маркер и persist»: независимая верификация

VERDICT: pass
Defect class: none

Своуп: только семантика маркера `finalGate` (SPEC §4.4–4.5/§8, PLAN C4 шаг 1).
Текст заметок и report-path не вердиктятся (чужие углы).

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit` без ошибок |
| `node --import tsx --test --test-name-pattern="legacy checkpoint without a finalGate\|malformed finalGate\|failed marker\|final gate marker skipped\|leaves no final gate note\|marks the run and notes" src/__tests__/v2/team.test.ts` | 0 | tests 7, pass 7, fail 0 |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 231, pass 231, fail 0 (независимо воспроизведено, совпало с evidence исполнителя) |
| Независимый probe (`node --import tsx /tmp/opencode/c4marker-probe/probe.mts`, временный каталог с `team.json`) | 0 | см. ниже |

Probe-вывод:

```text
LEGACY: null
BAD_CODE: invalid_checkpoint | .../team.json: finalGate.status must be "passed", "failed" or "skipped"
TEAMJSON_STATUS: failed
LOAD_STATUS: failed
NG failed+skipped: failed
NG undefined+skipped: skipped
NG failed+passed: passed
NG passed+failed: failed
NG failed+undefined: failed
```

## Код (сверка с PLAN C4 шаг 1)

- `src/v2/final-gate.ts:48-54` — `nextFinalGate(previous, next)`: passed/failed
  возвращают `next`, иначе `previous ?? next` (skipped/undefined не затирают прошлое).
- `src/v2/team.ts:3177` — `let lastFinalGate = resumeRecord?.finalGate;` перед `persistRun`.
- `src/v2/team.ts:3204,3220` — `persistRun` пишет `finalGate: nextFinalGate(lastFinalGate, final?.finalGate)` через `writeTeamRecord`.
- `src/v2/team.ts:3222` — после успешной записи `lastFinalGate = marker` (при ошибке записи не обновляется — диск не получил маркер).
- `src/v2/team.ts:3695` — финальный вызов `persistRun(undefined, final)` перед возвратом; последующих записей `team.json` в пути выхода нет.
- `src/v2/team-state.ts:171-222,261-274` — `assertFinalGate` при load: undefined легален (legacy), битая форма оборачивается в `TeamRecordError("invalid_checkpoint", …)`.

## Карта DoD ↔ evidence (только маркер)

| Пункт угла | Evidence |
|---|---|
| skipped не затирает failed при resume без гейта | Интеграционный тест «keeps the failed marker across a resume without a final gate» (team.test.ts:3874; loadTeamRun после resume = failed, :3904-3905); unit :3227-3228; probe `failed+skipped=failed`, `failed+undefined=failed` |
| skipped без прошлого маркера даёт skipped | тест «keeps the final gate marker skipped without a previous failure» (:4036, loadTeamRun = skipped :4054); unit :3231; probe `undefined+skipped=skipped` |
| passed/failed заменяют | unit :3229-3230 (identity); probe `failed+passed=passed`, `passed+failed=failed`; интеграционно passed виден в loadTeamRun (:4032) |
| Легаси-запись без finalGate загружается | тест «accepts a legacy checkpoint without a finalGate marker» (:3185); probe `LEGACY: null` без throw; team-state.ts:172 |
| Битый маркер → invalid_checkpoint | тест «refuses a checkpoint with a malformed finalGate marker» (:3196); probe `BAD_CODE: invalid_checkpoint`; team-state.ts:268-273 |
| Маркер пишется в team.json финальной записью и виден loadTeamRun | тест «marks the run and notes…» (:3817-3822: loadTeamRun = failed + report из файла); финальный persist team.ts:3695; probe `TEAMJSON_STATUS=failed`, `LOAD_STATUS=failed` |

## Не проверено / вне скоупа

- Живые прогоны по SPEC §8 (fake-executor тесты + probe — не живой `--team-run`): не вердиктится в этом угле по постановке.
- Текст заметок, report-path, resume-warning: чужие углы, вердикт по ним не выносился.
- Регрессии вне `team.test.ts` не гонялись (пилотный скоуп — только маркер); полный файл team.test.ts (231) зелёный.
