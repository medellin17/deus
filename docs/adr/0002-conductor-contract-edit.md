# 0002. Conduct: контракт правит дирижёр, принимает раннер

- **Статус:** accepted
- **Дата:** 2026-12-21
- **Amends:** [0001](0001-conductor-mode.md)

- **Контекст:** [ADR 0001](0001-conductor-mode.md) зафиксировал «контракт у
  человека»: `SPEC.md` не пишется агентом, `PLAN.md` меняется только
  `plan_update`, а hash-guard останавливает прогон в waiting при расхождении.
  Дирижёр при этом получал только восемь тулов раннера: `read`, `edit` и
  `shell` были запрещены целиком. Задача 2026-12-21
  ([SPEC.md](../../SPEC.md)) просит паритет с `orchestrator-strong` (frontmatter
  `permissions`): дирижёр сам читает `SPEC.md`/`PLAN.md`/код, правит контракт и
  заметки в `.context/`, выполняет read-only git, а остальной shell согласует с
  человеком; код по-прежнему пишут только дети. `plan_update` не покрывает правку
  `SPEC.md` и заметки. Меняются владелец контракта, граница доверия и модели
  waiting/autonomy — это ARCH-2, поэтому 0001 не переписывается, а дополняется.
  - Факты C0 (2026-12-21, `.context/conductor-contract-edit/permission-probe.md`):
    сервер применяет **последнее** совпадение правил, default — `ask`; MCP-вызовы
    приходят действиями `<server>_<tool>` с ресурсом `*`, а не `execute`;
    `*` матчит и `/`; составная shell-команда разбирается на части (любой deny →
    deny, иначе любой ask → ask); ресурсы — сырой текст команды или путь.
    Нормализация сервером `..`/абсолютных путей не подтверждена, поэтому
    локальное решение обязано нормализовать путь само.

