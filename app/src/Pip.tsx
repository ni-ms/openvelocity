// Picture in picture: a small live view of the window the agent works in, with its cursor. It can sit
// anywhere, takes no keyboard, and never shows up in what the agent sees.
import { useEffect, useRef, useState } from "react";
import Icon, { Pointer } from "./Icon";
import { onTauriEvent, post, share, startDrag, stream, tauri, until, type Cursor } from "./api";
import "./pip.css";

interface State { open: boolean; run?: string; app?: string; frame?: [number, number, number, number] }
const HEAD = 34;

export default function Pip() {
  const [state, setState] = useState<State>({ open: false });
  const [image, setImage] = useState("");
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [status, setStatus] = useState("");
  const { frame } = state, ratio = frame && frame[2] ? frame[3] / frame[2] : 0.65;

  useEffect(() => until(stream(["pip", "pip-frame", "cursor", "run-state"], (m) => {
    if (m.type === "pip") setState((p) => share(p, m));
    else if (m.type === "pip-frame") setImage(m.image);
    else if (m.type === "cursor") setCursor(m.cursor);
    else if (m.type === "run-state") setStatus(m.run.state);
  })), []);

  // Keep the shape of the window it shows, whatever width you drag it to.
  const wanted = useRef(ratio);
  wanted.current = ratio;
  useEffect(() => {
    const fit = () => void tauri("fit_pip", { w: innerWidth, h: Math.round(innerWidth * wanted.current) + HEAD });
    fit();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resized = () => { clearTimeout(timer); timer = setTimeout(fit, 200); };
    const off = until(onTauriEvent("tauri://resize", resized));
    return () => { clearTimeout(timer); off(); };
  }, [ratio]);

  const at = cursor && frame && cursor.runId === state.run && cursor.x !== null && cursor.y !== null
    ? [(cursor.x - frame[0]) / frame[2], (cursor.y - frame[1]) / frame[3]] : null;
  const paused = status === "paused", doing = paused ? "Paused" : status === "review" ? "Waiting for you" : status === "done" ? "Done" : cursor?.label || "Working";
  return (
    <div className="pip" data-state={status}>
      <div className="pip-head" onMouseDown={(e) => { if (!(e.target as Element).closest("button")) startDrag(e); }}>
        <span className="pip-title"><b>{state.app ?? "Starting"}</b>{doing[0].toUpperCase() + doing.slice(1)}</span>
        <button className="pip-btn" aria-label="Show the window" onClick={() => post("/api/pip", { reveal: true }).catch(() => {})}><Icon name="sent" /></button>
        <button className="pip-btn" aria-label="Close" onClick={() => post("/api/pip", { close: true }).catch(() => {})}><Icon name="close" /></button>
      </div>
      <div className="pip-view" onMouseDown={startDrag}>
        {image ? <img src={`data:image/jpeg;base64,${image}`} alt={`Live view of ${state.app ?? "the window"}`} draggable={false} /> : <span className="hint">Waiting for the picture</span>}
        {at && at[0] >= 0 && at[0] <= 1 && at[1] >= 0 && at[1] <= 1 && cursor &&
          <span className="pip-cursor" style={{ left: `${at[0] * 100}%`, top: `${at[1] * 100}%` }}><Pointer color="var(--ag-2)" size={20} /></span>}
      </div>
    </div>
  );
}
