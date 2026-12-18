import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import { SessionExecutor, SESSION_OVERLAY } from "../../v2/executor.ts";
import type { OpenCodeClient } from "../../v2/client.ts";
import { READ_ONLY_RULES } from "../../v2/pipelines.ts";
import { agentPolicies, loadRegistry, type AgentWorkspace } from "../../v2/registry.ts";

void describe("session permission overlay", () => {
  void it("forces policy checks for dangerous actions", () => {
    for (const action of ["shell", "websearch", "webfetch", "external_directory"]) {
      assert.ok(
        SESSION_OVERLAY.some(
          (rule) => rule.action === action && rule.resource === "*" && rule.effect === "ask",
        ),
        `missing ask overlay for ${action}`,
      );
    }

    for (const action of ["read", "edit"]) {
      for (const resource of [
        "**/.env",
        "**/.envrc",
        "**/*.key",
        "**/*.p12",
        "**/*.pfx",
        "**/.ssh/**",
        "**/.aws/**",
        "**/.gnupg/**",
      ]) {
        assert.ok(
          SESSION_OVERLAY.some(
            (rule) =>
              rule.action === action && rule.resource === resource && rule.effect === "ask",
          ),
          `missing ask overlay for ${action} ${resource}`,
        );
      }
    }
  });
});

