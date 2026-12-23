// Engine server: HTTP + WebSocket on 127.0.0.1 only, bearer-token protected.
// The Tauri shell starts this process and hands the token to the UI.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";
import { Desktop, cli } from "./desktop.ts";
import { Memory } from "./memory.ts";
import { Orchestrator, instructions, type Run } from "./orchestrator.ts";
import { PRESETS, listModels, chat, ownLogin, prepare, readThinking, type ProviderConfig } from "./providers.ts";
import * as assistants from "./assistants.ts";
import * as ocServer from "./opencode-server.ts";
import { Live } from "./live.ts";
import { log, clean, setLogging, LOG_DIR, currentLogFile } from "./log.ts";
import { Feed, runView } from "./feed.ts";
import { BUSY, HEAR_PROMPT, hearInput, readHeard, speechContext, voiceTarget, type Heard } from "./voice.ts";
import { installedApps, vocabulary } from "./vocabulary.ts";
import { config } from "./config.ts";
import { Cursors } from "./cursors.ts";
import { Takeover } from "./takeover.ts";
import { Pip } from "./pip.ts";

const PORT = Number(process.env.OV_PORT ?? 47615);
const TOKEN = process.env.OV_TOKEN ?? randomBytes(24).toString("hex");

const memory = new Memory(process.env.OV_DB);
const desktop = new Desktop();
const cursors = new Cursors();
const orch = new Orchestrator(desktop, memory, cursors);

function settings() {
  let s = JSON.parse(memory.get("settings") ?? "{}");
  // A provider that is no longer offered: start over with the first one, keep every other setting.
  if (!PRESETS[s.provider]) s = { ...s, provider: Object.keys(PRESETS)[0], apiKey: "", baseUrl: "", model: "" };
  return {
    provider: s.provider as string, apiKey: s.apiKey ?? "", baseUrl: s.baseUrl ?? "",
    // The model in use: the one you picked, else the provider's default (set in providers.json).
    model: s.model || PRESETS[s.provider].model,
    thinking: readThinking(s.thinking),
    autoApprove: s.autoApprove ?? true,
    liveEngine: (s.liveEngine ?? "apple") as "apple" | "cloud", wakeWord: s.wakeWord ?? "",
    sttBaseUrl: s.sttBaseUrl ?? "", sttKey: s.sttKey ?? "", sttModel: s.sttModel ?? "",
    stopWords: s.stopWords ?? "stop, cancel", knownWords: s.knownWords ?? "",
    // Work in one window behind the others, with a cursor of its own (macOS), instead of with your mouse.
    background: s.background === true && process.platform === "darwin",
    // How many windows it may work in at once, for separate tasks and for parts of one.
    parallel: Math.min(4, Math.max(1, Math.round(Number(s.parallel ?? 3)) || 1)),
    pip: (["off", "background", "always"].includes(s.pip) ? s.pip : "background") as "off" | "background" | "always",
    learn: s.learn !== false, takeover: s.takeover ?? true, blockedApps: s.blockedApps ?? "",
    logging: s.logging !== false,
  };
}
setLogging(settings().logging);
function providerConfig(): ProviderConfig | null {
  const s = settings();
  const preset = PRESETS[s.provider];
  const apiKey = s.apiKey || process.env.OV_API_KEY || "";
  if (assistants.isAssistant(preset.kind)) return { kind: preset.kind, baseUrl: "", apiKey: "", model: s.model, thinking: s.thinking };
  if (!s.model || (!apiKey && !ownLogin(preset.kind) && s.provider !== "custom")) return null;
  return { kind: preset.kind, baseUrl: s.baseUrl || preset.baseUrl, apiKey, model: s.model, thinking: s.thinking };
}
const publicSettings = () => { const s = settings(); return { ...s, apiKey: s.apiKey ? "****" + s.apiKey.slice(-4) : "", hasKey: Boolean(s.apiKey), sttKey: s.sttKey ? "****" + s.sttKey.slice(-4) : "", canWorkBehind: process.platform === "darwin" }; };

