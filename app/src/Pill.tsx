// The small always-on-top bar. Click its text to type a request right there; the arrow (Option+Space)
// expands it into the panel, out of the corner it sits in.
// It folds up whenever a task starts working, so it never covers what is being done. Two levels:
// All tasks, and one task (or a new one) inside it. Back always goes up a level. Settings sit beside
// both, behind the gear in the bar.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { known, load, onTauriEvent, post, share, startDrag, stream, tauri, until, type LiveState, type Run, type Session } from "./api";
import { doing } from "./ChainOfThought";
import { ChatMemory } from "./ChatMemory";
import Hints from "./Hints";
import Icon, { Grip, Logo } from "./Icon";
import Settings, { showTab } from "./Settings";
import { KEYS, tip } from "./shortcuts";
import { BUSY, Thread } from "./Thread";
import "./panel.css";

type View = "task" | "tasks" | "settings";
const REPLY_SHOWN_MS = 5 * 60_000;
const WIDTH = { bar: 380, panel: 480 };
const CLOSE_MS = 180, HEIGHT_MS = 220; // as long as the panel takes to fade and to change height (panel.css)
let pipGone: ReturnType<typeof setTimeout> | undefined;
interface Anchor { up: boolean; right: boolean }

// The window grows with the panel, so the limit comes from the screen, not from the window.
document.documentElement.style.setProperty("--room", `${Math.max(320, screen.availHeight - 120)}px`);

