import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Feed } from "../src/feed.ts";
import { log, setLogging } from "../src/log.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator } from "../src/orchestrator.ts";

class Socket extends EventEmitter { got: any[] = []; send(text: string) { this.got.push(JSON.parse(text)); } }

test("windows get only what they use, and bursts arrive together with the latest state", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const feed = new Feed(), panel = new Socket(), overlay = new Socket(), all = new Socket();
  feed.add(panel as any, ["run", "selection"]); feed.add(overlay as any, ["run-state", "cursor"]); feed.add(all as any, []);
  const run = new Orchestrator({} as any, new Memory(":memory:")).create("goal");
  run.history.push("private planner note");
  feed.runChanged(run); // the first change is immediate
  assert.equal(panel.got.length, 1);
  assert.equal(panel.got[0].run.history, undefined);
  assert.deepEqual(overlay.got, [{ type: "run-state", run: { id: run.id, state: run.state } }]);
  for (const state of ["running", "review", "done"] as const) { run.state = state; feed.runChanged(run); }
  assert.equal(panel.got.length, 1);
  t.mock.timers.tick(60);
  assert.deepEqual(panel.got.slice(1).map(m => m.run.state), ["done"]);
  run.state = "failed"; feed.runChanged(run); feed.flush(); // a pending change goes out before what refers to it
  feed.send({ type: "selection", id: run.id } as any);
  assert.deepEqual(panel.got.slice(-2).map(m => m.type), ["run", "selection"]);
  t.mock.timers.tick(1000);
  assert.equal(panel.got.length, 4);
  assert.deepEqual(new Set(all.got.map(m => m.type)), new Set(["run", "run-state", "selection"]));
  overlay.emit("close"); feed.send({ type: "cursor" });
  assert.ok(!overlay.got.some(m => m.type === "cursor"));
});

test("a request to a window waits for its answer, but not for a window that is gone or silent", async () => {
  const feed = new Feed(), panel = new Socket(), overlay = new Socket();
  assert.equal(await feed.ask({ type: "make-way", on: true }), false);
  feed.add(overlay as any, ["cursor"]); feed.add(panel as any, ["run", "make-way"]);
  const asked = feed.ask({ type: "make-way", on: true }, 1000);
  assert.deepEqual(panel.got, [{ type: "make-way", on: true, ack: 1 }]);
  assert.equal(overlay.got.length, 0);
  panel.emit("message", "nonsense"); panel.emit("message", JSON.stringify({ ack: 1 }));
  assert.equal(await asked, true);
  assert.equal(await feed.ask({ type: "make-way", on: false }, 10), false);
});

test("logging can be switched off and on again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-log-")), old = { ...process.env };
  const lines = () => fs.readdirSync(dir).flatMap(f => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n")).map(l => JSON.parse(l).event);
  try {
    process.env.OV_LOG_DIR = dir; delete process.env.OV_LOG;
    log("first"); setLogging(false); log("hidden"); setLogging(true); log("second");
    assert.deepEqual(lines(), ["first", "second"]);
  } finally { setLogging(true); process.env = old; fs.rmSync(dir, { recursive: true, force: true }); }
});
