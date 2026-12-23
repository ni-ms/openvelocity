import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { Live } from "../src/live.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Orchestrator, plannerContext, recentTasks } from "../src/orchestrator.ts";
import { Memory } from "../src/memory.ts";
import { bestReading, hearInput, readHeard } from "../src/voice.ts";
import { names, vocabulary } from "../src/vocabulary.ts";

test("New Task drops old decisions, partial speech, timers and duplicate suppression", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  const commands: string[] = [];
  let release!: (value: boolean) => void, stale!: AbortSignal;
  const live = new Live(text => commands.push(text), () => {}, async (text, signal) => {
    if (text === "slow") {
      stale = signal;
      return new Promise<boolean>(resolve => { release = resolve; });
    }
    return text !== "unfinished";
  });
  const say = async (text: string) => { (live as any).utterance(text); await next(); };
  await say("repeat this");
  await say("slow");
  live.resetConversation();
  assert.ok(stale.aborted);
  await say("repeat this");
  release(true);
  await say("unfinished");
  assert.match(live.state.partial, /unfinished/);
  live.resetConversation();
  assert.equal(live.state.heard + live.state.partial, "");
  t.mock.timers.tick(10000);
  await say("different");
  assert.deepEqual(commands, ["repeat this", "repeat this", "different"]);
});

test("overlapping transcripts retain capture order and resumed speech cancels the fragment timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  let resolve!: (text: string) => void;
  const commands: string[] = [];
  const live: any = new Live(text => commands.push(text), () => {}, async text => !text.endsWith("where"));
  live.wake = "velocity";
  live.utterance(new Promise<string>(r => { resolve = r; }));
  live.utterance(Promise.resolve("the file is"));
  await next();
  resolve("Velocity, show me where");
  await next();
  live.utterance("Velocity, find where");
  await next();
  live.partial("the report");
  t.mock.timers.tick(10_000);
  live.utterance("the report is");
  await next();
  assert.deepEqual(commands, ["show me where the file is", "find where the report is"]);
});

test("classification time counts toward the wait and a stop preempts a pending decision", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  let release!: (value: boolean) => void, stopped = false;
  const commands: string[] = [];
  const live: any = new Live(text => commands.push(text), () => { stopped = true; },
    () => new Promise<boolean>(resolve => { release = resolve; }));
  live.stopWords = ["stop"];
  live.utterance("slow fragment");
  await next();
  t.mock.timers.tick(Live.WAIT_FOR_REST_MS - 100);
  release(false);
  await next();
  t.mock.timers.tick(101);
  assert.deepEqual(commands, ["slow fragment"]);
  live.utterance("don't deliver this");
  await next();
  live.utterance("OK, stop.");
  await next();
  assert.ok(stopped);
  release(true);
  await next();
  assert.deepEqual(commands, ["slow fragment"]);
});

test("the whole unfinished request survives long intervening history and multiple redirects", () => {
  const orch = new Orchestrator({} as any, new Memory(":memory:"));
  const r = orch.create("old task");
  r.messages.push({ role: "agent", text: "done", kind: "summary", t: 1 }, { role: "user", text: "first part", t: 2 });
  for (const part of ["second part", "x".repeat(6500), "last part"]) orch.steer(r, part);
  const current = plannerContext(r, 2).split("Current request")[1];
  assert.doesNotMatch(current, /old task/);
  assert.match(current, /first part[\s\S]*second part[\s\S]*last part/);
});

