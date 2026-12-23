// The short-term memory of one chat: what it keeps in mind until the chat ends. The planner gets the
// same list with every step. It updates live, and you can correct it.
import { api, type Run } from "./api";
import { AddMemory, MemoryRow } from "./MemoryRow";

export function ChatMemory({ run, keep, onLasting }: { run: Run; keep: (run: Run) => void; onLasting: () => void }) {
  const path = `/api/runs/${run.id}/memory`, notes = run.memory ?? [];
  const change = async (method: string, id = "", text?: string) => keep(await api<Run>(id ? `${path}/${id}` : path, { method, body: text === undefined ? undefined : { text } }));
  return (
    <section className="chat-memory" aria-label="Memory of this chat">
      <p className="hint">What it keeps in mind in this chat. It uses this in every step and updates it after each request.</p>
      {notes.length > 0 ? (
        <div className="group">
          {notes.map((n) => <MemoryRow key={n.id} text={n.text} hint={n.own && "From you"} save={(text) => change("PUT", n.id, text)} forget={() => change("DELETE", n.id)} />)}
        </div>
      ) : <div className="empty">Nothing yet. It fills in as you work together.</div>}
      <AddMemory placeholder="Something it should remember in this chat" add={(text) => change("POST", "", text)} />
      <button className="link" type="button" onClick={onLasting}>What it remembers in every chat</button>
    </section>
  );
}
