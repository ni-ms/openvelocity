import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PNG } from "pngjs";
import { Orchestrator, plannerContext } from "../src/orchestrator.ts";
import { Memory } from "../src/memory.ts";
import { regionChanged, sampleScreen } from "../src/verification.ts";
import type { Desktop } from "../src/desktop.ts";

const view = (name: string, app = "Studio") => JSON.stringify({
  app, elements: [name, "Toolbar", "Options"].map((name, x) => ({ name, role: "Button", center: [x, 10] })),
});
const frame = (changed: boolean) => {
  const image = new PNG({width: 80, height: 80});
  image.data.fill(255);
  if (changed) image.data.fill(0, 0, 4*80*4);
  return { text: "logical screen 40x40 at origin -20,5", images: [PNG.sync.write(image).toString("base64")] };
};

// The planner, desktop and session database are all local fakes.
async function simulate(turns: unknown[], read: (index: number) => string, capture?: Desktop["callFull"]) {
  let i = 0, reads = 0;
  const inputs: { name: string; args: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    const reply = turns[i++] ?? { done: true, summary: "Unexpected completion" };
    res.end(JSON.stringify({choices: [{message: {content: JSON.stringify(reply)}}]}));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const memory = new Memory(":memory:");
  const desktop = {
    call: async (name: string, args: Record<string, unknown>) => {
      if (name === "ui_elements") return read(reads++);
      inputs.push({name, args});
      return name === "app" ? "running (window not verified): Orbit Studio" : "ok";
    },
    callFull: capture,
  } as Desktop;
  const orch = new Orchestrator(desktop, memory);
  const run = orch.create("Apply the requested change");
  try {
    await orch.runTask(run, {kind:"openai", model:"fake", baseUrl, apiKey:""}, false);
    const saved = memory.db.prepare("SELECT graph FROM runs WHERE id=?").get(run.id);
    return {run, reads, inputs, saved: String(saved?.graph)};
  } finally {
    server.close();
    memory.db.close();
  }
}

test("a delayed change is observed locally without resending input or consulting the planner again", async () => {
  const { run, reads, inputs } = await simulate([
    { actions: [{do:"click", id:1}], expect: {visible:"Ready"} },
    { done:true, summary:"Ready now" },
  ], i => view(i < 2 ? "Waiting" : "Ready"));
  assert.equal(run.state, "done");
  assert.ok(reads >= 3);
  assert.equal(run.modelCalls, 2);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].args.expect_app, "Studio");
  assert.equal(run.messages.at(-1)?.text, "Ready now");
});

test("skip an already satisfied input and keep a final reply even if the planner omits a summary", async () => {
  const {run, inputs} = await simulate([
    { actions:[{do:"key",keys:"return"}], expect:{visible:"Completed"} },
    { done:true, no_action:true },
  ], () => view("Completed"));
  assert.equal(inputs.length, 0);
  assert.match(run.thoughts![0].check!, /already satisfied/);
  assert.equal(run.messages.at(-1)?.role, "agent");
});

test("delays, labels and JSON key order cannot disguise repeated unverified inputs", async () => {
  const {run, inputs} = await simulate([
    { actions:[{do:"click",id:1, label:"Confirm"}], expect:{visible:"Completed"} },
    { actions:[{do:"wait",ms:1},{id:1,do:"click",label:"Try again"}] },
    { actions:[{id:1,do:"click",x:null}] },
    { actions:[{do:"click",id:1}] },
  ], () => view("Same"));
  assert.equal(run.state, "failed");
  assert.match(run.error!, /duplicate inputs/);
  assert.equal(inputs.length, 1);
});

test("changing apps is not proof that a target disappeared", async () => {
  const {run, inputs} = await simulate([
    { actions:[{do:"key",keys:"escape"}], expect:{absent:"Target"} },
    { actions:[{do:"wait",ms:1}], answer:"Premature" },
    { done:true, no_action:true, summary:"Premature" },
  ], i => i ? view("Different", "Other") : view("Target"));
  assert.equal(inputs.length, 1);
  assert.equal(run.state, "failed");
  assert.equal(run.messages.some(m => m.text === "Premature"), false);
});

