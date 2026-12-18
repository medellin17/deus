# SPEC: Mission-гейт на реальных change-волнах

> Task: 2026-12-18-mission-gate-real-waves
> Status: active — confirmed (2026-12-18; resolutions — §9.1)
> Project: existing
> Architecture: ARCH-1

Источники: [`retro.md`](../../.context/pilot-prune-2026-12-14/retro.md) §10 (CONFIRMED
владельцем 2026-12-15), [`tasks/2026-12-14-pilot-prune/STATUS.md`](../../tasks/2026-12-14-pilot-prune/STATUS.md),
[`BACKLOG.md`](../../BACKLOG.md) («Следующее»), [`PILOT-LONG-HORIZON.md`](../../PILOT-LONG-HORIZON.md),
[`drills-dr2.md`](../../.context/pilot-prune-2026-12-14/drills-dr2.md) (disposable-проба DR2),
[`src/v2/docs/pipelines.md`](../../src/v2/docs/pipelines.md) (раздел «Миссия auto-прогона»),
[`invariants/pipelines.md`](../../invariants/pipelines.md) (C12), [`src/v2/mission.ts`](../../src/v2/mission.ts),
[`knowledge/patterns.md`](../../knowledge/patterns.md) (урок 2026-12-15 о `deus.json` checks),
[`DESIGN-LONG-HORIZON.md`](../../DESIGN-LONG-HORIZON.md) §5; целевой проект —
`/mnt/disk-e/vibecoding/Project-Systems/satella2` (`plans/31-opencode-external-executor.md`,
`plans/32-opencode-bridge-plan.md`, карточка 2).

## 1. Проблема

Пилот `--prune` закрыт решением §10 «Правим дизайн» (CONFIRMED владельцем
2026-12-15). Первый кирпич после пилота — **mission-гейт на реальных
change-волнах** (CONFIRMED владельцем 2026-12-15, `retro.md` §10):
`runner mission v1` доказан только на disposable-фикстуре DR2
(`.context/pilot-prune-2026-12-14/drills-dr2.md`) — в `/tmp`-копии с
минимальным `deus.json` `checks: {"ok":"true"}` и тривиальной задачей. На реальных
change-волнах пилота (W3, I1–I9) гейт не применялся: субъектом был оркестратор,
а не deus (`adr.md:20`, `retro.md:17,132`).

Это единственный load-bearing кирпич, который пилот сознательно не доказал на
реальном процессе (`retro.md:132`): пока гейт доказан только на DR2, процесс
пилота остаётся ручным runbook'ом поверх deus, а не процессом deus. Без
закрытия этого кирпича нельзя честно заявлять, что раннер реально держит
неодобренную миссию, блокирует первый change при непроверенном load-bearing
допущении и пинит модель на каждой сессии на настоящем проекте/изменении.

## 2. Пользователи и сценарии

Акторы: **владелец** (утверждает SPEC и миссию; отдельное действие — флаг
раннера `--approve-mission` при resume), **оператор прогона** (ведёт живой
прогон в целевом клоне и собирает evidence), **раннер V2** (mission-гейт,
планировщик, шаги, gate, apply), **агенты** планировщика/analyze/change (решение владельца 2026-12-18:
`opencode-go/subq-savant-1.4-free#max` на планировщик/read-only и
`opencode-go/beam-contributor#max` на change, всё на `#max`; §9.1).

- **S1 (основной — одобрение, блокер, разблокировка, реальный change).**
  Оператор клонирует реальный проект `satella2` в рабочую копию вне `/tmp`,
  кладёт до старта `deus.json` с реальными `checks` (pytest по
  `tests/test_config.py` + `tests/test_index_completeness.py`) и миссию с
  load-bearing допущением `unverified`. Запуск `auto` с `--mission` без
  approval → `waiting`, exit 2, ни одной сессии. Resume с
  `--approve-mission` → `contractVersion: 1`, approval-файл, планировщик и
  read-only analyze-шаг идут, но первый change-шаг блокируется
  `load_bearing + unverified` → `waiting`, exit 2 без change-сессии. Оператор
  переводит допущение в `verified` с evidence из analyze-шага и реального кода,
  делает resume с `--approve-mission` → `contractVersion: 2`, change-шаги
  реально запускаются, правят код, проходят gate (`checks`) и завершают
  волну; на каждой сессии (планировщик + все шаги) запинен `--model`
  соответствующего вызова (`opencode-go/subq-savant-1.4-free#max` для
  планировщика/read-only, `opencode-go/beam-contributor#max` для change).
