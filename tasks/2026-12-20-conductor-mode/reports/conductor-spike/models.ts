import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
const endpoint = await Service.discover();
if (!endpoint) throw new Error("no service");
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
for (const dir of ["/tmp/opencode/conductor-spike", "/mnt/disk-e/vibecoding"]) {
  const res = await client.model.list({ location: { directory: dir } });
  console.log("DIR", dir, "count", res.data.length);
  for (const m of res.data) console.log(m.providerID, m.modelID, JSON.stringify(m.name), m.variants.map(v=>v.id).join(","));
}
