import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  checkCommandExecutables,
  confirmedExecutables,
  executablePresent,
  resolveCheckPreflight,
} from "../../v2/preflight.ts";
import type { GateResult } from "../../v2/types.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "deus-preflight-"));
}

function writeExecutable(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf-8");
  fs.chmodSync(file, 0o755);
}

void describe("checkCommandExecutables", () => {
  void it("preflight parses quoted and piped commands", () => {
    assert.deepEqual(checkCommandExecutables('node -e "a; b"'), ["node"]);
    assert.deepEqual(checkCommandExecutables("cat f | npm test"), ["cat", "npm"]);
    assert.deepEqual(checkCommandExecutables("npm run typecheck"), ["npm"]);
    assert.deepEqual(checkCommandExecutables("npm test && npm run typecheck"), ["npm"]);
  });

  void it("preflight resolves env and sudo wrappers", () => {
    assert.deepEqual(checkCommandExecutables("env FOO=1 npm test"), ["npm"]);
    assert.deepEqual(checkCommandExecutables("sudo npm test"), ["sudo", "npm"]);
    assert.deepEqual(checkCommandExecutables("timeout 5 npm test"), ["timeout", "npm"]);
    assert.deepEqual(checkCommandExecutables("CI=1 npm test"), ["npm"]);
  });

  void it("drops assignments, negation and builtins, and resolves every segment", () => {
    assert.deepEqual(checkCommandExecutables("! npm test"), ["npm"]);
    assert.deepEqual(checkCommandExecutables(": && node -e \"\""), ["node"]);
    assert.deepEqual(checkCommandExecutables("true && npm test; cd sub && node x.js"), [
      "npm",
      "node",
    ]);
    assert.deepEqual(checkCommandExecutables("command npm test"), ["npm"]);
  });

  void it("does not resolve commands inside substitutions (D11 blind spot)", () => {
    assert.deepEqual(checkCommandExecutables("echo $(missing-bin)"), ["echo"]);
    assert.deepEqual(checkCommandExecutables("echo `missing-bin`"), ["echo"]);
    assert.deepEqual(checkCommandExecutables("xargs missing-bin"), ["xargs"]);
    assert.deepEqual(checkCommandExecutables("find . -exec missing-bin {} +"), ["find"]);
  });

  void it("resolves sh -c forms by the shell itself", () => {
    assert.deepEqual(checkCommandExecutables('sh -c "npm test"'), ["sh"]);
    assert.deepEqual(checkCommandExecutables("bash -c 'npm test'"), ["bash"]);
  });
});

void describe("resolveCheckPreflight", () => {
  void it("preflight checks relative and home paths", () => {
    const dir = tempDir();
    try {
      writeExecutable(path.join(dir, "scripts", "present.sh"));
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "rel", command: "./scripts/present.sh" }],
          dir,
          new Set(),
        ),
        { ok: true },
      );
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "rel", command: "./scripts/absent.sh" }],
          dir,
          new Set(),
        ),
        { ok: false, missing: [{ executable: "./scripts/absent.sh", checks: ["rel"] }] },
      );

      const homeDir = path.join(
        os.homedir(),
        `.deus-preflight-home-${process.pid}-${Date.now()}`,
      );
      try {
        writeExecutable(path.join(homeDir, "bin", "tool"));
        const homeTool = `~/${path.basename(homeDir)}/bin/tool`;
        assert.equal(executablePresent(homeTool, dir), true);
        assert.deepEqual(
          resolveCheckPreflight([{ name: "home", command: homeTool }], dir, new Set()),
          { ok: true },
        );
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
      const goneTool = `~/${path.basename(homeDir)}/bin/tool`;
      assert.equal(executablePresent(goneTool, dir), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("reports a missing binary and honours confirmed executables", () => {
    const dir = tempDir();
    try {
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "typecheck", command: "deus-no-such-binary-xyz --run" }],
          dir,
          new Set(),
        ),
        {
          ok: false,
          missing: [{ executable: "deus-no-such-binary-xyz", checks: ["typecheck"] }],
        },
      );
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "typecheck", command: "npm run typecheck" }],
          dir,
          new Set(["npm"]),
        ),
        { ok: true },
      );
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "typecheck", command: "npm run typecheck" }],
          dir,
          new Set(),
        ),
        { ok: true },
      );
      // Shell form resolves by `sh`, not by the token inside the string.
      assert.deepEqual(
        resolveCheckPreflight(
          [{ name: "inner", command: 'sh -c "deus-no-such-binary-xyz"' }],
          dir,
          new Set(),
        ),
        { ok: true },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("confirmedExecutables only trusts passed gates", () => {
    const gate = (status: GateResult["status"]): GateResult => ({
      status,
      checks: [
        {
          name: "a",
          command: "npm test && node check.js",
          status: "passed",
          exitCode: 0,
          durationMs: 1,
          output: "",
        },
      ],
      durationMs: 1,
    });
    assert.deepEqual([...confirmedExecutables([gate("passed")])].sort(), ["node", "npm"]);
    assert.deepEqual([...confirmedExecutables([gate("failed"), undefined])], []);
    assert.equal(executablePresent("node", os.tmpdir()), true);
    assert.equal(executablePresent("deus-no-such-binary-xyz", os.tmpdir()), false);
  });
});
