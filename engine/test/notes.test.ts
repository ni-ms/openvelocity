// What a conversation keeps in mind, what is learned for later, and looking things up instead of guessing.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../src/config.ts";
import { Memory } from "../src/memory.ts";
import { addNotes, mergeNotes, newNote, readKept, MEMORY_PROMPT } from "../src/notes.ts";
import { Orchestrator, plannerContext, readTurn } from "../src/orchestrator.ts";
import { runView } from "../src/feed.ts";

/** A model that answers from a list, and a separate answer for the look back after a request. */
async function model(turns: object[], looksBack: (object | string)[] = []) {
  const prompts: string[] = [], reviews: string[] = [];
  const srv = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d));
    req.on("end", () => {
      const [system, user] = JSON.parse(b).messages.map((m: any) => m.content);
      const back = system === MEMORY_PROMPT, reply = back ? looksBack[reviews.push(user) - 1] : turns[prompts.push(user) - 1];
      res.end(JSON.stringify({ choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply ?? {}) } }] }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  after(() => { srv.close(); srv.closeAllConnections(); }); // also when a check fails
  return { prompts, reviews, close: () => srv.close(), cfg: { kind: "openai" as const, baseUrl: `http://127.0.0.1:${(srv.address() as any).port}`, apiKey: "x", model: "fake" } };
}
function setup(learn = true, frozen = false) {
  let n = 0;
  const desktop: any = { call: async (name: string) => (name === "ui_elements" ? JSON.stringify({ app: "SheetApp", elements: [{ role: "AXButton", name: `state ${frozen ? 0 : n++}`, center: [1, 1], size: [5, 5] }] }) : "ok"), callFull: async () => ({ text: "", images: [] }) };
  const memory = new Memory(":memory:"), orch = new Orchestrator(desktop, memory);
  orch.learns = () => learn;
  return { memory, orch, lookedBack: (id: string) => (orch as any).reflecting.get(id) as Promise<void> | undefined };
}
const texts = (notes: { text: string }[] = []) => notes.map((n) => n.text);

test("after a request the chat has a memory, and later tasks know what was learned", async () => {
  const m = await model([
    { actions: [{ do: "key", keys: "cmd+e" }] }, { done: true, evidence: "state 1", summary: "Exported." },
    { done: true, answer: "It is on the desktop." },
    { done: true, answer: "Yes." },
  ], [
    { conversation: ["The sheet was exported to budget.pdf on the desktop."], learned: [{ app: "SheetApp", text: "Export a sheet with File > Export; cmd+e does nothing." }], user: ["Prefers PDF files."] },
    { conversation: ["The sheet was exported to budget.pdf on the desktop.", "The user looked for the file."], learned: [], user: [] },
    { conversation: [] },
  ]);
  const { memory, orch, lookedBack } = setup();
  const saved: number[] = []; orch.on("lessons", () => saved.push(memory.lessons().length));
  const run = orch.create("export this sheet");
  await orch.runTask(run, m.cfg, false);
  await lookedBack(run.id);
  assert.match(m.reviews[0], /export this sheet[\s\S]*Press cmd\+e[\s\S]*ended as: done/);
  assert.deepEqual(texts(run.memory), ["The sheet was exported to budget.pdf on the desktop."]);
  assert.deepEqual(run.remembered!.lasting, ["Prefers PDF files.", "SheetApp: Export a sheet with File > Export; cmd+e does nothing."]);
  assert.equal(saved.at(-1), 2, "the memory page is told");

  orch.continueRun(run, "where is it?", m.cfg, false);
  while (run.state !== "done") await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 5));
  await lookedBack(run.id);
  assert.match(m.prompts[2], /Memory of this conversation:\n- The sheet was exported to budget\.pdf/);
  assert.equal(run.memory!.length, 2);

  const restored = new Orchestrator((orch as any).desktop, memory).restore(memory.getRun(run.id))!;
  assert.deepEqual(texts(restored.memory), texts(run.memory), "it is there after a restart");

  const other = orch.create("export the other sheet");
  await orch.runTask(other, m.cfg, false);
  await lookedBack(other.id);
  m.close();
  assert.match(m.prompts[3], /What you know about the user:\n- Prefers PDF files\./);
  assert.match(m.prompts[3], /Lessons from earlier tasks:\n- SheetApp: Export a sheet with File > Export/);
  assert.doesNotMatch(m.prompts[3], /Memory of this conversation/, "another chat has its own");
  assert.match(m.reviews[2], /Already known for later, don't repeat:\n- Prefers PDF files\.\n- SheetApp: Export a sheet/);
  const lesson = memory.lessons().find((l) => l.kind === "lesson");
  assert.equal(lesson.uses, 1); assert.ok(lesson.score > 1, "used in a task that worked -> more trusted");
  assert.equal(memory.lessons().find((l) => l.kind === "user").uses, 0, "facts about the user are not scored");
});

