# PLAN: Mission-гейт на реальных change-волнах

> Task: 2026-12-18-mission-gate-real-waves
> Status: active — ожидает plan-review
> SPEC: [SPEC.md](SPEC.md) (active — confirmed 2026-12-18)

## Architecture (ARCH-1)

- **Fit:** раннер V2 auto (`src/v2/pipeline.ts`, `src/v2/cli.ts`,
  `src/v2/mission.ts`); mission-механика переиспользуется как есть; живые
  прогоны идут в копию `satella2` вне deus, проверки целевого клона — его
  реальные pytest (`tests/test_config.py`, `tests/test_index_completeness.py`).
  Новых модулей/циклов/зависимостей нет; фикс (если понадобится) локализуется
  в существующих точках mission/auto.
- **Границы и контракт:** контракт миссии v1 (`schemaVersion: 1`, C12) не
  меняется, кроме доказанного бага; seam для проверки — существующие unit-тесты
  `src/__tests__/v2/{mission,pipeline,cli-mission}.test.ts` с fake executor и
  живые артефакты `run.json`/лог/БД OpenCode. Новый слой не вводится.
- **Состояние и инварианты:** `unapproved v0 → approved v1 → blocked
  before_first_change (S1 unverified) → approved v2 (тело изменено) → attached →
  succeeded`; writer — только раннер (`run.json`, `mission.approval.json`);
  source of truth — байты `mission.json` + sha256, `run.json.mission`, логи.
  Правила C12 сохраняются; если баг — проверяется тестом.
- **Развитие:** следующее изменение в этой области — team/board-миссия или
  автоматизация approve (вне скоупа); точка расширения — существующий гейт в
  `pipeline.ts`, без «на будущее» абстракций.
- **Revisit:** если миссия начнёт охватывать team/stack, изменится схема
  approval или понадобится перепланирование при смене тела (оговорка (а) v1).
- **Бюджет и проверки:** `npm test`, `npm run typecheck` в deus; live-волна —
  один runId, бесплатные модели `#max`, проектный timeout шага 900 с; evidence
  — `.context/mission-gate-real-waves-2026-12-18/`.
- **Docs/ADR delta:** при чистом прохождении архитектурные факты не меняются
  (доки гейта не трогаем; обновляем `INDEX.md`/`BACKLOG.md`/STATUS). При фиксе
  бага — обновить `invariants/pipelines.md` (C12), `SYSTEM_INVARIANTS.md` при
  изменении списка правил, `src/v2/docs/pipelines.md` (раздел миссии),
  `knowledge/bugs.md` (симптом→причина→фикс).

## Канон путей, моделей и команд

- `REPO=/mnt/disk-e/vibecoding/Project-Systems/deus`
- `SRC=/mnt/disk-e/vibecoding/Project-Systems/satella2` (HEAD `169195f`;
  origin не трогаем)
- `TARGET=/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2`
  (клон + скопированная `.venv`, вне `/tmp`, переживает задачу)
- `EVID=$REPO/.context/mission-gate-real-waves-2026-12-18`
- `MISSION=.deus/missions/mission-satella-external-workers-2026-12-18/mission.json`
  (в `TARGET`, id `mission-satella-external-workers-2026-12-18`)
- `CHECK_CMD=SATELLA_HOME=/tmp/mission-gate-satella-home $TARGET/.venv/bin/python -m pytest -q tests/test_config.py tests/test_index_completeness.py`
- `deus.json` в `TARGET`: только `checks` (`pytest-config` = `CHECK_CMD`), **без**
  `maxCost` (иначе unknown cost остановит прогон). Коммитится setup-коммитом в
  клоне (разрешение пользователя 2026-12-18 получено).
- Пины моделей на каждый вызов (`--model`, `#max`):
  - неодобренный старт и approve v1 (планировщик + read-only analyze):
    `opencode-go/subq-savant-1.4-free#max`;
  - approve v2 (change-шаги и следующие шаги той же параллели вызовов):
    `opencode-go/beam-contributor#max`.
- Задача CLI (в кавычках, одна и та же для всех вызовов; `{...}` не
  подставлять):

  > В репозитории satella2 (текущий worktree) реализуй карточку 2 «конфиг внешних воркеров». Сначала отдельным read-only (analyze) шагом изучи в satella/config.py, как устроены SubagentSpec, нормализация ключей subagents и валидаторы AppConfig/load_config, а также как tests/test_config.py грузит конфиг через load_config; зафиксируй факты с номерами строк. Затем change-шагами: (1) добавь рядом с SubagentSpec модель ExternalWorkerSpec (BaseModel, extra='forbid', frozen=True) с полями: agent: str | None = None (validator: strip, непустой, без пробелов/control-символов; None допустим — адаптер берёт имя ключа), model: str = 'opencode-go/muse-ember-1.1-free#xhigh', workdir: str = '/root' (validator: абсолютный путь), timeout_seconds: float = 3600 (gt=0, le=86400), binary: str = 'opencode' (непустой, без пробелов), description: str | None = None (≤200, пустая строка → None, как у SubagentSpec); (2) нормализуй ключи external_workers по тем же правилам, что subagents (паттерн имени, quoted strings, дубли после нормализации), не меняя поведение subagents; (3) добавь в AppConfig поле external_workers: dict[str, ExternalWorkerSpec] = Field(default_factory=dict) рядом с subagents и validator, запрещающий пересечение имён с subagents и BUILTIN_AGENT_NAMES (ValueError с понятным сообщением); (4) в config.example.yaml добавь закомментированный пример двух воркеров (orchestrator, postwriter) после секции subagents/tasks с комментарием «нужен рестарт»; (5) добавь тесты в tests/test_config.py по образцу _load_subagents: загрузка именно из файла через load_config (валидный файл → значения и дефолты в config.external_workers; неизвестный ключ внутри воркера → ошибка загрузки; имя совпало с subagents или built-in → ошибка; относительный workdir → ошибка; имя с пробелом → ошибка). Не меняй subagents и поведение без секции external_workers. После change-шагов раннер сам запустит checks (pytest tests/test_config.py tests/test_index_completeness.py).

