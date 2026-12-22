// Names to listen for. A speech recognizer replaces a name it does not know with ordinary words that
// sound alike, unless it is told which names to expect.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message } from "./orchestrator.ts";

/** Apple advises against more than 100 phrases. */
const MOST = 100;

/** Words that look like names: capitals within a sentence, or capitals and digits within a word. Neighbours stay together. */
export function names(text: string): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const end = () => { if (run.length && run.length <= 3) out.push(run.join(" ")); run = []; };
  let starts = true; // the first word of a sentence has a capital anyway
  for (const raw of text.replace(/https?:\/\/\S+|[~/]\S*\/\S*/g, " . ").split(/\s+/)) {
    const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/, "");
    const mixed = /\p{L}/u.test(word) && /\p{Ll}\p{Lu}|\p{Lu}{2}|\p{L}\p{N}/u.test(word), capital = /^\p{Lu}\p{L}+$/u.test(word);
    if (word.length > 1 && word.length <= 30 && (mixed || (capital && !starts))) run.push(word); else end();
    if (/[^\p{L}\p{N}'’]$/u.test(raw)) end();
    starts = !word || /[.!?:"“(]$/.test(raw);
  }
  end();
  return out;
}

/** What to listen for, the most telling first: the user's own list, then the conversation, the apps and the screen. */
export function vocabulary(own: string, messages: Message[], apps: string[], screen: string[] = []): string[] {
  const out = new Map<string, string>();
  const add = (list: string[], most: number) => {
    for (const w of list) {
      const word = w.trim(), key = word.toLowerCase();
      if (most <= 0 || out.size >= MOST) return;
      if (word.length > 1 && word.length <= 40 && !out.has(key)) { out.set(key, word); most--; }
    }
  };
  add(own.split(/[,\n]/), 60);
  add([...messages].reverse().flatMap((m) => names(m.text)), 30);
  add(screen.flatMap(names), 20);
  add(apps, MOST);
  return [...out.values()];
}

let apps: { list: string[]; t: number } | undefined;
/** Apps the user installed. Those that come with the system have names every recognizer knows. */
export function installedApps(dirs = ["/Applications", path.join(os.homedir(), "Applications")]): string[] {
  if (apps && Date.now() - apps.t < 10 * 60_000) return apps.list;
  const list = dirs.flatMap((dir) => { try { return fs.readdirSync(dir); } catch { return []; } })
    .filter((f) => f.endsWith(".app")).map((f) => f.slice(0, -4));
  apps = { list, t: Date.now() };
  return list;
}
