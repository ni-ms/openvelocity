// Live pictures of the window being worked on, for the small picture-in-picture window. The native helper
// sends one only when something changed. They stay in memory: nothing is saved.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { log } from "./log.ts";

const HELPER = process.env.OV_LIVE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "build", "bin", "live");
const WIDTH = 720; // sharp in a small window on a Retina screen

/** Emits "frame" with a base64 JPEG. */
export class Pip extends EventEmitter {
  private proc: ChildProcess | null = null;
  private window = 0;
  last = "";

  /** Show this window from now on. */
  follow(window: number): void {
    if (!window || (this.proc && window === this.window)) return;
    this.window = window;
    if (this.proc) { this.proc.stdin!.write(`${window}\n`); return; }
    if (process.platform !== "darwin" || !fs.existsSync(HELPER)) return;
    const p = spawn(HELPER, [String(window), String(WIDTH)], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    log("pip.start", {});
    p.on("error", () => {});
    p.stdin!.on("error", () => {});
    p.on("exit", () => { if (this.proc === p) this.proc = null; });
    readline.createInterface({ input: p.stdout! }).on("line", (line) => { if (this.proc === p) this.emit("frame", this.last = line); });
  }

  stop(): void {
    const p = this.proc;
    this.proc = null; this.window = 0; this.last = "";
    p?.stdin?.end();
    p?.kill();
  }
}
