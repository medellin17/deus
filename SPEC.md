# SPEC: третий класс выхода verify — дефект плана

> Статус: `implemented` (C1–C6; typecheck 0, full suite 678/678)
> Дата: 2026-11-30
> Источник: `.context/card-blocker-idea.md`
> Режим: stack pipeline; legacy-пайплайны и team не меняют контракт

## 1. Проблема

Сейчас два разных сбоя выглядят одинаково — `changes_requested`:

1. код не соответствует карточке/SPEC;
2. сама карточка PLAN невыполнима или противоречит SPEC.

Во втором случае runner повторно запускает `implementer` с тем же текстом карточки.
Бюджет сгорает без шанса на успех, а если исполнитель точно реализует плохую
карточку, verifier может вернуть `pass`, потому что «к карточке претензий нет».
Причина дефекта нигде не названа, и человек видит только «card rework limit».

## 2. Цель

Ввести машинную классификацию дефекта в вердикте и разветвить stack lifecycle:

- `code` — чинится повторным `implementer` (как сейчас);
- `plan` — карточка пересматривается точечно: `planner` правит одну карточку,
  `reviewer` проверяет только её, затем `implementer` получает новую карточку;
- `spec` — run останавливается `blocked` с вопросом человеку; код и план не трогаются;
- `environment` — run останавливается `blocked` с указанием, что проверить;
- `none` — допустим только при `pass`.

Дополнительно `implementer` получает машинный контракт `BLOCKED`, который служит
сигналом для той же маршрутизации, но не заменяет вердикт verifier.

## 3. Инварианты

1. **Классифицирует verifier, не implementer.** `BLOCKED` от исполнителя — сигнал;
   окончательный класс дефекта ставит verifier (для plan-маршрута — targeted reviewer).
2. **Нет ложного `pass`.** Если реализация верна по карточке, но карточка нарушает
   SPEC (acceptance или non-goal), verifier обязан вернуть
   `changes_requested` + `defect: "plan"`, а не `pass`.
3. **`pass` только с `defect: "none"`.** Любая другая комбинация — ошибка парсера.
4. **Fail-closed парсер.** Неизвестный `defect`, отсутствующее поле у нового
   вердикта, `changes_requested` + `none` — ошибка, а не дефолт.
5. **Один писатель состояния.** `stack.ts` — единственный, кто меняет фазы,
   счётчики и `PLAN.md`/`plan.json`. Агенты только возвращают текст/JSON.
6. **Runner-owned план.** Planner не пишет `PLAN.md` сам; runner пишет файлы
   только после успешного targeted review. До этого старый принятый план остаётся
   валидным для resume.
7. **Точечная правка.** При plan-rework меняется ровно одна карточка; порядок,
   количество, id и остальные карточки обязаны совпасть. Иначе — fail/blocked,
   а не «тихо переписали весь план».
8. **Два независимых бюджета.** `cardRework` (код) и `cardPlanRework` (план) —
   раздельные счётчики 0→1 на карточку. Пересмотр плана не тратит `cardRework`.
   Второй plan-дефект по той же карточке → `blocked`.
9. **Legacy-совместимость.** Старые чекпоинты без `cardPlanRework` читаются как `0`;
   сохранённые вердикты без `defect` нормализуются только при чтении чекпоинта:
   `pass→none`, `changes_requested→code`, `blocked→environment`. Новый парсер
   отсутствие `defect` не прощает.
10. **Старый вердикт не переиспользуется после пересмотра плана.** Verifier
    перезапускается, если план, по которому он проверял, изменился.

## 4. Контракты

### 4.1. Verdict

```ts
export type VerdictDefect = "code" | "plan" | "spec" | "environment" | "none";

export interface Verdict {
  verdict: "pass" | "changes_requested" | "blocked";
  defect: VerdictDefect;
  findings: VerdictFinding[];
  evidence: string[];
}
```

| verdict | допустимые `defect` |
|---|---|
| `pass` | `none` |
| `changes_requested` | `code`, `plan`, `spec` |
| `blocked` | `code`, `spec`, `environment` |

`blocked` + `plan` отклоняется: невыполнимую карточку не блокируют, а пересматривают.

### 4.2. Implementer BLOCKED

