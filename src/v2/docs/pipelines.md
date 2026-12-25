# Пайплайны

| Пайплайн | Шаги | Когда |
|---|---|---|
| `build` | `plan` → `implement` → `review` | Новая фича или изменение |
| `fix` | `investigate` → `fix` → `verify` | Баг с неизвестной причиной |
| `audit` | `survey` → `audit` → `synthesize` | Аудит без изменений в коде |
| `auto` | план от LLM-планировщика | Нестандартная задача |
| `stack` | `architect/discover` → SPEC approval → planner → plan review → card implement → gate → verify → close | Role-based процесс с явным подтверждением SPEC и PLAN |

`plan`, `investigate`, `survey`, `review`, `verify`, `audit`, `synthesize` работают
с запретом на `edit`, `shell` и `subagent`. Реализация (`implement`, `fix`) получает
полный доступ, но её действия ограничены permission-политикой и worktree.

## Stack pipeline: discover, SPEC approval, plan review, cards и close

```bash
npm run v2 -- --cwd /path/to/project --pipeline stack "Нужно переработать загрузчик конфигов"
```

После discover команда завершается с кодом `2` в `awaiting_spec` и печатает готовую
команду продолжения. После правки `SPEC.md`:

```bash
npm run v2 -- --cwd /path/to/project --pipeline stack \
  --resume run-20261129T120000000Z --approve-spec
```

`--approve-spec` добавляется только для `awaiting_spec`; resume уже утверждённого
checkpoint выполняется без него. Если исходный run запускался с явным `--model`,
команда resume сохраняет его и не подменяет role-profile моделями.
`--pipeline stack` нельзя комбинировать с
`--plan-only`, `--from-plan`, `--direct` или `--agent`: stack сам выбирает пять
ролей и не должен молча игнорировать эти флаги.

В карточках C3–C5 реализован полный stack lifecycle:

1. Runner резолвит пять ролей из живого списка агентов OpenCode.
2. `architect` работает read-only и возвращает один JSON-объект с `spec_markdown`
   и `questions`.
3. Runner сам атомарно пишет `SPEC.md` в worktree и checkpoint
   `.deus/runs/<runId>/run.json`; фаза становится `awaiting_spec`, статус — `waiting`.
4. Код выхода — `2`. В консоль печатается готовая команда resume с `--approve-spec`.
5. Пользователь может поправить `SPEC.md` в worktree. `--approve-spec --resume`
   переписывает строку `Status:` в шапке на `confirmed` (если строки нет — добавляет
   её), затем считает SHA-256 уже утверждённых байтов и сохраняет approval timestamp/hash;
   сразу продолжается `planning`. Открытые вопросы архитектора печатаются, пишутся в
   `questions.md` и передаются planner как принятые допущения. Изменённый после approval
   SPEC блокирует следующий resume.
6. `planner` возвращает `StackPlan` из 1–8 карточек. Восемь — потолок, а не цель:
   planner просят резать по смыслу, чтобы карточка помещалась в одну сессию
   implementer'а (`mechanical` — один связный дифф, обычно 1–3 файла). План из
   9+ карточек — plan-дефект: один rework с просьбой объединить карточки, второй
   такой план останавливает run как `blocked`. Этот rework не тратит бюджет
   reviewer'а (`planLimitRework` отдельно от `planRework`). Для `kind: mechanical`
   поле `files` обязательно (литеральные относительные пути без glob); для
   `exploratory` оно по-прежнему опционально. Свежий план с mechanical без `files` —
   отдельный plan-дефект: один `planScopeRework` с просьбой заполнить scope, второй
   такой план подряд — `blocked`. Три флага перепланирования независимы, каждый
   считает только свой источник дефекта (D7): `planRework` (reviewer),
   `planLimitRework` (потолок карточек), `planScopeRework` (scope) — комбинации
   разных источников достижимы и каждый даёт свой rework. Runner атомарно пишет
   `PLAN.md` и `plan.json`, сохраняет plan hash и передаёт план `reviewer`. Prompt
   явно исключает runner-owned `SPEC.md`, `PLAN.md`, `plan.json` из diff карточек
   и критериев чистоты git.
7. `pass` переводит checkpoint в `implementing`. `changes_requested` возвращает
   findings planner один раз; второй `changes_requested` или `blocked` останавливает
   run. Невалидный plan/verdict — `failed`, а не implicit pass (исключение — план
   сверх потолка карточек: это один rework, а не падение).
