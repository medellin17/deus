import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { detectChecks, loadConfig, resolveChecks } from "../../v2/config.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-config-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("loadConfig", () => {
  void it("returns an empty config when deus.json is missing", () => {
    assert.deepEqual(loadConfig(tempDir()), {});
  });

  void it("reads settings and joins chained checks", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        model: "opencode-go/deepseek-v4.1-flash#max",
        modelProfile: "local",
        stepModels: { implement: "bonsai/bonsai#xhigh" },
        timeoutSeconds: 600,
        maxCost: 0.1,
        pipeline: "fix",
        worktree: false,
        merge: false,
        baseline: false,
        policy: "policy.json",
        checks: {
          test: "npm test",
          lint: ["npm run lint", "npm run typecheck"],
        },
      }),
      "utf-8",
    );

    const config = loadConfig(dir);

    assert.equal(config.model, "opencode-go/deepseek-v4.1-flash#max");
    assert.equal(config.modelProfile, "local");
    assert.deepEqual(config.stepModels, { implement: "bonsai/bonsai#xhigh" });
    assert.equal(config.timeoutSeconds, 600);
    assert.equal(config.maxCost, 0.1);
    assert.equal(config.pipeline, "fix");
    assert.equal(config.worktree, false);
    assert.equal(config.merge, false);
    assert.equal(config.baseline, false);
    assert.equal(config.policy, "policy.json");
    assert.deepEqual(config.checks, [
      { name: "test", command: "npm test" },
      { name: "lint", command: "npm run lint && npm run typecheck" },
    ]);
  });

  void it("validates model policy fields", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ modelProfile: "cloud" }));
    assert.throws(() => loadConfig(dir), /modelProfile/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ stepModels: { implement: "bad-model" } }),
    );
    assert.throws(() => loadConfig(dir), /stepModels\.implement/);

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ model: "bad-model" }));
    assert.throws(() => loadConfig(dir), /"model"/);
  });

  void it("reads and validates opt-in pipeline agents", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { review: "reviewer", implement: "implementer" } }),
    );
    assert.deepEqual(loadConfig(dir).pipelineAgents, {
      review: "reviewer",
      implement: "implementer",
    });

    for (const value of ["reviewer", ["review"], 3]) {
      fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ pipelineAgents: value }));
      assert.throws(() => loadConfig(dir), /pipelineAgents" must be an object/);
    }

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { "  ": "reviewer" } }),
    );
    assert.throws(() => loadConfig(dir), /non-empty step ids/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ pipelineAgents: { review: " " } }),
    );
    assert.throws(() => loadConfig(dir), /pipelineAgents\.review/);
  });

  void it("reads and validates swarm limits", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        swarm: {
          maxHandoffs: 2,
          maxIterations: 4,
          executionTimeoutMs: 60_000,
          nodeTimeoutMs: 15_000,
        },
      }),
    );
    assert.deepEqual(loadConfig(dir).swarm, {
      maxHandoffs: 2,
      maxIterations: 4,
      executionTimeoutMs: 60_000,
      nodeTimeoutMs: 15_000,
    });

    for (const value of [0, -1, 1.5, "3"]) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ swarm: { maxHandoffs: value } }),
      );
      assert.throws(() => loadConfig(dir), /swarm\.maxHandoffs/);
    }

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ swarm: { maxHandoff: 2 } }),
    );
    assert.throws(() => loadConfig(dir), /not a known limit/);

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ swarm: [] }));
    assert.throws(() => loadConfig(dir), /"swarm" must be an object/);
  });

  void it("rejects broken JSON", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), "{", "utf-8");
    assert.throws(() => loadConfig(dir), /deus\.json: invalid JSON/);
  });

  void it("rejects invalid field types", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ maxCost: -1 }), "utf-8");
    assert.throws(() => loadConfig(dir), /maxCost/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ timeoutSeconds: 0 }),
      "utf-8",
    );
    assert.throws(() => loadConfig(dir), /timeoutSeconds/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ checks: { test: [] } }),
      "utf-8",
    );
    assert.throws(() => loadConfig(dir), /at least one command/);
  });
});

void describe("detectChecks", () => {
  void it("detects the npm test script", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
      "utf-8",
    );

    assert.deepEqual(detectChecks(dir), [{ name: "test", command: "npm test" }]);
  });

  void it("ignores the default empty npm test script", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      "utf-8",
    );

    assert.deepEqual(detectChecks(dir), []);
  });

  void it("returns nothing without package.json", () => {
    assert.deepEqual(detectChecks(tempDir()), []);
  });

  void it("prefers checks from deus.json", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
      "utf-8",
    );

    assert.deepEqual(
      resolveChecks({ checks: [{ name: "custom", command: "make check" }] }, dir),
      [{ name: "custom", command: "make check" }],
    );
  });
});
