import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";

import {
  DEFAULT_SERVICE_TIMEOUT_MS,
  withRequestDeadline,
} from "./http.ts";

export type OpenCodeClient = ReturnType<typeof OpenCode.make>;

export { parseModelRef } from "./model.ts";
export type { ParsedModel } from "./model.ts";

/**
 * Connect to the shared OpenCode V2 service. The service owns authentication,
 * so the runner never spawns or configures a server itself.
 */
export async function createOpenCodeClient(
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SERVICE_TIMEOUT_MS,
): Promise<OpenCodeClient> {
  const serviceTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_SERVICE_TIMEOUT_MS;
  const deadlineAt = Date.now() + serviceTimeoutMs;
  const discovered = await withRequestDeadline(
    signal,
    deadlineAt,
    serviceTimeoutMs,
    "service.discover",
    () => Service.discover(),
  );
  const endpoint =
    discovered ??
    (await withRequestDeadline(
      signal,
      deadlineAt,
      serviceTimeoutMs,
      "service.ensure",
      () => Service.ensure(),
    ));

  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
  });
}