function startRun(text: string, forceReview: boolean, fromVoice = false, before?: string): Run {
  if (!fromVoice && selected) live.resetConversation();
  orch.pauseOthers();
  const run = orch.create(text, before);
  select(run);
  const cfg = providerConfig();
  if (!cfg) {
    run.state = "failed";
    run.error = "No planner model is set up. Pick one in Settings.";
    orch.say(run, "error", run.error);
    return run;
  }
  orch.runTask(run, cfg, forceReview || !settings().autoApprove).catch(() => {});
  return run;
}

const feed = new Feed();
const broadcast = (m: { type: string; [key: string]: unknown }) => feed.send(m);
orch.on("run", (run: Run) => feed.runChanged(run));
// Our window always stays usable. It lets a click through only when the agent is about to click where
// the window is, and only for that click.
let clear = false;
orch.makeWay = async (area) => {
  if (!area && !clear) return;
  clear = Boolean(area);
  if (!(await feed.ask({ type: "make-way", area: area ?? null })) && area) log("window.in_the_way", {}, "warn");
};
orch.on("lessons", () => broadcast({ type: "lessons" }));
cursors.on("cursor", (c) => broadcast({ type: "cursor", cursor: c }));
cursors.on("gone", (id) => broadcast({ type: "cursor-gone", agent: id }));
// The user always has priority: touching the mouse or keyboard pauses the task, Esc twice stops it.
orch.offLimits = () => String(settings().blockedApps).split(",").map((n) => n.trim()).filter(Boolean);

const takeover = new Takeover();
orch.on("run", () => { if ([...orch.runs.values()].some((r) => BUSY.includes(r.state))) takeover.start(); else takeover.stop(); });
// While you have control the mic is off too, so what you say then is not taken for a request. Moving the
// mouse alone leaves it on: you may be on your way to the mic button.
takeover.on("human", (kind, pid) => { if (settings().takeover && orch.takeOver(kind, pid) && kind !== "move") live.stop(); });

orch.learns = () => settings().learn;
orch.background = () => settings().background;
orch.parallel = () => settings().parallel;
orch.newDesktop = () => new Desktop();
// A small live view of the windows it works in. Closing it keeps it closed for the rest of those tasks.
const pip = new Pip();
interface Desk { owner: string; title?: string; app: string; pid: number; window: number; frame: number[]; background: boolean }
const desks = new Map<string, Desk>(), over = new Set<string>(), pipHidden = new Set<string>(); // by run; over: finished, still shown for a moment
const PIP_CLOSED = { type: "pip", open: false, tiles: [] as object[] };
let pipState = PIP_CLOSED;
function showPip(): void {
  const { pip: when } = settings();
  const seen = [...desks].filter(([, d]) => !pipHidden.has(d.owner) && (when === "always" || (when === "background" && d.background)));
  if (!seen.length) {
    pip.stop();
    if (pipState.open) broadcast(pipState = PIP_CLOSED);
    return;
  }
  pip.follow(seen.map(([, d]) => d.window));
  const next = { type: "pip", open: true, tiles: seen.map(([run, d]) => ({ run, owner: d.owner, title: d.title, app: d.app, window: d.window, frame: d.frame })) };
  if (JSON.stringify(next) !== JSON.stringify(pipState)) broadcast(pipState = next);
}
orch.on("desk", (run: string, d: Desk | null) => {
  if (d) {
    // Whoever takes over from a finished one (a helper from its task, or the other way round) replaces it at once.
    for (const id of over) if (desks.get(id)?.owner === d.owner) desks.delete(id);
    over.delete(run);
    desks.set(run, d);
  } else if (desks.has(run)) {
    over.add(run);
    setTimeout(() => { if (over.delete(run)) { desks.delete(run); showPip(); } }, 2500); // long enough to see how it ended
  }
  takeover.hold([...desks].filter(([id, x]) => x.background && !over.has(id)).map(([, x]) => x.pid));
  showPip();
});
pip.on("frame", (window: number, image: string) => { if (pipState.open) broadcast({ type: "pip-frame", window, image }); });
function stopAll(): void {
  explicitlyOpened = false;
  for (const r of orch.runs.values()) if (BUSY.includes(r.state)) orch.stop(r.id);
}
takeover.on("stop", () => { live.resetConversation(); stopAll(); });
let selected: Run | null = null;
let explicitlyOpened = false;
function select(run: Run | null, manual = false): void {
  selected = run;
  explicitlyOpened = manual;
  log("voice.selection", { run: run?.id, kind: run ? (manual ? "opened" : "started") : "new" });
  feed.flush(); // the panel should know the task before it is told to show it
  broadcast({ type: "selection", id: run?.id ?? null, manual });
}
function onVoice(text: string, before?: string): void {
  const run = voiceTarget(selected, explicitlyOpened);
  explicitlyOpened = false;
  if (run && orch.steer(run, text, before)) return;
  const cfg = providerConfig();
  if (run && cfg) orch.continueRun(run, text, cfg, !settings().autoApprove, before);
  else startRun(text, false, true, before);
}

