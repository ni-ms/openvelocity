// Live mode: microphone always open. Each finished utterance becomes a request.
// Speech engines: "apple" (macOS Speech, on-device when supported, no key) or "cloud"
// (local voice-activity detection, then an OpenAI-compatible /audio/transcriptions call).
import { config } from "./config.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { log } from "./log.ts";
import { bestReading } from "./voice.ts";

const HELPER = process.env.OV_LISTEN ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "ov-listen");

export interface SttConfig { baseUrl: string; apiKey: string; model: string }
export interface LiveState { on: boolean; engine: "apple" | "cloud"; partial: string; heard: string; error: string; ready: boolean }


/** Sentences said shortly before a request that seemed to be for someone else. They often explain it. */
const CONTEXT_MS = 90_000;
/** The person kept talking, but nothing more was understood: act on what there is after this long. */
const RESUMED_MS = 30_000;
/** Is this all of it, and is it for us? text: what was probably said, given all readings of it. */
type Judge = (text: string, signal: AbortSignal, before: string, readings: string[]) => Promise<boolean | { complete: boolean; addressed: boolean; text?: string }>;

export class Live extends EventEmitter {
  state: LiveState = { on: false, engine: "apple", partial: "", heard: "", error: "", ready: false };
  private proc: ChildProcess | null = null;
  private stt: SttConfig | null = null;
  private wake = "";
  private stopWords: string[] = [];

  private onCommand: (text: string, before?: string) => void;
  private onStop: () => void;
  private isComplete: Judge;
  private lastCommand = { text: "", t: 0 };
  private conversation = new AbortController();
  private decisions = Promise.resolve();
  private sequence = 0;
  private resetting = 0;
  private canReset = false;
  /** Names to listen for. onDevice: the sound and these names stay on this computer. */
  words: (onDevice: boolean) => string[] = () => [];
  private onDevice = false;
  private told = "";
  private overheard: { text: string; t: number }[] = [];
  private pending = "";
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  static WAIT_FOR_REST_MS = config.waitForRestMs;
  constructor(onCommand: (text: string, before?: string) => void, onStop: () => void, isComplete: Judge = async () => true) {
    super(); this.onCommand = onCommand; this.onStop = onStop; this.isComplete = isComplete;
  }

  private set(p: Partial<LiveState>): void {
    if (p.error) log("live.error", { error: p.error }, "error");
    if (p.on !== undefined && p.on !== this.state.on) log("live.state", { on: p.on, engine: p.engine ?? this.state.engine }); Object.assign(this.state, p); this.emit("live", { ...this.state }); }

