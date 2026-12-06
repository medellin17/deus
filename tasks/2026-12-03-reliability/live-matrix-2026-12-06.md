# Live matrix deus — 2026-12-06

> Верификатор: независимый прогон live-сценариев `deus` V2.
> Корень: `/mnt/disk-e/vibecoding/Project-Systems/deus`, HEAD `08b08b3`.
> Код не менялся: `git diff --stat -- 'src/v2/*.ts'` пуст, коммитов нет.
> Дата прогона: 2026-12-06.

## 1. Модель, smoke, бюджет

| Параметр | Значение | Статус |
|---|---|---|
| Run model (stack) | `opencode-go/deepseek-v4.1-flash#low` | `ПОДТВЕРЖДЕНО` (run.json) |
| Paid implementer / verifier | `#low` / `#high` | `ПОДТВЕРЖДЕНО` (step-файлы) |
| Local mechanical executor | `bonsai/bonsai#xhigh` | `ПОДТВЕРЖДЕНО` (attempt-1) |
| Smoke `opencode-go/deepseek-v4.1-flash#high` | ok | `ПОДТВЕРЖДЕНО` ранее, в этом проходе не перезапускался |
| OpenCode service | `opencode.exe serve --service` работает, Node v26.13.1 | `ПОДТВЕРЖДЕНО` |
| Бюджет этой сессии | ≤ $0.10 | соблюдён |
| Расход этого прохода (resume) | **$0.009503832** | `ПОДТВЕРЖДЕНО` (run.json) |
| Суммарно по всем сценариям | **$0.025583172** | расчёт по артефактам |

Resume сам по себе — живое доказательство доступности `#high` и `#low`: verifier
`#high` отработал 1m46s, close `#low` — 40s, оба succeeded.

## 2. Матрикс сценариев

Команды для сценариев 1a/1b/2/4 восстановлены по логам и коду (`teamExitCode`,
`stackExitCode`); точный исходный argv предыдущей сессии не сохранён. Exit-коды
1a/1b/2/4 выведены из кода + лога, прямого захвата кода выхода нет. Для 3b exit
захвачен напрямую.

| # | Сценарий | Команда (суть) | exit | Run ID | Расход | Evidence | Verdict |
|---|---|---|---|---|---:|---|---|
| 1a | Budget stop, реальное накопление | `--team-run --team-name live --model …#low --max-cost 0.001` | 1* | `run-20261206T134259161Z` | $0.002244426 | `team.json summary.costCapped=true`, `cost=0.002244426`; лог: `cost limit exceeded: ~$0.0022 > $0.0010`, `stopped-by-cost` | pass |
| 1b | Budget stop на resume | `--team-run --team-name live --resume run-20261206T134259161Z --model …#low` | 1* | тот же | $0.000000000 | лог: `continuing with cost ~$0.0022`, `cost cap reached (~$0.0022), stopping`; `summary.cost` не вырос | pass |
| 2 | Параллельный пул `--team-parallel 3` | `--team-run --team-name live --team-parallel 3 --model …#low` | 2* | `run-20261206T134408429Z` | $0.006819954 | `team.json`: `merged=3, blocked=1, errors=0, rounds=1`, `cost=0.006819954`; лог: `parallel: 3`, 3 merged-коммита | pass |
| 3a | Эскалация `implementer-local → implementer` (исходный прогон) | `--pipeline stack --from-plan` (исходный) | 1* | `run-20261206T151000000Z` | $0.007014960 | локальный `blocked/needs-exploration` → один платный implementer → `deploy-label.txt=stable`; verifier attempt 1 упал по таймауту 300s | pass (эскалация) / исходный run failed (environment) |
| 3b | Resume того же stack-прогона | `node --import tsx src/v2/cli.ts --cwd /tmp/opencode/deus-live-f --pipeline stack --resume run-20261206T151000000Z` | **0** | тот же | $0.009503832 | verify attempt 2 `pass` (1m46s), close ok (40s), `status: succeeded` | pass |
| 4 | Unknown price preflight | `--team-run --team-name live --model opencode-go/glm-5.3 --max-cost …` | 1* | — (до создания run) | $0.000000000 | `error: team: cost is unknown for model opencode-go/glm-5.3; --max-cost requires a known model price` | pass |

\* exit выведен из `teamExitCode`/`stackExitCode` по логу и артефактам, а не захвачен
напрямую. Для 3b exit зафиксирован: `=== resume exit=0 2026-12-06T14:05:06Z`.

## 3. Сценарий 3 — детали эскалации

### 3.1 Цепочка эскалации (подтверждена артефактами)

1. `step-00-implement-deploy-label-attempt-1.md`: `implementer-local`,
   `bonsai/bonsai#xhigh`, 46s, $0.0000, вернул bare JSON
   `{"status":"blocked","defect":"needs-exploration", ...}` с evidence.
2. `step-00-implement-deploy-label-escalation-pending.md`: тот же результат
   помечен `status: failed`, `error: escalation pending` — чекпоинт эскалации.
3. `step-00-implement-deploy-label-attempt-2.md`: платный `implementer`
   `opencode-go/deepseek-v4.1-flash#low`, 10s, ~$0.0027, другой sessionID
   (`ses_db45dc6a…` против локального `ses_db45e7af0…`), создал
   `deploy-label.txt` = `stable`.
4. `card-01-deploy-label-diff.md`: `?? deploy-label.txt`, gate passed.

### 3.2 Counters и feedback (снапшот чекпоинта до resume)

Значения сняты до resume и подтверждены повторным разбором:

