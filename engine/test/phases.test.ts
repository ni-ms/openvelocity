import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Memory } from "../src/memory.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { PhaseClock } from "../src/phases.ts";
import { hedged } from "../src/providers.ts";

test("phases cover a round without gaps, merge by kind and keep their reasons", async () => {
  const seen: (string | undefined)[] = [];
  const clock = new PhaseClock((now) => seen.push(now?.kind)), t0 = performance.now();
  clock.next(); clock.start("look"); await sleep(20);
  clock.start("think"); clock.explain("Slow model."); clock.explain("Slow model."); await sleep(30);
  clock.next(); // superseded before a plan came back: its time stays with the next round
  clock.start("think"); await sleep(10);
  const phases = clock.give();
  clock.start("act"); await sleep(10); clock.start("act"); clock.start("load"); clock.start("act");
  clock.next();
  const total = performance.now() - t0;
  assert.deepEqual(phases.map((p) => p.kind), ["look", "think", "act", "load"]);
  assert.equal(phases[1].why, "Slow model.");
  assert.ok(phases[1].ms >= 38);
  assert.ok(Math.abs(phases.reduce((sum, p) => sum + p.ms, 0) - total) < 8);
  clock.start("look"); assert.equal(phases.length, 4, "a new round has its own phases");
  clock.stop();
  assert.deepEqual(seen, ["look", "think", "think", "think", "act", "load", "act", "look", undefined]);
});

test("a slow model is reported while it is still thinking", async () => {
  let told = false;
  const answer = await hedged(async () => { await sleep(40); return "ok"; }, 10, new AbortController().signal, () => { told = true; });
  assert.equal(answer, "ok"); assert.ok(told);
  told = false;
  await hedged(async () => "fast", 1000, new AbortController().signal, () => { told = true; });
  assert.ok(!told);
});

test("each round of a task records where its time went, and what it is doing meanwhile", async () => {
  let n = 0;
  const desk: any = { call: async (name: string) => name === "ui_elements" ? JSON.stringify({ app: "Editor", elements: [{ role: "AXButton", name: `Button ${n++}`, center: [1, 1], size: [9, 9] }] }) : "ok", callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desk, new Memory(":memory:")), run = orch.create("press it");
  const doing = new Set<string>();
  orch.on("run", (r) => { if (r.now) doing.add(r.now.kind); });
  let calls = 0;
  const srv = http.createServer(async (req, res) => {
    for await (const _ of req);
    const reply = ++calls === 1 ? { actions: [{ do: "click", id: 1 }], confirm: "This sends it." } : { done: true, evidence: `Button ${n - 1}`, summary: "Pressed." };
    setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] })), 60);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  orch.on("run", (r) => { if (r.state === "review") setTimeout(() => orch.approve(r.id), 50); });
  try {
    await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
    const first = Object.fromEntries(run.thoughts![0].phases!.map((p) => [p.kind, p]));
    assert.ok(first.think.ms >= 55);
    assert.ok(first.you.ms >= 45 && /approval/.test(first.you.why!));
    assert.ok(first.act && first.load);
    for (const kind of ["look", "think", "you", "act", "load"]) assert.ok(doing.has(kind), kind);
    assert.equal(run.now, undefined);
    assert.ok(JSON.parse(orch.memory.getRun(run.id).graph).thoughts[0].phases.length >= 4, "kept with the saved task");
  } finally { srv.close(); }
});
