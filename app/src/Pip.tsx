// Picture in picture: a small live view of each window the agent works in, with its cursor. It can sit
// anywhere, takes no keyboard, and never shows up in what the agent sees.
import { useEffect, useRef, useState } from "react";
import Icon, { Pointer } from "./Icon";
import { onTauriEvent, post, share, startDrag, stream, tauri, until, type Cursor } from "./api";
import "./pip.css";

interface Tile { run: string; owner: string; title?: string; app: string; window: number; frame: [number, number, number, number] }
const COLORS = ["var(--ag-1)", "var(--ag-2)", "var(--ag-3)", "var(--ag-4)"];

/** Drawn on a canvas once decoded: changing the source of an image can show nothing for a moment. */
function Shot({ image, label }: { image?: string; label: string }) {
  const box = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!image) return;
    let gone = false;
    const next = new Image();
    next.src = `data:image/jpeg;base64,${image}`;
    next.decode().then(() => {
      const c = box.current;
      if (gone || !c) return;
      if (c.width !== next.naturalWidth || c.height !== next.naturalHeight) { c.width = next.naturalWidth; c.height = next.naturalHeight; }
      c.getContext("2d")!.drawImage(next, 0, 0);
    }, () => {});
    return () => { gone = true; };
  }, [image]);
  return <canvas ref={box} role="img" aria-label={label} />;
}

export default function Pip() {
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [images, setImages] = useState<Record<number, string>>({});
  const [cursors, setCursors] = useState<Record<string, Cursor>>({});
  const [states, setStates] = useState<Record<string, string>>({});
  const [on, setOn] = useState(false); // fades in with the first picture, and out before the window goes
  const box = useRef<HTMLDivElement>(null);
  const ready = tiles.some((t) => images[t.window]);
  useEffect(() => { if (ready) setOn(true); }, [ready]);

  useEffect(() => until(stream(["pip", "pip-frame", "cursor", "run-state"], (m) => {
    if (m.type === "pip") { if (m.open) setTiles((p) => share(p, m.tiles)); else setOn(false); }
    else if (m.type === "pip-frame") setImages((p) => ({ ...p, [m.window]: m.image }));
    else if (m.type === "cursor") setCursors((p) => ({ ...p, [m.cursor.runId]: m.cursor }));
    else if (m.type === "run-state") setStates((p) => (p[m.run.id] === m.run.state ? p : { ...p, [m.run.id]: m.run.state }));
  })), []);

  // The window is as high as what it shows, whatever width you drag it to.
  useEffect(() => {
    const fit = () => { if (box.current) void tauri("fit_pip", { w: innerWidth, h: box.current.offsetHeight }); };
    const ro = new ResizeObserver(fit);
    ro.observe(box.current!);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = until(onTauriEvent("tauri://resize", () => { clearTimeout(timer); timer = setTimeout(fit, 200); }));
    return () => { ro.disconnect(); clearTimeout(timer); off(); };
  }, []);

  const doing = (t: Tile) => {
    const text = states[t.run] === "paused" ? "Paused" : states[t.run] === "review" ? "Waiting for you" : states[t.run] === "done" ? "Done" : cursors[t.run]?.label || "Working";
    return text[0].toUpperCase() + text.slice(1);
  };
  const reveal = (t: Tile) => <button className="pip-btn" aria-label={`Show ${t.app}`} onClick={() => post("/api/pip", { reveal: t.run }).catch(() => {})}><Icon name="sent" /></button>;
  const one = tiles.length === 1 ? tiles[0] : undefined;
  return (
    <div className={on ? "pip on" : "pip"} ref={box}>
      <div className="pip-head" onMouseDown={(e) => { if (!(e.target as Element).closest("button")) startDrag(e); }}>
        <span className="pip-title">{one ? <><b>{one.app}</b>{doing(one)}</> : tiles.length ? <b>{tiles.length} windows at once</b> : <b>Starting</b>}</span>
        {one && reveal(one)}
        <button className="pip-btn" aria-label="Close" onClick={() => post("/api/pip", { close: true }).catch(() => {})}><Icon name="close" /></button>
      </div>
      <div className={tiles.length > 1 ? "pip-grid" : undefined}>
        {tiles.map((t) => {
          const c = cursors[t.run], [x, y, w, h] = t.frame, image = images[t.window], color = COLORS[(c?.color ?? 1) % 4];
          const at = c && c.x !== null && c.y !== null ? [(c.x - x) / w, (c.y - y) / h] : null;
          return (
            <div key={t.run} className="pip-tile" data-state={states[t.run]}>
              <div className="pip-view" style={{ aspectRatio: one ? `${w} / ${h}` : "16 / 10" }} onMouseDown={startDrag}>
                <div className="pip-shot" style={{ aspectRatio: `${w} / ${h}`, ...(w / h > 1.6 || one ? { width: "100%" } : { height: "100%" }) }}>
                  <Shot image={image} label={`Live view of ${t.app}`} />
                  {at && at[0] >= 0 && at[0] <= 1 && at[1] >= 0 && at[1] <= 1 && <span className="pip-cursor" style={{ left: `${at[0] * 100}%`, top: `${at[1] * 100}%` }}><Pointer color={color} size={20} /></span>}
                </div>
              </div>
              {!one && <div className="pip-label"><span className="pip-dot" style={{ background: color }} /><span className="pip-title"><b>{t.title ?? t.app}</b>{doing(t)}</span>{reveal(t)}</div>}
            </div>);
        })}
      </div>
    </div>
  );
}
