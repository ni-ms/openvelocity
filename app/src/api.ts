// Engine connection: Tauri hands us {port, token}; in a plain browser use ?token=&port=.
export interface StepRun { /** The run doing it, for a part handed to a helper. */ part?: string; verified?: boolean; id: string; label: string; channel: string; state: string; ms?: number; detail?: string; sources?: string[]; after: string[]; startedAt?: number }
export interface Message { kind?: string; card?: import("./CompareCard").Card; before?: string; role: "user" | "agent"; text: string; t: number }
export type PhaseKind = "look" | "think" | "act" | "load" | "wait" | "lookup" | "check" | "you";
export interface Phase { kind: PhaseKind; ms: number; why?: string }
export interface Now { kind: PhaseKind; since: number; why?: string }
export interface Thought { phases?: Phase[]; check?: string; turn: number; t: number; ms: number; effort: string; app: string; image?: boolean; imageError?: string; say?: string; assumptions?: string[]; notes: string[]; plan: string[] }
export interface Note { id: string; text: string; t: number; own?: boolean }
export interface Session { id: string; request: string; state: string; at: number; last: string }
export interface Run { /** A helper: the task it does a part of. */ parent?: string; title?: string; app?: string; id: string; request: string; state: string; steps: StepRun[]; startedAt: number; totalMs?: number; error?: string; summary?: string; messages: Message[]; thoughts?: Thought[]; now?: Now; /** What this chat keeps in mind. */ memory?: Note[]; /** What the last look back added, here and for later. */ remembered?: { t: number; notes: string[]; lasting: string[] } }
export interface LiveState { on: boolean; ready: boolean; partial: string; heard: string; error: string }
export interface Cursor { agent: string; name: string; color: number; x: number | null; y: number | null; state: string; label: string; mode: string; runId: string; owner: string; hidden?: boolean }

const SYMBOLS: Record<string, string> = { "\u2026": "...", "\u00d7": "x", "\u2192": "->", "\u2190": "<-", "\u2318": "Cmd ", "\u2325": "Option ", "\u21e7": "Shift ", "\u2303": "Ctrl " };
/** Show typographic symbols and emoji from models and web pages as plain text. Letters of every language are kept. */
export function plain(text: string): string {
  if (!/[^\x00-\x7f]/.test(text)) return text;
  return text.replace(/[\u2018\u2019\u201a]/g, "'").replace(/[\u201c-\u201e\u00ab\u00bb]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2002-\u200a\u202f]/g, " ").replace(/^(\s*)[\u2022\u00b7\u25aa\u25cf]\s*/gm, "$1- ").replace(/\s+[\u00b7\u2022]\s+/g, ", ")
    .replace(/[\u2026\u00d7\u2190\u2192\u2318\u2325\u21e7\u2303]/g, c => SYMBOLS[c])
    .replace(/(?![\u00a9\u00ae\u2122])(?:[\u2713\u2717]|\p{Extended_Pictographic})[\ufe0e\ufe0f\u200d\u{1f3fb}-\u{1f3ff}]* ?/gu, "");
}
const plainStrings = (_key: string, value: unknown) => (typeof value === "string" ? plain(value) : value);

/** Keep the old object wherever nothing changed, so React can skip what stayed the same. */
export function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (!prev || !next || typeof prev !== "object" || typeof next !== "object" || Array.isArray(prev) !== Array.isArray(next)) return next;
  const old = prev as Record<string, unknown>, fresh = next as Record<string, unknown>, keys = Object.keys(fresh);
  let same = keys.length === Object.keys(old).length;
  for (const k of keys) {
    fresh[k] = share(old[k], fresh[k]);
    if (fresh[k] !== old[k]) same = false;
  }
  return same ? prev as T : next;
}

let connection: Promise<{ base: string; token: string }> | null = null;
export function connect(): Promise<{ base: string; token: string }> {
  return connection ??= (async () => {
    if (!(window as any).__TAURI_INTERNALS__) {
      const q = new URLSearchParams(location.search);
      return { base: `http://127.0.0.1:${q.get("port") ?? 47615}`, token: q.get("token") ?? "" };
    }
    const { invoke } = await import("@tauri-apps/api/core");
    for (const end = Date.now() + 10_000; Date.now() < end;) {
      const info = await invoke<{ port: number; token: string; ready: boolean }>("engine_info");
      if (info.ready) return { base: `http://127.0.0.1:${info.port}`, token: info.token };
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error("Engine did not start. Check that Node.js 22.6+ is installed.");
  })().catch((e) => { connection = null; throw e; });
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const c = await connect();
  const r = await fetch(c.base + path, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  // Settings and file paths go back to the engine, so they stay exactly as they are.
  const j = JSON.parse(await r.text(), /^\/api\/(settings|models|providers|logs)/.test(path) ? undefined : plainStrings);
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j as T;
}
/** What was loaded last, so that a view that opens again shows it at once instead of flashing "Loading". */
const seen = new Map<string, unknown>();
export const known = <T>(path: string): T | undefined => seen.get(path) as T | undefined;
export function remember<T>(path: string, value: T): T { seen.set(path, value); return value; }
export const load = async <T = any>(path: string): Promise<T> => remember(path, await api<T>(path));
export const post = <T = any>(path: string, body?: unknown) => api<T>(path, { method: "POST", body });

/** Live updates, limited to the message types this window uses. Reconnects by itself. */
export async function stream(topics: string[], onMsg: (m: any) => unknown, onClose?: () => void): Promise<() => void> {
  const c = await connect();
  let ws: WebSocket | null = null; let closed = false;
  const open = () => {
    if (closed) return;
    ws = new WebSocket(c.base.replace("http", "ws") + `/?token=${c.token}&topics=${topics.join(",")}`);
    const socket = ws;
    ws.onmessage = async (e) => {
      const m = JSON.parse(e.data, plainStrings);
      const handled = onMsg(m);
      if (m.ack) { await handled; socket.send(JSON.stringify({ ack: m.ack })); } // the engine is waiting for this
    };
    ws.onclose = () => { onClose?.(); if (!closed) setTimeout(open, 800); };
  };
  open();
  return () => { closed = true; ws?.close(); };
}

/** For effects: start something that resolves to its own cleanup, and clean up even if it resolves late. */
export function until(start: Promise<() => void>): () => void {
  let off: (() => void) | undefined, gone = false;
  start.then((f) => { if (gone) f(); else off = f; }).catch(() => {});
  return () => { gone = true; off?.(); };
}

export async function tauri<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
  if (!(window as any).__TAURI_INTERNALS__) return undefined;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export async function onTauriEvent<T = unknown>(name: string, fn: (payload: T) => void): Promise<() => void> {
  if (!(window as any).__TAURI_INTERNALS__) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<T>(name, (e) => fn(e.payload));
}

/** Move this window: ask the OS to drag it from where the mouse went down. */
export function startDrag(e: { button: number; preventDefault(): void }): void {
  if (e.button !== 0) return;
  e.preventDefault();
  import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().startDragging()).catch(() => {});
}
