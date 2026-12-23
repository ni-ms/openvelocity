// Background research for the agent: web search and page reading over HTTPS, without touching
// the user's screen. Used to learn unfamiliar software ("how to X in Y") and read documentation.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { SANDBOX, search } from "./opencode-server.ts";
import { OPENCODE_DEFAULT_MODEL } from "./providers.ts";
import { log, timed } from "./log.ts";
import { checkUrl } from "./url.ts";
const UA = "Mozilla/5.0 (compatible; OpenVelocity/0.1; +local desktop agent)";

const decode = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

export interface Hit { title: string; url: string; snippet: string }

/** Web search through opencode (uses the user's opencode login). */
export function webSearch(query: string, signal?: AbortSignal): Promise<Hit[]> {
  return timed("research.search", { query }, () => webSearchRaw(query, signal), (h) => h.map((x) => x.url));
}

async function webSearchRaw(query: string, signal?: AbortSignal): Promise<Hit[]> {
  signal?.throwIfAborted();
  try { return (await search(query, signal)).map(toHit).filter((h) => /^https?:/.test(h.url)).slice(0, 5); }
  catch (e) {
    signal?.throwIfAborted();
    log("research.no_direct_search", { error: e }, "warn"); // an older opencode: let a model use its search tool, which is slow
  }
  const hits = await opencodeSearch(query, signal, "low");
  return hits.length || signal?.aborted ? hits : opencodeSearch(query, signal, "low"); // empty answers are often a one-off
}

/** The start of a page's content usually has the answer. Links and table rules only take up room. */
export function toHit(r: { title?: string; url: string; content?: string }): Hit {
  const text = String(r.content ?? "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\|[\s|:-]*\|/g, " | ").replace(/\u00ad/g, "").replace(/\s*\.\.\.\s*/g, " ... ").replace(/[#*]{1,}/g, "").replace(/\s+/g, " ").trim();
  return { title: decode(String(r.title ?? r.url)).slice(0, 120), url: r.url, snippet: text.slice(0, 450) };
}

/** "title | url | tip" lines -> hits. */
export function parseLines(text: string, max = 6): Hit[] {
  return text.split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((p) => p.length >= 2 && /^https?:\/\//.test(p[1]))
    .slice(0, max).map((p) => ({ title: p[0].replace(/^\d+[.)]\s*/, ""), url: p[1], snippet: p.slice(2).join(" | ") }));
}

function opencodeSearch(query: string, signal: AbortSignal | undefined, effort: string): Promise<Hit[]> {
  const prompt = `Use your web search tool for: ${query}\nReply ONLY with up to 5 lines, each: title | url | one-line answer or tip from that page, using only pages the search actually returned. If the search tool fails or returns nothing relevant, reply with exactly NONE. No other text.`;
  return new Promise((resolve, reject) => {
    fs.mkdirSync(SANDBOX, { recursive: true, mode: 0o700 });
    const p = spawn(process.env.OV_OPENCODE ?? "opencode", ["run", "-m", (process.env.OV_RESEARCH_MODEL ?? OPENCODE_DEFAULT_MODEL) + (effort ? `#${effort}` : ""), "--format", "json", prompt],
      { cwd: SANDBOX, stdio: ["ignore", "pipe", "ignore"], signal });
    let out = "";
    const timer = setTimeout(() => p.kill(), 45000);
    p.stdout.on("data", (d) => (out += d));
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", () => {
      clearTimeout(timer);
      let text = "";
      for (const line of out.split("\n")) { try { const ev = JSON.parse(line); if (ev.type === "text") text += ev.part?.text ?? ""; } catch { /* not JSON */ } }
      resolve(/^\s*NONE\s*$/.test(text) ? [] : parseLines(text));
    });
  });
}

/** Readable text of a page (scripts, styles and markup removed), trimmed for the model. */
export function pageText(html: string, max = 6000): string {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const body = html.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br|pre)>/gi, "\n").replace(/<br\s*\/?>/gi, "\n");
  const text = decode(title) + "\n" + body.replace(/<[^>]+>/g, " ").split("\n").map(decode).filter(Boolean).join("\n");
  return text.slice(0, max);
}

export function readPage(url: string, signal?: AbortSignal): Promise<string> {
  return timed("research.read", { url }, () => readPageRaw(url, signal), (t) => ({ chars: t.length }));
}

async function readPageRaw(input: string, signal?: AbortSignal): Promise<string> {
  const url = await checkUrl(input);
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,text/plain" }, signal: AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]), redirect: "follow" });
  if (!r.ok) throw new Error(`page failed (${r.status})`);
  const type = r.headers.get("content-type") ?? "";
  const body = await r.text();
  return /html/.test(type) ? pageText(body) : body.slice(0, 6000);
}
