import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  applyModelProfile,
  parseModelRef,
  PROFILE_MODELS,
  resolveStepModel,
  validateStepModels,
} from "../../v2/model.ts";
import { loadRegistry } from "../../v2/registry.ts";
import type { PipelineStepDef } from "../../v2/types.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-model-"));
  tempDirs.push(dir);
  return dir;
}

function registryWithAgents(): ReturnType<typeof loadRegistry> {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".opencode", "agents", "builder.md"),
    "---\nrole: implementer\nmodel: opencode-go/frontmatter#high\n---\n",
  );
  fs.writeFileSync(
    path.join(dir, ".opencode", "agents", "worker.md"),
    "---\nrole: worker\n---\n",
  );
  return loadRegistry(dir);
}

function step(overrides: Partial<PipelineStepDef> = {}): PipelineStepDef {
  return { id: "implement", agent: "builder", task: "do it", ...overrides };
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("model references", () => {
  void it("parses provider/model and variant", () => {
    assert.deepEqual(parseModelRef("provider/model"), {
      providerID: "provider",
      id: "model",
    });
    assert.deepEqual(parseModelRef("provider/model#high"), {
      providerID: "provider",
      id: "model",
      variant: "high",
    });
  });

  void it("rejects malformed references", () => {
    for (const value of ["model", "/model", "provider/", "provider/model#", "bad ref/model"]) {
      assert.throws(() => parseModelRef(value), /invalid model reference/);
    }
  });
});

void describe("model profiles", () => {
  void it("maps the five orchestration roles for default and local", () => {
    assert.deepEqual(Object.keys(PROFILE_MODELS.default).sort(), [
      "architect",
      "implementer",
      "planner",
      "reviewer",
      "verifier",
    ]);
    for (const model of Object.values(PROFILE_MODELS.local)) {
      assert.equal(model, "bonsai/bonsai#xhigh");
    }
  });

  void it("does not treat inherited object keys as roles", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".opencode", "agents", "odd.md"),
      "---\nrole: constructor\n---\n",
    );
    const registry = loadRegistry(dir);

    assert.equal(
      applyModelProfile([step({ agent: "odd" })], "default", registry)[0].model,
      undefined,
    );
  });

  void it("applies a profile to a copy and preserves explicit step models", () => {
    const registry = registryWithAgents();
    const input = [
      step({ id: "one" }),
      step({ id: "two", agent: "worker" }),
      step({ id: "three", model: "provider/explicit#max" }),
    ];

    const output = applyModelProfile(input, "default", registry);

    assert.equal(output[0].model, PROFILE_MODELS.default.implementer);
    assert.equal(output[1].model, undefined);
    assert.equal(output[2].model, "provider/explicit#max");
    assert.equal(input[0].model, undefined);
    assert.notEqual(output[0], input[0]);
  });
});

void describe("resolveStepModel", () => {
  void it("uses the documented priority", () => {
    const registry = registryWithAgents();
    const base = {
      step: step(),
      profile: "default" as const,
      registry,
      fallback: "provider/run#low",
    };

    assert.equal(
      resolveStepModel({
        ...base,
        explicitModel: "provider/cli#max",
        stepModels: { implement: "provider/config#high" },
      }),
      "provider/cli#max",
    );
    assert.equal(
      resolveStepModel({
        step: step(),
        registry,
        fallback: "provider/run#low",
        explicitModel: "provider/cli#max",
      }),
      "provider/cli#max",
    );
    assert.equal(
      resolveStepModel({ ...base, stepModels: { implement: "provider/config#high" } }),
      "provider/config#high",
    );
    assert.equal(
      resolveStepModel({ ...base, step: step({ model: "provider/builtin#max" }) }),
      "provider/builtin#max",
    );
    assert.equal(resolveStepModel(base), PROFILE_MODELS.default.implementer);
    assert.equal(
      resolveStepModel({ ...base, step: step({ agent: "worker" }) }),
      "provider/run#low",
    );
  });

  void it("does not apply a profile to dynamic plans when no profile is supplied", () => {
    const registry = registryWithAgents();
    assert.equal(
      resolveStepModel({
        step: step(),
        registry,
        fallback: "provider/run",
      }),
      "opencode-go/frontmatter#high",
    );
  });

  void it("recognizes a known role id without a local registry record", () => {
    assert.equal(
      resolveStepModel({
        step: step({ agent: "reviewer" }),
        profile: "local",
        fallback: "provider/run",
      }),
      "bonsai/bonsai#xhigh",
    );
  });

  void it("rejects an invalid effective model", () => {
    assert.throws(
      () =>
        resolveStepModel({
          step: step({ agent: "worker" }),
          profile: "default",
          fallback: "not-a-model",
        }),
      /run model/,
    );
  });
});

void describe("validateStepModels", () => {
  const steps = [step({ id: "plan" }), step({ id: "implement" })];

  void it("accepts known static step ids", () => {
    assert.doesNotThrow(() =>
      validateStepModels({ implement: "provider/model#high" }, steps, "build"),
    );
  });

  void it("rejects unknown step ids", () => {
    assert.throws(
      () => validateStepModels({ missing: "provider/model" }, steps, "build"),
      /unknown step "missing"/,
    );
  });

  void it("rejects dynamic pipelines instead of silently ignoring overrides", () => {
    assert.throws(
      () => validateStepModels({ planner: "provider/model" }, [], "auto"),
      /not supported/,
    );
    assert.throws(
      () => validateStepModels({ card: "provider/model" }, [], "plan"),
      /not supported/,
    );
  });
});
