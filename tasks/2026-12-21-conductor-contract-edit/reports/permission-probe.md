# C0: проверка ГИПОТЕЗ серверного permission-оверлея

> Задача 2026-12-21-conductor-contract-edit. Источники: официальная документация
> OpenCode 2 «Permissions» (opencode.ai/docs/permissions, v2) и исходник
> `anomalyco/opencode/packages/core/src/permission/policy.ts` (ветка dev),
> найденные web-поиском 2026-12-21. Локально сервер собран в бинарь
> (`@opencode/cli/bin/opencode.exe`), исходников на машине нет; живая проба
> через PTY не проводилась (нет готового harness, риск ложного результата).

## Итоговые выводы

- **Порядок правил = ПОСЛЕДНЕЕ совпадение побеждает** (`matchLast`/`findLast`
  в `policy.ts`; дока: «The last matching rule wins, so the specific
  exceptions follow the broad rule»). Широкое правило ставится первым,
  исключения — после.
- **default = `ask`**, если не совпало ни одно правило (`evaluateRule(...) ??
  { action, resource: "*", effect: "ask" }`; дока: «If nothing matches, the
  answer is ask»). Дефолт не `allow`.
- **MCP-действия = `<server>_<tool>`** (например `deus-conductor_spawn`),
  resource `*`. Это отдельные действия, не `execute`/`automation`.
- **`execute` = `*`**; `deny` на `execute` выключает Code Mode. `automation`
  сервером как отдельное действие не описано; в C1 оно остаётся deny (если
  сервер его знает), иначе действует default `ask`.
- **Wildcard**: `*` = любой прогон символов, **включая `/`**; `?` = один
  символ; паттерн должен совпасть с целой строкой. Поэтому `.context/*`
  покрывает и `sub/x.md)`; `git status *` покрывает и голый `git status`
  (шаблон, кончающийся на пробел + `*`).
- **Составная shell-команда разбивается сервером на части**: «any deny denies
  the operation; otherwise any ask asks; otherwise allowed». То есть
  `git status && git commit` не станет allow только из-за allow-префикса,
  если у второй части есть deny/ask; но allow-префикс без явного deny второй
  части оставит её в `ask`.
- **Ресурсы**: `shell` = сырой текст команды; `edit` = целевой путь (для
  edit/write/patch); `read` = путь (относительный внутри проекта, абсолютный
  снаружи); `external_directory` = внешний каталог, обычно `.../*`.

## Статусы по вопросам карточки

| Вопрос | Статус | Ответ / источник |
|---|---|---|
| Первое или последнее совпадение? | ПОДТВЕРЖДЕНО | последнее. `policy.ts: matchLast(... rules.findLast ...)`; дока v2. |
| Default для неописанного действия/ресурса? | ПОДТВЕРЖДЕНО | `ask` (`evaluate` fallback). |
| Действия MCP-вызовов дирижёра `deus-conductor_*`? | ПОДТВЕРЖДЕНО (форма) | `<server>_<tool>`, resource `*`. Конкретные имена тулов нашего MCP-сервера = ГИПОТЕЗА: `deus-conductor_spawn` и т.п.; проверить в C2 тесте с fake runtime или логом события. |
| `execute`/`automation`? | ПОДТВЕРЖДЕНО для `execute` (`*`, deny выключает Code Mode); `automation` — ГИПОТЕЗА (не описано, default ask). |
| glob-семантика `*`/`**`? | ПОДТВЕРЖДЕНО | `*` включает `/`; `**` эквивалентен двум `*` (та же семантика «любой прогон»); `?` — один символ. |
| Ресурс `git status` без аргументов? | ПОДТВЕРЖДЕНО | текст команды `git status`; правило `git status *` его покрывает. |
| Ресурс вложенного `edit .context/sub/x.md`? | ПОДТВЕРЖДЕНО (форма) | целевой путь; `*` включает `/`, значит `.context/*` покрывает. |
| Обычный `edit SPEC.md` / `PLAN.md` / `plan.json` / `src/foo.ts`? | ПОДТВЕРЖДЕНО (форма) | целевой путь, относительный внутри проекта (например `SPEC.md`, `src/foo.ts`). |
| `read .env`? | ПОДТВЕРЖДЕНО (форма) | путь `.env`; секрет-deny — на нас. |
| `edit .context/../x` и абсолютные пути? | ГИПОТЕЗА | дока не говорит, нормализует ли сервер путь до матчинга. Поэтому локальная `decideConductorPermission` обязана нормализовать через `path.resolve`/`path.relative`, а серверный deny на `..` и абсолют вне корня остаётся defense-in-depth. |
| Нужны ли `**/`-варианты? | ПОДТВЕРЖДЕНО | не обязательно: `*` уже включает `/`; `**/.context/**` полезен только как deny для «.context вне корня» — держим как defense-in-depth. |
| git-опции `--output`, `--no-index`, `--ext-diff`, `--textconv`, `-O`, `--exec-path`, `--upload-pack`, `-c`, `--config*` | ПОДТВЕРЖДЕНО, что нужно: `git diff --output=SPEC.md` матчится правилом `git diff *`; отдельного deny на опции у нас нет. | Добавить deny-правила ПОСЛЕ allow (last match wins) и deny в локальной функции. |

## Шаблоны для C1 (по факту C0)

Оверлей дирижёра (порядок в списке важен: широкие первыми, исключения последними):

```
{ action: "read",  resource: "*", effect: "allow" }          // широкое
{ action: "read",  resource: "**/.env*", effect: "deny" }     // и ключи/.ssh/.aws/.gnupg
{ action: "edit",  resource: "*", effect: "deny" }
{ action: "edit",  resource: "SPEC.md", effect: "allow" }
{ action: "edit",  resource: "PLAN.md", effect: "allow" }
{ action: "edit",  resource: ".context/*", effect: "allow" }
{ action: "edit",  resource: "**/.context/*", effect: "deny" } // defense-in-depth: .context вне корня нельзя
{ action: "shell", resource: "*", effect: "ask" }
{ action: "shell", resource: "git status *", effect: "allow" }
{ action: "shell", resource: "git diff *",  effect: "allow" }
{ action: "shell", resource: "git log *",   effect: "allow" }
{ action: "shell", resource: "git show *",  effect: "allow" }
{ action: "shell", resource: "*--output*",  effect: "deny" }   // последними: deny побеждает
{ action: "shell", resource: "*--no-index*", effect: "deny" }
... (--ext-diff, --textconv, * -O *, --exec-path, --upload-pack, *-c *, --config*)
// MCP-действия deus-conductor_* не deny: они идут отдельными action с resource "*".
// execute: deny; automation: deny (если сервер знает действие).
```

Важно: allow-паттерн для `git` должен быть `git status *` (покрывает и голый
`git status`), а не `git status`, иначе с аргументами не совпадёт.

## Что осталось непроверенным

- Точные `action`/`resources`, которые сервер шлёт для наших MCP-тулов, и
  нормализация `..`/абсолютных путей в `edit` — ГИПОТЕЗЫ; проверяются тестами
  C1/C2 с fake runtime или журналом события `permission.asked` в живом прогоне.
- `automation` как действие сервера не подтверждено.
