import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("planner retries unsupported variants once, retains the default and surfaces quota errors", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-provider-"));
  const bin = path.join(dir, "opencode");
  const prevHome = process.env.HOME, prevBin = process.env.OV_OPENCODE, prevEffort = process.env.OV_PLANNER_EFFORT;
  process.env.OV_PLANNER_EFFORT = "low";
  process.env.HOME = dir;
  process.env.OV_OPENCODE = bin;
  fs.writeFileSync(bin, `#!/usr/bin/env node
const http = require("node:http"), fs = require("node:fs");
const port = Number(process.argv.at(-1));
http.createServer(async (req, res) => {
  let data = "";
  for await (const part of req) data += part;
  fs.appendFileSync(process.env.HOME + "/calls", (req.method === "POST" ? "" : req.method + " ") + req.url + "\\n");
  if (req.url.startsWith("/api/event")) { res.writeHead(200, {"content-type":"text/event-stream"}); res.flushHeaders(); globalThis.feed = res; return; }
  if (req.url.includes("/wait") && globalThis.slow) { // still generating: only the stream has the answer
    for (const delta of ['{"a"', ':1}', ' and more']) globalThis.feed.write("data: " + JSON.stringify({type:"session.text.delta",data:{sessionID:req.url.split("/")[4],delta}}) + "\\n\\n");
    return;
  }
  if (req.url.startsWith("/api/websearch/provider")) return res.end(JSON.stringify({data: (globalThis.asked = (globalThis.asked ?? 0) + 1) > 1 ? [{id:"down"},{id:"up"}] : []}));
  if (req.url.startsWith("/api/websearch")) { const q = JSON.parse(data); return q.providerID === "down" ? res.writeHead(503).end("{}") : res.end(JSON.stringify({data:{providerID:"up",results:[{url:"https://example.org",title:"T",content:q.query}]}})); }
  if (req.url.startsWith("/api/model")) return res.end(JSON.stringify({data:[{providerID:"test",id:"model",name:"Test Model",variants:[{id:"max"},{id:"low"}],capabilities:{input:["text","image"]}},{providerID:"test",id:"plain",capabilities:{input:["text"]}}]}));
  if (req.method === "DELETE" || req.url.endsWith("/wait") || req.url.endsWith("/interrupt")) return res.writeHead(204).end();
  if (req.url.includes("/message") && globalThis.silent-- > 0) return res.end(JSON.stringify({data:[{type:"assistant",content:[]}]}));
  if (req.url.includes("/message")) return res.end(JSON.stringify({data:[{type:"idle"},{type:"assistant",content:[{type:"reasoning",text:"no"},{type:"text",text:"saw it"}]},{type:"user"}]}));
  const body = JSON.parse(data);
  if (body.files) { globalThis.slow = body.text.includes("slow"); if (body.text.includes("mute")) globalThis.silent = 9; else if (body.text.includes("silent")) globalThis.silent ??= 1; fs.writeFileSync(process.env.HOME + "/file", JSON.stringify(body.files)); return res.end("{}"); }
  if (body.model) return res.end(JSON.stringify({id: body.model.variant || "default"}));
  if (req.url.includes("/low/")) return res.writeHead(503).end(JSON.stringify({message:"Variant unavailable for test/model: low"}));
  if (body.prompt.includes("quota")) return res.writeHead(503).end(JSON.stringify({message:"Free usage limit reached"}));
  res.end(JSON.stringify({text:"ok"}));
}).listen(port,"127.0.0.1",()=>console.log("server password test\\nserver listening on localhost"));
`, { mode: 0o700 });
  const oc = await import("../src/opencode-server.ts");
  try {
    await oc.prepare("test/model");
    const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
    assert.equal(calls()[0], "/api/session");
    assert.ok(!calls().some(c => c.includes("generate")), "no generation on startup");
    for (let i = 0; i < 2; i++) assert.equal((await oc.generate("test/model", "ping")).text, "ok");
    assert.equal(calls().filter(s => s.includes("/low/")).length, 1);
    assert.deepEqual(await oc.modelInfo(["test/model", "test/plain"]), [{ id: "test/model", name: "Test Model", group: "test", levels: [{ id: "low", name: "Low" }, { id: "max", name: "Max" }] }, { id: "test/plain", name: "test/plain", group: "test" }]);
    // A screenshot reaches the model, and its session is deleted afterwards.
    assert.equal(await oc.acceptsImages("test/model"), true);
    assert.equal(await oc.acceptsImages("test/plain"), false);
    assert.equal((await oc.generate("test/model", "look", undefined, "low", "QUJD")).text, "saw it");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "file"), "utf8"))[0].uri, "data:image/png;base64,QUJD");
    for (let i = 0; i < 50 && !calls().at(-1)!.startsWith("DELETE"); i++) await new Promise(r => setTimeout(r, 50));
    assert.match(calls().at(-1)!, /^DELETE \/api\/session\//);
    // An empty reply is asked for once more, and only once.
    assert.equal((await oc.generate("test/model", "silent", undefined, "low", "QUJD")).text, "saw it");
    await assert.rejects(oc.generate("test/model", "mute", undefined, "low", "QUJD"), /no reply/);
    // Search goes straight to the service. One that is down is skipped, also the next time.
    const { webSearch } = await import("../src/research.ts");
    assert.deepEqual(await webSearch("cats"), [{ title: "T", url: "https://example.org", snippet: "cats" }]);
    const before = calls().length;
    await webSearch("dogs");
    assert.equal(calls().length, before + 1);
    // The answer is used while the model is still writing, and that session is stopped and deleted.
    const { firstObject } = await import("../src/providers.ts");
    const n = calls().length;
    assert.equal((await oc.generate("test/model", "slow", AbortSignal.timeout(5000), "low", "QUJD", firstObject)).text, '{"a":1}');
    for (let i = 0; i < 50 && !calls().at(-1)!.startsWith("DELETE"); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(calls().slice(n).some(c => c.endsWith("/interrupt")));
    assert.match(calls().at(-1)!, /^DELETE /);
    const { chat } = await import("../src/providers.ts");
    await assert.rejects(chat({kind:"opencode", model:"test/model", apiKey:"", baseUrl:""}, "quota", "test"), /Free usage limit reached/);
  } finally {
    oc.stop();
    if (prevEffort === undefined) delete process.env.OV_PLANNER_EFFORT; else process.env.OV_PLANNER_EFFORT = prevEffort;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevBin === undefined) delete process.env.OV_OPENCODE; else process.env.OV_OPENCODE = prevBin;
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
