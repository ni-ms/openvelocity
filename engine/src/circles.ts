// Notices when a task goes round in circles: every step works, but it only leads back to where it has been.
// Checking each step on its own cannot see that. What counts is whether the same thing is done again in the
// same situation, after something else in between.
import type { ScreenState } from "./changes.ts";

export type Verdict = "" | "warn" | "refuse";
/** Known steps in a row before it is told, and before the step is no longer carried out. */
const WARN = 2, REFUSE = 4;
/** The same, when only the outline of the screen matches: texts and numbers may show that something moves on. */
const LOOSE = 3;

export class Circles {
  private exact = new Track();
  private outline = new Track();

  /** Before doing `action` (what is done, independent of element numbers) on this screen. */
  next(screen: ScreenState | undefined, action: string): Verdict {
    if (!screen?.elements.length || !action) return "";
    const parts = (all: boolean) => [screen.app, ...(all ? [screen.title] : []), ...screen.elements.map((e) =>
      all ? `${e.role}|${e.name}|${e.value}|${e.selected ?? ""}|${e.disabled ?? ""}` : `${e.role}|${e.name.replace(/\d+/g, "#")}`).sort(), action].join("\n");
    const known = this.exact.add(parts(true)), similar = this.outline.add(parts(false));
    return known >= REFUSE || similar >= REFUSE * LOOSE ? "refuse" : known >= WARN || similar >= WARN * LOOSE ? "warn" : "";
  }
  reset(): void { this.exact = new Track(); this.outline = new Track(); }
}

class Track {
  private seen = new Set<string>();
  private last = "";
  private streak = 0;
  /** How many steps in a row were nothing new. Repeating the very same step, such as undo, is not a circle. */
  add(step: string): number {
    if (step !== this.last) this.streak = this.seen.has(step) ? this.streak + 1 : 0;
    this.seen.add(step);
    this.last = step;
    return this.streak;
  }
}