test("the planner can note something at once, and the next step sees it", async () => {
  const m = await model([{ remember: ["The order number is A-17."], actions: [{ do: "key", keys: "tab" }] }, { done: true, evidence: "state 1", summary: "Done." }]);
  const { orch, lookedBack } = setup(false);
  const run = orch.create("find the order");
  await orch.runTask(run, m.cfg, false);
  m.close();
  assert.match(m.prompts[1], /Memory of this conversation:\n- The order number is A-17\./);
  assert.equal(lookedBack(run.id), undefined);
  assert.equal(m.reviews.length, 0, "no extra request when it is switched off");
});

test("a failed look back changes nothing", async () => {
  const m = await model([{ remember: ["Keep me."], done: true, answer: "Hi." }], ["not json"]);
  const { orch, lookedBack } = setup();
  const run = orch.create("hello");
  await orch.runTask(run, m.cfg, false);
  await lookedBack(run.id);
  m.close();
  assert.equal(run.state, "done");
  assert.deepEqual(texts(run.memory), ["Keep me."]);
});

test("your own notes stay, removed ones do not come back, and a late answer overwrites nothing newer", () => {
  const { orch, memory } = setup();
  const run = orch.create("x");
  run.state = "done";
  run.memory = addNotes([], ["Uses Edge.", "Wants a table."]);
  const [edge, table] = run.memory;
  orch.editMemory(run, edge.id, "Uses Firefox.");
  orch.editMemory(run, table.id, "");
  orch.editMemory(run, undefined, "  Call me   Sam. ");
  assert.deepEqual(texts(run.memory), ["Uses Firefox.", "Call me Sam."]);
  const before = [...run.memory!, newNote("Old finding.")], now = addNotes(before, ["Added meanwhile."]);
  assert.deepEqual(texts(mergeNotes(now, before, ["uses edge.", "Wants a table.", "New finding."], run.forgotten)), ["Uses Firefox.", "Call me Sam.", "Added meanwhile.", "New finding."]);
  assert.deepEqual(texts(JSON.parse(memory.getRun(run.id).graph).memory), ["Uses Firefox.", "Call me Sam."], "saved at once");
  assert.equal("forgotten" in runView(run), false);
  orch.editMemory(run, undefined, "Wants a table."); // they changed their mind
  assert.ok(!run.forgotten!.includes("Wants a table."));
  assert.match(plannerContext(run), /- Wants a table\./);
});

test("the memory of a chat stays small without losing your own notes", () => {
  const own = newNote("Mine.", true);
  const notes = addNotes([own], Array.from({ length: config.conversationNotes + 5 }, (_, i) => `Note ${i}`));
  assert.equal(notes.length, config.conversationNotes);
  assert.equal(notes[0], own);
  assert.equal(notes.at(-1)!.text, `Note ${config.conversationNotes + 4}`);
  assert.equal(new Set(notes.map((n) => n.id)).size, notes.length);
});

test("an odd reply about the memory is read as far as it makes sense", () => {
  assert.deepEqual(readKept('{"conversation":["a",3,""],"learned":[{"text":"works"},{"app":"X"},null],"user":"no"}'), { conversation: ["a"], learned: [{ app: "", text: "works" }], user: [], model: [] });
  assert.equal(readKept("{}").conversation, undefined, "no list: keep the memory as it is");
});

