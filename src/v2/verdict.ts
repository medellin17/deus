export type VerdictName = "pass" | "changes_requested" | "blocked";
export type VerdictDefect = "code" | "plan" | "spec" | "environment" | "none";
export type FindingSeverity = "critical" | "major" | "minor" | "info";

export interface VerdictFinding {
  severity: FindingSeverity;
  file: string;
  line?: number;
  problem: string;
  required_change: string;
}

export interface Verdict {
  verdict: VerdictName;
  defect: VerdictDefect;
  findings: VerdictFinding[];
  evidence: string[];
}

const ALLOWED_DEFECTS: Record<VerdictName, ReadonlySet<VerdictDefect>> = {
  pass: new Set(["none"]),
  changes_requested: new Set(["code", "plan", "spec"]),
  blocked: new Set(["code", "spec", "environment"]),
};

/**
 * Old checkpoints stored verdicts before `defect` existed. Only reading those
 * is lenient; every new agent response must name the class explicitly.
 */
export function legacyVerdictDefect(name: VerdictName): VerdictDefect {
  if (name === "pass") return "none";
  if (name === "changes_requested") return "code";
  return "environment";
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

/** One optional ```json fence around a single JSON value. */
export function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return (fenced ? fenced[1] : trimmed).trim();
}

function parseFinding(value: unknown, index: number): VerdictFinding {
  const where = `findings[${index}]`;
  if (!isRecord(value)) throw new Error(`${where} must be an object`);

  const severity = value.severity;
  if (
    severity !== "critical" &&
    severity !== "major" &&
    severity !== "minor" &&
    severity !== "info"
  ) {
    throw new Error(`${where}.severity is invalid`);
  }

  const line = value.line;
  if (line !== undefined && (!Number.isInteger(line) || (line as number) < 1)) {
    throw new Error(`${where}.line must be a positive integer`);
  }

  return {
    severity,
    file: requiredString(value.file, `${where}.file`),
    line: line as number | undefined,
    problem: requiredString(value.problem, `${where}.problem`),
    required_change: requiredString(value.required_change, `${where}.required_change`),
  };
}

/** Strict, fail-closed parser for reviewer and verifier output. */
export function parseVerdict(text: string): Verdict {
  const body = stripJsonFence(text);
  if (!body.startsWith("{") || !body.endsWith("}")) {
    throw new Error("verdict must be one JSON object, optionally in one json fence");
  }
  if ((body.match(/"verdict"\s*:/g) ?? []).length !== 1) {
    throw new Error("verdict must contain exactly one verdict field");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (error) {
    throw new Error(`verdict is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw)) throw new Error("verdict must be a JSON object");

  const name = raw.verdict;
  if (name !== "pass" && name !== "changes_requested" && name !== "blocked") {
    throw new Error('verdict.verdict must be "pass", "changes_requested" or "blocked"');
  }
  const defect = raw.defect;
  if (
    defect !== "code" &&
    defect !== "plan" &&
    defect !== "spec" &&
    defect !== "environment" &&
    defect !== "none"
  ) {
    throw new Error(
      'verdict.defect must be "code", "plan", "spec", "environment" or "none"',
    );
  }
  if (!ALLOWED_DEFECTS[name].has(defect)) {
    throw new Error(
      `verdict ${name} cannot carry defect "${defect}"; allowed: ${[...ALLOWED_DEFECTS[name]].join(", ")}`,
    );
  }
  if (!Array.isArray(raw.findings)) throw new Error("verdict.findings must be an array");
  if (!Array.isArray(raw.evidence)) throw new Error("verdict.evidence must be an array");

  const findings = raw.findings.map(parseFinding);
  const evidence = raw.evidence.map((item, index) => requiredString(item, `evidence[${index}]`));

  if (name === "pass" && findings.length > 0) {
    throw new Error("a pass verdict cannot contain findings");
  }
  if (name === "changes_requested" && findings.length === 0) {
    throw new Error("changes_requested requires at least one finding");
  }
  if (name === "blocked" && findings.length === 0 && evidence.length === 0) {
    throw new Error("blocked requires a finding or evidence");
  }

  return { verdict: name, defect, findings, evidence };
}

/** New responses must name `defect`; this only upgrades an old checkpoint. */
export function normalizeLegacyVerdict(verdict: Verdict): Verdict {
  if (verdict.defect !== undefined) return verdict;
  return { ...verdict, defect: legacyVerdictDefect(verdict.verdict) };
}

export function formatVerdict(verdict: Verdict): string {
  const defect = verdict.defect ?? legacyVerdictDefect(verdict.verdict);
  const lines = [`Verdict: ${verdict.verdict}`, `Defect: ${defect}`];
  if (verdict.findings.length > 0) {
    lines.push("", "Findings:");
    for (const finding of verdict.findings) {
      const location = `${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}`;
      lines.push(
        `- [${finding.severity}] ${location}: ${finding.problem}`,
        `  Required change: ${finding.required_change}`,
      );
    }
  }
  if (verdict.evidence.length > 0) {
    lines.push("", "Evidence:");
    for (const item of verdict.evidence) lines.push(`- ${item}`);
  }
  return lines.join("\n");
}