- **Решение:**
  - **Владелец контракта и прямой `edit`.** Дирижёр правит `SPEC.md`/`PLAN.md`
    прямым `edit`; `edit` разрешён только для нормализованного относительного
    пути `SPEC.md`/`PLAN.md` в корне `workDir` и `.context/**` под реальным
    `<workDir>/.context/`. `..`-traversal, абсолютный путь вне `workDir`,
    symlink и выход за корень → `deny`; `plan.json`, код, тесты, конфиги и доки →
    `deny`. Правка становится «принятой» только на границе завершившегося хода
    дирижёра (см. hash-атрибуцию); `plan_update` остаётся для точечных правок
    `PLAN.md`.
  - **Профиль разрешений.** Серверный оверлей дирижёра (last-match-wins,
    широкие правила первыми) плюс локальная чистая
    `decideConductorPermission` как второй рубеж с precedence
    **deny > allow > ask**. `read` разрешён, кроме секретов (`.env*`, ключи,
    `.ssh/.aws/.gnupg`); `shell` по умолчанию `ask`, `allow` — только одиночная
    read-only git-команда без метасимволов и опасных git-опций (`--output`,
    `-O`/`--open-files-in-pager`, `--no-index`, `--ext-diff`, `--textconv`,
    `--exec-path`, `--upload-pack`, `-c`, `--config`, `--config-env`); `deny` —
    разрушительные команды и секреты, проверяется по всей строке и побеждает
    `allow`; `subagent`, сеть, `skill`, `external_directory`, `execute`,
    `automation` — `deny` (собственные MCP-действия `deus-conductor_*`
    разрешаются отдельными строками по факту C0). Это defense-in-depth, не
    песочница: истинная защита контракта — hash-guard, кода — change-ребёнок и
    gate.
  - **Трёхзначный shell-профиль и автономность.** `allow` → `permission.reply
    once`; `deny` → `reply reject` + событие `shell-denied`; `ask` → в
    `strict`/`balanced` waiting `shell-ask` с командой, request id и options
    `разрешить | отклонить` (exit 2, reply до ответа не вызывается), в `auto` —
    немедленный `reject` + `shell-ask-denied` без waiting. Авторазрешения
    ask-команд нет ни при какой автономности; таймаут/отсутствие человека
    никогда не становятся `allow`, запрос остаётся pending. Ответ
    `--answer` интерпретирует раннер (`разрешить|allow|да` → once, любой другой
    текст → reject), повтор идемпотентен, другой ответ на тот же waiting id —
    отказ.
  - **Hash-атрибуция.** На границе **completed**-хода дирижёра (не
    failed/timeout/aborted) и без активного change-ребёнка в этом ходе: раннер
    сравнивает `hashContract(workDir)` с принятыми `contractHashes` и
    атрибутирует разницу дирижёру. Активным считается change-ребёнок в
    `starting|running|idle|gating` в любой момент хода или на его конце;
    `idle`-ребёнок после завершённого хода блокирует атрибуцию до accept/cancel
    (fail-closed). `PLAN.md` принимается всегда (событие `contract-edited`,
    approval `direct`); `SPEC.md` в `balanced`/`auto` принимается без
    подтверждения, в `strict` уходит в `spec-approval` без движения хэша.
    Правка между ходами, внешняя или детская правка, failed/timeout-ход по-
    прежнему дают `contract-changed` runner-waiting с пере-базой хэшей по
    `--answer`. Все существующие точки проверки (`contractStop`, `result`,
    закрытие, apply, финальный gate, оба дерева) остаются и сравнивают с
    принятым хэшем; внутриходовые `result`/`plan_update` после правки контракта
    остаются fail-closed `contract-changed`.
  - **Снимок принятого контракта и strict.** `<runDir>/contract/{SPEC,PLAN}.md`
    хранит последнюю принятую версию; отсутствие файла означает `absent`.
    Запись/восстановление атомарны (`tmp → rename`), хэш и снимок берутся из
    **одного** чтения файла. Снимок пере-стейджится на каждом пути, который
    двигает или фиксирует принятый хэш: старт, resume-дозаполнение,
    `--answer` на `contract-changed`, принятая правка дирижёра, `plan_update`,
    `spec-approval` «принять»; идемпотентный повтор ответа разводится по
    `reason` (shell-ask контракт не трогает, spec-approval повторяет ту же
    персистенцию, contract-changed пере-базирует и пере-стейджит). В
    `spec-approval` «принять» принимается фактический файл (даже поправленный
    руками), «отклонить» восстанавливает файл из снимка или удаляет его при
    `absent`, хэш остаётся прежним; прочий ответ — отказ без изменения
    состояния.
  - **Границы `.context`.** `<workDir>/.context` создаёт **раннер** до первой
    сессии как реальный каталог; `lstat` отвергает symlink или не-каталог
    (fail-closed). `.context` не контракт: не хэшируется и не влияет на
    hash-guard. В worktree он исключается per-worktree
    (`extensions.worktreeConfig` + worktree-local `core.excludesFile`), поэтому
    не попадает в `git status`, `git add -A`, commit, apply и merge; общий
    `.git/info/exclude` не меняется. Tracked `.context` в worktree —
    fail-closed, в in-place — предупреждение (раннер там не коммитит); в
    in-place заметки остаются untracked.
  - **`pendingTurn`.** При уходе в waiting `shell-ask` приостановленный ход
    сохраняется как `{ promptId, baseline? }`: baseline переносится из
    `turnBaseline`, а `turnBaseline`/`turnInFlight` очищаются и
    `conductor.turns` инкрементится один раз — одной персистенцией.
    `pendingTurn` живёт до ответа/expired/finish и никогда не очищается без
    записи шага: шаг и очистка `pendingTurn`/waiting идут одной персистенцией.
    Orphan `pendingTurn` без waiting разбирается на resume (стоимость по
    baseline/`sessionInfo` или `costKnown:false`, никогда 0). Expired
    (authoritative «запроса нет») пишет шаг с unknown ≠ 0 и продолжает.
    Пост-ответный wait идёт под новым turn-контекстом с новым `deadlineAt`;
    timeout → `interruptSession`, шаг unknown и продолжение; failed →
    существующая обработка/`contractStop`; новый ask переиспользует
    `pendingTurn` без второго инкремента `turns`.
  - **Что не меняется.** Ровно восемь тулов (без `accept`/`steer`),
    авторизация по `sessionID`, один change-ребёнок и один писатель дерева,
    дочерние оверлеи и policy-loop, приёмка у gate, `plan_update`, один писатель
    `run.json`/доски под мьютексом. `ConductorState.version` остаётся 1: новые
    поля/причины waiting опциональны, старые checkpoint'ы читаются.

- **Альтернативы:**
  - **Новый тул `spec_update`/`plan_edit`:** отклонён: лишний тул, паритет с
    образцом; `plan_update` уже покрывает точечные правки `PLAN.md`.
  - **Подтверждение `SPEC.md` человеком всегда:** отклонено: тормозит
    `balanced`/`auto`; `strict` сохраняет контроль.
  - **Полный `*` allow как в `orchestrator-strong`:** отклонён: код пишут дети;
    сеть, субагент и skill дирижёру не нужны, `subagent` обошёл бы слот
    change-ребёнка, gate и бюджет.
  - **Атрибуция по tool-вызовам `edit` в сообщениях сессии:** отклонена:
    хрупко к формату сервера и частичному выводу; разница хэшей + событие с
    хэшами надёжнее.
  - **Авто-пере-база хэшей при любом расхождении:** отклонена: сломала бы
    защиту от правки ребёнком/внешней; `contract-changed` остаётся fail-closed.
  - **`auto` → allow для ask:** отклонено как небезопасное; `auto` отвечает
    reject и журналирует.
  - **Не журналировать shell-ответы:** отклонено: теряется аудит, кто разрешил
    команду.
  - **Автозапрет/авторазрешение по таймауту:** отклонено: команда может быть
    долгой; таймаут не `allow`, pending сохраняется.
  - **Копировать `projectDir/.context` в worktree или коммитить заметки:**
    отклонено: смешивает чужие заметки с прогоном и засоряет историю.
  - **Дать `subagent` дирижёру:** отклонено: обход карточек, слота, gate и
    бюджета.
  - **Только live e2e как доказательство:** отклонено: недетерминирован и не
    доказывает deny/отказ; логика доказывается unit-тестами с fake
    runtime/executor.
  - **Трёхзначный профиль в `permissions.ts` или отдельный модуль:**
    отклонено: `PermissionPolicy` deus остаётся allow/deny для детей и
    executor; профиль живёт на границе conduct с одним реальным потребителем
    (`session-watch.ts` получает callback), отдельный модуль был бы
    pass-through.
  - **Общий `.git/info/exclude` вместо per-worktree:** отклонён: меняет
    основное дерево и другие worktree; `git rev-parse --git-path info/exclude` в
    linked worktree указывает на общий файл, поэтому нужен
    `extensions.worktreeConfig` + worktree-local `core.excludesFile`.
  - **Отдельный `followUp`-путь без переиспользования watcher:** отклонён:
    дублировал бы poll/permission-loop; один watcher в `session-watch.ts`,
    `followUpWithConductorPermissions` = доставка `followUp(wait:false)` +
    `waitForSessionTurn` с gate.

