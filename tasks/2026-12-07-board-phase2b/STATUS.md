# Deus board — phase 2b (implementing + external merge)

status: done
completed: 2026-12-08
commits: 386464c (2b); архив — этим коммитом

## Результат

- per-card lock + CAS (`card.lock`), cross-process probe `bothWin=0`, `torn=0`; stale lock не считается артефактом recovery.
- implementing/verifying/closing внутренних карточек: sequential, один worktree, gate/verdict/closing как stack; 1–8 карточек, transition budget 16/72, cap 128.
- Q5: assignee/model влияют только на implementer; preflight агентов/моделей до claim.
- hash guard SPEC/PLAN.md+plan.json перед implementer/verifier/closing и перед внешним commit/merge.
- resume same-run/cross-run по worktree/attempt/currentCard; durable branch/base; D1 stack retry +0; ledger без дублей.
- safe-boundary cancel в `claimed/running/review`; review-cancel сохраняет `close-report.md` как evidence.
- внешний commit/merge/post-gate/submit/accept; `done` только после passed; no-changes → `blocked`; cleanup worktree только после accept.
- staging-код/сообщения/тесты удалены; README, C16 и CLI help описывают 2b.
- C13: 1068/1068 tests, 565 targeted, typecheck 0, diff-check 0, card-lock 1320 раундов без флейка; live/paid не запускались.

## Evidence

- [SPEC.md](SPEC.md), [PLAN.md](PLAN.md)
- [plan-review-report-phase2b.md](plan-review-report-phase2b.md)
- [code-verification-report-c1-phase2b.md](code-verification-report-c1-phase2b.md) … c12 — посуточные verify
- [code-verification-report-board-phase2b.md](code-verification-report-board-phase2b.md) — C13, финальный гейт
- [code-verification-report-lock-stabilization.md](code-verification-report-lock-stabilization.md) — стабилизация card-lock теста
- Исходные отчёты остаются в `.context/` (gitignored).

## Открытые риски

- Гонка атрибуции `tookOverStale` при конкурентном stale takeover: mutual exclusion не нарушена (`bothWin=0`, `torn=0`), production-код не менялся; тест стабилизирован, crash-marker attribution — residual.
- Нет буквального deferred-Promise теста «сессия висит → cancel → release»; семантика покрыта cancel внутри сессии.
- Нет одного сквозного теста `awaiting_spec → spec-ready → resume → done` и отдельного теста `stackFinalIdentity` mismatch.
- cost reconciliation/`appliedUsageKeys`/per-agent budget/live smoke/live flow — 2c.

## Следующий шаг

2c: cost + live evidence — отдельный PLAN после verify 2b.