8. После `pass` runner выполняет карточки линейно. Каждая получает отдельный
   `implement-<card-id>` шаг с утверждёнными SPEC/PLAN и контекстом карточки.
   `kind: mechanical` исполняет `implementer-local`, остальные — платный
   `implementer`. Если mechanical-карточке не хватает агента или его модели,
   run падает `failed` до reviewer и до сессии.
9. Перед каждой paid-попыткой сохраняется fingerprint worktree. Runner-owned
   `SPEC.md`, `PLAN.md`, `plan.json` и `.deus/**` не считаются изменением карточки;
   при объявленном `card.files` (независимо от `kind`) после implement-сессии и до
   `runGate` раннер сверяет множество изменённых путей со scope: путь вне `files`
   (запись `files[i]` покрывает точный путь и его поддерево `dir/**`) — провал gate
   с именами чужих файлов в feedback, в рамках общего лимита `gate_fail=2`
   (`gateAttempt`, две попытки всего), без verifier и без траты `cardRework`;
   второй выход за scope — stop (`failed` в полном stack, `blocked` в card-stack —
   расхождение терминального статуса унаследовано). Baseline карточки
   (`preCardBaseline`: пути + хеши содержимого грязных файлов) снимается один раз при
   входе в карточку и дальше только копируется — на retry, pending-resume,
   эскалации, verifier-rework и replanning не переснимается, поэтому нарушение не
   «отмывается» повтором; `undefined` (не захвачен) ≠ `[]` (захвачен на чистом
   worktree), а пред-грязный файл вне scope с изменившимся хешем или удалённый —
   нарушение. Нет `files` у карточки или нет git/HEAD — сверка пропускается,
   поведение прежнее. Перед платной implement-сессией выполняется preflight
   executable gate-команд из `options.checks` (подробно — [config.md](config.md)):
   включая escalated mechanical и каждую gate-retry платную попытку; локальная
   mechanical-сессия и close-сессия запускаются без preflight;
   пустой diff в git-worktree даёт `step produced no changes`. После plan-rework
   это требование для пересмотренной карточки снимается: дефект был в карточке,
   а gate и verifier остаются. После эскалации локала `requireChanges` тоже
   снимается: локал мог оставить частичный diff.
10. После implement запускается существующий gate с baseline. Gate retry имеет
    отдельный лимит попыток и не расходует verifier rework. Verifier получает
    SPEC, PLAN, diff с содержимым новых файлов, gate evidence и строгий verdict
    contract с полем `defect`.
11. `defect` разветвляет verifier-вердикт:
    - `code` — `changes_requested` возвращает карточку implementer один раз;
    - `plan` — фаза `replanning`: planner пересматривает ровно одну карточку,
      targeted reviewer проверяет только её, затем implementer получает новую
      карточку. Это отдельный `cardPlanRework` 0→1, `cardRework` не тратится;
      промпт перепланирования требует непустой `files` для mechanical, и
      `assertMechanicalScope` применяется только к пересмотренной карточке после
      merge (легаси-соседние карточки без `files` перепланирование не блокируют);
    - `spec`/`environment` — run останавливается `blocked` без planner и кода;
    - `blocked` останавливает run; повторный plan-дефект по карточке — `blocked`.
12. Implementer может вернуть машинный `BLOCKED` с `defect: impossible|plan|spec`;
    локал использует `needs-exploration`. Любой блокер локала — эскалация: та же
    карточка один раз уходит платному `implementer`, без траты `cardRework` и
    `cardPlanRework`, с сохранённым `escalationFeedback`. `needs-exploration` от
    платного трактуется как `plan`; `impossible`/`plan` уходят в `replanning`,
    `spec` — в `blocked`; частичный diff не считается выполнением карточки.
    Эскалация сбрасывает `gateAttempt` и не даёт ложный `produced no changes`.
13. `PLAN.md`/`plan.json` пишет только runner и только после targeted review pass:
    до этого старый принятый план и его hash остаются валидными для resume.
    Planner обязан сохранить goal, порядок, id и все нетронутые карточки; иначе
    run закрывается `blocked`, а не принимает переписанный план.
14. После последней карточки implementer выполняет close: документация и
    инварианты без обязательного diff и без preflight (close-сессия preflight не
    получает). Runner сам пишет `close-report.md`, ещё раз
    проверяет hashes и gate, и только затем возвращает `succeeded` в CLI.
