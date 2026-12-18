# Аудит моделей по сессиям (пункт 4)

## Пины по вызовам

| Вызов | Команда `--model` | Модель сессий |
|---|---|---|
| Фаза 1 (неодобренный старт) | `opencode-go/subq-savant-1.4-free#max` | сессий нет (0) |
| Фаза 2 (approve v1; planner + analyze) | `opencode-go/subq-savant-1.4-free#max` | `subq-savant-1.4-free` variant `max` |
| Фаза 2 nochange (повтор флага) | `opencode-go/subq-savant-1.4-free#max` | новых сессий нет (3→3) |
| Фаза 3 precheck (mismatch) | `opencode-go/subq-savant-1.4-free#max` | новых сессий нет (3→3) |
| Фаза 3 (approve v2; change + review) | `opencode-go/beam-contributor#max` | `beam-contributor` variant `max` |
| C6 live-after (свежий `waiting`) | `opencode-go/beam-contributor#max` | сессий нет (0) |

`--board-model` в миссионной волне не применяется: mission v1 — только auto
(`invariants/pipelines.md` C12; team/board отклоняют `--mission` до сессии).
Явный `--model` перекрывает task/agent override (`src/v2/docs/config.md`).

## Сверка `run.json` ↔ `session_v2` (runId `run-20261218T202811200Z`)

`run-phase3-final.json`:
- `model`: `opencode-go/beam-contributor#max` (модель вызова v2);
- `planner.model`: `opencode-go/subq-savant-1.4-free#max` (планировщик фазы 2,
  не перезапускался — `state.plan` уже был);
- `steps[].model`: таблица ниже; все `succeeded`, `attempt: 1`;
  change-шаги с `gate.status: passed`.

| # | sessionID (run.json = DB) | title (DB) | agent (DB) | model в `session_v2.model` (DB) | ожидаемый пин | совпадение |
|---|---|---|---|---|---|---|
| planner | `ses_d7527d346ffefNg6MNx7oIBL9x` | `[deus-v2] run-… · planner` | `plan` | `{"id":"subq-savant-1.4-free","providerID":"opencode-go","variant":"max"}` | subq `#max` | ✅ |
| analyze (attempt прерван) | `ses_d75269380ffeWpH9MLHFvaLoef` | `… · analyze-config-and-tests` | `explore` | `{"id":"subq-savant-1.4-free","providerID":"opencode-go","variant":"max"}` | subq `#max` | ✅ |
| analyze (succeeded) | `ses_d7521d55affe8eWhHTX172buzK` | `… · analyze-config-and-tests` | `explore` | `{"id":"subq-savant-1.4-free","providerID":"opencode-go","variant":"max"}` | subq `#max` | ✅ |
| change 1 | `ses_d751e25a3ffekzZOcUXsJWAWXy` | `… · implement-external-workers-config` | `implementer` | `{"id":"beam-contributor","providerID":"opencode-go","variant":"max"}` | beam `#max` | ✅ |
| change 2 | `ses_d75193b74ffeWCYJMpVMo8g40n` | `… · example-and-config-tests` | `implementer` | `{"id":"beam-contributor","providerID":"opencode-go","variant":"max"}` | beam `#max` | ✅ |
| review | `ses_d751794f9ffePBCgnk62kltlAn` | `… · review-changes` | `reviewer` | `{"id":"beam-contributor","providerID":"opencode-go","variant":"max"}` | beam `#max` | ✅ |

Покрытие: **5/5** `sessionID` из `run.json` (`planner.sessionID` + 4
`steps[].sessionID`; `steps[0]` — `ses_d7521d55…`) совпадают с БД по
id/agent/model; плюс **1 DB-only** строка — прерванный пользователем первый
analyze (`ses_d7526938…`, тоже `subq-savant-1.4-free / max`), итого **6/6**
строк `session_v2` по `title LIKE '[deus-v2] run-20261218T202811200Z%'`
(`sessions-phase3.txt`) имеют ожидаемый пин и агента. Лишних/незапиненных
сессий нет.

## Замечания

- У прерванного analyze-шага запись `run.json` изначально не содержала `model`
  (баг B, исправлен в C6: catch-ветка `executor.ts` теперь пишет `model`;
  unit-тест в `executor.test.ts`). В БД модель сессии была видна и до фикса.
- Печатная resume-команда на фазах 1–2 теряла `--model` (баг A, исправлен в
  C6; живая перепроверка `bugfix-live-after.log` — `resume:` содержит
  `--model 'opencode-go/beam-contributor#max'`, `modelExplicit: true`).
- В финальном `run.json` волны `modelExplicit` отсутствует, т.к. состояние
  создано до фикса A; все вызовы этой волны всё равно передавали `--model`
  явно, и модели всех сессий совпадают с пинами (таблица выше).
