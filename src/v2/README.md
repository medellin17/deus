# Deus V2 runner

Детерминированный раннер автономных прогонов поверх OpenCode 2.x.

Он не поднимает свой сервер и не использует V1 SDK. Раннер подключается к общему
OpenCode-сервису через `@opencode/client`, создаёт отдельную сессию на каждый шаг,
сам отвечает на permission-запросы, проверяет результат командами проекта и
сохраняет чекпоинт после каждого шага.

## Требования

- OpenCode 2.x с запущенным сервисом (`opencode` уже работает; `Service.discover()` найдёт его).
- Node.js 20+ (проверено на Node 26).
- Git-репозиторий в целевом проекте (для изоляции в worktree; можно отключить `--no-worktree`).

## Быстрый старт

```bash
npm install
npm run v2:smoke
```

`smoke` проверяет связку «сервис → модель → сессия → ответ» без изменения проекта.

Прогон:

```bash
npm run v2 -- --cwd /path/to/project --pipeline build "Добавь multiply(a, b) в math.js и тест"
```

Ниже примеры записаны как `deus …`: это сокращение для `npm run v2 -- …`.

## --prune: чистка старых worktree и веток

`--prune` удаляет только перечисленные dry-run'ом старые, никем не занятые
worktree и смерженные ветки `deus/*`. Удаление всегда двухшаговое: сначала
dry-run показывает точный список и печатает токен, удаление возможно только
с этим токеном.

```bash
npm run v2 -- --cwd /path/to/project --prune [--older-than <N[smhd]>] [--dry-run] [--prune-token <token>]
```

Dry-run — режим по умолчанию: `--prune` без `--older-than`, а также с явным
`--dry-run` (порог по умолчанию — 30d). Он ничего не удаляет и не трогает
проект (lock не берётся, `.deus/` не создаётся, доска открывается readonly),
печатает строки кандидатов `kind|id|basisTs|reason`, строки `skipped|…` с
причиной исключения и токен:

```bash
deus --cwd /path/to/project --prune
```

```text
branch|deus/old-merged|1577923200000|old
worktree|t-old|1580504400000|old
skipped|branch|deus/t-old-wt|checked-out
skipped|branch|deus/unmerged|unmerged
prune-token: 1797279333.54c15499…
```

Удаление — только с токеном предшествующего dry-run того же порога:

```bash
deus --cwd /path/to/project --prune --older-than 30d --prune-token <токен из dry-run>
```

- Порог `--older-than <N[smhd]>` (например `30d`, `12h`); кандидат — строго
  старше порога (ровно на пороге не кандидат). Базис возраста: worktree —
  новейший mtime файла внутри его дерева, ветка — committer date её tip'а.
- Токен живёт 60 минут. Перед удалением снимок пересчитывается: если он
  изменился (новый кандидат, задача стала живой, другой порог) — exit 1,
  ничего не удалено; повторное удаление тем же токеном — тоже mismatch.
  Само удаление идёт под lock'ом проекта.
- Удаляется только перечисленное в dry-run: worktree — `git worktree remove`
  без `--force` (только чистый, с attached HEAD, не locked и внутри
  `.deus/worktrees`); ветки — только локальные `deus/*`, смерженные в
  `master`, одной командой `git branch -d` (никогда `-D`).
- Не удаляет: живые worktree и ветки (нефинальные задачи доски и их
  зависимости, незавершённые stack-карточки), немерженные и не-`deus/*`
  ветки, ветки, чекаунутые в каком-либо worktree, remote-ветки и
  remote-tracking refs, грязные/detached/locked worktree (по каждому
  печатается `skipped` с причиной), а также сессии — `--prune` их не
  перечисляет и не удаляет.
- Доска (`.deus/board.db`) — источник живости, открывается readonly.
  Отсутствие доски — тот же fail-closed, что и битая доска: readonly-open
  отсутствующей доски бросает `not_found`, источник помечается ошибкой,
  и dry-run печатает ноль кандидатов (все строки `skipped|…|source-error`)
  с exit 0, а удаление — exit 1 до проверки токена и ноль удалений.
- Пустой список: dry-run печатает только токен; удаление со свежим токеном
  пустого списка — exit 0 без удалений.
- Exit-коды: dry-run — 0; успешное удаление — 0; неверный или протухший
  токен, битый ввод, ошибка источника, занятый lock — 1. `--prune` нельзя
  комбинировать с другими флагами (разрешены только `--cwd`, `--older-than`,
  `--dry-run`, `--prune-token`), а prune-флаги без `--prune` — exit 1.

## Документация V2

Разделы вынесены по темам; полная карта документов и триггеры — в корневом
[INDEX.md](../../INDEX.md).

- [config.md](docs/config.md) — `deus.json`: модель, `stepModels`, `pipelineAgents`, `fanout`, `checks`, policy.
- [pipelines.md](docs/pipelines.md) — пайплайны, stack pipeline, планировщик, миссия auto-прогона (`--mission`/`--approve-mission`, exit 2/`waiting`), gate, apply, resume, worktree, DAG (`--from-plan` с `nodes`, `--dag-parallel`).
- [fanout.md](docs/fanout.md) — Fan-out режимы A, B и C1: config, раскладка/fan-in (A), кандидаты/судья/выбор (режим B), adapter план → доска (C1), артефакты.
- [permissions.md](docs/permissions.md) — permission-политика и границы (не песочница).
- [agents.md](docs/agents.md) — реестр агентов, `workspace`, `budget`, пять ролей stack.
- [board.md](docs/board.md) — доска задач, CLI, stack-карточки, `--board-graph`.
- [team.md](docs/team.md) — команда: worktree/gate/merge, resume, цикл доработки, авто-лид, C18 финальный гейт, очистка `--prune`.
- [conductor.md](docs/conductor.md) — `--conduct`: LLM-дирижёр над тулами раннера, 8 тулов, автономность, waiting/answer, бюджет, доска.
- [swarm.md](docs/swarm.md) — bounded read-only swarm.
- [wake.md](docs/wake.md) — пробуждения и сообщения в сессию.
- [operations.md](docs/operations.md) — артефакты, модель и стоимость, границы доверия, ограничения, тесты.
- [files.md](docs/files.md) — карта исходников `src/v2/*.ts`.