- **S2 (пустой/повторный запуск).** Повторный resume после успешного прогона
  идемпотентно ничего не переделывает (все шаги `succeeded`, apply уже
  выполнен); повторный `--approve-mission` без изменения тела не поднимает
  версию. Реальный код без секции `external_workers` работает как раньше —
  change не ломает существующие тесты.
- **S3 (ошибка/деградация).** Если реальная волна вскрывает баг mission-гейта
  V2 (например, потеря/неверная запись модели сессии, неверная версия
  approval, блокер не срабатывает или срабатывает не на том шаге) — чиним
  причину в V2 с unit-тестом на fake executor (V1 не трогаем), обновляем
  инварианты/доки и прогоняем заново. Если недоступна бесплатная модель или
  сервис — стоп, доклад факта, платный прогон не запускается без разрешения.
  Если planner не даёт в плане read-only шаг до первого change — перезапуск
  свежего прогона с уточнённой задачей (без изменения гейта).

## 3. Текущее поведение

Проверено по коду и докам (2026-12-18):

- Mission contract v1 действует **только в auto-пайплайне**:
  `--mission <path>` / `deus.json.mission`; `--approve-mission` только вместе с
  `--resume` (`src/v2/cli.ts:2987-2991`); не-auto режимы (включая team/board)
  отклоняют `--mission` до сессии (`invariants/pipelines.md` C12, правило 4).
  Поэтому `--board-model` (флаг `--board-task add` team-пути) в миссионной
  волне неприменим; пин для auto — `--model`.
- Свежий auto-запуск с неодобренным телом сохраняет привязку
  `contractVersion: 0` и хеш байтов, уходит в `waiting` до планировщика,
  exit 2 (`src/v2/pipeline.ts:565-589`; `src/v2/cli.ts:1151-1153`).
- `--resume --approve-mission` пишет `mission.approval.json` рядом с телом
  (первое одобрение — `contractVersion: 1`, изменённое тело — ровно `+1`),
  согласует привязку и продолжает (`src/v2/mission.ts:751-812`,
  `src/v2/pipeline.ts:561-627`).
- `load_bearing: true` + `status: "unverified"` блокирует первый change-шаг
  (`mode === "change"` или write-шаг) с `waiting`/exit 2 и сообщением
  `mission gate: load-bearing assumptions unverified: ... (checkpoint
  before_first_change)`; analyze-шаги и планировщик идут
  (`src/v2/pipeline.ts:900-912`).
- `--model` — явный пин на весь прогон: приоритет `--model` выше
  `stepModels`/профиля/фронтматтера (`src/v2/docs/config.md`); планировщик
  получает тот же пин через `modelFor`; `StepExecution.model` пишется в
  `run.json`/артефакт шага (`src/v2/executor.ts:411-430`,
  `src/v2/pipeline.ts:537`, `src/v2/types.ts:87-90,151-153`).
- На этой машине 2026-12-18 пилотная модель
  `opencode-go/muse-ember-1.1-free` **отсутствует** в live-списке
  (`opencode models`); `--smoke --model opencode-go/muse-ember-1.1-free` —
  exit 1 (`Model unavailable`). Бесплатный аналог `opencode/muse-ember-1.1-free`
  — `--smoke` exit 0 (`smoke: ok`, cost unknown). Решением владельца 2026-12-18
  выбраны `opencode-go/subq-savant-1.4-free#max` и
  `opencode-go/beam-contributor#max` — оба `--smoke` exit 0 (`smoke: ok`, cost
  unknown); `#xhigh` у `subq-savant-1.4-free` отклоняется (`Variant
  unavailable`), `#xhigh` у `beam-contributor` принимается — берём `#max`
  («всё на максимальном эффорте»). Платный прогон не требуется.