```json
{
  "status": "blocked",
  "defect": "impossible | plan | spec",
  "card": "C3",
  "evidence": ["file:line — факт", "command → exit code"],
  "conflict": "что именно противоречит",
  "minimal_fix": "минимальное изменение плана/SPEC, которое снимет блокер"
}
```

- `impossible` и `plan` маршрутизируются как plan-rework;
- `spec` — сразу `blocked`;
- карточку не отмечать, `PLAN.md`/`SPEC.md` не править;
- блокер — только факт (нет API/файла/зависимости, нарушение инварианта или
  acceptance, поломка существующего контракта). «Некрасиво» — не блокер.

Если implementer вернул `{"status":"blocked",...}` с невалидной схемой — это
`failed`, а не молчаливое продолжение. Проза без JSON блокером не считается.

## 5. Поведение stack

### 5.1. Verifier в фазе `verifying`

| вердикт | действие |
|---|---|
| `pass` + `none` | карточка принята, переход к следующей/close |
| `changes_requested` + `code` | как сейчас: `cardRework` 0→1, rework feedback, повторный implementer |
| `changes_requested` + `plan` | `cardPlanRework` 0→1, фаза `replanning` |
| `changes_requested` + `spec` | `finish("blocked", …)`, без planner/кода |
| `blocked` + `spec`/`environment`/`code` | `finish("blocked", …)` с классом дефекта |
| второй plan-дефект по карточке | `finish("blocked", "card plan rework limit reached …")` |

### 5.2. Новая фаза `replanning`

Checkpoint: `currentCard`, `cardPlanRework`, `reworkFeedback` (вердикт verifier
или BLOCKED implementer). SPEC/PLAN hashes остаются прежними до успеха review.

1. Runner читает принятый план и SPEC.
2. `planner` получает текущий PLAN, SPEC, целевую карточку и причину. Возвращает
   полный `StackPlan` JSON, где изменена только целевая карточка. Допустимый
   альтернативный ответ — `{"defect":"spec","reason":"…"}` → `blocked`.
3. Runner валидирует: тот же goal, то же число карточек, те же id в том же порядке,
   все нетронутые карточки глубоко равны старым, целевая реально изменена.
4. Targeted `reviewer` проверяет только изменённую карточку против SPEC и причины.
   Вердикт — обычный контракт `Verdict`.
5. `pass` → runner атомарно пишет `PLAN.md`/`plan.json`, обновляет plan hash и
   `state.plan`, ставит `phase: "implementing"`, `currentCard` не меняется,
   `cardRework: 0`, `gateAttempt: 0`, `cardPlanRework: 1`.
   Проверка «step produced no changes» для этой карточки отключается: дефект был
   в тексте карточки, и уже существующий diff может ей соответствовать. Gate и
   verifier продолжают работать и остаются настоящей проверкой.
6. Любой другой вердикт → `blocked` (лимит исчерпан), без повторного planner.
7. Ошибка/невалидный JSON planner/reviewer → `failed`, старый план остаётся на диске.
8. При переходе на следующую карточку `cardPlanRework` и `verifiedPlanHash`
   сбрасываются вместе с `cardRework`, `gateAttempt` и feedback.

### 5.3. `BLOCKED` от implementer

`runChangeStep` распознаёт машинный блокер до gate и проверки «нет изменений»:

- `defect: impossible|plan` → если `cardPlanRework` уже 1, `blocked`; иначе `replanning`;
- `defect: spec` → `blocked`;
- частичный diff не считается выполнением карточки; он остаётся в worktree как
  evidence и не закрывается автоматически.

В фазе `closing` блокер implementer означает `blocked` без plan-rework.

## 6. Checkpoint и resume

- `StackCardProgress` получает `cardPlanRework: number` (0|1) и
  `verifiedPlanHash?: string`.
- `StackState` получает вариант `phase: "replanning"`.
- `assertCardProgress` валидирует новый счётчик; legacy без поля — `0`.
- Фаза `replanning` входит в allowlist `readSpec`, `readApprovedSpec` и
  `readCheckedPlan`: она по-прежнему использует старый принятый SPEC/PLAN hash.
  Для неё используется отдельный accessor прогресса, а не `cardProgress()`,
  потому что `cardRework`/`gateAttempt` в этой фазе ещё не применимы.
