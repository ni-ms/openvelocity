import { spawn, execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ocServer from "./opencode-server.ts";
import { timed, log } from "./log.ts";
import * as assistants from "./assistants.ts";
import { config } from "./config.ts";
import { fromApi, type ModelInfo } from "./models.ts";
// Provider-independent LLM layer. Two wire formats cover every provider we target:
// OpenAI-compatible chat completions (any provider that speaks it)
// and Anthropic Messages. Assistants you are signed in to on this computer need no key at all.
export interface ProviderConfig {
  kind: "openai" | "anthropic" | "opencode" | assistants.AssistantKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  thinking?: Thinking;
  /** What a step usually takes this model, as far as known. */
  usualMs?: number;
  /** Send this many at once and use the first answer: for free models whose time varies widely. */
  race?: number;
  /** Asked only now and then: keep nothing ready for the next time. */
  once?: boolean;
}
/** How long to think before each step. auto: quickly, and longer when something needs care. Otherwise a level of the chosen model. */
export type Thinking = string;
export const effortFor = (thinking: Thinking | undefined, careful: boolean): ocServer.Effort =>
  thinking && thinking !== "auto" ? thinking : careful ? "careful" : "quick";
/** The saved level. Earlier versions had three of their own. */
export function readThinking(saved: unknown): Thinking {
  const level = typeof saved === "string" && /^[\w.-]{1,40}$/.test(saved) ? saved : "auto";
  return ({ quick: "low", balanced: "medium", thorough: "high" } as Record<string, string>)[level] ?? level;
}
/** Providers that use a login on this computer instead of a key and an address. */
export const ownLogin = (kind: string): boolean => kind === "opencode" || assistants.isAssistant(kind);

// OpenCode: a warm `opencode serve` (see opencode-server.ts), with the CLI as fallback. Uses the existing opencode login.

/** Provider list from providers.json (engine folder), overridable by ~/.openvelocity/providers.json. */
function loadPresets(): Record<string, { label: string; kind: ProviderConfig["kind"]; baseUrl: string; model: string; variants?: Record<string, string[]>; known?: Record<string, { style: "full" | "short"; usualMs?: number; race?: number }> }> {
  const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "providers.json");
  const user = path.join(os.homedir(), ".openvelocity", "providers.json");
  for (const f of [user, here]) { try { return JSON.parse(fs.readFileSync(f, "utf8")).providers; } catch { /* next */ } }
  return { custom: { label: "Custom OpenAI-compatible", kind: "openai", baseUrl: "", model: "" } };
}
export const PRESETS = loadPresets();
ocServer.addVariants(PRESETS.opencode?.variants ?? {});
/** Default opencode model: the "opencode" entry of providers.json. */
export const OPENCODE_DEFAULT_MODEL = PRESETS.opencode?.model ?? "";

