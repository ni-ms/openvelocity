// Full-screen, click-through overlay: one cursor per agent, edge glow, and draw-on-screen mode.
import { useEffect, useRef, useState } from "react";
import Icon, { Pointer } from "./Icon";
import { post, stream, tauri, onTauriEvent, until, type Cursor } from "./api";
import "./overlay.css";

const AG = ["var(--ag-1)", "var(--ag-2)", "var(--ag-3)", "var(--ag-4)"];
const STATE_COLOR: Record<string, string> = { waiting: "var(--wait)", error: "var(--rec)", paused: "var(--dim)" };
const STATE_WORD: Record<string, string> = { thinking: "thinking", waiting: "your turn", paused: "paused", error: "", done: "done" };

type Tool = "pen" | "arrow" | "box" | "highlight";
interface Mark { kind: Tool; color: string; pts: [number, number][] }
const COLORS = ["#ff4d4f", "#ffd400", "#4f8cff"];

export default function Overlay() {
  const [cursors, setCursors] = useState<Record<string, Cursor & { trail: [number, number][] }>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [waitingByRun, setWaitingByRun] = useState<Record<string, boolean>>({});
  const [drawing, setDrawing] = useState(false);

  useEffect(() => {
    return until(stream(["cursor", "cursor-gone", "selection", "run-state"], (m) => {
      if (m.type === "cursor") {
        const c: Cursor = m.cursor;
        setCursors((p) => {
          const prev = p[c.agent];
          const trail = prev?.trail ?? [];
          const moved = c.x !== null && (prev?.x !== c.x || prev?.y !== c.y);
          return { ...p, [c.agent]: { ...c, trail: moved ? [...trail, [c.x!, c.y!] as [number, number]].slice(-7) : trail } };
        });
      } else if (m.type === "cursor-gone") {
        setCursors((p) => (p[m.agent] ? { ...p, [m.agent]: { ...p[m.agent], hidden: true } } : p)); // fades first
        setTimeout(() => setCursors((p) => { const { [m.agent]: gone, ...rest } = p; return gone?.hidden ? rest : p; }), 250);
      } else if (m.type === "selection") setSelected(m.id);
      else if (m.type === "run-state") {
        const waits = m.run.state === "review" || m.run.state === "paused";
        setWaitingByRun(prev => (prev[m.run.id] === waits ? prev : { ...prev, [m.run.id]: waits }));
      }
    }));
  }, []);

  useEffect(() => {
    const off = until(onTauriEvent("ov://draw", () => setDrawing((d) => !d)));
    // Browser dev: Option+D also works when the overlay page itself has focus.
    const k = (e: KeyboardEvent) => { if (e.altKey && e.code === "KeyD") setDrawing((d) => !d); };
    window.addEventListener("keydown", k);
    return () => { off(); window.removeEventListener("keydown", k); };
  }, []);
  useEffect(() => { tauri("set_overlay_interactive", { on: drawing }); }, [drawing]);

  const list = Object.values(cursors).filter(c => c.owner === selected || c.mode === "background");
  // In the background the screen is yours: no glow, and the cursor fades where its window is covered.
  const front = list.some((c) => c.mode !== "background");
  const waiting = selected && waitingByRun[selected];
  const working = list.some((c) => c.state === "working" || c.state === "thinking");
  const edge = !front ? null : waiting ? "var(--wait)" : working ? "var(--ag-2)" : null;

  return (
    <div className={`ov-overlay${drawing ? " drawing" : ""}`}>
      <div className={edge ? "edge on" : "edge"} style={edge ? { ["--edge" as any]: edge } : undefined} />
      {list.map((c) => <AgentCursor key={c.agent} c={c} />)}
      {drawing && <DrawLayer onClose={() => setDrawing(false)} />}
    </div>
  );
}

function AgentCursor({ c }: { c: Cursor & { trail: [number, number][] } }) {
  if (c.x === null || c.y === null) return null;
  const col = STATE_COLOR[c.state] ?? AG[c.color % 4];
  const word = STATE_WORD[c.state];
  const label = c.state === "error" ? c.label : `${c.label}${word && c.state !== "working" ? `, ${word}` : ""}`;
  // Trail only across short hops, so jumps between strokes don't draw long lines.
  const hops: [number, number][] = [];
  for (let i = c.trail.length - 1; i >= 0; i--) { const p = c.trail[i], n = hops[0]; if (n && Math.hypot(p[0] - n[0], p[1] - n[1]) > 220) break; hops.unshift(p); }
  const pts = hops.map(([x, y]) => `${x},${y}`).join(" ");
  return (<>
    {c.state === "working" && !c.hidden && hops.length > 1 && (
      <svg className="trail" style={{ left: 0, top: 0 }} width="100%" height="100%" aria-hidden="true">
        <polyline points={pts} fill="none" stroke={col} strokeWidth="2.5" strokeDasharray="2 6" strokeLinecap="round" opacity=".8" />
      </svg>)}
    <div className={`cur st-${c.state}${c.hidden ? " away" : ""}`} style={{ transform: `translate3d(${c.x}px, ${c.y}px, 0)`, ["--c" as any]: col }} role="img" aria-label={`${c.name}: ${label}`}>
      {(c.state === "thinking" || c.state === "done") && <span className={`ring${c.state === "thinking" ? " pulse" : ""}`} />}
      <Pointer color={col} />
      <span className="tag"><b>{c.name}</b>{label}</span>
    </div>
  </>);
}