test("app selection passes the resolved name to navigation and discards stale targets", async () => {
  const {run, inputs} = await simulate([
    { actions:[{do:"open_app",name:"Orbit"}, {do:"open_url",url:"http://localhost/"}, {do:"click",id:1}] },
    { done:true, evidence:"Destination", summary:"Reached the destination" },
  ], i => i ? view("Destination", "Orbit Studio") : view("Old"));
  assert.equal(run.state, "done");
  assert.deepEqual(inputs.map(x => x.name), ["app", "open_url"]);
  assert.equal(inputs[1].args.context_app, "Orbit Studio");
});

test("local visual checks use display scaling, exclude outside changes and keep PNGs out of history", async () => {
  let captures = 0;
  const capture: Desktop["callFull"] = async (_, args) => {
    assert.equal(args?.preserve_mapping, true);
    return frame(captures++ > 0);
  };
  const {run, saved} = await simulate([
    { actions:[{do:"click", id:1}], expect:{region:[-20,5,20,3]} },
    { done:true, summary:"Change observed" },
  ], () => view("Same"), capture);
  assert.equal(captures, 2);
  assert.equal(run.state, "done");
  assert.match(run.thoughts![0].check!, /Visible change/);
  assert.doesNotMatch(saved, /iVBORw0KGgo/);
  captures = 0;
  const desk = {callFull:capture} as Desktop;
  const before = await sampleScreen(desk), after = await sampleScreen(desk);
  assert.equal(regionChanged(before,after,[-20,10,10,10]), false);
  assert.throws(() => regionChanged(before, after, [15,8,10,10]), /outside/);
});

test("a failed capture permits a safe recovery using accessibility, without sending the skipped input", async () => {
  const {run, inputs} = await simulate([
    { actions:[{do:"click",id:1}], expect:{region:[0,0,10,10]} },
    { actions:[{do:"key",keys:"return"}], expect:{visible:"Ready"} },
    { done:true, summary:"Ready" },
  ], i => view(i < 2 ? "Waiting" : "Ready"), async () => {throw new Error("No screen access");});
  assert.equal(run.state, "done");
  assert.equal(run.steps[0].state,"skipped");
  assert.deepEqual(inputs.map(x => x.name),["press_key"]);
});

test("a capture without screen permission is reported, not treated as an unchanged screen", async () => {
  const text = "logical screen 40x40 at origin 0,0  WARNING Screen Recording permission is missing: app windows are not in this image.";
  await assert.rejects(sampleScreen({ callFull: async () => ({ text, images: ["x"] }) } as any), /permission is missing.*Allow it/);
});

test("every round sends a fresh screenshot, and a visual result counts only if the picture changed", async () => {
  const http = await import("node:http");
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  for (const changes of [true, false]) {
    const bodies: any[] = [], shots: any[] = [];
    // The check is useless (this app is already in front), but it must not block the click.
    const turns = [{ actions: [{ do: "click", x: 5, y: 5 }], expect: { app: "Canvas" } }, ...Array(3).fill({ done: true, seen: "a green square", summary: "It is green." })];
    let clicks = 0;
    const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => { bodies.push(JSON.parse(b)); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[bodies.length - 1]) } }] })); }); });
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
    const desk: any = {
      call: async (n: string) => { if (n === "click") clicks++; return n === "ui_elements" ? JSON.stringify({ app: "Canvas", focus: [7, 8], elements: [] }) : "ok"; },
      callFull: async (_n: string, a: any) => { shots.push(a); return { text: "[x] display 1 (a) - image 100x50 px - logical screen 200x100 at origin 0,0", images: [changes && clicks ? "QUZURVI=" : "QkVGT1JF"] }; },
    };
    const orch = new Orchestrator(desk, new Memory(":memory:"));
    const run = orch.create("make the square green");
    await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
    srv.close();
    assert.ok(bodies.every(b => b.messages[1].content[1].image_url.url.startsWith("data:image/png;base64,")), "image in every request");
    assert.match(bodies[0].messages[1].content[0].text, /Screenshot attached: the current screen, 100x50 pixels/);
    assert.deepEqual(shots[0].at, [7, 8]);
    assert.equal(clicks, 1);
    assert.equal(run.state, changes ? "done" : "failed");
    if (changes) assert.match(run.thoughts![0].check!, /Seen in the screenshot: a green square/);
  }
});