15. Apply вызывается существующим CLI только после `succeeded` и повторной проверки
    SPEC/PLAN hashes. `waiting`, `blocked`, `failed` и `interrupted` не коммитят,
    не мержат и не принимают изменения.

Обычный `--resume` без `--approve-spec` не повторяет завершённые discover, planner,
reviewer, карточки и close. Незавершённая paid-попытка повторяется с сохранёнными
`attempt`, `priorCost` и `costKnown`; gate feedback и verifier findings остаются в
checkpoint. SPEC/PLAN hashes проверяются перед review, implement, verify, close и
apply.

StackPlan — отдельная схема карточек `id/title/why/what/how/dependsOn/degradation/checks/rollback/files`
плюс optional `kind: mechanical|exploratory`; `files` обязателен для mechanical в
свежем плане planner (см. шаг 6 выше) и опционален для exploratory. Она не использует legacy `PlanStep`;
runner выбирает исполнителя по `kind`, но `PLAN.md` с карточками остаётся
runner-owned. Старые `build/fix/audit/auto` не меняют поведение.

## Пакет ревью и квитанции раундов (review-round)

Ревью привязано к конкретной ревизии и машино-проверяемо:
`freeze → packet → verify → record`. Это top-level подкоманды V2 CLI, не шаги
пайплайна:

```bash
npm run v2 -- --cwd <project> freeze --task-dir <dir> --round N --target <repo> [--paths p1,p2,...] [--owner-continue "<решение>"]
npm run v2 -- --cwd <project> packet --task-dir <dir> --round N --file <packet.md> [--method-baseline <dir>] [--lanes id1,id2,...]
npm run v2 -- --cwd <project> verify --task-dir <dir> --round N [--head <sha>] [--diff-file <path>] [--paths p1,p2,...]
npm run v2 -- --cwd <project> record --task-dir <dir> --round N --status accepted|needs_changes|incomplete
  --lane <lane>:<status>:<result>[:<meta>] ... [--unavailable <lane> ...]
```

Каждая команда печатает один компактный JSON `{ok, ...}` в stdout; exit `0` при
успехе, exit `1` при любом отказе (fail-closed), включая parse-level ошибки
аргументов.

- `freeze` замораживает ревизию в `<task-dir>/review-rN/revision.json`:
  git-режим — HEAD, scope и канонический `diff.txt` (включая untracked) с
  `diffSha256`; не-git с `--paths` — `manifest.json` с `manifestSha256`.
  Повторный freeze с отличной ревизией отказывает, с идентичной — idempotent.
  Раунд ≥5 без непустого `--owner-continue` отказывает; решение дословно
  пишется в `revision.json`.
- `packet` запиновывает один пакет раунда: `packet.json`
  (`packetSha256`, `revisionSha256`, `lanes[]`, `inputs[]`), канонический
  `packet.md`, read-only `inputs/` (метод + дифф/манифест, режим `0400`, без
  симлинков, без переиспользования) и `scratch/`. Перегенерация запинованного
  пакета — отказ `packet_already_pinned`. `packet.md` обязан содержать
  `## Закрытие замечаний` с адресным закрытием каждой находки прошлого раунда
  `LANE#INDEX` (формы `исправлено` / `нарушено → исправлено` / `оспорено` с
  непустым evidence после стрелки); при `--owner-continue` решение должно
  встречаться в `packet.md` дословно.
- `verify` перед dispatch сверяет байты: `packet_unchanged`,
  `revision_file_unchanged` и `revision_target_unchanged` (две отдельные
  проверки ревизии), `inputs_unchanged` (точный набор, sha256, regular files,
  `0400`, без симлинков) и `deliver_unchanged`. Любой FAIL — `verify.json` с
  перечнем провалов и отказ.
- `record` сначала вызывает `verify`, затем сводит результаты линий
  (`<lane>.json`) в `receipt.json` (привязка к хешам, `openDisputed`,
  timestamps) и `Verdict`; спорная находка удерживается до отзыва поднявшей
  линией.

Артефакты раунда — в `<task-dir>/review-rN/`: `revision.json`,
`diff.txt`/`manifest.json`, `packet.md`, `packet.json`, `inputs/`, `scratch/`,
`<lane>.json`, `verify.json`, `receipt.json`.

