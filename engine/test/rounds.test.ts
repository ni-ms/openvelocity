import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator, repeated, reach, REVIEW_PROMPT, CHECK_PROMPT } from "../src/orchestrator.ts";

/** A planner that answers from a script, and a desktop that either reacts to input or does not. */
async function run(reply: (n: number, prompt: string) => object, reacts = true) {
  let screen = 0; const prompts: string[] = [], ways: string[] = [], sent: string[] = [];
  const desk: any = {
    call: async (name: string) => {
      if (name === "ui_elements") return JSON.stringify({ app: "Editor", elements: [{ role: "AXButton", name: `State ${screen}`, center: [1, 1], size: [9, 9] }] });
      if (reacts) screen++;
      sent.push(name); ways.push(name); return "ok";
    },
    callFull: async () => ({ text: "", images: [] }),
  };
  const orch = new Orchestrator(desk, new Memory(":memory:")), task = orch.create("make slides");
  orch.makeWay = async (area) => { ways.push(area ? `clear ${area}` : "back"); };
  const srv = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    prompts.push(JSON.parse(b).messages[1].content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply(prompts.length, prompts.at(-1)!)) } }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const saved = { ...config }; Object.assign(config, { settleMs: 1, loadMs: 1, clickMs: 1 });
  try { await orch.runTask(task, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false); }
  finally { Object.assign(config, saved); srv.close(); }
  return { task, prompts, ways, sent };
}

test("a long task that keeps moving is not cut off, and our windows let clicks through meanwhile", { timeout: 25_000 }, async () => {
  const { task, ways } = await run((n, p) => n <= 24 ? { actions: [{ do: "key", keys: `f${n % 12 + 1}` }, ...(n === 1 ? [{ do: "click", x: 5, y: 5 }] : [])] }
    : { done: true, evidence: /State \d+/.exec(p.split("Front app:")[1])![0], summary: "All slides are done." }); // the click before names what it was on then
  assert.equal(task.state, "done", task.error);
  assert.deepEqual(ways.slice(0, 4), ["press_key", "clear 5,5,5,5", "click", "back"], "only around the click itself");
  assert.equal(ways.filter((w) => /clear/.test(w)).length, 1, "keys do not need it");
});

test("closing something that keeps coming back is pointed out", { timeout: 25_000 }, async () => {
  const warned = /work around it/;
  const { task, prompts } = await run((n, p) => warned.test(p) ? { done: true, evidence: /State \d+/.exec(p)![0], summary: "Left it alone." }
    : { actions: [{ do: "click", x: 1160 + (n * 5) % 18, y: 772 }, { do: "key", keys: `f${n}` }] });
  assert.equal(task.state, "done", task.error);
  assert.equal(prompts.length, 4); // three tries, then the hint
  assert.equal(repeated([["Click 10,10"], [], ["Click 25,20"], ["Click 12,30"]]), "Click 12,30");
  assert.equal(repeated([["Click 10,10"], ["Click 200,10"], ["Click 400,10"]]), undefined);
  assert.equal(repeated([["Press Escape"], ["Press Escape"], ["Press Escape"], []]), undefined, "it already stopped trying");
});

test("a screen that never reacts ends the task with a clear reason", { timeout: 25_000 }, async () => {
  const { task, sent } = await run((n) => ({ actions: [{ do: "key", keys: `f${n}` }] }), false);
  assert.equal(task.state, "failed");
  assert.match(task.error!, /Nothing changed on screen in the last 8 rounds/);
  assert.equal(sent.length, config.stuckRounds);
});

