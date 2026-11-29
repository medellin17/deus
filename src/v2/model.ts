import type { AgentRegistry } from "./registry.ts";
import type { PipelineStepDef } from "./types.ts";

export const MODEL_REF = /^[^/\s#]+\/[^\s#]+(?:#[^\s#]+)?$/;

export interface ParsedModel {
  providerID: string;
  id: string;
  variant?: string;
}

export type ModelProfile = "default" | "local";

export const DEFAULT_MODEL_PROFILE: ModelProfile = "default";

export const PROFILE_MODELS: Record<ModelProfile, Record<string, string>> = {
  default: {
    architect: "opencode-go/deepseek-v4.1-flash#max",
    planner: "opencode-go/deepseek-v4.1-flash#high",
    reviewer: "opencode-go/deepseek-v4.1-flash#max",
    implementer: "opencode-go/deepseek-v4.1-flash#low",
    verifier: "opencode-go/deepseek-v4.1-flash#high",
  },
  local: {
    architect: "bonsai/bonsai#xhigh",
    planner: "bonsai/bonsai#xhigh",
    reviewer: "bonsai/bonsai#xhigh",
    implementer: "bonsai/bonsai#xhigh",
    verifier: "bonsai/bonsai#xhigh",
  },
};

export function isModelRef(value: string): boolean {
  return MODEL_REF.test(value);
}

export function assertModelRef(value: string, where = "model"): string {
  if (!isModelRef(value)) {
    throw new Error(`${where}: invalid model reference "${value}"`);
  }
  return value;
}

export function parseModelRef(ref: string): ParsedModel {
  assertModelRef(ref);
  const slash = ref.indexOf("/");
  const rest = ref.slice(slash + 1);
  const hash = rest.indexOf("#");
  if (hash === -1) return { providerID: ref.slice(0, slash), id: rest };
  return {
    providerID: ref.slice(0, slash),
    id: rest.slice(0, hash),
    variant: rest.slice(hash + 1) || undefined,
  };
}

function roleOf(registry: AgentRegistry | undefined, agentId: string): string {
  return registry?.get(agentId)?.role ?? agentId;
}

export function profileModel(
  profile: ModelProfile,
  registry: AgentRegistry | undefined,
  agentId: string,
): string | undefined {
  const role = roleOf(registry, agentId);
  const models = PROFILE_MODELS[profile];
  return Object.hasOwn(models, role) ? models[role] : undefined;
}

/** Applies a profile without mutating the shared built-in pipeline definitions. */
export function applyModelProfile(
  steps: PipelineStepDef[],
  profile: ModelProfile,
  registry?: AgentRegistry,
): PipelineStepDef[] {
  return steps.map((step) => {
    if (step.model !== undefined) return { ...step };
    const model = profileModel(profile, registry, step.agent);
    return model === undefined ? { ...step } : { ...step, model };
  });
}

export interface StepModelOptions {
  step: PipelineStepDef;
  explicitModel?: string;
  stepModels?: Record<string, string>;
  profile?: ModelProfile;
  registry?: AgentRegistry;
  fallback: string;
}

/** One resolver for pipeline, team and swarm model policy. */
export function resolveStepModel(options: StepModelOptions): string {
  if (options.explicitModel !== undefined) {
    return assertModelRef(options.explicitModel, "--model");
  }

  const override = options.stepModels?.[options.step.id];
  if (override !== undefined) {
    return assertModelRef(override, `stepModels.${options.step.id}`);
  }

  if (options.step.model !== undefined) {
    return assertModelRef(options.step.model, `step ${options.step.id} model`);
  }

  const profiled =
    options.profile === undefined
      ? undefined
      : profileModel(options.profile, options.registry, options.step.agent);
  if (profiled !== undefined) return profiled;

  const agent = options.registry?.get(options.step.agent)?.model;
  if (agent !== undefined) return assertModelRef(agent, `agent ${options.step.agent} model`);

  return assertModelRef(options.fallback, "run model");
}

/** Dynamic plans do not have a stable step id set before their first session. */
export function validateStepModels(
  stepModels: Record<string, string> | undefined,
  steps: PipelineStepDef[],
  pipeline: string,
): void {
  if (stepModels === undefined) return;
  if (pipeline === "auto" || pipeline === "plan") {
    throw new Error(`stepModels is not supported for pipeline "${pipeline}"`);
  }

  const ids = new Set(steps.map((step) => step.id));
  for (const id of Object.keys(stepModels)) {
    if (!ids.has(id)) {
      throw new Error(`stepModels refers to unknown step "${id}" for pipeline "${pipeline}"`);
    }
  }
}
