# Верификация C3 phase 1 — заметка человеку

> Задача: `2026-12-06-board-ideas`, phase 1, карточка C3
> База: HEAD `60c3c8f` + незакоммиченные C1–C3
> SPEC: `SPEC.md` §5.2, §9; PLAN: `PLAN.md` C3, `Status: accepted — phase 1`
> Проверял: независимый верификатор; код/тесты/SPEC/PLAN не правились

**Verdict: pass**

Разбор карточки C3 (событие `task/human-message`, `addHumanMessage`/`humanMessages`,
`promptFor`, `--board-message`, заметки `--board`, `block → message → retry`)
прошёл. Acceptance-пункты §9 «Заметка» закрыты, кроме `awaiting_spec`: этого
статуса ещё нет в схеме, его проверка назначена C5 и в C3 не входит.

```text
Defect class: none
```

## 1. Команды и evidence

| # | Команда | Exit | Результат |
|---|---|---|---|
| 1 | `node --import tsx --test src/__tests__/v2/board.test.ts src/__tests__/v2/team.test.ts src/__tests__/v2/cli-board.test.ts src/__tests__/v2/cli-team.test.ts` | 0 | `tests 180`, `pass 180`, `fail 0`, `skipped 0`, `duration_ms 13536.57` |
| 2 | `npm run typecheck` (`tsc --noEmit`) | 0 | без ошибок |
| 3 | `npm run build` (`tsc --noEmit`) | 0 | без ошибок |
| 4 | `npm test` (весь suite) | 0 | `tests 791`, `suites 121`, `pass 791`, `fail 0`, `skipped 0`, `duration_ms 15323.99` |
| 5 | `git diff --check` | 0 | пусто |
| 6 | `git status --short` | 0 | только ожидаемые C1–C3 и untracked `SPEC.md`/`PLAN.md` |

Хвост targeted-прогона:

```text
ℹ tests 180
ℹ suites 14
ℹ pass 180
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

Хвост полного прогона:

```text
ℹ tests 791
ℹ suites 121
ℹ pass 791
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

`git status --short`:

```text
 M src/__tests__/v2/board.test.ts
 M src/__tests__/v2/cli-board.test.ts
 M src/__tests__/v2/lead.test.ts
 M src/__tests__/v2/team.test.ts
 M src/v2/board.ts
 M src/v2/cli.ts
 M src/v2/team.ts
?? PLAN.md
?? SPEC.md
?? src/__tests__/v2/board-graph.test.ts
?? src/v2/board-graph.ts
?? src/v2/board-ready.ts
```

Рабочее дерево содержит C1–C3 одновременно (`board-ready.ts`,
`board-graph.ts`, `dependsOnValid` — C1/C2; `task/human-message` — C3).
Карточка C3 отмечена `Status: [x] done`, C4/C5 — нет.

## 2. Acceptance C3 (SPEC §9 «Заметка»)

