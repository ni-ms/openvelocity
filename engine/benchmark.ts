// Opt-in planning check against a real model. No screen access, no actions carried out, nothing saved.
import { SYSTEM_PROMPT, readTurn } from "./src/orchestrator.ts";
import { OPENCODE_DEFAULT_MODEL, chat } from "./src/providers.ts";
import { stop, warm } from "./src/opencode-server.ts";
import { scenarios } from "./scenarios.ts";

const model = process.argv[2] || OPENCODE_DEFAULT_MODEL;
const parallel = Number(process.env.OV_BENCH_PARALLEL ?? 4);
try {
  console.log(model, "warmup (ms)", Math.round(await warm(model)));
  const times: number[] = [], queue = [...scenarios];
  let passed = 0;
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const t = performance.now();
      let ok = false, note = "";
      try {
        const r = await chat({ kind: "opencode", baseUrl: "", apiKey: "", model }, SYSTEM_PROMPT,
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
} finally { stop(); }
