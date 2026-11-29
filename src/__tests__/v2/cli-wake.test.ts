import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { openBoard } from "../../v2/board.ts";
import { openWake } from "../../v2/wake.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deus-cli-wake-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

void describe("wake status CLI", () => {
  void it("prints known cost plus pending and unknown batch counts", () => {
    const dir = tempDir();
    const board = openBoard(dir);
    const queue = openWake(dir);
    const ids: string[] = [];
    for (const key of ["known", "pending", "unknown"]) {
      queue.enqueue({
        dedupKey: key,
        teamId: "t",
        eventType: "task/review-ready",
        recipient: { sessionID: "ses-1" },
      });
      const claim = queue.claim({ coalesceMs: 0 });
      assert.ok(claim);
      const eventId = claim.events[0].wakeEventId;
      ids.push(eventId);
      queue.complete([eventId], claim.claimToken);
    }
    queue.close();
    board.close();

    const db = new Database(path.join(dir, ".deus", "board.db"));
    db.prepare(
      `UPDATE wake_batches SET cost_state = 'known', cost = 0.25, cost_error = NULL
        WHERE batch_id = (SELECT batch_id FROM wake_events WHERE wake_event_id = ?)`,
    ).run(ids[0]);
    db.prepare(
      `UPDATE wake_batches SET cost_state = 'pending', cost = NULL, cost_error = NULL
        WHERE batch_id = (SELECT batch_id FROM wake_events WHERE wake_event_id = ?)`,
    ).run(ids[1]);
    db.close();

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/v2/cli.ts", "--wake-status", "--cwd", dir],
      { cwd: repoRoot, encoding: "utf-8", timeout: 10_000 },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /totalcost=~\$0\.2500/);
    assert.match(result.stdout, /pending_cost_batches=1/);
    assert.match(result.stdout, /unknown_cost_batches=1/);
  });
});