- `verifiedPlanHash` пишется при сохранении вердикта verifier; если текущий
  plan hash отличается, старый успешный verify-шаг перезапускается.
- Повторный resume в `replanning` переиспользует уже оплаченный успешный planner
  шаг (его текст в `state.steps`); файлы плана не переписываются до review pass.
- Артефакты шагов: `card-plan-<card-id>`, `card-plan-review-<card-id>`;
  обычные `plan`/`plan-review` не перезаписываются.
- `run.md` показывает `replanning` в строках PLAN hash, plan rework, current card и
  card plan rework, чтобы resume-отчёт не терял контекст.
- `formatVerdict` для legacy-вердикта без `defect` печатает нормализованный класс,
  а не `undefined`.

## 7. Вне области

- Автоправка SPEC/acceptance и автоматическое разрешение `spec`.
- LLM-судья вместо машинной классификации.
- Новые board-статусы: достаточно существующего `blocked` + текст причины.
- Полный пересмотр всего плана после правки одной карточки.
- Изменение team attempts и board: stack не является board-driven runner'ом;
  `team-max-attempts` считает rework lead'а и этой задачей не затрагивается.
- Изменение legacy `build/fix/audit`, `--from-plan`, swarm: они не парсят
  `Verdict` и сохраняют прежнее поведение.
- Изоляция/песочница агента.

## 8. Критерии приёмки

1. `parseVerdict` принимает только матрицу из §4.1; `pass`+`plan`,
   `changes_requested`+`none`, неизвестное значение и отсутствующий `defect`
   отклоняются.
2. `parseImplementerBlock` принимает валидный контракт §4.2 и отклоняет
   невалидный/частичный; проза не считается блокером.
3. Verifier-промпт требует `defect` и прямо запрещает `pass`, если карточка
   нарушает acceptance/non-goals SPEC. Plan-reviewer-промпт требует `defect`.
4. Сценарий «карточка требует несуществующий пакет при non-goal без зависимостей»:
   implementer возвращает `BLOCKED`, planner вызывается ровно один раз, карточка
   правится, implementer перезапускается, пакет не попадает в код, run доходит
   до `succeeded` (при успешном повторном проходе).
5. Verifier `changes_requested + plan`: planner и targeted reviewer вызваны по
   одному разу, `cardRework` не потрачен, старый verify-вердикт не переиспользован.
6. Второй plan-дефект по той же карточке → `blocked`, planner больше не вызван.
7. Verifier `spec`/`environment` → `blocked` сразу, без planner, implementer и close.
8. Planner, меняющий больше одной карточки или порядок/id, отклоняется fail-closed.
9. Частичный/невалидный ответ planner или targeted reviewer → `failed`; старые
   `PLAN.md`/`plan.json` остаются нетронутыми.
10. Legacy-чекпоинт без `cardPlanRework` и с вердиктом без `defect` продолжает
    resume и завершается так же, как до изменения.
11. `npm run typecheck` — 0 ошибок; полный `npm test` зелёный; новые тесты
    покрывают пункты 1–10.
12. Документация обновлена: `src/v2/README.md`, `SYSTEM_INVARIANTS.md`,
    `.context/next-steps-deus.md`; публичный CLI и exit codes не меняются.

## 9. Риски и контрмеры

| Риск | Контрмера |
|---|---|
| Verifier злоупотребляет `plan`, чтобы избежать честного `code` | Промпт: `plan` только если реализация соответствует карточке, а карточка нарушает SPEC; второй plan-дефект → blocked |
| Planner переписывает весь план | Структурная проверка «изменена ровно одна карточка» |
| Потеря платёжной попытки при crash в replanning | Checkpoint до review; файлы пишутся только после pass; успешный planner-шаг переиспользуется |
| Ложный `pass` после правки плана | `verifiedPlanHash` инвалидирует старый verify |
| Новая обязательная схема ломает старые run | Нормализация только при чтении legacy-чекпоинта; новые ответы — строгие |
| Implementer врёт `BLOCKED`, чтобы не работать | Блокер требует evidence и карточку; verifier/targeted reviewer всё равно проверяет; повторный блокер → blocked |
