# OpenVelocity

Fast, cloud-brained computer use. Tauri desktop app + TypeScript engine (SQLite) + Desktop MCP fork for native control. Architecture: docs/ARCHITECTURE.md.

## Run the app (macOS)

    ./dev.sh

Needs Node.js 22.6+, Rust, Xcode Command Line Tools, Homebrew for cliclick and the opencode CLI (logged in). `./dev.sh` serves the optimised UI; `./dev.sh --hot` reloads it while you edit. The launcher runs setup-mac.sh if desktop helpers are missing or the native reader changed. Requests are planned by OpenCode Go's SubQ Savant (`opencode-go/subq-savant-1.4-free`) by default; change it in the panel -> Settings > Planner. See [Providers](#providers).

It works with the apps you already have open, your own browser included, through the accessibility tree and the real mouse and keyboard. Turn on Desktop access in the panel's Settings, and allow Accessibility and Screen Recording for the app that starts it (the terminal, when you use `./dev.sh`).

Click the bar's text and type: that starts a new task, or steers the one that is running. Press Option+Space or the arrow to read the full reply. Open **Worked for** in a task to see each round, and open a round for its chain of thought: what it looked at, how it decided, what it did and how it checked, with the time each part took and the reason when one was slow. A diagonal arrow marks input sent without a verified result. **All tasks** reopens saved conversations. Point at a button to see what it does and its shortcut.

| Shortcut | What it does |
| --- | --- |
| Option+Space | Open or close the panel |
| Ctrl+Option+N | New task |
| Ctrl+Option+T | All tasks |
| Ctrl+Option+M | Mic on or off |
| Ctrl+Option+S | Settings |
| Option+D | Draw on the screen |
| Esc Esc | Stop the task |

With the mic on, just talk: a sentence starts a task, and while one is running it steers that task. Speech continues the conversation open in the panel, even after its task finished, so follow-ups keep their context. Choose **+ New task** before speaking to start a separate one: it still knows your recent tasks (`recentTasks`, default 6, within `recentTaskHours`, default 72), so "open that file" works. Speech that seems meant for someone else is not acted on, but is passed along with your next request in case it explains it. A sentence ends after `micSilenceSeconds` (default 1.5) of real silence, and nothing is sent while you are still talking. An unfinished sentence waits `waitForRestMs` (default 4000) for the rest. Switching tasks pauses unfinished desktop work and clears pending speech. All of these are in `~/.openvelocity/config.json`.

It compares two readings of every sentence with the names it knows from your apps, conversations and screen, and corrects what was misheard. If it keeps getting a name wrong, add it under **Settings > Voice > Names to listen for**. On macOS 26, macOS may download its speech model for your language the first time.

The bar sits in the bottom right corner. Drag it anywhere by its grip; it opens away from the nearest edge. It folds up when a task starts and stays usable: Stop, the mic and the arrow work at any time. It lets a click through only when the agent clicks exactly where it is. Using the mouse or keyboard yourself pauses the task and turns the mic off. The mic button only mutes: the task goes on. **Stop** ends the task and turns the mic off.

## Memory

Every chat has a short-term memory: what you want, corrections, names, results and what is still open. The planner gets it with every step, so a long chat does not lose its beginning. The **book button** at the top of a chat shows it with the number of items. You can add, edit or remove items there. What you wrote yourself is never dropped, and what you removed does not come back.

**Settings > Memory** is the lasting one, used in every chat: facts about you, and how to do things in an app or on a website. In a browser, the app also matches site lessons against the active window title. A way that keeps failing is dropped. Partial or unconfirmed results do not boost a lesson's score.

Both are updated after each request by one short extra model request, and the chat shows what was added. Turn that off with **Update memory after each request**. Limits are `conversationNotes` (20) and `factsAboutUser` (12) in `~/.openvelocity/config.json`.

It also learns about each model separately, and uses that only for the same model. The section with the model's name shows it while that model is selected:

- **Instructions.** Models get full instructions. Some overthink them: SubQ Savant took half a minute to decide on a click, so it gets short ones. If another model turns out slow (10 seconds per step or more, over at least 6 steps), the app tries short ones for it and measures again. It keeps them only if that saves at least a quarter of the time without more mistakes. Choose Full or Short to decide yourself.
- **Rules from its mistakes.** After two or more mistakes in a request, the memory update can save one rule for that model. This includes failed scrolls, repeated unverified actions and attempts to click missing or disabled controls. Rechecking the same action counts only once. A rule that does not help is dropped.

When it does not know something, such as how an app does a thing or a recent fact, it looks it up on the web before acting instead of assuming. After two setbacks in a row it is told to do so. The lookups and their sources are in the chat, under **Worked for**.