- Запуск CLI из `REPO`:
  `node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto --mission "$MISSION" --model '<model>' "<задача>" [--resume <runId> --approve-mission]`.

## Карточки

### C1 — Подготовка целевого клона, deus.json и миссии v1

- `Type: mechanical`
- `Files:` `$TARGET/**` (клон), `$TARGET/deus.json`,
  `$TARGET/.deus/.gitignore`, `$TARGET/.deus/missions/mission-satella-external-workers-2026-12-18/mission.json`,
  `EVID/baseline-preflight.txt`, `EVID/mission-v1.json`, `EVID/mission-v1.sha256`,
  `EVID/mission-draft.json`, `EVID/prep.md`

#### 1. Зачем?

Нужна реальная (не `/tmp`-disposable) рабочая копия проекта с реальными
`checks` до старта — иначе gate молча отключится (`knowledge/patterns.md`,
2026-12-15), и миссия, которая докажет четыре пункта кирпича.

#### 2. Что?

`TARGET` — чистый клон `satella2` с setup-коммитом `deus.json`; `.venv`
скопирована и работает из worktree; `MISSION` v1 валидна строгой схемой,
S1 `load_bearing: true`, `status: "unverified"`, `evidence: null`; approval
отсутствует; baseline pytest зелёный. `SRC` не изменён.

#### 3. Как?

1. `mkdir -p /mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18` и
   `git clone "$SRC" "$TARGET"`; `cp -a "$SRC/.venv" "$TARGET/.venv"`.
2. Записать `TARGET/deus.json` с `checks.pytest-config = CHECK_CMD` (без
   `model`, `maxCost`, `mission`). Проверить `git check-ignore` для `.venv/`.
3. `TARGET/.deus/.gitignore` = `*` (раннер тоже пишет такой), создать
   `MISSION` из валидированного черновика `EVID/mission-draft.json` (уже
   прошёл `loadMissionContract` 2026-12-18, sha256 `a8e0e7fa…981`; после
   копирования в `TARGET` — `EVID/mission-v1.json` + sha256). Содержание
   миссии (чтобы `acceptance.md`/S1 не были произвольными):
   - id `mission-satella-external-workers-2026-12-18`; goal — добавить в
     satella2 поддержку `external_workers` (`ExternalWorkerSpec`,
     нормализация имён, пересечения с `subagents`/`BUILTIN_AGENT_NAMES`,
     пример и тесты); non_goals — остальные карточки плана 32, изменение
     поведения `subagents`, поломка сервиса без секции, `config.yaml` и
     секреты; инварианты — поведение `subagents`/загрузки не меняется,
     неизвестный ключ и пересечение имён — ошибка загрузки, без секции всё
     как раньше.
   - acceptance: **A1** `pytest -q tests/test_config.py
     tests/test_index_completeness.py` → exit 0; **A2** загрузка валидного
     `external_workers` через `load_config` → значения и дефолты
     `ExternalWorkerSpec` в `config.external_workers`; **A3** невалидные
     конфиги (неизвестный ключ внутри воркера, пересечение имени с
     `subagents`/built-in, относительный `workdir`, имя с пробелом) → ошибка
     загрузки; **A4** `config.example.yaml` — закомментированный пример двух
     воркеров (`orchestrator`, `postwriter`) после секции `subagents/tasks` с
     комментарием «нужен рестарт».
   - assumptions: один **S1** `load_bearing: true`, `status: "unverified"`,
     `evidence: null`: «В satella/config.py SubagentSpec, нормализация ключей
     subagents и валидаторы AppConfig/load_config позволяют добавить
     external_workers тем же паттерном, не меняя поведение subagents».
   - budgets `max_cost_usd: 1.0, max_hours: 2, max_attempts_per_task: 2,
     max_tasks: 4, max_waves: 1` — **декларативны** (C12: mission `budgets`
     рантайм-стопов не дают; `grep -n "budgets" src/v2/pipeline.ts
     src/v2/planner.ts` — только промпт планировщика; unknown-cost-модели
     прогон не остановят); `checkpoints: ["before_first_change"]`;
     workspace allow `satella/config.py`, `config.example.yaml`,
     `tests/test_config.py`, deny `config.yaml`, `.git/**`; protected
     surfaces `.git`, `.deus/board.db`, `.env*`, `*.pem`, `*.key`.
