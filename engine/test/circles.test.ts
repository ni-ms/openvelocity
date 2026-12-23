import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { Circles } from "../src/circles.ts";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator, formatElements, instructions, plannerContext } from "../src/orchestrator.ts";

const names = (...list: string[]) => list.map((name, i) => ({ role: "AXButton", name, center: [10, 10 + i * 20], size: [50, 20] }));
const screen = (...list: string[]) => formatElements({ app: "Editor", elements: names(...list) }).state;
const verdicts = (steps: [ReturnType<typeof screen>, string][]) => { const c = new Circles(); return steps.map(([s, a]) => c.next(s, a)); };

test("going back and forth is noticed, ordinary repetition is not", () => {
  const a = screen("One", "Two", "Add"), b = screen("One", "Two", "Size");
  const loop = verdicts(Array.from({ length: 8 }, (_, i) => i % 2 ? [b, "Two"] : [a, "One"]));
  assert.deepEqual(loop, ["", "", "", "warn", "warn", "refuse", "refuse", "refuse"]);
  assert.ok(verdicts(Array.from({ length: 12 }, () => [a, "undo"])).every((v) => !v), "the same step several times, like undo");
  assert.ok(verdicts(Array.from({ length: 12 }, (_, i) => [screen("Next", `Title ${i}`), "Next"])).every((v) => !v), "paging");
  assert.ok(verdicts(Array.from({ length: 16 }, (_, i) => i % 2 ? [b, "Two"] : [a, `type ${i}`])).every((v) => v !== "refuse"), "new input each time");
  const clock = verdicts(Array.from({ length: 30 }, (_, i) => i % 2 ? [screen("One", "Two", "Size", `12:0${i}`), "Two"] : [screen("One", "Two", "Add", `12:0${i}`), "One"]));
  assert.equal(clock.at(-1), "refuse", "a clock on the screen does not hide it");
  assert.equal(clock.slice(0, 7).join(""), "");
});

async function play(plan: (n: number, prompt: string) => object, forgotten?: string[]) {
  let view = "A"; const prompts: string[] = []; let clicks = 0;
  const desk: any = {
    call: async (name: string) => {
      if (name === "ui_elements") return JSON.stringify({ app: "Editor", windowList: [], elements: view === "A" ? names("Layers", "Brush", "Size") : names("Layers", "Brush", "New layer") });
      if (name === "click") { view = view === "A" ? "B" : "A"; clicks++; }
      return "ok";
    }, callFull: async () => ({ text: "", images: [] }),
  };
  const srv = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    prompts.push(JSON.parse(b).messages[1].content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan(prompts.length, prompts.at(-1)!)) } }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const saved = { ...config }; Object.assign(config, { settleMs: 1, loadMs: 1, clickMs: 1 });
  const memory = new Memory(":memory:"), orch = new Orchestrator(desk, memory), run = orch.create("Paint a picture"); run.forgotten = forgotten;
  try { await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false); }
  finally { Object.assign(config, saved); srv.close(); }
  return { run, prompts, clicks, memory };
}
/** Opens whichever panel is not open, as the screen shows it. */
const flip = (_n: number, prompt: string) => { const first = /Button "Size"/.test(prompt.split("What your last actions changed")[0]); return { actions: [{ do: "click", id: first ? 1 : 2 }], expect: { visible: first ? "New layer" : "Size" } }; };

test("a task that only switches between two views is told, then stopped with the reason", async () => {
  const { run, prompts, clicks } = await play(flip);
  assert.equal(run.state, "failed");
  assert.match(run.error!, /back and forth between the same views/);
  assert.equal(clicks, 5);
  assert.ok(prompts.length <= 8, `${prompts.length} rounds`);
  assert.match(prompts[5], /You are going back and forth/);
});

test("what it noted stays with it, also after a restart", async () => {
  const { run, prompts, memory } = await play((n) => n === 1 ? { ...flip(1, "Button \"Size\""), found: ["There is one layer.", "There is one layer."] } : { done: true, evidence: "New layer", summary: "ok" });
  assert.equal(run.state, "done", run.error);
  assert.match(prompts[1], /What you noted:\n- There is one layer\.\n/);
  const again = new Orchestrator({} as any, memory).restore(memory.getRun(run.id))!;
  assert.match(plannerContext(again), /There is one layer/);
});

test("an unusable answer is quoted, so that the cause can be seen", async () => {
  const { run } = await play(() => ({ note: "Out of paper" }));
  assert.match(run.error!, /did not return a usable plan.*Out of paper/);
});

test("both kinds of instructions explain notes, and a note the user removed stays out", async () => {
  for (const style of ["full", "short"] as const) assert.match(instructions(style).system, /"found":\["(\.\.\.|fact)"\]/);
  const memory = new Memory(":memory:"), orch = new Orchestrator({} as any, memory), run = orch.create("Compare both lists");
  run.found = ["The first list has nine rows."];
  run.memory = [{ id: "n1", text: "Use the second list.", t: 1 }];
  const context = plannerContext(run);
  assert.match(context, /Memory of this conversation:\n- Use the second list\.\n[\s\S]*What you noted:\n- The first list has nine rows\.\nDone so far:/);
  const { run: played } = await play((n) => n === 1
    ? { ...flip(1, "Button \"Size\""), found: ["  Keep   this. ", "Not this."] } : { done: true, evidence: "New layer", summary: "ok" }, ["Not this."]);
  assert.deepEqual(played.found, ["Keep this."]);
});
