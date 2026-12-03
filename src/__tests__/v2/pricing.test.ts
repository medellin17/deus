import assert from "node:assert";
import { describe, it } from "node:test";

import {
  assertCostKnown,
  estimateCost,
  isCostKnown,
  isFreeModel,
  isPriorCostKnown,
  isStepCostKnown,
  preflightCostCap,
  resolveCost,
} from "../../v2/pricing.ts";
import type { TokenUsage } from "../../v2/types.ts";

function tokens(input: number, output: number, cacheRead = 0): TokenUsage {
  return {
    input,
    output,
    reasoning: 0,
    cache: { read: cacheRead, write: 0 },
  };
}

void describe("estimateCost", () => {
  void it("uses the flash price for the default model", () => {
    const cost = estimateCost(
      "opencode-go/deepseek-v4.1-flash#max",
      tokens(1_000_000, 1_000_000),
    );
    assert.ok(cost !== undefined);
    assert.ok(Math.abs(cost - 0.75) < 0.0001, `unexpected cost: ${cost}`);
  });

  void it("ignores the variant suffix", () => {
    const plain = estimateCost("opencode-go/deepseek-v4.1-flash", tokens(1_000_000, 0));
    const variant = estimateCost("opencode-go/deepseek-v4.1-flash#max", tokens(1_000_000, 0));
    assert.equal(plain, variant);
  });

  void it("prices the paid Hy4 Flash", () => {
    const cost = estimateCost("opencode-go/hy4-flash#high", tokens(1_000_000, 1_000_000));
    assert.ok(cost !== undefined);
    assert.ok(Math.abs(cost - 0.351) < 0.0001, `unexpected cost: ${cost}`);
  });

  void it("returns undefined for an unknown model", () => {
    assert.equal(estimateCost("unknown/model", tokens(1000, 1000)), undefined);
  });

  void it("recognises only the explicit free model list", () => {
    for (const model of [
      "opencode-go/hungerg-free",
      "opencode-go/hungerg-free#high",
      "opencode-go/hy4-flash-free#high",
      "tokenharbor/deepseek-v4.1-flash:free",
      "bonsai/bonsai#xhigh",
    ]) {
      assert.equal(isFreeModel(model), true, model);
      assert.equal(estimateCost(model, tokens(1_000_000, 1_000_000)), 0);
    }
    assert.equal(isFreeModel("unknown/free"), false);
  });

  void it("rejects invalid token numerics", () => {
    assert.equal(estimateCost("opencode-go/deepseek-v4.1-flash", tokens(Number.NaN, 0)), undefined);
    assert.equal(estimateCost("opencode-go/deepseek-v4.1-flash", tokens(-1, 0)), undefined);
    assert.equal(estimateCost("opencode-go/deepseek-v4.1-flash", tokens(0, Number.POSITIVE_INFINITY)), undefined);
  });
});

void describe("resolveCost", () => {
  void it("prefers a finite positive reported cost", () => {
    assert.deepEqual(resolveCost("unknown/model", 0.25, undefined), {
      cost: 0.25,
      costEstimated: false,
      costKnown: true,
    });
  });

  void it("treats an explicit free model as known zero without tokens", () => {
    assert.deepEqual(resolveCost("opencode-go/hungerg-free", undefined, undefined), {
      cost: 0,
      costEstimated: false,
      costKnown: true,
    });
  });

  void it("estimates a known paid model from finite tokens", () => {
    const result = resolveCost("opencode-go/deepseek-v4.1-flash", 0, tokens(1_000_000, 0));
    assert.equal(result.costKnown, true);
    assert.equal(result.costEstimated, true);
    assert.ok(Math.abs((result.cost ?? 0) - 0.15) < 1e-9);
  });

  void it("keeps paid models without tokens unknown", () => {
    const result = resolveCost("opencode-go/deepseek-v4.1-flash", undefined, undefined);
    assert.equal(result.costKnown, false);
    assert.equal(result.cost, undefined);
    assert.match(result.warning ?? "", /cost is unknown/);
  });

  void it("keeps unknown models without reported cost unknown", () => {
    const result = resolveCost("unknown/model", 0, tokens(10, 10));
    assert.equal(result.costKnown, false);
    assert.equal(result.cost, undefined);
  });

  void it("fails closed on invalid cost or tokens", () => {
    assert.equal(resolveCost("unknown/model", Number.NaN, undefined).costKnown, false);
    const invalidTokens = resolveCost("unknown/model", 1, tokens(-1, 0));
    assert.equal(invalidTokens.costKnown, false);
    assert.match(invalidTokens.warning ?? "", /invalid token usage/);
  });
});

void describe("cost cap preflight", () => {
  void it("rejects zero before any work, including free models", () => {
    assert.throws(() => preflightCostCap(0, ["opencode-go/hungerg-free"], "test"), /starts no work/);
  });

  void it("rejects an unknown model only when a cap is enabled", () => {
    assert.doesNotThrow(() => preflightCostCap(undefined, ["unknown/model"], "test"));
    assert.throws(
      () => preflightCostCap(0.1, ["unknown/model"], "test"),
      /cost is unknown for model unknown\/model/,
    );
  });

  void it("allows explicit free and known paid models before a session", () => {
    assert.doesNotThrow(() =>
      preflightCostCap(0.1, ["opencode-go/hungerg-free", "opencode-go/deepseek-v4.1-flash"], "test"),
    );
  });
});

void describe("legacy cost records", () => {
  void it("accepts only positive finite legacy cost as known", () => {
    assert.equal(isCostKnown({ cost: 0.1 }), true);
    assert.equal(isCostKnown({ cost: 0, costEstimated: false }), false);
    assert.equal(isCostKnown({ cost: 0, costEstimated: true }), false);
    assert.equal(isCostKnown({ cost: Number.NaN }), false);
    assert.equal(isCostKnown({}), false);
    assert.equal(isCostKnown({ cost: 0, costKnown: true }), true);
    assert.equal(isCostKnown({ cost: 1, costKnown: false }), false);
  });

  void it("treats legacy retries as unknown even when priorCost is positive", () => {
    assert.equal(isPriorCostKnown({ attempt: 1 }), true);
    assert.equal(isPriorCostKnown({ attempt: 2, priorCost: 0.5 }), false);
    assert.equal(isPriorCostKnown({ attempt: 2 }), false);
    assert.equal(isPriorCostKnown({ attempt: 2, priorCost: 0.5, priorCostKnown: true }), true);
    assert.equal(isStepCostKnown({ attempt: 2, cost: 0.1, priorCost: 0.5 }), false);
    assert.equal(
      isStepCostKnown({ attempt: 2, cost: 0.1, priorCost: 0.5, costKnown: true, priorCostKnown: true }),
      true,
    );
  });

  void it("asserts unknown before a capped operation", () => {
    assert.doesNotThrow(() => assertCostKnown({ cost: 0.1 }, "test"));
    assert.throws(() => assertCostKnown({ cost: 0 }, "test"), /cost is unknown/);
  });
});
