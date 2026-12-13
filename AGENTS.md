# Deus — правила для агентов

## Стек

- TypeScript 5, Node.js 20+ (проверено на Node 26), запуск через `tsx` — `package.json`.
- Два раннера в одном репозитории: актуальный V2-native (`@opencode/client` 2.x) и
  legacy V1 на `@opencode-ai/sdk` (OpenCode 1.x, оставлен как референс).
- Ключевые зависимости: `better-sqlite3`, `js-yaml`, `web-tree-sitter`,
  `@google/generative-ai` (эмбеддинги V1) — `package.json`.

## Команды

- Прогон V2: `npm run v2 -- --cwd <project> --pipeline <name> "<task>"` — `src/v2/cli.ts`.
- Smoke сервиса/модели/сессии без изменений проекта: `npm run v2:smoke`.
- Тесты: `npm test` (`node --import tsx --test "src/__tests__/**/*.test.ts"`).
- Проверка типов: `npm run typecheck`.
- Legacy V1: `npm run orchestrator -- ...` — `src/orchestrator.ts`.

## Структура

- `src/v2/` — текущий раннер: `cli.ts`, `pipeline.ts`, `stack.ts`, `team.ts`, `executor.ts`,
  `registry.ts`; канон поведения — `src/v2/README.md`.
- `src/` — legacy V1: `orchestrator.ts`, `dag/`, `state/`, `kb/`.
- `.opencode/agents/` — определения живых агентов (frontmatter: `model`, `workspace`,
  `budget`, `role`, `reports_to`).
- `.deus/runs/<runId>/` — артефакты прогона в целевом проекте (`run.json`, `team.json`,
  step-artifacts); в git целевого проекта не коммитится.

## Правила проекта

- Рабочий раннер — V2; V1 **заморожен** (2026-12-06): не развивать, время на него не тратить, файлы сохранять целиком как исторический референс; удаление — отдельным решением. V1 и V2 не смешивать: разные SDK и API.
- `SPEC.md`, `PLAN.md` и `plan.json` в worktree прогона — runner-owned. Карточки и
  промпты агентов их не правят и не требуют чистого `git status` по ним.
- `workspace` и `budget` агента читаются из `.opencode/agents` и проверяются до
  `session.create`; live `agent.list` — источник истины для моделей и assignee.
- Меняешь поведение раннера — обнови `SYSTEM_INVARIANTS.md` (домены в `invariants/`) и
  `src/v2/README.md` (разделы в `src/v2/docs/`); непроверяемое правило инвариантом не считается.
- Логика раннера проверяется unit-тестами с fake executor; live smoke её не заменяет.

## Память кодинга

- Состояние работы: [BACKLOG.md](BACKLOG.md) — краткая проекция; источник «что дальше» — существующий план проекта (`ROADMAP.md`/`SPEC.md`/`tasks/`), при расхождении приоритет у него.
- Разобранные уроки и грабли: [knowledge/INDEX.md](knowledge/INDEX.md).
- Кросс-проектные уроки — в хабе `vibecoding-memory` (рядом с корнем воркспейса `vibecoding/`; на другой машине путь может отличаться).
- Хаба нет или путь не разрешается — пропустить молча, работать по проектным файлам.

## Документация проекта: см. [INDEX.md](INDEX.md)
