import assert from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";

const httpModule = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../v2/http.ts"),
).href;
const clientModule = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../v2/client.ts"),
).href;

void describe("real OpenCode HTTP socket deadline", () => {
  void it("exits a subprocess and closes a server that accepts but never answers", async () => {
    const sockets = new Set<Socket>();
    let requests = 0;
    const server = http.createServer((_request, _response) => {
      requests++;
      // Deliberately never answer: this is a half-open HTTP operation.
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      import { OpenCode } from "@opencode/client";
      import { RequestTimeoutError, withRequestDeadline } from ${JSON.stringify(httpModule)};
      import { acquireProjectLock, projectLockPath } from ${JSON.stringify(
        pathToFileURL(
          path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../v2/lock.ts"),
        ).href,
      )};
      fs.mkdirSync("/tmp/opencode", { recursive: true });
      const projectDir = fs.mkdtempSync(path.join("/tmp/opencode", "deus-http-socket-"));
      const lock = acquireProjectLock(projectDir, "run-socket", "pipeline");
      const client = OpenCode.make({ baseUrl: process.env.DEUS_SOCKET_URL });
      const started = Date.now();
      let report;
      try {
        await withRequestDeadline(undefined, Date.now() + 1000, 100, "session.get(socket)", (signal) =>
          client.session.get({ sessionID: "silent" }, { signal })
        );
        report = { ok: false, error: "unexpected response" };
        process.exitCode = 2;
      } catch (error) {
        if (!(error instanceof RequestTimeoutError)) throw error;
        report = { ok: true, operation: error.operation, elapsedMs: Date.now() - started };
      } finally {
        lock.release();
      }
      report.lockExists = fs.existsSync(projectLockPath(projectDir));
      console.log(JSON.stringify(report));
      fs.rmSync(projectDir, { recursive: true, force: true });
    `;

    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
        env: { ...process.env, DEUS_SOCKET_URL: `http://127.0.0.1:${port}` },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const watchdog = setTimeout(() => child.kill("SIGKILL"), 3_000);
    const started = Date.now();
    const [code, signal] = await once(child, "close");
    clearTimeout(watchdog);
    const elapsedMs = Date.now() - started;

    try {
      assert.equal(code, 0, `child failed: ${signal ?? ""} ${stderr}`);
      assert.equal(signal, null);
      assert.ok(elapsedMs < 2_000, `child took ${elapsedMs}ms`);
      assert.ok(requests >= 1, "the real client never reached the silent server");
      const report = JSON.parse(stdout.trim()) as {
        ok: boolean;
        operation: string;
        elapsedMs: number;
        lockExists: boolean;
      };
      assert.equal(report.ok, true);
      assert.equal(report.operation, "session.get(socket)");
      assert.equal(report.lockExists, false, "the project lock was not released");

      const closedAt = Date.now() + 500;
      while (sockets.size > 0 && Date.now() < closedAt) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(sockets.size, 0, "the aborted HTTP socket is still open");
    } finally {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  void it("exits a subprocess when service discovery never answers", async () => {
    const script = `
      import { Service } from "@opencode/client/service";
      import { createOpenCodeClient } from ${JSON.stringify(clientModule)};
      import { RequestTimeoutError } from ${JSON.stringify(httpModule)};
      Service.discover = () => new Promise(() => {});
      const started = Date.now();
      try {
        await createOpenCodeClient(undefined, 50);
        console.log(JSON.stringify({ ok: false }));
        process.exitCode = 2;
      } catch (error) {
        if (!(error instanceof RequestTimeoutError)) throw error;
        console.log(JSON.stringify({ ok: true, operation: error.operation, elapsedMs: Date.now() - started }));
      }
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 2_000);
    const started = Date.now();
    const [code, signal] = await once(child, "close");
    clearTimeout(watchdog);

    assert.equal(code, 0, `child failed: ${signal ?? ""} ${stderr}`);
    assert.equal(signal, null);
    assert.ok(Date.now() - started < 1_000);
    const report = JSON.parse(stdout.trim()) as { ok: boolean; operation: string };
    assert.equal(report.ok, true);
    assert.equal(report.operation, "service.discover");
  });
});