Интеграция с runner: `run.json` хранит привязку
`reviewRound: {taskDir, round, packetSha256, status}`; resume отказывает до
любого шага при изменившемся пакете и при перепривязке к другому task-dir/
раунду. `card.json` не пишется (single writer — `card-checkpoint.ts`).
Durable-политика: task-dir не должен проходить через `git checkout`/упаковку,
сбрасывающую режим `0400`; восстановление прав вместо отказа запрещено.

Не реализованы в первом релизе: `stats`, `--deliver` и `scaffold` — `packet.md`
формируется агентом/оркестратором, runner только проверяет его и хеширует.
Полное правило — инвариант C27 в
[`invariants/stack.md`](../../../invariants/stack.md).

## Планировщик

```bash
npm run v2 -- --cwd /path/to/project --pipeline auto "Перепиши загрузчик конфигов на новый формат"
```

Планировщик — отдельный шаг с агентом `plan`. Он возвращает JSON:

```json
{
  "goal": "переписать загрузчик",
  "steps": [
    { "id": "investigate", "agent": "plan", "mode": "analyze", "task": "найди текущий загрузчик" },
    { "id": "rewrite", "agent": "build", "mode": "change", "task": "перепиши загрузчик" },
    { "id": "review", "agent": "build", "mode": "analyze", "task": "проверь diff" }
  ]
}
```

Ограничения плана:

- 1–8 шагов, уникальные `id`;
- агент только из списка существующих агентов OpenCode;
- `analyze` — только чтение, `change` — правки и команды;
- если есть `change`, последний шаг обязан быть `analyze`;
- свои permission-правила и новых агентов план создать не может.

Посмотреть план без запуска:

```bash
npm run v2 -- --cwd /path/to/project --plan-only "та же задача"
```

План сохраняется в `.deus/runs/<runId>/plan.json` и печатается в stdout. Его можно
поправить руками и запустить (задачу можно не повторять — возьмётся `goal` из плана):

```bash
npm run v2 -- --cwd /path/to/project --from-plan plan.json
```

Невалидный ответ планировщика повторяется дважды с текстом ошибки. После этого
прогон падает, а не подменяется фиксированным пайплайном.

## Pipeline DAG (кирпич 2)

`--from-plan` принимает не только линейный план `{goal, steps}`, но и DAG
`{goal, nodes}` — read-only fan-out анализа с join. DAG не генерирует
планировщик: файл пишут руками (или другой инструмент) и подают через
`--from-plan`; в файле ровно одно из `steps` или `nodes`.

```json
{
  "goal": "разведка загрузчика конфигов",
  "nodes": [
    { "id": "recon-a", "agent": "plan", "mode": "analyze", "task": "найди точки входа загрузки", "dependsOn": [] },
    { "id": "recon-b", "agent": "plan", "mode": "analyze", "task": "составь карту форматов конфига", "dependsOn": [] },
    { "id": "recon-c", "agent": "plan", "mode": "analyze", "task": "проверь тесты загрузчика", "dependsOn": [] },
    { "id": "synth", "agent": "reviewer", "mode": "analyze", "task": "обобщи находки и риски", "dependsOn": ["recon-a", "recon-b", "recon-c"], "join": "synthesize" }
  ]
}
```

Узел: `id` (kebab ≤40 символов, уникальный), `agent` (из живого списка агентов
OpenCode; необязателен только для `join:"concat"`), `mode` (`analyze` — только
чтение; `change` — правки и команды), `task` (≤4000 символов; необязателен для
`concat`), `dependsOn` (id родителей; их порядок задаёт порядок артефактов в
контексте), `join` (`concat`/`synthesize`; обязателен ровно при ≥2 родителях и
запрещён при меньшем числе). Неизвестные ключи узла отклоняются; максимум 16
узлов. Валидация fail-closed до первой сессии: цикл, самозависимость,
неизвестный `dependsOn` или агент, дубль `id`, дубли `dependsOn`, `change` без
`analyze`-потомка — ошибка до сервиса и сессий (exit 1); `join` допустим только
у `analyze`-узла (оба вида; у `change` — ошибка). Документ без `steps`/`nodes`
и `--dag-parallel` с линейным планом отклоняются до сервиса. Запуск и cap
параллелизма:

```bash
npm run v2 -- --cwd /path/to/project --from-plan dag.json --dag-parallel 3
```

- analyze-узлы исполняются волнами параллельно до cap: `--dag-parallel <n>`,
  `n` целое 1..5, дефолт 3. Флаг допустим только с DAG-планом (с любым другим
  планом — ошибка до сессий) и запрещён с `--resume`: возобновлённый DAG держит
  свой cap в чекпоинте.
