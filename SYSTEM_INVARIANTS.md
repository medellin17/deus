# System invariants

Слой табу: только проверяемые правила (правило + почему + проверка). Разбит по
домену; каждый файл — одна область, факты не дублируются. Карта документов и
триггеры — в [INDEX.md](INDEX.md).

| Домен | Файл | Что внутри |
|---|---|---|
| Runtime | [invariants/runtime.md](invariants/runtime.md) | R1 async gate, R2 HTTP deadlines и delivery safety, R3a/R3b cost, R4 conductor tool surface и граница доверия (auth по sessionID, 8 тулов без accept, сериализация, cost fail-closed, waiting, оверлей прав и трёхзначный permission-loop, shell-ask/spec-approval, pendingTurn, принятый контракт и снимок, `.context`), P1b durable wake |
| Stack-orchestration | [invariants/stack.md](invariants/stack.md) | C0–C6, C12–C14, C22, C27: model policy, roles, verdicts, checkpoint/SPEC approval, planner, card implementation, defect class, implementer split, workspace/budget, CLI/apply, stack write scope and check preflight, review round (freeze/packet/verify/record, receipt) |
| Team и board | [invariants/team.md](invariants/team.md) | C7, C8, C15, C16, C18, C21, C23, C24, C26: team task/resume, board ideas, phase 2c ledger и external merge, финальный гейт после merge, crash-guard partial-набора, prune (fail-closed очистка worktree/веток по токену dry-run), conductor board (карточки детей, финальная заметка, закрытие команды, один писатель, contract hash: принятый контракт, `contract-edited`, снимок, `.context`), C26 peer-контекст команды: team.peerContext, границы прогона, лимит, изоляция от checks/gate |
| Swarm | [invariants/swarm.md](invariants/swarm.md) | C9 bounded read-only swarm |
| Pipelines | [invariants/pipelines.md](invariants/pipelines.md) | C10 opt-in pipeline agents, C11 verification gate, C12 mission contract (auto), C25 DAG fan-out/resume |
| Fan-out | [invariants/fanout.md](invariants/fanout.md) | C17 режим A, C19 режим B, C20 режим C1 (adapter план→доска) |

Правило проверяемо тестом, грепом или чтением конкретной строки. Историю, логи и
evidence-строки сюда не пишем: они живут в `.context/` и артефактах прогонов.
