# PLAN — дрейф доков deus и формулировка промпта change-ребёнку

Task: `tasks/2026-12-23-conduct-docs-drift/` · SPEC: рядом (источник —
`.context/task-2026-12-23-conduct-docs-drift/SPEC.md`).

## C0 — Завести каталог задачи

Type: mechanical
Files: `tasks/2026-12-23-conduct-docs-drift/`
Скопировать `SPEC.md` в `tasks/2026-12-23-conduct-docs-drift/SPEC.md`, положить
рядом `PLAN.md` (этот файл), создать `STATUS.md` с заголовком
`# STATUS: дрейф доков deus и промпт change-ребёнка` и строкой `status: active`.
Check: `test -s tasks/2026-12-23-conduct-docs-drift/SPEC.md`.

## C1 — Docs drift (INDEX.md, BACKLOG.md)

Type: mechanical
Files: `INDEX.md`, `BACKLOG.md`
Read: `INDEX.md` §Задачи (~строки 69–92), `BACKLOG.md` §Сейчас (~строки 7–13),
`tasks/2026-12-21-conductor-contract-edit/STATUS.md`.

Сделать по SPEC R1, R2:
- `INDEX.md` §Задачи: добавить строку про `tasks/2026-12-21-conductor-contract-edit/`
  и дописать `conductor-contract-edit` (2026-12-21) в перечень закрытых задач в
  строке корневых SPEC/PLAN.
- `BACKLOG.md` §Сейчас: последней закрытой задачей указать
  `2026-12-21-conductor-contract-edit` (2026-12-21, `npm test` 1964 pass,
  typecheck 0, SPEC/PLAN/STATUS — `tasks/2026-12-21-conductor-contract-edit/`,
  evidence — `.context/conductor-contract-edit/`), активной задачи нет; прочий
  текст не трогать.

Check: `grep -n "2026-12-21-conductor-contract-edit" INDEX.md BACKLOG.md` даёт
обе строки — docs-only, red-gate не требуется (`--skip-red`).
Rollback: `git checkout -- INDEX.md BACKLOG.md`.

## C2 — Формулировка промпта change-ребёнка

Type: mechanical
Files: `src/v2/conduct.ts`
Read: `src/v2/conduct.ts` строки 470–495.

Сделать по SPEC R3: заменить строку 486 на
`"- не выходи за пределы рабочего каталога и не трогай SPEC.md и PLAN.md: контракт ведёт дирижёр под правилами раннера, дети его не правят."`
Больше ничего в файле не менять. Тест не добавлять (текст промпта нигде не
проверяется; поведение не меняется).

Check: `npm run typecheck && npm test` (оба exit 0); grep старой строки пуст.
Rollback: `git checkout -- src/v2/conduct.ts`.

## Верификация

`verifier`: свежая сессия, A1–A4 из SPEC, чтение диффа, прогон typecheck и
полного `npm test`.
