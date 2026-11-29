# Runtime P1b — final verification

> Дата: 2026-11-29.
> SPEC: `SPEC.md` (approved).
> PLAN: `PLAN.md` (reviewed).
> Режим: code-verifier F/G/H. Субагенты не вызывались по ограничению пользователя.

## Evidence

| Команда / сценарий | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `npm test -- --test-reporter=dot` | 0 | **510/510** |
| `npm run v2:smoke -- --model opencode-go/hungerg-free` | 0 | `smoke: ok` |
| `git diff --check` | 0 | без whitespace-ошибок |
| Live same-id probe, `delivery: queue`, agent `build` | 0 | один durable user message, inbox пуст |
| Live same-id probe, `delivery: steer`, agent `build` | 0 | один durable user message, inbox пуст |

## Live same-id probe

Временный скрипт: `/tmp/opencode/deus-p1b-live-probe.mjs` (удалён после проверки).
Модель: `opencode-go/hungerg-free`. Оба вызова использовали один `msg_...` id и один текст.

Финальный queue/build вывод:

```json
{"sessionID":"ses_dd875eafbffeUfaYFGGojdzEVD","promptId":"msg_p1bprobe_mx1w123l_mt5li6","firstId":"msg_p1bprobe_mx1w123l_mt5li6","secondId":"msg_p1bprobe_mx1w123l_mt5li6","sameResponseId":true,"durableMessagesWithId":1,"durableInboxMessagesWithId":0,"durableAdmissionsWithId":1,"durableUserMessagesWithText":1,"durableMessageCount":1,"inbox":[]}
```

Дополнительный steer/build probe также дал `durableMessagesWithId=1`,
`durableInboxMessagesWithId=0`, `durableAdmissionsWithId=1`.

## Spec Axis

- A1–A5: durable prompt id/text, crash-before/after-accept, lease takeover, partial cancel и
  stale claim tests зелёные; live probe подтверждает service first-admission-wins.
- A6–A7: v3 → v4 migration, known/pending/unknown backfill, read-only v3 и idempotent reopen
  покрыты.
- A8–A11: free-zero, reported cost, token estimate, unknown warning, known cap и `maxCost=0`
  покрыты; CLI status показывает batch counts.
- A12–A14: typecheck, 510 тестов и `v2:smoke` зелёные.
- A15: live queue/build и steer/build probes подтверждают один durable user message.

## Standards Axis

- Batch intent и cost state имеют одного писателя — `SqliteWake`; schema — `store.ts`.
- Запрещённые состояния закрыты DB CHECK и TypeScript validation.
- Claim loss отделён от DB failure; stale worker не включает kill-switch.
- Unknown cost не coerцируется в ноль и не меняет exit code на failed.
- `prune()` удаляет orphan batches; spend stats считают только delivered batches.
- Read-only v3 не мигрирует БД; production rollback — backup/restore.
- Документация обновлена: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`,
  `../../DESIGN-LONG-HORIZON.md`, `../../.context/next-steps-deus.md`, workspace `INDEX.md`,
  orchestration SPEC и archive links.

## Остаточные Minor / follow-up

- Session cost delta может включать соседние ходы; это оценка, не биллинг, и принято SPEC.
- Оптимизация/pagination followUp transcript polling не входила в P1b.
- Автоматический backup перед миграцией остаётся follow-up; in-place downgrade не
  поддерживается.
- Коммит и push не создавались.

## Итог

**Runtime P1b реализован и верифицирован в рабочем дереве.** Следующая задача —
`tasks/2026-11-29-deus-orchestration/SPEC.md` после решения по коммиту P1/P1b.
