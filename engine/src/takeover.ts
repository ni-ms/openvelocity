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

/** Emits "human" with the kind of input, and "stop" when Esc is pressed twice. */
export class Takeover extends EventEmitter {
  private proc: ChildProcess | null = null;
  /** The helper is running and allowed to see input. */
  watching = false;

  start(): void {
    if (this.proc || process.platform !== "darwin" || !fs.existsSync(HELPER)) return;
    const p = spawn(HELPER, ["--watch", String(process.env.OV_APP_PID || process.ppid)], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    p.on("error", () => {});
    p.stdin!.on("error", () => {});
    p.on("exit", () => { if (this.proc === p) { this.proc = null; this.watching = false; } });
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      if (this.proc !== p) return;
      if (line === "stop") this.emit("stop");
      else if (["move", "click", "scroll", "key"].includes(line)) this.emit("human", line as HumanInput);
      else { this.watching = line === "ready"; log("takeover." + (this.watching ? "ready" : "unavailable")); }
    });
  }

  stop(): void {
    const p = this.proc;
    this.proc = null;
    this.watching = false;
    p?.stdin?.end();
    p?.kill();
  }
}
