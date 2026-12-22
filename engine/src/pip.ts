// Live pictures of the windows being worked in, for picture in picture. The native helper sends one only
// when something changed. They stay in memory: nothing is saved.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { log } from "./log.ts";

const HELPER = process.env.OV_LIVE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "build", "bin", "live");
const WIDTH = 720; // sharp in a small window on a Retina screen

/** Emits "frame" with a window id and a base64 JPEG of it. */
export class Pip extends EventEmitter {
  private proc: ChildProcess | null = null;
  private windows = "";
  last = new Map<number, string>();

  /** Show these windows from now on. */
  follow(windows: number[]): void {
    const wanted = [...new Set(windows)].join(" ");
    if (!wanted || (this.proc && wanted === this.windows)) return;
    this.windows = wanted;
    for (const id of this.last.keys()) if (!windows.includes(id)) this.last.delete(id);
    if (!this.proc) this.start();
    this.proc?.stdin!.write(wanted + "\n");
  }

  private start(): void {
    if (process.platform !== "darwin" || !fs.existsSync(HELPER)) return;
    const p = spawn(HELPER, [String(WIDTH)], { stdio: ["pipe", "pipe", "ignore"] });
    this.proc = p;
    log("pip.start", {});
    p.on("error", () => {});
    p.stdin!.on("error", () => {});
    p.on("exit", () => { if (this.proc === p) this.proc = null; });
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      const cut = line.indexOf(" "), id = Number(line.slice(0, cut)), image = line.slice(cut + 1);
      if (this.proc !== p || !this.windows.split(" ").includes(String(id))) return;
      this.last.set(id, image);
      this.emit("frame", id, image);
    });
  }

  stop(): void {
    const p = this.proc;
    this.proc = null; this.windows = ""; this.last.clear();
    p?.stdin?.end();
    p?.kill();
  }
}
