VERDICT: fail
Defect class: plan

# Верификация карточки C2 (2026-12-10-board-step4-final-gate) — угол «тесты: достижимость, различающая сила, точные имена»

Код и тесты C2 в пределах этого угла верны: все 11 тестов существуют с дословными
именами плана, краш- и resume-сценарии достижимы и различают реализацию
(доказано собственными мутациями в `/tmp/opencode/c2probe`), ослаблений прежних
тестов нет. Единственная находка — рассинхронизация текста самого `PLAN.md`:
индекс scratch-worktree краш-теста `-1` в карточке неверен по коду; факт —
`-2`. Класс `plan`, severity `Minor` (см. F1). По контракту вердикта
(`pass` только с `Defect class: none`) это `fail`; исправление — одна правка
текста плана, код и тесты не трогать.

## Находка

### F1 [Minor, plan] PLAN.md:370–372 — индекс `-1` не соответствует коду

План предписывает занять `scratch-${short}-1` с обоснованием «пост-мерж гейт
одной задачи уже использовал индекс 0, финальный получит 1». По коду общий
счётчик `deps.count` стартует с 0 (`src/v2/team.ts:3109`), сессионный
`executor.run` потребляет `index: deps.count.value++` (`team.ts:2344`) —
индекс 0 уходит сессии; пост-мерж `gateAtHead` получает 1
(`team.ts:1063`); финальный гейт получает 2. Реализованный тест занимает
`-2` и это корректно (комментарий в тесте объяснение даёт верно).

Доказательство мутацией: в копии `/tmp/opencode/c2probe` буквальный `-1` из
плана — красный (`'passed' == 'failed'`, exit 1), то есть буквальное
следование карточке дало бы нерабочий тест. `-2` — зелёный (контроль 2/2).
Downstream-карточки литерал `-1` не наследуют: C3 (PLAN.md:488) ссылается на
«коллизию из C2» без индекса.

Фикс (planner, не код): PLAN.md:370 `-1` → `-2`; PLAN.md:372 заменить
обоснование на «сессия уже использовала индекс 0 (`executor.run`,
`team.ts:2344`), пост-мерж гейт — 1, финальный получит 2».

Severity Minor: SPEC §8 и поведение не затронуты, реализованный тест верен;
риск — только буквальное следование плану (красный тест и соблазн «чинить»
код вместо текста). Не Major: расхождение обнаруживается чтением `gateAtHead`
и счётчика, а downstream литерала нет.

## Таблица проверок

