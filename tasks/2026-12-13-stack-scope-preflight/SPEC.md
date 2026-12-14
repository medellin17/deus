# SPEC: stack scope + preflight проверок

> Task: 2026-12-13-stack-scope-preflight
> Status: active — confirmed

Источники: [`CARD.md`](CARD.md) (предложение C1–C3, non-goals, открытые
вопросы), [`STATUS.md`](STATUS.md) (status: paused, следующий шаг — SPEC/PLAN),
решения пользователя по трём открытым вопросам CARD.md (см. §10).
SPEC подтверждён пользователем целиком; уточнения S1 (R1/R2/R5/R7/R8, §9)
внесены в §4 и §8.

## 1. Проблема

Источник идеи — Sky (`teo-nex/Sky`): контракт воркера с точным списком файлов
и preflight команд проверок до запуска модели. Промптная часть для
gemini-скиллов уже внедрена; здесь нужна кодовая часть для раннера deus (V2).

1. **Scope записи не enforced.** Поле `files` в карточке стека есть, но
   необязательное, и gate его не сверяет: исполнитель может править любые
   файлы worktree, лишнее ловится только глазами reviewer/verifier.
2. **Команды проверок узнают поздно.** Если нужной gate-команды нет в
   окружении, это выясняется на gate — после того, как платная сессия
   исполнителя уже отработала.

Если не делать: mechanical-карточки остаются «честными словами» планировщика,
а отсутствие executable в окружении продолжает стоить платную сессию.

## 2. Пользователи и сценарии

- Сценарий C1 (основной, планирование): planner вернул план, где карточка
  `kind: mechanical` не имеет `files` → раннер не принимает план и не тратит
  `planRework` ревьюера: один rework planner с просьбой заполнить scope
  по образцу `PlanCardLimitError`; второй такой план подряд → run `blocked`.
  `exploratory` без `files` проходит как раньше.
- Сценарий C2 (основной, исполнение): implementer завершил сессию →
  до/вместе с обычным gate раннер сверяет множество изменённых путей diff
  (минус runner-owned) с `card.files`. Внутри scope → прежний путь
  (gate → verifier). Есть лишнее → провал gate: список чужих файлов уходит
  в feedback на gate-retry исполнителю; второй выход за scope → stop
  (лимит `gate_fail=2`), без verifier и без траты verifier rework.
- Сценарий C3 (основной, preflight): перед платной implement-сессией
  карточки раннер разрешает первый токен каждой настоящей gate-команды
  (`options.checks` из настроек проекта) в worktree.
  Команда отсутствует → сессия не запускается, ветка plan-дефекта на одну
  карточку (`defect: plan`, replanning + targeted review) со списком
  отсутствующих команд в feedback планировщику. Все команды есть → сессия идёт.
- Сценарий легаси/пустой: старый `plan.json` без `files` (и без `kind`
  читается как `exploratory`) → читается и резюмится как раньше; отсутствие
  scope = проверка C2 пропускается, поведение прежнее.
- Сценарий ошибки/деградация: повторное нарушение после feedback —
  C1: второй план без scope → `blocked`; C2: второй выход за scope → stop;
  C3: карточка после replanning снова ссылается на отсутствующую команду →
  второй plan-дефект по карточке → `blocked` (существующая механика C12).

## 3. Текущее поведение

