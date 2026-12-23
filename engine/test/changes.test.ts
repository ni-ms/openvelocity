import assert from "node:assert/strict";
import { test } from "node:test";
import { describe as label, formatElements } from "../src/orchestrator.ts";
import { elementAt, sameLayout, whatChanged } from "../src/changes.ts";

const el = (role: string, name: string, x: number, y: number, more = {}) => ({ role: "AX" + role, name, center: [x, y], size: [100, 20], ...more });
const state = (elements: object[], more = {}) => formatElements({ app: "Editor", windowList: [{ title: "Doc", focused: true }], elements, ...more }).state;

test("the planner is told which field the text went into", () => {
  const before = state([el("TextField", "Title", 100, 50), el("TextField", "Subtitle", 100, 90), el("Button", "Save", 300, 50, { enabled: false })]);
  const after = state([el("TextField", "Title", 100, 50), el("TextField", "Subtitle", 100, 90, { value: "My talk" }), el("Button", "Save", 300, 50), el("StaticText", "Unsaved", 400, 50)]);
  assert.equal(whatChanged(before, after), 'Changed: TextField "Subtitle": value "" -> "My talk", Button "Save": now enabled\nNew: StaticText "Unsaved"');
  assert.equal(whatChanged(after, after), "");
});

test("things that look alike are told apart by where they are, and selection counts", () => {
  const rows = (value: string, second: boolean) => [el("Cell", "", 10, 10, { value: "a" }), el("Cell", "", 10, 30, { value }), el("Tab", "One", 0, 90, { selected: !second }), el("Tab", "Two", 200, 90, { selected: second })];
  assert.equal(whatChanged(state(rows("b", false)), state(rows("c", true))), 'Changed: Cell "c": value "b" -> "c", Tab "One": no longer selected, Tab "Two": now selected');
});

test("nothing is called gone or new when the list was incomplete, and new views are not listed", () => {
  const one = [el("Button", "A", 10, 10), el("Button", "B", 10, 40)], two = [el("Button", "A", 10, 10), el("Button", "C", 10, 70)];
  assert.equal(whatChanged(state(one), state(two)), 'New: Button "C"\nGone: Button "B"');
  assert.equal(whatChanged(state(one, { truncated: true }), state(two, { truncated: true })), "");
  assert.equal(whatChanged(state(one), state([el("Link", "X", 1, 1)])), "The whole view was replaced.");
  assert.match(whatChanged(state(one), state(two, { app: "Mail" })), /from Editor to Mail/);
  const many = Array.from({ length: 30 }, (_, i) => el("Link", `Item ${i}`, 10, 100 + i * 20));
  assert.match(whatChanged(state(one), state([...one, ...many])), /Item 7" and 22 more$/);
});

test("a click by position is recorded with what it was on", () => {
  const { byId } = formatElements({ app: "A", elements: [el("Group", "Page", 500, 400, { size: [1000, 800] }), el("Button", "Play", 300, 200)] });
  assert.equal(label({ do: "click", x: 310, y: 195 }, byId), 'Click 310,195 on "Play"');
  assert.equal(label({ do: "click", x: 700, y: 600 }, byId), "Click 700,600", "a container says nothing");
  assert.equal(elementAt(0, 0, byId.values()), undefined);
});

test("whether a scroll moved something is judged by positions, not by texts that change on their own", () => {
  const at = (y: number) => state([el("Link", "One", 10, y), el("StaticText", "Clock", 50, 5, { value: String(y) })]);
  assert.ok(!sameLayout(at(100), at(60)));
  assert.ok(sameLayout(state([el("StaticText", "Clock", 5, 5, { value: "1" })]), state([el("StaticText", "Clock", 5, 5, { value: "2" })])));
  assert.ok(!sameLayout(state([]), state([])), "nothing readable proves nothing");
});
