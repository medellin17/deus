import assert from "node:assert";
import { describe, it } from "node:test";

import { Service } from "@opencode/client/service";

import { createOpenCodeClient } from "../../v2/client.ts";
import {
  RequestAbortedError,
  RequestTimeoutError,
  sleepWithDeadline,
  withRequestDeadline,
} from "../../v2/http.ts";

void describe("withRequestDeadline", () => {
  void it("does not call a pre-aborted client", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;

    await assert.rejects(
      withRequestDeadline(controller.signal, Date.now() + 1_000, 100, "session.get", async () => {
        calls++;
        return "unexpected";
      }),
      RequestAbortedError,
    );
    assert.equal(calls, 0);
  });

  void it("times out a client that ignores AbortSignal and exposes structured details", async () => {
    const started = Date.now();
    await assert.rejects(
      withRequestDeadline(undefined, Date.now() + 1_000, 20, "session.get", () =>
        new Promise<never>(() => undefined),
      ),
      (error: unknown) => {
        assert.ok(error instanceof RequestTimeoutError);
        assert.equal(error.operation, "session.get");
        assert.ok(error.elapsedMs >= 10);
        assert.equal(error.deadlineMs, 20);
        return true;
      },
    );
    assert.ok(Date.now() - started < 500);
  });

  void it("clamps a per-call timeout to the remaining absolute deadline", async () => {
    const started = Date.now();
    await assert.rejects(
      withRequestDeadline(undefined, started + 40, 5_000, "session.prompt", () =>
        new Promise<never>(() => undefined),
      ),
      (error: unknown) => {
        assert.ok(error instanceof RequestTimeoutError);
        assert.ok(error.deadlineMs <= 40);
        assert.ok(error.elapsedMs < 300);
        return true;
      },
    );
    assert.ok(Date.now() - started < 500);
  });

  void it("aborts a signal-aware call when the parent aborts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    let received: AbortSignal | undefined;

    await assert.rejects(
      withRequestDeadline(controller.signal, Date.now() + 1_000, 1_000, "session.get", (signal) => {
        received = signal;
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
            once: true,
          });
        });
      }),
      RequestAbortedError,
    );
    assert.equal(received?.aborted, true);
  });

  void it("handles a late rejection after the deadline wins", async () => {
    let rejectLate: ((error: Error) => void) | undefined;
    const pending = withRequestDeadline(undefined, Date.now() + 1_000, 5, "session.get", () =>
      new Promise<never>((_resolve, reject) => {
        rejectLate = reject;
      }),
    );

    await assert.rejects(pending, RequestTimeoutError);
    rejectLate?.(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  void it("removes the parent abort listener after a successful call", async () => {
    const controller = new AbortController();
    const add = controller.signal.addEventListener.bind(controller.signal);
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    let added = 0;
    let removed = 0;
    Object.defineProperty(controller.signal, "addEventListener", {
      value: (...args: Parameters<typeof add>) => {
        if (args[0] === "abort") added++;
        return add(...args);
      },
    });
    Object.defineProperty(controller.signal, "removeEventListener", {
      value: (...args: Parameters<typeof remove>) => {
        if (args[0] === "abort") removed++;
        return remove(...args);
      },
    });

    const value = await withRequestDeadline(
      controller.signal,
      Date.now() + 1_000,
      100,
      "session.get",
      async () => "ok",
    );
    assert.equal(value, "ok");
    assert.equal(added, 1);
    assert.equal(removed, 1);
  });
});

void describe("sleepWithDeadline", () => {
  void it("clamps sleep to the deadline", async () => {
    const started = Date.now();
    await sleepWithDeadline(5_000, undefined, started + 30, "poll");
    assert.ok(Date.now() - started < 300);
  });

  void it("stops immediately on abort", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const started = Date.now();
    await assert.rejects(
      sleepWithDeadline(5_000, controller.signal, Date.now() + 10_000, "poll"),
      RequestAbortedError,
    );
    assert.ok(Date.now() - started < 300);
  });
});

void describe("createOpenCodeClient service deadline", () => {
  void it("does not discover a service when already aborted", async () => {
    const originalDiscover = Service.discover;
    const originalEnsure = Service.ensure;
    let calls = 0;
    Service.discover = async () => {
      calls++;
      return undefined;
    };
    Service.ensure = async () => {
      calls++;
      throw new Error("ensure should not run");
    };

    try {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(createOpenCodeClient(controller.signal, 50), RequestAbortedError);
      assert.equal(calls, 0);
    } finally {
      Service.discover = originalDiscover;
      Service.ensure = originalEnsure;
    }
  });

  void it("bounds a silent discover call and never reaches ensure", async () => {
    const originalDiscover = Service.discover;
    const originalEnsure = Service.ensure;
    let ensureCalls = 0;
    Service.discover = () => new Promise<never>(() => undefined);
    Service.ensure = async () => {
      ensureCalls++;
      throw new Error("ensure should not run");
    };

    try {
      await assert.rejects(
        createOpenCodeClient(undefined, 20),
        (error: unknown) => {
          assert.ok(error instanceof RequestTimeoutError);
          assert.equal(error.operation, "service.discover");
          return true;
        },
      );
      assert.equal(ensureCalls, 0);
    } finally {
      Service.discover = originalDiscover;
      Service.ensure = originalEnsure;
    }
  });
});
