# STATUS: Peer-sharing 2.1 — пассивный peer-контекст команды

status: done (verified 2026-12-24; verifier code pass; rework D-1/D-2 —
независимый верификатор DeepSeek-low r2 pass; A/B pass после снятия D1)
date: 2026-12-24

## Итог

- `deus.json` получает опциональную секцию `team.peerContext: off|summary|full`
  (дефолт `off`) с fail-closed валидацией в `loadConfig` — не-объект `team`,
  неизвестный ключ или значение вне enum роняют CLI до сессий (exit 1):
  `src/v2/config.ts` (C1).
- Новый модуль `src/v2/peer-context.ts` — детерминированный сборщик peer-блока:
  соседи только того же прогона (`shortRun(runId)` + `teamId`, self исключён,
  max attempt, baseline/scratch/чужие run не попадают), карточка/статус/ветка/
  коммиты/diffstat/заметки + 3 правила кооперации, лимит 6000 символов, без
  patch-текста, локальная деградация при сбоях чтения (C2).
- Вставка в промпт (`src/v2/team.ts`): `promptFor` получает опциональный `peer`,
  блок между diff-блоком и «Правила»; при `off` промпт байт-в-байт прежний и
  peer-чтений git/board нет (C3).
- Раннер-заметка: при `summary`/`full` итог попытки воркера публикуется заметкой
  `task/message` (≤2000 символов, один раз за попытку); виден соседям в сводке
  (C4). CLI-проброс `config.team?.peerContext ?? "off"`, новых флагов нет.
- Доки и инвариант C26: `invariants/team.md`, `SYSTEM_INVARIANTS.md`,
  `src/v2/docs/config.md`, `src/v2/docs/team.md` (C5).
- A/B: фикстура 6 карточек с общим скрытым подвохом (`normalizeKey`/`put` в
  `src/store.mjs`), протокол, скрипты seed/run/metrics/verify, живые прогоны
  A (`off`) / B (`summary`) и отчёт с числами (C6/C7).
- `DESIGN-LONG-HORIZON.md` строки про peer-sharing/2.1 не содержит —
  roadmap-сдвиг не требуется, файл не тронут.

## Rework 2026-12-24 (верификатор DeepSeek-low)

Независимая повторная проверка кода (DeepSeek-low) вернула
`VERDICT: fail` (`verification-code-deepseek-low.md`) с двумя дефектами:

- **D-1 (code, блокер).** `assemble` в `src/v2/peer-context.ts`: при одной
  переросшей записи (длинные пути файлов + широкий `COLUMNS`) страховочный
  `slice` резал хвост вместе с заголовком, правилами и маркером обрезки —
  нарушение D4 («правила и заголовок не обрезаются»).
- **D-2 (plan, Major).** При дефолтном `keepWorktrees=false` merge удаляет
  ветку задачи (`team.ts:1242-1245`), а соседи искались только по живым
  веткам → завершённая merged-задача исчезала из сводки (и её заметка не была
  видна следующей задаче и на resume); тесты маскировали разрыв через
  `keepWorktrees: true`.

Исправлено карточками C9/C10 (код `src/v2/peer-context.ts` + тесты):

- **C9 (D-1).** `assemble` резервирует оверхед структуры (заголовок + три
  правила + маркер); данные добавляются только в остаток бюджета; если не
  влезает даже первая запись — усечение самой записи с `…`; `clipUnits` не
  разрывает surrogate-пару.
- **C10 (D-2).** Соседи = живые ветки того же `shortRun(runId)` ∪ записи
  `tasks[]` текущего прогона из `team.json` (`loadTeamRun`, только
  `record.teamId === teamId`, без self); для удалённой ветки git-чтения идут
  по `commit` из записи, отображаемое имя ветки — `record.branch`; max
  attempt, при равенстве живая ветка предпочтительнее; записи без
  branch/commit пропускаются.

Новые тесты и числа (проверено повторно, одиночные прогоны):
`peer-context.test.ts` 13/13, `team.test.ts` 242/242, целевые C1–C4 327/327,
полный `npm test` 2067/2067 (exit 0), `npm run typecheck` exit 0.
Gate `ps-C9`/`ps-C10`: PASS (check exit 0, red-gate сработал).

Вердикты:

- Первичный независимый verifier кода (C1–C4): VERDICT pass —
  `verification-code.md` (без изменений).
- Независимый verifier DeepSeek-low, раунд 1: VERDICT fail (D-1/D-2) —
  `verification-code-deepseek-low.md`; раунд 2 после C9/C10: VERDICT pass
  (`Defect class: none`) — `verification-code-deepseek-low-r2.md`.
