# Swarm: bounded read-only investigation

`--swarm` исследует конкурирующие гипотезы, не трогая код, git и доску. Это отдельный
раннер: у него нет worktree, merge, claim и board-записей.

```bash
deus --cwd /path --swarm --agent architect --swarm-agents architect,reviewer \
  "почему gate падает на неизменённом diff?"
```

- Входной агент — `--agent` (по умолчанию `build`), allowlist — `--swarm-agents`;
  без флага список равен входному агенту. Неизвестный живой агент — `unknown_agent` до
  первой сессии.
- Каждая сессия работает в каталоге проекта с `deny` на `edit`, `shell` и `subagent`;
  `read` остаётся доступен. Файлы, git и доска не меняются.
- Узел возвращает один JSON-объект: `continue` (тот же агент с новым контекстом),
  `handoff` (только в allowlist) или `final` со структурированным отчётом
  (`summary`, `findings[]`, `evidence`, `openQuestions`). Невалидный ответ — `failed`,
  а не догадка.
- Лимиты: `maxHandoffs` (3), `maxIterations` (8), `executionTimeoutMs` (900000),
  `nodeTimeoutMs` (120000). Флаги `--swarm-*` перекрывают `deus.json.swarm`; нулевые
  и нецелые значения отвергаются до первой сессии.
- Повтор ориентированного handoff `from→to` останавливает swarm. Любой лимит без
  `final` — `failed` с partial report, не `succeeded`. Под `--max-cost` узел с
  неизвестной стоимостью тоже останавливает прогон.
- До и после прогона сравнивается fingerprint `HEAD`/status/diff/untracked
  (`.deus` исключён). Изменение дерева — `failed` с warning. На время прогона берётся
  общий project lock, чтобы соседний team/pipeline не менял дерево под чтением.
- Артефакты: `.deus/runs/<runId>/swarm.json` и `swarm.md`, перезаписываются после
  каждого узла, поэтому abort оставляет evidence. Session id попадают в `run.json`.
- Код выхода: `0` — есть `final` и дерево не изменилось, `1` — всё остальное.
  `--resume` у swarm нет: это ограниченный прогон, а не чекпоинт.

Модели: явный `--model` главнее всего; иначе профиль по роли → frontmatter агента →
модель прогона. С `--max-cost` preflight проверяет все модели allowlist и требует
известную цену.


---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
