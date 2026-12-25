# STATUS: Пакет ревью и квитанции раундов (review-round)

status: done (verified 2026-12-25; verifier strata#xhigh: VERDICT pass на
C1–C8 и C10–C12; C5 — rework fail → pass; финальные фиксы F1–F8 закрыты;
`npm test` 2187/2187 exit 0, typecheck exit 0, `v2:smoke` — предсуществующий
отказ окружения)
date: 2026-12-25

## Итог

- V2 CLI получил top-level подкоманды `freeze`, `packet`, `verify`,
  `record` (`src/v2/cli.ts`, C6): stdout — компактный JSON `{ok, ...}`,
  exit 0 / exit 1 при любом отказе (fail-closed); parse-level ошибки
  review-подкоманд тоже дают JSON в stdout (F8, C12). `stats` и `--deliver`
  не добавлены — не-цели первого релиза по решению владельца
  (`SPEC.md`: «Не-цели», расхождение с `.context/deus-next-order-2026-12-23.md:26-28`
  и прежним `BACKLOG.md` разрешено в `SPEC.md`: Scope).
- Ядро `src/v2/review-round.ts` (C1): канонический снимок ревизии
  `snapshotRevision` (исключения `<task-dir>/**`, `.deus/runs/**`,
  `.context/**`, `node_modules/**`, `.git/**`), канонический `diff.txt`
  (первая строка `HEAD <sha>`, записи из `git status --porcelain`, untracked
  байтами, `BINARY`/`DELETED`) или `manifest.json` для не-git `--paths`;
  sha256; раунд ≥5 без дословного `--owner-continue` → отказ, решение
  пишется в `revision.json`; повторный freeze с отличной ревизией → отказ,
  идентичной → idempotent; выход путей за `manifestRoot` →
  `path_outside_root` (F1, C10).
- Закрытие замечаний `src/v2/review-round-closure.ts` (C2): разбор секции
  `## Закрытие замечаний`, токены `LANE#INDEX` (1-based по `findings[]`),
  формы `исправлено` / `нарушено → исправлено` / `оспорено` — каждая с
  непустым evidence после стрелки (F6, C11); fan-in: дедуп
  `(file, line ?? 0, problem)`, severity — максимум, приоритет дефекта
  `spec > environment > plan > code`; спорные находки удерживаются в
  `openDisputed` до отзыва поднявшей линией (`withdrawnFindings`).
- `packet` (C3): `packet.json` с `packetSha256`, `revisionSha256`,
  `lanes[]`, `inputs[]`; отказ при отсутствии `revision.json`, плейсхолдерах
  по точным regex из SPEC, чужих файлах в `inputs/`, отсутствии дословного
  owner-решения в `packet.md`; `inputs/` — read-only копии метода
  (`--method-baseline` целиком или `inputs/method.md`) и диффа/манифеста,
  режим `0400`, regular file, без симлинков; перегенерация запинованного
  пакета → `packet_already_pinned` (A3); `scratch/`.
- `verify` (C4): пять проверок — `packet_unchanged`,
  `inputs_unchanged` (точный набор, sha256, regular, `0400`,
  `input_mode_changed`, без восстановления прав),
  `revision_file_unchanged` (байты `revision.json` == `revisionSha256`),
  `revision_target_unchanged` (пересчёт по `target`/`--head`/`--diff-file`/
  `--paths` без `frozenAt`), `deliver_unchanged` (поле `deliver` → отказ);
  любой FAIL → exit 1 + `verify.json`, стоп до dispatch; тесты на подмену
  байтов ревизии/пакета/входов.
- `record` (C5, rework): сначала `verify`; отказы — `accepted` с находкой или
  неотозванным спором, результат не от своей линии (имя ≠ `packet.json.lanes`
  или имени файла, чужие хеши), runner-метаданные чужого потока/пакета,
  неопубликованный прогон по `run.json`; матрица статусов без голосования
  (`needs_changes` > `incomplete` > `accepted`); `blocked` с непустым
  `evidence[]` не считается содержательным «без находок» (F4, C10);
  при раунде >1 отсутствие `review-r(N-1)/receipt.json` → `missing_receipt`
  (F2, C10); проверка `run.json.reviewRound` безусловна во всех режимах
  (F7, C12); `receipt.json` с `lanes: string[]` (контракт с closure для
  раунда ≥2 — дефект попытки 1 C5), `openDisputed`, timestamps и привязкой
  к `packetSha256`/`revisionSha256`.
- Интеграция с V2 runner (C7): `run.json` хранит `reviewRound
  {taskDir, round, packetSha256, status}` с fail-closed валидацией; resume
  отказывает при изменившемся/пропавшем пакете до создания сессий; fan-out A
  раздаёт всем узлам один пакет (`packetSha256` в мета шагов); `card.json`
  не пишется — single writer `card-checkpoint.ts`.
- Инварианты и доки V2 (C8): новое правило `SYSTEM_INVARIANTS.md` —
  `invariants/stack.md` C27 (4 правила формата «правило + почему +
  проверка»), правило в `invariants/fanout.md` (внутри C17),
  `src/v2/docs/{pipelines,fanout,operations}.md`; код не менялся.
