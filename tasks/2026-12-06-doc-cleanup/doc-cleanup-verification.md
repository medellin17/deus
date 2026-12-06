# Doc cleanup verification — deus, 2026-12-06

> Независимая проверка doc-only диффа на HEAD `08b08b3`, без правок и без
> перезапуска полного suite (код не менялся). Live-модели не запускались.

## HEAD и рабочее дерево

| Параметр | Значение |
|---|---|
| `git rev-parse HEAD` | `08b08b31bb0c9b969998c74497925e0c7721fc9c` |
| `git diff --check` | exit 0, без вывода |
| Изменённых tracked-файлов | **14** |
| Untracked | **1** (`tasks/2026-11-29-deus-orchestration/STATUS.md`) |
| `SPEC.md` | diff пустой |
| `src/**` | только `src/v2/README.md` (doc), кода нет |

`git status --short`:

```text
 M .context/next-steps-deus.md
 M .opencode/agents/orchestrator-conductor.md
 M AGENTS.md
 M ARCHITECTURE.md
 M DESIGN-DECISIONS.md
 M DESIGN-LONG-HORIZON.md
 M INDEX.md
 M PLAN.md
 M README.md
 M SYSTEM_INVARIANTS.md
 M V1-ORCHESTRATOR.md
 M src/v2/README.md
 M tasks/2026-11-28-deus-runtime-p1/STATUS.md
 M tasks/2026-11-29-deus-runtime-p1b/STATUS.md
?? tasks/2026-11-29-deus-orchestration/
```

`git diff --stat`: `14 files changed, 66 insertions(+), 24 deletions(-)`.

Сверка с заявленными 14+1: **совпадает полностью**. Файлов вне заявленного
списка нет; новых untracked, кроме заявленного `STATUS.md`, нет.

## Проверка заявленных пунктов

| Заявлено | Где | Итог |
|---|---|---|
| V1 freeze: `AGENTS.md`, `README.md`, `INDEX.md`, `V1-ORCHESTRATOR.md` | все 4 файла содержат «заморожен»/«Frozen» (grep) | подтверждено, 4/4 |
| High: README — OpenCode CLI `@opencode/cli` / `opencode-ai` | `README.md` Requirements | подтверждено; `npm view @opencode/cli version` → `2.4.5` (2.x), `npm view opencode-ai version` → `1.19.6` (1.x) — текст точен |
| Medium: `ARCHITECTURE.md` — §0 V2 / §1–9 legacy, заголовок «Структура legacy V1» | banner «Область: §0 — текущий V2… §1–9 — legacy V1»; `## 8. Структура legacy V1` | подтверждено |
| Medium: `src/v2/README.md` — bonsai + таблица файлов | `bonsai/bonsai` добавлен в список явно бесплатных (совпадает с `pricing.ts:30`); 13 новых строк таблицы | подтверждено; все 13 файлов существуют в `src/v2/` |
| Medium: `.context/next-steps-deus.md` — дата/HEAD/748 | `2026-12-06`, `08b08b3`, `748/748` | подтверждено; 748/748 зафиксировано прошлым прогоном на этом же HEAD |
| Medium: `DESIGN-LONG-HORIZON.md` — untracked-ссылка | ссылка на `.context/plan-review-report-long-horizon-2026-11-23.md` заменена текстом «локальный отчёт (не входит в клон)» | подтверждено; `.context/` в `.gitignore`, файл не tracked — в клоне ссылка была бы битой |
| Medium: `SYSTEM_INVARIANTS.md` — R1 Rule/Why/Check | 6 правил переписаны в формат Rule/Why/Check | подтверждено; все 6 названных тестов найдены в `gate.test.ts` / `pipeline.test.ts` / `apply.test.ts` |
| Medium: архивные `STATUS.md` | `2026-11-28-deus-runtime-p1`, `2026-11-29-deus-runtime-p1b` — `commit: pending` → `6e71206` | подтверждено; `6e71206` существует и является коммитом обоих каталогов |
| Medium: `PLAN.md` — review done | `Review: done — .context/plan-review-report-reliability.md` | подтверждено |
| Low: `README.md` env V1-only | `OPENCODE_URL` и `GEMINI_API_KEY` помечены `(V1 only)` | подтверждено; оба используются только в V1-путях (`src/opencode-client.ts`, `src/kb/*`, `src/orchestrator.ts`), в `src/v2` нет |
| Low: `DESIGN-DECISIONS.md` banner | «пути в разделах «Код» — проектируемые…» | подтверждено |
| Low: `orchestrator-conductor.md` путь | `../../../.opencode/...` → `../skills/...` | подтверждено; новый target `.opencode/skills/agentic-orchestrator/references/pipelines/quick-reference.md` существует |
| Low: `INDEX.md` задачи/артефакты | активная задача `2026-12-03-reliability` (live matrix pending); V1 frozen; пометка `.opencode/context/*` и `data/tasks/*` | подтверждено; оба каталога существуют |
| Untracked `tasks/2026-11-29-deus-orchestration/STATUS.md` | `status: abandoned`, причина, ссылка на реальный `tasks/2026-11-30-deus-orchestration/` | подтверждено; target-каталог существует, файл без trailing whitespace и с завершающим `\n` |

