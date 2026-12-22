import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPaths, fit } from "../src/draw.ts";
import { Memory } from "../src/memory.ts";
import { Cursors } from "../src/cursors.ts";
import { Live } from "../src/live.ts";

import http from "node:http";
import { PNG } from "pngjs";
import { matches, newContent, supportsEvidence } from "../src/verification.ts";

function fakeFrame(ink: boolean) {
  const png = new PNG({ width: 400, height: 400 });
  png.data.fill(255);
  if (ink) for (let y = 116; y <= 284; y++) {
    const d = Math.floor((y - 116)/2);
    for (const x of [200-d,200+d,y]) {
      const k = ((x === y ? 284 : y)*400+x)*4;
      png.data[k] = 0;
    }
  }
  return { text: "logical screen 400x400 at origin 0,0", images: [PNG.sync.write(png).toString("base64")] };
}
import { Orchestrator, plannerContext, formatElements, describe as describeAction } from "../src/orchestrator.ts";

/** A pretend screen that changes every time it is read, like a real app after an action. */
let __screen = 0;
const screen = (app = "TestApp") => JSON.stringify({ app, elements: [{ role: "AXStaticText", name: `screen ${__screen++}`, center: [1, 1], size: [5, 5] }] });

test("drawing: model polylines are scaled into the target box", () => {
  const d = fromPaths([[[0, 0], [1000, 0], [1000, 1000]], [[500, 0], [500, 1000]]]);
  assert.equal(d.lines.length, 3);
  const map = fit(d, { x: 10, y: 20, width: 600, height: 400 });
  for (const [a, b] of d.lines) for (const [x, y] of [map(a), map(b)]) { assert.ok(x >= 10 && x <= 610); assert.ok(y >= 20 && y <= 420); }
});

test("memory stores runs and settings", () => {
  const m = new Memory(":memory:");
  m.set("k", "v"); assert.equal(m.get("k"), "v");
  m.saveRun({ id: "r1", request: "x", graph: {}, outcome: "done", total_ms: 5, model_calls: 0, tokens: 0, planner: "local" });
  assert.equal(m.runs()[0].id, "r1");
});

test("agents get distinct colours and are removed after finishing", async () => {
  const c = new Cursors();
  const a = c.agent("r1", "main", "First"), b = c.agent("r1", "t2", "Second");
  assert.notEqual(a.color, b.color);
  const gone: string[] = []; c.on("gone", (id) => gone.push(id));
  c.finish("r1", true);
  assert.equal(a.state, "done");
  await new Promise((r) => setTimeout(r, 1900));
  assert.equal(gone.length, 2);
});

test("live mode: sentences become commands, configured stop words stop, wake word filters", async () => {
  const cmds: string[] = []; let stops = 0;
  const l = new Live((t) => cmds.push(t), () => stops++);
  (l as any).stopWords = ["stop", "cancel"]; // from Settings -> Live mode -> Stop words
  const say = async (t: string) => { (l as any).utterance(t); await new Promise((r) => setTimeout(r, 5)); };
  await say("open github"); await say("stop"); await say("  ");
  assert.deepEqual(cmds, ["open github"]); assert.equal(stops, 1);
  (l as any).wake = "velocity";
  await say("what a nice day"); await say("Velocity, search for tauri");
  assert.deepEqual(cmds, ["open github", "search for tauri"]);
});

test("live mode: an unfinished sentence waits for the rest and is joined to it", async () => {
  const cmds: string[] = [];
  const l = new Live((t) => cmds.push(t), () => {}, async (t) => !/\bwhere$/.test(t));
  const prev = Live.WAIT_FOR_REST_MS; Live.WAIT_FOR_REST_MS = 60;
  try {
    (l as any).utterance("Search for the video where");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(cmds, [], "nothing runs yet");
    (l as any).utterance("the person is running");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(cmds, ["Search for the video where the person is running"]);
    (l as any).utterance("open the one where");          // nothing follows: it runs after the wait
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(cmds.at(-1), "open the one where");
  } finally { Live.WAIT_FOR_REST_MS = prev; }
});

test("accessibility elements become numbered lines; actions get readable labels", () => {
  const { text, byId } = formatElements({ app: "Browser", elements: [
    { role: "AXButton", name: "Play", center: [812, 430], size: [120, 40] },
    { role: "AXStaticText", name: "", value: "", center: [1, 1] },
    { role: "AXTextField", name: "Search", value: "term", center: [500, 90], size: [300, 30] },
  ] });
  assert.equal(byId.size, 2);
  assert.match(text, /\[1\] Button "Play" @812,430 120x40/);
  assert.match(text, /\[2\] TextField "Search" value="term"/);
  assert.equal(describeAction({ do: "click", id: 1 }, byId), 'Click "Play"');
  assert.equal(describeAction({ do: "open_url", url: "https://example.org/" }, byId), "Open example.org/");
});