- `change`-узлы идут строго по одному: готовый `change` — вся волна (analyze
  рядом не стартует), gate/`requireChanges`/mission-gate как у линейного
  change; изменения остаются в worktree прогона и применяются один раз в конце.
- `join:"concat"` — детерминированный код-узел: ждёт всех родителей, артефакт =
  конкатенация артефактов родителей в порядке `dependsOn` с заголовками
  `## <id>`; сессия не запускается, cost 0.
- `join:"synthesize"` — обычный analyze-узел после всех родителей: та же
  конкатенация артефактов родителей уходит в его `{prev}`. Это отдельный
  валидируемый шаг, а не LLM-агрегация вердиктов.
- Узел с одним родителем получает артефакт родителя в `{prev}`; корень — текст
  планировщика или пусто, как в линейном плане.

Fail-closed: `failed` узел блокирует всех транзитивных потомков (`blocked`, без
сессий и артефактов), независимые ветки доигрываются до конца, прогон завершается
`failed` со списком failed/blocked id. Состояние узлов — в `run.json` по `id`
(`nodeStatus`; исполнения — в `steps` с `stepId = id`); `--resume` пропускает
`succeeded` без сессии, повторяет `failed`/`interrupted`, `blocked` пересчитывается
от родителей. Артефакты — `step-<id>.md` и `step-<id>-attempt-N.md` при
gate-ретраях (индексные имена `step-NN-<id>.md` остаются только у линейных
планов). Стоимость считается по узлу (concat — 0); `--max-cost` проверяется
между волнами по итогу завершённой волны; неизвестная цена с cap — отказ до
первой сессии. `run.md` перечисляет все узлы (id, статус, стоимость, артефакт).

Границы: DAG — не для линейных `{goal, steps}`-планов и статических пайплайнов
`build/fix/audit` (они ведут себя как раньше); stack fan-out A/B/C1 не меняется;
per-node workspace/budget/acceptance/timeout и per-node commit — вне кирпича 2.
Полное правило — инвариант C25 в
[`invariants/pipelines.md`](../../../invariants/pipelines.md).

## Миссия auto-прогона (Mission contract v1)

Миссия — машинно-проверяемый контракт цели одного auto-прогона: тело
`.deus/missions/<id>/mission.json` в проекте (`schemaVersion: 1`; обязательные
поля §4.1 SPEC задачи: `id`, `title`, `goal`, `non_goals`, `invariants`,
`acceptance`, `assumptions`, `budgets`, `decision_rights`, `deviation_policy`,
`checkpoints`, `protected_surfaces`, `workspace`; `open_questions` опционален).
Подключение — только к auto-пайплайну: явный `--mission <path>` либо указатель
`deus.json.mission` (см. [config.md](config.md)); при обоих побеждает CLI,
относительный путь разрешается от корня проекта (`--cwd`), не от cwd процесса.
Явный `--mission`/`--approve-mission` с любым не-auto путём (явный pipeline из
флага/конфига/состояния, `--from-plan`, `direct`, статические, `stack`,
early-return режимы smoke/swarm/team/board/wake, `--plan-only`) — отказ до
первой сессии. Указатель из конфига без флага вне auto просто не применяется
(кроме `--plan-only`, который отклоняет и флаг, и указатель).

```bash
npm run v2 -- --cwd /path/to/project --pipeline auto \
  --mission .deus/missions/prune/mission.json "та же задача"
```

- **Одобрение и привязка.** Тело правит человек. Одобрение живёт рядом,
  `mission.approval.json` (`{schemaVersion, contractVersion, hash, approvedAt}`),
  и **не входит в хешируемый файл**: `hash` — sha256 точных байтов тела
  (переформатирование тех же данных — другой хеш, то есть mismatch). В
  `run.json.mission` пишется привязка `{id, schemaVersion, contractVersion, hash}`:
  первый запуск без одобрения сохраняет привязку с `contractVersion: 0` и хешем
  текущих байтов и уходит в `waiting` до планировщика (exit `2`, ни одной
  сессии), печатая resume-команду с `--approve-mission` (и с явным `--model`,
  если он был передан при запуске). Resume с флагом
  (`--resume <runId> --approve-mission`, только с `--resume`) пишет approval,
  поднимает версию (первое одобрение — `1`, каждое одобрение изменённого тела —
  ровно `+1`; approval-файл пишет только раннер и только по этому флагу) и
  продолжает прогон. Без валидного одобрения текущий хеш не исполняется:
  изменённый байт, удалённый approval или рассинхрон любой пары
  тело/approval/привязка — снова `waiting` с именем причины (`unapproved`/
  `mismatch`). Удалённый файл тела при resume и смена `id` миссии посреди
  прогона — именованная ошибка до сессий, а не `waiting`.
