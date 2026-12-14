import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  approvalPathFor,
  evaluateMissionGate,
  findLoadBearingBlockers,
  loadMissionContract,
  MAX_MISSION_BYTES,
  parseMissionBinding,
  parseMissionBytes,
  readApprovalFile,
  resolveMissionPath,
  writeApprovalFile,
  type MissionApproval,
  type MissionBinding,
  type MissionContract,
} from "../../v2/mission.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-mission-"));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function validMission(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "mission-2026-11-23-config-loader",
    title: "Перевести загрузчик конфигов на новый формат",
    goal: "После запуска проект читает config.v2.yaml; при отсутствии файла падает обратно на config.yaml с предупреждением.",
    non_goals: [
      "не менять публичный CLI",
      "не добавлять новых зависимостей",
      "не трогать инфраструктурные манифесты",
    ],
    invariants: [
      "существующие конфиги продолжают работать",
      "секреты не попадают в логи и артефакты",
      "npm test и npm run typecheck зелёные",
    ],
    acceptance: [
      { id: "A1", check: "npm test", evidence: "exit 0" },
      { id: "A2", check: "node scripts/check-config.mjs", evidence: "exit 0" },
      {
        id: "A3",
        check: "diff review",
        evidence: "нет изменений в публичном API",
        manual: true,
      },
    ],
    assumptions: [
      {
        id: "S1",
        text: "config.yaml — единственный формат в проде",
        status: "unverified",
        load_bearing: true,
        evidence: null,
      },
      {
        id: "S2",
        text: "Node 20+",
        status: "verified",
        load_bearing: false,
        evidence: "package.json engines",
      },
    ],
    budgets: {
      max_cost_usd: 2.5,
      max_hours: 8,
      max_attempts_per_task: 3,
      max_tasks: 12,
      max_waves: 3,
    },
    decision_rights: {
      human: ["goal", "non_goals", "acceptance", "budgets", "D3", "D4"],
      agent: ["architecture", "task_order", "implementation", "D1", "D2"],
    },
    deviation_policy: {
      D1: "continue_and_log",
      D2: "continue_and_log_and_recheck",
      D3: "checkpoint",
      D4: "stop",
    },
    checkpoints: [
      "after_recon",
      "after_options",
      "before_first_change",
      "milestone",
      "budget_50",
      "budget_80",
    ],
    protected_surfaces: [".git", ".deus", ".env*", "*.pem", "*.key", "package.json#dependencies"],
    workspace: { allow: ["src/**", "test/**", "scripts/**"], deny: ["infra/**", ".github/**"] },
    open_questions: ["Кто владелец config.v2.yaml и есть ли прод-пример?"],
  };
}

function parseObj(obj: unknown, source = "mission.json") {
  const bytes = Buffer.from(JSON.stringify(obj), "utf-8");
  return parseMissionBytes(bytes, source);
}

function expectFieldError(fn: () => unknown, field: string): void {
  assert.throws(
    fn,
    (e: unknown) =>
      e instanceof Error && e.message.includes(`"${field}"`),
    `expected error naming "${field}"`,
  );
}

const H = "a".repeat(64);
const HOLD = "b".repeat(64);
const HNEW = "c".repeat(64);
const HOTHER = "d".repeat(64);

function stubContract(): MissionContract {
  return parseObj(validMission()).contract;
}
function binding(contractVersion: number, hash: string, id = stubContract().id): MissionBinding {
  return { id, schemaVersion: 1, contractVersion, hash };
}
function approval(contractVersion: number, hash: string): MissionApproval {
  return { schemaVersion: 1, contractVersion, hash, approvedAt: "2026-12-14T00:00:00.000Z" };
}

