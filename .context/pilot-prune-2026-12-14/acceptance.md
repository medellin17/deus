# Пилот `--prune` — acceptance ledger (Day0, 2026-12-14)

> Источник пунктов — PILOT §2 (A1–A5) и S1–S3. Статус пункта выводится из
> evidence, а не правится руками (PILOT §9, M1). Секреты в ledger не пишутся.

## Acceptance пилота A1–A5

| ID | Check | Требуемое evidence | Manual | Статус Day0 | Evidence |
|---|---|---|---|---|---|
| A1 | `deus --prune --dry-run` | список кандидатов, exit 0, ничего не изменено | — | ожидает исполнения | — |
| A2 | `deus --prune --older-than 30d` | удалены только кандидаты; живые задачи и их worktree на месте | — | ожидает исполнения | — |
| A3 | `npm test` | exit 0; новые тесты на retention, live-protection, dry-run | — | ожидает исполнения | baseline Day0 — в `metrics.md` (не зачёт A3) |
| A4 | `manual` | `src/v2/README.md` обновлён | — (как в PILOT §2) | ожидает исполнения | — |
| A5 | `diff review` | нет изменений в gate/merge поведении | `true` | ожидает исполнения | файл ревью с ревьюером и датой — при исполнении (PILOT §5 День 2) |

`manual: true` стоит только у A5 — как в PILOT §2 и как разрешает строгая схема
`mission.ts` (поле `manual` может быть только `true` при наличии).

## Допущения S1–S3

| ID | Текст | Status | Load-bearing | Evidence |
|---|---|---|---|---|
| S1 | worktree лежат в .deus/worktrees, ветки — deus/* | `unverified` | `true` | `null` (закроет recon Дня 1) |
| S2 | сессии можно перечислять и удалять через клиент | `unverified` | `true` | `null` (закроет recon; провал = D3 по PILOT Приложению B) |
| S3 | ни одна живая задача не ссылается на старый worktree | `unverified` | `true` | `null` (закроет recon Дня 1) |

Пока S1–S3 не имеют статуса `verified`/`risk` с evidence, первый change-шаг
не стартует (H1; блокер `load_bearing + unverified` в mission v1).

## Гейт завершения S0 (не приёмка продукта)

| Пункт | Статус Day0 |
|---|---|
| `SPEC.md` в корне repo, Status: draft (не confirmed) | создан в S0 |
| Evidence: `metrics.md`, `drift.md`, `acceptance.md`, `merge-ledger.md` | созданы в S0 |
| Draft `mission.json` в этой папке, DRAFT (не approved), схема `mission.ts` | создан в S0 |
| `src/` не изменён; `PLAN.md` не создан; `INDEX.md` не тронут и не закоммичен | проверяется `git status --short` после S0 (см. отчёт S0) |

Покрытие acceptance пилота на Day0: 0/5 с evidence — это нормальное стартовое
состояние, а не провал: заполнение — День 2 по PILOT §5.
