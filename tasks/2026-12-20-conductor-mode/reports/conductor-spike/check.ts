import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
const endpoint = await Service.discover();
const client = OpenCode.make({ baseUrl: endpoint!.url, headers: Service.headers(endpoint!) });
const res = await client.model.list({ location: { directory: "/tmp/opencode/conductor-spike" } });
const hits = res.data.filter((m) => /savant/i.test(`${m.name} ${m.modelID} ${m.id}`));
console.log("count", res.data.length, "hits", hits.length);
for (const m of hits) console.log(m.providerID, m.modelID, m.name, m.variants.map(v=>v.id).join(","));