- DR2 доказал гейт только на disposable-фикстуре с `checks: ok=true` и
  тривиальной задачей; на реальном проекте с реальными `checks`, реальным
  diff и реальными тестами прогон не выполнялся (`retro.md:132`,
  `drills-dr2.md`).
- В рабочем дереве deus лежат незакоммиченные доки от 2026-12-18 (drift-fix:
  `BACKLOG.md`, `INDEX.md`, `PILOT-LONG-HORIZON.md`, `DESIGN-BOARD-IDEAS.md`,
  `knowledge/patterns.md`, `tasks/2026-12-14-pilot-prune/`) и untracked
  `RESEARCH-CONDUCTOR-OPENCODE.md` — не откатывать, в эту задачу не включать.

## 4. Целевое поведение

1. **Целевой проект и изменение (предложение в SPEC).** Реальный проект —
   `satella2` (Python, ~2972 теста в базовом прогоне, активный репозиторий,
   чистый git HEAD `169195f`), его рабочая копия вне `/tmp`:
   `/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`
   (клон + локальная `.venv`, `deus.json` с checks до старта). Реальное
   изменение — **карточка 2 плана 32** (`plans/32-opencode-bridge-plan.md:468-525`,
   SPEC `plans/31-opencode-external-executor.md`): поддержка
   `external_workers` в `satella/config.py` (`ExternalWorkerSpec`,
   нормализация имён, валидатор пересечений с `subagents` ∪
   `BUILTIN_AGENT_NAMES`, поле `AppConfig.external_workers`), пример в
   `config.example.yaml`, тесты загрузки через `load_config` в
   `tests/test_config.py`. Реальный gate — `pytest -q tests/test_config.py
   tests/test_index_completeness.py` из worktree через клонную `.venv`.
2. **Миссия.** Тело `.deus/missions/mission-satella-external-workers-2026-12-18/mission.json`
   в целевом клоне (строгая схема `schemaVersion: 1`, `src/v2/mission.ts`),
   один load-bearing допуск `S1` (`status: "unverified"` на старте, затем
   `verified` + evidence после analyze-шага), acceptance A1–A4, workspace
   `allow`: `satella/config.py`, `config.example.yaml`, `tests/test_config.py`.
   Mission id — `mission-satella-external-workers-2026-12-18`.
3. **Пин модели.** Каждый вызов раннера (старт, каждый resume) передаёт явный
   `--model`; решение владельца 2026-12-18 — `subq savant + beam contributor
   в opencode-go, все на максимальном эффорте`: планировщик и read-only шаги
   (неодобренный старт и approve v1) — `opencode-go/subq-savant-1.4-free#max`,
   change-шаги (approve v2) — `opencode-go/beam-contributor#max`. Каждая
   сессия получает модель из явного флага своего вызова; в `run.json` это
   видно по `planner.model` и `steps[].model` (и `model` на момент
   соответствующего вызова/лога).
4. **Evidence по четырём пунктам кирпича:**
   1. неодобренная миссия → `waiting`/exit 2 без единой сессии;
   2. resume с `--approve-mission` → `contractVersion ≥ 1`;
   3. `load_bearing + unverified` блокирует именно первый change-шаг
      (read-only шаги идут);
   4. на каждой сессии запинен `--model` (auto/team-оговорка: mission v1
      auto-only, поэтому `--board-model` в этой волне не применим — фиксируем
      явно в evidence, а не выдаём за проверенный).
5. **Реальный результат волны:** change-шаги реально меняют код целевого
   клона, gate (реальные pytest checks) зелёный, прогон завершается
   `succeeded` с применённым diff (ветка/merge в клоне); diff сохранён в
   evidence. Если волна вскрывает баг гейта — он исправлен в V2 по корневой
   причине, с unit-тестом на fake executor, обновлением инвариантов/доков и
   перепрогоном.
6. **Артефакты задачи:** SPEC/PLAN в корне deus; evidence в
   `.context/mission-gate-real-waves-2026-12-18/`; по завершении архив
   `tasks/2026-12-18-mission-gate-real-waves/` (`STATUS.md`, SPEC, PLAN,
   отчёты), обновлены `INDEX.md` и `BACKLOG.md`, docs delta проверен.

## 5. Non-goals

