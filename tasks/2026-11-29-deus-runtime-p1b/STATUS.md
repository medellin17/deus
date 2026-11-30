# Deus Runtime P1b

status: done
completed: 2026-11-29
commit: pending

## Результат

- Outbox schema v4 и durable `wake_batches`.
- Стабильный `prompt_id`, точный текст, recipient, baseline и модель сохраняются до prompt.
- Crash/unknown retry использует тот же id; live OpenCode 2.4.2 probe подтвердил один durable
  user message для queue и steer.
- Cost states `pending/known/unknown`; unknown продолжает волну с warning, известная сумма
  ограничивает soft cap.
- Read-only v3 status, atomic migration/backfill и prune orphan batches.
- Claim-lost race не включает kill-switch.

## Evidence

- `npm run typecheck` — exit 0.
- `npm test -- --test-reporter=dot` — 510/510.
- `npm run v2:smoke -- --model opencode-go/hungerg-free` — ok.
- `git diff --check` — exit 0.
- Live queue/build same-id probe — 1 durable message, 0 inbox duplicates.
- Live steer/build same-id probe — 1 durable message, 0 inbox duplicates.

Отчёты:

- `plan-review-report-runtime-p1b-2026-11-29.md`;
- `code-verification-report-r1-runtime-p1b-2026-11-29.md`;
- `code-verification-report-r2-runtime-p1b-2026-11-29.md`;
- `code-verification-report-r3-runtime-p1b-2026-11-29.md`;
- `code-verification-report-runtime-p1b-2026-11-29.md`.

## Следующий шаг

`tasks/2026-11-30-deus-orchestration/SPEC.md` после решения по коммиту Runtime P1/P1b.
Оптимизация followUp polling и автоматический backup перед миграциями остаются follow-up.

## Решение не делать в P1b

In-place downgrade, биллинговая per-message атрибуция и performance-оптимизация polling не
входили в задачу. Коммит и push не создавались.