- **Последствия:**
  - **R1 (атрибуция):** внешняя правка контракта во время хода дирижёра без
    активного change-ребёнка будет принята как его правка — по hash-разнице их
    не отличить. Митигация: журнал `contract-edited` с `hashBefore`/`hashAfter`,
    `strict` для тех, кому нужен контроль `SPEC.md`; риск пересматривается при
    появлении надёжного источника «кто писал файл».
  - **R2 (shell-обход):** `edit`-allow текстовый, shell не разбирается на argv;
    allow-лист узкий (4 read-only git-команды, одиночная строка, без опасных
    опций), остальное ask/deny, hash-guard ловит запись в контракт, код
    проходит gate и ревью. Это не песочница; textconv/porcelain-вывод
    документируются как ограничение.
  - **R3 (совместимость):** новые виды waiting и владелец контракта меняют
    инвариант R4 и решение 0001 («контракт у человека»). Нужны явные docs/ADR
    delta и обновление инвариантов, иначе ревью/верификация увидят
    противоречие: R4 ([invariants/runtime.md](../../invariants/runtime.md)) и
    C24 ([invariants/team.md](../../invariants/team.md)) получают новые
    проверяемые правила, а [0001](0001-conductor-mode.md) помечается
    `Amended by 0002` без переписывания истории.
  - Дирижёр может сам уточнять контракт и видеть файлы; `plan_update`
    перестаёт быть единственной легальной записью, но остаётся для точечных
    правок.
  - Появляется снимок принятого контракта: strict может откатить `SPEC.md`
    точно к последней принятой версии, включая `absent`; устаревший снимок
    запрещён инвариантом «каждый путь движения хэша пере-стейджит снимок».
  - `pendingTurn` закрывает потерю стоимости приостановленного хода, но
    добавляет опциональное состояние (v1-совместимое) и валидацию
    (`pendingTurn` не с `turnInFlight`/`turnBaseline` и только с `shell-ask`).
  - Сложность: новых модулей, зависимостей, тулов и агентов нет; новые
    helper'ы локализованы в `conduct.ts`, `session-watch.ts`, `worktree.ts`,
    `cli.ts`. `conduct.ts` и так большой: при появлении второго потребителя
    профиля/watcher'а их придётся вынести.

- **Revisit when:**
  - сменилась major-версия `@opencode/client` или сервера, либо изменилась
    семантика порядка/glob-матчинга permission-правил, набор действий
    (`execute`, `automation`) или формат `resources`;
  - появился надёжный источник «кто писал файл» (события tool-вызовов сессии,
    OS-аудит) — риск R1 можно снять, усилив атрибуцию, а не ослабив;
  - запрошены параллельные change-дети или второй писатель дерева;
  - дирижёру нужна правка кода/тестов/конфигов/доки или расширение shell
    allow-листа сверх 4 read-only git-команд — это пересмотр границы доверия;
  - сработал лимит: `handledConductorPermissionIds`, журнал или `pendingTurn`
    в реальном прогоне упёрлись в потолок, либо `conduct.ts` перестал
    помещаться в ревью без выноса профиля/watcher в отдельный модуль;
  - появился второй реальный потребитель трёхзначного профиля (кроме conduct);
  - изменилась политика подтверждения контракта (`strict`/`balanced`/`auto`)
    или владелец `.context` (durable-архив заметок);
  - worktree-config механизм (`extensions.worktreeConfig` +
    `core.excludesFile`) конфликтует с конфигурацией целевого репозитория или git
    меняет поведение per-worktree exclude.

Контракт задачи: [SPEC.md](../../SPEC.md), [PLAN.md](../../PLAN.md).
Предыдущее решение: [0001](0001-conductor-mode.md).
Режим и его тулы: [src/v2/docs/conductor.md](../../src/v2/docs/conductor.md).
Permission-профиль: [src/v2/docs/permissions.md](../../src/v2/docs/permissions.md).
Инварианты: R4 в [invariants/runtime.md](../../invariants/runtime.md), C24 в
[invariants/team.md](../../invariants/team.md).
