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

## Документация V2

Разделы вынесены по темам; полная карта документов и триггеры — в корневом
[INDEX.md](../../INDEX.md).

- [config.md](docs/config.md) — `deus.json`: модель, `stepModels`, `pipelineAgents`, `fanout`, `checks`, policy.
- [pipelines.md](docs/pipelines.md) — пайплайны, stack pipeline, планировщик, миссия auto-прогона (`--mission`/`--approve-mission`, exit 2/`waiting`), gate, apply, resume, worktree.
- [fanout.md](docs/fanout.md) — Fan-out режимы A, B и C1: config, раскладка/fan-in (A), кандидаты/судья/выбор (режим B), adapter план → доска (C1), артефакты.
- [permissions.md](docs/permissions.md) — permission-политика и границы (не песочница).
- [agents.md](docs/agents.md) — реестр агентов, `workspace`, `budget`, пять ролей stack.
- [board.md](docs/board.md) — доска задач, CLI, stack-карточки, `--board-graph`.
- [team.md](docs/team.md) — команда: worktree/gate/merge, resume, цикл доработки, авто-лид, C18 финальный гейт.
- [swarm.md](docs/swarm.md) — bounded read-only swarm.
- [wake.md](docs/wake.md) — пробуждения и сообщения в сессию.
- [operations.md](docs/operations.md) — артефакты, модель и стоимость, границы доверия, ограничения, тесты.
- [files.md](docs/files.md) — карта исходников `src/v2/*.ts`.