- Память и навигация (C9 — этот файл): строки `INDEX.md`/`BACKLOG.md`,
  урок в `knowledge/INDEX.md`.

Итоговые проверки (C9, одиночный прогон 2026-12-25):

| Команда | Exit | Хвост |
|---|---:|---|
| `npm test` | 0 | tests 2187 / suites 302 / pass 2187 / fail 0, duration 95695 ms (база 2067) |
| `npm run typecheck` | 0 | `tsc --noEmit`, без ошибок |
| `npm run v2:smoke` | 1 | `OpenCode service 2.6.7 matches @opencode/client 2.3.2 (major 2)`; `smoke: failed`; `error: Model unavailable: opencode-go/hy4-flash-free` — предсуществующий отказ окружения, подтверждён на baseline HEAD `24f04d9` (verification-C6, evidence-summary), не регрессия: `git diff` не меняет `--smoke`/`DEFAULT_MODEL` |

Следующий шаг — пункт 5 очереди 2026-12-23: универсальный deus под
не-кодовые задачи (метрика/счёт вместо pass/fail, необязательные `checks`,
нейтральные роли); начинать с отдельного интервью/SPEC.

## Acceptance (A1–A10)

| ID | Проверка | Вердикт / результат |
|---|---|---|
| A1 | `review-round-freeze.test.ts` + verifier C1 | 7/7 pass, VERDICT pass (`verification-C1.md`): HEAD+scope+дифф incl. untracked, не-git `--paths` манифест, раунд ≥5 без `--owner-continue` → отказ, идемпотентность повторного freeze; F1 (path traversal за `manifestRoot`) закрыт C10 (targeted 48/48) |
| A2 | `review-round-closure.test.ts` + `review-round-packet.test.ts` + verifiers C2/C3 | 18/18 + 18/18, VERDICT pass: `packetSha256`/`revisionSha256`, `inputs/` `0400` без симлинков, отказ на плейсхолдерах и без `## Закрытие замечаний` с каждым `LANE#INDEX`; F6 (evidence после стрелки у формы `исправлено`) закрыт C11 (113/113) |
| A3 | `review-round-packet.test.ts` | pass: `packet_already_pinned` (`review-round-packet.ts:303-308`) в составе 18/18 — перегенерация запинованного пакета запрещена |
| A4 | `review-round-verify.test.ts` + verifier C4 | 17/17 pass на подмене байтов, VERDICT pass; регрессия C1–C3 43/43; пять проверок, разделение file/target ревизии, `verify.json`, fail-closed |
| A5 | `review-round-record.test.ts` + verifier C5 | 36/36 pass после rework: попытка 1 — VERDICT fail (code: `receipt.json.lanes` объекты вместо `string[]`, ломало раунд ≥2), rework + стыковые тесты `record r1 → packet r2`, попытка 2 — pass; отказы `accepted` с находками, чужая линия, чужой поток/пакет, неопубликованный прогон; F2 (`missing_receipt`) — C10, F7 (безусловная проверка `reviewRound`) — C12 |
| A6 | `review-round-record.test.ts` (таблица кейсов) | pass: находка → `needs_changes`; провал/отсутствие/малформед/отмена/вопрос-only/нет обязательной проверки → `incomplete`; одна содержательная «без находок» закрывает раунд только при `unavailable` другой, обе недоступны → `incomplete`; приоритет без голосования; F4 (`blocked` с evidence → `incomplete`) — C10 |
| A7 | closure/packet/record тесты | pass: 1-based `LANE#INDEX` по `findings[]` receipt, формы строк и склейка, покрытие всех находок прошлого раунда (`round_gap` → отказ), удержание спорной находки в `openDisputed` до `withdrawnFindings` поднявшей линией |
| A8 | `cli-review-round.test.ts` + verifier C6 | 5/5 pass, VERDICT pass: подкоманды `freeze/packet/verify/record`, `--help` с секцией «Review round commands»; `stats` и `--deliver` отсутствуют (тест :259-269; `queue.stats()` — предсуществующий wake-код); F8 (parse-level JSON в stdout, live `--bogus` → `{"ok":false,"reason":"invalid_arguments"}`, exit 1) — C12 |
| A9 | `review-round-integration.test.ts` + verifier C7 | 9/9 pass, VERDICT pass: `run.json.reviewRound` (`types.ts:204`), fail-closed валидация (`pipeline.ts:112-164`), отказ resume при изменившемся/пропавшем пакете до сессий (`stack.ts:1102-1123`, 0 сессий), fan-out A — один `packetSha256` всем узлам (`stack.ts:1802-1807`), `card.json` не тронут |
| A10 | Итоговые прогоны + C8/C9 docs | `npm test` exit 0, 2187/2187 (база 2067); `typecheck` exit 0; `v2:smoke` exit 1 — предсуществующий отказ окружения; docs-дельта выполнена: `SYSTEM_INVARIANTS.md`, `invariants/{stack,fanout}.md` (C27/C17), `src/v2/docs/{pipelines,fanout,operations}.md` (verifier C8: 120/120 review-round тестов, ~45 имён инвариантных тестов найдены грепом), `knowledge/INDEX.md`, `INDEX.md`, `BACKLOG.md`, STATUS |

