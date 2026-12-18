# Code verification: 2026-12-18-mission-gate-real-waves

VERDICT: pass
Defect class: none
Architecture/ADR delta: не требуется: архитектурные факты не изменились (миссия v1 остаётся auto-only, seam гейта — существующий `src/v2/pipeline.ts`, единственный writer `run.json`/approval). C6-фиксы локальны, новых модулей, зависимостей, слоёв и циклов не вводят; `ARCHITECTURE.md`/ADR в `deus-code.diff` не затронуты.
Docs delta: C6-доки обновлены в `deus-code.diff`: `invariants/stack.md` (C0), `src/v2/docs/pipelines.md` (Resume + миссия), `knowledge/bugs.md` (2 записи). Не подтверждено предоставленным пакетом: индекс `SYSTEM_INVARIANTS.md`, архив `tasks/2026-12-18-mission-gate-real-waves/` (`STATUS.md`), правки `INDEX.md`/`BACKLOG.md` — C7-закрытие в evidence не приложено.
Memory delta: `knowledge/bugs.md` обновлён двумя записями (в `deus-code.diff`); проекция `BACKLOG.md` и вклад в глобальный хаб `vibecoding-memory` в пакете не показаны → не подтверждены.

## F. Соответствие плану и архитектуре

Карточки C1–C6 реализованы, соответствие прослеживается по артефактам:

- **C1 (подготовка).** `hashes.txt`: setup `c371c0dc…`, mission v1 `a8e0e7fa…981`; тот же хеш в `run-phase1.json.mission.hash`, `approval-v1.json` и `phase2.md`. Baseline 28 passed цитируется в `evidence.md` (`prep.md`, `worktree-venv-probe.txt`) — сами файлы в пакет не входят.
- **C2 (пункт 1).** Точно по карточке: exit 2, `waiting`, `contractVersion: 0`, `planner: null`, `steps: []`, approval отсутствует, в БД 0 сессий по runId при непустом контроле того же `[deus-v2] %`-шаблона (`phase1.md`, `sessions-phase1.txt`, `db-schema.txt`).
- **C3 (пункты 2–3).** Approval v1 (`contractVersion: 1`, hash = sha256 тела), planner-сессия и модель, analyze succeeded, затем блокер ровно перед первым change: ровно 1 запись в `steps`, нет строки `[2] implement-…`, нет implementer-сессии в БД (`phase2.md`, `run-phase2-approved.json`). Повтор флага без правки тела — тот же `waiting`, сессий 3→3. Precheck после правки S1 без флага — `mismatch`, 3→3 (`phase3.md`).
- **C4 (пункт 3-снятие, пункт 4, реальный change).** Approval v2 `d1db5155…`, change-шаги succeeded с `beam-contributor#max` и `gate: passed`, `planner/analyze` остались на `subq…#max`, прогон `succeeded`, `apply: merged … -> 3a58f67`; diff `c371c0d..HEAD` — 3 файла, +254 (140+97+17), targeted pytest после merge 34 passed (`phase3.md`, `target-log.txt`).
- **C5 (evidence-пакет).** Матрица «пункт → артефакт → цитата», контрвозражения (а)–(д), `acceptance.md` A1–A4, `model-audit.md`, `hashes.txt` приложены. Нулевые проверки откалиброваны непустым результатом фазы 2 тем же LIKE/SQL (закрывает Minor плана-ревью).
- **C6 (условный фикс).** Два подтверждённых живым логом симптома: (A) печатная resume-команда теряла `--model`, потому что `modelExplicit` не писался; (B) interrupted/failed шаг не писал `model`. Фиксы — `RunPipelineOptions.modelExplicit` + persist/adopt в `pipeline.ts`, проброс из `cli.ts`, `model` в catch-ветке `executor.ts`; тесты в `pipeline.test.ts`/`executor.test.ts`, живая перепроверка `bugfix-live-after.*`.
- **C7 (закрытие).** В пакете нет `STATUS.md`, листинга архива, диффа `INDEX.md`/`BACKLOG.md`, финального `git status` и вывода скана секретов. Проверить закрытие по канону нельзя; это не влияет на доказательство кирпича, но docs delta закрытия остаётся неподтверждённым.

По C1–C6: **«Реализация соответствует плану»**. Архитектурное соответствие (границы, контракт миссии, состояние, seam) сохранено.

## G. Регрессионный анализ

