import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ocServer from "./opencode-server.ts";
import { timed, log } from "./log.ts";
import { config } from "./config.ts";
// Provider-independent LLM layer. Two wire formats cover every provider we target:
// OpenAI-compatible chat completions (any provider that speaks it)
// and Anthropic Messages.
export interface ProviderConfig {
  kind: "openai" | "anthropic" | "opencode";
  baseUrl: string;
  apiKey: string;
  model: string;
}

// OpenCode: a warm `opencode serve` (see opencode-server.ts), with the CLI as fallback. Uses the existing opencode login.

/** Provider list from providers.json (engine folder), overridable by ~/.openvelocity/providers.json. */
function loadPresets(): Record<string, { label: string; kind: ProviderConfig["kind"]; baseUrl: string; model: string; variants?: Record<string, string[]> }> {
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
export async function listModels(cfg: ProviderConfig): Promise<string[]> {
  if (cfg.kind === "opencode" || !cfg.baseUrl) return [];
  const headers: Record<string, string> = cfg.kind === "anthropic" ? { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${cfg.apiKey}` };
  const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/models", { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`models ${r.status}`);
  const j: any = await r.json();
  return (j.data ?? j.models ?? []).map((m: any) => String(m.id ?? m.name)).filter(Boolean).sort();
}

/** Must not read as "you can't act": the app performs whatever the JSON asks for. */
const JSON_ONLY = "Reply with the JSON object only, as plain text. The app reads it and carries it out.";

export interface ChatResult { text: string; ms: number; inputTokens?: number; outputTokens?: number }

/** Can this model take a screenshot with the prompt? OpenCode reports it per model. */
export const supportsImages = async (cfg: ProviderConfig): Promise<boolean> =>
  cfg.kind !== "opencode" || ocServer.acceptsImages(cfg.model || OPENCODE_DEFAULT_MODEL);

export function chat(cfg: ProviderConfig, system: string, user: string, signal?: AbortSignal, imagePng?: string, effort: ocServer.Effort = "low", onSlow?: () => void): Promise<ChatResult> {
  const timeout = AbortSignal.timeout(90000);
  signal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  return timed("model.call", { kind: cfg.kind, model: cfg.model, effort, image: Boolean(imagePng), promptChars: system.length + user.length },
    () => hedged((s) => chatRaw(cfg, system, user, s, imagePng, effort), cfg.kind === "opencode" ? config.hedgeMs : 0, signal!, onSlow), (r) => ({ replyChars: r.text.length, inputTokens: r.inputTokens, outputTokens: r.outputTokens }));
}

/** Model servers occasionally stall for many seconds. If the first request is slow, race a second one. */
export async function hedged<T>(send: (signal: AbortSignal) => Promise<T>, afterMs: number, signal: AbortSignal, onSlow?: () => void): Promise<T> {
  if (!afterMs) return send(signal);
  const stops: AbortController[] = [];
  const attempt = () => { const c = new AbortController(); stops.push(c); return send(AbortSignal.any([signal, c.signal])); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = attempt();
  try {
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

async function chatRaw(cfg: ProviderConfig, system: string, user: string, signal?: AbortSignal, imagePng?: string, effort: ocServer.Effort = "low"): Promise<ChatResult> {
  const t0 = performance.now();
  if (cfg.kind === "opencode") {
    // Warm HTTP server first; fall back to one-shot CLI if the server can't start.
    try {
      const r = await ocServer.generate(cfg.model || OPENCODE_DEFAULT_MODEL, `${system}\n\n${user}\n\n${JSON_ONLY}`, signal, effort, imagePng, firstObject);
      if (r.text) return { text: r.text, ms: performance.now() - t0, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    } catch (e) {
      if (signal?.aborted || (e instanceof ocServer.OpenCodeResponseError && !/^opencode (404|405)\b/.test(e.message))) throw e;
      log("model.fallback_cli", { error: e }, "warn");
    }
    return opencodeChat(cfg.model, system, user, signal, t0, imagePng);
  }
  if (cfg.kind === "anthropic") {
    const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/messages", {
      method: "POST", signal,
      headers: { "content-type": "application/json", "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: cfg.model, max_tokens: 4096, system, messages: [{ role: "user", content: imagePng
        ? [{ type: "image", source: { type: "base64", media_type: ocServer.imageType(imagePng), data: imagePng } }, { type: "text", text: user }]
        : user }] }),
    });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
    const text = (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    return { text, ms: performance.now() - t0, inputTokens: j.usage?.input_tokens, outputTokens: j.usage?.output_tokens };
  }
  const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
    method: "POST", signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model, temperature: 0,
      messages: [{ role: "system", content: system }, { role: "user", content: imagePng
        ? [{ type: "text", text: user }, { type: "image_url", image_url: { url: `data:${ocServer.imageType(imagePng)};base64,${imagePng}` } }]
        : user }],
      response_format: { type: "json_object" },
    }),
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`provider ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return { text: j.choices?.[0]?.message?.content ?? "", ms: performance.now() - t0, inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
}

export function extractJson(text: string): unknown {
  let body = text.trim();
  if (!body.startsWith("{")) body = body.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? body; // fences inside a JSON string are content
  const start = body.indexOf("{"), end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("model returned no JSON");
  try { return JSON.parse(body.slice(start, end + 1)); }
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
    if (end > 0) try { out.push({ value: JSON.parse(text.slice(start, end)), start, end }); next = end; } catch { next = end; }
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

/** Free models the local OpenCode login can use. */
/** Every model the user's opencode can use (as `opencode models` lists them). */
export function opencodeModels(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(process.env.OV_OPENCODE ?? "opencode", ["models"], { timeout: 30000 }, (e, stdout) =>
      resolve(e ? [] : stdout.split("\n").map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l))));
  });
}
