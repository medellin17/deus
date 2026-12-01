import { stripJsonFence } from "./verdict.ts";

export type ImplementerBlockDefect = "impossible" | "plan" | "spec" | "needs-exploration";

/** Machine-readable conflict report from the implementer. */
export interface ImplementerBlock {
  status: "blocked";
  defect: ImplementerBlockDefect;
  card: string;
  evidence: string[];
  conflict: string;
  minimal_fix: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function looksBlocked(text: string): boolean {
  return /"status"\s*:\s*"blocked"/.test(text);
}

/**
 * Parses the implementer's BLOCKED contract. Prose is not a blocker; a JSON
 * object that names `status: "blocked"` but breaks the schema is an error, so
 * an invalid report can never be mistaken for normal work.
 */
export function parseImplementerBlock(text: string): ImplementerBlock | undefined {
  const body = stripJsonFence(text);
  if (!body.startsWith("{")) {
    if (looksBlocked(body)) {
      throw new Error("implementer blocked report must be one JSON object, optionally in one json fence");
    }
    return undefined;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    if (looksBlocked(body)) {
      throw new Error(
        `implementer blocked report is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return undefined;
  }
  if (!isRecord(raw) || raw.status !== "blocked") return undefined;

  const defect = raw.defect;
  if (
    defect !== "impossible" &&
    defect !== "plan" &&
    defect !== "spec" &&
    defect !== "needs-exploration"
  ) {
    throw new Error(
      'implementer blocked defect must be "impossible", "plan", "spec" or "needs-exploration"',
    );
  }
  if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) {
    throw new Error("implementer blocked evidence must be a non-empty array");
  }
  const evidence = raw.evidence.map((item, index) => requiredString(item, `evidence[${index}]`));

  return {
    status: "blocked",
    defect,
    card: requiredString(raw.card, "card"),
    evidence,
    conflict: requiredString(raw.conflict, "conflict"),
    minimal_fix: requiredString(raw.minimal_fix, "minimal_fix"),
  };
}

export function formatImplementerBlock(block: ImplementerBlock): string {
  return [
    `Implementer blocked card ${block.card} (defect: ${block.defect})`,
    "",
    `Conflict: ${block.conflict}`,
    "",
    `Minimal fix: ${block.minimal_fix}`,
    "",
    "Evidence:",
    ...block.evidence.map((item) => `- ${item}`),
  ].join("\n");
}