async function understand(_text: string, signal: AbortSignal, before: string, readings: string[]): Promise<Heard> {
  const cfg = providerConfig();
  if (!cfg) throw new Error("No planner configured");
  const context = speechContext(voiceTarget(selected, explicitlyOpened));
  const r = await chat(cfg, HEAR_PROMPT, hearInput(readings, { words: knownWords(true), context, before }), signal, undefined, "quick");
  return readHeard(r.text, readings);
}
/** Names that may come up: in this conversation and the recent ones, on the screen it works on, and the installed apps. */
function knownWords(withScreen: boolean): string[] {
  const recent = memory.recentRuns(Date.now() - config.recentTaskHours * 3600_000, config.recentTasks).reverse().flatMap((row) => {
    try { return row.id === selected?.id ? [] : JSON.parse(row.graph)?.messages ?? []; } catch { return []; }
  });
  return vocabulary(`${settings().wakeWord},${settings().knownWords}`, [...recent, ...(selected?.messages ?? [])], process.platform === "darwin" ? installedApps() : [], withScreen ? orch.onScreen : []);
}
const live = new Live(
  onVoice,
  stopAll,
  understand,
);
live.words = knownWords;
// Names come and go with the conversation and the screen.
let wordsTimer: ReturnType<typeof setTimeout> | undefined;
orch.on("run", () => { wordsTimer ??= setTimeout(() => { wordsTimer = undefined; live.tellWords(); }, 3000); });
live.on("live", (l) => broadcast({ type: "live", live: l }));

function authed(req: http.IncomingMessage): boolean {
  const url = new URL(req.url ?? "/", "http://x");
  const got = (req.headers.authorization ?? "").replace(/^Bearer /, "") || url.searchParams.get("token") || "";
  return got.length === TOKEN.length && timingSafeEqual(Buffer.from(got), Buffer.from(TOKEN));
}

