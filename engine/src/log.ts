// Structured logging: every event as one JSON line in ~/.openvelocity/logs/engine-YYYY-MM-DD.jsonl
// (owner-only). Secrets are redacted; very long strings are truncated. Files older than 14 days are
// deleted on start. Turned off in Settings > Logs. Set OV_LOG_DIR to log elsewhere, OV_LOG=off to
// disable from outside (tests do this).
import { config } from "./config.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const logDir = () => process.env.OV_LOG_DIR ?? path.join(os.homedir(), ".openvelocity", "logs");
export const LOG_DIR = logDir();
const MAX_STRING = 20000;
const SECRET = /(api[_-]?key|sttkey|token|password|secret|authorization)/i;

export type Level = "debug" | "info" | "warn" | "error";
let ready = "";
let enabled = true;
/** The switch in Settings. While it is off nothing is written; existing files are left alone. */
export function setLogging(on: boolean): void { enabled = on; }

function file(): string {
  return path.join(logDir(), `engine-${new Date().toISOString().slice(0, 10)}.jsonl`);
}

function init(): void {
  const dir = logDir();
  if (ready === dir) return;
  ready = dir;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cutoff = Date.now() - config.logKeepDays * 86400_000;
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (/^engine-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p);
    }
  } catch { /* logging must never break the app */ }
}

/** Copy of a value safe to write: secrets redacted, huge strings cut, depth-limited. */
export function clean(v: unknown, depth = 0, key = ""): unknown {
  if (key && SECRET.test(key) && v && !(typeof v === "number" && /^(inputTokens|outputTokens|tokens)$/.test(key))) return "[redacted]";
  if (typeof v === "string") return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}... [+${v.length - MAX_STRING} chars]` : v;
  if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack?.split("\n").slice(0, 6).join("\n") };
  if (v === null || typeof v !== "object") return v;
  if (depth > 6) return "[...]";
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => clean(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = clean(x, depth + 1, k);
  return out;
}

// Default diagnostics contain timings and counts. Raw screens, prompts, keystrokes,
// transcripts and provider errors are only useful when explicitly tracing a problem.
const metrics = new Set(["run", "turn", "index", "ms", "model", "modelCalls", "tokens", "kind", "effort",
  "variant", "ok", "state", "tool", "image", "elements", "screenshot", "promptChars", "replyChars",
  "inputTokens", "outputTokens", "chars", "images", "status", "code", "pid", "port", "platform"]);
function diagnostics(data: Record<string, unknown>) {
  const fields = Object.fromEntries(Object.entries(data).filter(([k,v]) =>
    metrics.has(k) && ["number","string","boolean"].includes(typeof v)));
  if (data.result && typeof data.result === "object" && !Array.isArray(data.result)) fields.result = diagnostics(data.result as Record<string, unknown>);
  if (data.error instanceof Error) fields.error = data.error.name;
  return fields;
}

export function log(event: string, data: Record<string, unknown> = {}, level: Level = "info"): void {
  if (!enabled || process.env.OV_LOG === "off") return;
  init();
  try {
    const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...(process.env.OV_LOG === "trace" ? clean(data) as object : diagnostics(data)) });
    fs.appendFileSync(file(), line + "\n", { mode: 0o600 });
  } catch { /* ignore */ }
}

/** Time an async step and log its outcome (ok + ms, or the error) under one event name. */
export async function timed<T>(event: string, data: Record<string, unknown>, fn: () => Promise<T>, summarize?: (r: T) => unknown): Promise<T> {
  const t0 = performance.now();
  try {
    const r = await fn();
    log(event, { ...data, ok: true, ms: Math.round(performance.now() - t0), ...(summarize ? { result: summarize(r) } : {}) });
    return r;
  } catch (e) {
    log(event, { ...data, ok: false, ms: Math.round(performance.now() - t0), error: e }, "error");
    throw e;
  }
}

export const currentLogFile = file;