test("speech that seemed meant for someone else is kept to explain the next request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  const got: [string, string?][] = [], judged: string[] = [];
  const live: any = new Live((text, before) => got.push([text, before]), () => {}, async (text, _signal, before) => {
    judged.push(before);
    return { complete: true, addressed: !text.startsWith("My") };
  });
  for (const text of ["My roommates say the app is slow", "My friend agrees", "How can I improve it"]) { live.utterance(text); await next(); await next(); }
  assert.deepEqual(got, [["How can I improve it", "My roommates say the app is slow My friend agrees"]]);
  assert.equal(judged[2], "My roommates say the app is slow My friend agrees");
  live.utterance("Make a slide"); await next(); await next();
  assert.deepEqual(got[1], ["Make a slide", undefined], "used once");
  live.utterance("My lunch was good"); await next(); await next();
  t.mock.timers.tick(91_000);
  live.utterance("Open the calendar"); await next(); await next();
  assert.deepEqual(got[2], ["Open the calendar", undefined], "old chatter is dropped");
  const orch = new Orchestrator({} as any, new Memory(":memory:"));
  assert.match(plannerContext(orch.create(...got[0] as [string, string])), /User: How can I improve it \(Said just before, may explain it: "My roommates say/);
});

test("a request is not sent while the person is still talking", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  const commands: string[] = [], decide: ((v: boolean) => void)[] = [];
  const live: any = new Live(text => commands.push(text), () => {}, () => new Promise<boolean>(r => decide.push(r)));
  live.utterance("Make a slide deck"); await next();
  live.partial("about"); // talking again before the first part was judged
  decide[0](true); await next(); await next();
  assert.deepEqual(commands, []);
  t.mock.timers.tick(8000); // a long sentence
  live.utterance("about our kitchen rules"); await next();
  decide[1](true); await next(); await next();
  assert.deepEqual(commands, ["Make a slide deck about our kitchen rules"]);
  live.utterance("Open the browser"); await next();
  live.partial("..."); decide[2](true); await next(); await next();
  t.mock.timers.tick(29_000); assert.equal(commands.length, 1);
  t.mock.timers.tick(1_500); assert.equal(commands[1], "Open the browser", "only a noise followed");
});

test("a sentence is acted on when the check is too slow or fails", async () => {
  const commands: string[] = [];
  const live: any = new Live(text => commands.push(text), () => {}, async () => { throw new Error("TimeoutError"); });
  live.utterance("Open the calendar"); await next(); await next();
  assert.deepEqual(commands, ["Open the calendar"]);
  assert.equal(live.state.error, "");
});

test("a new conversation knows the recent ones, not itself or old ones", () => {
  const memory = new Memory(":memory:"), now = Date.now();
  const save = (id: string, ago: number, texts: [string, string][], outcome = "done") => {
    memory.saveRun({ id, request: texts[0][1], outcome, total_ms: 1, model_calls: 1, tokens: 1, planner: "m", graph: { messages: texts.map(([role, text]) => ({ role, text, t: now - ago })) } });
    memory.db.prepare("UPDATE runs SET created_at=? WHERE id=?").run(now - ago, id);
  };
  save("a", 5 * 60_000, [["user", "Cut three shorts from the video"], ["agent", "Saved in ~/shorts."]]);
  save("b", 3 * 3600_000, [["user", "Make slides"], ["user", "for my roommates"], ["agent", "Stopped."]], "failed");
  save("me", 1000, [["user", "current"]]); save("old", 100 * 3600_000, [["user", "ancient"]]);
  const text = recentTasks(memory, "me", now);
  assert.match(text, /5 min ago, done: "Cut three shorts from the video". Result: "Saved in ~\/shorts."\n- 3 h ago, failed: "Make slides", then "for my roommates"/);
  assert.doesNotMatch(text, /current|ancient/);
  assert.equal(recentTasks(new Memory(":memory:"), "x"), "");
});

const helper = path.join(import.meta.dirname, "..", "bin", "ov-listen");
const simulates = fs.existsSync(helper) && fs.readFileSync(helper).includes("--simulate-microphone");
test("the listener waits for silence, not for the transcript to catch up", { skip: !simulates }, () => {
  const run = (until: number, talk: (t: number) => boolean, texts: [number, string][]) => {
    const events: any[] = [...Array(until * 10).keys()].map(i => ({ t: i / 10, db: talk(i / 10) ? -28 : -62 }));
    events.push(...texts.map(([t, text]) => ({ t, text }))); events.sort((a, b) => a.t - b.t);
    const out = spawnSync(helper, ["--simulate-microphone", "--silence", "1.5"], { input: events.map(e => JSON.stringify(e)).join("\n") + "\n", encoding: "utf8" });
    return out.stdout.trim().split("\n").filter(Boolean).map(l => JSON.parse(l)).map(m => [m.text, Math.round(m.t)]);
  };
  assert.deepEqual(run(10, t => t < 6, [[1, "my roommates say the kitchen"], [3.8, "my roommates say the kitchen is messy"], [6.2, "my roommates say the kitchen is messy fix it"]]),
    [["my roommates say the kitchen is messy fix it", 8]]);
  assert.deepEqual(run(12, t => t < 2 || (t > 6 && t < 8), [[1, "open the browser"], [7, "scroll down"]]), [["open the browser", 4], ["scroll down", 10]]);
  assert.deepEqual(run(8, t => t < 4, [[1, "make a deck about the kitchen rules"], [3, "for my roommates"], [4.1, "for my roommates please"]]),
    [["make a deck about the kitchen rules for my roommates please", 6]], "the recognizer started over in the middle");
  assert.deepEqual(run(9, () => true, [[1, "stop"]]), [["stop", 6]], "music does not keep it open forever");
});

