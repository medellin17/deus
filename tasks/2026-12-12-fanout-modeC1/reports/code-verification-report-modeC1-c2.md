# Verification — C2 fan-out C1 (`files[]` в плане)

VERDICT: pass
Defect class: none

## Проверки (команда → exit → число)

| Команда | Exit | Результат |
|---|---|---|
| `node --import tsx --test src/__tests__/v2/stack-plan.test.ts src/__tests__/v2/stack.test.ts` | 0 | tests 174, pass 174, fail 0 (`ℹ tests 174 / pass 174 / fail 0`, duration ~9.3s) |
| `npm run typecheck` | 0 | `tsc --noEmit`, ошибок нет |
| `node --import tsx /tmp/opencode/c2-probe.mts` (независимая проба валидации/нормирования/рендера/промпта) | 0 | 6 OK-нормализаций, 29 OK-отклонений, legacy/prompt проверки true (см. карту) |
| `node --import tsx --test src/__tests__/v2/card-stack.test.ts` (регрессия вызывающего) | 0 | tests 82, pass 82, fail 0 |
| `git diff --check` | 0 | чисто |
| `git diff --stat` / `--name-only` | 0 | 6 файлов: 4 файла C2 (`stack-plan.ts`, `stack.ts`, `stack-plan.test.ts`, `stack.test.ts`) + принятый C1 (`config.ts`, `config.test.ts`); SPEC/PLAN untracked, в tracked-diff не входят |

## Карта DoD карточки (PLAN 483–540) ↔ evidence

| Пункт | Evidence |
|---|---|
| `StackPlanCard.files?: string[]` необязательное | stack-plan.ts:39 (diff); проба: без поля `files === undefined` |
| Не массив / 0 / >20 → ошибка | Проба: non-array, null, `[]`, 21 элемент — все отклонены (`must contain 1..20 items`); ровно 20 — OK |
| Элемент строка 1..200 без `\r\n` | Проба: пустая/whitespace/non-string отклонены; `\n`/`\r` отклонены; 201 символ отклонён, ровно 200 OK |
| Нормализация `\`→`/`, ведущие `./`, `//`, сегменты `.` | Тест «parses optional files and normalizes paths» ✔; проба дополнительно: `src//a.ts`→`src/a.ts`, `././src/a.ts`→`src/a.ts`, `src/./sub/./a.ts`→`src/sub/a.ts`, `src\.\b.ts`→`src/b.ts` |
| Запреты: abs (`/`/`C:`), `..`, glob `*?[]{}`, трейлинг `/`, пустые | Проба: `/abs`, `C:/`, `C:\`, UNC `\\server\...`, `src/../a.ts`, `../x`, каждый glob-символ по отдельности, `src/` и `src//`, `./`, `.` — все отклонены |
| Дубликаты после нормализации — ошибка | Проба: точный дубль + дубли после `./`, `//`, `.`-сегмента, `\` — все отклонены |
| `renderStackPlanMarkdown`: `- Файлы: ...` только при заданном поле; порядок сохранён | Тест «renders files only when declared» ✔ (ровно одна строка `- Файлы: \`src/b.ts\`, \`src/a.ts\``); проба: без поля строки «Файлы:» нет |
| План без `files` байт-в-байт как раньше (hash-guard/C12) | Тест «keeps legacy plan bytes and hash identical without kind» ✔ в прогоне 174/174; новый golden-тест в «renders files only when declared» — полный байтовый эталон рендера без `files`; `card-stack.test.ts` 82/82 (вызывающий с hash-guard `markdown !== render...`) |
| Промпт планера: необязательный `"files":["..."]` + правило про литеральные пути без glob | Тест «planner prompt mentions optional files» ✔; проба: все три подстроки присутствуют; stack.ts:737,746 |
| Только файлы карточки, без новых файлов/данных | `git diff --name-only` = 4 файла C2 + 2 принятых C1; новых файлов нет |

## Проходы F/G/H

- F (соответствие плану): реализация соответствует карточке C2 полностью; расхождений не выявлено.
- G (регрессии/контракты): `validateStackPlan`/`renderStackPlanMarkdown` вызываются из stack.ts, card-stack.ts, plan-fanout.ts (sha256 рендера winner-плана). Для планов без `files` рендер байт-идентичен (golden + legacy hash тест), `files` отсутствует → `undefined`; контракты не изменены, деградация зависимостей не затронута (чистая валидация на входе, fail-closed throw с контекстом `cards[i].files[j]`); скрытого состояния нет. card-stack suite 82/82.
- H (качество): проглоченных исключений нет (throw на каждой невалидной ветке), отладочного мусора/TODO в диффе нет, diff в границах карточки (`git diff --check` 0). Одна тонкость по карточке: длина 1..200 проверяется по исходной строке до нормализации — соответствует формулировке плана («элемент — строка 1..200»), дефектом не является.

## Что не удалось проверить

- Полный `npm test` не запускался: карточка требует только stack-plan+stack тесты и typecheck; оба прогнаны + дополнительно card-stack как регрессия вызывающего. SPEC §8 пункты про adapter/overlap/team-run/метрику — карточки C3–C8, вне scope C2.
- Поведение «без декларации → serial» в adapter: это C3/C4, в C2 проверяема только схема/рендер/промпт (отсутствие поля = `undefined`).

Итог для пользователя: планы теперь могут декларировать файлы карточки (`files[]` с нормализацией и строгими запретами), строка «Файлы:» появляется в PLAN.md только при декларации, а старые планы рендерятся байт-в-байт как раньше.
