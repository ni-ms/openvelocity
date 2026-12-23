// One task as a conversation. Work between two messages is one card: a line when it is done,
// a timeline of rounds when opened, and each round opens to its chain of thought.
import { createContext, memo, useContext, useEffect, useRef, useState } from "react";
import { post, type Message, type Now, type Run, type StepRun, type Thought } from "./api";
import { ChainOfThought, LiveStep, Mark, phasesOf, slowReason, span, whereItWent, workMs } from "./ChainOfThought";
import { CompareCard } from "./CompareCard";
import Icon from "./Icon";

interface Round { key: string; t: number; thought?: Thought; steps: StepRun[] }
type Item = { kind: "message"; key: string; message: Message } | { kind: "work"; key: string; rounds: Round[] };

export const BUSY = new Set(["planning", "running", "review", "paused"]);

function timeline(run: Run): Item[] {
  const rounds = new Map<number, Round>();
  for (const thought of run.thoughts ?? []) rounds.set(thought.turn, { key: `r${thought.turn}`, t: thought.t, thought, steps: [] });
  for (const step of run.steps) {
    const turn = Number(/^t(\d+)a/.exec(step.id)?.[1] ?? -1);
    // Older sessions have steps without a time or a plan. They belong after the first message.
    if (!rounds.has(turn)) rounds.set(turn, { key: `r${turn}`, t: step.startedAt ?? run.messages[0]?.t ?? run.startedAt, steps: [] });
    rounds.get(turn)!.steps.push(step);
  }
  const rank = (e: { message?: Message }) => (!e.message ? 1 : e.message.role === "user" ? 0 : 2);
  const events: { t: number; message?: Message; round?: Round; key: string }[] = run.messages.map((message, i) => ({ t: message.t, message, key: `m${i}` }));
  for (const round of rounds.values()) events.push({ t: round.t, round, key: round.key });
  events.sort((a, b) => a.t - b.t || rank(a) - rank(b));
  const items: Item[] = [];
  for (const { message, round, key } of events) {
    const last = items.at(-1);
    if (message) items.push({ kind: "message", key, message });
    else if (last?.kind === "work") last.rounds.push(round!);
    else items.push({ kind: "work", key: `w${key}`, rounds: [round!] });
  }
  return items;
}

function roundTitle({ thought, steps }: Round): string {
  if (thought?.say) return thought.say;
  if (steps.length) return steps[0].label;
  const plan = thought?.plan[0];
  return plan === "Finish" ? "Checked the result" : plan ?? "Looked at the screen";
}
function roundState(steps: StepRun[]): string {
  for (const state of ["running", "blocked", "failed", "waiting"]) if (steps.some(s => s.state === state)) return state;
  return steps.length && steps.every(s => s.state === "skipped") ? "skipped" : "done";
}
const count = (n: number) => `${n} ${n === 1 ? "step" : "steps"}`;

const Helpers = createContext<Record<string, Run>>({});
const send = (id: string, what: string) => () => { post(`/api/runs/${id}/${what}`).catch(() => {}); };

/** One part of a request that was split. Its helper's own work is inside, for as long as the app remembers it. */
function PartRow({ step }: { step: StepRun }) {
  const run = useContext(Helpers)[step.part!];
  const paused = run?.state === "paused", busy = step.state === "running";
  const doing = paused ? `Paused while you use ${run.app ?? "this app"}` : busy && run ? run.steps.findLast((s) => s.state === "running")?.label ?? (run.app ? `Looking at ${run.app}` : "Starting") : step.detail;
  const rounds = run ? timeline(run).flatMap((it) => (it.kind === "work" ? it.rounds : [])) : [];
  return (<>
    <details className="round part">
      <summary>
        <Mark state={paused ? "waiting" : step.state} />
        <span className="title">{step.label}{doing && <span className="hint">{doing}</span>}</span>
        {step.ms !== undefined && <span className="num">{span(step.ms)}</span>}
        <Icon name="chevron" />
      </summary>
      <div className="rounds">{rounds.length ? rounds.map((r) => <RoundRow key={r.key} thought={r.thought} steps={r.steps} title={roundTitle(r)} show={false} />) : <span className="hint">No details</span>}</div>
    </details>
    {step.state === "blocked" && <div className="actions"><button className="gbtn" onClick={send(step.part!, "deny")}>Skip</button><button className="gbtn solid" onClick={send(step.part!, "confirm")}>Allow</button></div>}
    {paused && <div className="actions"><button className="gbtn" onClick={send(step.part!, "resume")}>Resume</button></div>}
  </>);
}

const RoundRow = memo(function RoundRow({ thought, steps, title, show }: { thought?: Thought; steps: StepRun[]; title: string; show: boolean }) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? show;
  const phases = phasesOf(thought, steps), slow = slowReason(phases);
  if (steps[0]?.part) return <div className="parts"><div className="hint">Split into {steps.length} parts, done at the same time</div>{steps.map((s) => <PartRow key={s.id} step={s} />)}</div>;
  return (
    <details className="round" open={open}>
      <summary onClick={(e) => { e.preventDefault(); setChoice(!open); }}>
        <Mark state={roundState(steps)} />
        <span className="title">{title}{slow && !open && <span className="hint">{slow}</span>}</span>
        {steps.length > 0 && <span className="hint">{count(steps.length)}</span>}
        <span className={slow ? "num wait" : "num"}>{span(workMs(phases))}</span>
        <Icon name="chevron" />
      </summary>
      {open && <ChainOfThought thought={thought} steps={steps} />}
    </details>
  );
// timeline groups the same step objects into new arrays on each live update.
}, (a, b) => a.thought === b.thought && a.show === b.show && a.title === b.title
  && a.steps.length === b.steps.length && a.steps.every((step, i) => step === b.steps[i]));

