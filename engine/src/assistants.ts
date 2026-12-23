// Assistants installed on this computer and signed in with your own account: Claude Code, Codex and
// Antigravity. Each one only plans here: it gets no tools, runs in an empty folder, and is kept warm so
// a step does not wait for it to start.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { log } from "./log.ts";
import { levels, type ModelInfo } from "./models.ts";
import { imageType, levelOf, type Effort } from "./opencode-server.ts";

export type AssistantKind = "claude-code" | "codex" | "antigravity";
export interface Answer { text: string; inputTokens?: number; outputTokens?: number }
interface Ask { model: string; system: string; user: string; effort: Effort; imagePng?: string; signal?: AbortSignal; /** Keep no process ready for another one like it. */ once?: boolean }

const TOOL: Record<AssistantKind, { name: string; bin: () => string; signIn: string }> = {
  "claude-code": { name: "Claude Code", bin: () => process.env.OV_CLAUDE ?? "claude", signIn: "Run claude in a terminal and sign in." },
  codex: { name: "Codex", bin: () => process.env.OV_CODEX ?? "codex", signIn: "Run codex login in a terminal." },
  antigravity: { name: "Antigravity", bin: () => process.env.OV_ANTIGRAVITY ?? "agy", signIn: "Run agy in a terminal and sign in." },
};
export const isAssistant = (kind: string): kind is AssistantKind => kind in TOOL;

const HOME = path.join(os.homedir(), ".openvelocity", "assistants");
const running = new Set<ChildProcess>();
process.on("exit", () => running.forEach((p) => p.kill()));

/** Started in an empty folder, without settings another assistant's session may have left in the environment. */
function launch(kind: AssistantKind, args: string[]): ChildProcess {
  const cwd = path.join(HOME, kind);
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX_|ANTHROPIC_|GIT_)/.test(k)));
  const p = spawn(TOOL[kind].bin(), args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  running.add(p);
  p.stdin!.on("error", () => {}); // it ended early: the exit is reported instead
  p.on("close", () => running.delete(p));
  p.on("error", () => running.delete(p));
  return p;
}

const NOTICE = /quota|usage limit|rate.?limit|limit reached|hit your .*limit|usage credits|not logged in|not signed in|please (log|sign) ?in|unauthori[sz]ed/i;
/** What went wrong, in words you can act on. */
function problem(kind: AssistantKind, error: unknown): Error {
  const { name, signIn } = TOOL[kind];
  const e = error as { code?: string; message?: string };
  const text = String(e?.message ?? error ?? "").replace(/\s+/g, " ").trim();
  if (e?.code === "ENOENT") return new Error(`${name} is not installed. Install it, or pick another provider in Settings > Planner.`);
  if (/usage limit|rate.?limit|quota|limit reached|usage credits|hit your .*limit/i.test(text)) return new Error(`${name}: ${text.slice(0, 220).replace(/\.?$/, ".")} Pick another provider in Settings > Planner.`);
  if (/not logged in|log ?in|sign ?in|unauthori[sz]ed|authenticat|\b401\b/i.test(text)) return new Error(`${name} is not signed in. ${signIn}`);
  return new Error(`${name}: ${text.slice(0, 300) || "no answer"}`);
}

/** Line-based JSON requests and notifications over a process that stays open. */
class Peer {
  proc: ChildProcess;
  ready: Promise<unknown> = Promise.resolve();
  listeners = new Set<(method: string, params: any) => void>();
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: unknown) => void }>();
  private id = 0;
  private notes = "";
  private kind: AssistantKind;

  constructor(kind: AssistantKind, args: string[], refuse: (method: string) => unknown, gone: () => void) {
    this.kind = kind;
    this.proc = launch(kind, args);
    this.proc.stderr!.on("data", (d) => { this.notes = (this.notes + d).slice(-2000); });
    const end = (e: unknown) => { gone(); for (const w of this.waiting.values()) w.reject(e); this.waiting.clear(); this.listeners.forEach((f) => f("closed", {})); };
    this.proc.on("error", end);
    this.proc.on("close", (code) => { log("assistant.exit", { kind, code }); end(new Error(this.notes || `it stopped (${code})`)); });
    createInterface({ input: this.proc.stdout! }).on("line", (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.method && m.id !== undefined) this.write({ id: m.id, ...(refuse(m.method) as object) }); // it wants something: never here
      else if (m.method) this.listeners.forEach((f) => f(m.method, m.params ?? {}));
      else if (m.id !== undefined) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.reject(new Error(String(m.error.data?.message ?? m.error.data?.details ?? m.error.message ?? JSON.stringify(m.error)))); else w?.resolve(m.result ?? {});
      }
    });
  }
  private write(m: object): void { this.proc.stdin!.write(JSON.stringify(this.kind === "antigravity" ? { jsonrpc: "2.0", ...m } : m) + "\n"); }
  notify(method: string, params?: object): void { this.write({ method, params }); }
  request(method: string, params: object): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.write({ id, method, params }); });
  }
}