4. Валидировать тело через `loadMissionContract` из `src/v2/mission.ts`
   (tsx-скрипт, без сессий/сервиса), напечатать sha256.
5. Проверить `.venv` из временного git worktree клона (как в пробе):
   `SATELLA_HOME=... "$TARGET/.venv/bin/python" -m pytest -q tests/test_config.py
   tests/test_index_completeness.py` → 28 passed; удалить временный worktree.
6. Закоммитить только `deus.json` setup-коммитом в `TARGET`
   (`chore(deus): add mission-wave checks`), зафиксировать HEAD.
7. Прогнать `CHECK_CMD` из `TARGET` (baseline) → сохранить вывод в
   `EVID/baseline-preflight.txt`; сохранить копию `MISSION` и sha256.

#### 4. Альтернативы

- `.venv` не копировать, а использовать абсолютный путь к `.venv` `SRC` —
  отвергнуто: клон становится зависим от живого `SRC` (и его editable-install);
  копия самодостаточна.
- `deus.json` не коммитить (untracked) — отвергнуто: worktree от HEAD его не
  увидит, чистый setup-коммит в клоне прозрачнее.
- `maxCost` в `deus.json` — отвергнуто: бесплатные модели дают cost unknown,
  cap превратит прогон в `failed` до первой сессии.

#### 5. Как проверить?

- `git -C "$TARGET" status --short` пуст (до первого запуска);
  `git -C "$SRC" status --short` — как до задачи (только его нативные untracked
  `plans/31`, `plans/32`).
- `CHECK_CMD` из `TARGET` → exit 0, `28 passed` (или точное число из вывода).
- Валидатор `loadMissionContract` вернул contract/hash; sha256 файла совпал с
  напечатанным; `ls "$TARGET/.deus/missions/.../mission.approval.json"` → нет.

### C2 — Фаза 1: неодобренная миссия → waiting/exit 2 без сессий

- `Type: exploratory`
- `Files:` `EVID/phase1.log`, `EVID/phase1.exit`, `EVID/run-phase1.json`,
  `EVID/sessions-phase1.txt`, `EVID/db-schema.txt`, `EVID/phase1.md`

#### 1. Зачем?

Пункт 1 кирпича: гейт удерживает неодобренную миссию до первого вызова модели;
это же — базовая линия доказательства, что «сессий нет» не голословно.

#### 2. Что?

Свежий auto-запуск в `TARGET` с `--mission` без approval завершается exit 2,
`run.json.status == "waiting"`, `mission.contractVersion == 0` (хеш текущих
байтов), `planner` отсутствует, `steps == []`, approval-файл не создан; в БД
OpenCode нет ни одной сессии с заголовком `[deus-v2] <runId>%`; в логе нет
`[planner]`/step-строк.

#### 3. Как?

1. Запуск (timeout 120 с, синхронно; гейт должен отработать мгновенно):
   `node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto --mission "$MISSION" --model 'opencode-go/subq-savant-1.4-free#max' "<задача>" > "$EVID/phase1.log" 2>&1; echo $? > "$EVID/phase1.exit"`.
2. Извлечь `runId` из лога, скопировать `run.json` в `EVID/run-phase1.json`.
3. Сразу (до любых resume) снять снимок сессий OpenCode. Схема уже
   подтверждена 2026-12-18: `sqlite3 ~/.local/share/opencode/opencode.db
   ".schema session_v2"` даёт `id,title,agent,model` (модель — JSON
   `{"id":...,"providerID":...,"variant":...}`), но перед запросом всё равно
   записать вывод `.tables`/`.schema session_v2` в `EVID/db-schema.txt`;
   читать **только read-only**:
   `sqlite3 "file:$HOME/.local/share/opencode/opencode.db?mode=ro" "SELECT id,title,agent,model FROM session_v2 WHERE title LIKE '[deus-v2] <runId>%';"`
   → пусто; сохранить `EVID/sessions-phase1.txt` с заголовком/временем/командой.
   Fallback, если таблица/колонки исчезнут: OpenCode CLI/API списка сессий,
   иначе явно зафиксированное ограничение (не выдавать `run.json`-проверку за
   серверную).
4. Зафиксировать `approval` отсутствует, `sha256sum "$TARGET/$MISSION"` совпал
   с `mission.hash` в `run.json`.
5. Если exit/статус не совпали — стоп, разбор (это баг гейта → C6), не
   продолжать волну до фикса.

#### 4. Альтернативы

- Проверять «0 сессий» только по `run.json` — отвергнуто: независимый
  серверный снимок `session_v2` закрывает возражение «сессия могла быть
  создана, но не записана».
- Судить по отсутствию `step`-артефактов — слабее: `run.json` + лог + БД.

#### 5. Как проверить?

- `phase1.exit == 2`; `jq` по `run-phase1.json`: `status=="waiting"`,
  `mission.contractVersion==0`, `.planner==null`, `.steps|length==0`,
  `[.steps[]?.sessionID]` пуст; `grep -c '^\[planner\]\|^\[[0-9]\+\] ' phase1.log` → 0.
- `sessions-phase1.txt` содержит `0` строк; `phase1.md` фиксирует время,
  команду, runId, хеш.