- **Связи.** `runPipeline` вызывается из `src/v2/cli.ts`; новый `modelExplicit` передаётся только оттуда. Потребитель поля — `missionResumeCommand` (печать `--model`). Новых модулей и обратных зависимостей нет, обхода слоёв нет: правки живут в существующих точках auto/executor.
- **Контракты.** Контракт миссии v1 (`schemaVersion: 1`, C12) не менялся. `RunState` получает опциональное поле (typecheck exit 0 подтверждает, что тип уже допускает его), `StepExecution` failed-ветки дополняется уже вычисленным `model` — это расширение полноты записи, а не смена типа. Печатная resume-команда меняется осознанно (в этом и был фикс).
- **V1/legacy.** В `deus-code.diff` нет путей `src/orchestrator.ts`, `src/dag`, `src/state`, `src/kb`; правки только `src/v2`, `src/__tests__/v2`, доки/инварианты. Приложенный прогон: `npm test` 1662 pass / 0 fail, `npm run typecheck` exit 0.
- **Деградация зависимостей.** Новых внешних вызовов фикс не добавляет. Evidence использует read-only SQLite-снимок БД OpenCode; fallback при изменении схемы описан в C2 (CLI/API либо явное ограничение). Целевой проект — отдельный клон, оригинал `satella2` по evidence не тронут (проверяемо только по утверждению пакета).
- **Скрытое состояние.** Единственное новое состояние — `modelExplicit` в checkpoint `run.json`, writer один (`runPipeline`), правило adopt/persist сформулировано в C0. Глобального разделяемого состояния не появилось.
- **Регрессии: не выявлено** по приложенным артефактам; 34 passed в целевом дереве и 1662 в deus это поддерживают.

## H. Качество, безопасность, бюджет

- **Обработка ошибок.** Catch-ветка `SessionExecutor.run` теперь возвращает `model` и по-прежнему не глотает исключение (`status: "failed"`, error, interrupt/remove — assertion-тест это фиксирует). Пустых `except`/catch в диффе нет.
- **Мусор.** Нет `console.log`, закомментированного кода или `TODO` без владельца; дифф минимален и не переформатирует чужой код.
- **Границы.** `deus-code.diff` не выходит за задачу; целевые правки satella2 приходятся на карточку 2 плана 32.
- **Наблюдаемость.** `modelExplicit` и `model` у failed-шага видны в `run.json`; правило задокументировано в C0 и `pipelines.md`.
- **Бюджет сложности.** Исходный код: +2 строки в `pipeline.ts`, +1 в `cli.ts`, +1 в `executor.ts`; остальное тесты и доки. Превышения бюджета нет.
- **Arch-проверки.** `npm run typecheck` → exit 0; `npm test` → 1662/0; targeted pytest в клоне → 34 passed, exit 0. Отдельного arch-линтера в пакете нет: `manual review` — направление зависимостей и отсутствие дублирующего механизма (дублирование нормализации имён в `satella/config.py` повторяет существующий паттерн осознанно, по принципу минимального диффа; риск дрейфа между двумя нормализаторами остаётся наблюдаемым).
- **mechanical-образец.** `ExternalWorkerSpec` повторяет `SubagentSpec` (`extra="forbid"`, `frozen=True`, before-валидаторы, blank→None), тесты повторяют `_load_subagents` через `load_config`; проблемный паттерн не размножен.
- **Безопасность.** Живых секретов в приложенных evidence/диффе не видно; в тестах используется уже существующий `_BOT_TOKEN`. БД читалась read-only (`mode=ro`). Валидация `binary`/`workdir`/`agent` соответствует карточке; проверка существования бинаря/каталога не входила в скоуп.
- **Производительность.** Изменения выполняются один раз при загрузке конфига/на старте прогона; влияния на горячий путь нет.
- **Бюджет.** Один реальный runId, две approval-версии, бесплатные модели `#max`, `maxCost` намеренно не задан; `cost: unknown` зафиксирован. Таймауты оператора не смешаны с вердиктом гейта.

## Находки

[Minor] `model-audit.md`, раздел «Покрытие»: формулировка «6/6 `sessionID` из `run.json` (planner + 4 `steps[].sessionID`)» арифметически неверна — в `run.json` 5 идентификаторов (1 planner + 4 шага). Шестая строка таблицы (`ses_d7526938…`, прерванный analyze) есть только в БД. Вывод аудита не меняется (все 6 сессий БД совпадают по модели/агенту), но формулировка завышает покрытие `run.json`; правильнее «5/5 из run.json + 1 DB-only».

[Minor] `bugfix.md`/`evidence.md`, живая перепроверка `bugfix-live-after` (`run-20261218T205130389Z`): не зафиксированы полная команда и предусловие миссии (какая копия/хеш тела, действовал ли approval на момент запуска). На 20:51 approval v2 (`d1db5155…`) уже существовал, поэтому `waiting`/exit 2 для свежего прогона того же тела требует объяснения (иная копия миссии? mismatch? иной cwd?). Статус: ГИПОТЕЗА. Нужно приложить команду, sha256 миссии и строку `error` из лога; сейчас это подтверждает только persist `modelExplicit`/печать `--model`, но не причину `waiting`.