const peers = new Map<AssistantKind, Peer>();
const CLIENT = { name: "openvelocity", title: "OpenVelocity", version: "0.1.0" };
async function peer(kind: "codex" | "antigravity"): Promise<Peer> {
  let p = peers.get(kind);
  if (!p) {
    const forget = () => { if (peers.get(kind) === p) peers.delete(kind); };
    const fresh = p = kind === "codex"
      ? new Peer(kind, ["app-server"], () => ({ error: { code: -32601, message: "Not available" } }), forget)
      : new Peer(kind, ["acp"], (m) => (m === "session/request_permission" ? { result: { outcome: { outcome: "cancelled" } } } : { error: { code: -32601, message: "Not available" } }), forget);
    peers.set(kind, p);
    p.ready = kind === "codex"
      ? p.request("initialize", { clientInfo: CLIENT }).then(() => fresh.notify("initialized"))
      : p.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT });
    if (kind === "antigravity") p.ready = p.ready.then(() => cleanOld(fresh)).catch((e) => { if (peers.get(kind) !== fresh) throw e; });
    p.ready.then(() => log("assistant.ready", { kind }), () => {});
  }
  await p.ready;
  return p;
}

/** Stop waiting as soon as the request is cancelled, and tell the assistant. */
async function cancellable<T>(work: Promise<T>, signal: AbortSignal | undefined, cancel: () => void): Promise<T> {
  if (!signal) return work;
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => { stop = () => { cancel(); reject(signal.reason); }; });
  if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  work.catch(() => {});
  try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener("abort", stop); }
}

// --- Codex: one server; every question is a thread of its own that is never saved.

interface CodexModel { id: string; name: string; efforts: { id: string; hint?: string }[]; images: boolean; isDefault: boolean }
let codexModels: Promise<CodexModel[]> | undefined;
function listCodex(): Promise<CodexModel[]> {
  codexModels ??= peer("codex").then((p) => p.request("model/list", {})).then((r) => (r.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({
    id: String(m.model ?? m.id), name: String(m.displayName ?? m.model ?? m.id), isDefault: Boolean(m.isDefault),
    efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => ({ id: String(e.reasoningEffort ?? e), hint: e.description })), images: !m.inputModalities || m.inputModalities.includes("image"),
  })));
  codexModels.catch(() => { codexModels = undefined; });
  return codexModels;
}
const NO_TOOLS = { mcp_servers: {}, project_doc_max_bytes: 0, web_search: "disabled", features: { shell_tool: false, unified_exec: false, apps: false, plugins: false } };