- **Планировщик.** Контракт видит только auto-планировщик, отдельной секцией
  «Контракт миссии» после «Правил»: рамка `--- BEGIN MISSION DATA ---` /
  `--- END MISSION DATA ---` объявляет содержимое данными, не инструкциями,
  каждое значение рендерится JSON-строкой. Видны goal, non-goals, инварианты,
  acceptance (`id: check (evidence: …)`), допущения, все пять бюджетов,
  политика D1–D4, `workspace`/`protected_surfaces`. Задача пользователя
  сохраняется в своей секции; без миссии промпт байт-в-байт прежний.
- **Первый change.** Допущение `load_bearing: true` + `status: "unverified"`
  блокирует сессию первого change-шага (checkpoint `before_first_change`,
  `waiting`, exit `2`); analyze и планировщик при этом идут. Флаг одобрения
  сам блокер не снимает: человек правит статус (с `evidence`) в теле и делает
  resume с `--approve-mission`; resume с флагом без правки — тот же `waiting`.
- **Права и бюджеты (выбранные значения U2/U3).** Enforcement прав в executor
  **нет**: контракт проходит строгую валидацию и виден планировщику декларацией
  «только сужает, не расширяет», но ни одно поле не строится в
  `permissions`/`workspace` шага — permissions и агенты шагов идентичны прогону
  без миссии, analyze остаётся read-only. Миссионные `budgets`
  декларативны: рантайм-стопов по ним нет, действующий кап — проектные
  `--max-cost`/`deus.json.maxCost`, неизвестная цена из-за миссионного бюджета
  запуск не останавливает. Лимит тела — **65 536 байт**: размер проверяется по
  `stat` до чтения файла; **дублирующиеся ключи JSON невалидны** (сканер ключей
  до парсинга, одинаковые ключи в соседних объектах разрешены), неизвестные
  поля строгой схемы отклоняются с именем поля.

Оговорки минимума A (явные ограничения v1):

- **(а) Одобренная новая версия на resume не перепланирует существующий
  план.** Планировщик работает только при отсутствии плана, поэтому прогон с
  уже построенным планом продолжит старый план до конца; новый контракт виден
  только гейту согласования и следующему запуску без плана.
- **(б) Инварианты миссии действуют по снимку тела на старте/resume.** Правка
  тела в середине непрерывного прогона (между гейтом и первым change, между
  загрузкой и записью approval за вычетом перечитки перед записью в гейте)
  обнаруживается на следующем resume, а не мгновенно.

Прогон без миссии и легаси-checkpoint без поля `mission` в `run.json` ведут
себя как раньше. Полное правило — инвариант C12 в
[`invariants/pipelines.md`](../../../invariants/pipelines.md).

## Проверка результата (gate)

Шаги реализации (`implement`, `fix` и все `change`-шаги плана) помечены `gate`.
Если такой шаг не изменил ни одного файла, он падает с `step produced no changes`:
для change-задачи пустой diff — это не успех.
После шага раннер сам запускает команды проверки из `deus.json` (или
`npm test`, если конфига нет):

- exit code 0 — шаг принят;
- ошибка — раннер запускает шаг ещё раз, приложив вывод упавшей команды;
- по умолчанию две попытки всего, затем прогон падает.

Перед первым gated-шагом раннер один раз запускает проверки на нетронутом worktree —
это baseline. Дальше результаты сравниваются:

- baseline зелёный — любая ошибка блокирует шаг;
- baseline красный, падают те же тесты — шаг проходит с предупреждением;
- появились новые падающие тесты — шаг падает и уходит в retry.