### C3 — Фаза 2: approve v1 → contractVersion 1; analyze идёт, первый change заблокирован

- `Type: exploratory`
- `Files:` `EVID/phase2.log`, `EVID/phase2.exit`, `EVID/run-phase2-approved.json`,
  `EVID/approval-v1.json`, `EVID/plan.json`, `EVID/sessions-phase2.txt`,
  `EVID/phase2-nochange.log`, `EVID/phase2-nochange.exit`,
  `EVID/run-phase2-nochange.json`, `EVID/phase2.md`

#### 1. Зачем?

Пункты 2 и 3: approve при resume аттачит контракт (`contractVersion ≥ 1`),
планировщик и read-only analyze-шаг реально получают сессии, а
`load_bearing + unverified` останавливает именно первый change-шаг; флаг
одобрения сам блокер не снимает.

#### 2. Что?

Resume с `--approve-mission` (модель `subq-savant-1.4-free#max`) пишет
`mission.approval.json` v1, `contractVersion: 1`, запускает планировщик
(сессия, модель), выполняет ведущие analyze-шаги (read-only, succeeded,
сессии/модель), затем на первом change-шаге уходит в `waiting`/exit 2 с
error `mission gate: load-bearing assumptions unverified: S1 (checkpoint
before_first_change)`; записи/сессии change-шага нет. Повторный resume с флагом
без правки тела — тот же `waiting`, без новых сессий.

#### 3. Как?

1. Запустить resume v1 в фоне с таймаутом, выведенным из худшего случая
   (планировщик до 2×900 с + analyze-шаги×900 с + запас): `timeout 7200 ...`
   `node --import tsx src/v2/cli.ts --cwd "$TARGET" --pipeline auto --mission "$MISSION" --model 'opencode-go/subq-savant-1.4-free#max' "<задача>" --resume <runId> --approve-mission > "$EVID/phase2.log" 2>&1; echo $? > "$EVID/phase2.exit"`.
   Дождаться завершения (планировщик + analyze до блокера; процесс должен
   выйти сам с exit 2). Exit 124 = сработал операторский `timeout`, это **не**
   вердикт гейта: снять `run.json`, проверить прогресс и продолжить
   `--resume <runId>` (тот же чек) или остановиться и доложить.
2. Проверить план (`run.json.plan`/`plan.json`): до первого `mode: "change"`
   есть хотя бы один `mode: "analyze"` шаг. Если план change-first без
   analyze — зафиксировать факт, не принимать за доказательство пункта 3:
   пометить прогон superseded в `phase2.md` и повторить волну с нуля (новый
   runId, фазы 1–3; evidence старого runId сохраняется с пометкой), с задачей,
   где read-only шаг ещё жёстче выделен (без правки гейта). Это единственное
   исключение из «один runId на волну» (SPEC §9 риск 1, §10).
3. Снять snapshots: `run-phase2-approved.json`, `approval-v1.json`,
   `plan.json`, `sessions-phase2.txt` (SQL по `<runId>`), лог.
4. Проверить, что у analyze-шагов есть `sessionID` и `model`, у первого
   change-шага нет ни записи в `steps`, ни step-start строки в логе; проверить
   БД: все сессии `<runId>` — планировщик + analyze-шаги, их `model`/`agent`
   соответствуют ожиданию (черновик аудита в `phase2.md`).
5. Отрицательная проверка «флаг без правки»: повторить тот же resume с
   `--approve-mission` (тело не менять), синхронно/с таймаутом 120 с; ожидать
   exit 2, `waiting`, отсутствие новых сессий в БД (снимок до/после) —
   сохранить `phase2-nochange.*`.

#### 4. Альтернативы

- Сразу править S1 в теле миссии, пропустив блокер, — отвергнуто: тогда
  пункт 3 не доказан.
- Проверять «только лог» — отвергнуто: нужны `run.json` + БД + лог.

#### 5. Как проверить?

- `phase2.exit == 2`; `run-phase2-approved.json`: `mission.contractVersion==1`,
  `status=="waiting"`, `.planner.sessionID` и `.planner.model ==
  "opencode-go/subq-savant-1.4-free#max"`, analyze-шаги `succeeded` с
  `sessionID`/тем же `model`; запись первого change-шага отсутствует;
  `.error` содержит `mission gate: load-bearing assumptions unverified: S1
  (checkpoint before_first_change)`.
- **Калибровка нулевых проверок:** тот же SQL по `<runId>` и тот же grep по
  `phase2.log` возвращают непустой список (планировщик + analyze-шаги);
  сохранить 1–2 фактические строки/title как эталон шаблона в `phase2.md` и
  `db-schema.txt` (иначе нулевой результат фазы 1 — не доказательство, а
  невалидный шаблон; зафиксировать ограничение явно).
- `approval-v1.json`: `schemaVersion:1`, `contractVersion:1`,
  `hash == sha256(mission.json)`; `run.json.mission` согласован.
- `phase2-nochange.exit == 2`, статус `waiting`, число сессий `<runId>` в БД
  не выросло.

### C4 — Фаза 3: S1 verified → approve v2 → реальный change и apply

