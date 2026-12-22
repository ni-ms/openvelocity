// Agent cursors: every agent (a run's browser tab or desktop channel) gets a colour and a
// screen position that the overlay window draws. Positions are in global screen points.
import { EventEmitter } from "node:events";

export type CursorState = "thinking" | "working" | "waiting" | "paused" | "error" | "done";
export interface CursorEvt {
  agent: string; name: string; color: number; x: number | null; y: number | null;
  state: CursorState; label: string; mode: "pointer" | "background"; runId: string;
  /** The task you asked for: the run itself, or the one it is a part of. */
  owner: string;
  /** Working in the background, at a spot that another window covers: only picture-in-picture shows it. */
  hidden?: boolean;
}

export class Cursors extends EventEmitter {
  agents = new Map<string, CursorEvt>();
  private fades = new Map<string, NodeJS.Timeout>();
  private colorSeq = 0;
  /** What is in front of the window a run works in in the background: x, y, width, height. */
  covers = new Map<string, number[][]>();

  agent(runId: string, key: string, name: string, mode: "pointer" | "background" = "background", owner = runId): CursorEvt {
    clearTimeout(this.fades.get(runId));
    this.fades.delete(runId);
    const id = `${runId}:${key}`;
    let a = this.agents.get(id);
    if (!a) {
      const used = new Set([...this.agents.values()].map((v) => v.color));
      let color = this.colorSeq % 4;
      for (let i = 0; i < 4 && used.has(color); i++) color = (color + 1) % 4;
      this.colorSeq++;
      a = { agent: id, name, color, x: null, y: null, state: "thinking", label: "", mode, runId, owner };
      this.agents.set(id, a);
    }
    a.mode = mode;
    return a;
  }

  update(a: CursorEvt, patch: Partial<CursorEvt>): void {
    Object.assign(a, patch);
    a.hidden = a.mode === "background" && (this.covers.get(a.runId) ?? []).some(([x, y, w, h]) => a.x! >= x && a.x! < x + w && a.y! >= y && a.y! < y + h);
    this.emit("cursor", { ...a });
  }

  /** Take a run's cursor away at once, while others do its work. */
  leave(runId: string): void {
    for (const [id, a] of this.agents) if (a.runId === runId) { this.agents.delete(id); this.emit("gone", id); }
  }

  /** Mark every agent of a run finished, then remove them after a short fade. */
  finish(runId: string, ok: boolean): void {
    for (const a of this.agents.values()) if (a.runId === runId) this.update(a, { state: ok ? "done" : "error" });
    this.covers.delete(runId);
    clearTimeout(this.fades.get(runId));
    this.fades.set(runId, setTimeout(() => {
      this.fades.delete(runId);
      for (const [id, a] of this.agents) if (a.runId === runId) { this.agents.delete(id); this.emit("gone", id); }
    }, ok ? 1800 : 6000).unref());
  }
}