void describe("mission fixture and hash", () => {
  void it("accepts the §5.3 fixture (schemaVersion:1, no approval field) and hashes exact bytes", () => {
    const bytes = Buffer.from(JSON.stringify(validMission(), null, 2), "utf-8");
    const { contract, hash } = parseMissionBytes(bytes, "mission.json");
    assert.equal(contract.schemaVersion, 1);
    assert.equal(contract.id, "mission-2026-11-23-config-loader");
    assert.equal(hash, sha256(bytes));
    assert.equal(hash.length, 64);
  });

  void it("hash does not change after an approval file is created beside the body, and loadMissionContract reads it", () => {
    const dir = tempDir();
    const file = path.join(dir, "mission.json");
    const bytes = Buffer.from(JSON.stringify(validMission(), null, 2), "utf-8");
    fs.writeFileSync(file, bytes);
    const before = loadMissionContract(file);
    writeApprovalFile(approvalPathFor(file), { contractVersion: 1, hash: before.hash });
    assert.ok(fs.existsSync(approvalPathFor(file)));
    const afterLoad = loadMissionContract(file);
    assert.equal(afterLoad.hash, before.hash);
    assert.equal(afterLoad.hash, sha256(bytes));
  });

  void it("reformatting the same data (different whitespace) gives a different hash", () => {
    const obj = validMission();
    const compact = Buffer.from(JSON.stringify(obj), "utf-8");
    const pretty = Buffer.from(JSON.stringify(obj, null, 2), "utf-8");
    assert.notEqual(parseMissionBytes(compact, "m").hash, parseMissionBytes(pretty, "m").hash);
  });

  void it("normalizes absent workspace.deny to [] and accepts empty non_goals / assumptions / no open_questions", () => {
    const obj = validMission();
    (obj.workspace as Record<string, unknown>) = { allow: ["src/**"] };
    obj.non_goals = [];
    obj.assumptions = [];
    delete obj.open_questions;
    const { contract } = parseObj(obj);
    assert.deepEqual(contract.workspace.deny, []);
    assert.deepEqual(contract.non_goals, []);
    assert.equal(contract.open_questions, undefined);
  });
});

