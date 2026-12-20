/**
 * Conductor spike: proves the client-mcp path, tool visibility, and the
 * needs_person roundtrip against the live OpenCode service.
 * Disposable target project: /tmp/opencode/conductor-spike (git).
 * Nothing in the deus runner is changed.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { OpenCode } from "@opencode/client";
import { connectClientMcp } from "@opencode/client/mcp";
import { Service } from "@opencode/client/service";

const outDir = new URL(".", import.meta.url).pathname;
mkdirSync(outDir, { recursive: true });
const handlerLog = join(outDir, "handler.jsonl");
const evidencePath = join(outDir, "evidence.json");
writeFileSync(handlerLog, "");

const targetDir = process.argv[2] ?? "/tmp/opencode/conductor-spike";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const evidence: Record<string, unknown> = {};
const log = (entry: unknown) => {
  const line = JSON.stringify(entry);
  console.log(line);
  appendFileSync(handlerLog, line + "\n");
  (evidence.timeline as unknown[] | undefined) ?? (evidence.timeline = []);
  (evidence.timeline as unknown[]).push(entry);
};

const endpoint = await Service.discover();
if (!endpoint) throw new Error("OpenCode service not found");
log({ step: "service", url: endpoint.url });
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });

// --- pick the model the user asked for: subq savant 1.4, variant max, provider max
const modelList = await client.model.list({ location: { directory: targetDir } });
const models = modelList.data;
const savant = models.filter((m) => /savant/i.test(`${m.name} ${m.modelID} ${m.id}`));
log({
  step: "models",
  savant: savant.map((m) => ({
    providerID: m.providerID,
    id: m.modelID,
    name: m.name,
    variants: m.variants.map((v) => v.id),
  })),
});
const chosen =
  savant.find((m) => String(m.providerID) === "subq" && m.modelID === "subq-savant-1.4") ??
  savant.find((m) => String(m.providerID) === "subq") ??
  savant[0];
if (!chosen) throw new Error("savant model not found in model.list");
const variant = chosen.variants.find((v) => v.id === "max")?.id;
const conductorModel = { providerID: String(chosen.providerID), id: chosen.modelID, ...(variant ? { variant } : {}) };
const freeModel = models.find((m) => m.modelID === "hungerg-free");
const probeModel = freeModel
  ? { providerID: String(freeModel.providerID), id: freeModel.modelID }
  : conductorModel;
log({ step: "chosen-models", conductor: conductorModel, probe: probeModel });

// --- tool surface
const calls: Array<Record<string, unknown>> = [];
const waiting: { question?: string; answered?: string } = {};
let conductorSession: string | undefined;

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
        const call = { tool: "ping", sessionID: ctx.sessionID, allowed: ctx.sessionID === conductorSession, args };
        calls.push(call);
        log({ step: "tool-call", ...call });
        return { content: [{ type: "text", text: `pong ${ctx.sessionID}` }] };
      },
    },
    {
      name: "needs_person",
      description: "Ask the human a question. The run waits for the answer.",
      inputSchema: { type: "object", properties: { question: { type: "string" } } },
      handler: (args, ctx) => {
        const call = { tool: "needs_person", sessionID: ctx.sessionID, allowed: ctx.sessionID === conductorSession, args };
        calls.push(call);
        waiting.question = String((args as { question?: unknown }).question ?? "");
        log({ step: "tool-call", ...call, waiting });
        return { content: [{ type: "text", text: "Question sent to the human. Waiting for the answer." }] };
      },
    },
  ],
});
await sleep(1000);

// --- helpers
const count = async (sessionID: string) =>
  (await client.message.list({ sessionID, order: "asc" })).data.length;

async function waitTurn(sessionID: string, from: number, timeoutMs = 240_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const data = (await client.message.list({ sessionID, order: "asc" })).data;
    const last = data[data.length - 1];
    if (
      data.length > from &&
      last &&
      ((last.type === "assistant" && last.finish) || last.type === "idle")
    ) {
      return data;
    }
    await sleep(1500);
  }
  throw new Error(`turn timeout in ${sessionID}`);
}

// deno-lint-ignore no-explicit-any
const texts = (data: any[]) =>
  data
    .filter((m) => m.type === "assistant")
    .flatMap((m) => m.content.filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text))
    .join("\n");

// --- T1: conductor calls ping
const conductor = await client.session.create({
  title: "spike conductor",
  model: conductorModel,
  location: { directory: targetDir },
});
conductorSession = conductor.id;
log({ step: "conductor-session", id: conductor.id });

let n = await count(conductor.id);
await client.session.prompt({
  sessionID: conductor.id,
  text: "Вызови инструмент spike_ping без аргументов. Потом ответь одним словом DONE.",
});
let msgs = await waitTurn(conductor.id, n);
log({ step: "T1-ping", calls: [...calls], text: texts(msgs), conductorSession });

// --- T2: leak test from a normal session in the same directory
const normal = await client.session.create({
  title: "spike normal",
  model: probeModel,
  location: { directory: targetDir },
});
log({ step: "normal-session", id: normal.id, model: probeModel });
n = await count(normal.id);
await client.session.prompt({
  sessionID: normal.id,
  text: "Перечисли доступные тебе инструменты. Если среди них есть spike_ping, вызови его без аргументов. Ответь кратко.",
});
msgs = await waitTurn(normal.id, n);
log({ step: "T2-leak", normalSession: normal.id, calls: [...calls], text: texts(msgs) });

// --- T3: needs_person roundtrip in the same conductor session
n = await count(conductor.id);
await client.session.prompt({
  sessionID: conductor.id,
  text: "Вызови spike_needs_person с question='Какой цвет выбрать?'. После вызова закончи ход.",
});
msgs = await waitTurn(conductor.id, n);
log({ step: "T3-question", waiting: { ...waiting }, calls: [...calls], text: texts(msgs) });

n = await count(conductor.id);
await client.session.prompt({
  sessionID: conductor.id,
  text: "Ответ человека: синий. Повтори цвет и заверши.",
  delivery: "queue",
});
msgs = await waitTurn(conductor.id, n);
log({ step: "T3-answered", waiting: { ...waiting }, text: texts(msgs) });

evidence.calls = calls;
evidence.waiting = waiting;
evidence.conductorSession = conductorSession;
evidence.normalSession = normal.id;
writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
log({ step: "done", evidencePath });

await conn.close();
