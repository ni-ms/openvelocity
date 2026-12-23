// Reuse a local server and a planner without tools, separate from tool-enabled research.
// Uses the user's existing opencode login. Only listens on 127.0.0.1, behind opencode's own password.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { log } from "./log.ts";
import { levels, type ModelInfo } from "./models.ts";

export const SANDBOX = path.join(os.homedir(), ".openvelocity", "opencode-sandbox");
export const PLANNER_DIR = path.join(SANDBOX, "planner");
/** Reasoning levels some models accept although OpenCode does not list them (from providers.json). */
let extraVariants: Record<string, string[]> = {};
export function addVariants(list: Record<string, string[]>): void { extraVariants = list; }
export function preparePlanner(): void {
  fs.mkdirSync(PLANNER_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(PLANNER_DIR, "opencode.jsonc");
  const providers: Record<string, { models: Record<string, unknown> }> = {};
  for (const [model, levels] of Object.entries(extraVariants)) {
    const [provider, ...rest] = model.split("/");
    (providers[provider] ??= { models: {} }).models[rest.join("/")] = { variants: levels.map((id) => ({ id, settings: { reasoningEffort: id } })) };
  }
  const config = (system: string, more = {}) => JSON.stringify({ default_agent: "planner", agents: { planner: {
    mode: "primary", system, permissions: [{ action: "*", resource: "*", effect: "deny" }],
  } }, ...more });
  const system = "Return only JSON matching the request. The app that sent it carries out what the JSON says.";
  const current = config(system, { providers });
  // An earlier default said "Do not use tools", which models took to mean they can't act. Edited files are kept.
  const outdated = [config("Return only JSON matching the request. Do not use tools."), config(system)];
  if (!fs.existsSync(file)) fs.writeFileSync(file, current, { flag: "wx", mode: 0o600 });
  else if (outdated.includes(fs.readFileSync(file, "utf8"))) fs.writeFileSync(file, current);
}
const bin = () => process.env.OV_OPENCODE ?? "opencode";

interface Server { proc: ChildProcess; base: string; auth: string }

let server: Promise<Server> | null = null;
let live: ChildProcess | null = null; // sync handle so the server dies with the engine
process.on("exit", () => live?.kill());
const unsupportedVariants = new Set<string>();
const sessions = new Map<string, Promise<string>>(); // "model|variant" -> session id
/** How long the model may think: "quick" for ordinary steps, "careful" when something needs care, or a level the model itself offers. */
export type Effort = string;
const LEVELS: Record<string, string[]> = { quick: ["minimal", "low", ""], careful: ["low", ""] };
/** The level to ask other providers for. */
export const levelOf = (effort: Effort): string => ({ quick: "low", careful: "medium" })[effort] ?? effort;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

async function start(): Promise<Server> {
  preparePlanner();
  const port = await freePort();
  return new Promise((resolve, reject) => {
    const proc = spawn(bin(), ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: PLANNER_DIR, stdio: ["ignore", "pipe", "pipe"] });
    live = proc;
    let out = "", password = "", listening = false, ready = false;
    const timer = setTimeout(() => { proc.kill(); reject(new Error("opencode serve did not start within 20 seconds")); }, 20000);
    const check = (chunk: Buffer) => {
      if (ready) return;
      out = (out + chunk).slice(-4096);
      password ||= out.match(/server password\s+(\S+)/)?.[1] ?? "";
      listening ||= /server listening on/i.test(out);
      if (listening && password) {
        ready = true; out = "";
        clearTimeout(timer);
        log("opencode.ready", { port, pid: proc.pid });
        resolve({ proc, base: `http://127.0.0.1:${port}`, auth: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") });
      }
    };
    proc.stdout!.on("data", check);
    proc.stderr!.on("data", check);
    proc.on("error", (e) => { clearTimeout(timer); reject(new Error(`opencode not available: ${e.message}`)); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (!ready) reject(new Error(`opencode exited during startup (${code})`));
      log("opencode.exit", { code }, code ? "error" : "info");
      if (live === proc) { live = null; server = null; sessions.clear(); }
    });
  });
}

function getServer(): Promise<Server> {
  server ??= start().catch((e) => { server = null; throw e; });
  return server;
}

/** Base64 JPEG data always starts with these characters. */
export const imageType = (b64: string) => (b64.startsWith("/9j/") ? "image/jpeg" : "image/png");

export class OpenCodeResponseError extends Error {}
/** A used-up plan is something the person can act on, so say it plainly. */
function limitReached(error: any): string | undefined {
  const text = String(error?.message ?? "");
  return /limit/i.test(String(error?.type ?? "")) || /usage limit reached/i.test(text) ? `${text.split(". ")[0]}. Pick another model in Settings > Planner.` : undefined;
}

async function call(path: string, body: unknown, signal?: AbortSignal, method = "POST"): Promise<any> {
  const s = await getServer();
  const r = await fetch(s.base + path, { method, signal: signal ?? AbortSignal.timeout(60000), headers: { authorization: s.auth, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new OpenCodeResponseError(limitReached(j) ?? `opencode ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j.data ?? j;
}

async function createSession(model: string, variant: string, signal?: AbortSignal): Promise<string> {
  const [providerID, ...rest] = model.split("/");
  const d = await call("/api/session", { title: "openvelocity planner", model: { providerID, id: rest.join("/"), ...(variant ? { variant } : {}) }, location: { directory: PLANNER_DIR } }, signal);
  return String(d.id);
}

function session(model: string, variant: string): Promise<string> {
  const key = `${model}|${variant}`;
  let p = sessions.get(key);
  if (!p) {
    log("opencode.session", { model, variant });
    p = createSession(model, variant)
      .catch((e) => { sessions.delete(key); throw e; });
    sessions.set(key, p);
  }
  return p;
}

const listed = async (): Promise<any[]> => {
  const list = await call("/api/model?location%5Bdirectory%5D=" + encodeURIComponent(PLANNER_DIR), undefined, undefined, "GET");
  return Array.isArray(list) ? list : [];
};
/** Names and thinking levels of these models. The server's list fills in, and changes, for a moment after it starts. */
export async function modelInfo(ids: string[]): Promise<ModelInfo[]> {
  let found = new Map<string, any>();
  for (let i = 0; i < 20; i++) {
    found = new Map((await listed()).map((m) => [`${m.providerID}/${m.id}`, m]));
    if (ids.every((id) => found.has(id))) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return ids.map((id) => {
    const m = found.get(id);
    return { id, name: String(m?.name ?? id), group: id.split("/")[0], ...(Array.isArray(m?.variants) ? { levels: levels(m.variants.map((v: any) => String(v.id ?? v))) } : {}) };
  });
}

const imageSupport = new Map<string, Promise<boolean>>();
/** Does OpenCode list image input for this model? Unknown models are tried rather than silently downgraded. */
export function acceptsImages(model: string): Promise<boolean> {
  let known = imageSupport.get(model);
  if (!known) {
    known = (async () => {
      const [providerID, ...rest] = model.split("/"), id = rest.join("/");
      for (let i = 0; i < 12; i++) { // the list fills in shortly after the server starts
        const found = (await listed()).find((m: any) => m.providerID === providerID && m.id === id);
        if (found) return !Array.isArray(found.capabilities?.input) || found.capabilities.input.includes("image");
        await new Promise((r) => setTimeout(r, 200));
      }
      log("opencode.model_unknown", { model }, "warn");
      return true;
    })();
    imageSupport.set(model, known);
    known.catch(() => imageSupport.delete(model));
  }
  return known.catch(() => true);
}

const listeners = new Map<string, (delta: string) => void>(); // session id -> text as it is generated
let feed: Promise<void> | null = null;
/** One live event stream for the whole server. Without it, replies simply arrive when complete. */
function openFeed(): Promise<void> {
  feed ??= (async () => {
    const s = await getServer();
    const stop = new AbortController();
    const r = await fetch(s.base + "/api/event?types=session.text.delta", { headers: { authorization: s.auth }, signal: stop.signal });
    if (!r.ok || !r.body || !/event-stream/.test(r.headers.get("content-type") ?? "")) { stop.abort(); throw new Error(`events ${r.status}`); }
    void (async () => {
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of r.body as any) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let end; (end = buffer.search(/\r?\n\r?\n/)) >= 0;) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
          const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n");
          try { const e = JSON.parse(data); if (e.type === "session.text.delta") listeners.get(e.data.sessionID)?.(String(e.data.delta ?? "")); } catch { /* keep-alive */ }
        }
      }
    })().catch(() => {}).finally(() => { feed = null; });
  })();
  feed.catch(() => { feed = null; });
  return feed;
}

/** `generate` takes text only, so a screenshot goes through a one-off session, deleted afterwards. */
async function promptWithImage(model: string, variant: string, text: string, imagePng: string, signal?: AbortSignal, complete?: (text: string) => string | undefined): Promise<any> {
  const [sid] = await Promise.all([createSession(model, variant, signal), complete && openFeed().catch((e) => log("opencode.no_stream", { error: e }, "warn"))]);
  const url = `/api/session/${sid}`;
  let running = true, written = "";
  const early = new Promise<string>((resolve) => {
    if (complete) listeners.set(sid, (delta) => { written += delta; const enough = complete(written); if (enough) resolve(enough); });
  });
  try {
    await call(`${url}/prompt`, { text, files: [{ uri: `data:${imageType(imagePng)};base64,${imagePng}`, name: "screen" }] }, signal);
    const finished = call(`/api/experimental/session/${sid}/wait`, {}, signal).then(() => { running = false; });
    finished.catch(() => {});
    // As soon as the answer is complete, use it: anything the model writes after it is ignored anyway.
    const answered = await Promise.race([early, finished]);
    if (answered) return { text: answered };
    const list = await call(`${url}/message?order=desc&limit=10`, undefined, signal, "GET");
    const reply = (Array.isArray(list) ? list : []).find((m: any) => m.type === "assistant");
    const answer = (reply?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    if (!answer) throw new OpenCodeResponseError(limitReached(reply?.error) ?? `opencode image request failed: ${JSON.stringify(reply?.error ?? "no reply").slice(0, 300)}`);
    return { text: answer, tokens: reply.tokens };
  } finally {
    // Not tied to the caller's signal: the screenshot must not stay behind in session history.
    listeners.delete(sid);
    // Stopped meanwhile, also between the two: don't start it again only for this.
    const tidy = async (path: string, body: unknown, ms: number, method?: string) => { if (server) await call(path, body, AbortSignal.timeout(ms), method); };
    void (async () => {
      if (running) await tidy(`${url}/interrupt`, {}, 3000).catch(() => {});
      await tidy(url, undefined, 5000, "DELETE");
    })().catch((e) => log("opencode.cleanup_failed", { error: e }, "warn"));
  }
}

export interface Found { title?: string; url: string; content?: string }
let searchers: string[] | undefined; // the search services OpenCode offers, the one that worked last first
/** OpenCode's web search without a model in between: well under a second instead of ten or more. */
export async function search(query: string, signal?: AbortSignal): Promise<Found[]> {
  fs.mkdirSync(SANDBOX, { recursive: true, mode: 0o700 });
  const at = "?location%5Bdirectory%5D=" + encodeURIComponent(SANDBOX);
  const within = (ms: number) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  for (let i = 0; !searchers?.length && i < 15; i++) { // the list fills in shortly after the server starts
    if (i) await new Promise((r) => setTimeout(r, 200));
    const list = await call(`/api/websearch/provider${at}`, undefined, within(5000), "GET");
    searchers = Array.isArray(list) ? list.map((p: any) => String(p.id)) : [];
  }
  if (!searchers?.length) throw new Error("opencode offers no web search");
  let failed: unknown, answered = false;
  for (const id of [...searchers]) {
    try {
      const { results } = await call(`/api/websearch${at}`, { query, providerID: id }, within(8000));
      answered = true;
      if (!results?.length) continue;
      searchers = [id, ...searchers.filter((x) => x !== id)];
      return results;
    } catch (e) { signal?.throwIfAborted(); failed = e; }
  }
  if (!answered) throw failed;
  return [];
}

/** One planner reply, with an optional screenshot. Does not add to any lasting session history. */
export async function generate(model: string, prompt: string, signal?: AbortSignal, effort: Effort = "careful", imagePng?: string, complete?: (text: string) => string | undefined): Promise<{ text: string; inputTokens: number; outputTokens: number }> {
  const levels = process.env.OV_PLANNER_EFFORT ? [process.env.OV_PLANNER_EFFORT, ""] : LEVELS[effort] ?? [effort, ""];
  const request = async (v: string) => {
    signal?.throwIfAborted();
    if (imagePng) {
      const ask = () => promptWithImage(model, v, prompt, imagePng, signal, complete);
      // Now and then a model ends without a word. That is no reason to give up a whole task.
      return ask().catch((e) => { if (signal?.aborted || !/"no reply"$/.test(String(e?.message))) throw e; log("opencode.no_reply", { model }, "warn"); return ask(); });
    }
    const sid = await session(model, v);
    return call(`/api/session/${sid}/generate`, { prompt }, signal);
  };
  let d;
  for (const level of levels) {
    const key = `${model}|${level}`;
    if (level && unsupportedVariants.has(key)) continue;
    try { d = await request(level); break; }
    catch (e) {
      if (!level || signal?.aborted || !/Variant unavailable for/i.test(String(e))) throw e;
      unsupportedVariants.add(key); // try the next level, and don't ask for this one again
    }
  }
  const t = d.tokens ?? {};
  return { text: String(d.text ?? ""), inputTokens: (t.input ?? 0) + (t.cache?.read ?? 0), outputTokens: (t.output ?? 0) + (t.reasoning ?? 0) };
}

/** Start locally without consuming a generation on every app launch. */
export async function prepare(model: string): Promise<void> {
  await session(model, process.env.OV_PLANNER_EFFORT ?? "low");
  await acceptsImages(model);
}

/** Explicit benchmark warm-up includes one real generation. */
export async function warm(model: string): Promise<number> {
  const t0 = performance.now();
  await generate(model, "Reply with: ok");
  return performance.now() - t0;
}

export function stop(): void {
  live?.kill(); live = null;
  server = null; feed = null; sessions.clear(); imageSupport.clear(); searchers = undefined;
}