Engine only (no Tauri): `cd engine && node src/server.ts`, then open the printed URL while `cd app && npx vite` runs.

Run `npm test` in both `engine/` and `app/`. Run `python3 -m unittest discover -s tests` from the repository root with Pillow installed for the Windows image tests.

## Providers

Settings > Planner lists the providers in `engine/providers.json`. OpenCode, Claude Code, OpenAI Codex and Antigravity use the login of the tool installed on this computer (`opencode`, `claude`, `codex`, `agy`), so they need no key, and requests count towards that plan. OpenRouter, Anthropic, OpenAI and custom addresses take an API key.

Claude Code, Codex and Antigravity only plan: they get no tools of their own, run in an empty folder under `~/.openvelocity/assistants`, and any request of theirs for permission is refused. They are kept ready between steps. Nothing is kept in their history. Antigravity always saves a conversation, so the app deletes its own again after each reply.

The models and the **Thinking** levels come from the provider itself, so each model shows the levels it really has. Automatic is quick, and thinks longer after a step went wrong. For an address that lists its models without levels, the usual three are offered.

## Working in the background (macOS)

Settings > Desktop > **Where it works** chooses between your screen, with your mouse and keyboard, and the background. In the background the agent works in one window that can stay behind yours, with a cursor of its own. Your pointer, keyboard and front app stay yours. It pauses only when you use the app it is working in. Pressing Esc twice still stops it.

**Windows at once** sets how many windows it may work in at the same time (3 by default, one to turn it off). Each worker has its own cursor. It is used in two cases:

- You start a new task while another one runs. They go on beside each other.
- A request has parts that need nothing from each other, take several steps each and happen in different apps or on different websites, such as filling a cart in three shops. The planner may then split it, and puts the results together at the end. It does everything else in one go, because splitting costs more requests. What you say meanwhile reaches the part it is about. A part that needs your approval waits without holding up the others.

Two workers never share a window. In a browser each part opens its own. In other apps, parts take turns.

**Picture in picture** is a small live view of the windows being worked in. Drag it anywhere, resize it from its edges, use the arrow to bring the real window to the front, or close it for the rest of the task. It can also be shown for every task, or never. Its pictures are not saved.

Limits:

- Some apps, such as games, only react when they are in front. Use your screen for those.
- Browsers stop drawing a window that is covered completely. The app moves such a window just far enough to leave a sliver uncovered, and puts it back afterwards. If there is no free spot, or the window is on another desktop, the agent is told that its screenshot may be old.
- If an app puts itself in front, the one you were using goes back there.
- Input to a window behind others uses system calls that Apple does not document. An update of macOS may break it. Working on your screen does not depend on them.

## Planner and diagnostics

The app keeps an OpenCode server and session ready without requesting a generation on startup. It creates a planner profile in `~/.openvelocity/opencode-sandbox/planner/opencode.jsonc` on first use. Its tool permissions are set to deny. The engine handles desktop actions and invokes web research separately. Existing planner files are preserved. Tested with OpenCode v2.4.2. Each round sends a fresh screenshot of the display being worked on to the selected model, if that model accepts images (OpenCode reports this per model). OpenCode screenshots use a one-off session that is deleted after the reply. Before reporting success on a multi-step task, a second, skeptical model call compares a fresh screenshot with the request. If something is missing, the agent continues; if doubts remain after two attempts, it says so. Web lookups run in the background alongside on-screen actions. The agent is told never to solve CAPTCHAs: it uses another source or asks you. OpenVelocity's own windows are left out of these screenshots, and clicks pass through them while it acts. Set `screenshotWidth` in `~/.openvelocity/config.json` to change the width (default 1280) or to 0 to send none. **Thinking** in Settings > Planner is fastest on Automatic. Element positions are converted to the screenshot's pixels, so the model works in one coordinate system. Ordinary steps use the model's quickest reasoning level (`variants` in `engine/providers.json`); it thinks longer after something went wrong. After text or drawings were entered, a second short model call checks the screenshot while the next step is planned. If something is wrong, that is put right first, and after three problems in a row the agent stops and asks. With OpenCode, the same question can take a model 2 or 40 seconds, so a request that takes more than twice the model's usual time is sent a second time and the first answer counts. Until the usual time is known that is after `hedgeMs` (default 25000, 0 = never). For SubQ Savant, which is free and varies most, each step is asked twice from the start (`race` in `engine/providers.json`). When racing is enabled, a slow streak cannot push the extra request later than twice the model's saved typical time, subject to a four-second minimum. This can use more quota. To reduce usage, set `race` to 1. Each round shows whether a screenshot was sent.

