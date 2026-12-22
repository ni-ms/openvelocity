// Memory: everything the agent has learned (from research or after a mistake), grouped by app.
// Updates live as new lessons are learned or scored; each one can be edited or forgotten.
import { useEffect, useMemo, useState } from "react";
import { api, known, load, stream, until } from "./api";

interface Lesson { id: number; app: string; text: string; score: number; uses: number; created_at: number; last_used_at: number | null }

const ago = (t?: number | null) => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

export default function Lessons() {
  const [list, setList] = useState<Lesson[] | null>(() => known("/api/lessons") ?? null);
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");

  const refresh = () => load<Lesson[]>("/api/lessons").then(setList).catch(() => setList([]));
  useEffect(() => {
    refresh();
    return until(stream(["lessons"], refresh));
  }, []);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const g = new Map<string, Lesson[]>();
    for (const l of list ?? []) {
      if (needle && !`${l.app} ${l.text}`.toLowerCase().includes(needle)) continue;
      const k = l.app || "Any app";
      g.set(k, [...(g.get(k) ?? []), l]);
    }
    return [...g.entries()];
  }, [list, q]);

  const save = async (id: number) => { await api(`/api/lessons/${id}`, { method: "PUT", body: { text: draft } }); setEditing(null); refresh(); };
  const forget = (id: number) => api(`/api/lessons/${id}`, { method: "DELETE" }).then(refresh);
  const total = list?.length ?? 0;

  return (<>
    <p className="hint">What OpenVelocity worked out by researching or after a mistake. It uses these in later tasks and drops ones that keep failing.</p>
    {total > 0 && <input className="input" type="search" aria-label="Search memory" placeholder={`Search memory (${total} ${total === 1 ? "item" : "items"})`} value={q} onChange={(e) => setQ(e.target.value)} />}
    {list === null && <div className="empty">Loading</div>}
    {list && total === 0 && <div className="empty">Nothing saved yet. Items appear here after it researches something or recovers from a mistake.</div>}
    {total > 0 && groups.length === 0 && <div className="empty">Nothing matches "{q}".</div>}
    {groups.map(([app, items]) => (
      <section key={app} className="lessons">
        <h2>{app} <span className="hint">{items.length}</span></h2>
        <div className="group">
          {items.map((l) => (
            <div key={l.id} className="lesson">
              {editing === l.id ? (
                <form onSubmit={(e) => { e.preventDefault(); save(l.id); }}>
                  <input className="input" autoFocus aria-label="Memory text" value={draft} onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setEditing(null); } }} />
                  <button className="gbtn" type="button" onClick={() => setEditing(null)}>Cancel</button>
                  <button className="gbtn solid" type="submit" disabled={!draft.trim()}>Save</button>
                </form>
              ) : (<>
                <div className="lesson-text">{l.text}
                  <span className="hint">{l.score >= 2 ? "Proven" : l.score <= 0 ? "Doubtful" : "New"}, used {l.uses} {l.uses === 1 ? "time" : "times"}, learned {ago(l.created_at)}</span>
                </div>
                <button className="gbtn" onClick={() => { setEditing(l.id); setDraft(l.text); }}>Edit</button>
                <button className="gbtn" onClick={() => forget(l.id)}>Forget</button>
              </>)}
            </div>
          ))}
        </div>
      </section>
    ))}
  </>);
}