test("the corrected sentence is what gets carried out, and kept for the rest of it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 20_000 });
  const commands: string[] = [], seen: string[][] = [];
  const live: any = new Live(text => commands.push(text), () => {}, async (_text, _signal, _before, readings) => {
    seen.push(readings);
    return { complete: seen.length > 1, addressed: true, text: readings[0].replace("Exhale draw", "Excalidraw") };
  });
  live.utterance("Open Exhale draw", ["Open Exhale draw", "Open Excalibur."]); await next(); await next();
  live.utterance("and draw a cat", ["and draw a cat", ""]); await next(); await next();
  assert.deepEqual(seen, [["Open Exhale draw", "Open Excalibur."], ["Open Excalidraw and draw a cat"]]);
  assert.deepEqual(commands, ["Open Excalidraw and draw a cat"]);
});

test("either recognizer can hear the stop word and the wake word", async () => {
  const commands: string[] = []; let stops = 0;
  const live: any = new Live(text => commands.push(text), () => stops++);
  live.stopWords = ["stop"];
  live.utterance("top", ["top", "Stop."]); await next(); await next();
  assert.equal(stops, 1); assert.deepEqual(commands, []);
  live.wake = "velocity";
  live.utterance("Philosophy open mail", ["Philosophy open mail", "Velocity, open mail."]); await next(); await next();
  assert.deepEqual(commands, ["open mail."]);
});

test("a correction has to sound like what was heard", () => {
  const reply = (text: unknown) => JSON.stringify({ text, complete: true, addressed: true });
  assert.equal(readHeard(reply("Open Excalidraw and draw a cat"), ["Open sky draw and draw app", "Open Excalibra and DrawCap."]).text, "Open Excalidraw and draw a cat");
  assert.equal(readHeard(reply("Sure, I will open the browser and look for that"), ["Open mail"]).text, "Open mail");
  for (const missing of ["", undefined, 5]) assert.equal(readHeard(reply(missing), ["Open mail"]).text, "Open mail");
  assert.throws(() => readHeard('{"text":"x"}', ["x"]), /Invalid speech decision/);
  assert.equal(bestReading("Open", "Open the latest report."), "Open the latest report.");
  assert.equal(bestReading("Search for David Guetta", "Search for David Get Up"), "Search for David Guetta");
  assert.match(hearInput(["a", "b"], { words: ["FFmpeg"] }), /FFmpeg\nReading 1: "a"\nReading 2: "b"/);
});

test("names come from the user's list, the conversation, the apps and the screen", () => {
  assert.deepEqual(names("Downloaded Big Buck Bunny with yt-dlp and FFmpeg. The file is in ~/shorts/a.mp4, see GitHub. Then David Guetta's song."),
    ["Big Buck Bunny", "FFmpeg", "GitHub", "David Guetta"]);
  assert.deepEqual(names("open the browser and scroll down"), []);
  const list = vocabulary("Hanshake, xQc", [{ role: "user", text: "Open Strudel", t: 1 }], ["Ghostty", "strudel"], ["Window of Alan Walker"]);
  assert.deepEqual(list, ["Hanshake", "xQc", "Strudel", "Alan Walker", "Ghostty"]);
  assert.equal(vocabulary("", [], Array.from({ length: 300 }, (_, i) => `App${i}`)).length, 100);
});

test("the helper is told the names once they change", () => {
  const live: any = new Live(() => {}, () => {}), sent: string[] = [];
  let words = ["Strudel"];
  live.words = () => words; live.tellWords();
  live.proc = { stdin: { write: (l: string) => sent.push(l) } }; live.state.ready = true;
  live.tellWords(); live.tellWords(); words = ["FFmpeg"]; live.tellWords();
  assert.deepEqual(sent, ['words ["Strudel"]\n', 'words ["FFmpeg"]\n']);
});

test("stop is understood however often it is said, but not as part of a request", () => {
  for (const [text, stops] of [["Stop, stop, stop", 1], ["OK stop.", 1], ["No, stop now!", 1], ["Cancel. Stop!", 1], ["stop it please", 1], ["Stop the music", 0], ["Don't stop", 0], ["OK", 0], ["nonstop", 0], ["", 0]] as const) {
    let n = 0;
    const live: any = new Live(() => {}, () => n++);
    live.stopWords = ["stop", "cancel", "stop it"];
    live.stopCommand(text);
    assert.equal(n, stops, text);
  }
});
