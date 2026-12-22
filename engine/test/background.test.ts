import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator } from "../src/orchestrator.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function setup(turns: any[], extra: object = {}) {
  const prompts: string[] = [], sent: any[] = [];
  let screen = 0, on = false;
  const srv = http.createServer(async (req, res) => { let b = ""; for await (const c of req) b += c; prompts.push(JSON.parse(b).messages[1].content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[Math.min(prompts.length, turns.length) - 1]) } }] })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desk: any = {
    background: async (v: boolean, app = "") => { on = v; sent.push([v ? "behind" : "front", app]); },
    call: async (t: string, a: any) => {
      if (t === "ui_elements") return JSON.stringify({ app: "Editor", pid: 77, window: 5, frame: [0, 0, 400, 300], ...(on ? { covers: [[100, 0, 300, 300]] } : {}), elements: [{ role: "AXButton", name: `State ${screen}`, center: [50, 50], size: [9, 9] }], ...extra });
      screen++; sent.push([t, a]); await sleep(30); return "ok";
    },
    callFull: async () => ({ text: "", images: [] }),
  };
  const orch = new Orchestrator(desk, new Memory(":memory:"));
  orch.makeWay = async (a) => { if (a) sent.push(["make way"]); };
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" };
  return { orch, cfg, prompts, sent, close: () => srv.close() };
}
Object.assign(config, { settleMs: 1, loadMs: 1, clickMs: 1 });

test("background work says so, keeps our window clickable, hides a covered cursor and puts everything back", async () => {
  const t = await setup([{ actions: [{ do: "click", x: 50, y: 60 }, { do: "click", x: 150, y: 60 }] }, { done: true, evidence: "State 2", summary: "ok" }]);
  t.orch.background = () => true;
  const desks: any[] = [], hidden: any[] = [];
  t.orch.on("desk", (_run, d) => desks.push(d));
  t.orch.cursors.on("cursor", (c) => { if (c.state === "working") hidden.push([c.x, c.hidden]); });
  const run = t.orch.create("x");
  await t.orch.runTask(run, t.cfg, false); t.close();
  assert.equal(run.state, "done", run.error);
  assert.deepEqual(t.sent.map((s) => s[0]), ["behind", "click", "click", "front"]);
  assert.match(t.prompts[0], /You work in the background/);
  assert.deepEqual(hidden, [[50, false], [150, true]]);
  assert.deepEqual([desks[0].window, desks[0].pid, desks[0].background, desks.at(-1)], [5, 77, true, null]);
  // The follow-up goes on in the same app, whatever is in front by then.
  assert.equal(run.app, "Editor");
});

test("in the background only the app being worked in pauses it", async () => {
  const t = await setup([{ actions: Array.from({ length: 8 }, () => ({ do: "key", keys: "a" })) }, { done: true, evidence: "State 1", summary: "ok" }]);
  t.orch.background = () => true;
  const run = t.orch.create("x"), finished = t.orch.runTask(run, t.cfg, false);
  run.startedAt -= 5000;
  for (let i = 0; i < 100 && t.sent.length < 2; i++) await sleep(10);
  assert.equal(t.orch.takeOver("move"), false);
  assert.equal(t.orch.takeOver("key", 12), false, "typing somewhere else");
  assert.equal(t.orch.takeOver("click", 77), true, "clicking in that app");
  assert.equal(run.state, "paused");
  await sleep(60);
  t.orch.resume(run.id); await finished; t.close();
  assert.equal(t.sent.filter((s) => s[0] === "behind").length, 2, "settles in again after a pause");
});

test("a stale picture is pointed out", async () => {
  const t = await setup([{ done: true, answer: "ok" }], { stale: true });
  t.orch.background = () => true;
  await t.orch.runTask(t.orch.create("x"), t.cfg, false); t.close();
  assert.match(t.prompts[0], /screenshot may be out of date/);
});

test("the live picture follows the window and stops with its helper", { skip: process.platform !== "darwin" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-pip-")), helper = path.join(dir, "live");
  fs.writeFileSync(helper, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => { for (const id of l.split(" ")) console.log(id + " picture-of-" + id + "/" + process.argv[2]); console.log("99 not-asked-for"); }).on("close", () => process.exit());`, { mode: 0o700 });
  process.env.OV_LIVE = helper;
  const { Pip } = await import("../src/pip.ts");
  const pip = new Pip(), frames: string[] = [];
  pip.on("frame", (id, image) => frames.push(`${id}=${image}`));
  const until = async (n: number) => { for (let i = 0; i < 100 && frames.length < n; i++) await sleep(20); };
  pip.follow([5]); pip.follow([5]);
  await until(1);
  pip.follow([5, 6]);
  await until(3);
  assert.deepEqual(frames.map((f) => f.split("=")[0]), ["5", "5", "6"], "each window once per change, and nothing else");
  assert.match(frames[2], /^6=picture-of-6\/\d+$/);
  pip.follow([6]);
  assert.deepEqual([...pip.last.keys()], [6]);
  pip.stop();
  assert.equal(pip.last.size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