describe("session cleanup on failure", () => {
  function failingClient(calls: { interrupt: number; remove: number }): OpenCodeClient {
    return {
      session: {
        create: async () => ({ id: "ses-1" }),
        prompt: async () => {
          throw new Error("boom");
        },
        get: async () => {
          throw new Error("session gone");
        },
        interrupt: async () => {
          calls.interrupt++;
          return { interrupted: true };
        },
        remove: async () => {
          calls.remove++;
        },
      },
    } as unknown as OpenCodeClient;
  }

  void it("interrupts and removes the session when the step throws", async () => {
    const calls = { interrupt: 0, remove: 0 };
    const executor = new SessionExecutor(failingClient(calls), {
      model: "test/model",
      keepSessions: false,
    });

    const result = await executor.run({
      step: { id: "s1", agent: "build", task: "do it" },
      prompt: "do it",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 1000,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.model, "test/model");
    assert.match(result.error ?? "", /boom/);
    assert.equal(calls.interrupt, 1);
    assert.equal(calls.remove, 1);
  });

  void it("keeps the session when keepSessions is set", async () => {
    const calls = { interrupt: 0, remove: 0 };
    const executor = new SessionExecutor(failingClient(calls), {
      model: "test/model",
      keepSessions: true,
    });

    const result = await executor.run({
      step: { id: "s1", agent: "build", task: "do it" },
      prompt: "do it",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 1000,
    });

    assert.equal(result.status, "failed");
    assert.equal(calls.interrupt, 1);
    assert.equal(calls.remove, 0);
  });
});

describe("session failure reporting", () => {
  void it("prefers the server error message over 'session failed'", async () => {
    const client = {
      session: {
        create: async () => ({ id: "ses-1" }),
        prompt: async () => undefined,
        get: async () => ({ id: "ses-1", outcome: "failed", cost: 0 }),
        interrupt: async () => ({ interrupted: false }),
        remove: async () => undefined,
      },
      message: {
        list: async () => ({
          data: [
            {
              id: "m1",
              type: "idle",
              outcome: "failed",
              time: { created: 1, updated: 1 },
              error: { type: "unknown", message: 'Agent not found: "Explore"' },
            },
          ],
        }),
      },
    } as unknown as OpenCodeClient;

    const executor = new SessionExecutor(client, {
      model: "test/model",
      keepSessions: true,
    });

    const result = await executor.run({
      step: { id: "s1", agent: "explore", task: "x" },
      prompt: "x",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 1000,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.error, 'Agent not found: "Explore"');
  });
});

describe("first output watchdog", () => {
  function silentClient(calls: { interrupt: number }): OpenCodeClient {
    let interrupted = false;
    return {
      session: {
        create: async () => ({ id: "ses-1" }),
        prompt: async () => undefined,
        get: async () => ({
          id: "ses-1",
          outcome: interrupted ? "interrupted" : undefined,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
        interrupt: async () => {
          calls.interrupt++;
          interrupted = true;
          return { interrupted: true };
        },
        remove: async () => undefined,
      },
      permission: {
        list: async () => [],
      },
      message: {
        list: async () => ({ data: [] }),
      },
    } as unknown as OpenCodeClient;
  }

  void it("fails the step when the provider stays silent past firstOutputMs", async () => {
    const calls = { interrupt: 0 };
    const executor = new SessionExecutor(silentClient(calls), {
      model: "test/model",
      keepSessions: true,
      firstOutputMs: 100,
    });

    const result = await executor.run({
      step: { id: "s1", agent: "build", task: "do it" },
      prompt: "do it",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 60_000,
    });

    assert.equal(result.status, "failed");
    assert.match(
      result.error ?? "",
      /no model output after \d+s: the provider did not start responding/,
    );
    assert.equal(calls.interrupt, 1);
  });

  void it("does not trigger the watchdog once tokens appear", async () => {
    const calls = { interrupt: 0 };
    const client = {
      session: {
        create: async () => ({ id: "ses-1" }),
        prompt: async () => undefined,
        get: async () => ({
          id: "ses-1",
          outcome: undefined,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
        interrupt: async () => {
          calls.interrupt++;
          return { interrupted: true };
        },
        remove: async () => undefined,
      },
      permission: {
        list: async () => [],
      },
      message: {
        list: async () => ({ data: [] }),
      },
    } as unknown as OpenCodeClient;

    const executor = new SessionExecutor(client, {
      model: "test/model",
      keepSessions: true,
      firstOutputMs: 100,
    });

    const result = await executor.run({
      step: { id: "s1", agent: "build", task: "do it" },
      prompt: "do it",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 500,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.error, "step timed out after 1s");
    assert.doesNotMatch(result.error ?? "", /no model output/);
    assert.equal(calls.interrupt, 1);
  });
});

describe("per-agent model", () => {
  void it("creates the session with the agent model and prices it with that model", async () => {
    const created: Array<{ providerID: string; id: string; variant?: string }> = [];
    const logs: string[] = [];
    const client = {
      session: {
        create: async (input: {
          model: { providerID: string; id: string; variant?: string };
        }) => {
          created.push(input.model);
          return { id: "ses-1" };
        },
        prompt: async () => undefined,
        get: async () => ({
          id: "ses-1",
          outcome: "stop",
          tokens: {
            input: 1_000_000,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 0,
        }),
        interrupt: async () => ({ interrupted: false }),
        remove: async () => undefined,
      },
      permission: {
        list: async () => [],
      },
      message: {
        list: async () => ({
          data: [
            {
              type: "assistant",
              finish: "stop",
              content: [{ type: "text", text: "done" }],
            },
          ],
        }),
      },
    } as unknown as OpenCodeClient;

    const executor = new SessionExecutor(client, {
      model: "tokenharbor/deepseek-v4.1-flash:free",
      modelFor: (step) =>
        step.agent === "builder" ? "opencode-go/deepseek-v4.1-flash#high" : undefined,
      keepSessions: true,
      onLog: (message) => logs.push(message),
    });

    const result = await executor.run({
      step: { id: "s1", agent: "builder", task: "do it" },
      prompt: "do it",
      runId: "run-1",
      index: 0,
      workDir: "/tmp",
      timeoutMs: 1000,
    });

    assert.equal(result.status, "succeeded");
    assert.equal(result.model, "opencode-go/deepseek-v4.1-flash#high");
    assert.deepEqual(created, [
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" },
    ]);
    // The free run model would price at 0; the agent model prices this at 0.15.
    assert.equal(result.cost, 0.15);
    assert.equal(result.costEstimated, true);
    assert.ok(
      logs.some((line) => line.includes("model opencode-go/deepseek-v4.1-flash#high")),
      "the override should be logged so artifacts are not misleading",
    );
  });
});

describe("HTTP deadlines", () => {
  const input = {
    step: { id: "s1", agent: "build", task: "do it" },
    prompt: "do it",
    runId: "run-http",
    index: 0,
    workDir: "/tmp",
    timeoutMs: 1_000,
  };

  void it("bounds a silent session.create call", async () => {
    const client = {
      session: { create: () => new Promise<never>(() => undefined) },
    } as unknown as OpenCodeClient;
    const executor = new SessionExecutor(client, {
      model: "test/model",
      httpTimeoutMs: 20,
      cleanupTimeoutMs: 20,
    });

    const started = Date.now();
    const result = await executor.run(input);
    assert.ok(Date.now() - started < 300);
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /session\.create timed out/);
    assert.equal(result.sessionID, "");
  });

  void it("marks a timed-out prompt as delivery unknown and bounds cleanup", async () => {
    const client = {
      session: {
        create: async () => ({ id: "ses-http" }),
        prompt: () => new Promise<never>(() => undefined),
        get: () => new Promise<never>(() => undefined),
        interrupt: () => new Promise<never>(() => undefined),
        remove: () => new Promise<never>(() => undefined),
      },
    } as unknown as OpenCodeClient;
    const executor = new SessionExecutor(client, {
      model: "test/model",
      keepSessions: false,
      httpTimeoutMs: 20,
      cleanupTimeoutMs: 30,
    });

    const started = Date.now();
    const result = await executor.run(input);
    assert.ok(Date.now() - started < 300);
    assert.equal(result.status, "failed");
    assert.equal(result.deliveryUnknown, true);
    assert.match(result.error ?? "", /session\.prompt timed out/);
  });

  void it("uses one cleanup budget instead of one timeout per cleanup call", async () => {
    const calls = { get: 0, interrupt: 0, remove: 0 };
    const client = {
      session: {
        create: async () => ({ id: "ses-cleanup" }),
        prompt: async () => {
          throw new Error("boom");
        },
        get: async () => {
          calls.get++;
          return new Promise<never>(() => undefined);
        },
        interrupt: async () => {
          calls.interrupt++;
          return new Promise<never>(() => undefined);
        },
        remove: async () => {
          calls.remove++;
          return new Promise<never>(() => undefined);
        },
      },
    } as unknown as OpenCodeClient;
    const executor = new SessionExecutor(client, {
      model: "test/model",
      keepSessions: false,
      httpTimeoutMs: 1_000,
      cleanupTimeoutMs: 40,
    });

    const started = Date.now();
    const result = await executor.run(input);
    assert.ok(Date.now() - started < 150);
    assert.match(result.error ?? "", /boom/);
    assert.equal(calls.get, 1);
    assert.ok(calls.interrupt <= 1);
    assert.equal(calls.remove, 0);
  });

  void it("includes the initial session read in the step deadline", async () => {
    const client = {
      session: {
        create: async () => ({ id: "ses-poll" }),
        prompt: async () => undefined,
        get: () => new Promise<never>(() => undefined),
        interrupt: async () => ({ interrupted: true }),
      },
    } as unknown as OpenCodeClient;
    const executor = new SessionExecutor(client, {
      model: "test/model",
      httpTimeoutMs: 1_000,
      cleanupTimeoutMs: 20,
    });

    const started = Date.now();
    const result = await executor.run({ ...input, timeoutMs: 40 });
    assert.ok(Date.now() - started < 250);
    assert.match(result.error ?? "", /session\.get\(initial\) timed out/);
  });
});

describe("session cost knowledge", () => {
  function clientWith(info: Record<string, unknown>): OpenCodeClient {
    return {
      session: {
        create: async () => ({ id: "ses-cost" }),
        prompt: async () => undefined,
        get: async () => ({ id: "ses-cost", outcome: "stop", ...info }),
        interrupt: async () => ({ interrupted: false }),
        remove: async () => undefined,
      },
      permission: { list: async () => [] },
      message: {
        list: async () => ({
          data: [{ id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] }],
        }),
      },
    } as unknown as OpenCodeClient;
  }

  const input = {
    step: { id: "cost", agent: "build", task: "do it" },
    prompt: "do it",
    runId: "run-cost",
    index: 0,
    workDir: "/tmp",
    timeoutMs: 1000,
  };

  void it("keeps a paid model without tokens unknown", async () => {
    const executor = new SessionExecutor(clientWith({ cost: 0 }), {
      model: "opencode-go/deepseek-v4.1-flash",
    });
    const result = await executor.run(input);
    assert.equal(result.status, "succeeded");
    assert.equal(result.costKnown, false);
    assert.equal(result.cost, undefined);
  });

  void it("treats a known free model without tokens as known zero", async () => {
    const executor = new SessionExecutor(clientWith({}), { model: "opencode-go/hungerg-free" });
    const result = await executor.run(input);
    assert.equal(result.status, "succeeded");
    assert.equal(result.costKnown, true);
    assert.equal(result.cost, 0);
  });

  void it("accepts a positive reported cost for an unknown model", async () => {
    const executor = new SessionExecutor(clientWith({ cost: 0.25 }), { model: "unknown/model" });
    const result = await executor.run(input);
    assert.equal(result.status, "succeeded");
    assert.equal(result.costKnown, true);
    assert.equal(result.cost, 0.25);
    assert.equal(result.costEstimated, false);
  });
});

describe("workspace policy", () => {
  const tempDirs: string[] = [];
  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-exec-ws-"));
    tempDirs.push(dir);
    return dir;
  }
  after(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  function recordingClient(created: Array<{ directory?: string }>): OpenCodeClient {
    return {
      session: {
        create: async (input: { location?: { directory?: string } }) => {
          created.push({ directory: input.location?.directory });
          return { id: "ses-ws" };
        },
        prompt: async () => undefined,
        get: async () => ({
          id: "ses-ws",
          outcome: "stop",
          tokens: { input: 1000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
        interrupt: async () => ({ interrupted: false }),
        remove: async () => undefined,
      },
      permission: { list: async () => [] },
      message: {
        list: async () => ({
          data: [
            { type: "assistant", finish: "stop", content: [{ type: "text", text: "done" }] },
          ],
        }),
      },
    } as unknown as OpenCodeClient;
  }

  function input(workDir: string, extra: Record<string, unknown> = {}) {
    return {
      step: { id: "s1", agent: "build", task: "do it", ...extra },
      prompt: "do it",
      runId: "run-ws",
      index: 0,
      workDir,
      timeoutMs: 1000,
    };
  }

  void it("starts the session in the agent workspace", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "services", "api"), { recursive: true });
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "path", path: "services/api" }),
    });

    const result = await executor.run(input(dir));

    assert.equal(result.status, "succeeded");
    assert.equal(created[0]?.directory, path.join(dir, "services", "api"));
    assert.equal(result.cwd, path.join(dir, "services", "api"));
  });

  void it("lets a step override the agent workspace", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "services", "api"), { recursive: true });
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "path", path: "services/api" }),
    });

    const result = await executor.run(input(dir, { workspace: { kind: "inherit" } }));

    assert.equal(created[0]?.directory, dir);
    assert.equal(result.cwd, undefined);
  });

  void it("lets a step path win over the agent policy", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "step-dir"), { recursive: true });
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "inherit" }),
    });

    const result = await executor.run(input(dir, { workspace: { kind: "path", path: "step-dir" } }));

    assert.equal(created[0]?.directory, path.join(dir, "step-dir"));
    assert.equal(result.cwd, path.join(dir, "step-dir"));
  });

  void it("fails a read-only agent on a write step before any session", async () => {
    const dir = tempDir();
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "read-only" }),
    });

    const result = await executor.run(input(dir));

    assert.equal(result.status, "failed");
    assert.equal(created.length, 0);
    assert.match(result.error ?? "", /build: workspace is read-only, but step s1 requires write/);
    assert.equal(result.sessionID, "");
    assert.equal(result.cost, 0);
    assert.equal(result.costKnown, true);
  });

  void it("allows a read-only agent on a read-only step", async () => {
    const dir = tempDir();
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "read-only" }),
    });

    const result = await executor.run(input(dir, { permissions: READ_ONLY_RULES }));

    assert.equal(result.status, "succeeded");
    assert.equal(created.length, 1);
    assert.equal(created[0]?.directory, dir);
    assert.equal(result.cwd, undefined);
  });

  void it("closes the registry to session chain for a mechanical agent", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "services", "api"), { recursive: true });
    const agentsDir = path.join(dir, ".opencode", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, "build.md"), "---\nworkspace: services/api\n---\n", "utf-8");

    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: agentPolicies(loadRegistry(dir)).workspaceFor,
    });

    const result = await executor.run(input(dir));

    assert.equal(created[0]?.directory, path.join(dir, "services", "api"));
    assert.equal(result.cwd, path.join(dir, "services", "api"));
  });

  void it("fails a bad workspace before any session without charging the agent", async () => {
    const dir = tempDir();
    const created: Array<{ directory?: string }> = [];
    const executor = new SessionExecutor(recordingClient(created), {
      model: "test/model",
      keepSessions: true,
      workspaceFor: () => ({ kind: "path", path: "missing" }) as AgentWorkspace,
    });

    const result = await executor.run(input(dir));

    assert.equal(result.status, "failed");
    assert.equal(created.length, 0);
    assert.equal(result.sessionID, "");
    assert.equal(result.cost, 0);
    assert.equal(result.costKnown, true);
    assert.match(result.error ?? "", /build: workspace does not exist: missing/);
  });
});