| Поле | Значение | Комментарий |
|---|---|---|
| `stack.cardEscalated` | `true` | на чекпоинте; после успешного close сброшено в `false` (транзиентное поле) |
| `stack.escalationFeedback` | содержит `defect: needs-exploration`, путь `.deploy/label`, значение `stable` | побайтно совпал с `formatImplementerBlock(local block)` |
| `stack.cardRework` | `0` | |
| `stack.cardPlanRework` | `0` | |
| `stack.gateAttempt` | `1` | итог после одного успешного gate; до платного вызова код ставит `0` |
| `agentUsage.implementer-local.sessions` | `1` | |
| `agentUsage.implementer.sessions` | `1` (до resume) | после resume стало `2`, потому что close-шаг тоже идёт под агентом `implementer` |
| `agentUsage.verifier.sessions` | `1` (до resume) | после resume стало `2` |

Важно: после завершения прогона `stack.cardEscalated` снова `false`, а
`escalationFeedback` — `null`. Это нормальный сброс состояния карточки при переходе
в `verifying`/`closing`, а не потеря эскалации. Факт эскалации доказывают
step-файлы `attempt-1` + `escalation-pending` + `attempt-2` с разными sessionID.
Это же независимо зафиксировал verifier attempt 2 в своём evidence.

### 3.3 Проверка acceptance SPEC

| Acceptance (SPEC) | Evidence | Статус |
|---|---|---|
| Exactly one paid implementer session follows the local block | единственный implement-шаг — attempt 2 (`implementer`, отдельный sessionID); resume добавил только verify+close, не implement | `ПОДТВЕРЖДЕНО` |
| `cardEscalated=true` и `escalationFeedback` содержит локальное evidence | снапшот чекпоинта + побайтное совпадение с `formatImplementerBlock` | `ПОДТВЕРЖДЕНО` |
| `gateAttempt` сброшен в 0 перед платным вызовом | код `src/v2/stack.ts:2086` (`gateAttempt: 0` в чекпоинте эскалации); итог `gateAttempt=1` = ровно один gate | `ПОДТВЕРЖДЕНО` по коду + консистентности |
| `requireChanges=false` для escalated attempt | код `src/v2/stack.ts:2059` (`progress.cardPlanRework === 0 && progress.cardEscalated !== true`) | `ПОДТВЕРЖДЕНО` по коду |
| Deploy label скопирован из репозитория | `deploy-label.txt` = `stable\n`, `.deploy/label` = `stable\n`; `grep -qx 'stable'` ok; verifier `pass` | `ПОДТВЕРЖДЕНО` |

### 3.4 Итог resume

- Команда: `node --import tsx …/src/v2/cli.ts --cwd /tmp/opencode/deus-live-f --pipeline stack --resume run-20261206T151000000Z`
- Exit: **0**, длительность ~2m26s (14:02:40 → 14:05:06Z).
- `verify-deploy-label` attempt 2: **succeeded**, 1m46s, ~$0.0046, verdict `pass`, 0 findings.
- `close` attempt 1: **succeeded**, 40s, ~$0.0049, gate passed.
- Финальный `status: succeeded`, phase `closing`, `verdict: pass`, `error: null`.
- Исходный timeout 300s не повторился: resume пошёл с дефолтным шаговым таймаутом
  900s (в resume-команде нет `--timeout`), verify уложился в 106s. Это
  операционное/окруженческое объяснение, не дефект кода.

## 4. Расход

| Источник | Стоимость |
|---|---:|
| 1a budget stop | $0.002244426 |
| 1b resume | $0.000000000 |
| 2 parallel pool | $0.006819954 |
| 3a исходный stack-прогон | $0.007014960 |
| 3b resume (verify + close) | $0.009503832 |
| 4 preflight | $0.000000000 |
| **Итого** | **$0.025583172** |

Проверка: `agentUsage` финального run.json = `0 + 0.007561782 + 0.008957010 = 0.016518792`
= $0.007014960 (3a) + $0.009503832 (3b). Суммы сходятся.

## 5. Классификация

- **pass:** 1a, 1b, 2, 3a (эскалация), 3b (resume), 4.
- **fail:** нет.
- **not run:** нет обязательных сценариев, которые были пропущены.
- **environment-blocked:** verifier attempt 1 в 3a (`step timed out after 300s`) —
  таймаут шага/медленный ответ модели, не логическая ошибка; успешно повторён в 3b.
  Класс: `environment`.

**Defect class: none** — реализация соответствует SPEC и acceptance; эскалация
прошла ровно один раз, counters нулевые, resume довёл прогон до `succeeded`.

## 6. Что осталось непроверенным

1. **`gateAttempt=0` перед платным вызовом** — транзиентное значение нигде не
   персистится отдельным снапшотом. Подтверждено только кодом (`stack.ts:2086`)
   и тем, что итоговый `gateAttempt=1` означает ровно один gate.
2. **`requireChanges=false`** — флаг не пишется в run.json; подтверждён только
   кодом (`stack.ts:2059`). Артефакт attempt-2 не противоречит.
3. **Apply/merge** — прогон шёл с `worktree: false`, `apply: null`; ветка
   применения изменений не упражнялась.
4. **Unit/typecheck** — не запускались: runtime-TS не менялся (`git diff -- src/v2/*.ts`
   пуст), задача — live-матрикс. Полный suite на HEAD `08b08b3` в этом проходе не
   перепроверялся.
5. **Точные исходные argv** для 1a/1b/2/4 не сохранены; команды в таблице
   восстановлены по логам и коду, exit-коды для них выведены, а не захвачены.
