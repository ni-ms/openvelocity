import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJson, hedged, learnPace, patience } from "../src/providers.ts";
import { recall } from "../src/orchestrator.ts";
import { toHit } from "../src/research.ts";
import { config } from "../src/config.ts";
import { imageType } from "../src/opencode-server.ts";
import { simplify, type Pt } from "../src/draw.ts";
import { formatElements, toScreen } from "../src/orchestrator.ts";

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); rej(signal.reason); }, { once: true });
});

test("a stalled model request is raced by a second one and then cancelled", async () => {
  const signals: AbortSignal[] = [], live = new AbortController().signal;
  const answer = await hedged(async (s) => { const n = signals.push(s); await wait(n === 1 ? 5000 : 10, s); return n; }, 20, live);
  assert.equal(answer, 2);
  assert.ok(signals[0].aborted, "the slow one is cancelled");
  let calls = 0;
  assert.equal(await hedged(async () => ++calls, 1000, live), 1);
  assert.equal(calls, 1, "fast answers are never duplicated");
  await assert.rejects(hedged(async () => { calls++; throw new Error("quota"); }, 1000, live), /quota/);
  assert.equal(calls, 2, "errors are not retried by the race");
});

test("stopping a task cancels both requests", async () => {
  const stop = new AbortController(), signals: AbortSignal[] = [];
  const p = hedged(async (s) => { signals.push(s); await wait(5000, s); }, 10, stop.signal);
  setTimeout(() => stop.abort(), 40);
  await assert.rejects(p);
  assert.deepEqual(signals.map((s) => s.aborted), [true, true]);
});

test("positions round-trip between screen points and screenshot pixels, including other displays", () => {
  const view = { x: -1000, y: 200, sx: 0.5, sy: 0.5 };
  const shown = formatElements({ app: "A", elements: [{ role: "AXButton", name: "Go", center: [-600, 400], size: [80, 20] }] }, view);
  assert.match(shown.text, /@200,100 40x10/);
  assert.equal(shown.byId.get(1)!.x, -600, "clicks by id still use screen points");
  const turn: any = { expect: { region: [200, 100, 40, 10] }, actions: [
    { do: "click", x: 200, y: 100, space: "image" }, { do: "drag", from: [0, 0], to: [200, 100] },
    { do: "drag_path", box: [200, 100, 40, 10], paths: [[[0, 0], [1000, 1000]]] }, { do: "key", keys: "a" }] };
  toScreen(turn, view);
  assert.deepEqual(turn.actions, [{ do: "click", x: -600, y: 400 }, { do: "drag", from: [-1000, 200], to: [-600, 400] },
    { do: "drag_path", box: [-600, 400, 80, 20], paths: [[[0, 0], [1000, 1000]]] }, { do: "key", keys: "a" }]);
  assert.deepEqual(turn.expect.region, [-600, 400, 80, 20]);
});

test("simplified paths keep their shape, ends and reversals with fewer points", () => {
  const circle = Array.from({ length: 361 }, (_, i): Pt => [Math.round(200 + 100 * Math.cos(i * Math.PI / 180)), Math.round(200 + 100 * Math.sin(i * Math.PI / 180))]);
  const less = simplify(circle);
  assert.ok(less.length < circle.length / 3, `${less.length} points`);
  assert.deepEqual([less[0], less.at(-1)], [circle[0], circle.at(-1)]);
  const off = ([x, y]: Pt) => Math.min(...less.slice(1).map(([bx, by], i) => {
    const [ax, ay] = less[i], l = (bx - ax) ** 2 + (by - ay) ** 2 || 1, t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l));
    return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
  }));
  assert.ok(circle.every((p) => off(p) <= 1), "within one pixel of the original");
  assert.deepEqual(simplify([[0, 0], [10, 0], [4, 0]]), [[0, 0], [10, 0], [4, 0]], "going back over a line is kept");
  assert.deepEqual(simplify([[0, 0], [500, 0]]), [[0, 0], [500, 0]]);
});

