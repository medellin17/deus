import type { TokenUsage } from "./types.ts";

interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
}

// USD per million tokens, used only when the session reports no cost.
const MODEL_PRICES: Record<string, ModelPrice> = {
  "opencode-go/deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "opencode-go/hy4-flash": { input: 0.07, output: 0.281, cacheRead: 0.003 },
  "tokenharbor/deepseek-v4.1-flash": { input: 0.3, output: 1.2, cacheRead: 0 },
  "tokenharbor/deepseek-v4.1-flash:free": { input: 0, output: 0, cacheRead: 0 },
  "opencode-go/deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022 },
  "opencode/deepseek-v4.1-flash": { input: 0.3, output: 1.2, cacheRead: 0.006 },
  "opencode/deepseek-v4-pro": { input: 1.74, output: 3.48, cacheRead: 0.145 },
  "commandcode/deepseek/deepseek-v4.1-flash-fast": {
    input: 0.16,
    output: 0.58,
    cacheRead: 0.016,
  },
  "commandcode/deepseek/deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022 },
};

const FREE_MODELS = new Set([
  "opencode-go/hungerg-free",
  "opencode-go/hy4-flash-free",
  "tokenharbor/deepseek-v4.1-flash:free",
  "bonsai/bonsai",
]);

function withoutVariant(model: string): string {
  const hash = model.indexOf("#");
  return hash === -1 ? model : model.slice(0, hash);
}

function validNonNegative(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validTokens(tokens: TokenUsage | undefined): tokens is TokenUsage {
  return (
    tokens !== undefined &&
    validNonNegative(tokens.input) &&
    validNonNegative(tokens.output) &&
    validNonNegative(tokens.reasoning) &&
    validNonNegative(tokens.cache.read) &&
    validNonNegative(tokens.cache.write)
  );
}

export function isFreeModel(model: string): boolean {
  return FREE_MODELS.has(withoutVariant(model));
}

export function hasModelPrice(model: string): boolean {
  return isFreeModel(model) || MODEL_PRICES[withoutVariant(model)] !== undefined;
}

export function preflightCostCap(maxCost: number | undefined, models: string[], operation: string): void {
  if (maxCost === undefined) return;
  if (maxCost === 0) {
    throw new Error(`${operation}: --max-cost 0 starts no work`);
  }
  for (const model of models) {
    if (!hasModelPrice(model)) {
      throw new Error(
        `${operation}: cost is unknown for model ${model}; --max-cost requires a known model price (add one to MODEL_PRICES or drop --max-cost)`,
      );
    }
  }
}

/** Known table price, explicit free zero, or undefined when it cannot be known. */
export function estimateCost(model: string, tokens: TokenUsage): number | undefined {
  if (!validTokens(tokens)) return undefined;
  if (isFreeModel(model)) return 0;

  const price = MODEL_PRICES[withoutVariant(model)];
  if (!price) return undefined;

  const cost =
    (tokens.input * price.input +
      tokens.output * price.output +
      tokens.cache.read * price.cacheRead) /
    1_000_000;
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

export interface ResolvedCost {
  cost?: number;
  costEstimated: boolean;
  costKnown: boolean;
  warning?: string;
}

/** Resolves provider cost and token estimate without turning unknown into zero. */
export function resolveCost(
  model: string,
  reportedCost: number | undefined,
  tokens: TokenUsage | undefined,
): ResolvedCost {
  if (reportedCost !== undefined && !validNonNegative(reportedCost)) {
    return {
      cost: undefined,
      costEstimated: false,
      costKnown: false,
      warning: `invalid reported cost for ${model}: ${String(reportedCost)}`,
    };
  }
  if (tokens !== undefined && !validTokens(tokens)) {
    return {
      cost: undefined,
      costEstimated: false,
      costKnown: false,
      warning: `invalid token usage for ${model}`,
    };
  }

  if (reportedCost !== undefined && reportedCost > 0) {
    return { cost: reportedCost, costEstimated: false, costKnown: true };
  }

  if (isFreeModel(model)) {
    return { cost: 0, costEstimated: false, costKnown: true };
  }

  if (tokens !== undefined) {
    const estimated = estimateCost(model, tokens);
    if (estimated !== undefined) {
      return { cost: estimated, costEstimated: true, costKnown: true };
    }
  }

  return {
    cost: undefined,
    costEstimated: false,
    costKnown: false,
    warning: `cost is unknown for ${model}: no usable reported cost or model price`,
  };
}

export interface CostRecord {
  cost?: number;
  costKnown?: boolean;
  costEstimated?: boolean;
  attempt?: number;
  priorCost?: number;
  priorCostKnown?: boolean;
}

/**
 * Legacy checkpoints did not carry costKnown. A positive finite cost is the
 * only legacy value that proves knowledge; every legacy zero stays unknown.
 */
export function isCostKnown(record: CostRecord): boolean {
  if (typeof record.costKnown === "boolean") return record.costKnown;
  return validNonNegative(record.cost) && record.cost > 0;
}

export function isPriorCostKnown(record: CostRecord): boolean {
  if (typeof record.priorCostKnown === "boolean") return record.priorCostKnown;
  if ((record.attempt ?? 1) > 1) return false;
  return record.priorCost === undefined;
}

export function isStepCostKnown(record: CostRecord): boolean {
  return isCostKnown(record) && isPriorCostKnown(record);
}

export function assertCostKnown(record: CostRecord, operation: string): void {
  if (!isStepCostKnown(record)) {
    throw new Error(`${operation}: cost is unknown; a cost cap cannot be enforced safely`);
  }
}