[Minor] `src/v2/pipeline.ts` на resume по-прежнему безусловно делает `state.model = options.model`, а новый тест «Resume without the flag keeps the stored pin» передаёт тот же пин в `options.model`, поэтому не различает «пин сохранён» и «пин передан заново». Инвариант/дока утверждает, что явный пин переживает resume без флага; в случае, если CLI резолвит модель из frontmatter агента (а не из checkpoint), это не доказано. Статус: ГИПОТЕЗА (код резолва модели в CLI не входит в пакет). Достаточно теста, где resume без флага получает другой fallback-модель, и проверки, что сохранённый пин побеждает, либо сужения формулировки инварианта.

[Minor] C7-закрытие не подтверждено пакетом: нет `STATUS.md`, листинга `tasks/2026-12-18-mission-gate-real-waves/`, диффа `INDEX.md`/`BACKLOG.md`, финального `git status` и результата скана секретов. Если C7 вне скоупа этой верификации, это стоит указать явно; иначе docs delta задачи неполон.

## Evidence

| Проверка/факт | Артефакт |
|---|---|
| `npm run typecheck` → exit 0 | приложенный вывод `tsc --noEmit` без ошибок |
| `npm test` → 1662 tests, 1662 pass, 0 fail (67.5 s) | приложенный хвост прогона |
| Targeted pytest в клоне после merge → `34 passed in 0.17s`, exit 0 | `target-log.txt` |
| Baseline целевого клона → 28 passed | `evidence.md` (цитирует `prep.md`/`worktree-venv-probe.txt`; файлы не в пакете) |
| Setup-коммит и финальный HEAD | `hashes.txt`: `setup=c371c0d…`, `final_head=3a58f67…`, `wave_branch=8d143b3…` |
| Mission v1 не одобрена → exit 2, `waiting`, v0, planner null, steps [], approval нет | `phase1.md`, `run-phase1.json`, `phase1.exit` |
| Независимая проверка 0 сессий по runId + непустой контроль шаблона | `sessions-phase1.txt`, `db-schema.txt`, `phase1.md` |
| Approve v1 → approval v1 + planner/analyze сессии, блокер перед первым change, exit 2 | `phase2.md`, `approval-v1.json`, `run-phase2-approved.json`, `sessions-phase2.txt` |
| Повтор флага без правки → тот же `waiting`, сессий 3→3 | `phase2-nochange.*`, `phase2.md` |
| Изменённое тело без флага → `mismatch`, exit 2, сессий 3→3 | `phase3-precheck.*`, `phase3.md` |
| Approve v2 + change → exit 0, `succeeded`, contractVersion 2, gate passed, merge `3a58f67` | `phase3.md`, `run-phase3-final.json`, `approval-v2.json` |
| Diff волны → 3 файла, +254 | `wave-diff.patch`, `target-log.txt` (`git show --stat`) |
| Хеши mission/approval/diff/run | `hashes.txt` |
| Модели 6/6 сессий совпадают с пинами (`subq#max`/`beam#max`), `--board-model` неприменим (C12) | `model-audit.md`, `sessions-phase3.txt` |
| A1–A4 миссии | `acceptance.md` |
| C6: root cause, фикс, unit-тесты, живая перепроверка, обновлённые доки | `bugfix.md`, `deus-code.diff` |
| V1 не тронут | `deus-code.diff` (нет legacy-путей); `evidence.md` (пустой `git diff --stat` — сам вывод в пакет не входит) |

---

## Раунд 2 — закрытие C7 (litellm `subq-savant-1.4-free#max`, 2026-12-19)

Отдельный короткий прогон по закрытию 4 [Minor] раунда 1 и C7: `closure-verification.md`.
Вердикт: **VERDICT: pass**, `Defect class: none`; все 4 Minor закрыты; 2 новых
[Minor, docs] по формулировкам STATUS исправлены (покрытие 5/5 run.json +
1 DB-only; перечень `phase*.exit` уточнён: `phase2` прервана, есть
`phase2-interrupted.log` и `phase2b.*`). Ограничения раунда 2: тела новых
assertion-тестов в промпт не входили — защита explicit>frontmatter
подтверждена прогоном `npm test` 1662 pass и кодом `resolveStepModel`
(порядок проверки `explicitModel` первым); секрет-скан и broken-links
проверены оркестратором командами (см. `evidence.md`, `hashes.txt`).
