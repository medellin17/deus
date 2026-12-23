import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  detectChecks,
  FanoutInputError,
  loadConfig,
  resolveChecks,
} from "../../v2/config.ts";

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

  void it("reads and validates fan-out defaults", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ fanout: {} }));

    assert.deepEqual(loadConfig(dir).fanout, {
      review: { n: 1, partition: "area", seed: 0 },
      verify: {
        n: 1,
        partition: "angle",
        seed: 0,
        angles: ["spec", "regressions", "state", "security"],
      },
    });
  });

  void it("reads fan-out settings and normalizes null seed", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        fanout: {
          review: { n: 2, partition: "angle", angles: ["plan", "risks"], seed: 1 },
          verify: { n: 2, partition: "angle", angles: ["spec", "state"], seed: null },
        },
      }),
    );

    assert.deepEqual(loadConfig(dir).fanout, {
      review: { n: 2, partition: "angle", seed: 1, angles: ["plan", "risks"] },
      verify: { n: 2, partition: "angle", seed: 0, angles: ["spec", "state"] },
    });
  });

  void it("leaves fanout undefined when the block is absent", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({}));
    assert.equal(loadConfig(dir).fanout, undefined);
  });

  void it("rejects an invalid fan-out n", () => {
    const dir = tempDir();
    for (const phase of ["review", "verify"] as const) {
      for (const value of [0, 6, 1.5, "2"]) {
        fs.writeFileSync(
          path.join(dir, "deus.json"),
          JSON.stringify({ fanout: { [phase]: { n: value } } }),
        );
        assert.throws(
          () => loadConfig(dir),
          (error) =>
            error instanceof FanoutInputError &&
            error.code === "invalid_input" &&
            new RegExp(`fanout\\.${phase}\\.n`).test(error.message),
        );
      }
    }
  });

  void it("rejects invalid fan-out partitions", () => {
    const dir = tempDir();

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { review: { partition: "cards" } } }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.review\.partition/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { verify: { partition: "area" } } }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.verify\.partition/);
  });

  void it("rejects an invalid fan-out seed", () => {
    const dir = tempDir();
    for (const value of [-1, 1.5, "1"]) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ fanout: { verify: { seed: value } } }),
      );
      assert.throws(() => loadConfig(dir), /fanout\.verify\.seed/);
    }
  });

  void it("rejects malformed fan-out angles", () => {
    const dir = tempDir();
    const cases: unknown[] = [
      [],
      ["spec", ""],
      ["spec", "spec"],
      ["spec", 1],
      ["spec\nstate"],
      Array.from({ length: 9 }, (_value, index) => `angle-${index}`),
    ];

    for (const angles of cases) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ fanout: { verify: { angles } } }),
      );
      assert.throws(() => loadConfig(dir), /fanout\.verify\.angles/);
    }
  });

  void it("requires review angles for an angle partition with n > 1", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { review: { n: 2, partition: "angle" } } }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.review\.angles/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        fanout: { review: { n: 2, partition: "angle", angles: ["plan", "risks"] } },
      }),
    );
    assert.doesNotThrow(() => loadConfig(dir));

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { review: { n: 1, partition: "angle" } } }),
    );
    assert.doesNotThrow(() => loadConfig(dir));
  });

  void it("rejects an angle pool smaller than n", () => {
    const dir = tempDir();

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({
        fanout: { review: { n: 3, partition: "angle", angles: ["plan", "risks"] } },
      }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.review\.n.*angle pool size/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { verify: { n: 5 } } }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.verify\.n.*angle pool size/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { verify: { n: 4 } } }),
    );
    assert.doesNotThrow(() => loadConfig(dir));
  });

  void it("parses plan fan-out settings and applies defaults", () => {
    const dir = tempDir();

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { plan: {} } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.plan, { n: 1, select: "rubric" });

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { plan: { n: 3 } } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.plan, { n: 3, select: "rubric" });

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { plan: { n: 1, select: "off" } } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.plan, { n: 1, select: "off" });

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ fanout: {} }));
    assert.equal(loadConfig(dir).fanout?.plan, undefined);
  });

  void it("rejects invalid plan fan-out n and select", () => {
    const dir = tempDir();
    const cases: Array<{ plan: unknown; pattern: RegExp }> = [
      { plan: { n: 0 }, pattern: /fanout\.plan\.n/ },
      { plan: { n: 6 }, pattern: /fanout\.plan\.n/ },
      { plan: { n: 1.5 }, pattern: /fanout\.plan\.n/ },
      { plan: { n: "2" }, pattern: /fanout\.plan\.n/ },
      { plan: { n: null }, pattern: /fanout\.plan\.n/ },
      { plan: { n: 2, select: "synthesis" }, pattern: /fanout\.plan\.select/ },
      { plan: { n: 2, select: "human" }, pattern: /fanout\.plan\.select/ },
      { plan: { n: 2, select: "other" }, pattern: /fanout\.plan\.select/ },
      { plan: { n: 3, select: "off" }, pattern: /fanout\.plan\.select/ },
      { plan: { foo: 1 }, pattern: /fanout\.plan\.foo/ },
    ];

    for (const { plan, pattern } of cases) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ fanout: { plan } }),
      );
      assert.throws(
        () => loadConfig(dir),
        (error) =>
          error instanceof FanoutInputError &&
          error.code === "invalid_input" &&
          pattern.test(error.message),
      );
    }
  });

  void it("parses implement fan-out settings and applies defaults", () => {
    const dir = tempDir();

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { implement: {} } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.implement, { mode: "off", maxParallel: 3 });

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { implement: { mode: "C1", maxParallel: 5 } } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.implement, { mode: "C1", maxParallel: 5 });

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { implement: { mode: "C1" } } }),
    );
    assert.deepEqual(loadConfig(dir).fanout?.implement, { mode: "C1", maxParallel: 3 });

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ fanout: {} }));
    assert.equal(loadConfig(dir).fanout?.implement, undefined);
  });

  void it("rejects invalid implement fan-out settings", () => {
    const dir = tempDir();
    const cases: Array<{ implement: unknown; pattern: RegExp }> = [
      { implement: { mode: "C2" }, pattern: /fanout\.implement\.mode/ },
      { implement: { mode: "on" }, pattern: /fanout\.implement\.mode/ },
      { implement: { mode: 1 }, pattern: /fanout\.implement\.mode/ },
      { implement: { maxParallel: 0 }, pattern: /fanout\.implement\.maxParallel/ },
      { implement: { maxParallel: 9 }, pattern: /fanout\.implement\.maxParallel/ },
      { implement: { maxParallel: 1.5 }, pattern: /fanout\.implement\.maxParallel/ },
      { implement: { maxParallel: "3" }, pattern: /fanout\.implement\.maxParallel/ },
      { implement: { maxParallel: null }, pattern: /fanout\.implement\.maxParallel/ },
      { implement: { foo: 1 }, pattern: /fanout\.implement\.foo/ },
      { implement: "C1", pattern: /"fanout\.implement" must be an object/ },
    ];

    for (const { implement, pattern } of cases) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ fanout: { implement } }),
      );
      assert.throws(
        () => loadConfig(dir),
        (error) =>
          error instanceof FanoutInputError &&
          error.code === "invalid_input" &&
          pattern.test(error.message),
      );
    }
  });

  void it("rejects unknown fan-out keys and phases", () => {
    const dir = tempDir();
    for (const payload of [
      { fanout: { review: { foo: 1 } } },
      { fanout: { verify: { angles: ["spec"], bar: 1 } } },
    ]) {
      fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify(payload));
      assert.throws(() => loadConfig(dir), /not a known/);
    }

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ fanout: [] }));
    assert.throws(() => loadConfig(dir), /"fanout" must be an object/);

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ fanout: { verify: "angle" } }),
    );
    assert.throws(() => loadConfig(dir), /fanout\.verify" must be an object/);
  });

  void it("reads the mission pointer verbatim", () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ mission: ".deus/missions/m1/mission.json" }),
    );
    assert.equal(loadConfig(dir).mission, ".deus/missions/m1/mission.json");

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({}));
    assert.equal(loadConfig(dir).mission, undefined);
  });

  void it("rejects an empty mission pointer naming the field", () => {
    const dir = tempDir();
    for (const value of ["", "   ", 3]) {
      fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ mission: value }));
      assert.throws(() => loadConfig(dir), /deus\.json: "mission" must be a non-empty string/);
    }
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

  void it("leaves team undefined when the block is absent", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({}));
    assert.equal(loadConfig(dir).team, undefined);
  });

  void it("reads team peer context settings and applies defaults", () => {
    const dir = tempDir();

    fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ team: {} }));
    assert.deepEqual(loadConfig(dir).team, { peerContext: "off" });

    for (const peerContext of ["off", "summary", "full"] as const) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ team: { peerContext } }),
      );
      assert.deepEqual(loadConfig(dir).team, { peerContext });
    }
  });

  void it("rejects invalid team peer context values", () => {
    const dir = tempDir();
    for (const peerContext of ["all", 1, null, "", ["off"]]) {
      fs.writeFileSync(
        path.join(dir, "deus.json"),
        JSON.stringify({ team: { peerContext } }),
      );
      assert.throws(
        () => loadConfig(dir),
        /deus\.json: "team\.peerContext" must be "off", "summary", or "full"/,
      );
    }
  });

  void it("rejects unknown team keys and non-object team", () => {
    const dir = tempDir();

    fs.writeFileSync(
      path.join(dir, "deus.json"),
      JSON.stringify({ team: { peerContext: "off", foo: 1 } }),
    );
    assert.throws(() => loadConfig(dir), /deus\.json: "team\.foo" is not a known team key/);

    for (const team of [null, [], "summary"]) {
      fs.writeFileSync(path.join(dir, "deus.json"), JSON.stringify({ team }));
      assert.throws(() => loadConfig(dir), /deus\.json: "team" must be an object/);
    }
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
