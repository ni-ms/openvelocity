// A round as a chain of thought: what it looked at, how it decided, what it did and how it checked,
// each with the time it took. Same structure as the AI Elements / shadcn component (step with icon,
// label, description, status and source badges), in this app's own styles.
import { memo, useEffect, useState, type ReactNode } from "react";
import type { Now, Phase, PhaseKind, StepRun, Thought } from "./api";
import Icon, { type IconName } from "./Icon";

/** Seconds as people say them. Short times keep one decimal. */
export function span(ms: number, long = false): string {
  const s = ms / 1000;
  if (s >= 59.5) return `${Math.floor(Math.round(s) / 60)} min ${Math.round(s) % 60} s`;
  return long ? `${Math.max(1, Math.round(s))} ${Math.round(s) <= 1 ? "second" : "seconds"}` : `${s.toFixed(1)} s`;
}

// slow: from here on the time needs an explanation. Waiting for you is never slow.
const KIND: Record<PhaseKind, { icon: IconName; done: string; doing: string; slow: number; because: string }> = {
  look: { icon: "screen", done: "Looked at the screen", doing: "Looking at the screen", slow: 2000, because: "The app was slow to describe its window." },
  think: { icon: "planner", done: "Decided what to do", doing: "Deciding what to do", slow: 8000, because: "This was time waiting for the model to answer." },
  act: { icon: "pointer", done: "Carried it out", doing: "Carrying it out", slow: 5000, because: "Typing and dragging play at the speed apps can follow." },
  load: { icon: "clock", done: "Waited for the app to respond", doing: "Waiting for the app to respond", slow: 3000, because: "The page or window took this long to settle." },
  wait: { icon: "clock", done: "Waited", doing: "Waiting", slow: 3000, because: "The plan asked for a pause here." },
  lookup: { icon: "search", done: "Looked it up on the web", doing: "Looking it up on the web", slow: 5000, because: "The web search took this long to come back." },
  check: { icon: "check", done: "Checked the result", doing: "Checking the result", slow: 8000, because: "This was time waiting for the model to answer." },
  you: { icon: "pause", done: "Waited for you", doing: "Waiting for you", slow: Infinity, because: "" },
};
export const doing = (now?: Now) => KIND[now?.kind ?? "look"].doing;

/** Older tasks only know how long the model took. */
export function phasesOf(th: Thought | undefined, steps: StepRun[]): Phase[] {
  if (th?.phases) return th.phases;
  const acted = steps.reduce((sum, s) => sum + (s.ms ?? 0), 0);
  return [...(th ? [{ kind: "think" as const, ms: th.ms }] : []), ...(steps.length ? [{ kind: "act" as const, ms: acted }] : [])];
}
export const workMs = (phases: Phase[]) => phases.reduce((sum, p) => sum + (p.kind === "you" ? 0 : p.ms), 0);

/** Why a round was slow, in one line, or nothing if it was not. */
export function slowReason(phases: Phase[]): string {
  const slow = phases.filter((p) => p.ms >= KIND[p.kind].slow).sort((a, b) => b.ms - a.ms)[0];
  return slow ? `${slow.why ?? KIND[slow.kind].because} (${span(slow.ms)})` : "";
}

const GROUPS: [string, PhaseKind[]][] = [["waiting for the model", ["think", "check"]], ["on clicks and typing", ["act"]], ["waiting for apps and pages", ["load", "wait"]], ["on web lookups", ["lookup"]], ["reading the screen", ["look"]], ["waiting for you", ["you"]]];
/** Where the time of a whole task went, largest part first. Short tasks need no explanation. */
export function whereItWent(phases: Phase[]): string {
  if (phases.reduce((sum, p) => sum + p.ms, 0) < 5000) return "";
  return GROUPS.map(([name, kinds]) => ({ name, ms: phases.reduce((sum, p) => sum + (kinds.includes(p.kind) ? p.ms : 0), 0) }))
    .filter((g) => g.ms >= 1000).sort((a, b) => b.ms - a.ms).slice(0, 3).map((g) => `${g.ms >= 59_500 ? span(g.ms) : `${Math.round(g.ms / 1000)} s`} ${g.name}`).join(", ");
}

function ChainStep({ icon, label, time, slow, active, children }: { icon: IconName; label: ReactNode; time?: ReactNode; slow?: boolean; active?: boolean; children?: ReactNode }) {
  return (
    <div className="chain-step" data-active={active || undefined}>
      <span className="chain-icon"><Icon name={icon} /></span>
      <div className="chain-body">
        <div className="chain-label"><span>{label}</span>{time !== undefined && <span className={slow ? "num wait" : "num"}>{time}</span>}</div>
        {children}
      </div>
    </div>
  );
}