- Не добавлять миссию в team/board/stack и не менять семантику mission v1 без
  доказанного бага; `--board-model` для auto не вводится.
- Не запускать платные модели и не менять тариф; только разрешённые владельцем
  `opencode-go/subq-savant-1.4-free#max` и `opencode-go/beam-contributor#max`.
- Не реализовывать остальные карточки плана 32 (адаптер процесса OpenCode,
  маршрутизация, деплой, docs плана 32) — только карточка 2 как реальный
  change.
- Не трогать исходный репозиторий `satella2` — все прогоны и правки только в
  копии; не трогать его production-данные/секреты.
- Не откатывать и не коммитить незакоммиченные чужие доки deus от 2026-12-18
  без отдельного разрешения; `RESEARCH-CONDUCTOR-OPENCODE.md` вне задачи.
- Не развивать V1 (заморожен); не менять `src/` legacy.
- Не делать disposable-фикстуру в `/tmp` вместо реального проекта; не
  подменять `checks` тривиальной командой `ok=true`.
- Не считать «доказанным» то, что не подтверждено артефактами/выводом
  (статусы `ПОДТВЕРЖДЕНО`/`ГИПОТЕЗА`/`ОПРОВЕРГНУТО`).

## 6. Ограничения и границы

- Раннер — только V2 (`src/v2/`); `npm test` и `npm run typecheck` в deus
  зелёные после любых правок; логика раннера проверяется unit-тестами с fake
  executor (live smoke её не заменяет).
- Модель: `opencode-go/subq-savant-1.4-free#max` (планировщик/read-only) и
  `opencode-go/beam-contributor#max` (change), обе free-tier `cost unknown`
  (smoke exit 0). Смена модели допустима только на resume v2 через явный
  `--model`; каждая сессия пинится флагом своего вызова. В целевом `deus.json`
  **нет** `maxCost`, иначе unknown-cost остановит прогон; стоп — по
  времени/ручному контролю оператора.
- В целевом клоне до старта обязателен `deus.json` с реальными `checks`
  (иначе gate молча отключается — `knowledge/patterns.md`, урок 2026-12-15).
- V1 не изменять: `git diff -- src/` не должен затрагивать legacy-пути.
- Секреты не попадают в промпты, логи и evidence; `.env*`, `*.pem`, `*.key`,
  `.git`, `.deus/board.db` — protected surfaces.
- Одобрение миссии — действие человека: `mission.approval.json` пишет только
  раннер по `--resume --approve-mission`; подтверждение этого SPEC — отдельный
  governance-гейт. Коммиты в deus и целевом клоне — только по явному
  разрешению пользователя (спросить до первого коммита).
- Бюджет: одна реальная auto-волна (один runId, две одобренные версии
  контракта), бесплатная модель; timeout шага — проектный (900 с), без
  бесконечных ретраев.

## 7. Данные и состояние

### Design brief

Состояние миссии (существующее в v1, не переписывается; проверяется живым
прогоном): `unapproved` → `approved v1` (resume+флаг) → `blocked-change`
(load-bearing `unverified` на первом change) → `approved v2` (тело изменено:
`verified` + evidence; resume+флаг) → `attached` → прогон `succeeded`.
Запрещённые состояния: `attached` без approval-файла; исполнение change-сессии
при outstanding load-bearing `unverified`; версия approval/привязки, не
совпадающая с хешем байтов тела.

| Шаг | Команда/событие | Ожидаемые артефакты |
|---|---|---|
| 0. Подготовка | клон satella2 в `work/...`; `deus.json` с checks; `mission.json` (S1 unverified); baseline checked | clone `HEAD`, `deus.json`, `mission.json` (sha256), baseline pytest |
| 1. Неодобренный старт | `auto --mission ... --model ... "<задача>"` | `runId`, exit 2, `run.json` (`waiting`, v0, planner null, steps []), лог |
| 2. Approve v1 | `--resume <runId> --approve-mission` (тот же `--model`) | `mission.approval.json` v1, `run.json` (`contractVersion: 1`; planner и read-only шаг(и) succeeded; первый change не стартовал; `waiting`, exit 2) |
| 3. Правка S1 | `mission.json`: S1 `verified` + evidence (`file:line`) | новый sha256 тела; approval v1 устарел |
| 4. Approve v2 + change | `--resume <runId> --approve-mission --model ...` | approval v2, `contractVersion: 2`; change-шаги получили сессии, gate зелёный, diff/repo checks, `succeeded`, apply |
| 5. Сбор evidence | копии `run.json`, логов, sidecar'ов, diff, аудит моделей | `.context/mission-gate-real-waves-2026-12-18/` |
| 6. Закрытие | архив `tasks/2026-12-18-mission-gate-real-waves/`, `STATUS.md`, INDEX/BACKLOG | финальные проверки deus зелёные |