export default function Pill() {
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const [live, setLive] = useState<LiveState | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false); // the panel is in the page: open, or still fading away
  const [roomy, setRoomy] = useState(false); // the window is large enough for it, so it can come in
  const [typing, setTyping] = useState(false); // in the bar itself
  const [view, setView] = useState<View>("task");
  const [notesOf, setNotesOf] = useState<string | null>(null); // the chat whose memory is shown instead of its messages
  const [err, setErr] = useState("");
  const [switching, setSwitching] = useState(false);
  const [anchor, setAnchor] = useState<Anchor>({ up: true, right: true });
  const root = useRef<HTMLDivElement>(null);
  const before = useRef<View>("task"); // where Settings goes back to
  // Loaded ahead, so the views that need them open complete.
  useEffect(() => { for (const path of ["/api/settings", "/api/providers", "/api/sessions"]) load(path).catch(() => {}); }, []);

  const session = selected ? runs[selected] : undefined;
  const showNotes = Boolean(session && notesOf === session.id);
  const active = session && BUSY.has(session.state) ? session : undefined;
  // The helpers of this task. The same object as before unless one of them changed, so the thread can skip redrawing.
  const last = useRef<Record<string, Run>>({});
  const helpers = last.current = share(last.current, Object.fromEntries(Object.values(runs).filter((r) => r.parent && r.parent === selected).map((r) => [r.id, r])));
  const keep = useCallback((run: Run) => setRuns((p) => {
    const next = share(p[run.id], run);
    return next === p[run.id] ? p : { ...p, [run.id]: next };
  }), []);

  useEffect(() => until(stream(["run", "selection", "live", "make-way", "pip"], (m) => {
    if (m.type === "run") keep(m.run);
    else if (m.type === "selection") setSelected(m.id);
    else if (m.type === "live") setLive((p) => share(p, m.live));
    else if (m.type === "pip") { // its window exists only while it is used, and fades before it goes
      clearTimeout(pipGone);
      if (m.open) void tauri("show_pip", { on: true }); else pipGone = setTimeout(() => void tauri("show_pip", { on: false }), 260);
    }
    else if (m.type === "make-way") return tauri("make_way", { area: m.area });
  }, () => { void tauri("make_way", { area: null }); void tauri("show_pip", { on: false }); })), [keep]); // never stay untouchable if the engine is gone
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) setOpen(false); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);

  // Resizing a window cannot be animated smoothly, so it never happens while something moves: the window
  // grows first and the panel then comes in, and it shrinks once the panel is gone.
  useEffect(() => {
    if (open) { setShown(true); setTyping(false); return; }
    const t = setTimeout(() => { setShown(false); setRoomy(false); }, CLOSE_MS);
    return () => clearTimeout(t);
  }, [open]);

  // Size the window to the content, once per frame and only when it really changed. The bar stays at the
  // edge of the screen it is nearest to, and the panel opens away from it. The panel changes height smoothly:
  // a window that has to grow does so first, and one that has to shrink waits until the panel has.
  const width = shown ? WIDTH.panel : WIDTH.bar;
  useEffect(() => {
    const bar = root.current!.querySelector<HTMLElement>(".pill-bar")!, body = root.current!.querySelector<HTMLElement>(".panel-body"), panel = body?.parentElement;
    let frame = 0, size = 0, wanted = 0, gone = false, later: ReturnType<typeof setTimeout> | undefined, moved: ReturnType<typeof setTimeout> | undefined;
    const place = async (h: number) => {
      size = h;
      const to = await tauri<Anchor>("fit_pill", { w: width, h });
      if (to && !gone) setAnchor((p) => share(p, to));
    };
    const fit = async () => {
      frame = 0;
      const inner = body ? body.offsetHeight + 2 : 0, h = bar.offsetHeight + 16 + (body ? inner + 8 : 0); // 2: its border
      if (h === wanted) return;
      wanted = h;
      clearTimeout(later);
      const settle = () => { if (panel && !gone) panel.style.height = `${inner}px`; };
      if (h < size) { settle(); later = setTimeout(() => void place(h), HEIGHT_MS); return; }
      await place(h);
      settle();
    };
    void fit().finally(() => { if (!gone && width === WIDTH.panel) setRoomy(true); });
    const ro = new ResizeObserver(() => { frame ||= requestAnimationFrame(() => void fit()); });
    ro.observe(bar); if (body) ro.observe(body);
    // Dragged somewhere else: the nearest edge may be another one now. The window then shows another side of
    // the page, so what is here is drawn there too before it switches, or it would be empty for a moment.
    const relocate = async () => {
      const el = root.current, to = size ? await tauri<Anchor>("fit_pill", { w: width, h: size, look: true }) : undefined;
      if (!el || !to || gone || (to.up === (el.dataset.up === "true") && to.right === (el.dataset.right === "true"))) return;
      const twin = el.cloneNode(true) as HTMLElement;
      for (const [name, on] of [["data-up", to.up], ["data-right", to.right]] as const) if (on) twin.setAttribute(name, "true"); else twin.removeAttribute(name);
      twin.classList.add("twin");
      twin.inert = true;
      el.after(twin);
      const drawn = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await drawn();
      await tauri("fit_pill", { w: width, h: size });
      if (!gone) setAnchor((p) => share(p, to));
      await drawn();
      twin.remove();
    };
    const off = until(onTauriEvent("tauri://move", () => { clearTimeout(moved); moved = setTimeout(() => void relocate(), 250); }));
    return () => { gone = true; ro.disconnect(); cancelAnimationFrame(frame); clearTimeout(later); clearTimeout(moved); off(); };
  }, [width]);

  // A new view comes in softly instead of all at once.
  useLayoutEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    root.current?.querySelector(".panel-body")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
  }, [view, selected, showNotes]);

  // Out of the way as soon as work starts, and back when a plan needs your approval.
  const working = active?.state === "planning" || active?.state === "running", approving = active?.state === "review" || Boolean(active?.steps.some((s) => s.part && s.state === "blocked"));
  useEffect(() => { if (working) setOpen(false); }, [working]);
  useEffect(() => { if (approving) { setView("task"); setNotesOf(null); setOpen(true); } }, [approving]);

  const openSession = useCallback(async (id: string | null, show = true) => {
    setSwitching(true); setErr("");
    try {
      const run = await post<Run | null>("/api/selection", { id });
      if (run) keep(run);
      setSelected(id);
    } catch (e: any) { setErr(e.message); }
    if (show) { setView("task"); setOpen(true); }
    setSwitching(false);
  }, [keep]);

  const send = useCallback(async (text: string, review: boolean, to = selected) => {
    setErr(""); setSwitching(true);
    try {
      // While it works, this redirects the running task; otherwise it continues the task.
      const run = await post<Run>(to ? `/api/runs/${to}/continue` : "/api/run", { text, review });
      keep(run); setSelected(run.id); setNotesOf(null);
      return true;
    } catch (e: any) { setErr(e.message); return false; }
    finally { setSwitching(false); }
  }, [selected, keep]);

  const newTask = <button className="gbtn" disabled={switching} {...tip("New task", KEYS.newTask)} onClick={() => openSession(null)}><Icon name="plus" />New task</button>;
  const back = useCallback(() => setView(before.current), []);
  const toggleSettings = () => {
    if (open && view === "settings") { back(); return; }
    before.current = open ? view : "task";
    setView("settings"); setOpen(true);
  };
  const openNotes = useCallback(() => setNotesOf(selected), [selected]);
  const openLasting = useCallback(() => { before.current = "task"; showTab("Memory"); setView("settings"); }, []);
  const toggle = () => { if (!open) setView("task"); setOpen(!open); };

  // The bar's text: type there. With the task open, its own box is the place.
  const type = () => {
    const box = root.current?.querySelector<HTMLElement>(".composer textarea");
    if (open && box) box.focus();
    else if (open) { setView("task"); } // its box takes the keyboard when it appears
    else { setErr(""); setTyping(true); }
  };
  // A task that is working or waiting for you gets what you type. Otherwise it is a new one.
  const inUse = active ?? (session?.state === "asking" ? session : undefined);
  const enter = async (text: string) => {
    const sent = await send(text, dryRun, inUse?.id ?? null);
    setTyping(false);
    return sent;
  };

  const keys = useRef<Record<string, () => void>>({});
  keys.current = {
    "toggle-panel": toggle,
    mic: () => { void post("/api/live", { on: !live?.on }); },
    "new-task": () => { void openSession(null, open).then(() => { if (!open) setTyping(true); }); },
    tasks: () => { if (open && view === "tasks") setOpen(false); else { setView("tasks"); setOpen(true); } },
    settings: toggleSettings,
  };
  useEffect(() => {
    const off = Object.keys(keys.current).map((name) => until(onTauriEvent(`ov://${name}`, () => keys.current[name]())));
    return () => off.forEach((f) => f());
  }, []);

  return (
    <div className="pill-win" ref={root} data-up={anchor.up || undefined} data-right={anchor.right || undefined} data-open={(open && roomy) || undefined}
      style={{ width, "--bar": `${WIDTH.bar - 16}px`, "--panel": `${WIDTH.panel - 16}px` } as CSSProperties}>
      <Bar live={live} session={session} active={active} open={open} up={anchor.up} settings={open && view === "settings"} toggleSettings={toggleSettings} toggle={toggle}
        typing={typing} setTyping={setTyping} type={type} enter={enter} waits={Boolean(inUse)} err={open ? "" : err} />
      <Hints />
      {shown && (
        <main className="panel" data-view={view} inert={!open}>
          <div className="panel-body">
          {view === "settings" ? <Settings onBack={back} />
            : view === "tasks" ? (<>
              <div className="head">
                <h1>All tasks</h1>{newTask}
              </div>
              <TaskList onOpen={openSession} current={selected} />
            </>) : (<>
              <div className="head">
                <button className="gbtn plain square" aria-label="All tasks" {...tip("All tasks", KEYS.tasks)} onClick={() => setView("tasks")}><Icon name="chevron" point="left" /></button>
                <h1 title={session?.request}>{session?.request ?? "New task"}</h1>
                {session && <button className="gbtn notes" aria-pressed={showNotes} aria-label={`Memory of this chat, ${session.memory?.length ?? 0} items`} {...tip(showNotes ? "Back to the chat" : "What it remembers in this chat")}
                  onClick={() => setNotesOf(showNotes ? null : session.id)}><Icon name="book" />{session.memory?.length || null}</button>}
                {session && newTask}
              </div>
              {session && (showNotes ? <ChatMemory run={session} keep={keep} onLasting={openLasting} />
                : <Thread key={`thread-${session.id}`} run={session} helpers={helpers} onNotes={openNotes} onLasting={openLasting} />)}
              <Composer key={`composer-${selected}`} state={session?.state} disabled={switching} send={send} />
              {err && <div className="error-text" role="alert">{err}</div>}
            </>)}
          </div>
        </main>
      )}
    </div>
  );
}

