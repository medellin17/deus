# C1 — Подготовка целевого клона, deus.json и миссии v1

- Время: 2026-12-18T19:57Z–20:0xZ (UTC; локально +03).
- SRC: `/mnt/disk-e/vibecoding/Project-Systems/satella2` (HEAD `169195f`; `git status` — только его нативные untracked `plans/31`, `plans/32`, не тронут).
- TARGET: `/mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2` — `git clone` SRC + `cp -a SRC/.venv TARGET/.venv`; setup-коммит `c371c0dc025fda9465b82b6173643ea23f89d1cc` (`chore(deus): add mission-wave checks`) содержит `deus.json` (только `checks.pytest-config`, без `maxCost`/`model`/`mission`).
- CHECK_CMD: `SATELLA_HOME=/tmp/mission-gate-satella-home /mnt/disk-e/vibecoding/work/mission-gate-real-waves-2026-12-18/satella2/.venv/bin/python -m pytest -q tests/test_config.py tests/test_index_completeness.py`.
- Baseline (`baseline-preflight.txt`): 28 passed, exit 0. Временный git worktree (`worktree-venv-probe.txt`): 28 passed, exit 0 — импорт `satella` идёт из worktree, `.venv` клона работает.
- Миссия v1: `.deus/missions/mission-satella-external-workers-2026-12-18/mission.json` (копия `EVID/mission-v1.json`), схема v1 валидна (`loadMissionContract`: id `mission-satella-external-workers-2026-12-18`, assumptions 1), sha256 `a8e0e7fa5f3cf63217c859c0e4ae1d5e28565a9040ce66c32855771afabbe981` (= `mission-v1.sha256`). S1: `load_bearing: true`, `status: "unverified"`, `evidence: null`.
- Approval-файл `mission.approval.json` отсутствует; `git -C TARGET status --short` пуст (`.venv`/`.deus` игнорируются).
- Базовая линия deus до задачи: `npm run typecheck` exit 0; `npm test` 1661 pass / 0 fail (63.6 s), логи `deus-baseline-*.log/.exit`.
