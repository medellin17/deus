# Acceptance миссии (A1–A4)

Миссия `mission-satella-external-workers-2026-12-18` v2
(`mission-v2.json`, sha256 `d1db5155…`), волна `run-20261218T202811200Z`,
применено в `TARGET` merge-коммитом `3a58f67` (`wave-diff.patch`, 3 файла,
+254 строки).

| id | check | evidence | вердикт |
|---|---|---|---|
| **A1** | `pytest -q tests/test_config.py tests/test_index_completeness.py` → exit 0 | Gate change-шагов 1 и 2: `gate.status: passed`, check `pytest-config` exit 0 (`run-phase3-final.json`); после merge в `TARGET`: **34 passed**, exit 0 (`target-log.txt`, было 28 на baseline) | **PASS** |
| **A2** | Загрузка валидного `external_workers` через `load_config`: значения и дефолты `ExternalWorkerSpec` доехали до `config.external_workers` | `tests/test_config.py::test_external_worker_valid_file_values_and_defaults`: `myworker` (все поля) + `minimal` (дефолты `agent=None`, `model="opencode-go/muse-ember-1.1-free#xhigh"`, `workdir="/root"`, `timeout_seconds=3600.0`, `binary="opencode"`, `description=None`); загрузка из файла через `load_config(config_path=…)` (`wave-diff.patch`); тест зелёный в 34 passed | **PASS** |
| **A3** | Невалидные конфиги → ошибка загрузки: неизвестный ключ; пересечение имени с `subagents`/built-in; относительный `workdir`; имя с пробелом | `test_external_worker_unknown_key_fails_at_load` (`role`, `foo`), `test_external_worker_name_overlaps_subagents_or_builtin_fails` (`worker` vs `subagents`, `web-researcher`), `test_external_worker_relative_workdir_fails` (`relative/path`), `test_external_worker_name_with_space_fails` (`my worker`) — все `pytest.raises(ConfigurationError)`, зелёные | **PASS** |
| **A4** | `config.example.yaml`: закомментированный пример двух воркеров (`orchestrator`, `postwriter`) после `subagents/tasks` с комментарием о рестарте | `wave-diff.patch` hunk `@@ -174,6 +174,23 @@ tasks:`: комментарий «Секция читается при старте процесса — нужен рестарт», закомментированные `external_workers:` с `orchestrator` и `postwriter` (model/workdir/timeout_seconds/binary/description) | **PASS** |

Инварианты миссии: `subagents` и поведение без секции не изменены (дифф не
трогает существующие классы/валидаторы; новый тест
`test_absent_external_workers_defaults_to_empty` подтверждает дефолт `{}`);
неизвестный ключ/пересечения — ошибка загрузки (A3). Внешнее поведение сервиса
без секции `external_workers` не менялось.
