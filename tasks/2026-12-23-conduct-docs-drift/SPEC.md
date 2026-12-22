# SPEC — дрейф доков deus и формулировка промпта change-ребёнку

Status: active — confirmed
Date: 2026-12-23

## Goal

1. Убрать дрейф `INDEX.md` и `BACKLOG.md` после закрытой задачи
   `2026-12-21-conductor-contract-edit` (коммит `af4c679`, `status: done`).
2. Уточнить формулировку в промпте change-ребёнка `src/v2/conduct.ts:486`:
   строка утверждает «контракт принадлежит человеку», что после ADR 0002 неверно
   (контракт ведёт дирижёр под правилами раннера; детям править запрещено).

## Контекст

- Задача `2026-12-21-conductor-contract-edit` закрыта 2026-12-21 18:17
  (коммит `af4c679`, `master` = `origin/master`): дирижёр получил edit
  `SPEC.md`/`PLAN.md`/`.context/*`, shell-ask, hash-атрибуцию; `npm test` 1964
  pass, typecheck 0. SPEC/PLAN/STATUS — `tasks/2026-12-21-conductor-contract-edit/`.
- `INDEX.md` §Задачи: строка про корневые SPEC/PLAN и перечень закрытых задач
  обрываются на `2026-12-20-conductor-mode`; строки про
  `tasks/2026-12-21-conductor-contract-edit/` нет.
- `BACKLOG.md` §Сейчас: последняя закрытая — `conductor-mode` (2026-12-20,
  1862 pass); про `conductor-contract-edit` не сказано.
- Замечание верификатора (`.context/conductor-contract-edit/verification.md`):
  `src/v2/conduct.ts:486` в промпте change-ребёнка всё ещё говорит «контракт
  принадлежит человеку». Для детей запрет верен, формулировка — нет.

## Требования

### R1. `INDEX.md` (deus)

- В §«Задачи» добавить строку про
  `tasks/2026-12-21-conductor-contract-edit/` с содержанием (закрытая задача:
  дирижёр правит контракт под правилами раннера — edit SPEC/PLAN/.context,
  shell-ask, hash-атрибуция, strict-подтверждение SPEC со снимком/откатом,
  `.context` вне worktree) и триггером «История решений по контракту conduct».
- В строке про корневые `SPEC.md`/`PLAN.md` (перечень закрытых задач) добавить
  `conductor-contract-edit` (2026-12-21) в конец перечня.

### R2. `BACKLOG.md` (deus)

- В §«Сейчас»: последней закрытой задачей указать
  `2026-12-21-conductor-contract-edit` (2026-12-21, `npm test` 1964 pass,
  typecheck 0, SPEC/PLAN/STATUS — `tasks/2026-12-21-conductor-contract-edit/`,
  evidence — `.context/conductor-contract-edit/`); активной задачи нет.
  Остальной текст (кандидаты в «Следующем»/«Потом») не менять; формат — в стиле
  существующих строк.

### R3. `src/v2/conduct.ts`

- Строка 486 (промпт ребёнка, `## Constraints`, ветка non-read): заменить смысл
  на «дети не правят SPEC.md/PLAN.md, контракт ведёт дирижёр под правилами
  раннера». Предлагаемая строка:

  `"- не выходи за пределы рабочего каталога и не трогай SPEC.md и PLAN.md: контракт ведёт дирижёр под правилами раннера, дети его не правят."`

- Другого текста промпта, тулов и поведения не менять.

## Non-goals

- Хаб `Project-Systems/INDEX.md` (отдельная более обширная устаревшая таблица).
- Прочие правки документации/доков (DESIGN-*, ADR, ARCHITECTURE, invariants,
  `src/v2/docs/*`) — поведение раннера не меняется.
- Коммит и пуш не делаются без отдельной команды пользователя.

## Acceptance

- A1. `grep -n "2026-12-21-conductor-contract-edit" INDEX.md BACKLOG.md` находит
  строки в §Задачи и §Сейчас; в `INDEX.md` перечень закрытых задач в строке
  корневых SPEC/PLAN содержит `conductor-contract-edit` (2026-12-21).
- A2. `grep -n "контракт принадлежит человеку" src/v2/conduct.ts` — пусто; в
  строке ~486 промпт содержит «дирижёр ... дети его не правят».
- A3. `npm run typecheck` exit 0; `npm test` exit 0 (полный набор, ~1964 теста).
- A4. Дифф ограничен `INDEX.md`, `BACKLOG.md`, `src/v2/conduct.ts` (+ перенос
  SPEC/PLAN этой задачи в `tasks/2026-12-23-conduct-docs-drift/`).