function WorkCard({ rounds, state, now }: { rounds: Round[]; state: string; now?: Now }) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const busy = BUSY.has(state), open = choice ?? busy;
  const last = rounds.at(-1);
  const steps = rounds.reduce((n, r) => n + r.steps.length, 0);
  const phases = rounds.flatMap((r) => phasesOf(r.thought, r.steps)), went = whereItWent(phases);
  return (
    <details className="work" open={open}>
      <summary onClick={(e) => { e.preventDefault(); setChoice(!open); }}>
        <Mark state={state === "review" ? "blocked" : state === "paused" ? "waiting" : busy ? "running" : state === "failed" ? "failed" : state === "stopped" ? "skipped" : "done"} />
        <span className="title">{state === "review" ? "Waiting for you" : state === "paused" ? "Paused" : busy ? "Working" : `Worked for ${span(workMs(phases), true)}`}
          {went && <span className="hint">{went}</span>}</span>
        <span className="hint">{steps ? count(steps) : ""}</span>
        <Icon name="chevron" />
      </summary>
      {open && <div className="rounds">
        {rounds.map(r => <RoundRow key={r.key} thought={r.thought} steps={r.steps} title={roundTitle(r)} show={state === "review" && r === last} />)}
        {busy && state !== "review" && !last?.steps.some((s) => s.part && s.state === "running") && <LiveStep now={now} step={last?.steps.find((s) => s.state === "running")?.label} />}
      </div>}
    </details>
  );
}

const Bubble = memo(({ message: m }: { message: Message }) => (
  <div className={`message ${m.role}`}>
    {m.before && <div className="hint">Heard just before: "{m.before}"</div>}
    {m.text && <div className="bubble" data-kind={m.kind}>{m.text}</div>}
    {m.card && <CompareCard card={m.card} />}
  </div>
));

/** What was added to its memory after the last request, so you see that and what it remembers. */
function Remembered({ run, onNotes, onLasting }: { run: Run; onNotes?: () => void; onLasting?: () => void }) {
  const { notes, lasting } = run.remembered!;
  const line = (title: string, texts: string[], open?: () => void) => texts.length > 0 &&
    <button className="remembered" onClick={open}><Icon name="book" /><span>{title}: {texts[0]}{texts.length > 1 && ` (and ${texts.length - 1} more)`}</span></button>;
  return <div role="status">{line("Remembered in this chat", notes, onNotes)}{line("Learned for later", lasting, onLasting)}</div>;
}

const NONE = {};
export const Thread = memo(function Thread({ run, helpers = NONE, onNotes, onLasting }: { run: Run; helpers?: Record<string, Run>; onNotes?: () => void; onLasting?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const items = timeline(run);
  // Work that has only just begun has no rounds yet, but there is already something to say.
  const lastWork = items.findLastIndex((it) => it.kind === "work"), lastAsk = items.findLastIndex((it) => it.kind === "message" && it.message.role === "user");
  const fresh = BUSY.has(run.state) && lastWork < lastAsk;
  const blocked = run.steps.find((s) => s.state === "blocked" && !s.part);
  const act = (what: string, body?: unknown) => () => { post(`/api/runs/${run.id}/${what}`, body).catch(() => {}); };
  useEffect(() => {
    const el = box.current;
    if (el && (pinned.current || run.state === "review")) el.scrollTop = el.scrollHeight;
  }, [run.messages.length, run.steps.length, run.thoughts?.length, run.state, run.remembered?.t]);
  return (<Helpers.Provider value={helpers}>
    <div ref={box} className="thread" onScroll={(e) => {
      const el = e.currentTarget;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    }}>
      {items.map((it, i) => it.kind === "message" ? <Bubble key={it.key} message={it.message} />
        : <WorkCard key={it.key} rounds={it.rounds} state={i === lastWork && !fresh ? run.state : "done"} now={i === lastWork && !fresh ? run.now : undefined} />)}
      {fresh && <WorkCard key="fresh" rounds={[]} state={run.state} now={run.now} />}
      {run.error && run.messages.at(-1)?.text !== run.error && <div className="message agent"><div className="bubble" data-kind="error">{run.error}</div></div>}
      {run.error && /desktop access is off/i.test(run.error) && (
        <div className="actions"><button className="gbtn" onClick={() => post("/api/access", { on: true }).then(act("continue", { text: "Desktop access is on now, try again." }))}>Turn on and retry</button></div>)}
      {run.remembered && !BUSY.has(run.state) && run.remembered.t > (run.messages.findLast((m) => m.role === "user")?.t ?? 0) && <Remembered run={run} onNotes={onNotes} onLasting={onLasting} />}
      {run.state === "paused" && <div className="status" role="status"><Icon name="pause" />Paused while you use the computer. Press Resume, or type what to do next.</div>}
      {run.state === "review" && !blocked && (
        <div className="actions">
          <button className="gbtn" onClick={act("stop")}>Cancel</button>
          <button className="gbtn solid" onClick={act("approve")}>Approve and run</button>
        </div>)}
      {blocked && (
        <div className="actions">
          <span className="ask-first">{blocked.detail}</span>
          <button className="gbtn" onClick={act("deny")}>Skip</button>
          <button className="gbtn solid" onClick={act("confirm")}>Allow</button>
        </div>)}
    </div>
  </Helpers.Provider>);
});