async function askCodex(q: Ask): Promise<Answer> {
  const [p, models] = await Promise.all([peer("codex"), listCodex().catch(() => [] as CodexModel[])]);
  const model = models.find((m) => (q.model ? m.id === q.model : m.isDefault));
  const wanted = levelOf(q.effort), effort = !model?.efforts.length || model.efforts.some((e) => e.id === wanted) ? wanted : model.efforts[0].id;
  const { thread } = await p.request("thread/start", { ephemeral: true, sandbox: "read-only", approvalPolicy: "never", baseInstructions: q.system, config: NO_TOOLS, ...(q.model ? { model: q.model } : {}) });
  let text = "", usage: any, turnId = "", ended = (_: any) => {};
  const done = new Promise<any>((r) => { ended = r; });
  const hear = (method: string, m: any) => {
    if (method === "closed") ended({ error: { message: "it stopped" } });
    if (m.threadId !== thread.id) return;
    if (method === "item/agentMessage/delta") text += m.delta ?? "";
    else if (method === "item/completed" && m.item?.type === "agentMessage" && m.item.text) text = m.item.text;
    else if (method === "thread/tokenUsage/updated") usage = m.tokenUsage?.last;
    else if (method === "turn/completed") ended(m.turn);
  };
  p.listeners.add(hear);
  try {
    const work = (async () => {
      const started = await p.request("turn/start", { threadId: thread.id, effort, input: [{ type: "text", text: q.user }, ...(q.imagePng ? [{ type: "image", url: `data:${imageType(q.imagePng)};base64,${q.imagePng}` }] : [])] });
      turnId = started.turn?.id ?? "";
      const turn = await done;
      if (turn?.error) throw new Error(turn.error.message ?? "the request failed");
      return { text, inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens };
    })();
    return await cancellable(work, q.signal, () => { if (turnId) p.request("turn/interrupt", { threadId: thread.id, turnId }).catch(() => {}); });
  } finally {
    p.listeners.delete(hear);
    p.request("thread/unsubscribe", { threadId: thread.id }).catch(() => {});
  }
}

// --- Antigravity: one server, a session per question. It saves every session and keeps a copy of the
// screenshot in a folder of its own, so both are deleted after use.

let leftovers: string[] = [], sweep: ReturnType<typeof setTimeout> | undefined;
const SAVED = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
function clean(): void {
  clearTimeout(sweep); sweep = undefined;
  const ids = leftovers.filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id));
  leftovers = [];
  if (!ids.length) return;
  // On its own, so it also finishes when the app is closing.
  const p = spawn(TOOL.antigravity.bin(), ["conversations", "clean", "--yes", ...ids], { stdio: "ignore", detached: true });
  p.on("error", (e) => log("assistant.cleanup_failed", { kind: "antigravity", count: ids.length, error: e }, "warn"));
  p.on("exit", (code) => { if (code) log("assistant.cleanup_failed", { kind: "antigravity", count: ids.length, code }, "warn"); });
  p.unref();
  for (const id of ids) fs.rmSync(path.join(SAVED, id), { recursive: true, force: true });
}
function discard(...sessions: string[]): void {
  leftovers.push(...sessions);
  sweep ??= setTimeout(clean, 1500);
}
/** Sessions of ours that an earlier run could not delete. Only the ones made in our own folder. */
async function cleanOld(p: Peer): Promise<void> {
  const cwd = fs.realpathSync(path.join(HOME, "antigravity"));
  const { sessions = [] } = await p.request("session/list", { cwd });
  const old = sessions.filter((s: any) => s.cwd === cwd).map((s: any) => String(s.sessionId));
  if (old.length) discard(...old);
}
interface Option { id: string; currentValue?: string; options?: { value: string; name?: string; description?: string }[] }
interface Session { sessionId: string; configOptions?: Option[] }
const openSession = async (p: Peer): Promise<Session> => p.request("session/new", { cwd: path.join(HOME, "antigravity"), mcpServers: [] });

async function askAntigravity(q: Ask): Promise<Answer> {
  const p = await peer("antigravity");
  const { sessionId } = await openSession(p);
  let text = "";
  const hear = (method: string, m: any) => {
    if (method === "session/update" && m.sessionId === sessionId && m.update?.sessionUpdate === "agent_message_chunk") text += m.update.content?.text ?? "";
  };
  p.listeners.add(hear);
  try {
    if (q.model) await p.request("session/set_config_option", { sessionId, configId: "model", value: q.model });
    await p.request("session/set_config_option", { sessionId, configId: "thought_level", value: levelOf(q.effort) })
      .catch((e) => log("assistant.effort_refused", { kind: "antigravity", error: e }, "warn"));
    const work = p.request("session/prompt", { sessionId, prompt: [{ type: "text", text: `${q.system}\n\nAnswer directly. Do not use any tools.\n\n${q.user}` }, ...(q.imagePng ? [{ type: "image", mimeType: imageType(q.imagePng), data: q.imagePng }] : [])] });
    const r = await cancellable(work, q.signal, () => p.notify("session/cancel", { sessionId }));
    if (!text && r.stopReason && r.stopReason !== "end_turn") throw new Error(`it stopped early (${r.stopReason})`);
    return { text };
  } finally {
    p.listeners.delete(hear);
    p.request("session/close", { sessionId }).catch(() => {}).finally(() => discard(sessionId));
  }
}

