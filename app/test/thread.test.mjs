import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the task thread shows expandable work, legacy steps included, then the reply", async () => {
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { Thread } = await vite.ssrLoadModule("/src/Thread.tsx");
    const run = {
      startedAt: 1, state: "done",
      messages: [{ role: "user", text: "Request", t: 1 }, { role: "agent", kind: "summary", text: "Full response", t: 5 }],
      thoughts: [{ t: 2, turn: 0, ms: 120, app: "Example", plan: ["Apply"], notes: [], check: "Result observed" }],
      steps: [{ id: "t0a0", state: "done", label: "Legacy step" }, { id: "t0a1", state: "skipped", label: "Skipped step" }],
    };
    const render = () => renderToStaticMarkup(createElement(Thread, { run }));
    assert.match(render(), /Request.*<details.*Worked for.*2 steps.*Full response/s);
    assert.doesNotMatch(render(), /class="round"|class="chain"/, "collapsed work skips all its rows");
    run.state = "failed";
    run.error = "Could not verify";
    run.messages.push({ role: "agent", kind: "error", text: run.error, t: 6 });
    assert.equal(render().split(run.error).length, 2);

    // The plan has to be readable before it is approved.
    const review = renderToStaticMarkup(createElement(Thread, { run: { ...run, error: undefined, state: "review" } }));
    assert.match(review, /Legacy step.*Skipped step.*Result observed.*Full response/s);
    const open = [...review.matchAll(/<details class="round" open/g)];
    assert.equal(open.length, 1);

    // What was added to its memory shows under the reply, until the next request.
    const kept = { ...run, error: undefined, state: "done", remembered: { t: 9, notes: ["The file is in Downloads", "Second"], lasting: ["Prefers PDF"] } };
    assert.match(renderToStaticMarkup(createElement(Thread, { run: kept })), /Remembered in this chat: The file is in Downloads.*and 1 more.*Learned for later: Prefers PDF/);
    assert.doesNotMatch(renderToStaticMarkup(createElement(Thread, { run: { ...kept, messages: [...kept.messages, { role: "user", text: "Next", t: 10 }] } })), /Remembered in this chat/);

    // Slow parts are named without opening anything. Time spent waiting for the person is not work.
    const slow = { ...run, error: undefined, state: "done", steps: [], thoughts: [{ ...run.thoughts[0], phases: [{ kind: "think", ms: 12_000, why: "The model was slow." }, { kind: "load", ms: 3000 }, { kind: "you", ms: 60_000 }] }] };
    const html = renderToStaticMarkup(createElement(Thread, { run: slow }));
    assert.match(html, /Worked for 15 seconds/);
    assert.match(html, /1 min 0 s waiting for you, 12 s waiting for the model, 3 s waiting for apps and pages/);
    const working = renderToStaticMarkup(createElement(Thread, { run: { ...slow, state: "planning" } }));
    assert.match(working, /The model was slow\. \(12\.0 s\)/);
    assert.doesNotMatch(working, /Result observed/, "a closed round skips its detailed check");
    const begun = renderToStaticMarkup(createElement(Thread, { run: { ...slow, state: "planning", thoughts: [], messages: slow.messages.slice(0, 1), now: { kind: "think", since: Date.now() - 9500 } } }));
    assert.match(begun, /Deciding what to do.*9 s.*Still waiting for the model/s);

    const { share, plain } = await vite.ssrLoadModule("/src/api.ts");
    const old = { steps: [{ id: 1, state: "done" }, { id: 2, state: "waiting" }], messages: [{ text: "a" }] };
    const next = share(old, { steps: [{ id: 1, state: "done" }, { id: 2, state: "done" }], messages: [{ text: "a" }] });
    assert.ok(next !== old && next.steps[0] === old.steps[0] && next.messages === old.messages, "unchanged parts keep their identity");
    assert.equal(next.steps[1].state, "done");
    assert.equal(share(old, structuredClone(old)), old);
    assert.notEqual(share(old, { steps: old.steps }), old, "a removed field counts as a change");
    assert.equal(plain("\u201cCaf\u00e9\u201d \u2713 a \u00b7 b\u2026"), '"Caf\u00e9" a, b...');
  } finally {
    await vite.close();
  }
});
