import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import type { PlanAgent } from "../../v2/planner.ts";
import { loadRegistry } from "../../v2/registry.ts";
import {
  assertStackRole,
  isStackRole,
  resolveStackAgents,
  stackPermissions,
  STACK_ROLES,
} from "../../v2/roles.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-roles-"));
  tempDirs.push(dir);
  return dir;
}

function agents(): PlanAgent[] {
  return STACK_ROLES.map((name) => ({ name }));
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("stack roles", () => {
  void it("defines exactly the five orchestration roles", () => {
    assert.deepEqual([...STACK_ROLES], [
      "architect",
      "planner",
      "reviewer",
      "implementer",
      "verifier",
    ]);
    assert.equal(isStackRole("reviewer"), true);
    assert.equal(isStackRole("worker"), false);
    assert.throws(() => assertStackRole("worker", "builder"), /unknown stack role/);
  });

  void it("resolves live agent ids case-insensitively without local copies", () => {
    const live = agents().map((agent) => ({ name: agent.name.toUpperCase() }));
    assert.deepEqual(resolveStackAgents(live), {
      architect: "ARCHITECT",
      planner: "PLANNER",
      reviewer: "REVIEWER",
      implementer: "IMPLEMENTER",
      verifier: "VERIFIER",
    });
  });

  void it("resolves an optional local executor with its live model", () => {
    const live = [...agents(), { name: "Implementer-Local", model: "bonsai/bonsai#xhigh" }];
    const resolved = resolveStackAgents(live);
    assert.equal(resolved.implementerLocal, "Implementer-Local");
    assert.equal(resolved.implementerLocalModel, "bonsai/bonsai#xhigh");
    assert.equal("implementerLocal" in resolveStackAgents(agents()), false);
  });

  void it("does not apply the five-role metadata check to the local executor", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".opencode", "agents", "implementer-local.md"),
      "---\nrole: worker\nmodel: bonsai/bonsai#xhigh\n---\n",
    );
    const resolved = resolveStackAgents(
      [...agents(), { name: "implementer-local" }],
      loadRegistry(dir),
    );
    assert.equal(resolved.implementerLocal, "implementer-local");
  });

  void it("fails before execution when a role is unavailable", () => {
    assert.throws(
      () => resolveStackAgents(agents().filter((agent) => agent.name !== "verifier")),
      /verifier.*not available/,
    );
  });

  void it("validates local role metadata when present", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".opencode", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".opencode", "agents", "reviewer.md"),
      "---\nrole: worker\n---\n",
    );

    assert.throws(
      () => resolveStackAgents(agents(), loadRegistry(dir)),
      /reviewer.*unknown stack role/,
    );
  });

  void it("keeps every non-implementation stack phase read-only", () => {
    for (const role of STACK_ROLES) {
      const permissions = stackPermissions(role);
      if (role === "implementer") {
        assert.equal(permissions, undefined);
        continue;
      }
      assert.ok(permissions?.some((rule) => rule.action === "edit" && rule.effect === "deny"));
      assert.ok(permissions?.some((rule) => rule.action === "shell" && rule.effect === "deny"));
      assert.ok(permissions?.some((rule) => rule.action === "subagent" && rule.effect === "deny"));
    }
  });
});