test("pointer paths are generic: exact unless smoothing is asked for, and need not leave a line", async () => {
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  const { Unconfirmed } = await import("../src/verification.ts");
  const run = async (action: any, mark: (i: number) => [number, number][]) => {
    const sent: any[] = [];
    const frame = () => { const image = new PNG({ width: 200, height: 200 }); image.data.fill(255);
      sent.forEach((_, i) => { for (const [x, y] of mark(i)) image.data.fill(0, 4 * (y * 200 + x), 4 * (y * 200 + x) + 3); });
      return { text: "logical screen 200x200 at origin 0,0", images: [PNG.sync.write(image).toString("base64")] }; };
    const desk: any = { call: async (_: string, a: any) => { sent.push(a.points); return "ok"; }, callFull: async () => frame() };
    const orch = new Orchestrator(desk, new Memory(":memory:"));
    const error = await orch.act({ do: "drag_path", box: [0, 0, 200, 200], ...action }, new Map(), orch.cursors.agent("r", "d", "n", "pointer")).then(() => undefined, (e) => e);
    return { sent, error };
  };
  // An object moved inside the covered area: no line along the path, still an effect.
  const moved = () => Array.from({ length: 900 }, (_, i): [number, number] => [130 + i % 30, 40 + Math.floor(i / 30)]);
  const bent = [[0, 0], [400, 100], [700, 400], [800, 800]];
  const exact = await run({ paths: [bent] }, moved);
  assert.equal(exact.error, undefined);
  assert.deepEqual(exact.sent[0], [[0, 0], [80, 20], [140, 80], [160, 160], [160, 160]], "angles are followed exactly");
  assert.ok((await run({ paths: [bent], smooth: true }, moved)).sent[0].length > 8, "curves only on request");
  // No visible effect: one gesture is left for the model to judge, a series stops after the first.
  const none = await run({ paths: [bent] }, () => []);
  assert.ok(none.error instanceof Unconfirmed);
  const series = await run({ paths: [bent, bent] }, () => []);
  assert.ok(!(series.error instanceof Unconfirmed)); assert.equal(series.sent.length, 1);
});

test("consecutive paths in one reply are all played, keeping each one's smoothing", async () => {
  const http = await import("node:http");
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  const box = [0, 0, 100, 100], bent = [[0, 0], [400, 100], [700, 400], [800, 800]];
  const turns = [{ actions: [{ do: "drag_path", box, paths: [bent] }, { do: "drag_path", box, paths: [bent], smooth: true }, { do: "drag_path", box: [100, 100, 100, 100], paths: [bent] }] }, { done: true, seen: "three marks", summary: "ok" }];
  let n = 0; const sent: any[] = [];
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[Math.min(n++, 1)]) } }] }))); });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  const desk: any = { call: async (t: string, a: any) => { if (t === "drag_path") sent.push(a.points); return t === "ui_elements" ? JSON.stringify({ app: "A", elements: [] }) : "ok"; },
    callFull: async () => { const image = new PNG({ width: 200, height: 200 }); image.data.fill(sent.length * 60); return { text: "image 200x200 px - logical screen 200x200 at origin 0,0", images: [PNG.sync.write(image).toString("base64")] }; } };
  const orch = new Orchestrator(desk, new Memory(":memory:"));
  await orch.runTask(orch.create("x"), { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
  srv.close();
  assert.equal(sent.length, 3);
  assert.ok(sent[1].length > sent[0].length, "only the second is smoothed");
  assert.deepEqual(sent[2][0], [100, 100]);
});

