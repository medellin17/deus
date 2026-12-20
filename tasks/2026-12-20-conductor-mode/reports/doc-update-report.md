# Documentation Update Report

- Изменённые файлы кода: поведение карточек 1–5 (`src/v2/mission.ts`, `pipeline.ts`, `planner.ts`, `cli.ts`, `config.ts`, `types.ts` + тесты `mission/pipeline/planner/config/cli-mission`); код в карточке 6 не менялся.
- Профиль входа: standard, файл: `AGENTS.md` (не менялся — update-mode вход не трогает).
- Затронуто документов: 5
- Что обновлено:
  - `invariants/pipelines.md` — новый домен `Orchestration C12 — mission contract (auto)` после C11, существующая нумерация C10/C11 не переименована; 4 правила Rule/Why/Check с именами тест-файлов карточек 1–5 (`mission.test.ts`, `pipeline.test.ts`, `planner.test.ts`, `config.test.ts`, `cli-mission.test.ts`). Зафиксированы выбранные U2/U3: нет executor-enforcement прав, лимит 65 536 байт (отказ по `stat` до чтения), дублирующиеся ключи JSON невалидны; обе оговорки минимума A: (а) новая одобренная версия на resume не перепланирует существующий план; (б) правка тела в середине непрерывного прогона видна на следующем resume по снимку старта/resume.
  - `SYSTEM_INVARIANTS.md` — строка домена Pipelines дополнена C12 (индексная строка; домен-требование).
  - `src/v2/docs/pipelines.md` — новый раздел «Миссия auto-прогона (Mission contract v1)» (`--mission`/`--approve-mission`, `.deus/missions/<id>/`, `mission.approval.json` вне хеша sha256 точных байтов, привязка `run.json.mission`, exit 2/`waiting`, resume-команда с `--approve-mission`, `before_first_change`, U2/U3, оговорки (а)/(б) дословно по смыслу карточки); абзац кодов выхода дополнен миссионным `waiting`=2; Resume-раздел получил указатель на миссионную resume-команду.
  - `src/v2/docs/config.md` — `deus.json.mission` как указатель (только он, резолв в CLI, приоритет CLI выше), пример поля и ссылка на pipelines.md.
  - `src/v2/README.md` — минимальная строка-ссылка в описании pipelines.md (флаги миссии/exit 2 в перечне).
- Что намеренно не тронуто:
  - Код раннера (`src/v2/*.ts`) — карточка 6 docs-only.
  - `INDEX.md` — вне Files карточки 6 (строка `invariants/pipelines.md` там по-прежнему «C10–C11»); кандидат на doc-audit/verify-шаг, здесь не правилась по scope.
  - V1 (`src/orchestrator.ts`, `src/dag`, `src/state`, `src/kb`) — заморожен.
- Новые записи knowledge: 0 (факты закреплены в инварианте C12 и pipelines.md, опыта уровня knowledge не возникло).
- Аудит (`doc-auditor`): отложен следующим шагом — причина: scope карточки 6 ограничен changed-доками и её «Как проверить» (тесты/typecheck/full suite/git diff); перечитать инвариант и новый раздел на обе оговорки и нумерацию выполнено в этой задаче, полный аудит структуры — на `/verify`.
