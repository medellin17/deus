# Model snapshot — CP3 стадия A (пред-change пакет, до подписи)

- Пилот: `pilot-prune-2026-12-14`
- Команда снимка: `rg -n "^model:" .opencode/agents/*.md`
- Ветка на момент снимка: `pilot/prune-2026-12-14` @ `51f8687`
- Снимок фиксирует плановые пины реестра как есть. Фактические модели этим снимком не доказываются (см. «Механизм пина» ниже).

## Реестр как есть (вывод дословно)

```text
.opencode/agents/verifier.md:5:model: opencode-go/deepseek-v4.1-flash#high
.opencode/agents/implementer.md:5:model: opencode-go/deepseek-v4.1-flash#low
.opencode/agents/implementer-local.md:4:model: bonsai/bonsai#xhigh
.opencode/agents/reviewer.md:5:model: opencode-go/deepseek-v4.1-flash#max
.opencode/agents/planner.md:5:model: opencode-go/deepseek-v4.1-flash#high
.opencode/agents/architect.md:5:model: opencode-go/deepseek-v4.1-flash#max
```

## Механизм пина

- Субъект исполнения: агенты оркестратора — исход (3) по §1.5 PLAN / пин 2 ADR CP2 (`adr.md`, CONFIRMED).
- Пин модели: `opencode-go/muse-ember-1.1-free` на каждый вызов старше реестра — т.е. фактический выбор модели для вызовов оркестратора задаётся пином на вызов и имеет приоритет над реестром `.opencode/agents/*.md`, приведённым выше как есть.
- Deus-механизм не выбран: `--model <ref>` на прогон и per-task `--board-model <ref>` (R1.13) зафиксированы в ADR как достижимые, но не выбранные.
- Фактические модели доказывает аудит I9/CL2, не этот снимок: настоящий файл — только плановый срез реестра + механизм пина, а не доказательство того, какая модель реально отвечала на вызовах.