The agent can answer from the current screen without navigation. After a batch changes the UI, the engine checks the foreground app, control text or state, or a requested screen region. If the planner omitted a check, it must quote newly observed UI text, or describe the result in a screenshot that changed since the action, to finish. The engine looks again after a delay when the result is missing. It asks the planner to adjust the approach and stops repeated stalled plans. After a click, two matching readings of a changed screen can end the wait early once loading stops. The engine logs these waits as `turn.load` with their timing and outcome. After Return or opening a link it waits for the new view, up to `loadMs`, or `quietMs` (1200) if nothing changes. On macOS, input goes through the native helper `native/input.swift`; cliclick is the fallback and handles media keys. Defaults in `~/.openvelocity/config.json` include `settleMs` (220), `loadMs` (2500), `verifyPushbacks` (2) `stuckRounds` (8 rounds in a row without any change on screen) and `maxRounds` (60 per request).

For persistent pointer paths the engine checks the first path before continuing. It checks remaining paths together. These checks and region checks compare temporary main-display screenshots locally. They require Screen Recording access. Pixel changes show where something changed. Only a model that actually receives the image can assess its appearance.

On macOS, using the mouse or keyboard during a task pauses it until you press Resume or type a new instruction. Pressing Esc twice stops it. The watcher (`native/input.swift --watch`) reports only the kind of input, never keys or positions. Apps listed in Settings under "must never use" are not read, captured or controlled while in front.

Review mode gates the first batch of each request. Later approvals depend on the model flagging consequences. A new instruction cancels pending planning and skips remaining steps after the current action.

From `engine/`, run `node benchmark.ts [model] [provider]`, for example `node benchmark.ts sonnet claude-code`, to measure planning only. This uses one warm-up and one real model call for each scenario in `scenarios.ts`, against synthetic screens. Usage limits or charges depend on the model. It never executes the returned actions.

Set `contextChars` in `~/.openvelocity/config.json` to tune the separate character budgets for older conversation and action history (default 6000 each). Original and latest requests remain available. The app stores conversations, action history and settings in `~/.openvelocity/openvelocity.db`. New engine logs in `~/.openvelocity/logs/` retain timings, counts and check outcomes by default. Turn them off with **Keep logs** in Settings > Logs, or with `OV_LOG=off`. `OV_LOG=trace` includes sensitive screen text, prompts and inputs. The engine saves no screenshot images in either location. Existing logs are preserved.

## Desktop MCP server (CLIs)

Cloud-client desktop control over MCP stdio. This first version uses the installed CLI's cloud model. It runs no model, OCR engine or network listener. Desktop control itself runs locally.

## Use on this Mac

1. In Terminal run `openvelocity status`. For input, allow the responsible host under System Settings -> Privacy & Security -> Accessibility. Screen & System Audio Recording controls screenshots. macOS may also ask to automate System Events. Restart the host after permission changes.
2. Run `openvelocity start` to allow desktop calls from **all registered clients** for one hour. Close untrusted sessions first. This switch is a convenience, not an OS security boundary. A shell with your user privileges can also change it.
3. Run `openvelocity chat` for OpenCode Mini. It reads the OpenCode preset from `~/.openvelocity/providers.json` or the bundled provider list. Set `OV_CHAT_MODEL` to override it. Other clients use their own selected models and billing.
4. Run `openvelocity stop` to reject new actions. It checks between batch steps, not during an in-flight command. It does not close apps or revoke a client's other tools.

Screenshots include the selected display. Cloud clients can send screenshots, typed text and app names to their provider. Close sensitive windows. Foreground automation shares your real pointer. Use batch only for predictable actions in one foreground app. It checks focus before each step and has no rollback. Verify results separately. Launch verification checks process names on Mac and window titles on X11, not document readiness.

## Files and maintenance

The installed copy in ~/.local/share/openvelocity is independent of this source tree. Rebuild via ./install.sh then restart clients. The command is ~/.local/bin/openvelocity. Mac requires Python 3.9+, Command Line Tools and Homebrew cliclick. Linux X11 requires xdotool, xrandr, wmctrl and ImageMagick commands. Run python3 -m unittest discover -s tests -v.

To register manually, add a local stdio MCP server named openvelocity with the absolute installed command and argument mcp. ./uninstall.sh removes this Mac's registrations and executable. It retains source, Homebrew cliclick and ~/.openvelocity/opencode-before.jsonc. Remove cliclick with brew uninstall cliclick only if nothing else uses it. Revoke OS permissions manually if no longer needed.

Based on pocharlies-org/desktop-mcp 8a0e0cba3ff47b16c2693de378ec6b28e56f6dd3. Unmodified snapshot and MIT license under vendor. Do not run the upstream installer. Use the openvelocity entry point for access checks.
