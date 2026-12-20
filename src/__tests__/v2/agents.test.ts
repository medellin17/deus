import assert from "node:assert";
import { describe, it } from "node:test";

import { loadAgents } from "../../v2/agents.ts";
import type { OpenCodeClient } from "../../v2/client.ts";

interface FakeAgent {
  id: string;
  name: string;
  hidden?: boolean;
  description?: string;
}

function fakeClient(scoped: FakeAgent[], fallback: FakeAgent[]) {
  const calls: string[] = [];
  const client = {
    agent: {
      list: async (input?: { location?: { directory?: string } }) => {
        const scopedCall = input?.location !== undefined;
        calls.push(scopedCall ? "scoped" : "default");
        const data = (scopedCall ? scoped : fallback).map((agent) => ({
          id: agent.id,
          name: agent.name,
          hidden: agent.hidden ?? false,
          description: agent.description,
        }));
        return { location: {}, data };
      },
    },
  } as unknown as OpenCodeClient;
  return { client, calls };
}

void describe("loadAgents", () => {
  void it("falls back to the default list when the scoped list is empty", async () => {
    const { client, calls } = fakeClient(
      [],
      [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
    );
    const agents = await loadAgents(client, "/tmp/fresh-project");

    assert.deepEqual(
      agents.map((agent) => agent.name),
      ["build", "plan"],
    );
    assert.deepEqual(calls, ["scoped", "default"]);
  });

  void it("keeps the scoped list when it is not empty", async () => {
    const { client, calls } = fakeClient(
      [{ id: "local", name: "Local" }],
      [{ id: "build", name: "Build" }],
    );
    const agents = await loadAgents(client, "/tmp/known-project");

    assert.deepEqual(
      agents.map((agent) => agent.name),
      ["local"],
    );
    assert.deepEqual(calls, ["scoped"]);
  });

  void it("returns the agent id, not its display name", async () => {
    const { client } = fakeClient([{ id: "explore", name: "Explore" }], []);
    const agents = await loadAgents(client, "/tmp/known-project");

    assert.deepEqual(
      agents.map((agent) => agent.name),
      ["explore"],
    );
  });

  void it("fails before the planner when both lists are empty", async () => {
    const { client, calls } = fakeClient([], []);
    let plannerCalled = false;

    await assert.rejects(
      async () => {
        const agents = await loadAgents(client, "/tmp/empty");
        plannerCalled = true; // планировщик пошёл бы дальше только с непустым списком
        void agents;
      },
      /no agents available for \/tmp\/empty: the server returned an empty agent list/,
    );

    assert.deepEqual(calls, ["scoped", "default", "scoped"]);
    assert.equal(plannerCalled, false);
  });

  void it("retries once when a fresh location is still initializing", async () => {
    const calls: string[] = [];
    let scopedCalls = 0;
    const client = {
      agent: {
        list: async (input?: { location?: { directory?: string } }) => {
          if (input?.location === undefined) {
            calls.push("default");
            return { location: {}, data: [] };
          }
          scopedCalls += 1;
          calls.push(`scoped-${scopedCalls}`);
          const data =
            scopedCalls === 1
              ? []
              : [{ id: "explore", name: "Explore", hidden: false, description: "" }];
          return { location: {}, data };
        },
      },
    } as unknown as OpenCodeClient;

    const agents = await loadAgents(client, "/tmp/fresh-project");

    assert.deepEqual(
      agents.map((agent) => agent.name),
      ["explore"],
    );
    assert.deepEqual(calls, ["scoped-1", "default", "scoped-2"]);
  });

  void it("bounds a silent agent list call", async () => {
    const client = {
      agent: { list: () => new Promise<never>(() => undefined) },
    } as unknown as OpenCodeClient;

    await assert.rejects(
      loadAgents(client, "/tmp/slow", { httpTimeoutMs: 20 }),
      /agent\.list\(scoped\) timed out/,
    );
  });
});
