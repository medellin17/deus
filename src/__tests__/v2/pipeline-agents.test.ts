import assert from "node:assert";
import { describe, it } from "node:test";

import { applyModelProfile, PROFILE_MODELS } from "../../v2/model.ts";
import {
  applyPipelineAgents,
  assertPipelineAgentsAvailable,
  getPipeline,
  PIPELINES,
  validatePipelineAgents,
} from "../../v2/pipelines.ts";

void describe("applyPipelineAgents", () => {
  void it("rebinds only the listed step ids and keeps the rest", () => {
    const original = getPipeline("build");
    const mapped = applyPipelineAgents(original, {
      review: "reviewer",
      implement: "implementer",
    });

    assert.deepEqual(
      mapped.map((step) => [step.id, step.agent]),
      [
        ["plan", "plan"],
        ["implement", "implementer"],
        ["review", "reviewer"],
      ],
    );
    assert.equal(mapped[2].permissions, original[2].permissions);
    assert.equal(mapped[1].gate, true);
    assert.equal(mapped[1].requireChanges, true);
    assert.equal(mapped[2].task, original[2].task);

    // The shared built-in definitions and their ids stay untouched.
    assert.equal(PIPELINES.build[2].agent, "build");
    assert.equal(original[1].agent, "build");
  });

  void it("leaves steps outside the mapping unchanged", () => {
    const mapped = applyPipelineAgents(getPipeline("audit"), { survey: "architect" });
    assert.equal(mapped[0].agent, "architect");
    assert.equal(mapped[1].agent, "build");
    assert.equal(mapped[2].agent, "build");
  });

  void it("resolves the mapped agent's role model, not the original one", () => {
    const mapped = applyPipelineAgents(getPipeline("build"), {
      implement: "implementer",
      review: "reviewer",
    });
    const profiled = applyModelProfile(mapped, "default");

    assert.equal(profiled[2].agent, "reviewer");
    assert.equal(profiled[2].model, PROFILE_MODELS.default.reviewer);
    assert.equal(profiled[1].model, PROFILE_MODELS.default.implementer);
  });
});

void describe("validatePipelineAgents", () => {
  void it("accepts known step ids for a static pipeline", () => {
    assert.doesNotThrow(() =>
      validatePipelineAgents({ review: "reviewer" }, getPipeline("build"), "build"),
    );
  });

  void it("rejects an unknown step id before any session", () => {
    assert.throws(
      () => validatePipelineAgents({ missing: "reviewer" }, getPipeline("fix"), "fix"),
      /pipelineAgents refers to unknown step "missing" for pipeline "fix"/,
    );
  });

  void it("rejects dynamic pipelines instead of ignoring the mapping", () => {
    for (const pipeline of ["auto", "plan"]) {
      assert.throws(
        () => validatePipelineAgents({ planner: "reviewer" }, [], pipeline),
        /pipelineAgents is not supported for pipeline/,
      );
    }
  });

  void it("does nothing without a mapping", () => {
    assert.doesNotThrow(() => validatePipelineAgents(undefined, [], "auto"));
  });
});

void describe("assertPipelineAgentsAvailable", () => {
  void it("accepts mapped agents present in the live list", () => {
    assert.doesNotThrow(() =>
      assertPipelineAgentsAvailable(
        { review: "reviewer", implement: "implementer" },
        ["architect", "build", "implementer", "planner", "reviewer", "verifier"],
      ),
    );
  });

  void it("rejects a mapped agent missing from the live list", () => {
    assert.throws(
      () => assertPipelineAgentsAvailable({ review: "ghost" }, ["build", "plan"]),
      /pipelineAgents uses unknown agent "ghost"; available agents: build, plan/,
    );
  });

  void it("does nothing without a mapping", () => {
    assert.doesNotThrow(() => assertPipelineAgentsAvailable(undefined, []));
  });
});
