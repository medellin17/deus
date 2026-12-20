/**
 * Focused rerun of T1: prove the model -> server -> handler path and that the
 * handler sees the conductor session id. Waits for the tool call AND a finished turn.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { OpenCode } from "@opencode/client";
import { connectClientMcp } from "@opencode/client/mcp";
import { Service } from "@opencode/client/service";

const outDir = new URL(".", import.meta.url).pathname;
const targetDir = "/tmp/opencode/conductor-spike";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (entry: unknown) => {
  console.log(JSON.stringify(entry));
  appendFileSync(join(outDir, "handler.jsonl"), JSON.stringify(entry) + "\n");
};

const endpoint = await Service.discover();
if (!endpoint) throw new Error("OpenCode service not found");
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });

try {
  const registration = JSON.parse(
    readFileSync(join(homedir(), ".local/state/opencode/service.json"), "utf8"),
  ) as { version?: string };
  log({ step: "versions", server: registration.version, client: "2.3.2 (@opencode/client in deus)" });
} catch (error) {
  log({ step: "versions", error: String(error) });
}

const models = (await client.model.list({ location: { directory: targetDir } })).data;
const chosen = models.find((m) => String(m.providerID) === "subq" && m.modelID === "subq-savant-1.4");
if (!chosen) throw new Error("subq/subq-savant-1.4 not found");
const model = { providerID: String(chosen.providerID), id: chosen.modelID, variant: "max" };

const calls: Array<Record<string, unknown>> = [];
let allowedSession: string | undefined;
const conn = connectClientMcp({
  url: endpoint.url,
  name: "spike",
  directory: targetDir,
  headers: Service.headers(endpoint),
  tools: [
    {
      name: "ping",
      description: "Spike tool. Returns pong and the calling session id.",
      inputSchema: { type: "object", properties: {} },
      handler: (args, ctx) => {
        const call = { tool: "ping", sessionID: ctx.sessionID, allowed: ctx.sessionID === allowedSession, args };
        calls.push(call);
        log({ step: "tool-call", ...call });
        return { content: [{ type: "text", text: `pong ${ctx.sessionID}` }] };
      },
    },
  ],
});
await sleep(1000);

const session = await client.session.create({ title: "spike t1", model, location: { directory: targetDir } });
allowedSession = session.id;
log({ step: "session", id: session.id, model });

await client.session.prompt({
  sessionID: session.id,
  text: "Вызови инструмент spike_ping без аргументов. Потом ответь одним словом DONE.",
});

const started = Date.now();
let last: { finish?: string; type?: string; text?: string } = {};
while (Date.now() - started < 240_000) {
  const data = (await client.message.list({ sessionID: session.id, order: "asc" })).data;
  const tail = data[data.length - 1] as
    | { type?: string; finish?: string; content?: Array<{ type: string; text?: string }> }
    | undefined;
  last = {
    type: tail?.type,
    finish: tail?.finish,
    text: (tail?.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n"),
  };
  const pinged = calls.some((c) => c.tool === "ping" && c.sessionID === session.id);
  if (pinged && (last.finish === "stop" || last.type === "idle")) break;
  await sleep(2000);
}
log({ step: "T1-result", calls, last });
await conn.close();