void describe("mission strict validation (SPEC §8 / §4.1)", () => {
  void it("each missing required top-level field errors with its name", () => {
    const required = [
      "schemaVersion", "id", "title", "goal", "non_goals", "invariants",
      "acceptance", "assumptions", "budgets", "decision_rights",
      "deviation_policy", "checkpoints", "protected_surfaces", "workspace",
    ];
    for (const field of required) {
      const obj = validMission();
      delete obj[field];
      expectFieldError(() => parseObj(obj), field);
    }
  });

  void it("schemaVersion != 1, unknown top-level field, bad id, empty goal/title rejected with names", () => {
    const cases: Array<[string, (o: Record<string, any>) => void, string]> = [
      ["schemaVersion", (o) => { o.schemaVersion = 2; }, "schemaVersion"],
      ["unknown", (o) => { o.approval = { by: "x" }; }, "approval"],
      ["unknown2", (o) => { o.extra = 1; }, "extra"],
      ["id ../x", (o) => { o.id = "../x"; }, "id"],
      ["id .", (o) => { o.id = "."; }, "id"],
      ["id ..", (o) => { o.id = ".."; }, "id"],
      ["id a/b", (o) => { o.id = "a/b"; }, "id"],
      ["id -lead", (o) => { o.id = "-x"; }, "id"],
      ["id empty", (o) => { o.id = ""; }, "id"],
      ["goal empty", (o) => { o.goal = "  "; }, "goal"],
      ["title empty", (o) => { o.title = ""; }, "title"],
      ["invariants empty", (o) => { o.invariants = []; }, "invariants"],
      ["invariants blank item", (o) => { o.invariants = ["ok", " "]; }, "invariants[1]"],
      ["non_goals not array", (o) => { o.non_goals = "x"; }, "non_goals"],
    ];
    for (const [, mutate, field] of cases) {
      const obj = validMission() as Record<string, any>;
      mutate(obj);
      expectFieldError(() => parseObj(obj), field);
    }
  });

  void it("acceptance: empty, missing evidence, empty check, dup id, unknown key, manual:false rejected; manual:true and absent accepted", () => {
    const bad: Array<[(o: Record<string, any>) => void, string]> = [
      [(o) => { o.acceptance = []; }, "acceptance"],
      [(o) => { const a = o.acceptance[0]; delete a.evidence; }, "acceptance[0].evidence"],
      [(o) => { o.acceptance[0].check = ""; }, "acceptance[0].check"],
      [(o) => { o.acceptance[0].evidence = " "; }, "acceptance[0].evidence"],
      [(o) => { o.acceptance[1].id = o.acceptance[0].id; }, "acceptance[1].id"],
      [(o) => { o.acceptance[0].extra = 1; }, "acceptance[0].extra"],
      [(o) => { o.acceptance[0].manual = false; }, "acceptance[0].manual"],
      [(o) => { o.acceptance[0].manual = "yes"; }, "acceptance[0].manual"],
    ];
    for (const [mutate, field] of bad) {
      const obj = validMission() as Record<string, any>;
      mutate(obj);
      expectFieldError(() => parseObj(obj), field);
    }
    // manual:true present and absent both accepted
    assert.equal(parseObj(validMission()).contract.acceptance[2].manual, true);
    assert.equal(parseObj(validMission()).contract.acceptance[0].manual, undefined);
  });

  void it("fuzzy name check: manual:false error names acceptance[0].manual even as first item", () => {
    const obj = validMission() as Record<string, any>;
    obj.acceptance[0].manual = false;
    assert.throws(() => parseObj(obj), /acceptance\[0\]\.manual/);
  });

  void it("assumptions: bad status, dup id, verified without evidence, unknown key, non-boolean load_bearing rejected; unverified/risk evidence string|null ok", () => {
    const bad: Array<[(o: Record<string, any>) => void, string]> = [
      [(o) => { o.assumptions[0].status = "maybe"; }, "assumptions[0].status"],
      [(o) => { o.assumptions[1].id = o.assumptions[0].id; }, "assumptions[1].id"],
      [(o) => { o.assumptions[1].evidence = null; }, "assumptions[1].evidence"],
      [(o) => { o.assumptions[1].evidence = ""; }, "assumptions[1].evidence"],
      [(o) => { delete o.assumptions[1].evidence; }, "assumptions[1].evidence"],
      [(o) => { o.assumptions[0].extra = 1; }, "assumptions[0].extra"],
      [(o) => { o.assumptions[0].load_bearing = "yes"; }, "assumptions[0].load_bearing"],
      [(o) => { o.assumptions[0].evidence = 42; }, "assumptions[0].evidence"],
    ];
    for (const [mutate, field] of bad) {
      const obj = validMission() as Record<string, any>;
      mutate(obj);
      expectFieldError(() => parseObj(obj), field);
    }
    const ok = validMission() as Record<string, any>;
    ok.assumptions[0].status = "risk";
    ok.assumptions[0].evidence = "some note";
    assert.equal(parseObj(ok).contract.assumptions[0].status, "risk");
  });

  void it("budgets: all five required, finite >=0, counters integer >=1, unknown key rejected", () => {
    const bad: Array<[(o: Record<string, any>) => void, string]> = [
      [(o) => { delete o.budgets.max_hours; }, "budgets.max_hours"],
      [(o) => { o.budgets.extra = 1; }, "budgets.extra"],
      [(o) => { o.budgets.max_cost_usd = -1; }, "budgets.max_cost_usd"],
      [(o) => { o.budgets.max_attempts_per_task = 0; }, "budgets.max_attempts_per_task"],
      [(o) => { o.budgets.max_tasks = 1.5; }, "budgets.max_tasks"],
      [(o) => { o.budgets.max_waves = "3"; }, "budgets.max_waves"],
    ];
    for (const [mutate, field] of bad) {
      const obj = validMission() as Record<string, any>;
      mutate(obj);
      expectFieldError(() => parseObj(obj), field);
    }
  });

  void it("decision_rights / deviation_policy / checkpoints / protected_surfaces / workspace strictness", () => {
    const bad: Array<[(o: Record<string, any>) => void, string]> = [
      [(o) => { delete o.decision_rights.agent; }, "decision_rights.agent"],
      [(o) => { o.decision_rights.extra = []; }, "decision_rights.extra"],
      [(o) => { o.decision_rights.human = "goal"; }, "decision_rights.human"],
      [(o) => { o.deviation_policy.D1 = "stop"; }, "deviation_policy.D1"],
      [(o) => { delete o.deviation_policy.D4; }, "deviation_policy.D4"],
      [(o) => { o.deviation_policy.D5 = "stop"; }, "deviation_policy.D5"],
      [(o) => { o.checkpoints = []; }, "checkpoints"],
      [(o) => { o.checkpoints = ["milestone", "milestone"]; }, "checkpoints[1]"],
      [(o) => { o.checkpoints = ["nope"]; }, "checkpoints[0]"],
      [(o) => { o.protected_surfaces = []; }, "protected_surfaces"],
      [(o) => { o.protected_surfaces = ["ok", ""]; }, "protected_surfaces[1]"],
      [(o) => { delete o.workspace.allow; }, "workspace.allow"],
      [(o) => { o.workspace.allow = []; }, "workspace.allow"],
      [(o) => { o.workspace.extra = []; }, "workspace.extra"],
      [(o) => { o.open_questions = "x"; }, "open_questions"],
    ];
    for (const [mutate, field] of bad) {
      const obj = validMission() as Record<string, any>;
      mutate(obj);
      expectFieldError(() => parseObj(obj), field);
    }
  });
});

