// Opt-in planning check against a real model. No screen access, no actions carried out, nothing saved.
// node benchmark.ts [model] [provider] [split]: the provider is an entry of providers.json that uses your login.
import { BEHIND, instructions, readTurn, splitting } from "./src/orchestrator.ts";
import { PRESETS, chat, ownLogin, type ProviderConfig } from "./src/providers.ts";
import * as assistants from "./src/assistants.ts";
import { Memory } from "./src/memory.ts";
import { Profiles } from "./src/profiles.ts";
import { stop } from "./src/opencode-server.ts";
import { scenarios, splits } from "./scenarios.ts";

const preset = PRESETS[process.argv[3] ?? "opencode"];
if (!preset || !ownLogin(preset.kind)) throw new Error("Choose a provider that uses your login: " + Object.keys(PRESETS).filter((id) => ownLogin(PRESETS[id].kind)).join(", "));
const model = process.argv[2] || preset.model, cfg: ProviderConfig = { kind: preset.kind, baseUrl: "", apiKey: "", model };
// "split" as third argument: with several windows on offer. Only what is worth it may be split.
const offer = process.argv[4] === "split", all = offer ? [...splits, ...scenarios.map((s) => ({ ...s, ok: (r: any, a: any) => !r.split?.length && s.ok(r, a) }))] : scenarios;
// Instructed as the app would without having learned anything yet. OV_STYLE=full or short tries the other way.
const { system, go } = instructions((process.env.OV_STYLE as "full" | "short") || new Profiles(new Memory(":memory:")).style(cfg));
const parallel = Number(process.env.OV_BENCH_PARALLEL ?? 4);
try {
  console.log(preset.label, model || "default model", "warmup (ms)", Math.round((await chat(cfg, "", "Reply with: {}", undefined, undefined, "quick")).ms));
  const times: number[] = [], queue = [...all];
  let passed = 0;
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const t = performance.now();
      let ok = false, note = "";
      try {
        const r = await chat(cfg, system,
          `Today: ${new Date().toDateString()}\nCurrent request and updates (keep unfinished parts unless corrected or cancelled):\nUser: ${s.request}\nDone so far:\n${s.done ?? "(nothing yet)"}\n${offer ? `${BEHIND}\n${splitting(3)}\n` : ""}${s.screen}${go}`, AbortSignal.timeout(45_000), undefined, "quick"); // ordinary steps
        const reply = readTurn(r.text);
        ok = s.ok(reply, reply.actions ?? []);
        if (!ok) note = r.text.slice(0, 400);
        else if (reply.split) note = reply.split.map((p) => `${p.title} [${p.app}]`).join(" + ");
      } catch (e) { note = (e as Error).message; }
      const ms = Math.round(performance.now() - t);
      times.push(ms);
      if (ok) passed++; else process.exitCode = 1;
      console.log(ok ? "pass" : "FAIL", `${ms} ms`, s.name, note);
    }
  }));
  times.sort((a, b) => a - b);
  console.log(`${passed}/${all.length} passed, median ${times[times.length >> 1]} ms, slowest ${times.at(-1)} ms`);
} finally { stop(); assistants.stop(); }
