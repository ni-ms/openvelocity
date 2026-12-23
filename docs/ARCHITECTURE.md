# OpenVelocity Architecture

Status (2026-12-21): **v0.1 runs on macOS.**

## Current implementation

Tauri starts the Node engine. A request goes through `server.ts` and `orchestrator.ts`. Each round reads the foreground accessibility tree over a persistent Python MCP process. Models that accept images also receive a screenshot every round. The engine sends bounded history, contextual lessons and the current observation to the planner. It executes the returned batch sequentially and observes again before completion. Read-only answers need no input actions.

The OpenCode planner uses a local server with a separate planner profile and no requested tool permissions. Unsupported reasoning variants fall back to the provider default. Web search calls the search services of that server directly (`search` in `opencode-server.ts`), without a model in between, which takes about half a second. If an older OpenCode has none, a model with a search tool does it through the CLI, which takes ten seconds or more. See the [README](../README.md#planner-and-diagnostics) for measurements and configuration.

### The panel window

Resizing a window together with its page shows the old picture in the wrong place for a frame. So the page has a fixed size (`PAGE` in `lib.rs`), stays pinned to the corner the bar sits in, and the window only reveals more or less of it. The window grows before the panel does and shrinks after it. When the bar is moved to another corner, `Pill.tsx` draws both sides before the window switches.

### Working in the background

`desktop.py` keeps one target window (`DarwinBackend.bg`). While it is set, every tool applies to that window, so the engine works the same way in both modes. `ax --background` reads it and keeps a sliver of it uncovered, `capture --window` takes its picture with its open menus, and `input --to` posts events to its process instead of the shared pointer and keyboard. Command shortcuts go through the app's menu, because only the front app receives them. `input --watch` returns the front to the user's app when the target activates itself. `live` streams the window to the `pip` window through `pip.ts` and the feed. It is a separate program because macOS serves one capture at a time per program.

### Several windows at once

Every run that works gets a `Seat`: its own `Desktop` connection, target window and cursor. `Orchestrator.split` runs the parts of a request as child runs (`Run.parent`), shows each as one step of its task and hands the results back to the planner. The planner only learns about splitting when at least two seats are free. `pauseOthers` lets background tasks go on beside each other up to the limit.

The desktop servers coordinate through file locks (`Shared` in `desktop.py`), which end with their process. A window belongs to one server. Input to the same app, the clipboard and screenshots are taken in turns, and a batch of input keeps its turn (`background hold`). With company in the same app, `input` proves that its window has the keys before typing, and waits until they are processed before the next one may change it.

### Understanding speech

A recognizer that does not know a name writes ordinary words that sound alike. Three things work against that. `vocabulary.ts` collects names to listen for: the user's own list, names from the conversations and the screen, and the installed apps. `ov-listen` gives them to Apple's recognizer. On macOS 26 it also lets Apple's newer recognizer read each finished sentence. That one takes no names, but mishears other things. The planner model, which already decided whether a sentence is complete and meant for the assistant, now compares both readings and returns the sentence that was probably said (`HEAR_PROMPT` in `voice.ts`). A correction that does not sound like either reading is dropped. If the model is slow or fails, the best reading is used as it is.

Names from the screen are used only while recognition runs on this computer. They are never sent to a cloud speech service. `ov-listen --play file.wav` hears a recording instead of the microphone, for tests.

### What changed on screen

`changes.ts` treats the screen as things with a state. After each batch it pairs them with the ones before and tells the planner what is new, gone, selected, enabled or holds another value. Nothing is called new or gone when the element list was cut off. A click by coordinates is recorded with the name of what it was on. Together with `expect` (what should happen) and the second opinion (whether the request is met), this is the model of the world the planner works with.

### Memory

`Run.memory` is what one conversation keeps in mind. It is saved with the run and is part of `plannerContext`. The planner can add to it at any time with `remember`. The `lessons` table holds what lasts: `kind` is `user` for facts about the user, given to every task, or `lesson` for a technique, chosen by app and words and scored by how the tasks that used it ended.

Planners rarely fill in an optional field, so memory does not depend on one. After each request `Orchestrator.reflect` asks the model, with `MEMORY_PROMPT` in `notes.ts`, for the new memory of the conversation and for anything worth keeping. It runs beside whatever comes next. `mergeNotes` keeps the user's own notes and whatever was added while the model answered. Web pages and screen text are in that record, so the prompt only accepts facts about the user from the user's own words.

### What is learned per model

`profiles.ts` keeps a profile for every model in the `models` table: how long its steps took, which of them were slips, and how it is instructed. `SYSTEM_PROMPT` holds the full instructions. `SHORT_PROMPT` is for models that overthink: they wrote thousands of hidden tokens to decide on one click, whatever thinking level was set, because they were told to plan ahead, compare and double-check. It asks for the next step only, and `GO` repeats that as the last line, where it counts most. Such a model also gets a shorter history, without remarks that merely say the screen changed.

`learn` switches a slow model to short instructions, measures again and switches back if that did not help. Only steps with a quick thinking level count, because a slow level is a choice. A run keeps the instructions it started with. What is known beforehand is in `known` in `providers.json`. `race` there sends each planner request several times at once and uses the first answer. It is never learned, because it multiplies the requests: it is only meant for free models whose time varies widely, such as SubQ Savant. `reflect` can add a rule for the model (`kind` is `model`) after two slips in one request. Everything is looked up by model, so nothing reaches another one.

These apply to every model, because they correct the app and not the model: texts are quoted in full (`recall`), since a command cut short looks mistyped and gets typed again, and steps held back when a batch is cut are named, so the next round goes on with them.

### Going in circles

Checks of single steps cannot see that a task gets nowhere, because every step may work. `circles.ts` remembers which action was taken on which screen. Several known steps in a row, with others in between, mean it is going back and forth: the planner is told, then the step is refused, then the task stops with the reason. Repeating one step, such as undo, and steps with new input do not count. The planner sees only the current screen, so it writes what it needs later into `found`, which stays in its context and with the saved task. `remember` is for the conversation as a whole and is shown to the user, `found` for the steps ahead.

### Verification and recovery

The planner proposes an observable condition for a batch in `expect`. The engine checks it against the initial observation, then against the updated one. Navigation ends a batch so the next plan can use fresh coordinates. Keyboard and mouse calls carry the observed app name. On macOS the native helper reads the focused window and lists other windows for switching. App selection resolves bundle file names, declared display names or unique whole-word prefixes, and accepts any of these as the running name. URL dispatch can use a named app or the current app when it registers HTTP and HTTPS.

`verification.ts` compares foreground labels, values, selected state and focused window titles. Element numbering, coordinates and background titles are excluded. Incomplete snapshots cannot establish that text disappeared. Without a planned check, completion requires newly observed text, the local path check, or the model describing the result in a changed screenshot. Region and path comparisons use short-lived display frames that preserve the planner's screenshot coordinate mapping. Pixel changes alone cannot establish semantic correctness.

Unverified actions feed a description of the failed check back to the planner. The engine limits repeated inputs and refuses premature completion, including `no_action` after an unsuccessful action. Activity summaries, plans, results and messages persist with the session. The panel reconstructs their order using round timestamps for older steps.

## General by design

There are no site matchers, app-specific procedures, request keywords or built-in workflows. The model plans from the request, the accessibility tree and the screenshot, using a small set of generic actions. App names resolve from installed bundles. The model, provider and tunable limits are configuration (`engine/providers.json`, `engine/src/config.ts`). Keep it that way: fix a failing task by improving a generic action, check or instruction, never by naming the site, app or subject.

## Security boundaries

- The engine binds to `127.0.0.1` only. Every HTTP and WebSocket request needs the token, and browser origins are limited to the app's own.
- Desktop actions require the access switch (`~/.openvelocity/enabled`), which lasts one hour.
- Steps the model marks with `confirm` wait until the user allows them.
- API keys are stored in SQLite with owner-only file permissions.

## Repository map

```
app/                Tauri 2 app (React UI in src/, Rust shell in src-tauri/)
engine/             TypeScript engine (src/, test/)
native/             macOS helpers: accessibility reader (ax) and input (input)
desktop.py          Desktop MCP server: macOS and Linux backends
windows_backend.py  Win32 backend
openvelocity        CLI and MCP entry (status/start/stop/mcp/chat)
vendor/             Unmodified upstream Desktop MCP and its license
tests/              Python tests for the desktop layer
dev.sh              One-command development launch
```