test("a database from before opens, and its lessons stay", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-mem-")), file = path.join(dir, "old.db");
  try {
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, text TEXT NOT NULL, score REAL NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, created_at INTEGER, last_used_at INTEGER, UNIQUE(app, text)); INSERT INTO lessons(app,text) VALUES('SheetApp','freeze rows from the View menu')");
    old.close();
    for (let i = 0; i < 2; i++) { // and again, once it is up to date
      const m = new Memory(file);
      assert.deepEqual(m.lessons().map((l) => [l.kind, l.text]), [["lesson", "freeze rows from the View menu"]]);
      m.db.close();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a lookup named beside the actions is still a lookup", () => {
  assert.deepEqual(readTurn('{"research":"how to export","say":"Looking it up"}').actions, [{ do: "research", query: "how to export" }]);
  assert.deepEqual(readTurn('{"actions":[{"do":"wait"}],"read":["https://example.org"],"research":""}').actions, [{ do: "read", url: "https://example.org" }, { do: "wait" }]);
  assert.throws(() => readTurn('{"say":"Hm"}'), /Include actions/);
});

test("after repeated setbacks it is told to look things up instead of guessing again", async () => {
  const m = await model([{ actions: [{ do: "click", x: 5, y: 5 }] }, { actions: [{ do: "click", x: 90, y: 90 }] }, { done: true, undone: "It does not react." }]);
  const { orch } = setup(false, true);
  await orch.runTask(orch.create("press the thing"), m.cfg, false);
  m.close();
  assert.doesNotMatch(m.prompts[1], /Stop guessing/);
  assert.match(m.prompts[2], /Stop guessing how it works: use "research"/);
});

test("learned site steps reach the active tab even when the request never names the site", async () => {
  const memory = new Memory(":memory:");
  memory.addLesson("Example Writer", "Use the Insert menu for a picture.");
  memory.addLesson("Example Calendar", "Switch to week view first.");
  const desktop: any = { call: async () => JSON.stringify({ app: "Browser", elements: [],
    windowList: [{ title: "Notes - Example Writer — Browser", focused: true }, { title: "Example Calendar" }] }) };
  const orch = new Orchestrator(desktop, memory);
  const m = await model([{ done: true, summary: "Stopped.", undone: "The network is unavailable." }]);
  await orch.runTask(orch.create("finish my project"), m.cfg, false);
  m.close();
  assert.match(m.prompts[0], /Example Writer: Use the Insert menu/);
  assert.doesNotMatch(m.prompts[0], /Switch to week view/);
  assert.equal(memory.lessons().find(l => l.app === "Example Writer").score, 1, "partial completion is not a win");
});

test("stalled scrolls and changed-amount retries teach the model on its next task", async () => {
  const scroll = (x: number, amount: number) => ({ actions: [{ do: "scroll", direction: "down", x, y: 50, amount }] });
  const rule = "Try a shortcut when scrolling stalls.";
  const m = await model([scroll(220, 5), scroll(230, 15), { done: true, undone: "End of list." },
    { done: true, answer: "OK" }], [{ model: [rule] }, {}]);
  const { orch, lookedBack } = setup(true, true);
  const task = orch.create("find this row");
  await orch.runTask(task, m.cfg, false);
  await lookedBack(task.id);
  assert.equal(task.steps.length, 1, "a larger amount near the same spot is not sent");
  assert.equal(task.history.filter(s => s.includes("Scrolling moved nothing")).length, 1, "the same observation only counts once");
  assert.match(m.reviews[0], /ended as: partial or unconfirmed/);
  assert.match(m.reviews[0], /Scrolled without moving anything[\s\S]*Repeated a scroll/);
  assert.equal(orch.profiles.view(m.cfg).slips, 1, "only the first plan was a quick step");
  const next = orch.create("find something else");
  await orch.runTask(next, m.cfg, false);
  await lookedBack(next.id);
  m.close();
  assert.ok(m.prompts[3].includes(rule));
});

test("switching between the same two views triggers a reminder even with different element ids", async () => {
  const m = await model([...[1, 2, 1].map(id => ({ actions: [{ do: "click", id }] })), { done: true, undone: "No more items." }]);
  let n = 0;
  const desktop: any = { call: async (name: string) => {
    if (name === "click") n++;
    return JSON.stringify({ app: "Browser", windowList: [{ title: n % 2 ? "June" : "May", focused: true }],
      elements: ["Next", "Previous"].map(name => ({ role: "Button", name, center: [20, 20] })) });
  } };
  const orch = new Orchestrator(desktop, new Memory(":memory:"));
  const run = orch.create("compare both months");
  await orch.runTask(run, m.cfg, false);
  m.close();
  assert.doesNotMatch(m.prompts[2], /back and forth/);
  assert.match(m.prompts[3], /back and forth/);
});