Сравнение идёт по именам упавших тестов в выводе (node:test, jest, mocha, vitest,
pytest, go test). Компиляторные и тулзовые ошибки (`error TS…`, `error[E…]`,
`error:`, `make: *** … Error N`, `ENOENT`, `sh: N:`, `panic:`, `Segmentation fault`,
`Killed`) сравниваются построчно и не прячутся за уже известным падением.
Runtime-ошибки (`AssertionError`, `TypeError`, …) сравниваются по классу: изменившийся
текст ассерта — не новое падение, новый класс ошибки — падение. Любой timeout
считается провалом: прогон, который не успел провериться, не мержится.
Если baseline был красным, запускаются все проверки, а не только первая. Если
текущий вывод не распознан: идентичный вывод считается pre-existing, изменившийся —
падением (сравнить нельзя, поэтому fail-closed). Отключить сравнение:
`--no-baseline` или `"baseline": false`.

Вывод проверок сохраняется в артефакт шага, baseline — в `run.json`.
Отключить проверки совсем: `--no-gate`.

Для `stack` gate выполняется после каждой карточки и после close, до verifier или
`succeeded`. Diff/verification artifacts находятся в `.deus/runs/<runId>/`:
`card-NN-<id>-diff.md`, `card-NN-<id>-verification.md` и `close-report.md`.
В diff evidence входят не только tracked-изменения, но и содержимое untracked-файлов
с ограничением размера; runner-owned SPEC/PLAN и runtime-каталог исключены.

`run.md` — человекочитаемая сводка прогона. Для stack она содержит фазу, SPEC/PLAN
hashes, принятие плана, текущую карточку, rework-счётчики, close timestamp и последний
structured verdict; таблица шагов показывает verdict каждого reviewer/verifier шага.
Старые `run.md` без stack-полей остаются читаемыми, а отсутствующий verdict
отображается как `—`.

Чего gate не делает:

- не мешает агенту удалить тест полностью — в промпте есть запрет, а review-шаг
  видит diff, но машинной гарантии нет;
- не устанавливает зависимости. В worktree `node_modules` симлинкуется из проекта,
  если git его игнорирует; иначе проверки могут не запуститься;
- не гарантирует распознавание новых падений в нестандартном формате вывода.

## Результат в основном дереве

После успешного прогона worktree коммитится в ветку `deus/<runId>`.

Авто-мерж выполняется, если:

- прогон завершился успешно;
- основное дерево чистое;
- проект не в detached HEAD.

`HEAD` может сдвинуться за время прогона. Если слияние проходит без конфликтов —
оно выполняется сразу. Если есть конфликты, раннер запускает агента `build` в
основном дереве: агент правит только конфликтные файлы, без shell и без коммита.
Технически edit разрешён только на файлы из списка конфликтов; `.git`, `.deus`,
`node_modules`, секреты, webfetch и внешние пути запрещены.
После агента раннер проверяет, что не осталось маркеров и правок вне списка,
прогоняет checks и делает merge-коммит. Если checks создали файлы вне конфликтов,
авто-мерж отклоняется. Любой сбой — `git merge --abort`, изменения остаются в ветке.

Перед мержем проверяется, что проект на той же ветке, что и при старте, история
содержит базовый коммит, дерево чистое, а ветка не трогает untracked-файлы под
ignore-правилами. Иначе раннер не трогает основное дерево и оставляет ветку.
Пустая ветка (коммит не состоялся) не считается влитой: раннер до-коммитит
изменения, а если worktree чист — возвращает `skipped`.

Мерж идёт через `--no-ff`, поэтому весь прогон откатывается одним `git revert -m 1`.
Если авто-мерж выключен или условия не выполнены, раннер оставляет ветку и
печатает команду мержа. Отключить авто-мерж: `--no-merge`.

`applyRun` сам отказывается коммитить и мержить checkpoint со статусом не
`succeeded`, даже если его вызовут в обход CLI. Для stack CLI дополнительно
перепроверяет SPEC/PLAN hashes непосредственно перед apply; ожидание, блокировка,
ошибка и прерывание не создают commit/merge.

Код выхода: `0` — успех и мерж выполнен (или изменений нет), `1` — прогон упал,
`2` — прогон успешен, но изменения остались в ветке и требуют ручного мержа;
`waiting` (в том числе миссионные `unapproved`/`mismatch` и `before_first_change`
у auto-прогона с миссией) — тоже `2`, с напечатанной resume-командой.
Для `stack` те же коды означают: `0` — `succeeded` без незавершённого apply,
`2` — SPEC approval, block или успешный run с веткой, ожидающей ручного мержа,
`1` — failed/interrupted. Точная команда resume печатается для любого завершённого
checkpoint; для `awaiting_spec` она содержит `--approve-spec`.

```bash
npm run v2 -- ...              # авто-мерж при чистых условиях
npm run v2 -- --no-merge ...   # только ветка
```

