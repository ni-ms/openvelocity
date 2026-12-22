// Opt-in planning check against a real model. No screen access, no actions carried out, nothing saved.
// node benchmark.ts [model] [provider]: the provider is an entry of providers.json that uses your login.
import { SYSTEM_PROMPT, readTurn } from "./src/orchestrator.ts";
import { PRESETS, chat, ownLogin, type ProviderConfig } from "./src/providers.ts";
import * as assistants from "./src/assistants.ts";
import { stop } from "./src/opencode-server.ts";
import { scenarios } from "./scenarios.ts";

const preset = PRESETS[process.argv[3] ?? "opencode"];
if (!preset || !ownLogin(preset.kind)) throw new Error("Choose a provider that uses your login: " + Object.keys(PRESETS).filter((id) => ownLogin(PRESETS[id].kind)).join(", "));
const model = process.argv[2] || preset.model, cfg: ProviderConfig = { kind: preset.kind, baseUrl: "", apiKey: "", model };
const parallel = Number(process.env.OV_BENCH_PARALLEL ?? 4);
try {
  console.log(preset.label, model || "(its default model)", "warmup (ms)", Math.round((await chat(cfg, "", "Reply with: {}", undefined, undefined, "quick")).ms));
  const times: number[] = [], queue = [...scenarios];
  let passed = 0;
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const t = performance.now();
      let ok = false, note = "";
      try {
        const r = await chat(cfg, SYSTEM_PROMPT,
          `Today: ${new Date().toDateString()}\nCurrent request and updates (keep unfinished parts unless corrected or cancelled):\nUser: ${s.request}\nDone so far:\n${s.done ?? "(nothing yet)"}\n${s.screen}`, AbortSignal.timeout(45_000), undefined, "quick"); // ordinary steps
        const reply = readTurn(r.text);
        ok = s.ok(reply, reply.actions ?? []);
        if (!ok) note = r.text.slice(0, 400);
      } catch (e) { note = (e as Error).message; }
      const ms = Math.round(performance.now() - t);
      times.push(ms);
      if (ok) passed++; else process.exitCode = 1;
      console.log(ok ? "pass" : "FAIL", `${ms} ms`, s.name, note);
    }
  }));
  console.log(`${passed}/${scenarios.length} passed, median ${times.sort((a, b) => a - b)[times.length >> 1]} ms`);
} finally { stop(); assistants.stop(); }
