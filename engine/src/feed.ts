// What each window hears. The panel needs one task in detail, the overlay and reply box only its
// state. Updates arrive in bursts while a task works, so they are sent at most every INTERVAL ms,
// always with the latest state.
import type { WebSocket } from "ws";
import type { Run } from "./orchestrator.ts";

const INTERVAL = 50;
/** The planner's own notes stay in the engine. The panel never shows them. */
export function runView(run: Run) {
  const { history: _history, log: _log, graph: _graph, forgotten: _forgotten, ...view } = run;
  return view;
}

export class Feed {
  private sockets = new Map<WebSocket, Set<string>>(); // empty set: everything
  private changed = new Map<string, Run>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;

  private asked = 0;
  private answers = new Map<number, () => void>();

  add(ws: WebSocket, topics: string[]): void {
    this.sockets.set(ws, new Set(topics));
    ws.on("message", (data) => { try { this.answers.get(JSON.parse(String(data)).ack)?.(); } catch { /* not an answer */ } });
    ws.on("close", () => this.sockets.delete(ws));
  }

  send(message: { type: string }, to?: WebSocket): void {
    let text = "";
    for (const [ws, topics] of this.sockets) {
      if ((to && ws !== to) || (topics.size && !topics.has(message.type))) continue;
      ws.send(text ||= JSON.stringify(message));
    }
  }

  /** Send a request to the window that handles it and wait until it is done, but never for long. */
  async ask(message: { type: string; [key: string]: unknown }, timeoutMs = 250): Promise<boolean> {
    const ws = [...this.sockets].find(([, topics]) => topics.has(message.type))?.[0];
    if (!ws) return false;
    const ack = ++this.asked;
    return new Promise((resolve) => {
      const done = (ok: boolean) => { clearTimeout(timer); this.answers.delete(ack); resolve(ok); };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.answers.set(ack, () => done(true));
      ws.send(JSON.stringify({ ...message, ack }));
    });
  }

  run(run: Run, to?: WebSocket): void {
    this.send({ type: "run", run: runView(run) } as { type: string }, to);
    this.send({ type: "run-state", run: { id: run.id, state: run.state } } as { type: string }, to);
  }

  /** The first change goes out at once, the rest of a burst together. */
  runChanged(run: Run): void {
    this.changed.set(run.id, run);
    if (this.timer) return;
    const wait = this.last + INTERVAL - Date.now();
    if (wait <= 0) this.flush();
    else this.timer = setTimeout(() => this.flush(), wait);
  }

  /** Send pending task changes now, so later messages can refer to them. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.changed.size) return;
    this.last = Date.now();
    const runs = [...this.changed.values()];
    this.changed.clear();
    for (const run of runs) this.run(run);
  }
}
