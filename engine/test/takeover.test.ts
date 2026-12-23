import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Orchestrator } from "../src/orchestrator.ts";
import { Memory } from "../src/memory.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function setup(turns: any[], app = () => "Editor") {
  const prompts: string[] = [], sent: string[] = [];
  let shots = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => b += d); req.on("end", () => {
    const user = JSON.parse(b).messages[1].content; prompts.push(typeof user === "string" ? user : user[0].text);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[Math.min(prompts.length, turns.length) - 1]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desk: any = { call: async (t: string, a: any) => { if (t === "ui_elements") return JSON.stringify({ app: app(), elements: [{ role: "AXButton", name: "Private text", center: [1, 1], size: [5, 5] }] }); sent.push(t); await sleep(60); return "foreground: " + (a.name ?? ""); },
    callFull: async () => { shots++; return { text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [`QUJD${shots}`] }; } };
  const orch = new Orchestrator(desk, new Memory(":memory:"));
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" };
  return { orch, cfg, prompts, sent, shots: () => shots, close: () => srv.close() };
}
const keys = { actions: Array.from({ length: 10 }, () => ({ do: "key", keys: "a" })) };
const done = { done: true, seen: "result", summary: "ok" };
/** Wait until something was sent, past the grace period after a start. */
async function acting(t: Awaited<ReturnType<typeof setup>>, run: any) { run.startedAt -= 5000; for (let i = 0; i < 100 && !t.sent.length; i++) await sleep(10); }

test("touching the mouse pauses at once, sends nothing more, and Resume looks again", async () => {
  const t = await setup([keys, done]), run = t.orch.create("x");
  const finished = t.orch.runTask(run, t.cfg, false);
  await acting(t, run);
  t.orch.takeOver("move");
  assert.equal(run.state, "paused");
  await sleep(150);
  const sent = t.sent.length;
  await sleep(250);
  assert.ok(sent < 10); assert.equal(t.sent.length, sent, "no input while the user has control");
  assert.equal(t.prompts.length, 1, "and no model calls");
  t.orch.resume(run.id);
  await finished;
  t.close();
  assert.equal(run.state, "done");
  assert.match(t.prompts[1], /user used the computer for a while/);
});

test("a new instruction resumes a paused task; stop ends it", async () => {
  const t = await setup([keys, done]), run = t.orch.create("x");
  const finished = t.orch.runTask(run, t.cfg, false);
  await acting(t, run);
  t.orch.takeOver("key"); await sleep(120);
  assert.ok(t.orch.steer(run, "do it differently"));
  await finished;
  assert.match(t.prompts[1], /do it differently/);
  t.close();
  const u = await setup([keys]), other = u.orch.create("x"), ended = u.orch.runTask(other, u.cfg, false);
  await acting(u, other);
  u.orch.takeOver("click"); await sleep(120);
  u.orch.stop(other.id);
  await ended; u.close();
  assert.equal(other.state, "stopped");
});

test("reaching for the mic button does not stop the task, but taking control does", async () => {
  const t = await setup([keys, done]), run = t.orch.create("x"), finished = t.orch.runTask(run, t.cfg, false);
  await acting(t, run);
  assert.ok(t.orch.takeOver("move")); assert.equal(run.state, "paused");
  t.orch.reachedPanel(); // the click that muted it
  assert.notEqual(run.state, "paused");
  assert.equal(t.orch.takeOver("move"), false, "moving away again");
  await finished; t.close();
  assert.equal(run.state, "done");
  const u = await setup([keys]), other = u.orch.create("x"), ended = u.orch.runTask(other, u.cfg, false);
  await acting(u, other);
  u.orch.takeOver("move");
  assert.ok(u.orch.takeOver("click"), "clicked elsewhere: now the mic goes off too");
  u.orch.reachedPanel();
  assert.equal(other.state, "paused", "they have control, muting does not take it back");
  u.orch.stop(other.id);
  u.orch.reachedPanel();
  await ended; u.close();
  assert.equal(other.state, "stopped");
});

test("starting a task, or moving the mouse while it thinks, is not a takeover", async () => {
  const t = await setup([done]), run = t.orch.create("x");
  t.orch.takeOver("click"); assert.equal(run.state, "planning", "just started");
  run.startedAt -= 5000;
  t.orch.takeOver("move"); assert.equal(run.state, "planning");
  t.orch.takeOver("click"); assert.equal(run.state, "paused");
  t.close();
});

test("off-limits apps are not read, captured or controlled", async () => {
  let front = "Vault";
  const t = await setup([{ actions: [{ do: "key", keys: "a" }] }, { actions: [{ do: "open_app", name: "vault.app" }] }, { done: true, no_action: true, summary: "I can't use that app." }], () => front);
  t.orch.offLimits = () => ["Vault", ""];
  const run = t.orch.create("x");
  await t.orch.runTask(run, t.cfg, false);
  t.close();
  assert.deepEqual(t.sent, []); assert.equal(t.shots(), 0);
  assert.ok(t.prompts.every((p) => !p.includes("Private text")));
  assert.match(t.prompts[0], /off limits/);
  assert.equal(run.steps.filter((s) => s.state === "failed").length, 2);
});

test("the watcher reports people and double Esc, and ends with the engine", { skip: process.platform !== "darwin" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-watch-")), bin = path.join(dir, "input");
  fs.writeFileSync(bin, "#!/bin/sh\necho ready; echo click; echo stop; echo nonsense; cat >/dev/null; echo gone > \"$0.exit\"\n", { mode: 0o700 });
  process.env.OV_INPUT = bin;
  const { Takeover } = await import("../src/takeover.ts");
  const w = new Takeover(), got: string[] = [];
  w.on("human", (k) => got.push(k)); w.on("stop", () => got.push("stop"));
  w.start(); w.start();
  for (let i = 0; i < 100 && got.length < 2; i++) await sleep(20);
  w.stop();
  delete process.env.OV_INPUT;
  assert.deepEqual(got, ["click", "stop"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("New Task pauses a busy desktop even during the initial grace period", async () => {
  const t = await setup([keys, done]), run = t.orch.create("unfinished");
  const finished = t.orch.runTask(run, t.cfg, false);
  try {
    t.orch.pauseOthers();
    await sleep(100);
    assert.equal(run.state, "paused");
    assert.deepEqual(t.sent, []);
    assert.equal(t.prompts.length, 0);
    const saved = t.orch.memory.getRun(run.id);
    assert.equal(saved.outcome, "stopped");
    assert.equal(JSON.parse(saved.graph).messages[0].text, "unfinished");
    t.orch.steer(run, "instead, just answer");
    t.orch.stop(run.id);
    await finished;
    assert.equal(run.state, "stopped");
  } finally { t.close(); }
});