## Битые ссылки и навигация

- Все локальные markdown-ссылки в изменённых файлах: проверено **35**, отсутствующих
  целей **0**.
- Отдельно `INDEX.md` целиком: 16 локальных ссылок, отсутствующих **0**.
- Ключевые новые/изменённые цели проверены вручную:
  - `../skills/agentic-orchestrator/references/pipelines/quick-reference.md` — есть;
  - `.context/plan-review-report-long-horizon-2026-11-23.md` — существует локально,
    но gitignored; поэтому замена ссылки на текст корректна для клона;
  - `tasks/2026-11-30-deus-orchestration/STATUS.md` — есть.
- Внутренние ссылки `INDEX.md → AGENTS.md / README.md / src/v2/README.md /
  ARCHITECTURE.md / SYSTEM_INVARIANTS.md / V1-ORCHESTRATOR.md` резолвятся.

## Границы: код и SPEC

- `git diff -- src/` содержит только `src/v2/README.md` (документация), ни одного
  `.ts` — кода не тронуто.
- `git diff -- SPEC.md` пуст.
- `package.json`, `deus.json`, тесты, `src/v2/*.ts` не менялись.
- Полный `npm test` намеренно не перезапускался: код на HEAD не менялся, прошлый
  прогон на этом же HEAD дал 748/748, fail 0. Это ограничение задачи, а не
  непроверенный риск.

## Наблюдения (не дефекты)

- `git diff --check` не покрывает untracked-файл `tasks/2026-11-29-deus-orchestration/STATUS.md`;
  проверен отдельно: 5 строк, без trailing whitespace, завершающий перевод строки есть.
- Фраза в `ARCHITECTURE.md` «18 агентов / 32 скилла» — исторический снимок V1,
  в тексте прямо сказано, что актуальные числа не обновляются; текущее дерево
  (24 агента, 31 скилл) этому не противоречит.
- Замена ссылки в `DESIGN-LONG-HORIZON.md` не «починка ссылки», а честное удаление
  ссылки на gitignored-артефакт; навигация от этого не страдает.

## Вердикт

**pass.** Diff строго doc-only: 14 tracked-файлов + 1 untracked `STATUS.md`, все
совпадают с заявленным списком; `src/**` изменён только в `src/v2/README.md`;
`SPEC.md` не тронут; `git diff --check` — 0; локальные ссылки (35 в изменённых
файлах, 16 в `INDEX.md`) не битые. Отклонений от заявленного объёма нет.

Defect class: none

## Что осталось непроверенным

- Полный `npm test` не перезапускался по условию задачи (код не менялся);
  evidence — прошлый прогон 748/748 на том же HEAD.
- Смысловая точность исторических V1-чисел (18 агентов / 32 скилла) не
  пересчитывалась по старому состоянию репозитория; проверено только, что текст
  явно помечен как исторический снимок.
- `git status -b` показывает синхронизацию с локальным `origin/master`; `fetch`
  не выполнялся, поэтому актуальность remote-tracking ref не гарантирована.
