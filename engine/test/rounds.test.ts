import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator, repeated } from "../src/orchestrator.ts";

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
  orch.makeWay = async (on) => { ways.push(on ? "clear" : "back"); };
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
    : { done: true, evidence: /State \d+/.exec(p)![0], summary: "All slides are done." });
  assert.equal(task.state, "done", task.error);
  assert.deepEqual(ways.slice(0, 4), ["clear", "press_key", "click", "back"]);
  assert.equal(ways.filter((w) => w === "clear").length, 1, "keys alone do not need it");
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
