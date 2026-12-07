# Code verification — C6 phase 2a (`card-stack`: discover/approval/пауза)

> Дата: 2026-12-07
> Baseline: HEAD `9e1a07c` + C1–C6 (C7–C12 не начаты)
> SPEC: `SPEC.md` (`Status: confirmed`, §5 S2–S4, §6, §7.2, §8.1, §11.2)
> PLAN: `PLAN.md` (`Status: accepted — phase 2a`), карточка C6 (стр. 819–932)
> Проверяющий: независимый verifier; код/тесты/SPEC/PLAN не изменялись.

## Вердикт

**pass** — карточка C6 реализована в объёме своего контракта и подтверждена
executed-командами. **Defect class: none.**

Отдельно: **Definition of Done 2a этим коммитом ещё не достигнут** — §11.2
требует planning-сессию в том же прогоне, её даёт C7 (следующая карточка).
Это не дефект C6, а запланированная граница; закрывать 2a как готовую нельзя
до C7 + C12.

```text
Defect class: none
```

## Команды и evidence

| # | Команда | Exit | Числа / хвост |
|---|---|---|---|
| 1 | `npm run typecheck` | 0 | `tsc --noEmit`, вывода нет |
| 2 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 67`, `pass 67`, `fail 0` |
| 3 | `node --import tsx --test src/__tests__/v2/card-stack.test.ts` | 0 | `tests 26`, `pass 26`, `fail 0` |
| 4 | `node --import tsx --test src/__tests__/v2/card-checkpoint.test.ts` | 0 | `tests 41`, `pass 41`, `fail 0` |
| 5 | `TMPDIR=/tmp/opencode npm test` | 0 | `tests 933`, `pass 933`, `fail 0`, `duration_ms 29251` (весь V1+V2 набор, phase-1 регрессия зелёная) |
| 6 | `git diff --check` | 0 | вывода нет |
| 7 | `grep -n "Board\|from \"./board\"" src/v2/card-stack.ts` | 1 (нет совпадений с `Board`) | единственный импорт: `import type { TaskFlow } from "./board.ts"` (type-only, стирается при компиляции); слово «board» — только в комментариях |
| 8 | `grep -rn "runCardStack" src --include=*.ts` | — | определение в `src/v2/card-stack.ts:507` + вызовы только в `card-stack.test.ts`; production-вызовов нет |
| 9 | smoke (fake executor, `TMPDIR=/tmp/opencode`, inline `node --import tsx`) | 0 | см. таблицу ниже |

Замечание по числу тестов: в контексте задачи указано «27 тестов», фактически
в `card-stack.test.ts` **26** `it`, в `card-checkpoint.test.ts` — 41, вместе
67 (совпадает с `Status` карточки C6). Расхождение на 1 — неточность описания,
не дефект кода.

## Smoke (fake executor, реальные файлы в /tmp/opencode)

| Сценарий | Наблюдение |
|---|---|
| auto-approval, `flow=stack`, `questions=[]` | `plan_accepted`; card `phase=planning`, `status=running`, `approval.mode=auto`, `spec.hash===approval.hash`, `usage=1`; executor вызван 1 раз |
| executor видит checkpoint | внутри `run` прочитан `card.json`: `{phase:"discover", status:"running"}` |
| prompt | содержит и `TITLE-9`, и `GOAL-9` |
| повторный вызов на `phase=planning` | `plan_accepted`, phase остаётся `planning`, **executor calls +0**, `card.plan` отсутствует (заглушка C6) |
| `stack_strict`, `questions=[]` | `awaiting_spec` / `phase=awaiting_spec` / `status=waiting`, `approval` отсутствует; повтор — снова `awaiting_spec`, calls остался 1 |
| adoption по `discover-attempt-1.md` (без SPEC) | `plan_accepted`, `calls=0`, SPEC создан и получил `> Status: confirmed` |
| adoption, `attempt=3`, вопросы | `attempt=3`, `stackRun=run-abc123`, `phase=awaiting_spec`, `status=waiting`, `questions=["Q?"]`, SPEC на диске |
| `maxCost=1` | `failed`, `error="cost_not_ready"`, executor calls 0 |
| `phase=implementing` без approval/plan | `blocked`, executor calls 0 |
| `phase=closing` + `status=succeeded` (валидный plan) | `plan_accepted`, executor calls 0, status сохранён |
| `cardDir` вне `.deus/runs/<stackRun>/<taskId>` | `failed`, `invalid_input: cardDir must be ...` |
| пустой `spec_markdown` | `blocked`, card `status=blocked`, сессия была одна |
| board-файлы | в project dir создан только `.deus`; `board.db` не появляется |

## Acceptance C6 (по контракту карточки и SPEC §11.2)

1. **`card.json` существует до executor** — `card-stack.test.ts` «writes the
   checkpoint before the session…»; smoke `cardAtSession={phase:discover,
   status:running}`. Граница: checkpoint создаёт вызывающая сторона
   (`initCard` в тесте, в проде — C8); `runCardStack` при отсутствии файла
   fail-closed возвращает `blocked invalid_checkpoint`, сессию не запускает.
2. **Prompt title+goal** — тест и smoke: оба фрагмента в prompt, передаётся
   `buildArchitectPrompt(taskText)`.
3. **Auto-approval `stack` + пустые вопросы** — тест «auto-approves…» + smoke:
   `approval.mode=auto`, хэши совпадают, `phase=planning`, результат не
   `awaiting_spec`, доска не затронута (кода доски нет).
4. **Human/awaiting с вопросами** — тест «parks… awaiting_spec»: `phase=
   awaiting_spec`, `status=waiting`, `questions.md`, approval нет.
5. **`stack_strict` всегда awaiting** — тест «parks … strict even with no
   questions» + smoke: approval отсутствует, повторных сессий нет.
6. **Повторный awaiting без сессий** — тест «is idempotent…»: второй вызов
   `awaiting_spec`, `executor.calls.length===1`.
7. **Approval + awaiting → planning** — тест «normalizes approval … after the
   hash check» + smoke: `phase=planning`, `status=running`, calls 0. Hash guard:
   тест «blocks an approval whose SPEC bytes changed».
8. **Adoption после crash** — 5 тестов: артефакт до SPEC; SPEC после crash;
   questions; approved SPEC не перезаписывается (blocked + байты SPEC целы);
   противоречия (invalid draft / SPEC без draft / questions.md без draft).
   Attempt сохраняется (smoke `attempt=3`), SPEC/questions принимаются, сессий 0.
9. **Противоречия → blocked** — тесты adoption + smoke с пустым SPEC.
10. **Post-retry нормализация** — `blocked` + `phase=discover` → `running` до
    сессии; `interrupted` + `phase=planning` → `running`, сессий 0 (C7 ещё нет).
11. **`waiting` вне `awaiting_spec` → blocked** — тест preflight; это же
    гарантирует `validateCard` в `card-checkpoint.ts`.
12. **`cancelled` terminal** — тест: `cancelled`, calls 0, без сессий.
13. **`implementing`/`running` → `plan_accepted` + `status=blocked`** — тест;
    без approval/plan — `blocked` (validateCard), сессий 0.
14. **`maxCost` без сессии** — тест + smoke: `failed / cost_not_ready`, calls 0.
    (Код при этом читает card, чтобы вернуть последнее состояние; сессии и
    мутаций нет — контракту «до сессии» не противоречит.)
15. **Usage после сессии / unknown** — тесты: complete-запись с `usageKey`
    `<stackRun>/<taskId>/1`, `role=architect`, `cost=0.01`; unknown —
    `costKnown=false`, поля `cost` нет; failed-сессия с sessionID тоже попадает
    в ledger; phase записывается.
16. **Board не вызывается** — единственный импорт `board.ts` — `import type`;
    production-вызовов `runCardStack` нет; board.db в smoke не создаётся.
17. **Артефакты в card dir** — `discover-attempt-N.md`, `SPEC.md`,
    `questions.md` пишутся в `options.cardDir`; в workDir/корень ничего не
    пишется (smoke: в project dir только `.deus`).

## Заглушка `plan_accepted` для `phase=planning/plan_review`

**Verdict: допустимая граница C6, не дефект C6/C8 при текущем порядке карточек.**

Evidence:

- C6-контракт прямо требует этого поведения: `PLAN.md` C6 «phase=planning/
  plan_review → не повторять discover», тест «flow=stack пустые вопросы: …
  planning-сессия в этом же вызове не обязательна (C7), но результат не
  awaiting_spec»; тест «normalizes an interrupted planning card without
  starting C7» ожидает `plan_accepted`.
- Код (`runLaterPhase`, `card-stack.ts:469-475`) лишь нормализует
  `blocked/failed/interrupted → running` (CAS) и возвращает `plan_accepted`;
  PLAN не требуется. Smoke: `phase=planning`, `plan` отсутствует,
  `plan_accepted`, calls 0.
- `plan_review` без PLAN недостижим: `validateCard` требует `plan` для
  `plan_review` и далее; `planning` требует approval, но не plan.
- C8 (`PLAN.md:1196-1202`) трактует `plan_accepted` как staging-останов и
  ожидает card уже `phase=implementing/status=blocked`, то есть контракт C8
  рассчитан на результат **C7**, а не C6. C8 не начат (`team.ts` не изменён,
  `runCardStack` нигде в проде не вызывается), C7 идёт раньше C8 по
  dependency map. Поэтому «маскировки» отсутствия PLAN в работающей системе
  сейчас нет: нет потребителя, который принял бы stub за принятый план.

Обязательное условие, чтобы граница не стала дефектом: C7 должен заменить
ветку `planning/plan_review` реальным planner/reviewer-путём и обновить два
теста, фиксирующих нынешний `plan_accepted` для этих фаз; C8 нельзя вливать
раньше C7. Это зафиксировано как риск, а не как дефект C6.

## Регрессии и связи (проход G)

- **Изменённые production-файлы C6:** только новый `src/v2/card-stack.ts` и
  новый тест; `card-checkpoint.ts` — модуль C3 (не менялся в рамках C6 по
  логике карточки). Существующие `board.ts`/`team.ts`/`cli.ts`/`store.ts` в
  C6 не правились.
- **Вызовы:** `runCardStack` не импортируется ни одним production-модулем,
  поэтому поверхность регрессии на team/CLI нулевая. `import type` из
  `board.ts` стирается компилятором, рантайм-связи с доской нет.
- **Второй writer:** `card-checkpoint` остаётся единственным writer
  `card.json`; `card-stack` меняет card только через `writeCard`/`approveSpec`/
  `appendUsage`; `board.db` не открывается. Инвариант «Board не читает card,
  checkpoint не пишет board» не нарушен.
- **Phase 1:** полный `npm test` — 933/933; `team.ts` не менялся; live-CLI
  stack-flow в C6 не включается (это C4). `flow=session`-путь не затронут.
- **Скрытое состояние/флаги:** новых глобальных флагов и кэшей нет; состояние
  живёт в `card.json` и файлах card dir; feature-флага в C6 нет (он в C8).

## Замечания и границы (не дефекты C6)

1. **Initial checkpoint создаёт C8, не C6.** Тест I3 доказывает «card виден
   исполнителю», но создаёт card сам через `initCard`; `runCardStack` при
   отсутствии файла блокирует. Если C8 забудет `initCard`, получится
   fail-closed `blocked`, а не оплаченный discover — безопасно, но C8 обязан
   покрыть порядок §1.4 тестом.
2. **Брошенный executor не пишет usage.** Если `executor.run` кинул исключение,
   `execute` возвращает failed-`StepExecution` без `sessionID`, и
   `appendSessionUsage` пропускает ledger. Это согласовано с PLAN §1.6
   («2a не пишет pending; costKnown=false…»); закрывается в 2c. Для failed-
   сессии с `sessionID` запись есть (тест).
3. **`maxCost` + битые id.** Проверка `maxCost` идёт до валидации `cardDir`;
   при невалидном `stackRun`/`taskId` вернётся `cost_not_ready`, а не
   `invalid_input`. Внешне не опасно (сессии нет), но порядок guard-ов
   отличается от «сначала invalid_input».
4. **Имя теста про maxCost** («before reading») сильнее факта: код читает card
   для возврата последнего состояния. Мутаций/сессий нет.
5. **`questions.md` не пишется в auto-ветке** (пустые вопросы); SPEC §3.1
   перечисляет файл в checkpoint, но S2/§7.2 не требуют его при пустых
   вопросах. Для human/awaiting файл есть.

## Что не проверено и почему

- **Planning/plan_review реальными сессиями** — C7 не начат, вне scope C6.
- **Team-маршрутизация, recovery, `board.awaitSpec`/`board.block`, cross-run,
  staging-останов** — C8/C9 не начаты; `team.ts` не изменён.
- **CLI `spec-ready`/`set-flow`/`--board`** — C4/C5/C10; C6 их не трогает,
  отдельно не перепроверялись (полный suite зелёный).
- **Конкурентный CAS между процессами** — покрыт тестами C3, отдельный
  многопроцессный smoke не запускался.
- **Live/paid прогоны** — запрещены условиями; использовался только fake
  executor и `/tmp/opencode`.
- **C7–C12** — не начаты, реализация отсутствует.

## Итог

C6 выполнена: discover/approval/пауза, adoption, нормализация phase/status,
ledger, отсутствие Board подтверждены 67 тестами, полным `npm test` (933),
typecheck 0 и smoke-прогонами. Заглушка `plan_accepted` для `planning/
plan_review` — допустимая граница C6 при условии, что C7 заменит её до C8.
Готовность **всей** phase 2a пока не наступила: §11.2 «planning-сессия в том же
прогоне» реализуется в C7.

```text
Defect class: none
```