/** Runs its own clock, so a ticking second never redraws the rest of the panel. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.round((now - since) / 1000));
  return <span className="num">{Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")}</span>;
}

/** The latest reply stays on the bar for a while. */
function useRecentReply(session?: Run) {
  const reply = session?.messages.findLast((m) => m.role === "agent");
  const [gone, setGone] = useState(0);
  useEffect(() => {
    if (!reply) return;
    const t = setTimeout(() => setGone(reply.t), Math.max(0, reply.t + REPLY_SHOWN_MS - Date.now()));
    return () => clearTimeout(t);
  }, [reply?.t]);
  return reply && reply.t !== gone ? reply : undefined;
}

/** One line to type in, where the bar's text was. What you typed stays there if you look away or sending fails. */
function Entry({ draft, setDraft, waits, enter, close }: { draft: string; setDraft: (t: string) => void; waits: boolean; enter: (text: string) => Promise<boolean>; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    if (await enter(text)) setDraft("");
  };
  return (
    <form className="bar-entry" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <input autoFocus aria-label={waits ? "Tell the task" : "New request"} placeholder={waits ? "Tell it what to change" : "What should I do?"} value={draft} readOnly={busy} autoComplete="off"
        onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (!draft.trim()) close(); }}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); close(); } }} />
      {draft.trim() && <button className="gbtn solid" disabled={busy}>{waits ? "Send" : "Run"}</button>}
    </form>
  );
}