Источники истины: тело миссии (цель), `mission.approval.json` (факт одобрения
версии), `run.json` (привязка + факт прогона/сессий/моделей), логи CLI (порядок
событий), git-состояние целевого клона (реальный diff).

## 8. Критерии приёмки

### Пункт 1 — неодобренная миссия без сессий

- [ ] Свежий auto-запуск в целевом клоне с `--mission` без approval:
  exit code `2`; `run.json.status == "waiting"`; `mission.contractVersion == 0`;
  `planner` отсутствует; `steps == []`; в `run.json` нет ни одного `sessionID`;
  в логе нет `[planner]` и ни одной step-строки; `mission.approval.json`
  отсутствует.
- [ ] Дополнительно: в live-списке сессий OpenCode нет сессии с заголовком
  `[deus-v2] <runId>` (0 совпадений) — или явно зафиксировано ограничение
  проверки, если API не даёт list.

### Пункт 2 — resume с `--approve-mission`

- [ ] Файл `mission.approval.json` создан раннером: `schemaVersion: 1`,
  `contractVersion: 1`, `hash == sha256(байты mission.json)`, `approvedAt`
  валиден; `run.json.mission` согласован (`contractVersion: 1`, тот же хеш,
  id).
- [ ] После resume планировщик реально стартовал (лог `[planner] attempt 1`,
  `planner.sessionID`, `planner.model` в `run.json`).

### Пункт 3 — блокер именно первого change-шага

- [ ] После approve v1 при `S1: load_bearing=true, unverified`: план
  планировщика содержит read-only (analyze) шаг до первого change; этот
  analyze-шаг succeeded с `sessionID`; затем прогон остановился на первом
  change-шаге: `status: waiting`, exit `2`, `error` содержит
  `mission gate: load-bearing assumptions unverified: S1 (checkpoint before_first_change)`;
  записи/сессии change-шага в `run.json` нет, step-start строки для него в
  логе нет.
- [ ] Resume с `--approve-mission` без правки тела — тот же `waiting`/exit 2
  (флаг сам блокер не снимает).
- [ ] После правки S1 на `verified` + evidence в теле: resume с
  `--approve-mission` поднимает `contractVersion` до `2`, переписывает
  approval; первый change-шаг получает сессию (`sessionID`, `model`), реально
  меняет файлы; gate (`checks`) зелёный; итог прогона `succeeded`, diff
  применён в клоне (ветка/merge).

### Пункт 4 — пин модели на каждой сессии

- [ ] Каждый вызов CLI/резюме содержит явный `--model` (`#max`): старт и
  approve v1 — `opencode-go/subq-savant-1.4-free#max`; approve v2 —
  `opencode-go/beam-contributor#max`. `run.json.planner.model` и
  `steps[].model` analyze-шагов равны `opencode-go/subq-savant-1.4-free#max`;
  `steps[].model` change-шагов (и следующих за ними шагов той же параллели
  вызовов) равны `opencode-go/beam-contributor#max`; `run.json.model` на
  каждом снимке равен модели этого вызова.
- [ ] Аудит кросс-проверки: все `sessionID` из `run.json` принадлежат
  сессиям OpenCode с моделью `subq-savant-1.4-free` (или
  `beam-contributor` для change-шагов) и ожидаемым `agent`; ни одной сессии
  без запиненной модели.
- [ ] Явно зафиксировано: `--board-model` в миссионной волне не применяется,
  т.к. mission v1 — только auto (C12), а team-путь отклоняет `--mission`;
  это ограничение evidence, а не замалчивание.