- Verifier A/B (C6/C7): VERDICT pass после перепроверки D1 —
  `verification-ab.md` (без изменений в rework).

## Acceptance (A1–A9)

| ID | Проверка | Вердикт / результат |
|---|---|---|
| A1 | `config.test.ts` | 31/31 pass: парсинг off/summary/full, дефолт off, fail-closed (не-объект `team`, неизвестный ключ, значение вне enum) — ошибка `loadConfig` до сессий; `npm run typecheck` 0 |
| A2 | `team.test.ts` + verifier | pass: `off` байт-в-байт (явный `off` == неявный `undefined`, якорная строка против базы, нет `task/message` и peer-чтений) |
| A3 | `peer-context.test.ts` + `team.test.ts` + verifier | pass: блок при summary/full (соседи того же run+team; self/другой run/чужая команда/baseline/scratch исключены; 3 правила; `full` богаче и без patch-текста); rework: merged-сосед виден только из записи `team.json` (ветка удалена — коммит по `commit`), чужой `teamId`/self отсекаются, записи без branch/commit пропускаются (`peer-context.test.ts`); r2-вердикт pass |
| A4 | `peer-context.test.ts` | 13/13: детерминизм (два вызова побайтово равны, порядок по taskId), обрезка ≤6000 с маркером, длинные поля усечены; rework: одна переросшая запись → заголовок/правила/маркер целы, усечена только запись с `…`; 35 соседей → правила и маркер; `clip` не рвёт surrogate-пару |
| A5 | `team.test.ts` + `cli-team.test.ts` | pass: заметка один раз за попытку, ≤2000, пустой текст — нет, ошибка `addMessage` не ломает задачу, итог виден соседям; при `off` заметок нет |
| A6 | `team.test.ts` (resume) + verifier | pass: тот же runId, соседи прошлых попыток видны, завершённые не перезапущены, новых полей в `team.json`/`run.json` нет; rework: дефолтный `keepWorktrees=false` — merged-сосед с удалённой веткой виден следующей задаче и на resume (`team.test.ts`); r2-вердикт pass |
| A7 | `team.test.ts` + verifier (код) | pass: checks/gate/вердикты не зависят от peer, worktree и схемы артефактов не изменены; VERDICT pass |
| A8 | A/B + verifier (A/B) | VERDICT pass после снятия дефекта D1 (строка «Заметки» round1 приведена к артефактам: A `4 (0 воркеров + 4 conflict)`, B `10 (6 воркеров + 4 conflict)`); остальные числа/условия/ограничения сверены |
| A9 | C5/C8 | C26 в `invariants/team.md`/`SYSTEM_INVARIANTS.md`, доки `docs/{config,team}.md`, DESIGN-PEER-SHARING §3-пометка + §8 (rework — §8), задача в `tasks/`, INDEX/BACKLOG, урок в `knowledge/patterns.md`; `npm test` 2067/2067, typecheck 0 |

Полный прогон (одиночный, по verifier; числа после rework C9/C10):
`npm test` — exit 0, 2067/2067; `npm run typecheck` — exit 0.
Целевые тесты C1–C4 — 327/327.

## Gate и verifier

- `card-gate` ps-C1..C11: PASS (`.context/card-gate-ps-C1..C8.log`; rework —
  `.context/card-gate-ps-C9.log`, `.context/card-gate-ps-C10.log`,
  `.context/card-gate-ps-C11.log`; check exit 0, red-gate сработал).
- `verifier` (код C1–C4, независимый): VERDICT pass —
  `.context/peer-sharing-2-1-2026-12-23/verification-code.md`.
- `verifier` rework (независимый, DeepSeek-low): раунд 1 VERDICT fail
  (D-1/D-2) — `.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low.md`;
  раунд 2 после C9/C10 VERDICT pass (`Defect class: none`) —
  `.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low-r2.md`.
- `verifier` (A/B C6/C7, независимый): VERDICT pass после перепроверки D1 —
  `.context/peer-sharing-2-1-2026-12-23/verification-ab.md` (в rework не
  менялся).

## Результаты A/B — round2 (основной, чистая фикстура)

Условия: фикстура 6 карточек (alpha/beta/gamma/delta/epsilon/zeta) с общим
скрытым подвохом (`normalizeKey`/`put` в `src/store.mjs`); round2 — реестр
`src/features/index.mjs` обнаруживает модули динамически (общий файл не правят);
модель `subq/subq-savant-latest#high` (решение владельца; `#max` недоступен);
`--no-max-cost --team-parallel 3 --team-max-attempts 2`; порядок A→B;
единственная разница — `team.peerContext` (`off` vs `summary`).