  start(engine: "apple" | "cloud", stt: SttConfig | null, wakeWord = "", stopWords: string[] = []): void {
    this.stop();
    if (process.platform !== "darwin") { this.set({ on: false, error: "Live mode needs macOS for now." }); return; }
    if (!fs.existsSync(HELPER)) { this.set({ on: false, error: "Mic helper not built. Run ./dev.sh again." }); return; }
    if (engine === "cloud" && (!stt?.apiKey || !stt.baseUrl || !stt.model)) { this.set({ on: false, error: "Set the speech API URL, model and key in Settings -> Live mode." }); return; }
    this.stt = stt; this.onDevice = false; this.told = ""; this.wake = wakeWord.trim().toLowerCase();
    this.stopWords = stopWords.map((w) => w.trim().toLowerCase()).filter(Boolean);
    const p = spawn(HELPER, ["--engine", engine === "cloud" ? "vad" : "apple", "--silence", String(config.micSilenceSeconds)], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = p;
    this.set({ on: true, engine, partial: "", heard: "", error: "", ready: false });
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      if (this.proc !== p) return;
      let m: any; try { m = JSON.parse(line); } catch { log("live.helper_output", { line }, "warn"); return; }
      log("live.helper", m, m.type === "partial" ? "debug" : "info");
      if (m.type === "reset") { this.resetting = Math.max(0, this.resetting - 1); return; }
      if (m.type === "ready") { this.canReset = Boolean(m.canReset); this.onDevice = m.onDevice === true; this.set({ ready: true }); this.tellWords(); }
      else if (this.resetting) {
        if (m.type === "utterance") fs.rm(m.path, () => {});
      }
      else if (m.type === "partial") this.partial(m.text);
      else if (m.type === "final") this.utterance(bestReading(m.text, m.second), [m.text, m.second]);
      else if (m.type === "utterance") this.utterance(this.transcribe(m.path));
      else if (m.type === "error") this.set({ error: m.message });
    });
    p.stderr!.on("data", () => {});
    p.stdin!.on("error", () => {});
    p.on("error", e => { if (this.proc === p) { this.stop(); this.set({ error: e.message }); } });
    p.on("exit", () => { if (this.proc === p) { this.proc = null; this.stop(); } });
  }

  /** Pass on the names to listen for when they have changed. */
  tellWords(): void {
    if (!this.proc || !this.state.ready || this.state.engine !== "apple") return;
    const line = `words ${JSON.stringify(this.words(this.onDevice))}\n`;
    if (line !== this.told) this.proc.stdin?.write(this.told = line);
  }

  private clearTimer(): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = null;
  }

  private cancelPending(): void {
    this.conversation.abort();
    this.conversation = new AbortController();
    this.decisions = Promise.resolve();
    this.clearTimer();
    this.pending = "";
    this.overheard = [];
    this.lastCommand = { text: "", t: 0 };
  }

  /** Discard old speech, including any unfinished recording, without closing the mic. */
  resetConversation(): void {
    this.cancelPending();
    if (this.proc && this.state.ready && this.canReset) {
      this.resetting++;
      this.proc.stdin?.write("reset\n");
    }
    this.set({ partial: "", heard: "", error: "" });
  }

  stop(): void {
    this.cancelPending();
    this.resetting = 0;
    const p = this.proc; this.proc = null;
    if (p) { p.stdin?.end(); setTimeout(() => p.kill(), 300); }
    if (this.state.on) this.set({ on: false, ready: false, partial: "" });
  }

  private partial(text: string): void {
    this.sequence++;
    // The speaker resumed, even if the final transcript takes seconds.
    if (this.pending) this.deliverLater(RESUMED_MS); else this.clearTimer();
    this.set({ partial: text, error: "" });
  }

  private before(): string {
    this.overheard = this.overheard.filter((o) => Date.now() - o.t < CONTEXT_MS).slice(-4);
    return this.overheard.map((o) => o.text).join(" ");
  }

  private deliver(text: string, at: number): void {
    const norm = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (norm === this.lastCommand.text && at - this.lastCommand.t < 15000) {
      log("live.ignored", { text, kind: "repeat" });
      return;
    }
    this.lastCommand = { text: norm, t: at };
    const before = this.before();
    this.overheard = [];
    log("live.command", { text, before, ms: Date.now() - at });
    this.onCommand(text, before || undefined);
  }

  /** Act on an unfinished request if nothing more comes. */
  private deliverLater(ms: number, at = Date.now()): void {
    this.clearTimer();
    this.pendingTimer = setTimeout(() => {
      const text = this.pending;
      this.pending = ""; this.pendingTimer = null;
      this.set({ partial: "" });
      if (text) this.deliver(text, at);
    }, Math.max(0, ms));
  }

  private stopCommand(text: string): boolean {
    // Said once or several times, and nothing else besides: "Stop, stop, stop", "OK stop", but not "stop the music".
    const plain = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}'’]+/gu, " ").trim().replace(/ /g, "  ")} `;
    const said = plain(text);
    const rest = this.stopWords.map(plain).filter((w) => w.trim()).sort((a, b) => b.length - a.length).reduce((s, w) => s.replaceAll(w, " "), said);
    if (rest === said || rest.split(/\s+/).some((w) => w && !/^(ok|okay|please|no|now)$/.test(w))) return false;
    this.cancelPending();
    this.set({ partial: "", heard: text });
    this.onStop();
    return true;
  }

  // Cloud transcription can overlap. Decide in capture order so a slower fragment
  // cannot steer the planner after its correction. Stop bypasses the queue.
  private utterance(raw: string | Promise<string>, others: (string | undefined)[] = []): void {
    const { signal } = this.conversation;
    const seq = ++this.sequence, at = Date.now();
    this.clearTimer();
    this.set({ partial: "", error: "" });
    const transcript = Promise.resolve(raw).then(t => {
      const text = t.trim();
      if (!signal.aborted) [text, ...others].some((t) => t && this.stopCommand(t)); // whichever recognizer got it
      return text;
    }).catch(e => {
      if (!signal.aborted) this.set({ error: (e as Error).message });
      return null;
    });
    this.decisions = this.decisions.then(async () => {
      const heard = await transcript;
      if (signal.aborted) return;
      if (heard === null) { if (this.pending) this.deliverLater(0, at); return; } // keep what was understood
      let texts = [heard, ...others.map((t) => t?.trim() ?? "")].filter((t, i, all) => t && all.indexOf(t) === i);
      log("live.utterance", { text: heard, texts });
      if (this.wake) {
        const called = texts.filter((t) => t.toLowerCase().includes(this.wake));
        if (called.length) texts = called.map((t) => t.slice(t.toLowerCase().indexOf(this.wake) + this.wake.length).replace(/^[\s,.!:]+/, "")).filter(Boolean);
        else if (!this.pending) return;
      }
      if (!texts.length && !this.pending) return;
      const readings = (texts.length ? texts : [""]).map((t) => [this.pending, t].filter(Boolean).join(" "));
      let joined = readings[0];
      this.pending = "";
      if (seq === this.sequence) this.set({ heard: joined });
      const judged = await this.isComplete(joined, AbortSignal.any([signal, AbortSignal.timeout(6000)]), this.before(), readings).catch((e) => {
        if (!signal.aborted) log("live.decision_failed", { error: e }, "warn");
        return true; // the mic is on because the person wants to be heard: act on it rather than lose it
      });
      if (signal.aborted) return;
      const complete = typeof judged === "boolean" ? judged : judged.complete;
      if (typeof judged !== "boolean" && judged.text && judged.text !== joined) {
        log("live.corrected", { text: judged.text, readings });
        joined = judged.text;
        if (seq === this.sequence) this.set({ heard: joined });
      }
      if (typeof judged !== "boolean" && !judged.addressed) {
        log("live.ignored", { text: joined, kind: "unaddressed" });
        this.overheard.push({ text: joined, t: at });
        if (seq === this.sequence) this.set({ heard: "" });
        return;
      }
      const resumed = seq !== this.sequence; // already talking again: this may not be all of it
      if (complete && !resumed) return this.deliver(joined, at);
      this.pending = joined;
      log("live.waiting_for_rest", { text: joined, kind: resumed ? "resumed" : "unfinished" });
      if (resumed) { if (!this.pendingTimer) this.deliverLater(RESUMED_MS, at); return; }
      this.set({ partial: `${joined} ...` });
      // Count transcription and classification time toward the silence budget.
      this.deliverLater(Live.WAIT_FOR_REST_MS - (Date.now() - at), at);
    }).catch(e => {
      if (signal.aborted) return;
      log("live.decision_failed", { error: e }, "error");
      this.set({ error: "Couldn't check that request. Check the planner in Settings or try again." });
    });
  }

  private async transcribe(file: string): Promise<string> {
    const signal = AbortSignal.any([this.conversation.signal, AbortSignal.timeout(20_000)]);
    const cfg = this.stt!;
    try {
      const form = new FormData();
      form.append("file", new Blob([fs.readFileSync(file)], { type: "audio/wav" }), "speech.wav");
      form.append("model", cfg.model);
      const words = this.words(false);
      if (words.length) form.append("prompt", words.join(", ").slice(0, 800)); // names to expect
      const r = await fetch(cfg.baseUrl.replace(/\/$/, "") + "/audio/transcriptions", { method: "POST", signal, headers: { authorization: `Bearer ${cfg.apiKey}` }, body: form });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`speech API ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
      return String(j.text ?? "");
    } finally {
      fs.rm(file, () => {});
    }
  }
}