- `Type: exploratory`
- `Files:` `EVID/mission-v2.json`, `EVID/mission-v2.sha256`,
  `EVID/phase3-precheck.log`, `EVID/phase3-precheck.exit`,
  `EVID/phase3.log`, `EVID/phase3.exit`, `EVID/run-phase3-final.json`,
  `EVID/approval-v2.json`, `EVID/sessions-phase3.txt`,
  `EVID/wave-diff.patch`, `EVID/target-log.txt`, `EVID/phase3.md`

#### 1. Зачем?

Пункт 3 (снятие блокера ровно правкой статуса+evidence), пункт 2
(`contractVersion` растёт), пункт 4 (модель change-сессий запинена
`beam-contributor#max`), и реальный результат волны — работающий change с
зелёным gate, применённый в клоне.

#### 2. Что?

S1 переведён в `verified` с evidence `file:line` из реального кода/analyze;
sha256 тела изменился; resume без флага → `waiting`/exit 2 (mismatch, без
сессий); resume с `--approve-mission` и `--model
opencode-go/beam-contributor#max` → approval v2, `contractVersion: 2`,
change-шаги получают сессии, меняют код/тесты/пример, проходят gate, прогон
`succeeded`, apply (merge/branch) в клоне; diff сохранён.

#### 3. Как?

1. По фактам analyze-шага и `satella/config.py`/`tests/test_config.py`
   записать evidence S1 (точные `file:line`), отредактировать
   `TARGET/$MISSION`: S1 `status: "verified"`, `evidence: "<file:line...>"`;
   сохранить копию `mission-v2.json` и sha256.
2. (Дешёвая проверка рассинхрона) resume **без** `--approve-mission` (модель
   `beam-contributor#max` или subq — сессий быть не должно): ожидать
   `waiting`/exit 2; `error` по коду (`src/v2/pipeline.ts:580-587`) содержит
   `mission gate: mismatch for mission`; сохранить `phase3-precheck.*`; снять
   БД-счётчик (не вырос). Если текст иной — зафиксировать фактический, не
   подгонять.
3. Запустить resume v2 в фоне; `timeout` вывести из фактического плана после
   фазы 2: `remaining` = число шагов от первого change до конца плана,
   `T = remaining * 900 * 2 + 1800` с (900 с — проектный timeout шага, 2 —
   maxAttempts gate, 1800 — запас на check/apply; при 8 шагах максимум
   16200 с). Exit 124 = стоп оператора, не вердикт гейта — разобрать
   `run.json` и продолжить `--resume`/доложить.
   `... --model 'opencode-go/beam-contributor#max' "<задача>" --resume <runId> --approve-mission > "$EVID/phase3.log" 2>&1; echo $? > "$EVID/phase3.exit"`.
   Дождаться самостоятельного завершения. Планировщик при resume не
   перезапускается (`state.plan` уже есть, `src/v2/pipeline.ts:645`), поэтому
   `planner.model` остаётся `subq-savant-1.4-free#max`, хотя `run.json.model`
   этого вызова станет `beam-contributor#max` — это ожидаемо и фиксируется.
4. Снять `run-phase3-final.json`, `approval-v2.json`, `sessions-phase3.txt`
   (read-only SQL по `<runId>`: id,title,agent,model), лог, git-состояние клона
   (`git log`, `git show --stat`, `git branch --list 'deus/*'`). Diff брать
   **по применённой ветке**: если `apply.status == "merged"` —
   `git -C "$TARGET" diff <setup-commit>..HEAD > "$EVID/wave-diff.patch"`; если
   `apply.status == "branch"` — `git -C "$TARGET" diff <setup-commit>..<apply.branch>`
   (при пустом diff для branch — не принимать за результат: взять diff из
   worktree `$TARGET/.deus/worktrees/<runId>` / ветки).
5. Если change-шаг упал на gate/model/лимите — разобрать `run.json.steps`
   и лог; допускается продолжение `--resume <runId>` (без флага, если тело не
   менялось; с явным `--model beam-contributor#max`). Если вскрыт баг гейта/
   пина — C6, затем повторная прогонка по необходимости.
6. Проверить, что diff реально содержит `ExternalWorkerSpec`,
   `external_workers`, пример в `config.example.yaml`, тесты в
   `tests/test_config.py`; прогнать `CHECK_CMD` в том дереве, где лежит
   изменение: при `merged` — из `$TARGET` (clean master), при `branch` — из
   `$TARGET/.deus/worktrees/<runId>` (или отдельного checkout ветки); сохранить
   вывод в `target-log.txt`.

#### 4. Альтернативы

- Не проверять mismatch-пречек — отвергнуто: дёшево и показывает, что approval
  v1 не действует на изменённое тело.
- Не менять модель на resume v2 — противоречит решению владельца (два пина:
  subq savant на plan/read-only, beam contributor на change).

#### 5. Как проверить?

- `phase3-precheck.exit == 2`, `status waiting`, error содержит
  `mission gate: mismatch for mission` (фактический текст, подтверждённый
  кодом/логом), сессий не прибавилось.
- `phase3.exit == 0`; `run-phase3-final.json`: `status=="succeeded"`,
  `mission.contractVersion==2`, `mission.hash == sha256(mission-v2.json)`,
  `apply.status` ∈ {`merged`,`branch`} (зафиксировано какое и как брался
  diff); каждый change-шаг `succeeded`, `model ==
  "opencode-go/beam-contributor#max"`, gate passed; `planner.model` и
  analyze-шаги фазы v1 = `opencode-go/subq-savant-1.4-free#max`; на момент v2
  `run.json.model == "opencode-go/beam-contributor#max"`.