void describe("duplicate-key scanner", () => {
  function rawParse(text: string) {
    return parseMissionBytes(Buffer.from(text, "utf-8"), "mission.json");
  }
  function textOf(obj: unknown): string {
    return JSON.stringify(obj);
  }

  void it("duplicate top-level key rejected with key name", () => {
    const base = textOf(validMission());
    const dup = `{"id":"other",${base.slice(1)}`;
    assert.throws(() => rawParse(dup), /duplicate key "id"/);
  });

  void it("duplicate key inside budgets rejected", () => {
    const obj = validMission() as Record<string, any>;
    const budgets = obj.budgets;
    const budgetsText =
      `{"max_cost_usd":${budgets.max_cost_usd},"max_cost_usd":1,"max_hours":8,"max_attempts_per_task":3,"max_tasks":12,"max_waves":3}`;
    obj.budgets = "__BUDGETS__";
    const text = textOf(obj).replace('"__BUDGETS__"', budgetsText);
    assert.throws(() => rawParse(text), /duplicate key "max_cost_usd"/);
  });

  void it("duplicate key inside acceptance[0] rejected", () => {
    const obj = validMission() as Record<string, any>;
    obj.acceptance[0] = "__ACC0__";
    const text = textOf(obj).replace(
      '"__ACC0__"',
      '{"id":"A1","id":"A9","check":"npm test","evidence":"exit 0"}',
    );
    assert.throws(() => rawParse(text), /duplicate key "id"/);
  });

  void it("same key in neighbouring objects is allowed", () => {
    // acceptance items each have their own "id" key — already in fixture.
    assert.doesNotThrow(() => parseObj(validMission()));
  });

  void it(`"a" vs "\\u0061" is a duplicate (escape-decoded key)`, () => {
    const obj = validMission() as Record<string, any>;
    obj.budgets = "__B__";
    const text = textOf(obj).replace(
      '"__B__"',
      '{"a":1,"\\u0061":2,"max_cost_usd":1,"max_hours":1,"max_attempts_per_task":1,"max_tasks":1,"max_waves":1}',
    );
    assert.throws(() => rawParse(text), /duplicate key "a"/);
  });

  void it("escaped quotes/backslashes and fake \"id\": inside a string value are not a duplicate and not an error", () => {
    const obj = validMission() as Record<string, any>;
    obj.goal = 'text with fake "id": 123 and \\"escaped\\" and \\\\ backslash';
    const { contract } = parseObj(obj);
    assert.equal(contract.goal, obj.goal);
  });

  void it("key-like text inside a string value across objects does not trip the scanner", () => {
    const obj = validMission() as Record<string, any>;
    obj.non_goals = ['{"id":"x","id":"y"}'];
    assert.doesNotThrow(() => parseObj(obj));
  });

  void it("broken JSON gives an invalid-JSON (parse) error, not a scanner error", () => {
    assert.throws(() => rawParse('{"id": '), /invalid JSON/);
    assert.throws(() => rawParse('{"id":"unterminated'), /invalid JSON/);
  });

  void it("duplicate found before a broken place still gives the named duplicate error", () => {
    assert.throws(
      () => rawParse('{"id":"a","id":"b", BROKEN'),
      /duplicate key "id"/,
    );
  });
});

