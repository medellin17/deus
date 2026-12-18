# Баги: симптом → причина → фикс

> Append-only. Старая запись помечается `status: superseded` с датой, а не удаляется.

## 2026-12-18 — Печатная resume-команда миссионного `waiting` теряет явный `--model`

- **Проект-источник:** deus
- **Оригинал:** `tasks/2026-12-18-mission-gate-real-waves/` (C6; живой лог фаз 1–2)
- **Статус:** исправлено
- **Уверенность:** высокая — живой лог (`phase1.log`, `phase2b.log`) + unit-тест
- **Симптом:** auto-запуск с `--model opencode-go/subq-savant-1.4-free#max` уходит в
  mission-`waiting`, но напечатанная `resume:`-команда не содержит `--model`, а в
  `run.json` нет `modelExplicit`.
- **Причина:** `runPipeline` не получал/не писал `modelExplicit`, поэтому
  `missionResumeCommand` (печатает `--model` только при `state.modelExplicit`) терял пин;
  resume без флага держался на fallback `state.model` и мог проиграть frontmatter агента.
- **Фикс:** `RunPipelineOptions.modelExplicit` пробрасывается из `cli.ts`; fresh-состояние
  пишет `modelExplicit: true`, resume с явным флагом выставляет его (legacy-чекпоинт
  усыновляет), resume без флага сохраняет; печатная resume-команда снова содержит
  `--model <pin>`. Тест: `pipeline.test.ts` «persists an explicit model pin and renders
  it in the mission resume command».
- **См. также:** инвариант [`invariants/stack.md`](../invariants/stack.md) C0.

## 2026-12-18 — Прерванный/упавший шаг не записывал модель в `run.json`

- **Проект-источник:** deus
- **Оригинал:** `tasks/2026-12-18-mission-gate-real-waves/` (C6; шаг
  `analyze-config-and-tests` после SIGTERM в фазе 2)
- **Статус:** исправлено
- **Уверенность:** высокая — запись `run.json` прерванного шага + unit-тест
- **Симптом:** после остановки процесса на analyze-шаге запись `steps[0]` в `run.json`
  имела `status: "failed"`, `sessionID`, но без `model`, хотя сессия шла на
  `opencode-go/subq-savant-1.4-free#max` (подтверждалось только БД OpenCode).
- **Причина:** ветка `catch` в `SessionExecutor.run` (`src/v2/executor.ts`) возвращала
  `StepExecution` без поля `model`, в отличие от успешной ветки.
- **Фикс:** в catch-результат добавлен `model` (вычисленный выше для шага); тест
  `executor.test.ts` «interrupts and removes the session when the step throws» проверяет
  `result.model`.
- **См. также:** инвариант [`invariants/stack.md`](../invariants/stack.md) C0.