- `target-log.txt`: targeted pytest exit 0 в дереве с изменением (merged
  `$TARGET` или worktree/ветка); `wave-diff.patch` не пуст и покрывает
  acceptance A1–A4 миссии.

### C5 — Evidence-пакет: матрица пунктов, аудит моделей, хеши и снимки

- `Type: mechanical`
- `Files:` `EVID/evidence.md`, `EVID/model-audit.md`, `EVID/hashes.txt`,
  `EVID/db-sessions.txt`, `EVID/acceptance.md`, `EVID/db-schema.txt`

#### 1. Зачем?

Свести артефакты в проверяемую матрицу «пункт кирпича → артефакт → цитата»,
чтобы вывод читался из файлов, а не из пересказа чата; закрыть скептические
возражения (см. `evidence.md` §Контрвозражения).

#### 2. Что?

`evidence.md` — таблица по 4 пунктам кирпича + реальный change + регрессии с
ссылками на файлы/строки JSON/лог; `model-audit.md` — таблица всех сессий
`<runId>` из `run.json` и `session_v2` (sessionID, title/agent, model в БД,
ожидаемый пин, совпадение); `hashes.txt` — sha256 mission v1/v2 и approval
v1/v2; `db-sessions.txt` — сырые SQL-снимки после фаз 1/2/3; `acceptance.md` —
A1–A4 миссии с evidence.

#### 3. Как?

1. Собрать все снимки/логи из C1–C4 в `EVID`; проверить полноту по SPEC §8.
2. SQL (read-only через `file:$HOME/.local/share/opencode/opencode.db?mode=ro`,
   схема зафиксирована в `db-schema.txt`: таблица `session_v2`, колонки
   `id,title,agent,model`, `model` — JSON `{id,providerID,variant}`); сохранить
   запросы/вывод в `db-sessions.txt` с временем:
   `SELECT id,title,agent,model FROM session_v2 WHERE title LIKE '[deus-v2] <runId>%' ORDER BY time_created;`
   и отдельно `SELECT COUNT(*)` после фазы 1 (`0`).
   Сверить модель в `session_v2.model` с ожидаемым пином для каждой сессии;
   отметить формат поля.
3. Сверить `run.json` (`planner.model`, `steps[].model`) и лог-команды с
   `--model`; зафиксировать явно, что `--board-model` в миссионной волне не
   применим (auto-only, C12).
4. Составить `acceptance.md` по A1–A4 миссии (check → evidence → вердикт).
5. Контрвозражения: (а) «сессий не было только в run.json» → `sessions-phase1.txt`
   + SQL; (б) «блокер до analyze» → `steps[0]` analyze succeeded + sessionID;
   (в) «change-сессия создана, но не записана» → лог без step-start + БД;
   (г) «модель — только run-level» → per-step model + БД; (д) «gate проверял не
   тот код» → `CHECK_CMD` из worktree, diff + pytest из дерева с изменением.

#### 4. Альтернативы

- Ограничиться `run.json` — отвергнуто: нужны независимые источники (лог, БД,
  git, pytest) для пункта «без единой сессии» и модели.

#### 5. Как проверить?

- Каждая строка матрицы `evidence.md` ссылается на существующий файл и
  приводит значение/цитату; `model-audit.md` покрывает 100% `sessionID` из
  `run.json` (и наоборот по `<runId>`); `hashes.txt` совпадает с файлами.

### C6 — Условный фикс V2 (только если волна вскрыла баг гейта/пина)

- `Type: exploratory`
- `Files:` `src/v2/{pipeline,cli,mission}.ts`, `src/__tests__/v2/*.test.ts`,
  `invariants/pipelines.md`, `SYSTEM_INVARIANTS.md` (если меняется индекс),
  `src/v2/docs/pipelines.md`, `knowledge/bugs.md`, `EVID/bugfix.md`

#### 1. Зачем?

Правило задачи: если реальная волна вскрывает баг гейта — чинить причину в V2
(не удаляя проверки/лимиты), V1 не трогать. На старте известная **гипотеза**
(код прочитан 2026-12-18, но живой симптом не подтверждён): auto-пайплайн не
пишет `state.modelExplicit` (`src/v2/pipeline.ts:530-545` создаёт `RunState`
без поля; `runPipeline` не получает `modelExplicit`), хотя
`missionResumeCommand` (`src/v2/cli.ts:1157-1164`) печатает `--model` только
при `state.modelExplicit`; при resume без флага модель держится fallback'ом
`state.model` и может проиграть frontmatter агента. Проверяется на фазе 1–2
(фактическая печатная resume-команда в логе); фиксится только по
подтверждённому симптому, иначе C6 закрывается записью «не потребовалась».

#### 2. Что?

При подтверждённом баге: корневая причина устранена минимальным диффом,
поведение закреплено unit-тестом с fake executor (без live), обновлены
инвариант C12/доки; прогон/проверки повторены; evidence дополнен.

#### 3. Как?