/** Quick steps would make the text flicker: each one stays long enough to be read. What matters shows at once. */
function useSteady(text: string, urgent: boolean): string {
  const [shown, setShown] = useState(text), since = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const t = setTimeout(() => { since.current = Date.now(); setShown(text); }, urgent ? 0 : Math.max(0, since.current + 700 - Date.now()));
    return () => clearTimeout(t);
  }, [text, shown, urgent]);
  return urgent ? text : shown;
}

interface BarProps {
  live: LiveState | null; session?: Run; active?: Run; open: boolean; up: boolean; settings: boolean; toggle: () => void; toggleSettings: () => void;
  typing: boolean; setTyping: (on: boolean) => void; type: () => void; enter: (text: string) => Promise<boolean>; waits: boolean; err: string;
}
function Bar({ live, session, active, open, up, settings, toggle, toggleSettings, typing, setTyping, type, enter, waits, err }: BarProps) {
  const [draft, setDraft] = useState("");
  const reply = useRecentReply(session);
  const step = active?.steps.find((s) => s.state === "running" || s.state === "blocked") ?? active?.steps.findLast((s) => s.state === "done");
  const heard = live?.on && live.partial && live.partial !== "..." ? live.partial : "";
  const parts = active?.steps.filter((s) => s.part) ?? [], going = parts.filter((s) => s.state === "running" || s.state === "blocked");
  const asks = active?.state === "review" || going.some((s) => s.state === "blocked");
  const waiting = asks || active?.state === "paused";
  let mark = <Logo />, text = "Ask OpenVelocity", tone = "dim";
  if (err || live?.error) { mark = <span className="mark bad"><Icon name="alert" /></span>; text = err || live!.error; tone = "bad"; }
  else if (heard) { text = active ? `Hearing: "${heard}"` : heard; tone = ""; }
  else if (active) {
    text = active.state === "paused" ? "Paused, you have control" : asks ? "Check the next steps" : going.length ? `Working on ${going.length === 1 ? going[0].label : `${going.length} parts at once`}` : active.state === "planning" ? doing(active.now) : step?.label ?? "Working";
    tone = "";
  } else if (session?.state === "asking") { mark = <span className="mark wait"><Icon name="alert" /></span>; text = session.messages.at(-1)?.text || "Needs your answer"; tone = "wait asks"; }
  else if (live?.on && !reply) text = live.heard ? `Heard: "${live.heard}"` : live.ready ? "Listening" : "Starting mic";
  else if (reply) {
    const kind = reply.kind === "error" ? "bad" : reply.kind === "correction" ? "wait" : "good";
    mark = <span className={`mark ${kind}`}><Icon name={kind === "good" ? "check" : "alert"} /></span>;
    text = reply.text || reply.card?.title || "Done"; tone = "";
  }
  if (active && !live?.error && !err) mark = <span className={waiting ? "mark wait" : "mark"}><span className="live-dot" /></span>;

  const steady = useSteady(text, !active || waiting || tone === "bad" || Boolean(heard));

  // Stop means stop everything: the task and the always-on mic.
  const stop = () => {
    if (active) void post(`/api/runs/${active.id}/stop`);
    if (live?.on) void post("/api/live", { on: false });
  };
  const draw = async () => { await tauri("set_overlay_interactive", { on: true }); (await import("@tauri-apps/api/event")).emit("ov://draw"); };
  const talking = Boolean(live?.on);
  return (
    <div className="pill-bar">
      <Grip onMouseDown={startDrag} />
      {mark}
      {typing ? <Entry draft={draft} setDraft={setDraft} waits={waits} enter={enter} close={() => setTyping(false)} />
        : <button className={`bar-text ${tone}`} aria-description="Type a request" onClick={type}><span key={heard ? "heard" : steady}>{steady}</span></button>}
      {active && open && <Elapsed since={active.startedAt} />}
      {active?.state === "paused" && <button className="gbtn solid" onClick={() => post(`/api/runs/${active.id}/resume`)}>Resume</button>}
      {active && <button className="gbtn" {...tip("Stop", KEYS.stop)} onClick={stop}>Stop</button>}
      <button className={`gbtn square${talking ? " rec" : ""}`} aria-pressed={talking} aria-label="Listen to me"
        {...tip(talking ? (active ? "Mute the mic. The task goes on" : "Mute the mic") : active ? "Talk to steer this task" : "Talk to start or steer a task", KEYS.mic)}
        onClick={() => post("/api/live", { on: !talking })}><Icon name="mic" />{talking && live?.ready && <span className="mic-pulse" />}</button>
      {open && !active && <button className="gbtn square" aria-label="Draw on screen" {...tip("Draw on screen", KEYS.draw)} onClick={draw}><Icon name="pen" /></button>}
      {open && <button className="gbtn square" aria-pressed={settings} aria-label="Settings" {...tip(settings ? "Close settings" : "Settings", KEYS.settings)} onClick={toggleSettings}><Icon name="settings" size={20} /></button>}
      <button className="gbtn square" aria-label={open ? "Collapse" : "Expand"} aria-expanded={open} {...tip(open ? "Close" : "Open", KEYS.panel)} onClick={toggle}><Icon name="chevron" point={open === up ? "down" : "up"} /></button>
    </div>
  );
}

