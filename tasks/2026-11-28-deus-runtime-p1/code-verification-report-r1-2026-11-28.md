# Runtime P1 — R1 code verification

> Дата: 2026-11-28.
> Карточка: R1 «Async gate и abort boundaries».
> SPEC: `SPEC.md` (approved).
> План: `plan-10-runtime-p1-2026-11-28.md` §3.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| targeted `gate/pipeline/apply/team.test.ts` | 0 | 120/120 на промежуточном шаге |
| `npm test` | 0 | **429/429** после фикса post-merge rollback |
| `git diff --stat` | — | 10 изменённых файлов; `SPEC.md` и `SYSTEM_INVARIANTS.md` новые |

## F. Соответствие плану

Реализовано:

- `runCheck`/`runGate` переведены на `execFile` + Promise;
- сохранены shell/cwd/env/maxBuffer/timeout/output truncation, последовательность checks и `stopOnFirstFailure`;
- signal передан во все шесть вызовов gate;
- aborted baseline не сохраняется как red baseline;
- top-level `ApplyOptions.signal` передан из CLI;
- abort guards добавлены перед commit/merge/accept;
- post-merge abort пытается откатить только merge этого прогона;
- `gateAtHead` стал async, `removeWorkdir` остаётся в `finally`;
- добавлены heartbeat/concurrency и abort-тесты.

Исходная verifier-находка **[Major] F-1**: сравнение полного `rev-parse HEAD` с коротким `merge.commit`/`shortHead` делало rollback мёртвым кодом.

**Исправлено:**

- в `apply.ts` используется `headIs(projectDir, commit)`;
- добавлен тест `rolls back its own merge when aborted after merge`;
- тест подтверждает возврат HEAD на `headBeforeMerge`, восстановление файла и чистый status.

## G. Регрессии

- Полный набор 429/429 зелёный.
- Базовые merge/conflict/rollback тесты сохранены.
- `applyRun` получает optional signal; старые вызовы без signal работают как раньше.
- `GateResult.aborted` optional; старые checkpoint/JSON совместимы.
- Async conversion не меняет baseline comparison и merge semantics, кроме явных abort guards.
- Деградация `execFile` (ENOENT/ошибка запуска) → failed check, merge не продолжается.

## H. Качество

- Scope: только R1, тесты, SPEC и invariants.
- Отладочный `console.log` удалён.
- Секреты не затрагиваются.
- Наблюдаемость abort: `GateResult.aborted`, `ApplyResult.aborted`, interrupted state/error.
- Документация поведения будет обновлена в R4; `SYSTEM_INVARIANTS.md` уже создан.

## Остаточный Minor

- Не добавлены отдельные тесты для pre-aborted `runGate` и team post-merge interrupt→rollback. Основные abort-пути покрыты, но это остаётся небольшим пробелом в test matrix.

## Итог

**Major закрыт.** R1 можно считать функционально готовой для перехода к R2, но полный Runtime P1 ещё не завершён. Работа остановлена по просьбе пользователя; коммит не создавался.