/** Models the provider offers (GET {base}/models), so nothing is hardcoded in the app. */
export async function listModels(cfg: ProviderConfig): Promise<ModelInfo[]> {
  if (cfg.kind === "opencode") return ocServer.modelInfo(await opencodeModels());
  if (assistants.isAssistant(cfg.kind)) return assistants.models(cfg.kind);
  if (!cfg.baseUrl) return [];
  const headers: Record<string, string> = cfg.kind === "anthropic" ? { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${cfg.apiKey}` };
  const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/models" + (cfg.kind === "anthropic" ? "?limit=1000" : ""), { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`models ${r.status}`);
  const j: any = await r.json();
  return (j.data ?? j.models ?? []).map(fromApi).filter((m: ModelInfo) => m.id).sort((a: ModelInfo, b: ModelInfo) => a.name.localeCompare(b.name));
}

/** Must not read as "you can't act": the app performs whatever the JSON asks for. */
const JSON_ONLY = "Reply with the JSON object only, as plain text. The app reads it and carries it out.";
const jsonOnly = (system: string) => `${system}\n\n${JSON_ONLY}`;

const refused = new Set<string>(); // "address|model|setting": optional settings this model does not take
/** Optional settings make most models faster or tidier, but not every model takes them. Leave out what it refuses. */
async function postJson(cfg: ProviderConfig, path: string, headers: Record<string, string>, body: Record<string, unknown>, optional: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  for (;;) {
    const key = (name: string) => `${cfg.baseUrl}|${cfg.model}|${name}`;
    const extra = Object.fromEntries(Object.entries(optional).filter(([name]) => !refused.has(key(name))));
    const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + path, { method: "POST", signal, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ ...body, ...extra }) });
    const j: any = await r.json().catch(() => ({}));
    if (r.ok) return j;
    const said = JSON.stringify(j);
    const no = r.status === 400 || r.status === 422 ? Object.keys(extra).find((name) => said.includes(name) || (name === "output_config" && /effort/i.test(said))) : undefined;
    if (!no) throw new Error(`${cfg.kind === "anthropic" ? "anthropic" : "provider"} ${r.status}: ${said.slice(0, 300)}`);
    log("model.setting_refused", { model: cfg.model, setting: no }, "warn");
    refused.add(key(no));
  }
}

export interface ChatResult { text: string; ms: number; inputTokens?: number; outputTokens?: number }

/** Can this model take a screenshot with the prompt? OpenCode reports it per model. */
export const supportsImages = async (cfg: ProviderConfig): Promise<boolean> =>
  assistants.isAssistant(cfg.kind) ? assistants.takesImages(cfg.kind, cfg.model)
    : cfg.kind !== "opencode" || ocServer.acceptsImages(cfg.model || OPENCODE_DEFAULT_MODEL);

/** Get the planner ready without asking it anything. */
export async function prepare(cfg: ProviderConfig, system: string): Promise<void> {
  if (cfg.kind === "opencode") await ocServer.prepare(cfg.model);
  else if (assistants.isAssistant(cfg.kind)) await assistants.prepare(cfg.kind, cfg.model, jsonOnly(system), effortFor(cfg.thinking, false));
}

export function chat(cfg: ProviderConfig, system: string, user: string, signal?: AbortSignal, imagePng?: string, effort: ocServer.Effort = "careful", onSlow?: () => void, usable?: (result: ChatResult) => boolean): Promise<ChatResult> {
  const timeout = AbortSignal.timeout(90000);
  signal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const pace = `${cfg.kind}|${cfg.model}|${effort}|${system.length}`, t0 = performance.now();
  const after = cfg.kind === "opencode" ? patience(pace, cfg.usualMs, cfg.race) : 0;
  const race = cfg.kind === "opencode" ? cfg.race : 1;
  return timed("model.call", { kind: cfg.kind, model: cfg.model, effort, image: Boolean(imagePng), promptChars: system.length + user.length },
    async () => {
      const result = await hedged((s) => chatRaw(cfg, system, user, s, imagePng, effort), after, signal!, onSlow, race, usable);
      learnPace(pace, performance.now() - t0);
      return result;
    }, (r) => ({ replyChars: r.text.length, inputTokens: r.inputTokens, outputTokens: r.outputTokens }));
}

const paces = new Map<string, number[]>(); // how long the last answers to this kind of question took
export function learnPace(key: string, ms: number): void { paces.set(key, [...(paces.get(key) ?? []), ms].slice(-9)); }
/** How long to wait before asking again: well beyond the usual, because the same question can take a model 2 s or 40 s. */
export function patience(key: string, usualMs?: number, race = 1): number {
  const known = [...(paces.get(key) ?? [])].sort((a, b) => a - b);
  // For models already configured to race, a burst of stalls mustn't move the rescue
  // request tens of seconds out. The persisted pace is updated again after this task.
  const median = known[known.length >> 1];
  const usual = known.length < 3 ? usualMs : race > 1 && usualMs ? Math.min(median, usualMs) : median;
  return config.hedgeMs && usual ? Math.max(4000, usual * 2) : config.hedgeMs;
}

/** Model servers occasionally stall for many seconds. If the first request is slow, race a second one. */
export async function hedged<T>(send: (signal: AbortSignal) => Promise<T>, afterMs: number, signal: AbortSignal, onSlow?: () => void, atOnce = 1, usable?: (value: T) => boolean): Promise<T> {
  if (!afterMs && atOnce < 2) return send(signal);
  const stops: AbortController[] = [];
  const attempt = async () => {
    const c = new AbortController();
    stops.push(c);
    const live = AbortSignal.any([signal, c.signal]);
    const value = await send(live);
    // Don't cancel a competing answer for a malformed plan. If nothing better arrives
    // promptly, return the original so the normal correction and learning path runs.
    if (stops.length > 1 && usable && !usable(value)) await delay(750, undefined, { signal: live });
    return value;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = atOnce > 1 ? Promise.any(Array.from({ length: atOnce }, attempt)).catch((e) => { throw e.errors[0]; }) : attempt();
  try {
    if (!afterMs) return await first;
    const slow = new Promise<"slow">((r) => { timer = setTimeout(() => r("slow"), afterMs); });
    const winner = await Promise.race([first.then((value) => ({ value })), slow]);
    if (winner !== "slow") return winner.value;
    signal.throwIfAborted();
    log("model.hedge", { ms: afterMs });
    onSlow?.();
    return await Promise.any([first, attempt()]).catch((e) => { throw e instanceof AggregateError ? e.errors[0] : e; });
  } finally {
    clearTimeout(timer);
    stops.forEach((c) => c.abort()); // the slower request is cancelled
  }
}

async function chatRaw(cfg: ProviderConfig, system: string, user: string, signal?: AbortSignal, imagePng?: string, effort: ocServer.Effort = "careful"): Promise<ChatResult> {
  const t0 = performance.now();
  if (cfg.kind === "opencode") {
    // Warm HTTP server first; fall back to one-shot CLI if the server can't start.
    try {
      const r = await ocServer.generate(cfg.model || OPENCODE_DEFAULT_MODEL, `${system}\n\n${user}\n\n${JSON_ONLY}`, signal, effort, imagePng, firstObject);
      if (r.text) return { text: firstObject(r.text) ?? r.text, ms: performance.now() - t0, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    } catch (e) {
      if (signal?.aborted || (e instanceof ocServer.OpenCodeResponseError && !/^opencode (404|405)\b/.test(e.message))) throw e;
      log("model.fallback_cli", { error: e }, "warn");
    }
    return opencodeChat(cfg.model, system, user, signal, t0, imagePng);
  }
  if (assistants.isAssistant(cfg.kind)) {
    const r = await assistants.ask(cfg.kind, { model: cfg.model, system: jsonOnly(system), user, effort, imagePng, signal, once: cfg.once });
    return { ...r, ms: performance.now() - t0 };
  }
  if (cfg.kind === "anthropic") {
    const j = await postJson(cfg, "/messages", { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" },
      { model: cfg.model, max_tokens: 16000, system, messages: [{ role: "user", content: imagePng // thinking counts towards max_tokens
        ? [{ type: "image", source: { type: "base64", media_type: ocServer.imageType(imagePng), data: imagePng } }, { type: "text", text: user }]
        : user }] }, { output_config: { effort: ocServer.levelOf(effort) } }, signal);
    const text = (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    return { text, ms: performance.now() - t0, inputTokens: j.usage?.input_tokens, outputTokens: j.usage?.output_tokens };
  }
  const j = await postJson(cfg, "/chat/completions", { authorization: `Bearer ${cfg.apiKey}` }, {
    model: cfg.model,
    messages: [{ role: "system", content: system }, { role: "user", content: imagePng
      ? [{ type: "text", text: user }, { type: "image_url", image_url: { url: `data:${ocServer.imageType(imagePng)};base64,${imagePng}` } }]
      : user }],
  }, { temperature: 0, reasoning_effort: ocServer.levelOf(effort), response_format: { type: "json_object" } }, signal);
  return { text: j.choices?.[0]?.message?.content ?? "", ms: performance.now() - t0, inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
}

/** Shell commands and paths often come with a backslash that JSON does not know, such as \\( in find. It is meant literally. */
function parse(text: string): unknown {
  try { return JSON.parse(text); }
  catch (e) {
    const fixed = text.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g, (m) => (m === "\\" ? "\\\\" : m));
    if (fixed === text) throw e;
    return JSON.parse(fixed);
  }
}

export function extractJson(text: string): unknown {
  let body = text.trim();
  if (!body.startsWith("{")) body = body.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? body; // fences inside a JSON string are content
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("model returned no JSON");
  try { return parse(body.slice(start, end + 1)); }
  catch (e) {
    // Several objects: consecutive steps (do the first, then look again), or one corrected after some prose.
    const found = jsonObjects(body);
    if (!found.length) throw e;
    let pick = found[0];
    for (const next of found.slice(1)) {
      if (!body.slice(pick.end, next.start).trim()) break;
      pick = next;
    }
    return pick.value;
  }
}

/** The reply up to the end of its first complete JSON object, or undefined while it is still being written. */
export function firstObject(text: string): string | undefined {
  if (!text.trimStart().startsWith("{")) return;
  const start = text.indexOf("{"), found = jsonObjects(text)[0];
  return found?.start === start ? text.slice(start, found.end) : undefined;
}

/** Every complete top-level JSON object in the text. */
function jsonObjects(text: string): { value: unknown; start: number; end: number }[] {
  const out: { value: unknown; start: number; end: number }[] = [];
  for (let start = text.indexOf("{"); start >= 0;) {
    let depth = 0, quoted = false, end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) { if (c === "\\") i++; else if (c === '"') quoted = false; }
      else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && !--depth) { end = i + 1; break; }
    }
    let next = start + 1;
    if (end > 0) try { out.push({ value: parse(text.slice(start, end)), start, end }); next = end; } catch { next = end; }
    start = text.indexOf("{", next);
  }
  return out;
}

// Use the same planner profile for the one-shot CLI fallback.

function opencodeChat(model: string, system: string, user: string, signal: AbortSignal | undefined, t0: number, imagePng?: string): Promise<ChatResult> {
  ocServer.preparePlanner();
  const dir = imagePng ? fs.mkdtempSync(path.join(os.tmpdir(), "ov-shot-")) : ""; // owner-only, removed below
  const shot = dir && path.join(dir, ocServer.imageType(imagePng!) === "image/jpeg" ? "screen.jpg" : "screen.png");
  if (shot) fs.writeFileSync(shot, Buffer.from(imagePng!, "base64"), { mode: 0o600 });
  const prompt = `${system}\n\n${user}\n\n${JSON_ONLY}`;
  return new Promise<ChatResult>((resolve, reject) => {
    const p = spawn(process.env.OV_OPENCODE ?? "opencode", ["run", "-m", model || OPENCODE_DEFAULT_MODEL, "--format", "json", "--archived", ...(shot ? ["--file", shot] : []), "--", prompt],
      { cwd: ocServer.PLANNER_DIR, stdio: ["ignore", "pipe", "pipe"], signal });
    let out = "", err = "";
    const timer = setTimeout(() => p.kill(), 90000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(timer); reject(new Error(`opencode not available: ${e.message}`)); });
    p.on("close", (code) => {
      clearTimeout(timer);
      let text = "", inputTokens = 0, outputTokens = 0;
      for (const line of out.split("\n")) {
        try {
          const ev = JSON.parse(line);
          if (ev.type === "text") text += ev.part?.text ?? "";
          if (ev.type === "step_finish") { inputTokens += ev.part?.tokens?.input ?? 0; outputTokens += (ev.part?.tokens?.output ?? 0) + (ev.part?.tokens?.reasoning ?? 0); }
          if (ev.type === "error") err += JSON.stringify(ev.error ?? ev);
        } catch { /* non-JSON line */ }
      }
      if (!text) return reject(new Error(`opencode returned no answer (exit ${code}): ${err.slice(0, 300)}`));
      resolve({ text, ms: performance.now() - t0, inputTokens, outputTokens });
    });
  }).finally(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
}

/** Every model the user's opencode can use (as `opencode models` lists them). */
export function opencodeModels(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(process.env.OV_OPENCODE ?? "opencode", ["models"], { timeout: 30000 }, (e, stdout) =>
      resolve(e ? [] : stdout.split("\n").map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l))));
  });
}