function DrawLayer({ onClose }: { onClose: () => void }) {
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0]);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const cur = useRef<Mark | null>(null);
  const [, force] = useState(0);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if ((e.metaKey || e.ctrlKey) && e.key === "z") setMarks((m) => m.slice(0, -1));
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const down = (e: React.PointerEvent) => {
    if ((e.target as Element).closest(".tools, .draw-panel")) return;
    cur.current = { kind: tool, color: tool === "highlight" ? "#ffd400" : color, pts: [[e.clientX, e.clientY]] };
    (e.target as Element).setPointerCapture?.(e.pointerId);
    force((n) => n + 1);
  };
  const move = (e: React.PointerEvent) => {
    const m = cur.current; if (!m) return;
    if (m.kind === "pen" || m.kind === "highlight") m.pts.push([e.clientX, e.clientY]); else m.pts[1] = [e.clientX, e.clientY];
    force((n) => n + 1);
  };
  const up = () => { const m = cur.current; cur.current = null; if (m && m.pts.length > 1) setMarks((p) => [...p, m]); force((n) => n + 1); };

  const send = async () => {
    if (!text.trim()) return;
    const sx = window.screenX, sy = window.screenY;
    const payload = marks.map((m) => {
      const xs = m.pts.map((p) => p[0] + sx), ys = m.pts.map((p) => p[1] + sy);
      return { kind: m.kind, color: m.color, bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
    });
    setStatus("Sending");
    try { await post("/api/ask", { text, marks: payload }); onClose(); }
    catch (e: any) { setStatus(e.message); }
  };

  const all = cur.current ? [...marks, cur.current] : marks;
  return (
    <div style={{ position: "fixed", inset: 0 }} onPointerDown={down} onPointerMove={move} onPointerUp={up}>
      <svg width="100%" height="100%" style={{ position: "absolute", inset: 0 }} aria-label="Your drawing">
        {all.map((m, i) => <MarkShape key={i} m={m} />)}
      </svg>
      <div className="tools" role="toolbar" aria-label="Drawing tools">
        {([["pen", "pen", "Pen"], ["arrow", "sent", "Arrow"], ["box", "box", "Box"], ["highlight", "highlight", "Highlighter"]] as const).map(([t, g, l]) =>
          <button key={t} className={`tb${tool === t ? " on" : ""}`} aria-label={l} title={l} onClick={() => setTool(t)}><Icon name={g} size={18} /></button>)}
        <span className="vs" />
        {COLORS.map((c) => <button key={c} className="tb" aria-label={`Colour ${c}`} onClick={() => setColor(c)}><span className="sw" style={{ background: c, borderColor: color === c ? "#fff" : "rgba(255,255,255,.4)" }} /></button>)}
        <span className="vs" />
        <button className="tb" aria-label="Undo" title="Undo (Cmd+Z)" onClick={() => setMarks((m) => m.slice(0, -1))}><Icon name="undo" size={18} /></button>
        <button className="tb" aria-label="Clear" title="Clear" onClick={() => setMarks([])}><Icon name="close" size={18} /></button>
        <span className="vs" />
        <span className="hint" style={{ padding: "0 8px" }}>Drawing. Press Esc to stop</span>
      </div>
      <div className="draw-panel">
        <div className="draw-head">
          <b>{marks.length ? `${marks.length} mark${marks.length > 1 ? "s" : ""} attached` : "Draw on anything"}</b>
          <span className="hint" role="status">{status || "Your marks go with the request as positions on screen"}</span>
        </div>
        <form className="ask" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <input autoFocus aria-label="Ask about your drawing" placeholder="What should I do with what you marked?" value={text} onChange={(e) => setText(e.target.value)} />
          <button className="gbtn solid" type="submit" disabled={!text.trim()}>Run</button>
        </form>
      </div>
    </div>
  );
}

function MarkShape({ m }: { m: Mark }) {
  const [a, b] = [m.pts[0], m.pts[m.pts.length - 1]];
  if (m.kind === "box") return <rect x={Math.min(a[0], b[0])} y={Math.min(a[1], b[1])} width={Math.abs(b[0] - a[0])} height={Math.abs(b[1] - a[1])} rx="6" fill="none" stroke={m.color} strokeWidth="4" />;
  if (m.kind === "arrow") {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), h = 16;
    const p1 = [b[0] - h * Math.cos(ang - 0.45), b[1] - h * Math.sin(ang - 0.45)], p2 = [b[0] - h * Math.cos(ang + 0.45), b[1] - h * Math.sin(ang + 0.45)];
    return <g stroke={m.color} strokeWidth="4" strokeLinecap="round" fill="none"><line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} /><polyline points={`${p1[0]},${p1[1]} ${b[0]},${b[1]} ${p2[0]},${p2[1]}`} strokeLinejoin="round" /></g>;
  }
  const d = m.pts.map((p, i) => `${i ? "L" : "M"}${p[0]} ${p[1]}`).join(" ");
  return m.kind === "highlight"
    ? <path d={d} fill="none" stroke={m.color} strokeWidth="22" strokeLinecap="round" strokeLinejoin="round" opacity=".32" />
    : <path d={d} fill="none" stroke={m.color} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />;
}
