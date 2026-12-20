import assert from "node:assert";
import { describe, it } from "node:test";

import type { OpenCodeClient } from "../../v2/client.ts";
import { DEFAULT_POLICY, type PermissionPolicy } from "../../v2/permissions.ts";
import {
  answerPendingPermissions,
  waitForSessionTurn,
} from "../../v2/session-watch.ts";
import type { TokenUsage } from "../../v2/types.ts";

/** A persisted user message: the text lives on the message, not under `payload`. */
function user(id: string, text: string, created = 1) {
  return { id, type: "user", text, time: { created } };
}

function assistant(
  id: string,
  text: string,
  finish = "stop",
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    type: "assistant",
    finish,
    content: [{ type: "text", text }],
    time: { created: 2, completed: 3 },
    ...extra,
  };
}

function tokens(input: number): TokenUsage {
  return { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

interface FakePermission {
  id: string;
  action: string;
  resources: string[];
}

interface FakeOptions {
  /** Transcript per `message.list` call; the last value repeats. */
  transcripts?: unknown[][];
  /** Cost per `session.get` call; the last value repeats. */
  costSeq?: number[];
  /** Input tokens per `session.get` call; the last value repeats. */
  tokenSeq?: number[];
  /** Every `message.list` call fails with this. */
  listError?: string;
  /** Every `session.get` call fails with this (the session is gone). */
  getError?: string;
  /** Pending permission requests; the service keeps listing them until replied. */
  permissions?: FakePermission[];
  /** Number of `permission.reply` calls that fail first. */
  replyFailures?: number;
}

function fakeClient(options: FakeOptions = {}) {
  const transcripts = options.transcripts ?? [[user("u1", "go")]];
  const costSeq = options.costSeq ?? [1];
  const tokenSeq = options.tokenSeq ?? [0];
  const calls = {
    list: 0,
    get: 0,
    permissionLists: 0,
    replies: [] as Array<{ requestID: string; decision: string; message?: string }>,
  };
  let replyFailures = options.replyFailures ?? 0;

  const client = {
    message: {
      list: async () => {
        calls.list++;
        if (options.listError) throw new Error(options.listError);
        const index = Math.min(calls.list - 1, transcripts.length - 1);
        return { data: transcripts[index] };
      },
    },
    session: {
      get: async () => {
        calls.get++;
        if (options.getError) throw new Error(options.getError);
        const costIndex = Math.min(calls.get - 1, costSeq.length - 1);
        const tokenIndex = Math.min(calls.get - 1, tokenSeq.length - 1);
        return { cost: costSeq[costIndex], tokens: tokens(tokenSeq[tokenIndex]) };
      },
    },
    permission: {
      list: async () => {
        calls.permissionLists++;
        return options.permissions ?? [];
      },
      reply: async (input: {
        requestID: string;
        decision: string;
        message?: string;
      }) => {
        if (replyFailures > 0) {
          replyFailures--;
          throw new Error("reply rejected by the service");
        }
        calls.replies.push(input);
      },
    },
  } as unknown as OpenCodeClient;

  return { client, calls };
}

const allowAll: PermissionPolicy = DEFAULT_POLICY;
const denyAll: PermissionPolicy = { defaultDecision: "deny", rules: [] };

void describe("answerPendingPermissions", () => {
  void it("answers each request once and remembers it", async () => {
    const { client, calls } = fakeClient({
      permissions: [{ id: "perm-1", action: "shell", resources: ["npm test"] }],
    });
    const handled = new Set<string>();
    const attempts = new Map<string, number>();

    const first = await answerPendingPermissions(client, {
      sessionID: "ses-1",
      policy: allowAll,
      handled,
      replyAttempts: attempts,
      deadlineAt: Date.now() + 1_000,
    });
    const second = await answerPendingPermissions(client, {
      sessionID: "ses-1",
      policy: allowAll,
      handled,
      replyAttempts: attempts,
      deadlineAt: Date.now() + 1_000,
    });

    assert.equal(first.length, 1);
    assert.equal(first[0]?.requestID, "perm-1");
    assert.equal(first[0]?.decision, "allow");
    assert.deepEqual(second, [], "an answered request is never answered again");
    assert.deepEqual(
      calls.replies.map((reply) => [reply.requestID, reply.decision]),
      [["perm-1", "once"]],
    );
    assert.ok(handled.has("perm-1"));
  });

  void it("rejects by policy with the reason as the reply message", async () => {
    const { client, calls } = fakeClient({
      permissions: [{ id: "perm-1", action: "shell", resources: ["git push"] }],
    });

    const answered = await answerPendingPermissions(client, {
      sessionID: "ses-1",
      policy: denyAll,
      handled: new Set(),
      deadlineAt: Date.now() + 1_000,
    });

    assert.equal(answered[0]?.decision, "deny");
    assert.equal(calls.replies[0]?.decision, "reject");
    assert.equal(calls.replies[0]?.message, "default policy: deny");
  });

  void it("retries a failed reply and answers once it succeeds", async () => {
    const { client, calls } = fakeClient({
      permissions: [{ id: "perm-1", action: "read", resources: ["a.ts"] }],
      replyFailures: 2,
    });
    const handled = new Set<string>();
    const attempts = new Map<string, number>();

    for (let poll = 0; poll < 3; poll++) {
      await answerPendingPermissions(client, {
        sessionID: "ses-1",
        policy: allowAll,
        handled,
        replyAttempts: attempts,
        deadlineAt: Date.now() + 1_000,
      });
    }

    assert.equal(calls.replies.length, 1);
    assert.ok(handled.has("perm-1"));
    assert.equal(attempts.size, 0, "the attempt counter is cleared on success");
  });

  void it("gives up on a request after five failed replies", async () => {
    const { client, calls } = fakeClient({
      permissions: [{ id: "perm-1", action: "shell", resources: ["npm test"] }],
      replyFailures: 100,
    });
    const handled = new Set<string>();
    const attempts = new Map<string, number>();
    const logs: string[] = [];

    for (let poll = 0; poll < 6; poll++) {
      await answerPendingPermissions(client, {
        sessionID: "ses-1",
        policy: allowAll,
        handled,
        replyAttempts: attempts,
        deadlineAt: Date.now() + 1_000,
        log: (line) => logs.push(line),
      });
    }

    assert.equal(calls.replies.length, 0);
    assert.ok(handled.has("perm-1"), "the request is abandoned, not retried forever");
    assert.equal(attempts.get("perm-1"), 5);
    assert.ok(logs.some((line) => /giving up/.test(line)));
  });

  void it("logs a permission list failure instead of throwing", async () => {
    const { client } = fakeClient();
    const logs: string[] = [];
    const broken = {
      permission: {
        list: async () => {
          throw new Error("permission endpoint down");
        },
      },
    } as unknown as OpenCodeClient;

    const answered = await answerPendingPermissions(broken, {
      sessionID: "ses-1",
      policy: allowAll,
      handled: new Set(),
      deadlineAt: Date.now() + 1_000,
      log: (line) => logs.push(line),
    });

    assert.deepEqual(answered, []);
    assert.ok(logs.some((line) => /permission poll failed/.test(line)));
    // The untouched fake is only here to keep the shared helper honest.
    assert.ok(client);
  });
});

void describe("waitForSessionTurn", () => {
  void it("returns the answer and the cost delta at a normal stop", async () => {
    const { client } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "hello")]],
      costSeq: [1.5],
      tokenSeq: [60],
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      baseline: { cost: 1, tokens: tokens(10) },
      model: "test/model",
      deadlineAt: Date.now() + 1_000,
      policy: allowAll,
    });

    assert.equal(result.status, "idle");
    assert.equal(result.text, "hello");
    assert.equal(result.cost, 0.5);
    assert.deepEqual(result.tokens, tokens(50));
    assert.equal(result.costKnown, true);
    assert.equal(result.costEstimated, false);
    assert.equal(result.permissionsAnswered, 0);
  });

  void it("reports a truncated turn as failed with its partial text", async () => {
    const { client } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "half an ans", "length")]],
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 1_000,
      policy: allowAll,
    });

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /response truncated/);
    assert.equal(result.text, "half an ans");
    assert.equal(result.costKnown, false, "no baseline means no cost claim");
  });

  void it("keeps the cost unknown when there is no delta and no model price", async () => {
    const { client } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "done")]],
      costSeq: [2],
      tokenSeq: [10],
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      baseline: { cost: 2, tokens: tokens(10) },
      model: "unknown/model",
      deadlineAt: Date.now() + 1_000,
      policy: allowAll,
    });

    assert.equal(result.status, "idle");
    assert.equal(result.cost, undefined);
    assert.equal(result.costKnown, false);
  });

  void it("answers a pending permission once while waiting", async () => {
    const { client, calls } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "done")]],
      permissions: [{ id: "perm-1", action: "shell", resources: ["npm test"] }],
    });
    const handled = new Set<string>();
    const persisted: string[] = [];

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 1_000,
      policy: denyAll,
      handled,
      onAnswered: (decision) => {
        persisted.push(decision.requestID);
      },
    });

    assert.equal(result.permissionsAnswered, 1);
    assert.deepEqual(persisted, ["perm-1"]);
    assert.equal(calls.replies[0]?.decision, "reject");
  });

  void it("never answers an id restored from a previous wait", async () => {
    const { client, calls } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "done")]],
      permissions: [{ id: "perm-1", action: "shell", resources: ["npm test"] }],
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 1_000,
      policy: allowAll,
      handled: new Set(["perm-1"]),
    });

    assert.equal(result.permissionsAnswered, 0);
    assert.equal(calls.replies.length, 0);
  });

  void it("returns timeout, not an error, when the turn does not end", async () => {
    const { client } = fakeClient({
      transcripts: [[user("u1", "go"), assistant("a1", "still writing", "")]],
      tokenSeq: [10, 20],
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 60,
      policy: allowAll,
    });

    assert.equal(result.status, "timeout");
    assert.equal(result.progress, true, "token growth counts as progress");
  });

  void it("returns aborted when the signal fires during the wait", async () => {
    const { client } = fakeClient({
      transcripts: [[user("u1", "go")]],
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 5_000,
      signal: controller.signal,
      policy: allowAll,
    });

    assert.equal(result.status, "aborted");
  });

  void it("reports a vanished session as lost after a burst of list errors", async () => {
    const { client } = fakeClient({
      listError: "message list unavailable",
      getError: "session not found",
    });

    const result = await waitForSessionTurn(client, {
      sessionID: "ses-1",
      promptId: "u1",
      deadlineAt: Date.now() + 5_000,
      policy: allowAll,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.sessionLost, true);
    assert.match(result.error ?? "", /session not found/);
  });
});
