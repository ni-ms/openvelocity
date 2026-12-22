import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { Orchestrator, readTurn, type Run } from "../src/orchestrator.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
Object.assign(config, { settleMs: 1, loadMs: 1, clickMs: 1 });

/** A planner that answers by what it is asked, and a separate desktop for everyone who works. */
const open = new Set<() => void>();
test.afterEach(() => { for (const end of open) end(); open.clear(); }); // a failed test must not leave runs behind
async function setup(answer: (prompt: string, n: number) => object | Promise<object>, { parallel = 3, browser = "yes" } = {}) {
  const prompts: string[] = [], log: string[] = [], desks: any[] = [];
  const srv = http.createServer(async (req, res) => { let b = ""; for await (const c of req) b += c;
    const [system, user] = JSON.parse(b).messages.map((m: any) => m.content); prompts.push(user);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(await answer(/Helpers are working/.test(system) ? "ROUTE " + user : user, prompts.length)) } }] })); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desktop = (): any => {
    const me = desks.length + 1; let screen = 0, app = "Editor";
    const d = { stopped: false, stop() { d.stopped = true; },
      background: async (on: boolean, name = "", part = false) => { log.push(`${me} ${on ? "on" : "off"}${part ? " part" : ""}`); if (name) app = name; },
      call: async (t: string, a: any) => {
        if (t === "ui_elements") return JSON.stringify({ app, pid: 100 + me, window: me, frame: [0, 0, 9, 9], elements: [{ role: "AXButton", name: `State ${me}.${screen}`, center: [1, 1], size: [5, 5] }] });
        if (t === "background") return a.browser ? browser : "ok";
        log.push(`${me} ${t} ${a.keys ?? a.text ?? ""}`.trim()); await sleep(40); screen++; return "ok";
      }, callFull: async () => ({ text: "", images: [] }) };
    desks.push(d); return d;
  };
  const orch = new Orchestrator(desktop(), new Memory(":memory:"));
  orch.newDesktop = desktop; orch.background = () => true; orch.parallel = () => parallel;
  open.add(() => { for (const r of orch.runs.values()) orch.stop(r.id); srv.closeAllConnections(); srv.close(); });
  return { orch, prompts, log, desks, cfg: { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, close: () => srv.close() };
}
const finish = (p: string, summary: string) => ({ done: true, evidence: /State [\d.]+/.exec(p)![0], summary });
const isPart = (p: string, name: string) => p.includes("This is one part of a larger request") && new RegExp(`User: do ${name}`).test(p);
const two = { split: [{ title: "Alpha", task: "do alpha", app: "One" }, { title: "Beta", task: "do beta", app: "Two" }] };
const until = async (ok: () => unknown) => { for (let i = 0; i < 300 && !ok(); i++) await sleep(10); assert.ok(ok()); };
const helper = (orch: Orchestrator, title: string): Run => [...orch.runs.values()].find((r) => r.title === title)!;
/** Works for `rounds` rounds on a part, then finishes. */
const work = (p: string, key: string, rounds: number, result: string) => { const n = p.match(/Input sent/g)?.length ?? 0; return n < rounds ? { actions: [{ do: "key", keys: `${n}${key}` }] } : finish(p, result); };

test("independent parts run at the same time, each with its own desktop and cursor, and their results come back", async () => {
  const t = await setup((p) => isPart(p, "alpha") ? work(p, "a", 3, "alpha is 41") : isPart(p, "beta") ? work(p, "b", 3, "beta is 42") : /Part "Beta" is done/.test(p) ? { done: true, answer: "41 and 42" } : two);
  const names = new Map<string, any>(); t.orch.cursors.on("cursor", (c) => names.set(c.name, c));
  const run = t.orch.create("alpha and beta");
  await t.orch.runTask(run, t.cfg, false); t.close();
  assert.equal(run.state, "done", run.error);
  const keys = t.log.filter((l) => /press_key/.test(l)).map((l) => l.at(-1)).join("");
  assert.equal([...keys].sort().join(""), "aaabbb");
  assert.ok(!/^aaa|^bbb/.test(keys), `at the same time, not one after the other: ${keys}`);
  assert.match(t.prompts.at(-1)!, /Part "Alpha" is done in One\. Result: alpha is 41[\s\S]*Part "Beta" is done in Two\. Result: beta is 42/);
  assert.deepEqual(run.steps.map((s) => [s.label, s.state, s.detail]), [["Alpha", "done", "alpha is 41"], ["Beta", "done", "beta is 42"]]);
  assert.notEqual(names.get("Alpha").color, names.get("Beta").color);
  assert.deepEqual([names.get("Alpha").owner, names.get("Beta").owner], [run.id, run.id]);
  assert.deepEqual(t.desks.map((d) => d.stopped), [false, true, true], "helpers' connections are closed, the first one stays");
  assert.equal(t.log.filter((l) => / on/.test(l)).length, t.log.filter((l) => / off/.test(l)).length, "every window is given back");
});

