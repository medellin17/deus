import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";

import {
  DEFAULT_SERVICE_TIMEOUT_MS,
  withRequestDeadline,
} from "./http.ts";

export type OpenCodeClient = ReturnType<typeof OpenCode.make>;

export interface ParsedModel {
  providerID: string;
  id: string;
  variant?: string;
}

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

export function parseModelRef(ref: string): ParsedModel {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    throw new Error(`Invalid model reference "${ref}", expected provider/model#variant`);
  }

  const providerID = ref.slice(0, slash);
  const rest = ref.slice(slash + 1);
  const hash = rest.indexOf("#");
  if (hash === -1) return { providerID, id: rest };
  return {
    providerID,
    id: rest.slice(0, hash),
    variant: rest.slice(hash + 1) || undefined,
  };
}