1. Зафиксировать симптом в `EVID/bugfix.md` (факт из лога/`run.json`,
   а не догадка).
2. Найти корень по коду (для гипотезы: `runPipeline` не получает/не пишет
   `modelExplicit`; `missionResumeCommand` печатает `--model` только при
   `state.modelExplicit`; сверить с фактическим логом/`run.json`).
3. Минимальный фикс в V2 + unit-тест (fake executor) на: fresh auto с явным
   `--model` сохраняет `modelExplicit: true` и resume-команда содержит
   `--model <pin>`; изменённые/легаси-состояния без поля ведут себя как раньше.
4. Обновить `invariants/pipelines.md` C12 (правило + check), при необходимости
   `src/v2/docs/pipelines.md`; `knowledge/bugs.md` — симптом→причина→фикс.
5. `npm run typecheck`, `npm test`; перепрогнать задетую фазу/волну и
   приложить вывод в `bugfix.md`.

#### 4. Альтернативы

- Лечить в обход (всегда вручную дописывать `--model` в resume) — запрещено
  правилом «чини причину».
- Чинить всё, что показалось, без живого симптома — отвергнуто (минимальный
  дифф; карточка условная).

#### 5. Как проверить?

- `bugfix.md` содержит до/после, root cause `file:line`, новый тест и его
  зелёный прогон; `npm test`/`typecheck` exit 0; если баг не вскрылся —
  запись «C6 не потребовалась: <наблюдения>», файл `bugfix.md` с этим выводом.

### C7 — Верификация, доки, архив, коммиты

- `Type: mechanical`
- `Files:` `tasks/2026-12-18-mission-gate-real-waves/{SPEC.md,PLAN.md,STATUS.md,code-verification-report.md}`,
  `EVID/*`, `INDEX.md`, `BACKLOG.md` (поверх чужих незакоммиченных правок)

#### 1. Зачем?

Закрыть процесс по правилам репозитория: независимая верификация, docs delta,
архивация в `tasks/`, чистое разделение коммитов (чужие правки — отдельно),
проверяемые итоги.

#### 2. Что?

- `code-verification-report.md` (независимый проверяющий через litellm
  `subq-savant-1.4-free#max` + собственные команды): вердикт по каждому
  пункту SPEC §8 с артефактами/выводом, без «должно работать». Litellm-путь
  проверен 2026-12-18: `claude --settings ~/.claude/subq-settings.json --model
  'subq-savant-1.4-free#max' --tools "" -p` (prompt через stdin; режим с
  инструментами через litellm падает 400 `Missing function_call_output`, поэтому
  контекст инлайнится в промпт). Независимость ограничена: тот же провайдер
  subq, поэтому обязательны также собственные команды/артефакты.
- `INDEX.md`: в таблицу задач добавлена строка
  `tasks/2026-12-18-mission-gate-real-waves/`, строка `SPEC.md/PLAN.md в корне`
  обновлена на «активной задачи нет» (с учётом чужих правок, не затирая их);
  `BACKLOG.md`: «Сейчас» / «Следующее» отражают закрытие кирпича (mission-гейт
  на реальных волнах закрыт; SPEC/PLAN в архиве; ссылка на evidence).
- Архив: `SPEC.md`, `PLAN.md` перенесены в
  `tasks/2026-12-18-mission-gate-real-waves/` (ссылки переписаны на `../../` как
  в `tasks/2026-12-14-pilot-prune/`), `STATUS.md` (status done, дата,
  evidence-ссылки, следующий шаг/не-делать).
- Коммиты (разрешение владельца 2026-12-18): чужие незакоммиченные доки от
  2026-12-18 + перенос пилота + `RESEARCH-CONDUCTOR-OPENCODE.md` —
  **предусловие**: предложить пользователю закоммитить их **отдельным** коммитом
  до нашего (или оставить); пока они не закоммичены отдельно, наш коммит не
  делать. Если пользователь откажет в отдельном коммите — стейджить только наши
  hunks `INDEX.md`/`BACKLOG.md` через точечный patch в индекс (`git diff` +
  `git apply --cached`), а при невозможности оставить правки этих двух файлов
  unstaged и явно указать это в `STATUS.md` (не смешивать с задачами чужие
  строки). Наш коммит — только артефакты этой задачи (`tasks/2026-12-18-...`,
  `.context/mission-gate-...` через `git add -f`, обновления `INDEX.md`/
  `BACKLOG.md`, при C6 — код/тесты/инварианты/доки). Перед коммитом
  `git diff --cached --stat` и точечный просмотр.

#### 3. Как?

1. Запустить `npm run typecheck` и `npm test` в `REPO` (вывод — в evidence
   или отчёт, хвост в чат); проверить, что V1 не тронут:
   `git diff --stat -- src/orchestrator.ts src/dag src/state src/kb` пуст (плюс
   `git status --short` по этим путям).
2. Независимое ревью evidence/кода: собрать промпт с SPEC §8, `EVID/*.md`,
   ключевыми цитатами `run.json`/логов/`wave-diff.patch` и кодом (инлайн, без
   инструментов) и прогнать
   `claude --settings ~/.claude/subq-settings.json --model 'subq-savant-1.4-free#max' --tools "" -p < prompt.txt`
   (проверенный путь; возвращает markdown-отчёт). Сохранить в
   `tasks/.../code-verification-report.md` / `EVID`; в отчёте пометить
   ограничение независимости (тот же провайдер) и приложить собственные
   команды/выводы.