// --- Claude Code: a process answers one question, so the next one is started ahead of time.

interface Spare { proc: ChildProcess; notes: () => string; failed?: unknown }
const spares = new Map<string, Spare>();
const recent: string[] = []; // the kinds of question asked lately, most recent last
const KEEP = 2; // the next step, and the check that runs beside it
const IDLE_MS = 5 * 60_000;
let idle: ReturnType<typeof setTimeout> | undefined;
function closeSpares(): void { clearTimeout(idle); recent.length = 0; for (const s of spares.values()) s.proc.kill(); spares.clear(); }

function startClaude(q: Pick<Ask, "model" | "system" | "effort">): Spare {
  const proc = launch("claude-code", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--safe-mode", "--strict-mcp-config", "--tools", "",
    "--no-session-persistence", "--system-prompt", q.system, "--effort", levelOf(q.effort), ...(q.model ? ["--model", q.model] : [])]);
  let notes = "";
  const spare: Spare = { proc, notes: () => notes };
  proc.stderr!.on("data", (d) => { notes = (notes + d).slice(-2000); });
  proc.on("error", (e) => { spare.failed = e; });
  return spare;
}
const claudeKey = (q: Pick<Ask, "model" | "system" | "effort">) => JSON.stringify([q.model, q.effort, q.system]);
function keepWarm(q: Pick<Ask, "model" | "system" | "effort">): void {
  const key = claudeKey(q);
  if (recent.includes(key)) recent.splice(recent.indexOf(key), 1);
  recent.push(key);
  clearTimeout(idle);
  idle = setTimeout(closeSpares, IDLE_MS); // they hold memory, and starting one takes under a second
  idle.unref();
  while (recent.length > KEEP) { const old = recent.shift()!; spares.get(old)?.proc.kill(); spares.delete(old); }
  if (spares.has(key)) return;
  const spare = startClaude(q);
  spares.set(key, spare);
  spare.proc.on("close", () => { if (spares.get(key) === spare) spares.delete(key); });
}

async function askClaude(q: Ask): Promise<Answer> {
  const key = claudeKey(q);
  const { proc, notes, failed } = spares.get(key) ?? startClaude(q);
  spares.delete(key);
  if (failed) throw failed;
  const work = new Promise<Answer>((resolve, reject) => {
    createInterface({ input: proc.stdout! }).on("line", (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.type !== "result") return;
      const u = m.usage ?? {};
      if (m.is_error || typeof m.result !== "string") reject(new Error(String(m.result ?? m.errors?.join(" ") ?? m.subtype ?? "the request failed")));
      else resolve({ text: m.result, inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens });
    });
    proc.on("error", reject);
    proc.on("close", (code) => reject(new Error(notes() || `it stopped (${code})`)));
    proc.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: [
      ...(q.imagePng ? [{ type: "image", source: { type: "base64", media_type: imageType(q.imagePng), data: q.imagePng } }] : []), { type: "text", text: q.user }] } }) + "\n");
  });
  try {
    const answer = await cancellable(work, q.signal, () => {});
    if (!q.once) keepWarm(q);
    return answer;
  } finally { proc.kill(); }
}

// --- What the rest of the engine uses.

const ASK = { "claude-code": askClaude, codex: askCodex, antigravity: askAntigravity };
export async function ask(kind: AssistantKind, q: Ask): Promise<Answer> {
  q.signal?.throwIfAborted();
  let answer: Answer;
  try { answer = await ASK[kind](q); }
  catch (e) { throw q.signal?.aborted ? e : problem(kind, e); }
  if (!answer.text.trim()) throw problem(kind, "it sent an empty answer");
  // Some report a used-up plan or a missing login as if it were the answer. Every real answer here holds JSON.
  const text = answer.text.replace(/[^\p{L}\p{N}\p{P}\s]/gu, "").trim();
  if (!text.includes("{") && text.length < 600 && NOTICE.test(text)) throw problem(kind, text);
  return answer;
}