| Команда | Exit | Число / хвост |
|---|---|---|
| `node --import tsx --test --test-name-pattern "final gate" src/__tests__/v2/team.test.ts` (репозиторий) | 0 | tests 12, pass 12, fail 0 (11 тестов C2 + C1 `detects a HEAD moved during the final gate`) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx --test src/__tests__/v2/team.test.ts` | 0 | tests 218, pass 218, fail 0, duration ~38 s |
| Контроль в `/tmp/opencode/c2probe` (без мутаций): `--test-name-pattern "reruns the final gate on resume\|fails the final gate when the gate crashes"` | 0 | pass 2, fail 0 |
| Мутация A (копия): пересчёт baseline на resume — снят guard `options.resume !== true` в `team.ts:2994` | 1 | fail 1: `AssertionError: 'skipped' == 'failed'` (`reruns…`, тест:3384 копии) — тест различает исходный vs пересчитанный baseline |
| Мутация B (копия): краш-тест занимает `scratch-${short}-3` вместо `-2` | 1 | fail 1: `'passed' == 'failed'` (тест:3555 копии) — без коллизии финальный гейт проходит чисто; тест не вакуумный |
| Мутация B2 (копия): буквальный `-1` из PLAN.md:370 | 1 | fail 1: `'passed' == 'failed'` — план-литерал красен, `-2` в репозитории зелён |

Мутации выполнялись только в копии `/tmp/opencode/c2probe`
(`cp -a src package.json tsconfig.json`, симлинк `node_modules`);
репозиторий не менялся: `git status`/`git diff --numstat` после проб
идентичны исходным, `cmp` восстановленного `team.ts` в копии — совпал.

## Карта DoD ↔ evidence

| # | Пункт | Evidence | Статус |
|---|---|---|---|
| 1 | 11 точных имён из PLAN.md C2 §5 | Скриптовая построчная сверка: все 11 строк плана (PLAN.md:333–374) присутствуют дословно в `team.test.ts` (3258 `runs…`, 3289 `fails…without moving`, 3317 `skips…did not move`, 3341 `masks…`, 3359 `reruns…resume…`, 3391 `skips…without a run baseline`, 3409 `skips…resumed run with unchanged`, 3440 `skips…interrupted`, 3463 `treats a HEAD moved…`, 3497 `skips…HEAD cannot be read`, 3534 `fails…gate crashes`). Расхождений нет | pass |
| 2 | R2-01 закрыт; краш достижим; `-2` vs `-1` | `skips…HEAD cannot be read` (3497): удаляет `.git` после мержа (`onMergedOnce`), ассертит `skipped`/`head unreadable`, `teamExitCode===2`, отсутствие `final-gate.json`, env-лог = 3. `fails…gate crashes` (3534): коллизия `scratch-${short}-2`; путь подтверждён чтением — `prepareWorkdir` бросает `worktree already exists` (`worktree.ts:114-115`) до `try` в `gateAtHead` (`team.ts:1063-1064`), catch выхода даёт синтетический failed; достижимость — мутации B/B2 (красные без точной коллизии) + зелёный контроль. Отклонение `-2` — факт по коду (сессия 0 / пост-мерж 1 / финал 2), план надо поправить → F1 | pass по существу;Minor plan-дефект текста (F1) |
| 3 | Resume-тест различает реализации | Мутация A в копии: пересчёт baseline на resume → тест красный `'skipped' == 'failed'`, exit 1 (совпало с заявлением исполнителя); без мутации — зелёный. Плюс ассерты `baselineHead === before`, `head === externalHead`, exit 1 (тест:3359+) | pass |
| 4 | Env-логи с явными числами | `printf "x\n" >> "$DEUS_GATE_LOG"` во всех трёх ногах (3327/3427/3512); ассерты `lines.length === 1` (3337, только baseline), `=== 1` (3437, baseline этой инвокации на resume), `=== 3` (3528, baseline+session+post-merge при unreadable HEAD). Не «лог не пуст» | pass |
| 5 | Ослабления прежних тестов отсутствуют | `git diff --numstat src/__tests__/v2/team.test.ts` = `386 insertions, 0 deletions` (против HEAD, включая C1); ни одной удалённой/изменённой строки прежних тестов, post-merge ассерты не тронуты; полный файл 218/218 | pass |
| 6 | Прогоны зелёные, typecheck 0 | Точечный «final gate» 12/12 exit 0; полный `team.test.ts` 218/218 exit 0; `npm run typecheck` exit 0 (таблица выше) | pass |

## Что не удалось проверить и почему

- Живые прогоны не запускались (по заданию — C6). Угол «тесты» от этого не
  страдает: все проверяемые утверждения DoD 1–6 закрыты юнит-прогонами и
  мутациями.
- Остальные углы C2 (вердикты/exit в живом дереве, отчёт C3, маркер/заметки
  C4) вне scope этой проверки и данным вердиктом не покрываются.

## Итог

- Проверено: имена (11/11 дословно), достижимость краш-сценария (мутации
  B/B2 + чтение `prepareWorkdir`/`gateAtHead`), различающая сила
  resume-теста (мутация A), env-счётчики 1/1/3, отсутствие ослаблений
  (diff 386+/0−), точечный и полный прогоны, typecheck.
- Прошло: DoD 1, 3, 4, 5, 6 полностью; DoD 2 по существу (R2-01 закрыт,
  краш-тест достижим и не вакуумный).
- Не прошло: только синхронизация текста плана по индексу — F1
  (`Defect class: plan`, Minor). Код и тесты исправлений не требуют.
