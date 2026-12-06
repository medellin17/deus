# Deus doc cleanup + V1 freeze

status: done
completed: 2026-12-06
commits: pending (doc changes uncommitted)

## Результат

- Свежий аудит 2026-12-06: 18 находок (0 Critical, 1 High, 7 Medium, 10 Low).
- High: исправлена установка OpenCode CLI в `README.md`.
- Medium: маркировка `ARCHITECTURE.md` §0 V2 / §1–9 legacy; `bonsai/bonsai` в free-моделях; шапка `next-steps`; битая ссылка `DESIGN-LONG-HORIZON`; R1 в `SYSTEM_INVARIANTS`; пустой task-каталог; `commit: pending` в двух STATUS.
- Low: env V1-only, баннер `DESIGN-DECISIONS`, путь в `orchestrator-conductor.md`, строка задач и V1-артефакты в `INDEX`.
- V1 заморожен в `AGENTS.md`, `README.md`, `INDEX.md`, `V1-ORCHESTRATOR.md`; V1-дрейф осознанно не чинился.

## Evidence

- [`doc-cleanup-verification.md`](doc-cleanup-verification.md)
- `.context/doc-cleanup-verification-2026-12-06.md` — исходный отчёт.

## Следующий шаг

Нет; канон V2 актуален. Отложено: дробление `SYSTEM_INVARIANTS.md`, пересчёт исторических V1-чисел.