| Критерий | Вердикт | Evidence |
|---|---|---|
| `--board-message` пишет ровно `task/human-message`; `task/message` от раннера остаётся отдельным | PASS | `board.test.ts`: `records a human message in any status without changing it` — типы событий `["task/human-message", "task/message"]`; `cli-board.test.ts`: `taskEventTypes(dir, taskId) === ["task/created", "task/human-message"]`; ручной smoke: в БД `task/human-message`, payload `{"text":"fix the test"}`, actor `me` |
| Статус не меняется | PASS | `done`: тест в `board.test.ts`; `blocked`: integration-тест в `team.test.ts`; `cancelled`: ручной smoke через `openBoard` (`statusBefore=cancelled`, `statusAfter=cancelled`, `claim=null`, `lease=null`, `attempt=1`); `backlog`: CLI-тест + ручной smoke (`status=backlog`) |
| Сообщение разрешено на `blocked`/`done`/`cancelled`/`awaiting_spec` | PASS для `blocked`/`done`/`cancelled`; `awaiting_spec` — отложено | `awaiting_spec` появляется только в C4 (схема v6) и C5 (переходы); `SCHEMA_VERSION = 5`, в `board.ts`/`team.ts` строки `awaiting_spec` нет. Проверка `awaiting_spec` заявлена в C5 (rework Minor 2) |
| Пустой текст / неизвестный id → exit 1, события нет | PASS | CLI: `rejects an empty message and an unknown task without writing an event` — exit 1, `invalid_input`/`not_found`, `countEvents` не изменился; API: `invalid_input` и `not_found` в `board.test.ts` |
| `block` → `--board-message` → `retry` → промпт содержит заметку до `Цель:` | PASS | `team.test.ts`: `puts a human note after block and retry before the goal`; fake executor получил 1 промпт, `indexOf(note) < indexOf("Цель:")`, `result.merged === 1` |
| `gate failed: …` из `task/message` в промпт не попал | PASS | тот же integration-тест: `assert.doesNotMatch(prompts[0], /gate failed:/)`; в БД оба события есть (`task/message` и `task/human-message`), но промпт читает только `task/human-message` |
| `--board` показывает до 3 заметок; после рестарта они на месте | PASS | CLI-тест добавляет 4 заметки, печатаются 2-я, 3-я, 4-я, первая отсутствует; каждый вызов CLI — отдельный процесс/повторное открытие БД; ручной smoke: `--board` в новом процессе показал `note [me, …]: fix the test` |
| `--board-message` без `.deus` → `not_found`, exit 1, `.deus`/`board.db` не созданы | PASS | CLI-тест `returns not_found for --board-message without creating .deus`; ручной smoke: exit 1, `error: not_found: board is not created yet: …/.deus/board.db`, `test -e .deus` → `no` |
| `--board-message` не создаёт сессию, wake-событие или расход | PASS (по коду и БД-smoke) | `addHumanMessage` вызывает только `recordEvent` (`task/human-message`); ручной smoke: после двух заметок `wake_events=0`, `wake_batches=0`, `board_tasks=1`, событий ровно +1 на заметку; `.deus` содержит только `board.db*`, файлов сессий нет |
| `--board` остаётся read-only | PASS | CLI-тест `adds a human note, keeps the status and shows it after a restart` сравнивает `countEvents` до/после `--board`; ручной smoke: `events=3` до и после `--board`, `user_version=5` не менялся |

### Дополнительно проверено вручную

```text
$ node --import tsx src/v2/cli.ts --board-message "hello" --board-id bt-ghost --cwd <tmp>
error: not_found: board is not created yet: <tmp>/.deus/board.db   # exit 1
.deus_exists=no

$ node --import tsx src/v2/cli.ts --board-message "fix the test" --board-id bt-… --board-actor me --cwd <tmp>
task bt-…: note added                                                # exit 0

$ node --import tsx src/v2/cli.ts --board --cwd <tmp>
team main (team-…) — active
  [backlog] bt-… smoke (attempt 1)
    note [me, 2026-12-06T19:29:35.047Z]: fix the test
recent events:
  … task/created …
  … task/human-message … (me)                                       # exit 0
```

Актор по умолчанию проверен отдельной заметкой без `--board-actor`: в БД
`actor = 'main'`.

## 3. Границы C3

- **C4/C5 не начаты.** `src/v2/store.ts` не изменён (`git diff --stat` пуст),
  `SCHEMA_VERSION = 5`, `BoardStatus` не содержит `awaiting_spec`, в
  `board.ts`/`team.ts` нет `awaiting_spec`. Статусы C4/C5 в `PLAN.md` — `[ ]`.
  Упоминания `awaiting_spec` в `board-graph.ts`/`cli.ts` относятся к C2-фильтру
  графа и к уже существующей stack-фазе, не к board-статусу C4/C5.
- **C3-дифф не выходит за карточку.** Изменены только `Files` C3:
  `board.ts`, `team.ts`, `cli.ts`, `board.test.ts`, `team.test.ts`,
  `cli-board.test.ts`. `lead.test.ts` (+1 строка) — фикстура C1
  (`dependsOnValid`), не C3.
- **`SPEC.md`/`PLAN.md` не тронуты кроме отметки C3.** Оба файла untracked,
  git-истории для сравнения нет. Проверено состояние: C3 `[x]`, C4/C5 `[ ]`,
  `Status: accepted — phase 1`; содержимое C3 совпадает с заявленным
  исполнителем. Историческое утверждение «кроме C3» git-средствами
  подтвердить нельзя.
