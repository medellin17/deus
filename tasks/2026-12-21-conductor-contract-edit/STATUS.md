# STATUS: паритет дирижёра conduct с orchestrator-strong

status: done
date: 2026-12-21

## Итог

Conduct-дирижёр получил прямой доступ к контракту и ограниченный shell:
`read` разрешён (секреты deny), `edit` только `SPEC.md`, `PLAN.md`,
`.context/*`, `shell` ask с allow-листом read-only git и deny опасных
команд/git-опций. Правка контракта дирижёром атрибутируется на границе
completed-хода при отсутствии активного change-ребёнка; `PLAN.md` принимается
всегда, `SPEC.md` — в `balanced`/`auto`, в `strict` уходит в waiting
`spec-approval` с подтверждением, снимком и откатом. Shell-ask в
`strict`/`balanced` ждёт человека, в `auto` отклоняется. `.context/`
создаётся раннером, исключён из worktree, tracked/symlink — fail-closed.

## Что проверено

- `npm run typecheck` exit 0; полный `npm test`: 1964 теста, 277 suites, 0 fail.
- Точечные наборы: conduct+cli-conduct 172 pass, worktree+conduct 151 pass,
  conduct+conduct-tools 223 pass.
- Arch-грепы: `conduct-tools.ts` не импортирует `conduct.ts`;
  `session-watch.ts` не импортирует `executor.ts`/`conduct.ts`;
  `PermissionPolicy` deus остался allow/deny.
- C0 (permission-проба): официальная дока OpenCode 2 + `policy.ts` —
  последнее совпадение побеждает, default `ask`, `*` включает `/`,
  MCP-действия = `<server>_<tool>`.
- Один полный прогон дал флейк `team.test.ts` (abort during baseline);
  отдельно и на повторе зелёный — к conduct-коду не относится.

## Решения «не делать»

- Сеть (`webfetch`/`websearch`), `external_directory`, `skill` дирижёру не даются.
- `subagent`-тул дирижёру не даётся: дети только через `spawn`.
- Новый тул `spec_update` не вводится: прямой `edit` + существующий `plan_update`.
- OS-изоляция/sandbox не делается: оверлей — defense-in-depth, не песочница.
- Автоодобрение shell-ask при `auto` отсутствует.

## Следующий шаг

Нет. При новой задаче по conduct: вход через `INDEX.md`, факты —
`src/v2/docs/conductor.md` и ADR `docs/adr/0002-conductor-contract-edit.md`.

## Артефакты

- SPEC/PLAN: рядом.
- Ревью плана (3 раунда): `reports/plan-review-report.md`.
- C0 permission-проба: `reports/permission-probe.md`.
- Финальная верификация: `reports/verification.md`.