test("image type is detected from the data", () => {
  assert.equal(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")), "image/jpeg");
  assert.equal(imageType("iVBORw0KGgo="), "image/png");
});

test("lookups run alongside screen actions, survive navigation and don't fail the batch", async () => {
  const http = await import("node:http");
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  const prompts: string[] = [], order: string[] = [];
  const turns = [{ actions: [{ do: "open_app", name: "Editor" }, { do: "click", x: 1, y: 1 }, { do: "read", url: "ftp://nope" }] }, { done: true, no_action: true, seen: "Editor", summary: "ok" }];
  const srv = http.createServer((req, res) => { let b = ""; req.on("data", d => b += d); req.on("end", () => { prompts.push(b); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[Math.min(prompts.length, 2) - 1]) } }] })); }); });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  let shots = 0;
  const desk: any = { call: async (n: string) => { order.push(n); return n === "ui_elements" ? JSON.stringify({ app: "Editor", elements: [] }) : "running (window not verified): Editor"; },
    callFull: async () => ({ text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [`QUJD${shots++}`] }) };
  const orch = new Orchestrator(desk, new Memory(":memory:"));
  const run = orch.create("open the editor and read that page");
  await orch.runTask(run, { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
  srv.close();
  assert.equal(run.steps.find((s) => s.channel === "read")?.state, "failed", "the lookup was attempted, not cut");
  assert.equal(run.steps.find((s) => s.channel === "open_app")?.state, "done");
  assert.ok(!order.includes("click"), "clicks planned before the view changed are still cut");
  assert.match(prompts[1], /Only http\(s\) links/);
  assert.equal(run.state, "done");
});

test("repeated or self-corrected JSON replies are used instead of wasting a round", async () => {
  const { extractJson } = await import("../src/providers.ts");
  assert.deepEqual(extractJson('{"a":1}\n\n{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('{"a":1}\n{"b":2}'), { a: 1 }, "back to back: first step first");
  assert.deepEqual(extractJson('{"a":"}{"}\nActually, fix {"actions":[...]} that:\n{"a":{"b":[2]}}'), { a: { b: [2] } });
  assert.throws(() => extractJson('{"a":'), /JSON/);
  assert.deepEqual(extractJson('{"a":"```x\\ny {} z```"}\n{"b":1}'), { a: "```x\ny {} z```" }, "a code block inside a value is content");
  assert.deepEqual(extractJson('Here:\n```json\n{"a":1}\n```'), { a: 1 });
});

test("gentle bends become curves; corners and straight lines are untouched", async () => {
  const { smooth } = await import("../src/draw.ts");
  const ring = Array.from({ length: 13 }, (_, i): Pt => [Math.round(200 + 100 * Math.cos(i * Math.PI / 6)), Math.round(200 + 100 * Math.sin(i * Math.PI / 6))]);
  const off = smooth(ring).map(([x, y]) => Math.abs(Math.hypot(x - 200, y - 200) - 100));
  assert.ok(Math.max(...off) < 2, `a 12-point circle is round, off by ${Math.max(...off)}`);
  const square: Pt[] = [[0, 0], [90, 0], [90, 90], [0, 90], [0, 0]];
  assert.ok(smooth(square).every(([x, y]) => x === 0 || x === 90 || y === 0 || y === 90));
  assert.deepEqual(smooth([[0, 0], [5, 5]]), [[0, 0], [5, 5]]);
});

test("a shortcut may directly follow opening an app, guarded by that app being in front", async () => {
  const http = await import("node:http");
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  let n = 0; const calls: any[] = [];
  const turns = [{ actions: [{ do: "open_app", name: "Edit" }, { do: "key", keys: "cmd+n" }, { do: "type", text: "hi" }, { do: "click", id: 1 }] }, { done: true, seen: "new window", summary: "ok" }];
  const srv = http.createServer((req, res) => { req.resume(); req.on("end", () => res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(turns[Math.min(n++, 1)]) } }] }))); });
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  let shots = 0;
  const desk: any = { call: async (t: string, a: any) => { if (t !== "ui_elements") calls.push([t, a.action ?? a.expect_app]); return t === "ui_elements" ? JSON.stringify({ app: "Old", elements: [] }) : t === "app" ? "foreground: Editor" : "ok"; },
    callFull: async () => ({ text: "image 10x10 px - logical screen 10x10 at origin 0,0", images: [`QUJD${shots++}`] }) };
  const orch = new Orchestrator(desk, new Memory(":memory:"));
  await orch.runTask(orch.create("new document"), { kind: "openai", baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "m" }, false);
  srv.close();
  assert.deepEqual(calls, [["app", "open"], ["app", "focus"], ["press_key", "Editor"], ["type_text", "Editor"]]);
});