3. Проверить docs delta по `INDEX.md` (нашёл ли триггеры), обновить
   `INDEX.md`/`BACKLOG.md` поверх чужих правок; `SYSTEM_INVARIANTS.md`/
   `invariants/pipelines.md` — только если C6 изменил правило.
4. Перенести SPEC/PLAN в архив, поправить относительные ссылки, создать
   `STATUS.md` по образцу пилота (status done, что доказано, evidence,
   следующий шаг, non-goals, при C6 — ссылка на фикс).
5. **Скан секретов** перед стейджингом `EVID`: `grep -rInE
   '(api[_-]?key|token|secret|password|sk-[A-Za-z0-9_-]{8,}|oc_sk_)' "$EVID"`
   — просмотреть совпадения (тестовый dummy-token из `tests/test_config.py`
   допустим, если не живой), при необходимости замаскировать/исключить; не
   коммитить секреты.
6. Коммиты: сначала предложить пользователю отдельный коммит чужих доков
   (drift-fix + перенос пилота + `RESEARCH-CONDUCTOR-OPENCODE.md`) с точечным
   `git add` и `git diff --cached --stat` — только с явного согласия; затем наш
   коммит: `git add` артефактов задачи (+ `git add -f .context/...`), проверить
   `git diff --cached --stat` и что в индексе нет чужих строк; коммит с
   атрибуцией по правилам; зафиксировать хеши в `STATUS.md`/отчёте (если коммит
   после — дописать или указать в итоговом сообщении).
7. Финальный `git status --short` — только ожидаемые остатки (если чужие не
   коммитились — они на месте и не задеты нашим коммитом).

#### 4. Альтернативы

- Коммитить всё `git add -A` — запрещено: смешает чужие незакоммиченные доки,
  перенос пилота и задачу.
- Оставить `.context` без force-add — потеряется при клоне; пилотный опыт:
  evidence в `.context` tracked через `git add -f`.

#### 5. Как проверить?

- `npm test`/`typecheck` exit 0; `code-verification-report.md` содержит вердикт
  и команды/вывод по каждому пункту SPEC §8.
- `git diff --stat -- src/orchestrator.ts src/dag src/state src/kb` пуст
  (V1 не тронут); скан секретов по `EVID` просмотрен, живых секретов нет.
- В корне нет `SPEC.md`/`PLAN.md`; `tasks/2026-12-18-mission-gate-real-waves/`
  содержит SPEC/PLAN/STATUS/отчёт; `INDEX.md`/`BACKLOG.md` согласованы.
- `git show --stat HEAD` содержит только артефакты задачи (без чужих строк
  в `INDEX.md`/`BACKLOG.md`); `git status` не показывает потерь чужих правок
  (сверено с исходным списком).

## Граф зависимостей и гейты

```
C1 → C2 → C3 → C4 → C5 → (C6 если баг) → C7
```

- Перед C1: план-ревью (`plan-reviewer` через litellm, отчёт
  `.context/plan-review-report-mission-gate-2026-12-18.md`), нет
  `[Critical]`/`[Major]`, `ARCHITECTURE: ready`.
- C2/C3/C4 — живые прогоны; перед каждой фазой фиксировать команду/время/хеш;
  после каждой — снимок `run.json`, лог, БД-сессии; не продолжать при
  неожиданном статусе без разбора.
- C7 — только после C5 (и C6, если нужна) и независимой верификации.

## Риски и деградация

- План планировщика без leading analyze → новый runId (см. C3 §3.2); не
  ослаблять блокер.
- Модель ответила невалидный план / не прошла gate → до 2 попыток планировщика
  и 2 попыток gate; затем resume/разбор; при системном провале — стоп и доклад,
  без платного fallback.
- `opencode-go/subq-savant-1.4-free#max` / `beam-contributor#max` smoke ok
  2026-12-18, cost unknown → `maxCost` в целевом `deus.json` отсутствует;
  mission `budgets` (включая `max_cost_usd: 1.0`) декларативны по C12 и
  рантайм-стопов не дают (в `pipeline.ts` бюджеты контракта не читаются —
  только промпт планировщика; проверено `grep`).
- Таймауты фаз — с запасом на худший случай (C3: 7200 с; C4: 14400 с);
  exit 124 = операторский стоп, а не вердикт гейта — разобрать `run.json`
  и либо продолжить `--resume`, либо остановиться с докладом.
- Клон создан из `SRC` (`git clone`, HEAD `169195f`); untracked `plans/31,32`
  в `SRC` в клон не попадают — задача сформулирована в mission/CLI-промпте.
- Откат при сбое: `SRC` не трогаем; `TARGET` можно удалить/пересоздать;
  изменения deus — точечный revert коммита задачи (или `git restore` до
  коммита); бюджет/таймауты — `timeout` на каждый фоновый прогон.

## Что не входит

- Другие карточки плана 32, team/board-миссия, автоматизация approve,
  изменения V1, платные модели, коммит чужих доков без отдельного согласия.
