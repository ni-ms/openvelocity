// Desktop channel: MCP stdio client to the Desktop MCP fork (../openvelocity mcp).
import { spawn, execFile, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { log, timed } from "./log.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const OV_CLI = process.env.OV_CLI ?? path.join(ROOT, "openvelocity");
const PY = process.env.OV_PYTHON ?? "python3";
/** The desktop app that started this engine. Its own windows are never part of what the agent sees. */
export const ownWindows = (): { exclude_pid?: number } => {
  const pid = Number(process.env.OV_APP_PID || process.ppid);
  return pid > 1 ? { exclude_pid: pid } : {};
};

export class Desktop {
  proc: ChildProcess | null = null;
  private id = 0;
  private waiters = new Map<number, (m: any) => void>();
  private ready: Promise<void> | null = null;
  /** Work in one window of this app ("" = whichever is in front) while it stays behind the others. */
  private behind: { app: string; part: boolean } | null = null;

  private start(): Promise<void> {
    this.ready ??= (async () => {
      const p = spawn(PY, [OV_CLI, "mcp"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, OV_NO_BANNER: "1" } });
      this.proc = p;
      log("desktop.spawn", { cli: OV_CLI, pid: p.pid });
      readline.createInterface({ input: p.stderr! }).on("line", (line) => log("desktop.stderr", { line }, "warn"));
      const disconnect = (message: string) => {
        if (this.proc !== p) return;
        this.proc = null;
        this.ready = null;
        for (const w of this.waiters.values()) w({ error: { message } });
        this.waiters.clear();
      };
      p.once("error", e => disconnect(e.message));
      p.stdin!.on("error", e => { disconnect(e.message); p.kill(); });
      p.once("exit", (code, sig) => {
        log("desktop.exit", { code, signal: sig }, code ? "error" : "info");
        disconnect("desktop server exited");
      });
      readline.createInterface({ input: p.stdout! }).on("line", (line) => {
        try { const m = JSON.parse(line); const w = this.waiters.get(m.id); if (w) { this.waiters.delete(m.id); w(m); } } catch { /* log noise */ }
      });
      await this.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "openvelocity-engine", version: "0.1.0" } }).catch(e => { disconnect(e.message); p.kill(); throw e; });
      p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      // It was restarted during background work: it must not take the mouse now.
      if (this.behind) await this.rpc("tools/call", { name: "background", arguments: { on: true, ...this.behind } });
    })();
    return this.ready;
  }

  private rpc(method: string, params: unknown, timeoutMs = 30000): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiters.delete(id); reject(new Error(`desktop ${method} timed out`)); }, timeoutMs);
      this.waiters.set(id, (m) => { clearTimeout(t); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
      this.proc!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    return (await this.callFull(name, args)).text;
  }

  /** Text plus any image blocks (screenshots come back as base64 PNG). */
  async callFull(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; images: string[] }> {
    if (name === "screenshot") args = { ...ownWindows(), ...args };
    return timed("desktop.call", { tool: name, args }, () => this.rawCall(name, args),
      (r) => ({ chars: r.text.length, images: r.images.length, text: name === "ui_elements" ? undefined : r.text.slice(0, 500) }));
  }

  private async rawCall(name: string, args: Record<string, unknown>): Promise<{ text: string; images: string[] }> {
    await this.start();
    const r = await this.rpc("tools/call", { name, arguments: args });
    const content: any[] = r?.content ?? [];
    const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (r?.isError) throw new Error(text || `${name} failed`);
    return { text, images: content.filter((c) => c.type === "image").map((c) => c.data) };
  }

  /** Take the screen, mouse and keyboard, or leave them to the user and work in the background. */
  async background(on: boolean, app = "", part = false): Promise<void> {
    if (!on && !this.behind) return;
    this.behind = null;
    try { if (on || this.proc) await this.call("background", { on, app, part }); }
    catch (e) { this.proc?.kill(); throw e; } // unsure which way it works now: start afresh
    this.behind = on ? { app, part } : null;
  }

  stop(): void { this.proc?.kill(); }
}

/** Run the openvelocity CLI (status/start/stop) and parse its JSON tail. */
export function cli(cmd: "status" | "start" | "stop"): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(PY, [OV_CLI, cmd], { timeout: 20000 }, (err, stdout) => {
      if (err) return reject(err);
      const i = stdout.indexOf("{");
      try { resolve(JSON.parse(stdout.slice(i))); } catch { resolve({ raw: stdout }); }
    });
  });
}