## Один агент

```bash
npm run v2 -- --cwd /path/to/project --direct --agent build "Почини тест в math.test.js"
```

`--direct` не запускает пайплайн: один шаг, один агент. Результат проверяется
gate, как обычный шаг; отключить: `--no-gate`.

## Таймауты и зависший провайдер

`--timeout` (секунды, по умолчанию 900) — предел на шаг. Дополнительно работает
watchdog на «нет первого вывода»: если за 5 минут (`firstOutputMs`) сессия не отдала
ни одного токена, раннер прерывает её и падает с сообщением
`no model output after 300s: the provider did not start responding` вместо
молчаливого ожидания всего таймаута. Так выглядит зависший провайдер: сессия
«busy» без токенов, а `npm run v2:smoke` тоже отвечает таймаутом.

Watchdog закрывает именно отсутствие первого ответа. Если зависание случилось
посередине шага (токены уже пошли), сработает общий `--timeout`.

Каждый runner-owned вызов OpenCode дополнительно ограничен абсолютным deadline:
HTTP — 30 s на вызов, cleanup — 5 s общим бюджетом, service discovery/ensure —
120 s. Per-call timeout не выходит за остаток операции. `followUp` начинает deadline
до snapshot и включает prompt, polling и finish. Cleanup использует свежий signal,
поэтому отмена прогона всё ещё может прервать сессию, но не может удлинить шаг
бесконечно. Молчащий HTTP/TCP сервер проверяется реальным subprocess smoke: процесс
выходит, socket закрывается, project lock снимается.

## Resume

Если процесс убит или получил `Ctrl+C`, раннер прерывает активную сессию и пишет
чекпоинт. Продолжить:

```bash
npm run v2 -- --cwd /path/to/project --resume run-20261121T114203
```

Успешные шаги не повторяются. Повторяется только шаг, который был прерван или упал.
Если шаг упал на проверках, при возобновлении в промпт попадает вывод проверок.
Worktree и план берутся из чекпоинта. Модель прогона — фолбэк: `model` из шапки агента
применяется и на возобновлении, явный `--model` перекрывает всё. Явный `--model` в
checkpoint прогона (`modelExplicit: true`) сохраняется и на resume без флага, поэтому
напечатанная resume-команда (в т.ч. для миссионного `waiting`) несёт тот же пин; новый
явный `--model` на resume заменяет его. Для stack явно выбранный `--model` сохраняется
в checkpoint и продолжает перекрывать profile на последующих resume.

Для auto-прогона с миссией в `waiting` используйте напечатанную resume-команду
с `--approve-mission` (см. «Миссия auto-прогона» выше).

Для stack в фазе `awaiting_spec` используйте напечатанную команду с
`--approve-spec --resume`. Approval выполняется под тем же project lock, что и прогон;
hash берётся от текущего `SPEC.md`, а не от старого черновика. В фазах `planning` и
`plan_review` продолжайте обычным `--resume <runId>` без `--approve-spec`.

Старые checkpoints без `costKnown` читаются, но legacy zero и legacy retries без
`priorCostKnown=true` считаются неизвестной стоимостью. Без cap resume работает и
показывает `cost=unknown`; с `--max-cost` такой checkpoint отклоняется до новой
сессии. Явно продолжить без лимита можно через `--no-max-cost`.

## Worktree

По умолчанию прогон идёт в отдельном git worktree:

```
<project>/.deus/worktrees/<runId>
```

Это защищает основное дерево от изменений агента. Незакоммиченные изменения в
основное дерево **не попадают** — worktree создаётся от `HEAD`. Если нужен прямой
прогон:

```bash
npm run v2 -- --no-worktree ...
```

`node_modules` из проекта симлинкуется в worktree, если он есть и git его игнорирует:
без этого проверки не найдут зависимости. `--cwd` должен указывать на корень
git-репозитория; подкаталог (monorepo package) отклоняется с понятной ошибкой.

После прогона worktree остаётся для ревью. Изменения уже закоммичены в ветку,
поэтому смотреть их нужно из основного дерева:

```bash
git -C <project> diff <baseCommit>..deus/<runId>
```

`<baseCommit>` есть в `run.json`.

Удалить worktree после успеха: `--cleanup`. Удаление пропускается, если изменения
не удалось закоммитить.


---

К обзору V2: [../README.md](../README.md). Карта документов: [INDEX.md](../../../INDEX.md).