test("a false success is caught by the second opinion, and remaining doubt is reported", async () => {
  const http = await import("node:http");
  const { Orchestrator, CHECK_PROMPT } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  for (const fixed of [true, false]) {
    let checks = 0, clicks = 0, shots = 0; const prompts: string[] = [];
    const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => {
      const m = JSON.parse(b).messages, check = m[0].content === CHECK_PROMPT;
      if (check) checks++; else prompts.push(m[1].content[0].text);
      const reply = check ? (fixed && clicks > 1 ? { done: true } : { done: false, missing: "only a link is visible" })
        : clicks <= prompts.length / 2 && clicks < 2 && !(clicks === 1 && !checks) ? { actions: [{ do: "click", x: ++clicks, y: 1 }] } : { done: true, seen: "it is open", summary: "Opened." };
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] })); }); });
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
    const desk: any = { call: async (t: string) => t === "ui_elements" ? JSON.stringify({ app: "A", elements: [] }) : "ok",
      callFull: async () => ({ text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [`QUJD${shots++}`] }) };
    const orch = new Orchestrator(desk, new Memory(":memory:"));
    const run = orch.create("open it");
    await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
    srv.close();
    assert.equal(run.state, "done");
    assert.ok(prompts.some((p) => p.includes("only a link is visible")), "the agent is told what is missing");
    assert.equal(run.messages.some((m) => /couldn't fully confirm this: only a link/.test(m.text)), !fixed);
    assert.equal(checks, fixed ? 2 : 3);
  }
});