| Метрика | A (`off`) | B (`summary`) |
|---|---|---|
| merged/всего | 6/6 | 6/6 |
| Попытки | 6 (все attempt=1) | 6 (все attempt=1) |
| Токены in/out/reasoning/cache | 110640 / 7380 / 1862 / 972288 | 134710 / 9314 / 2332 / 1008896 |
| Время | 60 с | 77 с |
| Заметки `task/message` | 0 | 6 |
| Упоминания `normalize` в заметках | 0 | 2 |
| Cost USD | 0 (`costKnown: false`) | 0 (`costKnown: false`) |

Вывод (честно, без обобщений сверх данных): **неотличимо** — метрика закрытых
карточек насыщена (потолок 6/6 у обоих плеч), на ней режим не различим; знак
разницы токенов неустойчив между round1 и round2 (n=1 на плечо, вариативная
latest-модель). Механизм sharing в B технически сработал (6 заметок опубликованы,
epsilon раздал подход соседям), но влияние на результат измерить нельзя.

История:

- **round1** (общий `src/features/index.mjs`, ручная регистрация): merged 2/6 у
  обоих плеч, все 4 review — `merge conflict: src/features/index.mjs` (артефакт
  фикстуры, не эффект режима); заметки A 4 (0 воркеров + 4 conflict), B 10
  (6 воркеров + 4 conflict); токены A 124745/9316/2296/970112, B 122653/8982/
  2811/999040. Фикстура переведена на динамическое обнаружение; round1 сохранён
  в `ab/result/round1-shared-index/`.
- **blocked-max-variant**: две попытки плеча A на `subq/subq-savant-latest#max` —
  exit 2, 6/6 blocked (`Variant unavailable for subq/subq-savant-latest: max`);
  решение владельца — оба плеча на `#high` (smoke ok). Артефакты в
  `ab/result/blocked-max-variant/`.

Ограничения: 1 прогон на плечо (n=1), n=6 карточек; вариативность модели/
провайдера — знак токенов неустойчив; `full` живьём не гонялся (покрыт
unit-тестами); cost 0 USD при `costKnown: false` — сравнение по стоимости
невозможно; тексты сессий не сохранены — «использование чужого» оценено только
косвенно (хроника заметок); порядок фиксирован A→B, плечи разведены на ~4 с.

## Что не проверено / риски

- Влияние peer-контекста на результат на насыщенной фикстуре не измеримо —
  для различимости нужен подвох, вызывающий реворк (урок —
  `knowledge/patterns.md`, запись 2026-12-24).
- ~~Страховочный путь `assemble` при одиночной записи > 6000 символов~~ —
  снят: исправлено C9 (D-1), путь покрыт тестами (переросшая запись, 35
  соседей, surrogate-границы).
- `board.events` при чтении заметок использует дефолтный `limit = 100`
  (наблюдение r2-верификатора): при >100 событиях после заметки она может
  выпасть из сводки; в обычном потоке риск низкий.
- `git log -n K` включает baseline-коммит, если на ветке меньше K коммитов
  (наблюдение r2-верификатора; соответствует прежнему формату).
- Первая blocked-попытка `#max` перезаписана повтором (verifier N2).
- Одинаковость baseline фикстуры подтверждена сравнением деревьев, а не одним
  git-sha (у каждого плеча свой SHA, verifier N3).

## Артефакты

- SPEC/PLAN: рядом (эта папка). Статус задачи — этот файл.
- Evidence кода: `.context/peer-sharing-2-1-2026-12-23/verification-code.md`.
- Evidence rework (DeepSeek-low):
  `.context/peer-sharing-2-1-2026-12-23/verification-code-deepseek-low.md`
  (r1, fail) и `…-r2.md` (r2, pass после C9/C10).
- Evidence A/B: `.context/peer-sharing-2-1-2026-12-23/verification-ab.md`;
  фикстура/протокол/скрипты/результаты — `.context/peer-sharing-2-1-2026-12-23/ab/`
  (`PROTOCOL.md`, `REPORT.md`, `result/{A,B}`, `result/metrics.{json,md}`,
  `result/round1-shared-index/`, `result/blocked-max-variant/`);
  рекон — `.context/peer-sharing-2-1-2026-12-23/recon-notes.md`.
- Gate-логи: `.context/card-gate-ps-C1..C11.log`.
- Коммиты: не делались (нет команды владельца); рабочее дерево содержит
  изменения C1–C11 (код, тесты, доки, задача); последний коммит `b57eff7` — до
  прогонов A/B.