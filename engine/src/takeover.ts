// Notices a person using the mouse or keyboard while a task runs (macOS). The helper reports only
// the kind of input, never keys, text or positions.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { log } from "./log.ts";

const HELPER = process.env.OV_INPUT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "build", "bin", "input");
export type HumanInput = "move" | "click" | "scroll" | "key";

/** Emits "human" with the kind of input and the app that got it, and "stop" when Esc is pressed twice. */
export class Takeover extends EventEmitter {
  private proc: ChildProcess | null = null;
  private held = "";

  start(): void {
    if (this.proc || process.platform !== "darwin" || !fs.existsSync(HELPER)) return;
    const p = spawn(HELPER, ["--watch", String(process.env.OV_APP_PID || process.ppid)], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    if (this.held) p.stdin!.write(`hold ${this.held}\n`);
    p.on("error", () => {});
    p.stdin!.on("error", () => {});
    p.on("exit", () => { if (this.proc === p) this.proc = null; });
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      if (this.proc !== p) return;
      if (line === "stop") this.emit("stop");
      const [kind, pid] = line.split(" ");
      if (["move", "click", "scroll", "key"].includes(kind)) this.emit("human", kind as HumanInput, Number(pid) || 0);
      else if (line !== "stop") log("takeover." + (line === "ready" ? "ready" : "unavailable"));
    });
  }

  /** These apps are worked on in the background. If one puts itself in front, it is sent back. */
  hold(pids: number[]): void {
    const held = [...new Set(pids)].sort().join(" ");
    if (held === this.held) return;
    this.held = held;
    this.proc?.stdin?.write(`hold ${held}\n`);
  }

  stop(): void {
    const p = this.proc;
    this.proc = null;
    p?.stdin?.end();
    p?.kill();
  }
}
