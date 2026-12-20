import assert from "node:assert";
import { describe, it } from "node:test";

import { checkServiceVersion, installedClientVersion } from "../../v2/client.ts";

void describe("checkServiceVersion", () => {
  void it("accepts a newer service on the same major as the client", () => {
    const verdict = checkServiceVersion({ server: "2.6.6", client: "2.3.2" });
    assert.equal(verdict.level, "ok");
    assert.match(verdict.message, /2\.6\.6/);
    assert.match(verdict.message, /2\.3\.2/);
  });

  void it("rejects a major version mismatch with both versions in the message", () => {
    const verdict = checkServiceVersion({ server: "3.0.0", client: "2.3.2" });
    assert.equal(verdict.level, "error");
    assert.match(verdict.message, /3\.0\.0/);
    assert.match(verdict.message, /2\.3\.2/);
    assert.match(verdict.message, /major version mismatch/);
  });

  void it("rejects an incompatible health protocol even without versions", () => {
    const verdict = checkServiceVersion({ compatible: false });
    assert.equal(verdict.level, "error");
    assert.match(verdict.message, /incompatible/);
  });

  void it("rejects an incompatible health protocol even when majors match", () => {
    const verdict = checkServiceVersion({ server: "2.6.6", client: "2.3.2", compatible: false });
    assert.equal(verdict.level, "error");
    assert.match(verdict.message, /incompatible/);
  });

  void it("warns instead of failing when no version is known", () => {
    const verdict = checkServiceVersion({});
    assert.equal(verdict.level, "warn");
  });

  void it("warns instead of failing when only the server version is known", () => {
    const verdict = checkServiceVersion({ server: "2.6.6" });
    assert.equal(verdict.level, "warn");
    assert.match(verdict.message, /2\.6\.6/);
  });

  void it("warns instead of failing when a version cannot be parsed", () => {
    const verdict = checkServiceVersion({ server: "dev-build", client: "2.3.2" });
    assert.equal(verdict.level, "warn");
    assert.match(verdict.message, /dev-build/);
  });
});

void describe("installedClientVersion", () => {
  void it("reads a semver version from the installed package manifest", () => {
    // The exact version is pinned by package.json; the skew rule is major-based,
    // so the test only requires a readable version, not a specific one.
    assert.match(installedClientVersion() ?? "", /^\d+\.\d+\.\d+/);
  });
});