### Реальное изменение и регрессии

- [ ] Diff целевого клона содержит реализацию `external_workers` в
  `satella/config.py`, тесты в `tests/test_config.py`, пример в
  `config.example.yaml`; `pytest -q tests/test_config.py
  tests/test_index_completeness.py` зелёный; существующее поведение без
  секции `external_workers` не сломано.
- [ ] `npm test` и `npm run typecheck` в deus зелёные; V1-файлы не изменены.
- [ ] Если вскрыт баг V2 — исправлена причина, есть unit-тест с fake executor,
  обновлены `invariants/pipelines.md`/`SYSTEM_INVARIANTS.md`/доки при
  необходимости; evidence перепрогона.

### Документация и закрытие

- [ ] Evidence в `.context/mission-gate-real-waves-2026-12-18/`: `evidence.md`
  с матрицей «пункт → артефакт → цитата/строка», копии `run.json` на ключевых
  состояниях, логи, approval sidecar'ы и hash'и, diff, вывод pytest.
- [ ] Задача архивирована в `tasks/2026-12-18-mission-gate-real-waves/`
  (`STATUS.md`, `SPEC.md`, `PLAN.md`, отчёты); `INDEX.md` и `BACKLOG.md`
  обновлены; docs delta проверен (`doc-builder`/`doc-auditor` по правилам).

## 9. Риски и открытые вопросы

1. **Планировщик может не дать analyze-шаг до первого change.** Задача в
   CLI-промпте явно просит начать с read-only изучения; если план всё равно
   change-first — прогон помечается superseded и волна (фазы 1–3) повторяется
   с нуля на новом runId и уточнённой задачей (бесплатная модель), evidence
   старого runId сохраняется; факт фиксируется в evidence. Не подгонять гейт
   под план.
2. **Бесплатная модель может не справиться с изменением или вернуть
   невалидный план.** Планировщик делает до 2 попыток, change-шаг — до 2
   попыток gate. Если gate работает, но модель не доводит реальный change —
   фиксируем честно, пробуем упростить формулировку шага (не ослабляя
   проверку) в пределах волны; при повторном провале — стоп и доклад
   пользователю (без платного fallback).
3. **Venv/импорт в worktree.** Проверено на пробе: из клонной/рабочей копии
   `satella` импортируется из worktree, targeted pytest — 28 passed. Если в
   реальном прогоне импорт уйдёт в оригинал — поправить checks (например,
   `PYTHONPATH=$PWD`), зафиксировать и перепроверить.
4. **Неуникальный `SATELLA_HOME`.** Checks задают изолированный
   `SATELLA_HOME=/tmp/mission-gate-satella-home`; production-данные не
   трогаются (правило satella2 AGENTS.md).
5. **Модель сменилась.** `opencode-go/muse-ember-1.1-free` отсутствует в
   live-списке 2026-12-18; решением владельца используются
   `opencode-go/subq-savant-1.4-free#max` и `opencode-go/beam-contributor#max`
   (оба smoke ok, cost unknown; `#xhigh` у subq отклоняется, поэтому `#max`).
   Смена модели между resume — явным `--model`, не скрытая подмена. Если
   модель исчезнет/перестанет отвечать — стоп, доклад, не уходить на платную
   молча.
6. **Коммиты.** Прогон deus в клоне создаёт ветку/коммиты и (по умолчанию)
   мержит в main клона; артефакты в deus требуют коммита по правилам
   репозитория. Пользователь разрешил 2026-12-18 и коммиты/мерж в целевом
   клоне, и коммит артефактов задачи в deus; чужие незакоммиченные доки не
   смешивать.
7. **Approval-версии.** Правка тела S1 меняет sha256; approval v1 становится
   недействителен до resume с `--approve-mission`; ожидаем `contractVersion: 2`.
   Если версия/хеш не совпали — считать это багом V2 и чинить с тестом.
8. **«Настоящесть» изменения.** Карточка 2 — механическая, из подтверждённого
   владельцем плана 31/32 satella2; альтернатива — большая фича в deus, но она
   смешивает проверку гейта с разработкой раннера и имеет чужое грязное
   дерево. Выбран satella2 как реальный проект с реальными тестами и
   ограниченным диффом.

