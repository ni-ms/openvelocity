// What the app knows about each model, and learns by using it. Models differ: some do best with full
// instructions, others think for half a minute about a click unless they are told to just take the next
// step. Nothing learned about one model is ever used for another.
import type { Memory } from "./memory.ts";
import { PRESETS, type ProviderConfig } from "./providers.ts";

/** full: all the rules, with checking left to the model. short: only the next step, for models that overthink. */
export type Style = "full" | "short";
/** One planner reply: how long it took, and whether it turned out wrong or unusable. */
export interface Sample { ms: number; slip?: boolean }
export interface Profile {
  /** What the user wants. auto: whatever works better. */
  choice: "auto" | Style;
  style: Style;
  /** start: known when the app was made. slow: it was too slow with full ones. no-gain, worse: short ones were tried and did not help. */
  why?: "start" | "slow" | "no-gain" | "worse";
  /** Its usual time with full instructions, when short ones were tried. */
  before?: number;
  usualMs?: number;
  /** Not learned: it multiplies the requests, so it is only set for models known to be free. */
  race?: number;
  full: Sample[]; short: Sample[];
}
const ENOUGH = 6, KEEP = 20, SLOW_MS = 10_000;

export const modelKey = (cfg: Pick<ProviderConfig, "kind" | "model">): string => `${cfg.kind}:${cfg.model || "default"}`;
const median = (of: Sample[]) => [...of].sort((a, b) => a.ms - b.ms)[of.length >> 1]?.ms;
const slips = (of: Sample[]) => (of.length ? of.filter((s) => s.slip).length / of.length : 0);

/** Add what was seen in one task, and change the instructions if the numbers say so. */
export function learn(p: Profile, style: Style, seen: Sample[]): Profile {
  const next: Profile = { ...p, [style]: [...p[style], ...seen].slice(-KEEP) };
  if (next[next.style].length >= 3) next.usualMs = median(next[next.style]);
  if (next.choice !== "auto") return next;
  if (next.style === "full" && !next.why && next.full.length >= ENOUGH && median(next.full)! >= SLOW_MS)
    return { ...next, style: "short", why: "slow", before: median(next.full), usualMs: undefined, short: [] };
  if (next.style === "short" && next.why === "slow" && next.short.length >= ENOUGH) {
    const why = median(next.short)! > next.before! * 0.75 ? "no-gain" : slips(next.short) > slips(next.full) + 0.25 ? "worse" : undefined;
    if (why) return { ...next, style: "full", why, usualMs: median(next.full) };
  }
  return next;
}

export class Profiles {
  private memory: Memory;
  constructor(memory: Memory) { this.memory = memory; }
  get(cfg: Pick<ProviderConfig, "kind" | "model">): Profile {
    const known = Object.values(PRESETS).find((p) => p.kind === cfg.kind && p.known?.[cfg.model])?.known?.[cfg.model];
    const start: Profile = { choice: "auto", style: known?.style ?? "full", ...(known ? { why: "start" as const, usualMs: known.usualMs } : {}), full: [], short: [] };
    try { return { ...start, ...JSON.parse(this.memory.model(modelKey(cfg)) ?? "{}"), race: known?.race }; } catch { return { ...start, race: known?.race }; }
  }
  style(cfg: Pick<ProviderConfig, "kind" | "model">): Style { const p = this.get(cfg); return p.choice === "auto" ? p.style : p.choice; }
  /** Returns whether the instructions changed. */
  learn(cfg: ProviderConfig, style: Style, seen: Sample[]): boolean {
    if (!seen.length) return false;
    const old = this.get(cfg), next = learn(old, style, seen);
    this.memory.setModel(modelKey(cfg), JSON.stringify(next));
    return next.style !== old.style;
  }
  choose(cfg: Pick<ProviderConfig, "kind" | "model">, choice: Profile["choice"]): void { this.memory.setModel(modelKey(cfg), JSON.stringify({ ...this.get(cfg), choice })); }
  /** For the settings: what is known, in numbers. */
  view(cfg: Pick<ProviderConfig, "kind" | "model">) {
    const p = this.get(cfg), style = p.choice === "auto" ? p.style : p.choice, now = p[style];
    return { id: modelKey(cfg), model: cfg.model, choice: p.choice, style, why: p.choice === "auto" ? p.why : undefined, before: p.before, usualMs: median(now), steps: now.length, slips: now.filter((s) => s.slip).length };
  }
}