void describe("size limit", () => {
  void it("65537 bytes rejected by parseMissionBytes with limit and actual size named", () => {
    assert.equal(MAX_MISSION_BYTES, 65_536);
    const base = JSON.stringify(validMission());
    const padded = base + " ".repeat(65_537 - Buffer.byteLength(base));
    const bytes = Buffer.from(padded, "utf-8");
    assert.equal(bytes.length, 65_537);
    assert.throws(
      () => parseMissionBytes(bytes, "mission.json"),
      /65537.*65536|65536.*65537/,
    );
  });

  void it("exactly 65536 bytes accepted", () => {
    const base = JSON.stringify(validMission());
    const padded = base + " ".repeat(65_536 - Buffer.byteLength(base));
    const bytes = Buffer.from(padded, "utf-8");
    assert.equal(bytes.length, 65_536);
    assert.doesNotThrow(() => parseMissionBytes(bytes, "mission.json"));
  });

  void it("loadMissionContract rejects an oversized file by stat (error names size/limit) and names a missing path in full", () => {
    const dir = tempDir();
    const big = path.join(dir, "mission.json");
    fs.writeFileSync(big, " ".repeat(65_537));
    assert.throws(() => loadMissionContract(big), /65537/);

    const missing = path.join(dir, "no-such", "mission.json");
    assert.throws(
      () => loadMissionContract(missing),
      (e: unknown) => e instanceof Error && e.message.includes(missing),
    );
  });
});