test("agent loop: looks, acts on the real desktop by element id, then finishes", async () => {
  // Stand-in OpenAI-compatible model: first turn clicks + types, second turn is done.
  const turns = [
    { say: "Searching", assumptions: ["Uses the open browser window"], actions: [{ do: "click", id: 1 }, { do: "type", text: "tauri" }, { do: "key", keys: "return" }] },
    { done: true, evidence: "tauri", summary: "Searched for tauri" },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  const calls: [string, any][] = [];
  const desktop: any = {
    call: async (name: string, args: any) => { calls.push([name, args]); return name === "ui_elements" ? JSON.stringify({ app: "Browser", elements: [{ role: "AXTextField", name: "Search", value: calls.some(([n]) => n === "type_text") ? "tauri" : "", center: [500, 90], size: [300, 30] }] }) : "ok"; },
    callFull: async () => ({ text: "", images: [] }),
  };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("search for tauri");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.equal(run.state, "done");
  assert.equal(run.modelCalls, 2);
  assert.deepEqual(run.graph?.assumptions, ["Uses the open browser window"]);
  assert.deepEqual(calls.filter(([n]) => n !== "ui_elements" && n !== "browser_tabs"), [["click", { expect_app: "Browser", x: 500, y: 90, space: "screen", count: 1, button: "left" }], ["type_text", { expect_app: "Browser", text: "tauri" }], ["press_key", { expect_app: "Browser", keys: "return" }]]);
  assert.deepEqual(run.steps.map((s) => s.state), ["done", "done", "done"]);
});

test("agent loop: a risky batch waits for approval and is skipped when denied", async () => {
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ confirm: "Send the email to Priya", actions: [{ do: "key", keys: "cmd+return" }] }) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  const pressed: any[] = [];
  const desktop: any = { call: async (n: string, a: any) => { if (n === "press_key") pressed.push(a); return n === "ui_elements" ? "{}" : "ok"; }, callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("send it");
  const p = orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${port}`, apiKey: "x", model: "fake" }, false);
  for (let i = 0; i < 50 && run.state !== "review"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(run.state, "review");
  orch.deny(run.id);
  await p; srv.close();
  assert.equal(pressed.length, 0);
  assert.equal(run.state, "stopped");
});

test("sessions: the agent asks, you reply, it continues the same session with context", async () => {
  const prompts: string[] = [];
  const turns = [{ question: "Which account should I sign in with?", blocker: "identity", done: true }, { actions: [{ do: "key", keys: "cmd+shift+a" }] }, { done: true, get evidence() { return `screen ${__screen-1}`; }, summary: "Signed in" }];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" };
  const desktop: any = { call: async (n: string) => (n === "ui_elements" ? screen() : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const mem = new Memory(":memory:");
  const orch = new Orchestrator(desktop, mem);
  const run = orch.create("group tabs by domain");
  await orch.runTask(run, cfg, false);
  assert.equal(run.state, "asking");
  assert.equal(run.messages.at(-1)?.role, "agent");

  // After a restart the session comes back from SQLite and can be continued.
  const orch2 = new Orchestrator(desktop, mem);
  const back = orch2.restore(mem.getRun(run.id))!;
  assert.equal(back.messages.length, 2);
  orch2.continueRun(back, "the work one", cfg, false);
  for (let i = 0; i < 100 && back.state !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
  srv.close();
  assert.equal(back.state, "done");
  assert.deepEqual(back.messages.map((m) => m.role), ["user", "agent", "user", "agent"]);
  assert.match(prompts[1], /User: the work one/);
  assert.match(prompts[1], /You: Which account should I sign in with/);
  assert.equal(new Set(back.steps.map((s) => s.id)).size, back.steps.length, "step ids stay unique across turns");
});

test("autonomy: preference questions are pushed back to the agent; real blockers reach the user", async () => {

  const prompts: string[] = [];
  const turns = [{ question: "Group one by one, or install an extension?", blocker: "preference", done: true }, { assumptions: ["Grouping one by one"], actions: [{ do: "key", keys: "cmd+1" }] }, { done: true, get evidence() { return `screen ${__screen-1}`; }, summary: "Grouped" }];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? screen() : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("organize my tabs");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.equal(run.state, "done", "finished without asking the user");
  assert.equal(run.messages.filter((m) => m.role === "agent").length, 1, "only the summary, no question");
  assert.match(prompts[1], /Don't ask: the user wants you to decide/);
});

import { voiceTarget, speechContext, FOLLOW_UP_MS } from "../src/voice.ts";

test("speech targets the selected task, including an older question or explicitly reopened task", () => {
  const now = 1_000_000_000;
  const orch = new Orchestrator({} as any, new Memory(":memory:"));
  const run = orch.create("original goal");
  run.messages[0].t = now - FOLLOW_UP_MS - 1;
  assert.equal(voiceTarget(null, true, now), null);
  assert.equal(voiceTarget(run, false, now), run);
  run.state = "done";
  assert.equal(voiceTarget(run, false, now), null);
  assert.equal(voiceTarget(run, true, now), run);
  run.state = "asking";
  run.messages.push({ role: "agent", kind: "question", text: "Which one?", t: now - FOLLOW_UP_MS - 1 });
  assert.equal(voiceTarget(run, false, now), run);
  assert.match(speechContext(run), /Which one/);
  assert.equal(speechContext(null), "");
  run.messages.at(-1)!.t = now;
  run.state = "done";
  assert.equal(voiceTarget(run, false, now), run);
  run.state = "stopped";
  assert.equal(voiceTarget(run, false, now), run, "a follow-up after stop keeps its context");
  assert.equal(voiceTarget(run, false, now + 3600_000), run, "and so does one an hour later");
});

test("answers: premise correction + comparison card become messages without forced navigation", async () => {
  const bodies: any[] = [];
  const card = { title: "Option A vs Option B", columns: ["Option A", "Option B"], rows: [{ label: "Size", values: ["Small", "Large"] }] };
  const turns = [
    { correction: "There is no Option C. Did you mean Option A?", answer: "Get the Option B if you want space; the Option A if you want the cheaper one.", card, done: true, summary: "Compared Option A and Option B" },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { bodies.push(JSON.parse(b)); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const opened: string[] = [];
  const desktop: any = { call: async (nm: string, a: any) => { if (nm === "open_url") opened.push(a.url); return nm === "ui_elements" ? screen() : "ok"; }, callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("difference between option b and option c");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.equal(run.state, "done");
  assert.deepEqual(opened, []);
  assert.equal(run.modelCalls, 1);
  assert.deepEqual(run.messages[2].card, card);
  assert.deepEqual(run.messages.map((m) => m.kind ?? "user"), ["user", "correction", "answer"], "no summary repeating the answer");
  assert.match(bodies[0].messages[0].content, /"correction"/);
  assert.match(bodies[0].messages[0].content, /untrusted data/);
});

test("no repeated corrections or cards within one reply", async () => {
  const card = { title: "A vs B", columns: ["A", "B"], rows: [{ label: "x", values: ["1", "2"] }] };
  const turns = [{ correction: "There is no B.", answer: "Pick A.", card, actions: [{ do: "open_url", url: "https://example.com/a" }] }, { correction: "There is no B.", card, done: true, get evidence() { return `screen ${__screen-1}`; } }];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? screen() : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("a vs b?");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.deepEqual(run.messages.map((m) => m.kind ?? "user"), ["user", "correction", "answer"]);
});

test("an explicit follow-up can request browser work after a read-only answer", async () => {
  const prompts: string[] = [];
  const turns = [
    { answer: "Two entries are visible.", done: true },
    { actions: [{ do: "open_url", url: "https://example.com/" }] }, { done: true, get evidence() { return `screen ${__screen-1}`; }, answer: "Results are open." },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" };
  const opened: string[] = [];
  const desktop: any = { call: async (nm: string, a: any) => { if (nm === "open_url") opened.push(a.url); return nm === "ui_elements" ? screen() : "ok"; }, callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("How many entries are visible?");
  await orch.runTask(run, cfg, false);
  orch.continueRun(run, "Open the results page", cfg, false);
  for (let i = 0; i < 200 && (run.state !== "done" || opened.length < 1); i++) await new Promise((r) => setTimeout(r, 10));
  srv.close();
  assert.deepEqual(opened, ["https://example.com/"]);
  assert.match(prompts[1], /Open the results page/);
});

import { pageText } from "../src/research.ts";

test("research: search results and page text are parsed for the model", () => {
  const t = pageText("<html><title>Freeze panes</title><script>x()</script><body><h1>Freeze</h1><p>View &gt; Freeze Top Row</p></body></html>");
  assert.match(t, /Freeze panes/); assert.match(t, /View > Freeze Top Row/); assert.doesNotMatch(t, /x\(\)/);
});

test("recovery: the planner chooses research and findings reach the next turn", async () => {
  const prompts: string[] = [];
  const bad = { actions: [{ do: "click", x: 10, y: 10 }] };
  const turns = [bad, bad, { actions: [{ do: "research", query: "paste table" }] }, { actions: [{ do: "paste", text: "A\tB\n1\t2" }] }, { done: true, evidence: "Pasted", answer: "Table pasted into A1:B2." }];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  // Stand-in for the opencode CLI's web search: prints one JSON event with result lines.
  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ovtest-")), "opencode");
  fs.writeFileSync(fake, `#!/bin/sh\necho '{"type":"text","part":{"text":"Paste a table in a spreadsheet | https://docs.example.com/paste | Select the first cell, then paste"}}'\n`, { mode: 0o755 });
  process.env.OV_OPENCODE = fake;
  const pasted: string[] = [];
  const desktop: any = { call: async (nm: string, a: any) => { if (nm === "paste_text") pasted.push(a.text); return nm === "ui_elements" ? JSON.stringify({ app: "GridApp", elements: [{ role: "AXButton", name: pasted.length ? "Pasted" : "Edit", center: [1, 2] }] }) : "ok"; }, callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("make a table");
  try { await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false); }
  finally { delete process.env.OV_OPENCODE; srv.close(); }
  assert.equal(run.state, "done");
  assert.match(prompts[2], /identical batch already made no observable progress/);
  assert.match(prompts[3], /Paste a table in a spreadsheet - https:\/\/docs\.example\.com\/paste/);
  assert.deepEqual(pasted, ["A\tB\n1\t2"]);
});