test("a reply is complete as soon as its first object closes", async () => {
  const { firstObject } = await import("../src/providers.ts");
  assert.equal(firstObject('{"a":"}{'), undefined);
  assert.equal(firstObject('{"a":{"b":1}'), undefined);
  assert.equal(firstObject(' {"a":{"b":1}}\n{"c'), '{"a":{"b":1}}');
  assert.equal(firstObject('Sure: {"a":1}'), undefined, "prose first: wait for the whole reply");
});

test("a long wait is honoured but ends when a new control appears, ignoring countdowns", async () => {
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  const t0 = Date.now();
  const names = () => { const s = Math.floor((Date.now() - t0) / 1000); return [`Ends in ${9 - s}`, ...(s >= 3 ? ["Continue"] : [])]; };
  const desk: any = { call: async () => JSON.stringify({ app: "A", elements: names().map((name) => ({ role: "AXButton", name, center: [1, 1], size: [9, 9] })) }) };
  const orch: any = new Orchestrator(desk, new Memory(":memory:"));
  const out = await orch.pause(20_000, await orch.observe(), () => false);
  assert.match(out, /until this appeared: Button Continue/);
  assert.ok(Date.now() - t0 >= 2900 && Date.now() - t0 < 6000);
});

test("after a click the engine waits for a loading page, but not for nothing", async () => {
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  const t0 = Date.now();
  const page = (load: number) => ({ call: async () => { const loading = Date.now() - t1 < load;
    return JSON.stringify({ app: "A", loading, elements: [{ role: "AXLink", name: loading || !load ? "Old" : "New page", center: [1, 1], size: [9, 9] }] }); } });
  let t1 = t0;
  const slow: any = new Orchestrator(page(1200) as any, new Memory(":memory:")), before = (await slow.observe()).ui;
  assert.equal(await slow.settle(2500, before, () => false, 250, 700), "settled");
  assert.ok(Date.now() - t1 >= 1200);
  t1 = Date.now();
  const still: any = new Orchestrator(page(0) as any, new Memory(":memory:"));
  assert.equal(await still.settle(2500, (await still.observe()).ui, () => false, 250, 700), "unchanged");
  assert.ok(Date.now() - t1 < 1300);
});

test("a request is repeated once it takes much longer than usual for that model", () => {
  assert.equal(patience("m1"), config.hedgeMs, "nothing known yet");
  for (const ms of [9000, 60_000, 10_000]) learnPace("m1", ms);
  assert.equal(patience("m1"), 20_000, "one slow answer does not count for much");
  for (const ms of [500, 600, 700]) learnPace("m2", ms);
  assert.equal(patience("m2"), 4000, "never hasty");
  assert.equal(patience("m3", 6000), 12_000, "what is remembered about the model counts until then");
});

test("a shell command with a backslash does not make the reply unusable", () => {
  assert.deepEqual(extractJson(String.raw`{"text":"find . \( -name \"*.log\" \) C:\\x\n\u0041"}`), { text: 'find . \\( -name "*.log" \\) C:\\x\nA' });
  assert.throws(() => extractJson('{"text": oops}'));
});

test("the model is told the whole text it typed, the panel a short one", () => {
  const text = "find ~/Desktop ~/Downloads -type f -name '*.log' -mtime -7";
  assert.equal(recall({ do: "type", text }, new Map()), `Type ${JSON.stringify(text)}`);
  assert.match(recall({ do: "paste", text: "a".repeat(900) }, new Map()), /^Paste "a{300}" and the remaining 600 characters$/);
  assert.equal(recall({ do: "key", keys: "return" }, new Map()), "Press return");
});