Открытые вопросы к подтверждению пользователя закрыты 2026-12-18 — см. §9.1.

### 9.1 Resolutions подтверждения (2026-12-18)

Пользователь подтвердил SPEC и ответил на пакет из трёх вопросов:

1. **SPEC и цель:** «Да, подтверждаю SPEC» — статус переведён в
   `active — confirmed`; целевой проект — рабочая копия satella2, изменение —
   карточка 2 плана 32, один auto-run v0→v1 (блокер S1)→v2 (change), evidence
   в `.context/mission-gate-real-waves-2026-12-18/`.
2. **Коммиты:** «Да: клон и deus» — разрешены коммиты/мерж раннера в целевом
   клоне и коммит артефактов этой задачи в deus по завершении; чужие
   незакоммиченные доки от 2026-12-18 и `RESEARCH-CONDUCTOR-OPENCODE.md` не
   смешиваются.
3. **Модель:** дословно «subq savant + beam contributor в opencode-go. все на
   максимальном эффорте» — вместо `opencode/muse-ember-1.1-free` используются
   `opencode-go/subq-savant-1.4-free#max` (планировщик и read-only шаги) и
   `opencode-go/beam-contributor#max` (change-шаги), обе на `#max`; платный
   прогон не нужен. Переключение модели — только явным `--model` на resume v2.

Следствие для evidence (пункт 4): «пин на каждой сессии» проверяется как
`model` соответствующего вызова/шага в `run.json` + сверка `sessionID` с
моделью в БД OpenCode; два разрешённых пина не смешиваются в одной сессии.

## 10. Решения и альтернативы

- **Целевой проект — копия `satella2`, изменение — карточка 2 плана 32.**
  Рассмотрены: (1) deus сам — смешивает доказательство гейта с правкой самого
  раннера, а рабочее дерево содержит чужие незакоммиченные доки; (2) другой
  проект (`smart-context-retrieving` — грязное дерево и битая локальная
  сборка; `MULTIAGENT-SYSTEM` — грязное дерево; фронтенд-проекты — без
  надёжных тестов); (3) disposable `/tmp` — повторяет пробел DR2 и запрещён
  условием задачи. Satella2: чистый HEAD, реальные pytest-тесты (targeted
  28 passed в worktree), ограниченная механика из подтверждённого плана.
- **Один runId на всю волну** (а не три отдельных прогона) — чтобы проверить
  переходы `v0 → v1 → blocked → v2 → succeeded` на живом resume и сохранить
  одну историю `run.json`; цена — блокер должен случиться после analyze-шага,
  что контролируется формулировкой задачи. Исключение — план change-first без
  ведущего analyze (см. §9 риск 1): прогон superseded, волна повторяется с
  новым runId.
- **Пин модели — явный `--model` на каждом вызове** (включая resume), а не
  только через `deus.json`/фронтматтер: `--model` имеет высший приоритет;
  в CLI-флаге `modelExplicit` — явный выбор (в auto-пайплайне он пока не
  пишется в `run.json` — кандидат на баг C6 PLAN, проверяется живым логом;
  при resume без флага модель держится fallback'ом `state.model`). Поэтому
  каждый наш вызов передаёт `--model` явно. `--board-model` не применим к auto
  и не подменяется. По выбору владельца (2026-12-18) — два пина `#max` по
  фазам: `subq-savant-1.4-free` для планировщика/read-only, `beam-contributor`
  для change; вместо отклонённого варианта `opencode/muse-ember-1.1-free`.
- **Одобрение v1 → правка S1 → одобрение v2** — штатный протокол «флаг сам
  блокер не снимает, человек правит статус+evidence и переодобряет»; проверяет
  и блокер, и инкремент версии, и сброс approval на изменённом теле.
- **`maxCost` в целевом `deus.json` не задаём** — бесплатная модель отдаёт
  cost unknown; cap превратил бы прогон в `failed` до первой сессии.
- **Статус SPEC — `draft` до подтверждения пользователя**; от него отделён
  runner-флаг `--approve-mission`, который выполняется оператором после
  подтверждения (по образцу пилота: governance-подпись ≠ runner approval).
