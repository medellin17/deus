import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { OpenCode } from "@opencode/client";
import { Service, fallback } from "@opencode/client/service";
import type { Endpoint } from "@opencode/client/service";

import {
  DEFAULT_SERVICE_TIMEOUT_MS,
  withRequestDeadline,
} from "./http.ts";

export type OpenCodeClient = ReturnType<typeof OpenCode.make>;

/** A connected client plus the endpoint it talks to (for `connectClientMcp`). */
export type OpenCodeRuntime = {
  readonly client: OpenCodeClient;
  readonly endpoint: Endpoint;
};

/** Inputs of the version-skew guard. Missing versions are unknown, not mismatched. */
export type ServiceVersionCheck = {
  readonly server?: string;
  readonly client?: string;
  /**
   * The service's own compatibility verdict. Today only `probeResult` reports
   * it, so the runtime passes it only when the library exposes such a signal.
   */
  readonly compatible?: boolean;
};

export type ServiceVersionVerdict = {
  /** `error` fails the start; `warn` continues because incompatibility is not proven. */
  readonly level: "ok" | "warn" | "error";
  readonly message: string;
};

export { parseModelRef } from "./model.ts";
export type { ParsedModel } from "./model.ts";

function parseMajor(version: string | undefined): number | undefined {
  const match = version === undefined ? null : /^v?(\d+)\./.exec(version);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Pure version-skew rule: the same major is assumed compatible unless the
 * service itself reports an incompatible health protocol; a different major
 * always fails. Unknown or unparsable versions only warn, because they do not
 * prove an incompatibility.
 */
export function checkServiceVersion(check: ServiceVersionCheck): ServiceVersionVerdict {
  const server = check.server?.trim() || undefined;
  const client = check.client?.trim() || undefined;
  const serverLabel = server ?? "unknown";
  const clientLabel = client ?? "unknown";

  if (check.compatible === false) {
    return {
      level: "error",
      message:
        `OpenCode service ${serverLabel} is incompatible with @opencode/client ${clientLabel} ` +
        `(the service reports an incompatible health protocol); ` +
        `update @opencode/client or explicitly restart the service`,
    };
  }

  const serverMajor = parseMajor(server);
  const clientMajor = parseMajor(client);
  if (serverMajor !== undefined && clientMajor !== undefined) {
    if (serverMajor !== clientMajor) {
      return {
        level: "error",
        message:
          `OpenCode service ${server} is incompatible with @opencode/client ${client} ` +
          `(major version mismatch); update @opencode/client or use a matching service`,
      };
    }
    return {
      level: "ok",
      message: `OpenCode service ${server} matches @opencode/client ${client} (major ${serverMajor})`,
    };
  }

  return {
    level: "warn",
    message:
      `OpenCode service version ${serverLabel} or @opencode/client version ${clientLabel} ` +
      `is unknown or unparsable; incompatibility is not proven, continuing`,
  };
}

/** Locate the installed `@opencode/client` entry file across CJS and ESM resolution. */
function resolveClientEntry(): string | undefined {
  // The package's exports map has no `require` condition, so createRequire
  // alone cannot resolve it; ESM resolution is the primary path.
  try {
    return fileURLToPath(import.meta.resolve("@opencode/client"));
  } catch {
    try {
      return createRequire(import.meta.url).resolve("@opencode/client");
    } catch {
      return undefined;
    }
  }
}

/** Version of the installed `@opencode/client` package, or undefined if unreadable. */
export function installedClientVersion(): string | undefined {
  const entry = resolveClientEntry();
  if (entry === undefined) return undefined;
  try {
    let directory = dirname(entry);
    for (;;) {
      const manifest = join(directory, "package.json");
      if (existsSync(manifest)) {
        const parsed: unknown = JSON.parse(readFileSync(manifest, "utf-8"));
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          (parsed as { name?: unknown }).name === "@opencode/client" &&
          typeof (parsed as { version?: unknown }).version === "string"
        ) {
          return (parsed as { version: string }).version;
        }
      }
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  } catch {
    return undefined;
  }
}

/** Version recorded in the local service registration file, if any. */
function registeredServiceVersion(): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(fallback(), "utf-8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const version = (parsed as { version?: unknown }).version;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fail closed on a proven version skew before any session work (and before the
 * project lock). `probeResult` is not part of the public `@opencode/client`
 * 2.3.2 exports, so the `compatible` signal is only checked when a caller can
 * provide it; the library itself fails closed on an incompatible health
 * protocol inside `ensure()`.
 */
function assertServiceVersion(): void {
  const verdict = checkServiceVersion({
    server: registeredServiceVersion(),
    client: installedClientVersion(),
  });
  if (verdict.level === "error") throw new Error(verdict.message);
  console.error(verdict.level === "warn" ? `warning: ${verdict.message}` : verdict.message);
}

/**
 * Connect to the shared OpenCode V2 service. The service owns authentication,
 * so the runner never spawns or configures a server itself.
 */
export async function createOpenCodeRuntime(
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SERVICE_TIMEOUT_MS,
): Promise<OpenCodeRuntime> {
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

  // The registration is written by discover/ensure, so this reads the version
  // of the service that will actually be used, still before the project lock.
  assertServiceVersion();

  return {
    client: OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
    }),
    endpoint,
  };
}

export async function createOpenCodeClient(
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SERVICE_TIMEOUT_MS,
): Promise<OpenCodeClient> {
  return (await createOpenCodeRuntime(signal, timeoutMs)).client;
}
