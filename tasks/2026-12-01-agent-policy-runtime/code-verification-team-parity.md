# Team parity: workspace + budget — verification

Дата: 2026-12-01. Незакоммиченный инкремент поверх `f371859`.

## Что изменено

- `registry.ts` — общие хелперы бюджета: `AgentUsage`, `agentBudgetError`,
  `addAgentUsage`, `usageOf`, `readAgentUsage`, `emptyAgentUsage`. Stack переведён
  на них, поведение и тексты ошибок сохранены.
- `team.ts` — `CodingTeamOptions.policies`; `teamSessionOptions` передаёт
  `workspaceFor`; `budgetFor` проверяется до claim, превышение блокирует только
  задачи этого агента; `agentUsage` пишется в `team.json` после каждой задачи и
  восстанавливается при `--resume`.
- `team-state.ts` — `agentUsage?` в записи, валидация через `readAgentUsage`;
  битая карта — `invalid_checkpoint`.
- `cli.ts` — team-путь читает реестр из `projectDir` и передаёт `policies`.
- `stack.ts` — использует общие хелперы; `planLimitRework` (из предыдущей правки)
  остаётся отдельным от `planRework`.

## Evidence

```
npm run typecheck                     → 0
npm test (dot reporter)               → 738/738, 114 suites, 0 fail
node --test src/__tests__/v2/registry.test.ts  → 30/30
node --test src/__tests__/v2/team.test.ts      → 70/70
git diff --check                      → 0
```

Новые тесты:

- `team agent budgets`: блок по `maxCost`, блок по `maxSteps`, неизвестная цена,
  продолжение счёта после resume, предупреждение для legacy-чекпоинта.
- `team task agent and model`: сессия открывается в `services/api` внутри worktree
  задачи (реальный `SessionExecutor`).
- `team agent workspace`: read-only агент блокирует задачу до сессии — стоимость 0,
  `sessionID` нет, `maxSteps` не тратится.
- `agent budget usage`: накопление, неизвестная цена, reserved-ключи,
  `agentBudgetError`, валидация карты.

## Live smoke (2026-12-02)

- stack `run-20261201T210610755Z`: `succeeded`, 2 mechanical карточки, apply `8bd158a`,
  `agentUsage` с реальными ценами, бюджет не сработал ложно.
- team `run-20261201T211633251Z`: read-only задача `blocked` без сессии и без записи в
  `agentUsage`; workspace-задача влита, файлы в `services/api`, гейт зелёный.
- Найден дефект: повторная попытка перезаписывала artifact первой попытки. Исправлено в
  `writeStepArtifact` (вытесняемый файл сохраняется как `*-attempt-<n>.md`), тест расширен.
- Полный отчёт: `.context/live-smoke-team-parity.md`.

## Ограничения (осознанные)

- Лимит мягкий: проверка до сессии, поэтому параллельный пул может перерасходовать
  на одну сессию на задачу — как у общего `--max-cost`.
- Read-only агент в team получает `blocked` на каждой своей задаче (сессия не
  открывается), а не падение прогона: это конфигурация задачи, а не плана.
- Глобальный `--max-cost` по-прежнему не переносится между resume (счётчик
  `workCost` начинается с нуля); исправлен только per-agent счёт.
- Сессии auto-lead advisor'а не входят в `budget` агента: у него свой executor и
  отдельный `leadCost`.
- Live-прогон не запускался.