let dryRun = false; // kept while the app runs, across tasks

/** Typing only redraws this box, never the conversation above it. */
const Composer = memo(function Composer({ state, disabled, send }: { state?: string; disabled: boolean; send: (text: string, review: boolean) => Promise<boolean> }) {
  const [text, setText] = useState("");
  const [dry, setDry] = useState(dryRun);
  const box = useRef<HTMLTextAreaElement>(null);
  // Only take the keyboard when the person opens the panel, not when a spoken request switches tasks.
  useEffect(() => {
    const focus = () => box.current?.focus();
    if (document.hasFocus()) focus();
    window.addEventListener("focus", focus); // the shortcut can open the panel just before the window gets the keyboard
    return () => window.removeEventListener("focus", focus);
  }, []);
  useEffect(() => { const el = box.current; if (el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight}px`; } }, [text]);
  const busy = Boolean(state && BUSY.has(state));
  const submit = async () => {
    const t = text.trim();
    if (!t || disabled) return;
    if (await send(t, dry)) setText("");
  };
  const mode = (on: boolean) => { dryRun = on; setDry(on); };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="ask">
        <textarea ref={box} rows={1} aria-label={state ? "Reply" : "Request"} value={text} onChange={(e) => setText(e.target.value)}
          placeholder={!state ? "What should I do?" : busy ? "Change what it is doing" : state === "asking" ? "Answer the question" : "Reply or ask for something else"}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); } }} />
        <button className="gbtn solid" type="submit" disabled={disabled || !text.trim()}>{state ? (busy ? "Redirect" : "Send") : dry ? "Plan" : "Run"}</button>
      </div>
      <div className="composer-foot">
        <div className="seg" role="group" aria-label="Mode">
          <button type="button" aria-pressed={!dry} onClick={() => mode(false)}>Act</button>
          <button type="button" aria-pressed={dry} onClick={() => mode(true)}>Dry run</button>
        </div>
        <span className="hint">{dry ? "You approve the plan before it runs." : "Plans, then does it."}</span>
        <span className="hint keys"><span className="kb">Esc Esc</span> stops it</span>
      </div>
    </form>
  );
});

const STATE: Record<string, [string, string]> = { planning: ["Working", ""], running: ["Working", ""], review: ["Waiting for you", "wait"], paused: ["Paused", "wait"], asking: ["Needs your answer", "wait"], done: ["Done", "good"], failed: ["Failed", "bad"], stopped: ["Stopped", "dim"] };

function TaskList({ onOpen, current }: { onOpen: (id: string) => void; current: string | null }) {
  const [list, setList] = useState<Session[] | null>(() => known("/api/sessions") ?? null);
  const [err, setErr] = useState("");
  useEffect(() => { load<Session[]>("/api/sessions").then(setList, (e) => setErr(e.message)); }, []);
  if (err) return <div className="error-text" role="alert">{err}</div>;
  if (!list) return <div className="empty">Loading</div>;
  if (!list.length) return <div className="empty">No tasks yet. Start one with New task.</div>;
  return (
    <div className="tasks">
      {list.map((s) => {
        const [word, tone] = STATE[s.state] ?? [s.state, "dim"];
        return (
          <button key={s.id} className="task" aria-current={s.id === current || undefined} onClick={() => onOpen(s.id)}>
            <span className={`mark ${tone}`}>{BUSY.has(s.state) ? <span className="live-dot" /> : <Icon name={tone === "good" ? "check" : tone === "dim" ? "circle" : "alert"} />}</span>
            <span className="task-text"><span className="title">{s.request}</span>{s.last && s.last !== s.request && <span className="hint">{s.last}</span>}</span>
            <span className="hint">{word}, {ago(s.at)}</span>
            <Icon name="chevron" />
          </button>);
      })}
    </div>
  );
}

function ago(t: number): string {
  const ms = Date.now() - t;
  return ms < 60_000 ? "now" : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)} h ago` : `${Math.round(ms / 86_400_000)} d ago`;
}