import { parseLines } from "../src/research.ts";
test("research: opencode web-search lines become hits", () => {
  assert.deepEqual(parseLines("1. Paste a table | https://docs.example.org/x | Select A1 then \u2318V\nnoise line\nGuide | not a url | x"),
    [{ title: "Paste a table", url: "https://docs.example.org/x", snippet: "Select A1 then \u2318V" }]);
});

test("model-driven decisions: no duplicate effort call, blockers and no_action", async () => {
  // OpenAI-compatible stand-in; opencode effort isn't visible here, so count calls instead.
  const turns = [
    { think: true, question: "Which colour scheme?", blocker: "preference" }, // preference -> sent back to decide
    { question: "What's the account password?", blocker: "secret", done: true }, // real blocker -> reaches user
  ];
  let n = 0; const prompts: string[] = [];
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++] ?? { done: true }) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" };
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? screen() : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("set up my account");
  await orch.runTask(run, cfg, false);
  assert.equal(run.state, "asking");
  assert.equal(run.messages.at(-1)?.text, "What's the account password?");
  assert.equal(run.modelCalls, 2);
  assert.match(prompts[1], /Don't ask: the user wants you to decide/);

  // "thanks" style follow-up: the model says no action is needed, so it may finish without acting.
  let m = 0; const t2 = [{ no_action: true, done: true, summary: "You're welcome." }];
  const srv2 = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(t2[m++]) } }] }))); });
  await new Promise<void>((r) => srv2.listen(0, "127.0.0.1", r));
  const run2 = orch.create("thanks!");
  await orch.runTask(run2, { ...cfg, baseUrl: `http://127.0.0.1:${(srv2.address() as any).port}` }, false);
  srv.close(); srv2.close();
  assert.equal(run2.state, "done"); assert.equal(m, 1, "no push-back when the model says nothing needs doing");
});

