# Documentation Update Report

- Проект: `Project-Systems/deus`
- Профиль входа: `standard`, файл `AGENTS.md` (не менялся: описывает legacy V1,
  канон V2 — `src/v2/README.md`)
- Изменённые файлы кода: 10 (`workspace.ts`, `executor.ts`, `types.ts`,
  `pipeline.ts`, `apply.ts`, `stack.ts`, `registry.ts`, `cli.ts` и тесты)
- Затронуто документов: 4

## Что обновлено

### `src/v2/README.md` (канон V2)

- «Реестр агентов»: `workspace`/`budget` переведены из «пока только данные» в
  «что уже действует»; добавлены cwd, проверка `realpath`, read-only-конфликт,
  накопленный лимит, clamp к `--max-cost`, мягкий лимит и probe, источник полей
  (`.opencode/agents` рабочей директории, коммит в worktree).
- `reports_to` остался в «пока только данные» с причиной (суб-оркестраторы).
- Team и apply-resolver явно выведены из области.
- «Чекпоинты и артефакты»: `agentUsage` в `run.json`, `- Cwd:` в step-артефакте.

### `SYSTEM_INVARIANTS.md`

- Новый C14 (6 правил): cwd внутри `workDir`; read-only fail-fast и предикат
  overlay; бюджет только stack, clamp и мягкий лимит; `agentUsage` пишется до
  перезаписи шага; legacy-сборка приблизительна; `reports_to` без runtime.
  У каждого правила есть `Check`.

### `ARCHITECTURE.md`

- Строка `workspace.ts` в таблице компонентов, `executor.ts` дополнен cwd,
  абзац про `state.stack.agentUsage`. Факты не дублируют README, только границы.

### `.context/next-steps-deus.md`

- Задача закрыта, team/legacy-бюджет и runtime `reports_to` вынесены в follow-up.

### `Project-Systems/INDEX.md` (вне git-репозитория `deus`)

- Строка задачи переведена в implemented со ссылками на SPEC/PLAN и evidence.

## Намеренно не тронуто

- `README.md`, `AGENTS.md` — описывают legacy V1/общий вход, поведение V2 не
  заявляют.
- `DESIGN-DECISIONS.md`, `DESIGN-LONG-HORIZON.md` — аддендум к длинным миссиям,
  не журнал решений; выбор «workspace = cwd, не ACL» зафиксирован в SPEC §6 и C14.
- `knowledge/`, `docs/adr/` — в проекте их нет; заводить без записей нельзя.
- `CHANGELOG.md` — в проекте не ведётся.

## Новые записи knowledge

0.

## Проверки

- `grep -n "пока только данные" src/v2/README.md` — только `reports_to`.
- `grep -n "C14" SYSTEM_INVARIANTS.md` — шесть правил со ссылками на тесты.
- `git diff --check` — 0.

Следующий шаг: `doc-auditor` при следующем плановом аудите.

---

# Documentation Update Report — fan-out B (C19), 2026-12-11

- Проект: `Project-Systems/deus`
- Профиль входа: `standard`, файл `AGENTS.md` (не менялся)
- Изменённые файлы кода фичи B: `plan-fanout.ts`, `stack.ts`, `config.ts` (+ тесты); этот проход кода поведения не меняет — только текст промпта planner в `stack.ts`
- Затронуто документов: 3 (+ 3 промпта)

## Изменённые факты фичи B

- Режим B реализован (C19): фаза `planning` при `fanout.plan.n > 1` — волна N планеров-кандидатов, судья-rubric со строгими scores, winner выбирает код (max `total`, tie-break — меньший `index`); пишется ровно один `PLAN.md`/`plan.json`.
- `fanout.plan.select` при `n>1` — только `rubric`; `fanout.implement` по-прежнему не принимается (C1 — дизайн).
- Инвариант B — C19.

## Что обновлено

### Ядро B (предыдущие карточки C19)

- `src/v2/docs/fanout.md` — канон поведения A+B (конфиг, кандидаты, судья, артефакты, resume).
- `src/v2/docs/config.md`, `src/v2/docs/files.md` — ключи `fanout.plan` и артефакты `plan-candidate-*`/`plan-fanout.*`.
- `src/v2/README.md` — режим B в обзоре V2.
- `SYSTEM_INVARIANTS.md` — C19.
- `INDEX.md:58` — «B — реализовано (C19)» (в этом проходе не трогался).

### Этот проход (закрытие огрехов класса «статус не доехал»)

- `DESIGN-FANOUT.md` — статус: B реализован (C19), C1 дизайн/следующая задача, C2 исключён; §9 и §14 приведены к факту.
- `ARCHITECTURE.md` — строка `plan-fanout.ts` рядом с `fanout.ts`; короткий поток режима B со ссылкой на `fanout.md`, без дублирования канона.
- Промпты агентов: `.opencode/agents/planner.md`, `.opencode/agents/verifier.md`, `buildStackPlannerPrompt` в `src/v2/stack.ts` — правило docs-карточки по умолчанию и проверка docs-delta (`doc-builder`).

## Намеренно не тронуто

- `src/v2/docs/operations.md`, `src/v2/docs/pipelines.md` — артефакты fan-out описаны только в `fanout.md`; дубль в operations/pipelines не заводится.
- `knowledge/` — в проекте отсутствует; заводить без реальных записей нельзя.
- `CHANGELOG.md` — в проекте не ведётся.
- `docs/adr/` — отсутствует; выбор rubric зафиксирован в `DESIGN-FANOUT.md` §6/§13 и `fanout.md`, ADR не заводится.
- `INDEX.md` (строка задачи) — архивный шаг после коммита фичи, в этом проходе не трогается.

## Новые записи knowledge

0.

## Проверки

- `grep -n "B и C1 — дизайн" DESIGN-FANOUT.md` — пусто (exit 1).
- `grep -c "plan-fanout.ts" ARCHITECTURE.md` — ≥1; `grep -c "C19" DESIGN-FANOUT.md` — ≥1.
- `grep -l "doc-builder" .opencode/agents/planner.md .opencode/agents/verifier.md src/v2/stack.ts` — все три файла.

Следующий шаг: `doc-auditor`.