test("a redirect cancels a slow second opinion without waiting for the stale verdict", async () => {
  const { Orchestrator, CHECK_PROMPT } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  let shots = 0, checks = 0, plans = 0;
  const desk: any = { call: async (name: string) => name === "ui_elements" ? JSON.stringify({ app: "Editor", elements: [] }) : "ok",
    callFull: async () => ({ text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [`QUJD${shots++}`] }) };
  const orch = new Orchestrator(desk, new Memory(":memory:")), run = orch.create("edit the note");
  const srv = http.createServer(async (req, res) => {
    let body = ""; for await (const data of req) body += data;
    const m = JSON.parse(body).messages;
    if (m[0].content === CHECK_PROMPT) {
      checks++;
      orch.steer(run, "now just tell me the result");
      return; // intentionally never answer
    }
    const reply = ++plans === 1 ? { actions: [{ do: "key", keys: "a" }] }
      : { done: true, seen: "letter a", summary: m[1].content[0].text.includes("now just tell") ? "updated" : "stale" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  const timeout = setTimeout(() => orch.stop(run.id), 3000);
  try {
    await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
    assert.equal(checks, 1);
    assert.equal(run.summary, "updated");
    assert.equal(run.state, "done");
  } finally { clearTimeout(timeout); srv.closeAllConnections(); srv.close(); }
});

/** A desktop where `front` is what has the keyboard: input meant for another app is refused, like the real one does. */
async function messenger(plans: object[], { focus = (_n: string): string | void => {}, start = "Pager" } = {}) {
  const http = await import("node:http"), sent: string[] = [], prompts: string[] = [];
  const state = { front: start, behind: start }; // our own panel is never read: the app behind it is
  const orch = new Orchestrator({
    call: async (name: string, a: any) => {
      if (name === "ui_elements") {
        if (state.front !== "Own panel") state.behind = state.front;
        const chat = state.behind === "Pager";
        return JSON.stringify({ app: chat ? "\u200ePager" : state.behind, skippedSelf: state.front === "Own panel", windowList: [{ title: "\u200eChats", focused: true }],
          elements: [{ role: "AXTextArea", name: chat ? "\u200eCompose message" : "Search", center: [5, 5], size: [9, 9] }, ...(sent.includes("press_key") ? [{ role: "AXStaticText", name: "Sent", center: [9, 9], size: [9, 9] }] : [])] });
      }
      if (name === "app") {
        sent.push(`${a.action} ${a.name}`);
        if (a.action === "focus") { const error = focus(a.name); if (error) throw new Error(error); state.front = a.name.replace("\u200e", ""); }
        return `${a.action === "focus" ? "foreground" : "running (window not verified)"}: ${a.name}`;
      }
      if (a.expect_app && a.expect_app !== state.front) throw new Error(`refusing input: expected '${a.expect_app}' in the foreground, found '${state.front}'`);
      sent.push(name); return "ok";
    },
  } as any, new Memory(":memory:"));
  const server = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    prompts.push(JSON.parse(b).messages[1].content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plans[Math.min(prompts.length, plans.length) - 1]) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const run = orch.create("Tell Sam hello");
  orch.on("run", (r) => { if (r.state === "review") setTimeout(() => { state.front = "Own panel"; orch.approve(r.id); }, 5); }); // clicking Allow takes the keyboard
  try { await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "x", model: "m" }, false); } finally { server.close(); }
  return { run, sent, prompts };
}
const send = { actions: [{ do: "click", id: 1 }, { do: "type", text: "hello" }, { do: "key", keys: "return" }], confirm: "Send hello to Sam", expect: { visible: "Sent" } };

test("an approved message is sent although approving took the keyboard and the app's name has an invisible mark", async () => {
  const { run, sent, prompts } = await messenger([send, { done: true, evidence: "Sent", summary: "Sent." }]);
  assert.equal(run.state, "done", run.error);
  assert.deepEqual(sent, ["focus Pager", "click", "type_text", "press_key"], "once, after going back to the app");
  assert.match(prompts[0], /Front app: Pager\n[\s\S]*"Chats" \(focused\)[\s\S]*"Compose message"/);
});

test("a plan of which nothing was sent may be tried again, and gives up with the reason", async () => {
  let refusals = 1;
  const once = await messenger([send, send, { done: true, evidence: "Sent", summary: "Sent." }], { focus: () => refusals-- > 0 ? "Could not verify app state for Pager" : undefined });
  assert.equal(once.run.state, "done", once.run.error);
  assert.deepEqual(once.sent.filter((x) => !/^focus/.test(x)), ["click", "type_text", "press_key"]);
  const never = await messenger([send], { focus: () => "Could not verify app state for Pager" });
  assert.equal(never.run.state, "failed");
  assert.match(never.run.error!, /Could not send anything to Pager\. Could not verify app state/);
  assert.equal(never.prompts.length, 3);
});

test("after opening an app the next look waits until it is in front", async () => {
  const { sent, prompts } = await messenger([{ actions: [{ do: "open_app", name: "Pager" }] }, { done: true, evidence: "Compose message", summary: "Open." }], { start: "Browser" });
  assert.deepEqual(sent, ["open Pager", "focus Pager"]);
  assert.match(prompts[1], /Front app: Pager/);
});

test("a part that cannot be done is reported instead of being refused as unproven", async () => {
  const { run, prompts } = await messenger([{ actions: [{ do: "open_app", name: "Fox" }, { do: "key", keys: "cmd+t" }] }, { done: true, summary: "Closed the tabs.", undone: "Fox is not installed." }], { focus: () => "Could not verify app state for Fox" });
  assert.equal(run.state, "done", run.error);
  assert.equal(prompts.length, 2);
  assert.equal(run.messages.at(-1)!.text, "Closed the tabs. Not done: Fox is not installed.");
});

test("scrolling that moves nothing is pointed out and not repeated from a spot nearby", async () => {
  const scroll = (x: number) => ({ actions: [{ do: "scroll", direction: "down", x, y: 300 }] });
  const { run, sent, prompts } = await messenger([scroll(300), scroll(310), scroll(305), { done: true, summary: "Looked.", undone: "It is not in the list." }]);
  assert.equal(run.state, "done", run.error);
  assert.deepEqual(sent, ["scroll"]);
  assert.match(prompts[1], /Scrolling moved nothing/);
  assert.doesNotMatch(prompts.join(), /You did "Click/);
});

test("a comparison shown earlier can be referred to later", () => {
  const orch = new Orchestrator({} as any, new Memory(":memory:")), run = orch.create("Find top stocks");
  orch.say(run, "answer", "", { title: "Top stocks", columns: ["Gain"], rows: [{ label: "MP", values: ["12%"] }] });
  orch.steer(run, "Open the first one");
  assert.match(plannerContext(run), /You: \{"title":"Top stocks".*MP/);
});

test("long typed input still targets the front app and keeps tabs and returns as keystrokes", async () => {
  const text = "Monday\tTuesday\nReview notes\tPublish draft";
  const { run, inputs } = await simulate([
    { actions: [{ do: "type", text }], expect: { visible: "Ready" } },
    { done: true, summary: "Done" },
  ], i => view(i ? "Ready" : "Waiting"));
  assert.equal(run.state, "done");
  assert.deepEqual(inputs, [{ name: "type_text", args: { text, expect_app: "Studio", ...(process.platform === "darwin" ? { delay_ms: 2 } : {}) } }]);
});
