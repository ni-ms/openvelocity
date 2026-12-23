import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ov-assistants-"));
process.env.HOME = dir;
const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
/** A stand-in for an assistant's command line tool. `line` handles one JSON line of input. */
function fake(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require("node:fs"), args = process.argv.slice(2);
const note = (o) => fs.appendFileSync(${JSON.stringify(path.join(dir, "calls"))}, JSON.stringify({ tool: ${JSON.stringify(name)}, ...o }) + "\\n");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const lines = (f) => require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => f(JSON.parse(l)));
note({ args, cwd: process.cwd(), leaked: Object.keys(process.env).filter((k) => k.startsWith("CLAUDE")) });
${body}`, { mode: 0o700 });
  return file;
}
process.env.CLAUDE_TEST_LEAK = "1";
process.env.OV_CLAUDE = fake("claude", `
lines((m) => {
  if (m.type === "control_request") return say({ type: "control_response", response: { response: { models: [{ value: "default", resolvedModel: "claude-o", displayName: "Default (recommended)" }, { value: "small", resolvedModel: "claude-s", displayName: "Small" },
    { value: "opus", resolvedModel: "claude-o", displayName: "Opus 9", supportsEffort: true, supportedEffortLevels: ["low", "max"] }] } } });
  note({ message: m });
  const text = m.message.content.at(-1).text;
  if (text === "slow") return;
  if (text === "limit") return say({ type: "result", is_error: true, result: "You've hit your session limit, resets 3pm" });
  if (text === "login") return say({ type: "result", is_error: true, result: "Not logged in. Please run /login" });
  say({ type: "system" });
  say({ type: "result", is_error: false, result: '{"a":1}', usage: { input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } });
});`);
process.env.OV_CODEX = fake("codex", `
let threads = 0;
lines((m) => {
  note({ method: m.method, params: m.params, answered: m.result ?? m.error });
  const ok = (result) => say({ id: m.id, result });
  if (m.method === "initialize") return ok({});
  if (m.method === "model/list") return ok({ data: [{ model: "big", displayName: "Big One", isDefault: true, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh", description: "Deepest" }] }, { model: "plain", inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }, { model: "old", hidden: true }] });
  if (m.method === "thread/start") return ok({ thread: { id: "t" + ++threads } });
  if (m.method !== "turn/start") return m.id && m.method && ok({});
  const threadId = m.params.threadId, text = m.params.input[0].text;
  ok({ turn: { id: "turn" } });
  if (text === "slow") return;
  if (text === "die") process.exit(1);
  say({ id: 900, method: "item/commandExecution/requestApproval", params: { threadId } });
  say({ method: "item/agentMessage/delta", params: { threadId: "other", delta: "not mine" } });
  if (text !== "limit") for (const delta of ['{"b"', ":2}"]) say({ method: "item/agentMessage/delta", params: { threadId, delta } });
  say({ method: "thread/tokenUsage/updated", params: { threadId, tokenUsage: { last: { inputTokens: 5, outputTokens: 6 } } } });
  say({ method: "turn/completed", params: { threadId, turn: text === "limit" ? { error: { message: "You've hit your usage limit." } } : { error: null } } });
});`);
process.env.OV_ANTIGRAVITY = fake("agy", `
if (args[0] === "conversations") process.exit();
let n = 0; const id = () => "00000000-0000-4000-8000-00000000000" + ++n;
lines((m) => {
  note({ method: m.method, params: m.params, answered: m.result ?? m.error });
  const ok = (result) => say({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "session/list") return ok({ sessions: [{ sessionId: "00000000-0000-4000-8000-0000000000aa", cwd: m.params.cwd }, { sessionId: "00000000-0000-4000-8000-0000000000bb", cwd: "/somewhere/else" }] });
  if (m.method === "session/new") return ok({ sessionId: id(), configOptions: [{ id: "model", currentValue: "two", options: [{ value: "one", name: "One" }, { value: "two", name: "Two" }] }] });
  if (m.params?.configId === "model") return ok({ configOptions: [{ id: "thought_level", options: (m.params.value === "one" ? ["low", "high"] : ["low"]).map((value) => ({ value, name: value + "!" })) }] });
  if (m.method !== "session/prompt") return m.id && m.method && ok({});
  const sessionId = m.params.sessionId;
  say({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId } });
  if (/used up/.test(m.params.prompt[0].text)) { say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\n\u26a0 Individual quota reached. Resets in 1h10m.\\n" } } } }); return ok({ stopReason: "end_turn" }); }
  for (const text of ['{"c"', ":3}"]) say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden" } } } });
  ok({ stopReason: "end_turn" });
});`);

const skip = process.platform === "win32";
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 30)); assert.ok(ok()); };
const { chat, effortFor, listModels, readThinking, supportsImages } = await import("../src/providers.ts");
const assistants = await import("../src/assistants.ts");
const cfg = (kind: any, model = "") => ({ kind, model, apiKey: "", baseUrl: "" });
test.after(() => { assistants.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test("Claude Code plans without tools, and the next question finds a process already waiting", { skip }, async () => {
  const r = await chat(cfg("claude-code", "m"), "SYSTEM", "question", undefined, "QUJD", "quick");
  assert.deepEqual([r.text, r.inputTokens, r.outputTokens], ['{"a":1}', 5, 4]);
  const started = () => calls().filter((c) => c.tool === "claude" && c.args);
  const { args, cwd, leaked } = started()[0], value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual([value("--tools"), value("--model"), value("--effort")], ["", "m", "low"]);
  assert.match(value("--system-prompt"), /^SYSTEM/);
  assert.deepEqual(leaked, []);
  assert.equal(cwd, fs.realpathSync(path.join(dir, ".openvelocity", "assistants", "claude-code")));
  assert.equal(calls().find((c) => c.message).message.message.content[0].source.data, "QUJD");
  await until(() => started().length === 2); // the spare
  await chat(cfg("claude-code", "m"), "SYSTEM", "again", undefined, undefined, "quick");
  await until(() => started().length === 3);
  await assert.rejects(chat(cfg("claude-code", "m"), "SYSTEM", "limit"), /session limit.*another provider/);
  await assert.rejects(chat(cfg("claude-code", "m"), "SYSTEM", "login"), /not signed in/);
  const t0 = performance.now();
  await assert.rejects(chat(cfg("claude-code", "m"), "SYSTEM", "slow", AbortSignal.timeout(100)));
  assert.ok(performance.now() - t0 < 2000);
  assert.deepEqual(await listModels(cfg("claude-code")), [{ id: "small", name: "Small", isDefault: false, levels: [] },
    { id: "opus", name: "Opus 9", isDefault: true, levels: [{ id: "low", name: "Low" }, { id: "max", name: "Max" }] }]);
});

test("Codex uses one server, an unsaved thread per question, and refuses to run anything", { skip }, async () => {
  const [a, b] = await Promise.all([chat(cfg("codex"), "SYSTEM", "one", undefined, "QUJD", "high"), chat(cfg("codex", "plain"), "SYSTEM", "two", undefined, undefined, "quick")]);
  assert.deepEqual([a.text, b.text, a.inputTokens], ['{"b":2}', '{"b":2}', 5]);
  const mine = calls().filter((c) => c.tool === "codex"), turns = mine.filter((c) => c.method === "turn/start");
  assert.equal(mine.filter((c) => c.args).length, 1);
  const thread = mine.find((c) => c.method === "thread/start").params;
  assert.deepEqual([thread.ephemeral, thread.sandbox, thread.approvalPolicy, thread.config.features.shell_tool], [true, "read-only", "never", false]);
  assert.equal(turns.find((t) => t.params.input[0].text === "one").params.effort, "high");
  assert.equal(turns.find((t) => t.params.input[0].text === "one").params.input[1].url, "data:image/png;base64,QUJD");
  assert.equal(turns.find((t) => t.params.input[0].text === "two").params.effort, "medium", "the nearest level this model has");
  await until(() => calls().some((c) => c.tool === "codex" && c.answered?.message === "Not available"));
  const [big, plain] = await listModels(cfg("codex"));
  assert.deepEqual([big.name, big.isDefault, big.levels!.map((l) => l.id), big.levels!.at(-1)], ["Big One", true, ["low", "medium", "high", "xhigh"], { id: "xhigh", name: "Extra high", hint: "Deepest" }]);
  assert.deepEqual([plain.id, plain.levels!.map((l) => l.id)], ["plain", ["medium"]]);
  assert.deepEqual([await supportsImages(cfg("codex")), await supportsImages(cfg("codex", "plain"))], [true, false]);
  await assert.rejects(chat(cfg("codex"), "SYSTEM", "limit"), /Codex: You've hit your usage limit\. Pick another provider/);
  await assert.rejects(chat(cfg("codex"), "SYSTEM", "slow", AbortSignal.timeout(200)));
  await until(() => calls().some((c) => c.method === "turn/interrupt"));
  await assert.rejects(chat(cfg("codex"), "SYSTEM", "die"), /Codex/);
  assert.equal((await chat(cfg("codex"), "SYSTEM", "one")).text, '{"b":2}', "it starts again after stopping");
});

test("Antigravity answers in a session that is deleted with its screenshot", { skip }, async () => {
  const saved = path.join(dir, ".gemini", "antigravity-cli", "brain", "00000000-0000-4000-8000-000000000001");
  fs.mkdirSync(saved, { recursive: true });
  const r = await chat(cfg("antigravity", "two"), "SYSTEM", "question", undefined, "QUJD", "quick");
  assert.equal(r.text, '{"c":3}');
  const mine = () => calls().filter((c) => c.tool === "agy");
  assert.deepEqual(mine().filter((c) => c.method === "session/set_config_option").map((c) => c.params.value), ["two", "low"]);
  assert.equal(mine().find((c) => c.method === "session/prompt").params.prompt[1].data, "QUJD");
  await until(() => mine().some((c) => c.answered?.outcome?.outcome === "cancelled"));
  assert.deepEqual(await listModels(cfg("antigravity")), [{ id: "one", name: "One", isDefault: false, levels: [{ id: "low", name: "low!" }, { id: "high", name: "high!" }] },
    { id: "two", name: "Two", isDefault: true, levels: [{ id: "low", name: "low!" }] }]);
  await until(() => !fs.existsSync(saved));
  await until(() => mine().some((c) => c.args?.[0] === "conversations"));
  const deleted = mine().filter((c) => c.args?.[0] === "conversations").flatMap((c) => c.args.slice(3));
  assert.ok(deleted.includes("00000000-0000-4000-8000-000000000001") && deleted.includes("00000000-0000-4000-8000-0000000000aa"));
  assert.ok(!deleted.includes("00000000-0000-4000-8000-0000000000bb"), "never a conversation from another folder");
  await assert.rejects(chat(cfg("antigravity"), "SYSTEM", "used up"), /^Error: Antigravity: Individual quota reached\. Resets in 1h10m\. Pick another provider/, "a notice sent as an answer");
});

test("a missing assistant says how to go on", { skip }, async () => {
  assistants.stop();
  const before = process.env.OV_CODEX;
  process.env.OV_CODEX = path.join(dir, "nothing-here");
  await assert.rejects(chat(cfg("codex"), "SYSTEM", "one"), /Codex is not installed/);
  process.env.OV_CODEX = before;
});

test("the thinking level applies to planning, and an API that refuses a setting is asked without it", async () => {
  assert.deepEqual([undefined, "auto", "xhigh"].map((t) => [effortFor(t, false), effortFor(t, true)]), [["quick", "careful"], ["quick", "careful"], ["xhigh", "xhigh"]]);
  assert.deepEqual(["thorough", "balanced", "max", "", 5, "a b"].map(readThinking), ["high", "medium", "max", "auto", "auto", "auto"]);
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let data = ""; for await (const c of req) data += c;
    const b = JSON.parse(data); seen.push(b);
    const bad = b.temperature !== undefined ? "Unsupported parameter: temperature" : b.output_config ? "This model does not support the effort parameter" : "";
    if (bad) return res.writeHead(400).end(JSON.stringify({ error: { message: bad } }));
    res.end(JSON.stringify(b.max_tokens ? { content: [{ type: "text", text: "{}" }] } : { choices: [{ message: { content: "{}" } }] }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const kind of ["openai", "anthropic"] as const) for (let i = 0; i < 2; i++) assert.equal((await chat({ kind, baseUrl, apiKey: "k", model: "m" }, "s", "u", undefined, undefined, "high")).text, "{}");
    assert.equal(seen.length, 6, "each refused setting costs one extra request, once");
    assert.equal(seen[1].reasoning_effort, "high");
    assert.equal(seen[3].output_config.effort, "high");
  } finally { server.close(); }
});

test("models of an API come with their names and levels, as far as it tells", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url!);
    res.end(JSON.stringify({ data: [
      { id: "c", display_name: "Claude C", capabilities: { effort: { supported: true, max: { supported: true }, low: { supported: true }, xhigh: { supported: false } } } },
      { id: "b", name: "B", supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["high", "low"] } }, { id: "d", name: "D", supported_parameters: ["seed"] }, { id: "a" }] }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const list = await listModels({ kind: "anthropic", baseUrl, apiKey: "k", model: "" });
    assert.deepEqual(list.map((m) => [m.id, m.name, m.levels?.map((l) => l.id)]), [["a", "a", undefined], ["b", "B", ["low", "high"]], ["c", "Claude C", ["low", "max"]], ["d", "D", []]]);
    await listModels({ kind: "openai", baseUrl, apiKey: "k", model: "" });
    assert.deepEqual(seen, ["/models?limit=1000", "/models"]);
  } finally { server.close(); }
});