## Gate и verifier

- `card-gate` C1–C7: PASS (`.context/card-gate-C{1..7}.log`; check exit 0,
  red-gate сработал — красный прогон до реализации).
- `card-gate` C8: PASS (`.context/card-gate-C8.log`; docs-only `--skip-red`,
  check `npm run typecheck` exit 0).
- `card-gate` C10–C12: PASS (`.context/card-gate-C{10..12}.log`; check
  exit 0, red-gate сработал).
- `verifier` (strata#xhigh, свежие сессии): VERDICT pass, Defect class
  none — `.context/review-round-2026-12-25/verification-C{1..7,C10,C11,C12}.md`;
  C8 — `.context/code-verification-report.md` (VERDICT pass). Оригинал C6 —
  `.context/code-verification-report-review-round-c6.md`; original-ссылка C7
  в verification-C7.md ведёт на `.context/code-verification-report.md`,
  который позже перезаписан отчётом C8 (таблица C7 сохранена в
  verification-C7.md).
- C5 rework: попытка 1 — VERDICT fail (code: `receipt.json.lanes` объекты
  вместо `string[]`); после rework попытка 2 — VERDICT pass
  (`verification-C5.md`); стыковые тесты `record r1 → packet r2` добавлены.
- C9 (эта карточка): docs-only, `--skip-red`; проверки — таблица в «Итог».
- Промежуточный отчёт после C10 (`.context/review-round-2026-12-25/intermediate-review.md`,
  VERDICT: fail): F1–F4 — закрыты и подтверждены; F5 (docs-дельта/C8/C9,
  блокировал A10) — закрыт C8+C9; F6–F8 (minor) — закрыты C11/C12.
  Итоговое ревью (`.context/review-round-2026-12-25/final-review.md`,
  VERDICT: pass): A1–A10 закрыты, открытых блокеров нет. Стартовое ревью
  SPEC/PLAN: R1–R13 закрыты до кода (evidence-summary).

## Что не проверено / риски

- Живой `v2:smoke` не пройден: модель `opencode-go/hy4-flash-free`
  недоступна (exit 1) — предсуществующий отказ окружения (подтверждён на
  baseline HEAD `24f04d9`); при появлении модели команду перезапустить.
- Живого e2e полного цикла `freeze → packet → verify → record` на реальном
  репозитории нет: логика раннера покрыта unit-тестами с fake executor и
  git-фикстурами (правило AGENTS.md: живой smoke не заменяет unit-тесты).
- `changes_requested` с 0 находок при наличии `openDisputed` не прогоняется
  через `parseVerdict` (остаточный minor, verification-C5; fail-closed по
  статусам не ломается).
- Отдельного теста на resume при пропавшем пакете нет: путь проверен чтением
  кода (`stack.ts:1102-1123`, отказ до сессий); тестом покрыт изменившийся
  пакет (`review-round-integration.test.ts:270-291`).
- Один раз в C10 `npm test` дал flaky `team.test.ts:1793` (abort timing,
  2181/2182); повтор 2182/2182, финал 2187/2187 — наблюдение, не дефект.
- `ARCHITECTURE.md` (от 21.12) не описывает review-round: файл не назначен
  ни одной карточке — потенциальный пробел, решение владельца (наблюдение
  verifier C8).
- Durable-политика: task-dir не должен проходить через `git checkout`/
  упаковку, сбрасывающую режим `0400` `inputs/`; восстановление прав вместо
  отказа запрещено (SPEC) — операционное ограничение при переносе задачи.

## Артефакты

- SPEC/PLAN: `SPEC.md`, `PLAN.md` в корне репозитория (runner-owned, в
  папку задачи не архивированы; коммит/push не выполнялись). Статус задачи —
  этот файл.
- Evidence summary: `.context/review-round-2026-12-25/evidence-summary.md`
  (обновлён после финального ревью: 2187 pass, C1–C12); рекон —
  `.context/review-round-2026-12-25/recon-notes.md`.
- Verification: `.context/review-round-2026-12-25/verification-C{1..7,C10,C11,C12}.md`;
  C8 — `.context/code-verification-report.md`; C6 original —
  `.context/code-verification-report-review-round-c6.md`.
- Финальное ревью: `.context/review-round-2026-12-25/final-review.md`
  (VERDICT: pass). Промежуточный отчёт: `.context/review-round-2026-12-25/intermediate-review.md`
  (VERDICT: changes_requested, F5–F8 закрыты).
- Gate-логи: `.context/card-gate-C{1..8,C10,C11,C12}.log`.
- Коммиты: не делались (нет команды владельца); рабочее дерево содержит
  изменения C1–C12 (код, тесты, доки, задача); последний коммит `24f04d9` —
  baseline (peer-sharing 2.1, 2026-12-24).