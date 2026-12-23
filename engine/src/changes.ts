// The screen as a set of things with a state, and what the last actions did to it. The planner gets the
// difference spelled out, so it does not have to find it by comparing two long lists, or assume it.
import type { Element } from "./orchestrator.ts";

/** Everything readable at one moment. whole: nothing was left out, so what is missing is really gone. */
export interface ScreenState { app: string; title: string; elements: Element[]; whole: boolean }

const MOST = 8;
const text = (s: string) => JSON.stringify(s.length > 40 ? s.slice(0, 40) + "..." : s);
const kind = (e: Element) => `${e.role}|${e.name}`;
const label = (e: Element) => `${e.role} ${text(e.name || e.value)}`;
const some = (list: string[]) => list.slice(0, MOST).join(", ") + (list.length > MOST ? ` and ${list.length - MOST} more` : "");

/** Pair up the same thing before and after: by role and name, and by position where several look alike. */
function pairs(before: Element[], after: Element[]): { same: [Element, Element][]; gone: Element[]; fresh: Element[] } {
  const old = new Map<string, Element[]>();
  for (const e of before) old.set(kind(e), [...(old.get(kind(e)) ?? []), e]);
  const same: [Element, Element][] = [], fresh: Element[] = [];
  const away = (a: Element, b: Element) => Math.hypot(a.x - b.x, a.y - b.y) + (a.value === b.value ? 0 : 1);
  for (const e of after) {
    const like = old.get(kind(e));
    if (!like?.length) { fresh.push(e); continue; }
    const nearest = like.reduce((best, x) => away(x, e) < away(best, e) ? x : best);
    like.splice(like.indexOf(nearest), 1);
    same.push([nearest, e]);
  }
  return { same, gone: [...old.values()].flat(), fresh };
}

/** What changed, in a few lines, or "" if nothing readable did. */
export function whatChanged(before: ScreenState, after: ScreenState): string {
  if (before.app !== after.app) return `The app in front changed from ${before.app || "unknown"} to ${after.app || "unknown"}.`;
  const lines: string[] = [];
  if (before.title !== after.title && after.title) lines.push(`Window: now ${text(after.title)}${before.title ? `, was ${text(before.title)}` : ""}`);
  const { same, gone, fresh } = pairs(before.elements, after.elements);
  const states = same.flatMap(([a, b]) => {
    const now = [
      a.value !== b.value && `value ${text(a.value)} -> ${text(b.value)}`,
      a.selected !== b.selected && (b.selected ? "now selected" : a.selected && "no longer selected"),
      Boolean(a.disabled) !== Boolean(b.disabled) && (b.disabled ? "now disabled" : "now enabled"),
    ].filter(Boolean);
    return now.length ? [`${label(b)}: ${now.join(", ")}`] : [];
  });
  if (states.length) lines.push(`Changed: ${some(states)}`);
  const named = (list: Element[]) => list.filter((e) => e.name || e.value);
  const news = named(fresh), lost = named(gone);
  if (!same.length && news.length) return [...lines, "The whole view was replaced."].join("\n");
  if (before.whole && news.length) lines.push(`New: ${some(news.map(label))}`);
  if (after.whole && lost.length) lines.push(`Gone: ${some(lost.map(label))}`);
  return lines.join("\n");
}

/** The smallest named thing at a position, to say what a click by coordinates is on. Containers say too little. */
export function elementAt(x: number, y: number, elements: Iterable<Element>): Element | undefined {
  let best: Element | undefined;
  for (const e of elements) {
    if (!(e.name || e.value) || e.w * e.h > 60_000 || Math.abs(x - e.x) > e.w / 2 || Math.abs(y - e.y) > e.h / 2) continue;
    if (!best || e.w * e.h < best.w * best.h) best = e;
  }
  return best;
}

/** Is everything where it was? After scrolling this means that nothing moved. */
export function sameLayout(before: ScreenState, after: ScreenState): boolean {
  const places = (s: ScreenState) => s.elements.map((e) => `${kind(e)}@${e.x},${e.y}`).sort().join("\n");
  return before.app === after.app && before.elements.length > 0 && places(before) === places(after);
}