void describe("approval file schema", () => {
  function writeRaw(dir: string, text: string): string {
    const file = path.join(dir, "mission.approval.json");
    fs.writeFileSync(file, text);
    return file;
  }
  const goodHash = "a".repeat(64);

  void it("writeApprovalFile writes schemaVersion 1 + ISO approvedAt and readApprovalFile round-trips it", () => {
    const dir = tempDir();
    const file = path.join(dir, "mission.approval.json");
    writeApprovalFile(file, { contractVersion: 2, hash: goodHash });
    const read = readApprovalFile(file);
    assert.equal(read?.schemaVersion, 1);
    assert.equal(read?.contractVersion, 2);
    assert.equal(read?.hash, goodHash);
    assert.ok(read && !Number.isNaN(new Date(read.approvedAt).getTime()));
    assert.equal(approvalPathFor(path.join(dir, "sub", "mission.json")), path.join(dir, "sub", "mission.approval.json"));
  });

  void it("every invalid approval variant reads as undefined", () => {
    const dir = tempDir();
    const variants: Array<[string, string]> = [
      ["contractVersion 0", JSON.stringify({ schemaVersion: 1, contractVersion: 0, hash: goodHash, approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["contractVersion 1.5", JSON.stringify({ schemaVersion: 1, contractVersion: 1.5, hash: goodHash, approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["schemaVersion 99", JSON.stringify({ schemaVersion: 99, contractVersion: 1, hash: goodHash, approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["non-hex hash", JSON.stringify({ schemaVersion: 1, contractVersion: 1, hash: "z".repeat(64), approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["uppercase hash", JSON.stringify({ schemaVersion: 1, contractVersion: 1, hash: "A".repeat(64), approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["extra field", JSON.stringify({ schemaVersion: 1, contractVersion: 1, hash: goodHash, approvedAt: "2026-01-01T00:00:00.000Z", by: "x" })],
      ["missing hash", JSON.stringify({ schemaVersion: 1, contractVersion: 1, approvedAt: "2026-01-01T00:00:00.000Z" })],
      ["garbage approvedAt", JSON.stringify({ schemaVersion: 1, contractVersion: 1, hash: goodHash, approvedAt: "not-a-date" })],
      ["duplicate key", `{"schemaVersion":1,"contractVersion":1,"contractVersion":2,"hash":"${goodHash}","approvedAt":"2026-01-01T00:00:00.000Z"}`],
      ["broken json", "{nope"],
    ];
    for (const [name, text] of variants) {
      assert.equal(readApprovalFile(writeRaw(dir, text)), undefined, name);
    }
    assert.equal(readApprovalFile(path.join(dir, "absent.json")), undefined, "missing file");
  });
});

void describe("binding schema (parseMissionBinding)", () => {
  const good = { id: "m1", schemaVersion: 1, contractVersion: 1, hash: H };

  void it("accepts a valid binding", () => {
    assert.deepEqual(parseMissionBinding({ ...good }, "run.json"), good);
  });

  void it("rejects bad variants with the field named (incl. safe-integer 2**53)", () => {
    const bad: Array<[unknown, string]> = [
      [{ ...good, id: "../x" }, "mission.id"],
      [{ ...good, id: ".." }, "mission.id"],
      [{ ...good, contractVersion: "5" }, "mission.contractVersion"],
      [{ ...good, contractVersion: -1 }, "mission.contractVersion"],
      [{ ...good, contractVersion: 1.5 }, "mission.contractVersion"],
      [{ ...good, contractVersion: 2 ** 53 }, "mission.contractVersion"],
      [{ ...good, schemaVersion: 99 }, "mission.schemaVersion"],
      [{ ...good, hash: "XYZ" }, "mission.hash"],
      [{ ...good, hash: "A".repeat(64) }, "mission.hash"],
      [{ ...good, extra: 1 }, "mission.extra"],
      [{ id: "m1", schemaVersion: 1, contractVersion: 1 }, "mission.hash"],
      ["a-string", "mission"],
    ];
    for (const [value, field] of bad) {
      expectFieldError(() => parseMissionBinding(value, "run.json"), field);
    }
  });
});

void describe("resolveMissionPath", () => {
  void it("CLI > config > canonical; relative resolves from projectDir, not process cwd; bad bindingId throws", () => {
    const proj = path.join(os.tmpdir(), "some-project");
    assert.equal(
      resolveMissionPath(proj, { cliPath: "m/cli.json", configMission: "m/cfg.json", bindingId: "m1" }),
      path.resolve(proj, "m/cli.json"),
    );
    assert.equal(
      resolveMissionPath(proj, { configMission: "m/cfg.json", bindingId: "m1" }),
      path.resolve(proj, "m/cfg.json"),
    );
    assert.equal(
      resolveMissionPath(proj, { cliPath: "/abs/mission.json" }),
      "/abs/mission.json",
    );
    assert.equal(
      resolveMissionPath(proj, { bindingId: "m1" }),
      path.join(proj, ".deus", "missions", "m1", "mission.json"),
    );
    for (const badId of ["../x", "..", ".", "a/b", "", "-x"]) {
      assert.throws(
        () => resolveMissionPath(proj, { bindingId: badId }),
        /bindingId/,
        badId,
      );
    }
    assert.throws(() => resolveMissionPath(proj, {}), /no mission path/);
  });
});

void describe("evaluateMissionGate", () => {
  const contract = stubContract();

  function gate(opts: {
    hash?: string;
    approval?: MissionApproval;
    binding?: MissionBinding;
    approve: boolean;
  }) {
    return evaluateMissionGate({
      contract,
      hash: opts.hash ?? H,
      approval: opts.approval,
      binding: opts.binding,
      approve: opts.approve,
    });
  }

  void it("without approve never writes: fresh run waits unapproved with a v0 binding and no writeApproval", () => {
    const r = gate({ approve: false });
    assert.deepEqual(r, {
      kind: "waiting",
      reason: "unapproved",
      binding: { id: contract.id, schemaVersion: 1, contractVersion: 0, hash: H },
    });
    assert.equal("writeApproval" in r, false);
  });

  void it("fresh run with flag => attached v1 + writeApproval v1", () => {
    const r = gate({ approve: true });
    assert.equal(r.kind, "attached");
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 1);
      assert.equal(r.binding.hash, H);
      assert.deepEqual(r.writeApproval, { contractVersion: 1, hash: H });
    }
  });

  void it("valid triple without flag => attached, no write; with flag (1a idempotent) => attached, no write", () => {
    const b = binding(2, H);
    const a = approval(2, H);
    const noFlag = gate({ approval: a, binding: b, approve: false });
    assert.equal(noFlag.kind, "attached");
    assert.equal(noFlag.kind === "attached" ? noFlag.writeApproval : "waiting", undefined);
    const flag = gate({ approval: a, binding: b, approve: true });
    assert.equal(flag.kind, "attached");
    if (flag.kind === "attached") {
      assert.equal(flag.binding.contractVersion, 2);
      assert.equal(flag.writeApproval, undefined);
    }
  });

  void it("changed byte: without flag waiting/mismatch without write; with flag version +1 (v1->v2)", () => {
    const b = binding(1, HOLD);
    const a = approval(1, HOLD);
    const noFlag = gate({ hash: HNEW, approval: a, binding: b, approve: false });
    assert.equal(noFlag.kind, "waiting");
    if (noFlag.kind === "waiting") assert.equal(noFlag.reason, "mismatch");
    assert.equal("writeApproval" in noFlag, false);
    const flag = gate({ hash: HNEW, approval: a, binding: b, approve: true });
    assert.equal(flag.kind, "attached");
    if (flag.kind === "attached") {
      assert.equal(flag.binding.contractVersion, 2);
      assert.equal(flag.binding.hash, HNEW);
      assert.deepEqual(flag.writeApproval, { contractVersion: 2, hash: HNEW });
    }
  });

  void it("R2-MAJ-1: copied-folder pair Va=Vb=2, Ha=Hnew, Hb=Hold — without flag waiting/mismatch with no write, with flag rule 3 => v3 rewrite, NOT adoption under v2", () => {
    const b = binding(2, HOLD);
    const a = approval(2, HNEW);
    const noFlag = gate({ hash: HNEW, approval: a, binding: b, approve: false });
    assert.equal(noFlag.kind, "waiting");
    if (noFlag.kind === "waiting") assert.equal(noFlag.reason, "mismatch");
    assert.equal("writeApproval" in noFlag, false);

    const flag = gate({ hash: HNEW, approval: a, binding: b, approve: true });
    assert.equal(flag.kind, "attached");
    if (flag.kind === "attached") {
      assert.equal(flag.binding.contractVersion, 3);
      assert.equal(flag.binding.hash, HNEW);
      assert.deepEqual(flag.writeApproval, { contractVersion: 3, hash: HNEW });
    }
  });

  void it("crash window 1b: Va=Vb+1, Ha=H, Hb!=H with flag => binding rises to Va, approval not rewritten; without flag waiting", () => {
    const b = binding(1, HOLD);
    const a = approval(2, HNEW);
    const noFlag = gate({ hash: HNEW, approval: a, binding: b, approve: false });
    assert.equal(noFlag.kind, "waiting");
    const flag = gate({ hash: HNEW, approval: a, binding: b, approve: true });
    assert.equal(flag.kind, "attached");
    if (flag.kind === "attached") {
      assert.equal(flag.binding.contractVersion, 2);
      assert.equal(flag.binding.hash, HNEW);
      assert.equal(flag.writeApproval, undefined);
    }
    // No binding at all + Va=1 is the same 1b shape (Vb=0).
    const freshFlag = gate({ hash: H, approval: approval(1, H), approve: true });
    assert.equal(freshFlag.kind, "attached");
    if (freshFlag.kind === "attached") {
      assert.equal(freshFlag.binding.contractVersion, 1);
      assert.equal(freshFlag.writeApproval, undefined);
    }
  });

  void it("forgeries/substitutions: Va<Vb same body => reissue Vb; Va>>Vb+1 same body => reissue Vb; foreign-folder approval at Vb=0 => v1 by rule 3; fractional version reads as absent approval (undefined) => reissue", () => {
    // Va < Vb, body matches binding -> rule 2 reissue at Vb, no downgrade.
    let r = gate({ approval: approval(1, H), binding: binding(3, H), approve: true });
    assert.equal(r.kind, "attached");
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 3);
      assert.deepEqual(r.writeApproval, { contractVersion: 3, hash: H });
    }
    // Va >> Vb+1, body matches binding -> rule 2 reissue at Vb.
    r = gate({ approval: approval(999, H), binding: binding(1, H), approve: true });
    if (r.kind === "attached") assert.equal(r.binding.contractVersion, 1);
    // Va >> Vb+1, body differs from binding -> rule 3, Va ignored.
    r = gate({ hash: HNEW, approval: approval(999, HNEW), binding: binding(1, HOLD), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 2);
      assert.deepEqual(r.writeApproval, { contractVersion: 2, hash: HNEW });
    }
    // Foreign folder approval at Vb=0 (no binding) -> v1 by rule 3, not Va.
    r = gate({ approval: approval(7, H), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 1);
      assert.deepEqual(r.writeApproval, { contractVersion: 1, hash: H });
    }
    // Fractional version: readApprovalFile makes it undefined, gate treats as absent.
    const dir = tempDir();
    const file = path.join(dir, "mission.approval.json");
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, contractVersion: 1.5, hash: H, approvedAt: "2026-01-01T00:00:00.000Z" }));
    const frac = readApprovalFile(file);
    assert.equal(frac, undefined);
    r = gate({ approval: frac, binding: binding(1, H), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 1);
      assert.deepEqual(r.writeApproval, { contractVersion: 1, hash: H });
    }
  });

  void it("deleted approval at v1: without flag waiting; with flag reissue v1 (rule 2)", () => {
    const b = binding(1, H);
    const noFlag = gate({ binding: b, approve: false });
    assert.equal(noFlag.kind, "waiting");
    if (noFlag.kind === "waiting") assert.equal(noFlag.reason, "unapproved");
    const flag = gate({ binding: b, approve: true });
    assert.equal(flag.kind, "attached");
    if (flag.kind === "attached") {
      assert.equal(flag.binding.contractVersion, 1);
      assert.deepEqual(flag.writeApproval, { contractVersion: 1, hash: H });
    }
  });

  void it("full table rows: Va=Vb+1 with Hb=H goes to rule 2 reissue; Va=Vb Ha!=H Hb=H rule 2; Hb!=H without 1b goes rule 3; v0 draft binding with flag goes to v1", () => {
    // Va=Vb+1, Ha=H, Hb=H -> rule 2 (reissue Vb), not adoption.
    let r = gate({ approval: approval(2, H), binding: binding(1, H), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 1);
      assert.deepEqual(r.writeApproval, { contractVersion: 1, hash: H });
    }
    // Va=Vb, Ha!=H, Hb=H -> rule 2.
    r = gate({ approval: approval(2, HOTHER), binding: binding(2, H), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 2);
      assert.deepEqual(r.writeApproval, { contractVersion: 2, hash: H });
    }
    // Va=Vb, Ha!=H, Hb!=H -> rule 3.
    r = gate({ hash: HNEW, approval: approval(2, HOTHER), binding: binding(2, HOLD), approve: true });
    if (r.kind === "attached") assert.equal(r.binding.contractVersion, 3);
    // Draft binding v0 (Hb=H) + flag, no approval -> rule 3 => v1.
    r = gate({ binding: binding(0, H), approve: true });
    if (r.kind === "attached") {
      assert.equal(r.binding.contractVersion, 1);
      assert.deepEqual(r.writeApproval, { contractVersion: 1, hash: H });
    }
    // Without flag every non-attached row waits and writes nothing — spot-check Va>>Vb.
    const w = gate({ approval: approval(999, H), binding: binding(1, H), approve: false });
    assert.equal(w.kind, "waiting");
    assert.equal("writeApproval" in w, false);
  });

  void it("binding for a different mission id is always mismatch, even with the flag", () => {
    const b = binding(1, H, "other-mission");
    const r = gate({ approval: approval(1, H), binding: b, approve: true });
    assert.equal(r.kind, "waiting");
    if (r.kind === "waiting") assert.equal(r.reason, "mismatch");
  });
});

void describe("findLoadBearingBlockers", () => {
  void it("catches only unverified + load_bearing (risk and verified do not block)", () => {
    const obj = validMission() as Record<string, any>;
    obj.assumptions = [
      { id: "B1", text: "t", status: "unverified", load_bearing: true, evidence: null },
      { id: "B2", text: "t", status: "risk", load_bearing: true, evidence: null },
      { id: "B3", text: "t", status: "unverified", load_bearing: false, evidence: null },
      { id: "B4", text: "t", status: "verified", load_bearing: true, evidence: "e" },
      { id: "B5", text: "t", status: "unverified", load_bearing: true, evidence: "note" },
    ];
    const { contract } = parseObj(obj);
    assert.deepEqual(findLoadBearingBlockers(contract), ["B1", "B5"]);
    // §5.3 fixture: S1 unverified+load_bearing blocks, S2 verified does not.
    assert.deepEqual(findLoadBearingBlockers(stubContract()), ["S1"]);
  });
});
