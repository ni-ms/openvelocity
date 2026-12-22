// Where a round's time goes. One phase is always open while a task works, so the phases of a
// round add up to its real duration, and the panel can say what it is waiting for right now.
export type PhaseKind = "look" | "think" | "act" | "load" | "wait" | "lookup" | "check" | "you";
export interface Phase { kind: PhaseKind; ms: number; why?: string }
export interface Now { kind: PhaseKind; since: number; why?: string }

export class PhaseClock {
  now: Now | undefined;
  private phases: Phase[] = [];
  private given = false;
  private started = 0;
  private changed: (now: Now | undefined) => void;
  constructor(changed: (now: Now | undefined) => void) { this.changed = changed; }

  start(kind: PhaseKind, why?: string): void {
    if (this.now?.kind === kind) { if (why) this.explain(why); return; }
    this.close();
    this.started = performance.now();
    this.now = { kind, since: Date.now(), ...(why ? { why } : {}) };
    this.changed(this.now);
  }

  /** Something worth knowing about the phase in progress, such as a slow model. */
  explain(why: string): void {
    if (!this.now || this.now.why?.includes(why)) return;
    this.now = { ...this.now, why: [this.now.why, why].filter(Boolean).join(" ") };
    this.changed(this.now);
  }

  /** The round these phases belong to. Later ones are added to it until the next round begins. */
  give(): Phase[] { this.given = true; return this.phases; }

  /** Begin a round. Time from a round that never produced a plan carries over into this one. */
  next(): void {
    this.close();
    if (this.given) { this.phases = []; this.given = false; }
  }

  stop(): void { this.close(); this.changed(undefined); }

  private close(): void {
    if (!this.now) return;
    const { kind, why } = this.now, ms = Math.round(performance.now() - this.started);
    this.now = undefined;
    const same = this.phases.find((p) => p.kind === kind); // one line per kind, in the order they first happened
    if (!same) { this.phases.push({ kind, ms, ...(why ? { why } : {}) }); return; }
    same.ms += ms;
    if (why && !same.why?.includes(why)) same.why = [same.why, why].filter(Boolean).join(" ");
  }
}