- `StackPlanCard.files?: string[]` — опциональные литеральные пути;
  валидация `parseCardFiles` (1..20, без glob/`..`/дублей, нормализация
  `\`→`/`, `./`, `//`): `src/v2/stack-plan.ts:26-40, 94-135, 199-201`.
  Поле рендерится в `PLAN.md` («Файлы: …») и используется для disjointness
  параллельной раскладки доски (`plan-board-core.ts`, `filesOverlap`).
- Planner-промпт стека: `files` упомянут как необязательное —
  `src/v2/stack.ts:737`, схема ответа — строка 746. `checks` в промпте —
  «конкретные команды или проверяемые сценарии» (`src/v2/stack.ts:735`).
- Gate: `runGate` (`src/v2/gate.ts:80`); команды gate — `options.checks`
  (`CheckCommand[]` из конфига проекта), а не `card.checks`
  (`src/v2/stack.ts:218, 3271`; `src/v2/card-stack.ts:1583`).
  `card.checks` раннер сам не исполняет — это текст карточки для читателей.
- Gate-retry: `gateAttempt`, `maxAttempts` по умолчанию 2, отдельный бюджет
  от verifier rework (`src/v2/card-stack.ts:1602, 1756-1812`;
  `src/v2/stack.ts:3326, 3407-3443`; инвариант C5 в `invariants/stack.md`).
- План-дефект «слишком много карточек»: `PlanCardLimitError`
  (`src/v2/stack-plan.ts:18-22`), один rework вне бюджета ревьюера
  (`planLimitRework`), второй такой план → `blocked`
  (`src/v2/stack.ts:3520-3535`, `src/v2/card-stack.ts:1162-1179`).
- Diff для evidence: `collectStackDiff` возвращает markdown-строку
  (git status + diff + содержимое untracked), а не набор путей
  (`src/v2/stack-card.ts:100-158`). Runner-owned исключения
  (`SPEC.md`, `PLAN.md`, `plan.json`, `.deus/**`) — `STACK_FINGERPRINT_EXCLUDES`
  (`src/v2/stack-card.ts:18-23`), инвариант в `invariants/stack.md` (C4/C5)
  и описание gate в `src/v2/docs/pipelines.md`.
- Replanning одной карточки при `defect: plan` существует: целевой reviewer,
  отдельный `cardPlanRework` 0→1, второй plan-дефект → `blocked`
  (`invariants/stack.md` C12; `src/v2/docs/pipelines.md` п.11).
- Две параллельные реализации стека: полный `--pipeline stack`
  (`runStack`, `src/v2/stack.ts`, вызов из `cli.ts`) и вложенный board
  mini-stack (`runCardStack`, `src/v2/card-stack.ts`, вызов из `team.ts`)
  с дублированной логикой planning/gate/verify при общих промптах.
- Доки отстают: `src/v2/docs/pipelines.md:109-112` не упоминает `files`
  в схеме карточки; инварианта про scope нет.

## 4. Целевое поведение

Контроль C1–C3 применяется в **обоих путях стека**: полном `--pipeline stack`
(`runStack`) и вложенном board mini-stack (`runCardStack`), не в одном из них
(решение пользователя по R1).

### C1. `files` обязателен для mechanical

- Planner-промпт: для `kind: mechanical` поле `files` обязательно;
  для `exploratory` — по-прежнему опционально.
- Mechanical-карточка без `files` в свежем плане от planner — plan-дефект
  по образцу потолка карточек: один rework planner с просьбой заполнить
  scope, второй такой план → `blocked`; отдельная метрика/бюджет,
  не `planRework` ревьюера.
- Легаси: старые `plan.json` без `files` читаются как раньше (отсутствие =
  scope не объявлен, см. C2); resume таких прогонов не ломается.

### C2. Gate сверяет diff со scope

- После implement, до/вместе с `runGate`: множество изменённых путей diff
  (минус runner-owned) ⊆ `card.files`.
- Сверка применяется при наличии объявленного `card.files` **независимо
  от `kind`**: exploratory с явным `files` тоже проверяется
  (решение пользователя по R5). `card.files` отсутствует (exploratory без
  scope или легаси) — проверка пропускается, поведение прежнее.
- Принятое решение пользователя: scope-нарушение — **gate-retry исполнителю
  с feedback и списком чужих файлов**; второй выход за scope — **stop
  (лимит `gate_fail=2`)**; это **не** `defect: code` через verifier.
  Verifier rework (`cardRework`) при этом не тратится — как сейчас у
  обычных провалов `runGate`.

### C3. Preflight команд проверок перед платной сессией

- Принятое решение пользователя: preflight — **только stack-пайплайн перед
  платной сессией**; static-пайплайны `build`/`fix` и их checks из
  `deus.json` **не охватываем**.
- Источник команд — настоящие gate-команды из настроек проекта
  (`options.checks`, `CheckCommand[]`), не `card.checks` как свободный
  текст и не пересечение источников (решение пользователя по R2).
- Перед запуском платной implement-сессии карточки раннер разрешает первый
  токен `command` каждой gate-команды в worktree (`command -v`-эквивалент;
  shell-формы `sh -c …` разрешаются по `sh`).
- Не найдена команда → сессия не запускается: ветка plan-дефекта на одну
  карточку (`defect: plan`, существующая механика replanning + targeted
  review), со списком отсутствующих команд в feedback планировщику.
- Preflight привязан к факту платной сессии, а не к `kind`: локальная
  mechanical-сессия платной не является и preflight не получает;
  escalated mechanical, ушедшая платному implementer, preflight получает
  (решение пользователя по R7). Команду, уже подтверждённую зелёным gate
  в этом run, повторно не проверяем.
- Close-фаза preflight отдельно не покрывается: платная close-сессия
  запускается без preflight (решение пользователя по R8).

## 5. Non-goals

- Snapshot/worktree «только объявленные файлы» как у Sky — не берём:
  worktree deus + сверка diff дают нужную гарантию дешевле.
- Запрет чтения вне `files` — не enforced (только запись). Чтение лишнего
  ловится только токенами, не машиной.
- Контейнерная изоляция gate (проверки в контейнере) — отдельная тема
  hardening, сюда не входит.
- Preflight для static-пайплайнов `build`/`fix` из `deus.json` — не входит
  (решение пользователя по C3).
- V1 — заморожен, не трогаем и не развиваем (`AGENTS.md`, 2026-12-06).
- Маршрутизация исполнения этой задачи в gemini-оркестраторе (платный
  implementer на все карточки, без implementer-local) — не часть продукта
  и не меняет рантайм-семантику mechanical/exploratory внутри раннера deus;
  не смешивать (см. §10).

## 6. Ограничения

- Только V2 (`src/v2/`); V1 и V2 не смешивать (разные SDK/API).
- `SPEC.md`, `PLAN.md`, `plan.json` в worktree — runner-owned; сверки C2
  обязаны их исключать, как существующие fingerprint/git-сверки.
- Логика раннера проверяется unit-тестами с fake executor; live smoke
  её не заменяет. Команды проекта: `npm run typecheck`, `npm test`
  (V2, tsx) — будущие проверки реализации, здесь не запускались.
- Никаких новых зависимостей ради этой задачи не предполагается: резолв
  executable и список путей — стандартная библиотека/уже используемый git.

## 7. Данные и состояние

- Сущность: `StackPlanCard.files?: string[]` (уже есть); `kind` отсутствует
  в легаси → читается как `exploratory` (`cardKind`, `src/v2/stack-card.ts:177-179`).
- C1: отдельный rework-бюджет/метрика на «mechanical без files» по образцу
  `planLimitRework` (имя поля — деталь PLAN), персистится в checkpoint
  вместе с остальным состоянием карточки; не делит бюджет с `planRework`.
- C2: нарушения идут через существующий `gateAttempt`/`gateFeedback`
  checkpoint-механизм; список чужих путей — часть feedback исполнителю
  и артефакта попытки. Отдельного счётчика verifier rework не расходуется.
- C3: подтверждённые в этом run gate-команды (зелёный gate) — множество
  первого уровня «run»; детальная персистентность между resume — деталь
  PLAN (R9, §9). Отсутствие команды — plan-дефект существующей механики:
  `cardPlanRework` 0→1, targeted review после перепланирования.
- Источник истины по scope — принятый `plan.json` (hash-проверяемый);
  по изменённым путям — git worktree в момент после implement-сессии.

## 8. Критерии приёмки

### C1

- [ ] Unit-тесты парсера плана: (а) свежий план с `kind: mechanical` без
  `files` → rework-путь planner (не `failed`, не тратит `planRework`
  ревьюера); второй такой план → `blocked`;
  (б) `exploratory` без `files` → план принимается;
  (в) легаси-план/`plan.json` без `files` → читается как раньше, resume ок.
- [ ] Planner-промпт требует `files` для mechanical и оставляет поле
  опциональным для exploratory (assertion на текст промпта, как существующие
  planner prompt-тесты).

### C2

- [ ] Тесты с fake executor (по §«Проверка» CARD.md): (а) diff внутри
  scope → gate/verifier идут как раньше; (б) diff вне scope → gate fail,
  имена чужих файлов есть в feedback, сессия исполнителя повторяется
  в рамках gate-retry; (в) exploratory без `files` → прежнее поведение;
  (г) exploratory с объявленным `files` и diff вне scope → gate fail
  с именами чужих файлов (сверка независимо от `kind`, R5).
- [ ] Второй выход за scope подряд → run останавливается (stop), verifier
  по этой карточке не вызывается, `cardRework` не потрачен; лимит —
  `gate_fail=2` (две попытки всего, как текущий `maxAttempts` по умолчанию).
- [ ] Diff только из runner-owned файлов (`SPEC.md`/`PLAN.md`/`plan.json`/
  `.deus/**`) не считается нарушением scope.

### C3

- [ ] Тесты (по §«Проверка» CARD.md): (а) отсутствующий executable →
  implement-сессии нет, фаза `planning` одной карточки (replanning) с
  отсутствующими командами в feedback; (б) все gate-команды есть →
  сессия идёт; (в) повторная карточка с той же gate-командой, уже
  подтверждённой зелёным gate в этом run → preflight для неё пропущен.
  Источник команд во всех случаях — gate-команды `options.checks` (R2);
  текст `card.checks` preflight не разрешает.
- [ ] Escalated mechanical на платном implementer проходит preflight
  по факту платной сессии (R7); локальная mechanical-сессия запускается
  без preflight. Close-сессия запускается без preflight (R8).
- [ ] Static-пайплайны `build`/`fix` preflight не выполняют: их поведение
  и тесты прежние, `deus.json` checks без изменений.
- [ ] Shell-форма `sh -c …` в проверке разрешается по `sh`, а не по первому
  токену внутри строки.

### Общее

- [ ] Контроль C2/C3 покрыт тестами в обоих путях стека: полный
  `--pipeline stack` (`runStack`) и board mini-stack (`runCardStack`) (R1).
- [ ] `npm run typecheck` и `npm test` зелёные; unit-тесты с fake executor,
  live smoke не заменяет.
- [ ] Новый инвариант в `invariants/stack.md` или `invariants/pipelines.md`
  (рядом с C11 verification gate): правило + почему + проверка тестом.
- [ ] Обновлены `src/v2/docs/pipelines.md` (секции gate/stack) и при
  необходимости `src/v2/docs/config.md`; `SYSTEM_INVARIANTS.md` при
  добавлении доменного инварианта обновляется по правилам репозитория.
- [ ] V1-файлы не изменены.

## 9. Риски и открытые вопросы

Противоречия между CARD.md и кодом, найденные при discovery (не замалчивать).
Решения пользователя по R1/R2/R5/R7/R8 закрыты (S1), перенесены в §4/§8;
оставшееся — детали PLAN, SPEC они не блокируют:

- **R1. Две реализации стека — закрыто.** CARD.md ссылается на gate в
  `src/v2/card-stack.ts`, но основной `--pipeline stack` живёт в
  `src/v2/stack.ts` со своей логикой gate/retry/rework. Решение
  пользователя: контроль в обоих путях (полный stack и вложенный board
  mini-stack), не в одном (§4, критерий в §8 «Общее»).
- **R2. Источник команд для C3 — закрыто.** В коде `card.checks` —
  свободный текст («команды или проверяемые сценарии», `stack.ts:735`),
  а реально исполняемые gate-команды — `options.checks` из настроек
  проекта (`CheckCommand[]`). Решение пользователя: источник preflight —
  настоящие gate-команды `options.checks`, не `card.checks` и не
  пересечение (§4 C3, §8).
- **R3. C1: свежий план vs легаси-чтение — деталь PLAN.** `validateStackPlan` общий для
  парсинга свежего ответа planner (`parseStackPlan`) и чтения сохранённого
  `plan.json` (`stack.ts:1126`, `card-stack.ts:486`). Жёсткий throw на
  «mechanical без files» в общем валидаторе сломает resume легаси-прогонов.
  PLAN обязан развести fresh-plan дефект и legacy-read; критерий C1(в)
  это ловит.
- **R4. `collectStackDiff` не отдаёт набор путей — деталь PLAN.** Это markdown-строка
  для evidence (`stack-card.ts:100-158`); формулировка CARD.md «множество
  путей diff (`collectStackDiff`)» неточна. Нужен источник списка путей
  с теми же `STACK_FINGERPRINT_EXCLUDES`; парсинг markdown — хрупкий
  вариант. Края: untracked, удаления, переименования.
- **R5. C2 и exploratory с объявленным `files` — закрыто.** Решение
  пользователя: сверка применяется при наличии объявленного `files`
  независимо от `kind`; exploratory с явным scope тоже проверяется,
  при отсутствии `files` поведение прежнее (§4 C2, критерий §8 C2(г)).
- **R6. Текст CARD.md про `defect: code` superseded — деталь PLAN.**
  В теле C2 CARD.md есть предложение «ветка `defect: code` (один rework
  implementer)», оно противоречит принятому решению §10.1 (gate-retry,
  второй выход — stop, не `defect: code` через verifier). Приоритет —
  у решения §10; эту фразу карточки считать заменённой.
- **R7. C3 на эскалированной mechanical — закрыто.** Решение
  пользователя: preflight привязан к факту платной сессии, не к `kind`;
  escalated mechanical у платного implementer preflight получает (§4 C3).
- **R8. C3 на фазе close — закрыто.** Решение пользователя: close-фаза
  preflight отдельно не покрывается (§4 C3).
- **R9. «Подтверждено зелёным gate в этом run» после resume — деталь PLAN.** Если run
  прерван и продолжен, множество подтверждённых команд должно строиться
  заново или восстанавливаться из checkpoint — деталь PLAN; наблюдаемый
  критерий C3(в) при этом не меняется.
- **R10. Нормализация путей — деталь PLAN.** `parseCardFiles` нормализует `\`, `./`, `//`;
  git-пути в worktree уже posix-относительные. Риск низкий (раннер требует
  корень git-репозитория), но в PLAN сверить обе стороны одним нормализатором.

## 10. Решения и альтернативы

Принято пользователем по открытым вопросам CARD.md (дословно по смыслу;
SPEC подтверждён пользователем целиком, уточнения S1 — R1/R2/R5/R7/R8 — внесены
в §4/§8/§9):

1. **C2:** scope-нарушение — gate-retry исполнителю с feedback/списком
   чужих файлов; второй выход за scope — stop (лимит `gate_fail=2`);
   не `defect: code` через verifier.
2. **C3:** preflight — только stack-пайплайн перед платной сессией;
   static `build`/`fix` из `deus.json` не охватываем.
3. **C1:** mechanical без `files` — один rework planner с просьбой
   заполнить scope по образцу `PlanCardLimitError`; второй такой план —
   `blocked`.

Отдельно, вне продукта: для цикла исполнения этой задачи в
gemini-оркестраторе все карточки исполняет платный implementer
(без implementer-local). Это маршрутизация нашего оркестратора, а не
механика mechanical/exploratory внутри раннера deus; в SPEC-поведение
раннера она не вшивается и с ней не смешивается.

Рассматривали и отклонили:

- Snapshot/worktree-изоляция «только объявленные файлы» как у Sky —
  дороже, чем worktree deus + сверка diff (non-goal CARD.md).
- Жёсткий fail плана на mechanical без `files` вместо rework —
  отклонён решением 3 (planner должен получить шанс заполнить scope).
- `defect: code` через verifier на первое нарушение scope — отклонён
  решением 1 (нарушение видно машине сразу на gate, verifier для этого
  не нужен и его бюджет не тратится).