test("racing: the first good answer counts, the rest is cancelled, and one failure does not matter", async () => {
  const live = new AbortController().signal, signals: AbortSignal[] = [];
  const send = async (s: AbortSignal) => { const n = signals.push(s); await wait(n === 1 ? 5000 : 10, s); return n; };
  assert.equal(await hedged(send, 0, live, undefined, 2), 2);
  assert.ok(signals.length === 2 && signals.every((s) => s.aborted));
  let n = 0;
  assert.equal(await hedged(async () => { if (++n === 1) throw new Error("no reply"); return "ok"; }, 1000, live, undefined, 2), "ok");
  await assert.rejects(hedged(async () => { throw new Error("limit reached"); }, 0, live, undefined, 2), /limit reached/);
});

test("search results are cut down to what can hold the answer", () => {
  const h = toHit({ url: "https://example.org/a", title: "Weather &amp; more", content: "# Title\n\n| High | Low |\n| --- | --- |\n| 66 | 50 |\n\n...\n\nSee [the table](https://example.org/very/long) " + "x".repeat(900) });
  assert.equal(h.title, "Weather & more");
  assert.match(h.snippet, /^Title \| High \| Low \| .*66 \| 50 .*See the table x+$/);
  assert.equal(h.snippet.length, 450);
});

test("a burst of slow replies doesn't postpone rescue for a racing model", () => {
  for (const ms of [12743, 12860, 9274]) learnPace("burst", ms);
  assert.equal(patience("burst", 4000, 2), 8000);
  assert.equal(patience("burst", 4000, 1), 25486, "other models retain their adaptive delay");
  for (let i = 0; i < 6; i++) learnPace("burst", 2500);
  assert.equal(patience("burst", 4000, 2), 5000, "faster replies still tune the delay");
});

test("short screenshot prompts keep ids, duplicate locations and verification data", () => {
  const raw = { app: "Editor", elements: ["Save", "Open", "Open", ""].map((name, i) =>
    ({ name, role: "AXButton", center: [i * 10, 20], size: [8, 8], enabled: i !== 0 })) };
  const view = { x: 0, y: 0, sx: 2, sy: 2 };
  const full = formatElements(raw, view), short = formatElements(raw, view, true);
  assert.deepEqual(short.ui, full.ui);
  assert.deepEqual(short.byId, full.byId);
  assert.deepEqual(short.state, full.state);
  assert.match(short.text, /\[1\] Button "Save" disabled\n/);
  assert.match(short.text, /"Open" @20,40.*\n.*"Open" @40,40/);
  assert.match(short.text, /\[4\] Button "" @60,40/);
  assert.match(formatElements(raw, undefined, true).text, /"Save" disabled @0,20/);
});

test("a menu settles in two reads, and an intervening load resets the check", async () => {
  const { Orchestrator } = await import("../src/orchestrator.ts");
  const { Memory } = await import("../src/memory.ts");
  for (const busy of [false, true]) {
    let reads = 0;
    const desk = { call: async () => JSON.stringify({ app: "Editor", loading: ++reads === 2 && busy,
      elements: [{ role: "AXMenuItem", name: "Export", center: [4, 4] }] }) };
    const orch: any = new Orchestrator(desk as any, new Memory(":memory:"));
    assert.equal(await orch.settle(2500, { app: "Editor", fields: ["Old"] }, () => false, 120, 700), "settled");
    assert.equal(reads, busy ? 4 : 2);
  }
});

test("a malformed reply gives the other in-flight answer a chance without starting another request", async () => {
  let calls = 0;
  const answer = await hedged(async signal => {
    if (++calls === 1) return "invalid";
    await wait(15, signal);
    return "valid";
  }, 0, new AbortController().signal, undefined, 2, value => value === "valid");
  assert.equal(answer, "valid");
  assert.equal(calls, 2);
  const retry = await hedged(async () => "invalid", 0, new AbortController().signal, undefined, 2, () => false);
  assert.equal(retry, "invalid", "the ordinary recovery path can explain and count the failure");
});