async function body(req: http.IncomingMessage): Promise<any> {
  let b = ""; for await (const c of req) { b += c; if (b.length > 1e6) throw new Error("too large"); }
  return b ? JSON.parse(b) : {};
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  // Only the app's own origins may call the API from a browser context.
  if (/^(http:\/\/(localhost|127\.0\.0\.1):1420|tauri:\/\/localhost|http:\/\/tauri\.localhost)$/.test(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE");
  }
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  const t0 = performance.now();
  const send = (code: number, data: unknown) => {
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
    const path = (req.url ?? "").split("?")[0];
    // Frequent polling (status, models) at debug; everything else, and every error, at info+.
    log("http", { method: req.method, path, status: code, ms: Math.round(performance.now() - t0), ...(code >= 400 ? { error: (data as any)?.error } : {}) },
      code >= 500 ? "error" : code >= 400 ? "warn" : req.method === "GET" ? "debug" : "info");
  };
  if (!authed(req)) return send(401, { error: "unauthorized" });
  const url = new URL(req.url ?? "/", "http://x");
  const p = url.pathname;
  try {
    if (p === "/api/status" && req.method === "GET") {
      const access = await cli("status").catch((e) => ({ error: String(e) }));
      return send(200, { engine: { pid: process.pid, rssMB: Math.round(process.memoryUsage().rss / 1048576), uptimeS: Math.round(process.uptime()) }, access, model: Boolean(providerConfig()), settings: publicSettings() });
    }
    if (p === "/api/selection" && req.method === "POST") {
      const { id } = await body(req);
      if (id !== null && typeof id !== "string") return send(400, { error: "task id or null required" });
      const run = id === null ? null : orch.runs.get(id) ?? orch.restore(memory.getRun(id));
      if (id !== null && !run) return send(404, { error: "no such session" });
      if (!run || selected !== run) {
        live.resetConversation();
        orch.pauseOthers(run?.id, false);
      }
      if (run) orch.emitRun(run);
      select(run, true);
      return send(200, run && runView(run));
    }
    if (p === "/api/run" && req.method === "POST") { const b = await body(req); if (!b.text?.trim()) return send(400, { error: "text required" }); return send(200, runView(startRun(b.text.trim(), Boolean(b.review)))); }
    let m = p.match(/^\/api\/runs\/([\w-]+)\/(approve|stop|confirm|deny|resume)$/);
    if (m && req.method === "POST") {
      const run = orch.runs.get(m[1]); if (!run) return send(404, { error: "no run" });
      if (selected?.id !== (run.parent ?? run.id) && ["resume", "approve", "confirm"].includes(m[2])) return send(409, { error: "Open this task before resuming it." });
      if (m[2] === "approve" || m[2] === "confirm") orch.approve(run.id);
      if (m[2] === "stop") {
        if (selected === run) { explicitlyOpened = false; live.resetConversation(); }
        orch.stop(run.id);
      }
      if (m[2] === "deny") orch.deny(run.id);
      if (m[2] === "resume") orch.resume(run.id);
      return send(200, run);
    }
    let c = p.match(/^\/api\/runs\/([\w-]+)$/);
    if (c && req.method === "GET") {
      const run = orch.runs.get(c[1]) ?? orch.restore(memory.getRun(c[1]));
      return run ? send(200, run) : send(404, { error: "no such session" });
    }
    c = p.match(/^\/api\/runs\/([\w-]+)\/continue$/);
    if (c && req.method === "POST") {
      const b = await body(req);
      const text = String(b.text ?? "").trim(); if (!text) return send(400, { error: "text required" });
      const run = orch.runs.get(c[1]) ?? orch.restore(memory.getRun(c[1]));
      if (!run) return send(404, { error: "no such session" });
      if (selected !== run) {
        live.resetConversation();
        orch.pauseOthers(run.id);
        select(run);
      }
      explicitlyOpened = false;
      if (BUSY.includes(run.state)) { orch.steer(run, text); return send(200, runView(run)); } // mid-task: steer it
      const cfg = providerConfig(); if (!cfg) return send(400, { error: "No planner model is set up. Pick one in Settings." });
      orch.continueRun(run, text, cfg, Boolean(b.review) || !settings().autoApprove);
      return send(200, runView(run));
    }
    c = p.match(/^\/api\/runs\/([\w-]+)\/memory(?:\/(\w+))?$/); // what this conversation keeps in mind
    if (c && (req.method === "POST" ? !c[2] : c[2] && ["PUT", "DELETE"].includes(req.method ?? ""))) {
      const text = req.method === "DELETE" ? "" : String((await body(req)).text ?? "").trim();
      if (!text && req.method !== "DELETE") return send(400, { error: "text required" });
      const run = orch.runs.get(c[1]) ?? orch.restore(memory.getRun(c[1]));
      if (!run) return send(404, { error: "no such session" });
      orch.editMemory(run, c[2], text);
      return send(200, runView(run));
    }
    if (p === "/api/providers" && req.method === "GET") return send(200, Object.entries(PRESETS).map(([id, v]) => ({ id, label: v.label, kind: v.kind, ownLogin: ownLogin(v.kind), model: v.model, hasBaseUrl: Boolean(v.baseUrl) })));
    if (p === "/api/logs" && req.method === "GET") return send(200, { dir: LOG_DIR, file: currentLogFile() });
    if (p === "/api/log" && req.method === "POST") { const b = await body(req); log(`ui.${String(b.event ?? "event").slice(0, 40)}`, { window: b.window, ...(b.data ?? {}) }, b.level === "error" ? "error" : "info"); return send(200, { ok: true }); }
    if (p === "/api/lessons" && req.method === "GET") return send(200, memory.lessons());
    if (p === "/api/profile" && ["GET", "PUT"].includes(req.method ?? "")) { // what is known about the model in use
      const s = settings(), cfg = { kind: PRESETS[s.provider].kind, model: s.model };
      if (req.method === "PUT") {
        const { choice } = await body(req);
        if (!["auto", "full", "short"].includes(choice)) return send(400, { error: "choice must be auto, full or short" });
        orch.profiles.choose(cfg, choice); broadcast({ type: "lessons" }); warmUp();
      }
      return send(200, { ...orch.profiles.view(cfg), name: s.model ? s.model.split("/").at(-1) : `${PRESETS[s.provider].label} default` });
    }
    if (p === "/api/lessons" && req.method === "POST") {
      const text = String((await body(req)).text ?? "").trim();
      if (!text) return send(400, { error: "text required" });
      memory.addLesson("", text, "user"); broadcast({ type: "lessons" });
      return send(200, { ok: true });
    }
    const lm = p.match(/^\/api\/lessons\/(\d+)$/);
    if (lm && req.method === "DELETE") { memory.deleteLesson(Number(lm[1])); broadcast({ type: "lessons" }); return send(200, { ok: true }); }
    if (lm && req.method === "PUT") { const b = await body(req); memory.editLesson(Number(lm[1]), String(b.text ?? "")); broadcast({ type: "lessons" }); return send(200, { ok: true }); }
    if (p === "/api/sessions" && req.method === "GET") {
      // Live sessions first, then saved ones; newest first; one entry per session.
      const seen = new Set<string>(); const out: any[] = [];
      const live = [...orch.runs.values()].filter((r) => !r.parent).sort((a, b) => (b.messages.at(-1)?.t ?? b.startedAt) - (a.messages.at(-1)?.t ?? a.startedAt));
      for (const r of live) { seen.add(r.id); out.push({ id: r.id, request: r.request, state: r.state, at: r.messages.at(-1)?.t ?? r.startedAt, last: r.messages.at(-1)?.text ?? "" }); }
      for (const r of memory.runs(100)) if (!seen.has(r.id)) out.push({ id: r.id, request: r.request, state: r.outcome, at: r.created_at, last: "" });
      return send(200, out.slice(0, 60));
    }
    if (p === "/api/runs" && req.method === "GET") return send(200, { live: [...orch.runs.values()].filter((r) => !r.parent).slice(-20).reverse(), history: memory.runs() });
    if (p === "/api/models" && req.method === "GET") {
      // The provider's own model list, never a built-in one. It can be looked at before the provider is saved,
      // but the saved key and address only ever go to the provider they belong to.
      const s = settings(), asked = url.searchParams.get("provider") ?? "", id = PRESETS[asked] ? asked : s.provider, preset = PRESETS[id], own = id === s.provider;
      const cfg = { kind: preset.kind, baseUrl: (own && s.baseUrl) || preset.baseUrl, apiKey: own ? s.apiKey || process.env.OV_API_KEY || "" : "", model: "" };
      try { return send(200, { models: await listModels(cfg) }); }
      catch (e) { return send(200, { models: [], error: ownLogin(preset.kind) ? (e as Error).message : undefined }); }
    }
    if (p === "/api/settings" && req.method === "GET") return send(200, publicSettings());
    if (p === "/api/settings" && req.method === "PUT") {
      const b = await body(req); const cur = settings();
      const next = { ...cur, ...b };
      const changed = next.provider !== cur.provider || next.baseUrl !== cur.baseUrl;
      if (!b.apiKey || String(b.apiKey).startsWith("****")) next.apiKey = changed ? "" : cur.apiKey;
      if (!b.sttKey || String(b.sttKey).startsWith("****")) next.sttKey = cur.sttKey;
      memory.set("settings", JSON.stringify(next));
      if (next.logging !== cur.logging) {
        if (cur.logging) log("log.off");
        setLogging(next.logging !== false);
        if (next.logging) log("log.on");
      }
      if (next.provider !== cur.provider || next.model !== cur.model || next.thinking !== cur.thinking) warmUp();
      return send(200, publicSettings());
    }
    if (p === "/api/access" && req.method === "POST") { const b = await body(req); return send(200, await cli(b.on ? "start" : "stop")); }
    if (p === "/api/live" && req.method === "GET") return send(200, live.state);
    if (p === "/api/live" && req.method === "POST") {
      const b = await body(req); const s = settings();
      if (b.on) live.start(s.liveEngine, { baseUrl: s.sttBaseUrl, apiKey: s.sttKey, model: s.sttModel }, s.wakeWord, String(s.stopWords).split(",")); else live.stop();
      orch.reachedPanel(); // the mic has nothing to do with the task: it goes on
      return send(200, live.state);
    }
    if (p === "/api/pip" && req.method === "POST") {
      const b = await body(req);
      if (b.close) { for (const d of desks.values()) pipHidden.add(d.owner); showPip(); }
      if (typeof b.reveal === "string") await orch.reveal(b.reveal);
      return send(200, { ok: true });
    }
    if (p === "/api/ask" && req.method === "POST") {
      // Request with on-screen marks drawn by the user (draw mode). Marks travel as geometry + labels.
      const b = await body(req);
      const marks = Array.isArray(b.marks) ? b.marks.slice(0, 50) : [];
      const desc = marks.map((m: any, i: number) => `mark ${i + 1}: ${m.kind} ${m.color ?? ""} bbox=${JSON.stringify(m.bbox)}${m.text ? ` text="${m.text}"` : ""}`).join("\n");
      return send(200, runView(startRun(marks.length ? `${b.text}\n[User drew on screen, global screen points]\n${desc}` : b.text, Boolean(b.review))));
    }
    send(404, { error: "not found" });
  } catch (e) { log("http.exception", { url: req.url, error: e }, "error"); send(500, { error: (e as Error).message }); }
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, sock, head) => {
  if (!authed(req)) { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, (ws) => {
    const topics = new URL(req.url ?? "/", "http://x").searchParams.get("topics");
    feed.add(ws, topics ? topics.split(",") : []);
    const recent = [...orch.runs.values()].filter((r) => !r.parent).slice(-5);
    if (selected && !recent.includes(selected)) recent.push(selected);
    recent.push(...[...orch.runs.values()].filter((r) => recent.some((o) => o.id === r.parent))); // and their helpers
    for (const run of recent) feed.run(run, ws);
    feed.send({ type: "selection", id: selected?.id ?? null } as { type: string }, ws);
    feed.send({ type: "live", live: live.state } as { type: string }, ws);
    feed.send(pipState, ws);
    for (const [window, image] of pip.last) feed.send({ type: "pip-frame", window, image } as { type: string }, ws);
    for (const c of cursors.agents.values()) feed.send({ type: "cursor", cursor: c } as { type: string }, ws);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  log("engine.start", { pid: process.pid, port: PORT, node: process.version, platform: process.platform, settings: clean(publicSettings()), logFile: currentLogFile() });
  // Print the token only when we generated it ourselves (standalone/browser dev); never when the app passed one in.
  console.log(JSON.stringify(process.env.OV_TOKEN ? { ready: true, port: PORT } : { ready: true, port: PORT, ui: `http://localhost:1420/?token=${TOKEN}&port=${PORT}` }));
});

// Get the planner ready without using any of its quota.
let warmed = "";
function warmUp(): void {
  const cfg = providerConfig();
  // A task that is still running keeps the planner it started with.
  if (warmed && warmed !== cfg?.kind && ![...orch.runs.values()].some((r) => BUSY.includes(r.state))) { assistants.stop(); ocServer.stop(); }
  warmed = cfg?.kind ?? "";
  if (cfg) prepare(cfg, instructions(orch.profiles.style(cfg)).system).catch((e) => log("planner.not_ready", { kind: cfg.kind, error: e }, "warn"));
}
warmUp();

const shutdown = async () => { log("engine.stop", {}); live.stop(); takeover.stop(); pip.stop(); ocServer.stop(); assistants.stop(); desktop.stop(); process.exit(0); };
process.on("uncaughtException", (e) => log("engine.uncaught", { error: e }, "error"));
process.on("unhandledRejection", (e) => log("engine.unhandled_rejection", { error: e }, "error"));
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
// Exit with the parent app (Tauri closes our stdin when it quits).
if (process.env.OV_EXIT_ON_STDIN_CLOSE === "1") { process.stdin.resume(); process.stdin.on("end", shutdown); }
