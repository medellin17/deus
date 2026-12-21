# C11: финальная проверка conduct-contract-edit

> Задача 2026-12-21-conductor-contract-edit. Выполнена в основной сессии
> 2026-12-21 после C1–C10. Живые прогоны доказательством не считаются: ниже
> только unit/integration-тесты, typecheck и arch-грепы.

## Команды и exit-коды

| Команда | Exit | Результат |
|---|---|---|
| `npm run typecheck` | 0 | `tsc --noEmit` чистый |
| `npm test` | 0 | 1964 теста, 277 suites, 0 fail, ~73 s |
| `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/cli-conduct.test.ts` | 0 | 172 pass |
| `node --import tsx --test src/__tests__/v2/worktree.test.ts src/__tests__/v2/conduct.test.ts` | 0 | 151 pass |
| `node --import tsx --test src/__tests__/v2/conduct.test.ts src/__tests__/v2/conduct-tools.test.ts` | 0 | 223 pass |
| `grep -n 'from "./conduct.ts"' src/v2/conduct-tools.ts` | 1 | пусто (граница сохранена) |
| `grep -n 'from "./executor.ts"\|from "./conduct.ts"' src/v2/session-watch.ts` | 1 | пусто |
| `grep -n 'ask' src/v2/permissions.ts` | 1 | пусто: `PermissionPolicy` остался allow/deny |
| `grep -rn "SPEC.md не трогай\|контракт принадлежит человеку" .opencode/agents/deus-conductor.md src/v2/docs/conductor.md` | 1 | пусто |
| `test -s docs/adr/0002-conductor-contract-edit.md` | 0 | ADR 0002 существует |

Примечание: первый полный `npm test` дал один флейк в
`team.test.ts` («does not merge when aborted during the task gate»,
`run interrupted during baseline`). Отдельный прогон `team.test.ts` — 231 pass,
повторный полный `npm test` — 1964 pass. Изменения conduct к team-пути не
прикасаются; классифицировано как нестабильный по таймингу тест, а не регрессия.

## Трассировка A1–A14

| Критерий | Где доказано |
|---|---|
| A1 Оверлей edit allow/deny, traversal/symlink | `permissions.test.ts` (conduct-профиль), `conduct-tools.test.ts` (порядок правил/точные списки) |
| A2 Shell allow/deny/ask, составные, опасные git-опции | `permissions.test.ts` (матрица: `&&`, `;`, `$(...)`, backticks, `--output`, `--no-index`, `--ext-diff`, `-O`) |
| A3 Shell-ask waiting/once/reject/идемпотентность/ошибки | `conduct.test.ts` (shell-ask answers, 13 тестов), `cli-conduct.test.ts` (resume-печать) |
| A4 Auto reject + журнал | `conduct.test.ts` (permission loop: auto) |
| A5 Нет человека/таймаут/expired | `conduct.test.ts` (timeout/abort не отвечает; expired пишет unknown-шаг одной персистенцией) |
| A6 Принятие правки дирижёра | `conduct.test.ts` («contract attribution at the turn boundary», 13 тестов) |
| A7 Отказ атрибуции (change/idle/между ходами/failed/timeout/result/plan_update) | `conduct.test.ts` + `conduct-tools.test.ts` (ребёнок правит контракт → contract-changed) |
| A8 Strict spec-approval, откат, absent, re-base → reject | `conduct.test.ts` («spec-approval answers», 12), `cli-conduct.test.ts` (3) |
| A9 `.context`: нормализация, раннер, lstat, exclude, tracked, in-place | `worktree.test.ts` (6), `conduct.test.ts` (.context не влияет на hash-guard) |
| A10 Дети без изменений | существующие тесты `conduct.test.ts`/`conduct-tools.test.ts` зелёные |
| A11 8 тулов, auth по sessionID, нет allow subagent/сети/skill | `conduct-tools.test.ts` (8 тулов/авторизация), `permissions.test.ts` |
| A12 Resume: старые читаются, новые валидируются, битые отвергаются, orphan | `conduct.test.ts` (resume: pendingTurn lifecycle), `cli-conduct.test.ts` |
| A13 typecheck + полный npm test | таблица выше: оба exit 0 |
| A14 Docs/invariants/ADR delta | R4/C24/SYSTEM_INVARIANTS, conductor/permissions/files, промпт, ADR 0002 + 0001, INDEX, ARCHITECTURE — прочитаны и грепнуты |

## Manual review (чеклист Architecture)

1. `conduct-tools.ts` не импортирует `conduct.ts` — подтверждено грепом.
2. `session-watch.ts` не импортирует `executor.ts`/`conduct.ts` — греп пуст.
3. `PermissionPolicy` deus не содержит `ask` — греп пуст; трёхзначный профиль живёт в conduct.
4. 8 тулов и авторизация по `sessionID` не изменены — тесты A11 зелёные.
5. Один писатель `run.json`/доски, новые переходы под мьютексом — переходы C2/C3/C5/C6 под `lock`, тесты сериализации зелёные.
6. Дочерние оверлеи/`READ_ONLY_RULES`/`CONTRACT_DENY_MATCHERS` не изменены — тест `conduct-tools.test.ts` зелёный.
7. Новые waiting-поля валидируются, старые checkpoint'ы читаются — C8-тесты зелёные.
8. Unknown cost не становится нулём — тесты expired/orphan/timeout проверяют `costKnown:false` и `cost === undefined`.
9. deny > allow, одиночный shell-allow, deny опасных git-опций — `decideConductorPermission` + тесты.
10. `.context` создаётся раннером, проверяются symlink/traversal/tracked — C7-тесты.
11. `pendingTurn`/снимок замкнуты (orphan/expired/ответ/идемпотентный повтор по reason; хэш+снимок из одного чтения; `pendingTurn` не с `turnInFlight` и не при чужом waiting; timeout → interrupt + шаг; снимок пере-стейджится на каждом движении хэша) — C2/C3/C4/C5/C6/C8-тесты.
12. `contract-edited` approval только `direct`/`human` — C5/C6-тесты.

## Замечания

- `src/v2/conduct.ts:486` (промпт change-ребёнку) всё ещё говорит «контракт
  принадлежит человеку». Для детей это по-прежнему верно (они не пишут контракт),
  но формулировку можно уточнить отдельной правкой — вне scope этой задачи.
- `extensions.worktreeConfig=true` остаётся в конфиге репозитория после conduct-worktree
  (безвредно, отмечено в C7).
