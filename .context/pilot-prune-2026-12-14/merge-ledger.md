# Пилот `--prune` — merge ledger (Day0, 2026-12-14)

> Регламент — PILOT §5 (День 2: финальный gate + post-gate, merge) и §9 C4
> (rollback по ledger в обратном топологическом порядке). Секреты не пишутся.

## Записи merge

Merge-пилота в Day0 нет: код не писался, ветки не смержены, коммитов пилота нет.
Строки появятся при исполнении (порядок откатывается строго обратный).

| # | Merge-коммит | Задачи пилота | Gate / post-gate | Откат (`git revert` в обратном порядке) |
|---|---|---|---|---|
| — | — | — | — | — |

## Baseline (не merge пилота)

| Поле | Значение |
|---|---|
| HEAD на Day0 | `29a36b8c23fcff599c6232677b031c10987e5940` (`feat(mission): enforce auto-run mission contract`) |
| Грязный файл до baseline | ` M INDEX.md` (1 строка, `:32`) — Day0-исключение из `metrics.md`; в S0 не трогается, не коммитится и в ledger как merge пилота не входит |
| `src/` на Day0 | не изменён (`git status --short -- src/` пуст на момент S0-проверки) |

## Процедура (на будущее, PILOT §5 День 2)

1. Финальный gate + post-gate до merge; каждая запись — только после зелёного gate.
2. Rollback drill: отдельный worktree с symlink `node_modules` (не голый клон),
   `git revert -m 1 --no-edit <commit>` по одному в обратном порядке ledger,
   после каждого — `npm test` или быстрый smoke; конфликт — зафиксировать и стоп.
3. Целевое время rollback — ≤30 мин (метрика PILOT §6, `metrics.md`).