export async function takesImages(kind: AssistantKind, model: string): Promise<boolean> {
  if (kind !== "codex") return true;
  const models = await listCodex().catch(() => [] as CodexModel[]);
  return models.find((m) => (model ? m.id === model : m.isDefault))?.images ?? true;
}

/** Claude Code tells a program that opens a session which models the account has. Nothing is asked of a model. */
async function listClaude(): Promise<ModelInfo[]> {
  const proc = launch("claude-code", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--safe-mode", "--strict-mcp-config", "--tools", "", "--no-session-persistence"]);
  let notes = "", timer: ReturnType<typeof setTimeout> | undefined;
  proc.stderr!.on("data", (d) => { notes = (notes + d).slice(-2000); });
  try {
    const found = await new Promise<any[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("it did not list its models in time")), 15_000);
      proc.on("error", reject);
      proc.on("close", (code) => reject(new Error(notes || `it stopped (${code})`)));
      createInterface({ input: proc.stdout! }).on("line", (line) => {
        let m: any;
        try { m = JSON.parse(line); } catch { return; }
        if (m.type === "control_response") m.response?.response?.models ? resolve(m.response.response.models) : reject(new Error(m.response?.error ?? "it did not list its models"));
      });
      proc.stdin!.write(JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }) + "\n");
    });
    const standard = found.find((m) => m.value === "default")?.resolvedModel; // listed a second time under its own name
    const list = found.filter((m) => m.value !== "default"), first = list.find((m) => m.resolvedModel === standard);
    return list.map((m) => ({ id: String(m.value), name: String(m.displayName ?? m.value), isDefault: m === first, levels: levels(m.supportsEffort ? m.supportedEffortLevels ?? [] : []) }));
  } finally { clearTimeout(timer); proc.kill(); }
}

/** Every model with the levels it has. Antigravity shows them for the chosen model only, so each is chosen once. */
async function listAntigravity(): Promise<ModelInfo[]> {
  const p = await peer("antigravity"), { sessionId, configOptions } = await openSession(p);
  try {
    const option = (list: Option[] | undefined, id: string) => list?.find((o) => o.id === id);
    const model = option(configOptions, "model"), out: ModelInfo[] = [];
    for (const m of model?.options ?? []) {
      const now: Session = await p.request("session/set_config_option", { sessionId, configId: "model", value: m.value });
      const offered = option(now.configOptions ?? configOptions, "thought_level")?.options ?? [];
      out.push({ id: m.value, name: m.name ?? m.value, isDefault: m.value === model?.currentValue, levels: levels(offered.map((o) => ({ id: o.value, name: o.name, hint: o.description }))) });
    }
    return out;
  } finally { p.request("session/close", { sessionId }).catch(() => {}).finally(() => discard(sessionId)); }
}

async function codexList(): Promise<ModelInfo[]> {
  codexModels = undefined; // it may have changed since
  return (await listCodex()).map((m) => ({ id: m.id, name: m.name, isDefault: m.isDefault, levels: levels(m.efforts) }));
}

const LIST = { "claude-code": listClaude, codex: codexList, antigravity: listAntigravity };
/** Models the assistant itself offers to this account. */
export async function models(kind: AssistantKind): Promise<ModelInfo[]> {
  try { return await LIST[kind](); } catch (e) { throw problem(kind, e); }
}

/** Get ready without asking the model anything. */
export async function prepare(kind: AssistantKind, model: string, system: string, effort: Effort): Promise<void> {
  if (kind === "claude-code") keepWarm({ model, system, effort });
  else if (kind === "codex") await listCodex();
  else await peer(kind);
}

/** Close everything, for example after switching to another provider. */
export function stop(): void {
  closeSpares(); clean(); peers.clear(); codexModels = undefined;
  running.forEach((p) => p.kill());
}