test("splitting is offered only when it can work, and refused otherwise", async () => {
  const offered = async (change: (o: Orchestrator) => void, parallel = 3) => {
    const t = await setup((_p, n) => (n === 1 ? two : { done: true, answer: "did it myself" }), { parallel }); change(t.orch);
    const run = t.orch.create("x"); await t.orch.runTask(run, t.cfg, false); t.close();
    return [/"split"/.test(t.prompts[0]), t.orch.runs.size, run.state, /Not split/.test(t.prompts[1] ?? "")];
  };
  assert.deepEqual(await offered((o) => { o.background = () => false; }), [false, 1, "done", true], "on your screen there is one mouse");
  assert.deepEqual(await offered(() => {}, 1), [false, 1, "done", true], "turned off");
  const t = await setup((p) => p.includes("one part of a larger") ? { done: true, answer: "ok" } : /Part "/.test(p) ? { done: true, answer: "ok" } : two);
  await t.orch.runTask(t.orch.create("x"), t.cfg, false); t.close();
  assert.deepEqual(t.prompts.map((p) => /"split"/.test(p)), [true, false, false, true], "a helper gets no helpers");
  assert.throws(() => readTurn('{"split":[{"title":"no task"}]}'), /needs a "task"/);
});

test("what you say meanwhile reaches only the part it is about, and one part can be called off", async () => {
  let more = false;
  const t = await setup((p) => p.startsWith("ROUTE") ? { tell: [{ part: 2, text: "beta should be blue" }], stop: [1] }
    : isPart(p, "alpha") ? { actions: [{ do: "key", keys: "a" }] } : isPart(p, "beta") ? (/beta should be blue/.test(p) ? finish(p, "blue") : more ? finish(p, "red") : { actions: [{ do: "key", keys: "b" + (p.match(/Input sent/g)?.length ?? 0) }] })
    : /Part "Beta" is done/.test(p) ? { done: true, answer: "ok" } : two);
  const run = t.orch.create("alpha and beta"), ended = t.orch.runTask(run, t.cfg, false);
  await until(() => t.log.some((l) => /press_key b/.test(l)));
  t.orch.steer(run, "make beta blue and forget alpha");
  await ended; more = true; t.close();
  assert.equal(run.state, "done", run.error);
  assert.deepEqual(run.steps.map((s) => s.state), ["skipped", "done"]);
  assert.match(t.prompts.at(-1)!, /Result: blue/);
  assert.ok(!t.prompts.some((p) => isPart(p, "alpha") && /blue/.test(p)));
});

test("using one app pauses only the part in it; a question of one part holds up nothing else; stop ends all", async () => {
  const t = await setup((p) => isPart(p, "alpha") ? { actions: [{ do: "key", keys: "a" + (p.match(/Input sent/g)?.length ?? 0) }] } : isPart(p, "beta") ? { actions: [{ do: "key", keys: "return" }], confirm: "This sends it" } : two);
  const run = t.orch.create("alpha and beta"), ended = t.orch.runTask(run, t.cfg, false);
  await until(() => run.steps[1]?.state === "blocked");
  assert.equal(run.steps[1].detail, "This sends it");
  const alpha = helper(t.orch, "Alpha"), beta = helper(t.orch, "Beta");
  alpha.startedAt -= 5000; beta.startedAt -= 5000;
  const sent = () => t.log.filter((l) => /press_key a/.test(l)).length, before = sent();
  await until(() => sent() > before);
  assert.ok(!t.log.some((l) => /return/.test(l)), "nothing is sent without your OK");
  assert.equal(t.orch.takeOver("click", 999), false);
  assert.equal(t.orch.takeOver("click", 102), true);
  assert.deepEqual([alpha.state, beta.state, run.state], ["paused", "review", "running"]);
  t.orch.resume(alpha.id);
  await until(() => alpha.state !== "paused");
  t.orch.approve(beta.id);
  await until(() => t.log.some((l) => /return/.test(l)));
  t.orch.stop(run.id);
  await ended; t.close();
  assert.deepEqual([alpha.state, beta.state, run.state], ["stopped", "stopped", "stopped"]);
  for (const me of [1, 2, 3]) assert.match(t.log.findLast((l) => new RegExp(`^${me} (on|off)`).test(l))!, /off/, "every window is given back");
});

test("two parts in one app that has no second window take turns", async () => {
  const same = { split: two.split.map((p) => ({ ...p, app: "Notes" })) };
  const t = await setup((p) => isPart(p, "alpha") ? work(p, "a", 2, "x") : isPart(p, "beta") ? work(p, "b", 2, "y") : /Part "Beta" is done/.test(p) ? { done: true, answer: "ok" } : same, { browser: "no" });
  await t.orch.runTask(t.orch.create("x"), t.cfg, false); t.close();
  assert.equal(t.log.filter((l) => /press_key/.test(l)).map((l) => l.at(-1)).join(""), "aabb");
});

test("separate tasks go on beside each other in the background, up to the limit", async () => {
  const t = await setup((p) => ({ actions: [{ do: "key", keys: "k" + (p.match(/Input sent/g)?.length ?? 0) }] }), { parallel: 2 });
  const start = (name: string) => { t.orch.pauseOthers(); const run = t.orch.create(name); return { run, ended: t.orch.runTask(run, t.cfg, false) }; };
  const a = start("a"); await sleep(60);
  const b = start("b"); await sleep(60);
  assert.ok(![a, b].some((x) => x.run.state === "paused"));
  t.orch.pauseOthers(b.run.id, false); // only looking at another task
  assert.notEqual(a.run.state, "paused");
  const c = start("c"); await sleep(60);
  assert.deepEqual([a.run.state, b.run.state === "paused", c.run.state === "paused"], ["paused", false, false], "the oldest makes room");
  t.orch.background = () => false;
  t.orch.pauseOthers();
  assert.ok([a, b, c].every((x) => x.run.state === "paused"), "a task on your screen has it alone");
  for (const x of [a, b, c]) t.orch.stop(x.run.id);
  await Promise.all([a, b, c].map((x) => x.ended)); t.close();
});
