# OpenVelocity Architecture

Status (2026-12-21): **v0.1 runs on macOS.**

## Current implementation

Tauri starts the Node engine. A request goes through `server.ts` and `orchestrator.ts`. Each round reads the foreground accessibility tree over a persistent Python MCP process. Models that accept images also receive a screenshot every round. The engine sends bounded history, contextual lessons and the current observation to the planner. It executes the returned batch sequentially and observes again before completion. Read-only answers need no input actions.

The OpenCode planner uses a local server with a separate planner profile and no requested tool permissions. Unsupported reasoning variants fall back to the provider default. Background search uses a separate OpenCode CLI invocation. See the [README](../README.md#planner-and-diagnostics) for measurements and configuration.

### The panel window

Resizing a window together with its page shows the old picture in the wrong place for a frame. So the page has a fixed size (`PAGE` in `lib.rs`), stays pinned to the corner the bar sits in, and the window only reveals more or less of it. The window grows before the panel does and shrinks after it. When the bar is moved to another corner, `Pill.tsx` draws both sides before the window switches.

### Working in the background

`desktop.py` keeps one target window (`DarwinBackend.bg`). While it is set, every tool applies to that window, so the engine works the same way in both modes. `ax --background` reads it and keeps a sliver of it uncovered, `capture --window` takes its picture with its open menus, and `input --to` posts events to its process instead of the shared pointer and keyboard. Command shortcuts go through the app's menu, because only the front app receives them. `input --watch` returns the front to the user's app when the target activates itself. `live` streams the window to the `pip` window through `pip.ts` and the feed. It is a separate program because macOS serves one capture at a time per program.

### Several windows at once

Every run that works gets a `Seat`: its own `Desktop` connection, target window and cursor. `Orchestrator.split` runs the parts of a request as child runs (`Run.parent`), shows each as one step of its task and hands the results back to the planner. The planner only learns about splitting when at least two seats are free. `pauseOthers` lets background tasks go on beside each other up to the limit.

The desktop servers coordinate through file locks (`Shared` in `desktop.py`), which end with their process. A window belongs to one server. Input to the same app, the clipboard and screenshots are taken in turns, and a batch of input keeps its turn (`background hold`). With company in the same app, `input` proves that its window has the keys before typing, and waits until they are processed before the next one may change it.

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