/** Like run(), with screenshots: `screens` is what the picture shows, and the reviewer judges it. */
async function watched(plan: (n: number, prompt: string) => object, review: (shown: string) => object, slowPlan = 0) {
  let shown = "empty"; const plans: string[] = [], sent: string[] = [], reviews: string[] = [];
  const desk: any = {
    call: async (name: string, a: any) => {
      if (name === "ui_elements") return JSON.stringify({ app: "Editor", elements: [] });
      sent.push(name === "press_key" ? a.keys : name); if (name === "paste_text") shown = a.text; if (a.keys === "cmd+z") shown = "empty"; return "ok";
    },
    callFull: async () => ({ text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [Buffer.from(shown).toString("base64")] }),
  };
  const orch = new Orchestrator(desk, new Memory(":memory:")), task = orch.create("make slides");
  const srv = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const [system, user] = JSON.parse(b).messages, text = user.content[0].text ?? user.content;
    const answer = (o: object, ms = 0) => setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(o) } }] })), ms);
    if (system.content === REVIEW_PROMPT) { reviews.push(text); return answer(review(shown)); }
    if (system.content === CHECK_PROMPT) return answer({ done: true });
    plans.push(text); answer(plan(plans.length, text), slowPlan);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const saved = { ...config }; Object.assign(config, { settleMs: 1, loadMs: 1, clickMs: 1 });
  try { await orch.runTask(task, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false); }
  finally { Object.assign(config, saved); srv.closeAllConnections(); srv.close(); }
  return { task, plans, sent, reviews };
}
const oneSlide = (shown: string) => shown.includes("\n") ? { ok: false, problem: "Everything is on one slide." } : { ok: true };

test("a mess is noticed while the next step is planned, and put right instead of built on", { timeout: 25_000 }, async () => {
  const t0 = Date.now();
  const { task, plans, sent, reviews } = await watched((n, p) => n === 1 ? { actions: [{ do: "paste", text: "a\nb\nc" }] }
    : /Everything is on one slide/.test(p) && !sentUndo(p) ? { actions: [{ do: "key", keys: "cmd+z" }] }
    : /Press cmd\+z/.test(p) && !/Paste "a"/.test(p) ? { actions: [{ do: "paste", text: "a" }] }
    : /Paste "a"/.test(p) ? { done: true, seen: "a on the slide", summary: "Done." }
    : { actions: [{ do: "key", keys: "build-on-it" }] }, oneSlide, 400);
  assert.equal(task.state, "done", task.error);
  assert.deepEqual(sent, ["paste_text", "cmd+z", "paste_text"]);
  assert.ok(!sent.includes("build-on-it"));
  assert.match(task.thoughts![0].check!, /Went wrong: Everything is on one slide/);
  assert.match(reviews[0], /Latest actions: Paste 3 lines/);
  assert.equal(reviews.length, 2, "only after content was entered");
  assert.ok(plans.length >= 4 && Date.now() - t0 < 6000);
});
const sentUndo = (p: string) => /Input sent: Press cmd\+z/.test(p);

test("when it keeps going wrong it stops and asks", { timeout: 25_000 }, async () => {
  const { task, sent } = await watched((n) => ({ actions: [{ do: "paste", text: `x\n${n}` }] }), oneSlide);
  assert.equal(task.state, "asking");
  assert.match(task.messages.at(-1)!.text, /keeps going wrong.*Everything is on one slide/);
  assert.equal(sent.filter((s) => s === "paste_text").length, 3);
});

test("a warning attached to an action still asks first", { timeout: 25_000 }, async () => {
  const desk: any = { call: async (name: string) => { if (name === "click") throw new Error("clicked without asking"); return JSON.stringify({ app: "Shop", elements: [] }); }, callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desk, new Memory(":memory:")), task = orch.create("reorder it");
  const srv = http.createServer(async (req, res) => { for await (const _ of req); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ actions: [{ do: "click", x: 5, y: 5, confirm: "This buys it." }] }) } }] })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  orch.on("run", (r) => { if (r.state === "review") { assert.equal(r.steps[0].detail, "This buys it."); setTimeout(() => orch.stop(r.id), 5); } });
  await orch.runTask(task, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false); srv.close();
  assert.equal(task.state, "stopped");
});

test("the area an action uses the mouse in", () => {
  const byId = new Map([[1, { id: 1, role: "Button", name: "", value: "", x: 40, y: 50, w: 9, h: 9 }]]);
  assert.deepEqual(reach({ do: "click", id: 1 }, byId), [40, 50, 40, 50]);
  assert.deepEqual(reach({ do: "drag", from: [90, 10], to: [20, 30] }, byId), [20, 10, 90, 30]);
  assert.deepEqual(reach({ do: "drag_path", box: [10, 20, 30, 40], paths: [] }, byId), [10, 20, 40, 60]);
  assert.equal(reach({ do: "key", keys: "a" }, byId), null);
});