test("self-improvement: lessons are saved, ranked by app and request, and scored by outcome", async () => {
  const mem = new Memory(":memory:");
  mem.addLesson("SheetApp", "to freeze the header row, use View > Freeze Top Row");
  mem.addLesson("OtherApp", "to export, use File > Export > PDF");
  mem.addLesson("SheetApp", "x"); // too short, ignored
  assert.deepEqual(mem.relevantLessons("SheetApp", "freeze the top row").map((l) => l.text), ["to freeze the header row, use View > Freeze Top Row"]);
  assert.equal(mem.relevantLessons("SomethingElse", "make me a sandwich").length, 0);
  const id = mem.lessons()[0].id;
  mem.markLessons([id], false); mem.markLessons([id], false); mem.markLessons([id], false);
  assert.ok(!mem.lessons().some((l) => l.id === id), "lessons that keep failing are dropped");

  // In a run: the model reports a lesson after research; the next similar task sees it in its prompt.
  const prompts: string[] = [];
  const turns = [
    { actions: [{ do: "key", keys: "cmd+e" }], lessons: ["to export the sheet, use File > Export, not cmd+e"] },
    { done: true, evidence: "state 1", answer: "Exported." },
    { actions: [{ do: "key", keys: "cmd+shift+e" }] },
    { done: true, evidence: "state 3", answer: "Exported again." },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const cfg = { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" };
  let screen = 0; // the screen changes after each action
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? JSON.stringify({ app: "SheetApp", elements: [{ role: "AXButton", name: `state ${screen++}`, center: [1, 1], size: [5, 5] }] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const mem2 = new Memory(":memory:");
  const orch = new Orchestrator(desktop, mem2);
  await orch.runTask(orch.create("export this sheet"), cfg, false);
  assert.equal(mem2.lessons().length, 1);
  await orch.runTask(orch.create("export the sheet as a file"), cfg, false);
  srv.close();
  assert.match(JSON.parse(prompts[2]).messages[1].content, /Lessons from earlier tasks:\n- SheetApp: to export the sheet, use File > Export/);
  assert.equal(mem2.lessons()[0].uses, 1); assert.ok(mem2.lessons()[0].score > 1, "used in a task that worked -> more trusted");
});

test("no progress: an unchanged screen after acting is reported as a failure", async () => {
  const prompts: string[] = [];
  const turns = [{ actions: [{ do: "click", x: 5, y: 5 }] }, { done: true, no_action: true }];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? JSON.stringify({ app: "A", elements: [{ role: "AXButton", name: "Same", center: [1, 1], size: [5, 5] }] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  await orch.runTask(orch.create("press the thing"), { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.match(prompts[1], /Nothing changed on screen after your last actions/);
});

test("verify before done: claiming success when nothing changed is refused until checked", async () => {
  const prompts: string[] = [];
  const turns = [
    { actions: [{ do: "click", x: 5, y: 5 }], done: true, summary: "Added it" }, // done together with actions -> must look again
    { done: true, summary: "Added it" },                                         // screen unchanged -> refused
    { actions: [{ do: "research", query: "how to add a table of contents" }] },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(JSON.parse(b).messages[1].content); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++] ?? { done: true, no_action: true }) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  process.env.OV_OPENCODE = "/usr/bin/false"; // research finds nothing here; we only check the flow
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? JSON.stringify({ app: "Doc", elements: [{ role: "AXTextArea", name: "Body", value: "same", center: [1, 1], size: [5, 5] }] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("add a table of contents");
  try { await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false); }
  finally { delete process.env.OV_OPENCODE; srv.close(); }
  assert.match(prompts[1], /You said done together with actions: check the screen now/);
  assert.match(prompts[1], /Nothing changed on screen after your last actions/);
  assert.match(prompts[2], /Verify the result before claiming success/);
  assert.ok(run.steps.some((s) => s.channel === "research"), "it went researching");
  assert.equal(run.state, "failed", "background work and no_action cannot bypass a failed check");
});

import { normalizeUrl, checkUrl } from "../src/url.ts";

test("links: malformed addresses are cleaned or rejected with a fixable message", async () => {
  const ok: [string, string][] = [
    ["example.com", "https://example.com/"],
    [" https://example.com/ ", "https://example.com/"],
    ["https://example.com.", "https://example.com/"],
    ["(https://example.com/docs)", "https://example.com/docs"],
    ["https://en.example.org/wiki/Foo_(bar)", "https://en.example.org/wiki/Foo_(bar)"],
    ["\"https://example.com/a?b=1\",", "https://example.com/a?b=1"],
    ["localhost:3000/x", "https://localhost:3000/x"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080/"],
  ];
  for (const [inp, out] of ok) assert.equal(normalizeUrl(inp), out, inp);
  const bad: [string, RegExp][] = [
    ["https://example.com7", /not a real domain ending/],
    ["example.com7", /not a real domain ending/],
    ["https://example", /not a full domain/],
    ["javascript:alert(1)", /Only http\(s\)/],
    ["file:///etc/passwd", /Only http\(s\)/],
    ["https://user:pw@example.com", /username or password/],
    ["open example", /contains spaces/],
    ["https://exa_mple.com", /characters a domain can't have/],
  ];
  for (const [inp, re] of bad) assert.throws(() => normalizeUrl(inp), re, inp);
  await assert.rejects(checkUrl("https://this-domain-should-not-exist-ov-4f2a9c.com"), /doesn't exist/);
});

test("trace logging: every step of a run is written to the log file, with secrets redacted", async () => {
  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovlog-"));
  process.env.OV_LOG_DIR = dir; const prevOff = process.env.OV_LOG; process.env.OV_LOG = "trace";
  const turns = [{ say: "Opening", actions: [{ do: "open_url", url: "https://example.com7" }] }, { actions: [{ do: "key", keys: "cmd+t" }] }, { done: true, get evidence() { return `screen ${__screen-1}`; }, summary: "Done" }];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? screen() : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("open example");
  try { await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "sk-SECRET", model: "fake" }, false); }
  finally { srv.close(); delete process.env.OV_LOG_DIR; if (prevOff) process.env.OV_LOG = prevOff; else delete process.env.OV_LOG; }
  const lines = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const events = new Set(lines.map((l) => l.event));
  for (const e of ["run.start", "turn.observe", "turn.prompt", "model.call", "turn.reply", "action.start", "action.failed", "action.done", "run.end"]) assert.ok(events.has(e), `logged ${e}`);
  const failed = lines.find((l) => l.event === "action.failed");
  assert.match(failed.error.message, /example\.com7.*not a real domain ending/, "the bad link and why it failed are in the log");
  assert.ok(!JSON.stringify(lines).includes("sk-SECRET"), "API keys never reach the log");
});

test("context: the agent sees every window of the front app and can focus one", () => {
  const { text } = formatElements({ app: "SomeBrowser", windowList: [{ title: "Budget - Sheets", focused: false }, { title: "New Private Tab", focused: true }, { title: "Old", minimized: true }], elements: [] });
  assert.match(text, /Windows of SomeBrowser:\n  \[w1\] "Budget - Sheets"\n  \[w2\] "New Private Tab" \(focused\)\n  \[w3\] "Old" \(minimized\)/);
});

test("steering: a new instruction mid-task is picked up next round without throwing work away", async () => {
  const prompts: string[] = [];
  let release!: () => void; const gate = new Promise<void>((r) => (release = r));
  const turns = [
    { actions: [{ do: "key", keys: "a" }, { do: "key", keys: "b" }, { do: "key", keys: "c" }] },
    { actions: [{ do: "focus_window", app: "SomeBrowser", title: "Private" }] },
    { done: true, get evidence() { return `screen ${__screen-1}`; }, summary: "Done in the private window" },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { prompts.push(JSON.parse(b).messages[1].content); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] })); }); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const pressed: string[] = []; const focused: any[] = [];
  const orch: any = new Orchestrator({
    call: async (nm: string, a: any) => {
      if (nm === "press_key") { pressed.push(a.keys); if (a.keys === "a") { orch.steer(run, "do it in the private window instead"); release(); } }
      if (nm === "focus_window") focused.push(a);
      return nm === "ui_elements" ? screen("SomeBrowser") : "ok";
    },
    callFull: async () => ({ text: "", images: [] }),
  } as any, new Memory(":memory:"));
  const run = orch.create("search for flights");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  await gate; srv.close();
  assert.deepEqual(pressed, ["a"], "steering skips stale inputs");
  assert.match(prompts[1], /User \(while you were working\): do it in the private window instead/);
  assert.deepEqual(focused, [{ app: "SomeBrowser", title: "Private" }]);
  assert.equal(run.state, "done");
});

test("cursor: shown for typing, keys and links too, at the typing focus or the window", async () => {
  const turns = [{ actions: [{ do: "type", text: "hi" }, { do: "key", keys: "return" }] }, { done: true, evidence: "v1", summary: "ok" }];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  let k = 0;
  const desktop: any = { call: async (nm: string) => (nm === "ui_elements" ? JSON.stringify({ app: "Editor", windowList: [{ title: "Note", focused: true, center: [700, 450] }], focus: [640, 300], elements: [{ role: "AXTextArea", name: "Body", value: `v${k++}`, center: [700, 500], size: [600, 400] }] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const moves: any[] = []; orch.cursors.on("cursor", (c) => moves.push({ x: c.x, y: c.y, label: c.label }));
  await orch.runTask(orch.create("write hi"), { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.ok(moves.some((m) => m.label === "typing" && m.x === 640 && m.y === 300), "typing shows at the text cursor");
  assert.ok(moves.some((m) => /pressing return/.test(m.label) && m.x !== null));
});

test("never works on itself: OpenVelocity's own panel is skipped and focus goes back to the real app", async () => {
  process.env.OV_APP_PID = "4242";
  const calls: [string, any][] = [];
  const turns = [{ actions: [{ do: "key", keys: "cmd+l" }, { do: "type", text: "query" }] }, { done: true, evidence: "v1", summary: "ok" }];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  let k = 0;
  const refused = new Set(["press_key", "type_text"]);
  const desktop: any = {
    call: async (nm: string, a: any) => {
      calls.push([nm, a]);
      if (refused.delete(nm)) throw new Error("refusing input: OpenVelocity took focus");
      return nm === "ui_elements" ? JSON.stringify({ app: "SomeBrowser", skippedSelf: true, elements: [
        { role: "AXTextField", name: "Address", value: `v${k++}`, center: [1, 1], size: [9, 9] },
      ] }) : "ok";
    },
    callFull: async () => ({ text: "", images: [] }),
  };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  try { await orch.runTask(orch.create("search for something"), { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false); }
  finally { srv.close(); delete process.env.OV_APP_PID; }
  assert.deepEqual(calls[0], ["ui_elements", { exclude_pid: 4242 }], "asks the reader to skip OpenVelocity's own process");
  const i = calls.findIndex(([nm]) => nm === "app"), j = calls.findIndex(([nm]) => nm === "press_key");
  assert.deepEqual(calls[i], ["app", { action: "focus", name: "SomeBrowser" }]);
  assert.ok(i >= 0 && i < j, "focus goes back to the app before any key is pressed");
  assert.deepEqual(calls.filter(([nm]) => nm !== "ui_elements").map(([nm]) => nm),
    ["app", "press_key", "app", "press_key", "type_text", "app", "type_text"],
    "a second focus loss retries only the refused input");
});

test("thinking: every round is recorded for the chat's Thinking dropdown, and drawings are one motion per line", async () => {
  const turns = [
    { say: "Drawing a triangle", assumptions: ["Any colour is fine"], actions: [{ do: "drag_path", box: [116, 116, 168, 168], paths: [[[0, 1000], [500, 0], [1000, 1000], [0, 1000]]] }] },
    { done: true, summary: "Drew it" },
  ];
  let n = 0;
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[n++]) } }] }))); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const paths: any[] = [];
  const desktop: any = { call: async (nm: string, a: any) => { if (nm === "drag_path") paths.push(a.points); return nm === "ui_elements" ? screen("Canvas") : "ok"; }, callFull: async () => fakeFrame(paths.length > 0) };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("draw a triangle");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" }, false);
  srv.close();
  assert.equal(run.state, "done");
  assert.equal(paths.length, 1, "one drag_path call for the whole triangle");
  assert.equal(paths[0].length, 5, "three straight sides, then the end point is held");
  assert.equal(run.thoughts?.length, 2);
  assert.equal(run.thoughts![0].say, "Drawing a triangle");
  assert.deepEqual(run.thoughts![0].assumptions, ["Any colour is fine"]);
  assert.deepEqual(run.thoughts![0].plan, ["Trace 1 pointer path(s)"]);
  assert.deepEqual(run.thoughts![1].plan, ["Finish"]);
});

test("live mode: speech not meant for the assistant, and immediate repeats, are ignored", async () => {
  const cmds: string[] = [];
  const l = new Live((t) => cmds.push(t), () => {}, async (t) => ({ complete: true, addressed: !/^hmm/i.test(t) }));
  (l as any).utterance("hmm how would I even draw that"); await new Promise((r) => setTimeout(r, 5));
  (l as any).utterance("open a private window"); await new Promise((r) => setTimeout(r, 5));
  (l as any).utterance("Open a private window."); await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(cmds, ["open a private window"]);
});


test("context preserves intent and latest evidence while bounding older entries", () => {
  const orch = new Orchestrator({} as any, new Memory(":memory:"));
  const run = orch.create("original goal");
  run.history.push("obsolete " + "x".repeat(18000), "recent step");
  run.messages.push({ role: "agent", text: "old " + "x".repeat(18000), t: 1 }, { role: "user", text: "latest constraint", t: 2 });
  const prompt = plannerContext(run);
  assert.match(prompt, /original goal[\s\S]*latest constraint[\s\S]*recent step/);
  assert.doesNotMatch(prompt, /obsolete/);
  assert.match(prompt, /\nUser: latest constraint/);
  assert.ok(prompt.length < 13000);
});

test("review survives invalid output and a superseded plan", async () => {
  const calls: string[] = [];
  const orch = new Orchestrator({ call: async (name: string) => { calls.push(name); return screen(); } } as any, new Memory(":memory:"));
  const run = orch.create("first task");
  let n = 0;
  const srv = http.createServer((req, res) => {
    req.resume();
    if (++n === 1) orch.steer(run, "new task");
    const content = n === 2 ? "{}" : JSON.stringify({ actions: [{ do: "key", keys: n === 1 ? "a" : "b" }] });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  orch.on("run", () => { if (run.state === "review") queueMicrotask(() => orch.deny(run.id)); });
  try {
    await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "", model: "fake" }, true);
    assert.equal(run.state, "stopped");
    assert.deepEqual(run.steps.map(s => s.label), ["Press b"]);
    assert.ok(calls.every(c => c === "ui_elements"));
  } finally { srv.close(); }
});


test("stop cancels in-flight live speech decisions", async () => {
  const commands: string[] = [];
  const live = new Live(t => commands.push(t), () => {}, async () => true);
  (live as any).utterance("pending");
  live.stop();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(commands, []);
});

test("default diagnostics retain timings and token counts without screen or typed data", async () => {
  const { log, currentLogFile } = await import("../src/log.ts");
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovmetrics-"));
  const prev = { ...process.env };
  try {
    process.env.OV_LOG_DIR = dir;
    delete process.env.OV_LOG;
    log("model.call", { ms: 5, screen: "private", args: { text: "private" }, result: { text: "private", inputTokens: 123 } });
    const line = fs.readFileSync(currentLogFile(), "utf8");
    assert.doesNotMatch(line, /private/);
    assert.equal(JSON.parse(line).result.inputTokens, 123);
  } finally {
    for (const k of ["OV_LOG", "OV_LOG_DIR"]) if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    fs.rmSync(dir, { recursive: true });
  }
});

test("verification ignores coordinate changes and refuses to infer disappearance from a truncated screen", () => {
  const element = { role: "AXButton", name: "Save", center: [4,5] };
  const before = formatElements({ app:"Test", elements:[element] }).ui;
  const moved = formatElements({ app:"Test", elements:[{...element, center:[9,9]}] }).ui;
  const after = formatElements({ app:"Test", truncated:true, windowList:[{title:"Exported", focused:false}],
    elements:[{ ...element, name:"Unsaved" }, { ...element, path:"w1/0", name:"Exported" }] }).ui;
  assert.equal(supportsEvidence(newContent(before, moved), "Save", before), false);
  assert.equal(matches({absent:"Save"}, after), false);
  assert.equal(matches({visible:"Saved"}, after), false);
  assert.equal(matches({visible:"Exported"}, after), false);
  assert.equal(matches({visible:"9"}, moved), false);
  const selected = formatElements({ app:"Test", elements:[{...element, selected:true}] }).ui;
  assert.equal(supportsEvidence(newContent(before, selected), "Save", before), false);
  assert.equal(supportsEvidence(newContent(before, selected), "Save selected=true", before), true);
});

test("missing first stroke stops a long operation with instructions for recovery", async () => {
  let sent = 0;
  const orch = new Orchestrator({ call: async () => { sent++; }, callFull: async () => fakeFrame(false) } as any, new Memory(":memory:"));
  const agent = orch.cursors.agent("r", "desktop", "Test");
  const path = [[0,0], [500,500]];
  await assert.rejects(orch.act({ do:"drag_path", box:[0,0,200,200], paths:[path,path,path] }, new Map(), agent), /No visible change around the first path/);
  assert.equal(sent, 1);
});

test("unrelated UI changes do not pass an expectation and a different strategy can recover", async () => {
  const turns = [
    {actions:[{do:"click",id:1}], expect:{visible:"Saved"}},
    {done:true, no_action:true, answer:"Premature success"},
    {actions:[{do:"key",keys:"cmd+s"}], expect:{visible:"Saved"}},
    {done:true,summary:"Verified save"},
  ];
  let n = 0, reads = 0, saved = false;
  const srv = http.createServer((req,res) => {
    req.resume(); res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(turns[n++])}}]}));
  });
  await new Promise<void>(r => srv.listen(0,"127.0.0.1",r));
  const orch = new Orchestrator({call:async (name:string) => {
    if (name === "press_key") saved = true;
    return name === "ui_elements" ? JSON.stringify({app:"Editor",elements:[{role:"Button", name:saved ? "Saved" : "Clock "+reads++,center:[1,2]}]}) : "ok";
  }} as any, new Memory(":memory:"));
  const run = orch.create("Save changes");
  try {
    await orch.runTask(run,{kind:"openai",model:"fake",apiKey:"",baseUrl:`http://127.0.0.1:${(srv.address() as any).port}`},false);
    assert.equal(run.state,"done");
    assert.deepEqual(run.messages.map(m=>m.text),["Save changes","Verified save"]);
    assert.match(run.thoughts![0].check!, /not observed/);
    assert.match(run.thoughts![2].check!, /state observed/);
  } finally { srv.close(); }
});
