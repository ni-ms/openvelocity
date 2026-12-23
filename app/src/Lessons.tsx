// Lasting memory: what the agent knows about you and has learned from its tasks, grouped by app.
// Updates live as things are learned or scored; each one can be edited or forgotten.
import { useEffect, useMemo, useState } from "react";
import { api, known, load, post, stream, until } from "./api";
import Icon from "./Icon";
import { AddMemory, MemoryRow } from "./MemoryRow";

interface Lesson { id: number; app: string; text: string; kind: string; score: number; uses: number; created_at: number; last_used_at: number | null }

const ago = (t?: number | null) => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};
const YOU = "About you";

interface Profile { id: string; name: string; choice: string; style: string; why?: string; before?: number; usualMs?: number; steps: number; slips: number }
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function reason(p: Profile): string {
  if (p.choice !== "auto") return "Your choice.";
  if (p.why === "start") return "Short ones, because it overthinks with full ones.";
  if (p.why === "slow") return `Short ones, because a step took it ${p.before ? seconds(p.before) : "too long"} with full ones.`;
  if (p.why === "no-gain") return "Full ones. Short ones were tried and were not faster.";
  if (p.why === "worse") return "Full ones. Short ones were tried and led to more mistakes.";
  return "Full ones. If this model turns out slow, it tries short ones and keeps them only if they help.";
}

/** What it learned about the model in use. Every model has its own, and none of it is used for another. */
function ModelMemory({ profile: p, rules, change, refresh }: { profile: Profile; rules: Lesson[]; change: (choice: string) => void; refresh: () => unknown }) {
  return (
    <section className="lessons">
      <h2>{p.name} <span className="hint">only for this model</span></h2>
      <div className="group">
        <div className="row">
          <label htmlFor="style">Instructions<span className="hint">{reason(p)}{p.steps > 0 && p.usualMs ? ` Usually ${seconds(p.usualMs)} per step, ${p.slips} of the last ${p.steps} had to be corrected.` : ""}</span></label>
          <div className="control"><span className="select"><select id="style" className="input" value={p.choice} onChange={(e) => change(e.target.value)}>
            <option value="auto">Automatic</option><option value="full">Full</option><option value="short">Short</option>
          </select><Icon name="chevron" point="down" /></span></div>
        </div>
        {rules.map((l) => <MemoryRow key={l.id} text={l.text} hint={`Learned from its mistakes ${ago(l.created_at)}`}
          save={(text) => api(`/api/lessons/${l.id}`, { method: "PUT", body: { text } }).then(refresh)} forget={() => api(`/api/lessons/${l.id}`, { method: "DELETE" }).then(refresh)} />)}
      </div>
    </section>
  );
}

export default function Lessons() {
  const [list, setList] = useState<Lesson[] | null>(() => known("/api/lessons") ?? null);
  const [q, setQ] = useState("");

  const [profile, setProfile] = useState<Profile | null>(() => known("/api/profile") ?? null);

  const refresh = () => Promise.all([load<Lesson[]>("/api/lessons").then(setList).catch(() => setList([])), load<Profile>("/api/profile").then(setProfile).catch(() => {})]);
  const change = (choice: string) => { api<Profile>("/api/profile", { method: "PUT", body: { choice } }).then(setProfile).catch(refresh); };
  useEffect(() => {
    refresh();
    return until(stream(["lessons"], refresh));
  }, []);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const g = new Map<string, Lesson[]>([[YOU, []]]); // always first
    for (const l of list ?? []) {
      if (l.kind === "model") continue; // shown with the model it belongs to
      if (needle && !`${l.app} ${l.text}`.toLowerCase().includes(needle)) continue;
      const k = l.kind === "user" ? YOU : l.app || "Any app";
      g.set(k, [...(g.get(k) ?? []), l]);
    }
    return [...g.entries()].filter(([, items]) => items.length);
  }, [list, q]);

  const total = list?.filter((l) => l.kind !== "model").length ?? 0;

  return (<>
    <p className="hint">What it knows about you and has worked out in your tasks. It uses this in every chat and drops ways that keep failing. What only matters in one chat is behind the book button there.</p>
    {profile && <ModelMemory profile={profile} rules={(list ?? []).filter((l) => l.kind === "model" && l.app === profile.id)} change={change} refresh={refresh} />}
    <AddMemory placeholder="Something it should always know" add={(text) => post("/api/lessons", { text }).then(refresh)} />
    {total > 5 && <input className="input" type="search" aria-label="Search memory" placeholder={`Search memory (${total} items)`} value={q} onChange={(e) => setQ(e.target.value)} />}
    {list === null && <div className="empty">Loading</div>}
    {list && total === 0 && <div className="empty">Nothing saved yet. After each request it adds what will help later.</div>}
    {total > 0 && groups.length === 0 && <div className="empty">Nothing matches "{q}".</div>}
    {groups.map(([app, items]) => (
      <section key={app} className="lessons">
        <h2>{app} <span className="hint">{items.length}</span></h2>
        <div className="group">
          {items.map((l) => <MemoryRow key={l.id} text={l.text}
            hint={l.kind === "user" ? `Saved ${ago(l.created_at)}` : `${l.score >= 2 ? "Proven" : l.score <= 0 ? "Doubtful" : "New"}, used ${l.uses} ${l.uses === 1 ? "time" : "times"}, learned ${ago(l.created_at)}`}
            save={(text) => api(`/api/lessons/${l.id}`, { method: "PUT", body: { text } }).then(refresh)} forget={() => api(`/api/lessons/${l.id}`, { method: "DELETE" }).then(refresh)} />)}
        </div>
      </section>
    ))}
  </>);
}