- **`task/message` не читается промптом.** `grep -n "task/message"
  src/v2/team.ts` → exit 1 (совпадений нет). Промпт собирается только из
  `reworkNotes` (`task/reworked`) и `humanNotes` (`board.humanMessages`,
  `task/human-message`).

## 4. Регрессии и контракты

- **Интерфейс `Board`.** Добавлены `addHumanMessage`/`humanMessages`; типы и
  единственная реализация `SqliteBoard` согласованы (`tsc --noEmit` = 0).
  `addMessage` не переиспользован и не изменён: раннерские `task/message` в
  `team.ts:874`, `team.ts:1030`, `team.ts:1676`, `team.ts:1702`,
  `sessions.ts:804` сохраняют прежний тип.
- **`promptFor`.** Приватная функция, единственный вызов обновлён
  (`runTask`); `reworkNotes` и порядок заметок не изменены. `resultSummary`
  подставляется только при `notes.length === 0 && human.length === 0` —
  соответствует SPEC.
- **v5 read-only.** `--board` и `--board-message`-probe используют
  `openBoard(..., { readonly: true })`; ручной smoke на v5 (`user_version=5`)
  не изменил `user_version` и число событий. Миграция v5→v6 не запускалась.
- **Полный suite.** 791/791 pass, включая старые board/team/wake/resume тесты;
  регрессий не выявлено.
- **Скрытое состояние/гонки.** `humanMessages` — read-only `SELECT` по
  `board_events` (`id DESC LIMIT`), `addHumanMessage` — одна транзакция
  `write()`: `mustTaskRow` + `recordEvent`. Второго писателя статуса нет.
  Остаётся узкое TOCTOU-окно между read-only probe и writable-открытием в
  `runBoardMessage`; удаления задачи в API нет, практического сценария не
  обнаружено.

## 5. Замечания (non-blocking, не влияют на verdict)

1. **Буквальный `--wake*`.** Парсер отклоняет с `--board-message` только
   `--wake`, `--wake-status`, `--wake-register`; модификаторы
   `--wake-max-cost`/`--wake-max-steps`/`--wake-max-wall-ms`/
   `--wake-coalesce-ms` проходят и игнорируются. Это существующее поведение
   CLI (они и без `--wake` не валидируются), acceptance C3 не задет.
2. **Режимы, диспетчеризуемые раньше.** `--board-message` вместе с
   `--team-add`/`--smoke`/`--plan-only`/`--from-plan` не отклоняется: эти
   режимы обрабатываются в `main()` раньше и заметка молча не пишется. В
   списке взаимоисключений SPEC §5.2 их нет, поэтому это замечание, а не
   невыполненный критерий.
3. **Порядок заметок в `--board`.** Для последних трёх печать идёт от старой к
   новой (`reverse` после `id DESC`). SPEC не фиксирует порядок, только
   «до 3 последних».
4. **Текст блока промпта.** При наличии только человеческой заметки блок
   начинается с «Предыдущая попытка отклонена…». SPEC называет блок
   «предыдущая попытка / указания человека», так что это допустимо, но
   формулировка может вводить агента в заблуждение.

## 6. Что не проверено и почему

- **`awaiting_spec` для `--board-message`.** Статуса нет в схеме v5; тест
  назначен C5 (PLAN, rework Minor 2). Проверить сейчас нельзя без нарушения
  границы C3.
- **Живой платный прогон / `--team-run` с реальной моделью.** Запрещён
  условиями проверки; `block → message → retry` проверен fake executor.
- **Реальный промпт OpenCode-сессии.** Проверен только текст, переданный
  fake executor; фактическая доставка в сессию не входит в C3 (non-goal
  `messageTask`).
- **Историческая неизменность `SPEC.md`/`PLAN.md`.** Файлы untracked, базы для
  diff нет; проверено только текущее состояние (C3 `[x]`, C4/C5 `[ ]`).
- **Конкурентная гонка probe→writable open.** Не воспроизводилась; удаления
  задач в API нет.
