// One remembered thing, and the line to add another. Used for the memory of a chat and for the lasting one.
import { useState, type FormEvent, type ReactNode } from "react";

/** The buttons wait for the engine. What you typed stays if saving fails. */
function useSaving() {
  const [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setErr("");
    try { await work(); return true; } catch (e: any) { setErr(e.message); return false; } finally { setBusy(false); }
  };
  return { err, busy, run };
}

export function MemoryRow({ text, hint, save, forget }: { text: string; hint?: ReactNode; save: (text: string) => Promise<unknown>; forget: () => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const { err, busy, run } = useSaving();
  const submit = async (e: FormEvent) => { e.preventDefault(); if (draft?.trim() && await run(() => save(draft.trim()))) setDraft(null); };
  return (
    <div className="lesson">
      {draft !== null ? (
        <form onSubmit={submit}>
          <input className="input" autoFocus aria-label="Memory text" value={draft} onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setDraft(null); } }} />
          <button className="gbtn" type="button" onClick={() => setDraft(null)}>Cancel</button>
          <button className="gbtn solid" type="submit" disabled={busy || !draft.trim()}>Save</button>
        </form>
      ) : (<>
        <div className="lesson-text">{text}{hint && <span className="hint">{hint}</span>}{err && <span className="error-text" role="alert">{err}</span>}</div>
        <button className="gbtn" aria-label={`Edit: ${text}`} onClick={() => setDraft(text)}>Edit</button>
        <button className="gbtn" aria-label={`Forget: ${text}`} disabled={busy} onClick={() => run(forget)}>Forget</button>
      </>)}
    </div>
  );
}

export function AddMemory({ placeholder, add }: { placeholder: string; add: (text: string) => Promise<unknown> }) {
  const [text, setText] = useState("");
  const { err, busy, run } = useSaving();
  const submit = async (e: FormEvent) => { e.preventDefault(); if (text.trim() && await run(() => add(text.trim()))) setText(""); };
  return (<>
    <form className="memory-add" onSubmit={submit}>
      <input className="input" aria-label={placeholder} placeholder={placeholder} value={text} autoComplete="off" onChange={(e) => setText(e.target.value)} />
      <button className="gbtn" type="submit" disabled={busy || !text.trim()}>Add</button>
    </form>
    {err && <span className="error-text" role="alert">{err}</span>}
  </>);
}
