# Настройки проекта: `deus.json`

Файл лежит в корне проекта и читается автоматически. Флаги командной строки
перекрывают значения из файла.

```json
{
  "model": "opencode-go/hy4-flash-free#high",
  "modelProfile": "default",
  "stepModels": {
    "implement": "opencode-go/deepseek-v4.1-flash#high"
  },
  "pipelineAgents": {
    "review": "reviewer",
    "implement": "implementer"
  },
  "swarm": {
    "maxHandoffs": 3,
    "maxIterations": 8,
    "executionTimeoutMs": 900000,
    "nodeTimeoutMs": 120000
  },
  "timeoutSeconds": 900,
  "maxCost": 0.2,
  "mission": ".deus/missions/prune/mission.json",
  "pipeline": "build",
  "worktree": true,
  "merge": true,
  "baseline": true,
  "policy": ".deus/policy.json",
  "checks": {
    "test": "npm test",
    "typecheck": "npm run typecheck"
  }
}
```

Все поля необязательны. `checks` — именованные команды проверки; массив команд
склеивается через `&&`. Если `checks` нет, раннер ищет `test` в `package.json`.
Файл конфига должен быть закоммичен: `.deus/` целиком в `.gitignore`.

`mission` — только указатель на файл контракта миссии
(`.deus/missions/<id>/mission.json`); сам контракт конфиг не хранит и не
резолвит — путь разрешает CLI относительно корня проекта. Приоритет —
явный `--mission` выше `deus.json.mission`. Действует указатель только в
auto-пайплайне (без явного флага вне auto просто не применяется; с
`--plan-only` — отказ); пустая строка — ошибка с именем поля. Подробно —
[Миссия auto-прогона](pipelines.md#миссия-auto-прогона-mission-contract-v1)
в pipelines.md.

В stack-пайплайне первые executable каждой команды из `checks` используются как
preflight перед платной implement-сессией карточки: отсутствующий executable —
сессия не запускается (plan-дефект одной карточки); уже подтверждённая зелёным
gate в этом run команда повторно не проверяется. Источник preflight — только
`checks` (`options.checks`), текст `card.checks` карточки не разрешается.
Static-пайплайны `build`/`fix` preflight не выполняют.

`modelProfile` принимает `default` или `local`. Профиль задаёт модели для ролей
`architect`, `planner`, `reviewer`, `implementer`, `verifier`; обычные `plan`/`build`
без role metadata сохраняют прежнюю модель. `stepModels` переопределяет модель
конкретного шага статического `build/fix/audit/direct`. Для `auto`, `--from-plan`
и динамических карточек `stack` он пока отклоняется, а не игнорируется.

Приоритет модели шага:

```text
--model → stepModels[step.id] → built-in/profile model → frontmatter агента → run model
```

Неизвестный step id и невалидная model reference отклоняются до первой сессии.
Фактическая модель каждого шага пишется в `run.json`, step artifact и `run.md`.

`pipelineAgents` — opt-in привязка шага к живому агенту: `{ stepId: agentId }`.
Step id, промпт, permissions, checkpoint и артефакты не меняются, меняется только
исполнитель. Привязка применяется после выбора пайплайна и до model resolver, поэтому
шаг берёт роль и frontmatter-модель нового агента. Ограничения:

- только шаги выбранного статического пайплайна; неизвестный step id — ошибка до
  первой сессии, а не молчаливое игнорирование;
- для `auto`, `--from-plan` и `stack` mapping отклоняется: у первых нет стабильных
  id до первой сессии, у stack роли задаются отдельно;
- для `direct` используйте `--agent`, mapping там отклоняется;
- mapped agent проверяется по live `agent.list` до project lock, worktree и первой
  сессии; неизвестный id — ошибка со списком доступных агентов;
- built-ins сами на `reviewer`/`verifier` не переключаются: без поля конфига
  поведение `build/fix/audit` прежнее, а review-шаги остаются advisory (исход
  прогона по-прежнему решает gate, а не текст ревью).

В команде карта применяется к задаче: `--model` → `board_tasks.model`
(`--board-model` при `add`) → модель агента из live `agent.list` → модель прогона.
Явный `--model` отключает override задачи и агента. `assignee` задачи — id агента;
неизвестный assignee и невалидная модель падают до claim и первой сессии.

## `fanout`

Fan-out настраивается только здесь, CLI-флагов нет. Подробно — в
[fanout.md](fanout.md).

```json
{
  "fanout": {
    "review": { "n": 3, "partition": "area", "seed": 0 },
    "verify": { "n": 3, "partition": "angle", "angles": ["spec", "regressions", "state", "security"], "seed": 1 },
    "plan": { "n": 3, "select": "rubric" },
    "implement": { "mode": "C1", "maxParallel": 3 }
  }
}
```

- Режим A — `fanout.review` / `fanout.verify`: независимые opt-in, `n` целое
  `1..5` (по умолчанию `1` = выключено); ограничения `partition`/`seed`/`angles`
  и проверки пула — в fanout.md.
- Режим B — `fanout.plan`: `n` целое `1..5`, по умолчанию `1` = выключено
  (нет блока или `n=1` — прежний одиночный планер). `select` — только
  `"rubric"`, при отсутствии = `"rubric"`; при `n>1` значения `"off"`,
  `"synthesis"`, `"human"` или любое неизвестное — ошибка до сессии. При
  `n=1` допустим и `"off"`. Неизвестный ключ внутри `fanout.plan` — ошибка.
- Режим C1 — `fanout.implement`: `mode` — `"off"` (по умолчанию) или `"C1"`;
  `maxParallel` — целое `1..8`, по умолчанию `3`. Это снимок намерения,
  который пишется в mapping; фактический пул — `--team-parallel` у
  `--team-run`, config его не перекрывает. Неизвестный ключ внутри
  `fanout.implement` — ошибка. Подробно — в [fanout.md](fanout.md).
- `fanout.plan` независим от `fanout.review`/`fanout.verify`: комбинация B+A
  разрешена.
- Смена эффективного конфига при активном манифесте на resume —
  `invalid_input` до сессии (для B — смена `n`/`select`).

## `team`

Пассивный peer-контекст команды настраивается только здесь, CLI-флагов нет.
Подробно — в [team.md](team.md), раздел «Peer-контекст команды».

```json
{
  "team": { "peerContext": "summary" }
}
```

- `peerContext` — `off` (по умолчанию), `summary` или `full`. При
  `summary`/`full` перед `session.create` в промпт воркера вставляется
  детерминированная сводка соседних веток того же прогона (тот же `runId` и
  `teamId`, своя задача исключена): карточка/статус, ветка, коммиты, diffstat
  от baseline прогона, заметки `task/message`, плюс три правила кооперации;
  сводка включает и завершённые (merged) карточки прогона из записи
  `team.json` — они видны и после удаления ветки merge; раннер после попытки
  пишет итог воркера заметкой `task/message` (≤2000 символов, один раз за
  попытку).
- `full` — расширенная сводка: до 5 коммитов и пофайловый diffstat (до 8
  строк), без patch-текста.
- Блок ограничен 6000 символами с явной обрезкой; правила не обрезаются.
- `off` — байт-в-байт прежнее поведение: тот же промпт, никаких заметок
  раннера, никаких peer-чтений git/доски.
- Сводка и заметка не влияют на `checks`, gate и worktree.

Невалидный конфиг падает в `loadConfig` до открытия доски и первой сессии
(exit 1): не-объект `team` — `deus.json: "team" must be an object`;
неизвестный ключ — `deus.json: "team.<ключ>" is not a known team key`;
значение вне `off|summary|full` — `deus.json: "team.peerContext" must be
"off", "summary", or "full"`. На resume конфиг читается заново из текущего
`deus.json`.

---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
