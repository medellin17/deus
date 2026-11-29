# Runtime P1 — R2 code verification

> Дата: 2026-11-29.
> Карточка: R2 «HTTP/service deadlines и delivery safety».
> SPEC: `SPEC.md` (approved).
> План: `plan-10-runtime-p1-2026-11-28.md` §4.
> Режим: `code-verifier`, проходы F/G/H. Субагенты не вызывались по просьбе пользователя.

## Evidence

| Команда | Exit | Результат |
|---|---:|---|
| `npm run typecheck` | 0 | успешно |
| `npm test -- --test-reporter=dot` | 0 | **458/458** |
| `node --import tsx --test src/__tests__/v2/http-socket.test.ts` | 0 | **2/2** |
| `git diff --check` | 0 | без whitespace-ошибок |

Реальные subprocess-пробы подтвердили:

- настоящий `OpenCode.make` завершает вызов к локальному HTTP-серверу, который принимает соединение и не отвечает;
- socket закрывается, проект-lock снят, дочерний процесс выходит по deadline;
- молчащий `Service.discover()` не удерживает subprocess.

## F. Соответствие плану

Реализовано:

- `src/v2/http.ts`: абсолютный deadline, `Promise.race`, abort controller, structured timeout/abort errors, clamped poll sleep, очистка timer/listener, обработка late reject;
- defaults: HTTP 30 s, cleanup 5 s, service discovery/ensure 120 s;
- `createOpenCodeClient(signal, timeoutMs)` ограничивает discovery/ensure; pipeline и plan-only создают клиента до project lock;
- все runner-owned вызовы `session/permission/message/agent` обёрнуты в `withRequestDeadline` и получают `RequestOptions.signal`;
- executor использует один step deadline и один свежий cleanup budget; верхний предел — step timeout + cleanup budget;
- `followUp` вычисляет deadline до snapshot; prompt, polling, boundary, progress и finish используют тот же deadline;
- timeout/abort начатого prompt даёт `deliveryUnknown`; подтверждённая доставка остаётся отдельным состоянием;
- wake использует абсолютный wave deadline, bounded baseline/reconciliation, lease на worst-case delivery + outbox commit;
- `deliveryUnknown` переводит событие в terminal failure без retry;
- ошибка terminal/complete transition после возможной доставки включает `.deus/wake.disabled`; CLI печатает причину и возвращает exit 1;
- pre-aborted wave не ретаргетирует и не claim-ит события;
- добавлены unit, concurrency, DB-failure и real socket/subprocess тесты.

Осознанно не входит в R2:

- durable wake cost states и exactly-once при crash между prompt и outbox commit — Runtime P1b;
- live team smoke и полная README-синхронизация — R4;
- process-tree kill и гарантия исчезновения любого внутреннего цикла SDK — non-goals SPEC.

**Вердикт F:** реализация соответствует карточке R2.

## G. Регрессионный анализ

- Существующие 429 тестов остались зелёными; добавлено 29 тестов, итог 458.
- `StepExecution.deliveryUnknown` и `FollowUpResult.deliveryUnknown` — optional fields; старые checkpoints и вызовы без signal сохраняются.
- `createOpenCodeClient`, `listAgents`, `loadAgents`, `reconcileCosts` получили необязательные параметры; прежние call sites совместимы.
- `WakeQueue` расширен внутренними методами `renew`/`failTerminal`; единственная реализация обновлена, внешних реализаторов в проекте нет.
- SQL schema не менялась; миграции не требуются.
- При недоступности HTTP операция завершается structured ошибкой, а не молчаливым успехом. Cleanup failure не скрывает исходную ошибку.
- При сбое обычного (не подтверждённого) prompt событие остаётся retryable. При возможной доставке, которую не удалось записать, очередь останавливается kill-switch.
- Альтернативная гипотеза — зависание внутри симульного gate — проверена R1 и не объясняет молчащий HTTP; R2 закрывает отдельный дефект сетевого вызова и не заявляет, что любой provider loop устранён.

**Вердикт G:** критических и major регрессий не выявлено.

## H. Качество, безопасность, эксплуатация

- Новых зависимостей и секретов нет.
- `git diff --check` чистый; отладочный код не добавлен.
- Timeout логи содержат operation, run/step/session и elapsed/deadline; wake outbox failure виден в CLI и даёт ненулевой exit.
- Timer и abort listener снимаются в `finally`-эквиваленте `finish`; late rejection обрабатывается.
- Wake lease продлевается перед финальной DB-записью, а SQLite transitions остаются транзакционными.
- Wave deadline ограничивает финальный reconciliation; poll sleep клампится остатком.
- Остаточный риск: SDK service lifecycle не принимает `AbortSignal`, поэтому outer race не убивает его внутренний цикл принудительно. Это отмечено в плане; project lock берётся только после завершения discovery.
- Остаточный риск P1b: crash после успешного prompt, но до outbox commit, не различается без durable protocol.

**Вердикт H:** `[Critical]` и `[Major]` не выявлены.

## Документация

- Обновлён `SYSTEM_INVARIANTS.md`: правила HTTP deadline, cleanup budget, deliveryUnknown и wake lease/kill-switch.
- Обновлён `/mnt/disk-e/vibecoding/Project-Systems/INDEX.md`: R2 завершена, следующие R3a–R4.
- Полное обновление `src/v2/README.md` намеренно оставлено R4, как предусмотрено планом.

## Итог

**R2 функционально готова.** Runtime P1 в целом ещё не завершён: следующие карточки R3a → R3b → R4. Коммит не создавался.