const Lines = ({ of }: { of?: string[] }) => of?.length ? <ul>{of.map((l, i) => <li key={i}>{l}</li>)}</ul> : null;

export const MARK: Record<string, { icon: IconName; tone: string; word: string }> = {
  done: { icon: "check", tone: "good", word: "Done" }, sent: { icon: "sent", tone: "", word: "Input sent, result not verified" },
  failed: { icon: "alert", tone: "bad", word: "Failed" }, blocked: { icon: "alert", tone: "wait", word: "Waiting for you" },
  waiting: { icon: "circle", tone: "dim", word: "Not started" }, skipped: { icon: "circle", tone: "dim", word: "Skipped" },
};
export function Mark({ state }: { state: string }) {
  if (state === "running") return <span className="mark"><span className="live-dot" /></span>;
  const { icon, tone, word } = MARK[state] ?? MARK.waiting;
  return <span className={`mark ${tone}`} role="img" aria-label={word} title={word}><Icon name={icon} /></span>;
}

function Steps({ steps }: { steps: StepRun[] }) {
  return <>{steps.map((s) => (
    <div key={s.id} className={`step ${s.state}`}>
      <Mark state={s.state === "done" && s.verified === false ? "sent" : s.state} />
      <span>{s.label}{s.state === "failed" && s.detail && <span className="hint">: {s.detail}</span>}
        {s.sources && s.sources.length > 0 && <span className="sources">{s.sources.map((h) => <span key={h}>{h}</span>)}</span>}</span>
      {s.ms !== undefined && <span className="num">{span(s.ms)}</span>}
    </div>))}</>;
}

const isLookup = (s: StepRun) => s.channel === "research" || s.channel === "read";

export const ChainOfThought = memo(function ChainOfThought({ thought: th, steps }: { thought?: Thought; steps: StepRun[] }) {
  const acts = steps.filter((s) => !isLookup(s)), lookups = steps.filter(isLookup);
  // Steps always show, even before their phase has begun or when it took no time at all.
  const phases = phasesOf(th, steps).filter((p) => p.ms >= 50 || p.why || (p.kind === "act" && acts.length > 0) || (p.kind === "lookup" && lookups.length > 0));
  const has = (kind: PhaseKind) => phases.some((p) => p.kind === kind);
  if (lookups.length && !has("lookup")) phases.push({ kind: "lookup", ms: 0 });
  if (acts.length && !has("act")) phases.push({ kind: "act", ms: 0 });
  if (th?.check && !has("check")) phases.push({ kind: "check", ms: 0 });
  const nothing = !steps.length && th?.plan.length && th.plan[0] !== "Finish" ? th.plan : undefined;
  return (
    <div className="chain">
      {phases.map((p) => {
        const k = KIND[p.kind], slow = p.ms >= k.slow;
        const why = slow ? p.why ?? k.because : p.kind === "you" || p.kind === "wait" ? p.why : undefined;
        return (
          <ChainStep key={p.kind} icon={k.icon} label={p.kind === "look" && th?.app ? `Looked at ${th.app}` : k.done} time={p.ms ? span(p.ms) : undefined} slow={slow}>
            {why && <div className="why">{why}</div>}
            {p.kind === "look" && th?.imageError && <div>No screenshot: {th.imageError}</div>}
            {p.kind === "think" && <>
              {th?.assumptions?.length ? <div>Assumed<Lines of={th.assumptions} /></div> : null}
              {th?.notes?.length ? <div>Based on<Lines of={th.notes} /></div> : null}
              {nothing && <div>Plan<Lines of={nothing} /></div>}
            </>}
            {p.kind === "act" && <Steps steps={acts} />}
            {p.kind === "lookup" && <Steps steps={lookups} />}
            {p.kind === "check" && th?.check && <div>{th.check}</div>}
          </ChainStep>);
      })}
    </div>
  );
});

/** What it is doing right now, with a clock, and the reason once it takes long. Only this line redraws. */
export function LiveStep({ now, step }: { now?: Now; step?: string }) {
  const [t, setT] = useState(Date.now);
  useEffect(() => { setT(Date.now()); const timer = setInterval(() => setT(Date.now()), 1000); return () => clearInterval(timer); }, [now?.since]);
  const k = KIND[now?.kind ?? "look"], ms = now ? Math.max(0, t - now.since) : 0;
  const waiting = now?.kind === "think" || now?.kind === "check" ? "Still waiting for the model to answer." : k.because;
  return (
    <div className="chain live" role="status">
      <ChainStep icon={k.icon} active label={now?.kind === "act" && step ? step : k.doing} time={ms >= 1000 ? `${Math.floor(ms / 1000)} s` : undefined} slow={ms >= k.slow}>
        {(ms >= k.slow || now?.kind === "you") && <div className="why">{now?.why ?? waiting}</div>}
      </ChainStep>
    </div>
  );
}
