// Speech belongs to the conversation open in the panel, also after that task finished or was stopped,
// so a follow-up keeps its context. An empty selection is New Task, even if an older run is waiting.
import { config } from "./config.ts";
import type { Run } from "./orchestrator.ts";

export const FOLLOW_UP_MS = config.followUpMs;
export const BUSY = ["planning", "running", "review", "paused"];

export function voiceTarget(selected: Run | null, explicitlyOpened: boolean, now = Date.now()): Run | null {
  if (!selected) return null;
  if (explicitlyOpened || BUSY.includes(selected.state) || selected.state === "asking") return selected;
  const lastAt = selected.messages.at(-1)?.t ?? selected.startedAt;
  return now - lastAt < FOLLOW_UP_MS ? selected : null;
}

/** Short replies are often meaningless without the question or instruction they refer to. */
export function speechContext(run: Run | null): string {
  if (!run) return "";
  const last = run.messages.at(-1);
  if (!last) return "";
  return JSON.stringify({ state: run.state, role: last.role, text: last.text.slice(-500) });
}
