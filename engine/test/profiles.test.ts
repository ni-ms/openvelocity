// What is learned about a model is used for that model only.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Memory } from "../src/memory.ts";
import { MEMORY_PROMPT } from "../src/notes.ts";
import { Orchestrator, SHORT_PROMPT, SYSTEM_PROMPT } from "../src/orchestrator.ts";
import { Profiles, learn, modelKey, type Profile, type Sample } from "../src/profiles.ts";

const fresh = (more: Partial<Profile> = {}): Profile => ({ choice: "auto", style: "full", full: [], short: [], ...more });
const steps = (ms: number, n = 6, slips = 0): Sample[] => Array.from({ length: n }, (_, i) => ({ ms, ...(i < slips ? { slip: true } : {}) }));
const SUBQ = { kind: "opencode" as const, model: "opencode-go/subq-savant-1.4-free" }, HAIKU = { kind: "claude-code" as const, model: "haiku" };

test("only SubQ Savant starts with short instructions", () => {
  const p = new Profiles(new Memory(":memory:"));
  assert.equal(p.style(SUBQ), "short");
  for (const other of [HAIKU, { ...HAIKU, model: "sonnet" }, { ...SUBQ, model: "opencode-go/glm-5.4" }, { kind: "codex" as const, model: "" }]) assert.equal(p.style(other), "full");
});

test("a slow model tries short instructions and keeps them only if they help", () => {
  assert.equal(learn(fresh(), "full", steps(3000, 20)).style, "full", "quick enough");
  assert.equal(learn(fresh(), "full", steps(30_000, 5)).style, "full", "too little to tell");
  const tried = learn(fresh(), "full", steps(20_000));
  assert.deepEqual([tried.style, tried.why, tried.before], ["short", "slow", 20_000]);
  const good = learn(tried, "short", steps(4000));
  assert.deepEqual([good.style, good.usualMs], ["short", 4000]);
  const slow = learn(tried, "short", steps(18_000));
  assert.deepEqual([slow.style, slow.why], ["full", "no-gain"]);
  assert.equal(learn(slow, "full", steps(40_000)).style, "full", "not tried over and over");
  assert.deepEqual([learn(tried, "short", steps(4000, 6, 3)).style, learn(tried, "short", steps(4000, 6, 3)).why], ["full", "worse"]);
  assert.equal(learn(fresh({ choice: "full" }), "full", steps(40_000)).style, "full", "the user decided");
});

test("a profile is kept, and belongs to one model", () => {
  const memory = new Memory(":memory:"), p = new Profiles(memory);
  assert.equal(p.learn({ ...HAIKU, baseUrl: "", apiKey: "" }, "full", steps(20_000)), true);
  const again = new Profiles(memory);
  assert.equal(again.style(HAIKU), "short");
  assert.equal(again.style({ ...HAIKU, model: "sonnet" }), "full");
  again.choose(HAIKU, "full");
  assert.equal(again.style(HAIKU), "full");
  assert.equal(again.view(HAIKU).choice, "full");
});

test("in a task: own instructions per model, slips are counted, and a rule from them reaches only that model", async (t) => {
  const seen: { model: string; system: string; user: string }[] = [], looks: string[] = [];
  let bad = 2;
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d));
    req.on("end", () => {
      const j = JSON.parse(b), [system, user] = j.messages.map((m: any) => m.content);
      if (system === MEMORY_PROMPT) looks.push(user); else seen.push({ model: j.model, system, user });
      const reply = system === MEMORY_PROMPT ? { conversation: [], model: ["Put every step into the actions list."] } : bad-- > 0 ? { say: "Hm" } : { done: true, answer: "Hi." };
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => { srv.close(); srv.closeAllConnections(); });
  const desktop: any = { call: async (n: string) => (n === "ui_elements" ? JSON.stringify({ app: "A", elements: [] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const memory = new Memory(":memory:"), orch = new Orchestrator(desktop, memory);
  orch.learns = () => true;
  const cfg = (model: string) => ({ kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model });
  orch.profiles.choose(cfg("a"), "short");
  const go = async (model: string) => { const run = orch.create("hello"); await orch.runTask(run, cfg(model), false); await (orch as any).reflecting.get(run.id); return run; };
  const first = await go("a");
  assert.match(looks[0], /Slips of the assistant in this request:\n- Its reply could not be used/);
  assert.deepEqual(first.remembered!.lasting, ["For a: Put every step into the actions list."]);
  assert.equal(orch.profiles.view(cfg("a")).slips, 1, "the second one was a careful retry, which is not compared");
  await go("a"); await go("b");
  const lastOf = (model: string) => seen.findLast((s) => s.model === model)!;
  assert.equal(lastOf("a").system, SHORT_PROMPT);
  assert.match(lastOf("a").user, /what helps:\n- Put every step into the actions list\.[\s\S]*Answer right away/);
  assert.equal(lastOf("b").system, SYSTEM_PROMPT);
  assert.doesNotMatch(lastOf("b").user, /what helps|Answer right away/);
  assert.deepEqual(memory.modelRules(modelKey(cfg("b"))), [], "a request without slips teaches no rule");
});
