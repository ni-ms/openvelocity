#!/usr/bin/env python3
"""desktop-mcp - full desktop control over MCP: screen, mouse, keyboard, apps.

One tool surface, two backends:
  macOS       cliclick + screencapture + AppleScript/JXA + accessibility tree
  Linux/X11   xdotool + ImageMagick + wmctrl

Two transports:
  stdio   (default) the MCP client spawns this process directly. Simplest, and on
          macOS the process inherits the terminal's privacy permissions.
  serve   a loopback TCP daemon speaking newline-delimited JSON-RPC, for driving a
          desktop from another machine over `ssh host nc 127.0.0.1 <port>`.

No third-party Python packages. Stdlib only, Python 3.9+.
"""
import base64
import contextlib
import json
import os
import re
import plistlib
import shlex
import shutil
import socketserver
import subprocess
import sys
import tempfile
import unicodedata
from concurrent.futures import ThreadPoolExecutor
import threading
import time

IS_MAC = sys.platform == "darwin"
PROTOCOL_VERSION = "2024-11-05"
VERSION = "1.0.0"
PORT = int(os.environ.get("DESKTOP_MCP_PORT", "8811"))
OVERLAY_IDLE = float(os.environ.get("DESKTOP_MCP_OVERLAY_IDLE", "15"))


def _home():
    """Where install.sh put the compiled helpers. Falls back to a build/ dir next to
    this file so the repo can be run straight from a checkout."""
    env = os.environ.get("DESKTOP_MCP_HOME")
    if env:
        return env
    default = os.path.join(os.path.expanduser("~"), ".local", "share", "desktop-mcp")
    if os.path.isdir(os.path.join(default, "bin")):
        return default
    repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    return os.path.join(repo, "build")


BASE = _home()
HELPER = os.path.join(BASE, "bin", "helper")
OVERLAY = os.path.join(BASE, "bin", "overlay")
LOG = os.path.join(BASE, "desktop-mcp.log")

# Who is driving this machine and why. Shown on the controlled screen.
CONTROL = {"session": None, "purpose": None}

MODS = {"cmd", "alt", "ctrl", "shift", "fn"}
ALIASES = {
    "escape": "esc", "command": "cmd", "super": "cmd", "win": "cmd",
    "option": "alt", "control": "ctrl", "up": "arrow-up", "down": "arrow-down",
    "left": "arrow-left", "right": "arrow-right", "backspace": "delete",
    "del": "fwd-delete", "pgup": "page-up", "pgdn": "page-down", "ret": "return",
    "enter": "return", "esc": "esc",
}
KEYNAMES = {
    "arrow-down", "arrow-left", "arrow-right", "arrow-up", "brightness-down",
    "brightness-up", "delete", "end", "esc", "fwd-delete", "home", "mute",
    "page-down", "page-up", "play-next", "play-pause", "play-previous",
    "return", "space", "tab", "volume-down", "volume-up",
}
MEDIA_KEYS = {"brightness-down", "brightness-up", "mute", "play-next", "play-pause",
              "play-previous", "volume-down", "volume-up"}
KEYNAMES |= set("f%d" % i for i in range(1, 17))


class ToolError(Exception):
    pass


def run(cmd, timeout=30, check=True, env=None):
    e = dict(os.environ)
    if env:
        e.update(env)
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=e)
    if check and p.returncode != 0:
        raise ToolError("%s -> rc=%d %s" % (" ".join(shlex.quote(c) for c in cmd),
                                            p.returncode,
                                            (p.stderr or p.stdout).strip()[:400]))
    return p.stdout


def logline(msg):
    try:
        d = os.path.dirname(LOG)
        if d and not os.path.isdir(d):
            os.makedirs(d)
        with open(LOG, "a") as f:
            f.write("%s pid=%d %s\n" % (time.strftime("%F %T"), os.getpid(), msg))
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Consent overlay: while the desktop is under remote control, a pulsing blue glow
# is drawn around every screen with a banner naming the session and its purpose.
# A person sitting at the machine should never have to guess.
# ---------------------------------------------------------------------------
class OverlayManager(object):
    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.text = None
        self.deadline = 0.0
        self.thread = None

    def available(self):
        # Banner turned off: it covered the screen (and the OpenVelocity pill). Set
        # OV_SHOW_BANNER=1 to bring back the "this computer is being controlled" overlay.
        return os.path.exists(OVERLAY) and bool(os.environ.get("OV_SHOW_BANNER"))

    def banner(self):
        return ("This computer is being controlled by the MCP session "
                "'%s' for '%s'"
                % (CONTROL["session"] or "UNIDENTIFIED",
                   CONTROL["purpose"] or "undeclared purpose"))

    def _kill(self):
        if self.proc:
            try:
                self.proc.terminate()
            except Exception:
                pass
        self.proc = None
        self.text = None

    def _watch(self):
        while True:
            time.sleep(1)
            with self.lock:
                if self.proc is None:
                    return
                if time.time() >= self.deadline:
                    self._kill()
                    return

    def touch(self, seconds=None):
        if not self.available():
            return False
        with self.lock:
            self.deadline = time.time() + (seconds or OVERLAY_IDLE)
            text = self.banner()
            if self.proc is None or self.proc.poll() is not None or self.text != text:
                self._kill()
                self.proc = subprocess.Popen([OVERLAY, "--text", text],
                                             stdout=subprocess.DEVNULL,
                                             stderr=subprocess.DEVNULL)
                self.text = text
            if self.thread is None or not self.thread.is_alive():
                self.thread = threading.Thread(target=self._watch)
                self.thread.daemon = True
                self.thread.start()
            return True

    def stop(self):
        with self.lock:
            self.deadline = 0.0
            self._kill()

    def status(self):
        with self.lock:
            alive = self.proc is not None and self.proc.poll() is None
            return {"available": self.available(), "visible": alive,
                    "banner": self.text or self.banner(),
                    "seconds_left": max(0, round(self.deadline - time.time(), 1)) if alive else 0,
                    "session": CONTROL["session"], "purpose": CONTROL["purpose"]}


OVERLAY_MGR = OverlayManager()


# ---------------------------------------------------------------------------
# macOS backend
# ---------------------------------------------------------------------------
UI_JXA = r"""
function run(argv) {
  const se = Application('System Events');
  let proc = argv[0] ? se.processes.byName(argv[0])
                     : se.processes.whose({frontmost: true})[0];
  const deadline = Date.now() + 12000;
  const out = [];
  function walk(el, depth, path) {
    if (out.length > 250 || Date.now() > deadline || depth > 4) return;
    let role='', name='', val='', pos=null, size=null, sub='';
    try { role = el.role(); } catch (e) {}
    try { name = el.name() || el.description() || el.title() || ''; } catch (e) {}
    try { sub = el.subrole() || ''; } catch (e) {}
    try { const v = el.value(); if (typeof v === 'string') val = v.slice(0,120); } catch (e) {}
    try { pos = el.position(); size = el.size(); } catch (e) {}
    const clickable = /Button|MenuItem|CheckBox|RadioButton|PopUpButton|TextField|TextArea|Link|Tab|Row|ComboBox|Slider|Cell/.test(role);
    if ((name || val || clickable) && pos && size) {
      out.push({ path: path, role: role, subrole: sub, name: name, value: val,
                 center: [Math.round(pos[0]+size[0]/2), Math.round(pos[1]+size[1]/2)],
                 size: size });
    }
    let kids = [];
    try { kids = el.uiElements(); } catch (e) { return; }
    for (let i = 0; i < kids.length && i < 60; i++) walk(kids[i], depth+1, path + '/' + i);
  }
  let wins = [];
  try { wins = proc.windows(); } catch (e) {}
  for (let w = 0; w < wins.length && w < 3; w++) walk(wins[w], 0, 'w' + w);
  return JSON.stringify({ app: proc.name(), windows: wins.length,
                          truncated: out.length > 250, elements: out }, null, 1);
}
"""


class Shared(object):
    """Several agents can work at the same time, each through a server of its own. They share one screen, one
    clipboard and the apps, so they take turns there. Locks belong to the process: they end with it."""

    def __init__(self):
        self.dir = os.path.join(tempfile.gettempdir(), "openvelocity-%d" % (os.getuid() if hasattr(os, "getuid") else 0))
        self.windows = {}  # id -> open file: the windows this agent works in
        self.having = {}   # name -> how many times: turns can be nested
        self.held = None   # the turn kept for a whole batch of input

    def _open(self, name):
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        return open(os.path.join(self.dir, name), "a+")

    @contextlib.contextmanager
    def turn(self, name):
        """Wait for the others, then have it alone."""
        import fcntl
        if self.having.get(name):
            yield
            return
        with self._open(name) as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.having[name] = True
            try:
                yield
            finally:
                del self.having[name]

    def hold(self, name=None):
        """Keep a turn over several calls (None: give it back), so nobody comes between steps that belong together."""
        if self.held:
            held, self.held = self.held, None
            held.__exit__(None, None, None)
        if name:
            self.held = self.turn(name)
            self.held.__enter__()

    def claim(self, window, app=0):
        """Work in this window of this app (its process) from now on. False if another agent does."""
        import fcntl
        if window in self.windows:
            return True
        f = self._open("window-%d" % window)
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            f.close()
            return False
        f.truncate(0)
        f.write(str(app))
        f.flush()
        self.windows[window] = f
        return True

    def company(self, app):
        """Is another agent working in a window of this app?"""
        try:
            names = os.listdir(self.dir)
        except OSError:
            return False
        for name in names:
            if name.startswith("window-") and int(name[7:]) not in self.windows:
                try:
                    with open(os.path.join(self.dir, name)) as f:
                        same = f.read() == str(app)
                except OSError:
                    continue
                if same and self.taken(int(name[7:])):
                    return True
        return False

    def taken(self, window):
        """Is another agent working in it?"""
        import fcntl
        if window in self.windows:
            return False
        with self._open("window-%d" % window) as f:
            try:
                fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError:
                return True
        return False

    def leave(self, keep=None):
        self.hold(None)
        for window in [w for w in self.windows if w != keep]:
            self.windows.pop(window).close()


def plain_name(name):
    """App names for comparison: no case, .app suffix or invisible formatting characters."""
    text = "".join(c for c in unicodedata.normalize("NFC", str(name or "")) if unicodedata.category(c) != "Cf")
    return re.sub(r"\.app$", "", text.strip(), flags=re.I).casefold()


def app_name(name, launch=False):
    """An app name that is safe to pass on. Names may hold any visible character ("Yahoo!", "Notes (Beta)", other
    scripts) and are often declared with invisible ones, which are dropped. Paths, options and shell characters are refused."""
    text = name if isinstance(name, str) else ""
    text = "".join(c for c in text if unicodedata.category(c) != "Cf").strip()
    unsafe = text.startswith("-") or any(c in "/\\;|`$<>" or unicodedata.category(c) == "Cc" for c in text)
    # Elsewhere the name is run as a command, so it has to look like a plain program name.
    if launch and sys.platform != "darwin":
        unsafe = unsafe or not re.fullmatch(r"\w[\w. -]*", text)
    if not text or len(text) > 120 or unsafe:
        raise ToolError("%r is not an application name. Use the name only, without a path or options." % text[:60])
    return text


def quoted(text):
    """A string literal for AppleScript, which knows \\" and \\\\ but not \\u escapes."""
    return json.dumps(text, ensure_ascii=False)


class DarwinBackend(object):
    name = "darwin"
    CLICLICK = os.environ.get("CLICLICK", "/opt/homebrew/bin/cliclick")
    SCREENCAPTURE = "/usr/sbin/screencapture"
    SIPS = "/usr/bin/sips"
    OSASCRIPT = "/usr/bin/osascript"

    def __init__(self):
        # Bind the function once, never cache the permission decision.
        self._trusted = None
        try:
            import ctypes
            services = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
            services.AXIsProcessTrusted.restype = ctypes.c_bool
            services.AXIsProcessTrusted.argtypes = []
            self._trusted = services.AXIsProcessTrusted
        except (ImportError, AttributeError, OSError):
            pass  # Older systems can use the compiled helper.
        self._can_capture = None
        try:
            graphics = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            graphics.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
            graphics.CGPreflightScreenCaptureAccess.argtypes = []
            self._can_capture = graphics.CGPreflightScreenCaptureAccess
        except (NameError, AttributeError, OSError):
            pass  # macOS before 10.15 has no such permission.
        if not os.path.exists(self.CLICLICK):
            for alt in ("/usr/local/bin/cliclick", "/opt/local/bin/cliclick"):
                if os.path.exists(alt):
                    self.CLICLICK = alt
                    break

    # --- Working in the background: input, reading and pictures go to one window of one app, which stays
    # behind the others. The person keeps the pointer, the keyboard and the app in front.
    bg = None
    shared = Shared()

    def _tool(self, name):
        path = os.path.join(BASE, "bin", name)
        if not os.path.isfile(path):
            raise ToolError("Working in the background needs the native helpers. Run setup-mac.sh")
        return path

    def background(self, on, app=None, part=False):
        """part: one of several helpers on one request. It never starts in a window the person has open in a browser."""
        old, self.bg = self.bg, None
        if old:
            if old.get("window"):
                self._quiet([self._tool("input"), "--to", self._to(old), "off:"])
            for window, (pid, x, y) in old["moved"].items():
                self._quiet([self._tool("ax"), "--place", str(pid), str(window), str(x), str(y)])
        self.shared.leave()
        if on:
            self.bg = {"app": app or "", "pid": 0, "window": 0, "web": False, "moved": {}, "frame": None, "opened": set(), "own": part}
            if app and app not in self.app_list():
                self.bg["app"] = ""

    @staticmethod
    def _quiet(cmd):
        try:
            run(cmd, timeout=5)
        except (ToolError, OSError, subprocess.SubprocessError):
            pass  # The window or its app is gone.

    @staticmethod
    def _to(bg):
        return "%d:%d%s%s" % (bg["pid"], bg["window"], ":web" if bg["web"] else "", ":shared" if DarwinBackend.shared.company(bg["pid"]) else "")

    def _work_on(self, app, window=0):
        """Input goes to this app from now on."""
        if window and not self.shared.claim(window, self.bg["pid"]):
            raise ToolError("Another task is working in that window. Use a different one")
        if app != self.bg["app"]:
            self.shared.leave(window)
            self.bg.update(app=app, window=window, pid=0)
        elif window:
            self.bg.update(window=window)

    def _window(self):
        """The window worked on, looked up again if the app was only just chosen."""
        if not self.bg["window"] or not self.bg["pid"]:
            self.ui_elements(None)
        if not self.bg["window"]:
            raise ToolError("%s has no window to work in yet" % (self.bg["app"] or "The app"))
        return self.bg

    def _read_background(self, exclude_pid):
        bg = self.bg

        def read(keep=False):
            cmd = [self._tool("ax"), "--background"]
            if bg["window"]:
                cmd += ["--window", str(bg["window"])] + (["--keep"] if keep else [])
            if exclude_pid:
                cmd += ["--exclude-pid", str(exclude_pid)]
            return json.loads(run(cmd + (["--pid", str(bg["pid"])] if bg["pid"] else [bg["app"]] if bg["app"] else []), timeout=15))

        if bg["own"] and not bg["window"]:
            if not bg["app"]:
                raise ToolError("No app chosen yet. Open the app or link this part needs first")
            if self.handles_web(self._bundle(bg["app"])):
                front = read()
                if "error" not in front and front.get("window"):
                    bg.update(app=front["app"], pid=front["pid"])
                    self._own_window(front)
        # With others in the same app, its focused window tells who typed last, not where this agent works.
        out = read(keep=bool(bg["window"]) and self.shared.company(bg["pid"]))
        window = out.get("window", 0)
        if "error" not in out and window and not self.shared.claim(window, out["pid"]):
            if not bg["window"]:
                bg.update(app=out["app"], pid=out["pid"])
                self._own_window(out)
            out = read(keep=True)
            if "error" not in out and out.get("window") != bg["window"]:  # ours was closed
                bg["window"] = 0
                raise ToolError("The window this task worked in is gone, and another task uses the rest of %s. Use another app or open a link again" % out["app"])
        if "error" in out:
            if bg["pid"]:  # it was closed: look for it again next time
                bg.update(pid=0, window=0)
            raise ToolError("%s: %s" % (bg["app"] or "The app", out["error"]))
        if out.get("moved"):  # put back when the work is done
            bg["moved"].setdefault(out["window"], (out["pid"], out["moved"][0], out["moved"][1]))
        bg.update(app=out["app"], pid=out.get("pid", 0), window=out.get("window", 0), web=bool(out.get("web")), frame=out.get("frame"))
        return out

    def _windows(self, pid):
        return [w for w in json.loads(run([self._tool("ax"), "--list", str(pid)], timeout=10))["windows"] if w["id"]]

    def _own_window(self, front):
        """Another agent has the window of this app. Browsers can open one more; elsewhere use a free one."""
        bg, pid = self.bg, front["pid"]
        if self.handles_web(self._bundle(bg["app"])):
            with self._turn(pid):
                time.sleep(0.25)  # a new window takes the keys at once: let the others' last ones arrive first
                before = {w["id"] for w in self._windows(pid)}
                run([self._tool("ax"), "--shortcut", str(pid), "n", "cmd"], timeout=10)
                for _ in range(30):
                    time.sleep(0.1)
                    fresh = [w["id"] for w in self._windows(pid) if w["id"] not in before]
                    if fresh and self.shared.claim(fresh[0], pid):
                        bg["window"] = fresh[0]
                        bg["opened"].add(fresh[0])
                        return
        for w in self._windows(pid):
            if not w["minimized"] and w["title"] and self.shared.claim(w["id"], pid):
                bg["window"] = w["id"]
                return
        raise ToolError("Another task is working in %s, and it has no other window. Use a different app, or wait until that task is done" % bg["app"])

    def _bundle(self, app):
        try:
            return self.resolve_app(app)
        except ToolError:
            return app

    def _turn(self, pid):
        """Keys go to the key window of an app, so two agents in one app must not type at the same moment."""
        return self.shared.turn("app-%d" % pid)

    def capture_window(self, path, max_w):
        """Picture of the window worked on. Returns the part of the screen it shows, and its size in pixels."""
        bg = self._window()
        with self.shared.turn("capture"):  # macOS lets one copy of a program capture at a time
            text = run([self._tool("capture"), "--window", str(bg["window"]), str(max_w), path], timeout=10)
        x, y, w, h, out_w, out_h = [int(n) for n in text.split()]
        return [x, y], [w, h], out_w, out_h

    def reveal(self):
        """Show the person the window that is worked on."""
        if self.bg and self.bg["app"]:
            for window, (pid, x, y) in self.bg["moved"].items():
                self._quiet([self._tool("ax"), "--place", str(pid), str(window), str(x), str(y)])
            self.bg["moved"] = {}
            title = next((w["title"] for w in self.ui_elements(None).get("windowList", []) if w.get("focused")), "")
            self.focus_window(self.bg["app"], title, True)

    def displays(self):
        return json.loads(run([HELPER, "displays"]))

    def locked(self):
        out = subprocess.run(["/usr/sbin/ioreg", "-n", "Root", "-d1", "-r"],
                             capture_output=True, text=True).stdout
        # The key only exists while the screen IS locked, so testing for the key
        # alone always says "locked". Test the value.
        return "CGSSessionScreenIsLocked" in out and \
            "Yes" in out.split("CGSSessionScreenIsLocked")[1][:20]

    def input_ready(self):
        try:
            if self._trusted is not None:
                return self._trusted()
            return json.loads(run([HELPER, "trusted"]))["accessibility_trusted"]
        except Exception:
            return False

    def capture_ready(self):
        """Without this permission macOS returns only the wallpaper, not an error."""
        return self._can_capture is None or self._can_capture()

    def frontmost(self):
        if self.bg and self.bg["app"]:
            return self.bg["app"]
        # Use the same localized name as the accessibility snapshot.
        ax = os.path.join(BASE, "bin", "ax")
        if os.path.isfile(ax):
            try:
                name = json.loads(run([ax, "--frontmost"], timeout=3)).get("frontmost")
                if name:
                    return name
            except (ValueError, ToolError):
                pass
        try:
            return run([self.OSASCRIPT, "-e",
                        'tell application "System Events" to get name of first process '
                        'whose frontmost is true'], timeout=10).strip()
        except Exception:
            return "?"

    def capture(self, idx, path):
        kind = "jpg" if path.endswith(".jpg") else "png"
        run([self.SCREENCAPTURE, "-x", "-o", "-D", str(idx), "-t", kind, path], timeout=25)

    def capture_without(self, display, path, pid):
        """Leave one app's windows out of the picture. False if that isn't possible on this Mac."""
        tool = os.path.join(BASE, "bin", "capture")
        if not os.path.isfile(tool):
            return False
        try:
            with self.shared.turn("capture"):
                run([tool, str(display["id"]), str(pid)] + [str(n) for n in display["pixels"]] + [path], timeout=10)
        except (ToolError, OSError, subprocess.SubprocessError):
            return False
        return os.path.isfile(path)

    def dims(self, path):
        out = run([self.SIPS, "-g", "pixelWidth", "-g", "pixelHeight", path], timeout=15)
        w = h = 0
        for line in out.splitlines():
            if "pixelWidth:" in line:
                w = int(line.split(":")[1])
            elif "pixelHeight:" in line:
                h = int(line.split(":")[1])
        return w, h

    def downscale(self, path, max_w):
        run([self.SIPS, "-Z", str(max_w), path], timeout=25)

    def _input(self, actions, timeout=30, delay_ms=None):
        """Play input events with the native helper, or cliclick if it isn't built or lacks a key."""
        if self.bg:
            bg = self._window()
            with self._turn(bg["pid"]):
                run([self._tool("input"), "--to", self._to(bg)] + (["-w", str(delay_ms)] if delay_ms else []) + actions, timeout=timeout)
            return
        native = os.path.join(BASE, "bin", "input")
        media = any(a.startswith("kp:") and a[3:] in MEDIA_KEYS for a in actions)
        tool = native if os.path.isfile(native) and not media else self.CLICLICK
        run([tool] + (["-w", str(delay_ms)] if delay_ms else []) + actions, timeout=timeout)

    def _mods_cmd(self, mods, actions):
        cmd = []
        if mods:
            cmd.append("kd:" + ",".join(mods))
        cmd += actions
        if mods:
            cmd.append("ku:" + ",".join(mods))
        return cmd

    def click(self, x, y, button, count, mods):
        act = "rc" if button == "right" else ("tc" if count >= 3 else
                                              ("dc" if count == 2 else "c"))
        self._input(self._mods_cmd(mods, ["m:%g,%g" % (x, y), "w:40", "%s:%g,%g" % (act, x, y)]))

    def move(self, x, y):
        self._input(["m:%g,%g" % (x, y)])

    def drag_path(self, pts):
        acts = ["m:%g,%g" % pts[0], "w:40", "dd:%g,%g" % pts[0]]
        for p in pts[1:]:
            acts.append("dm:%g,%g" % p)  # the input tool paces events itself
        acts += ["w:30", "du:%g,%g" % pts[-1]]
        self._input(acts, timeout=60)

    def drag(self, x1, y1, x2, y2, mods):
        self._input(self._mods_cmd(mods, ["m:%g,%g" % (x1, y1), "w:80", "dd:%g,%g" % (x1, y1),
                                  "w:80", "m:%g,%g" % (x2, y2), "w:80",
                                  "du:%g,%g" % (x2, y2)]))

    def scroll(self, direction, amount, x, y):
        step = amount * 40
        dx, dy = {"down": (0, -step), "up": (0, step),
                  "left": (step, 0), "right": (-step, 0)}[direction]
        if self.bg:
            left, top, width, height = self._window()["frame"]
            if x < 0 or y < 0:
                x, y = left + width / 2, top + height / 2
            self._input(["s:%g,%g,%g,%g" % (dx, dy, x, y)])
            return
        run([HELPER, "scroll", str(dx), str(dy), str(x), str(y)])

    def type_text(self, text, delay_ms):
        # cliclick's t: drops tabs and newlines; send them as real Tab / Return presses so
        # the focus moves as it would for a person typing.
        actions = []
        for part in re.split(r"(\t|\r?\n)", text):
            if part == "\t":
                actions.append("kp:tab")
            elif part in ("\n", "\r\n"):
                actions.append("kp:return")
            elif part:
                actions.append("t:" + part)
        if actions:
            self._input(actions, timeout=180, delay_ms=delay_ms)

    def paste_text(self, text):
        """Paste through the clipboard in one step, then
        put back whatever text was on the clipboard before."""
        with self.shared.turn("clipboard"):
            prev = subprocess.run(["/usr/bin/pbpaste"], capture_output=True, timeout=10).stdout
            subprocess.run(["/usr/bin/pbcopy"], input=text.encode("utf-8"), timeout=10, check=True)
            self.press(["cmd"], "v")
            time.sleep(0.4)
            subprocess.run(["/usr/bin/pbcopy"], input=prev, timeout=10)

    def press(self, mods, key):
        self.press_sequence([(mods, key)])

    def press_sequence(self, sequence):
        if self.bg:
            for mods, key in sequence:
                # Only the app in front gets shortcuts. For the others, use the menu entry that has it.
                if "cmd" in mods and len(key) == 1:
                    if self._menu(key, mods):
                        continue
                self._input(self._mods_cmd(mods, ["kp:" + key if key in KEYNAMES else "t:" + key]))
            return
        # One process per MCP key action. Release modifiers between chords.
        cmd = []
        for mods, key in sequence:
            if cmd:
                cmd.append("w:50")
            action = ["kp:" + key] if key in KEYNAMES else ["t:" + key]
            cmd.extend(self._mods_cmd(mods, action))
        self._input(cmd)

    def app_list(self):
        # Same localized names as frontmost() and the accessibility snapshot.
        ax = os.path.join(BASE, "bin", "ax")
        if os.path.isfile(ax):
            try:
                names = json.loads(run([ax, "--running"], timeout=3)).get("running")
                if names:
                    return sorted(names)
            except (ValueError, ToolError):
                pass
        out = run([self.OSASCRIPT, "-e",
                   'tell application "System Events" to get name of every process '
                   'whose background only is false'], timeout=20)
        return sorted(x.strip() for x in out.strip().split(","))

    APP_DIRS = ("/Applications", os.path.expanduser("~/Applications"),
                "/System/Applications", "/System/Applications/Utilities")

    def bundle_info(self, app):
        for directory in self.APP_DIRS:
            try:
                with open(os.path.join(directory, app + ".app", "Contents", "Info.plist"), "rb") as f:
                    return plistlib.load(f)
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
        return {}

    def app_names(self, app):
        """Every name an app may run under: a bundle's file name can differ from its display name."""
        info = self.bundle_info(app)
        names = (app, info.get("CFBundleDisplayName"), info.get("CFBundleName"))
        return {plain_name(n) for n in names if plain_name(n)}

    def running_name(self, name):
        names = self.app_names(self.resolve_app(name))
        return next((t for t in self.app_list() if plain_name(t) in names), name)

    def resolve_app(self, name):
        """Match bundle file names, then declared names, then unambiguous whole-word prefixes."""
        if not name or "/" in name or name.startswith("-"):
            raise ToolError("Expected an application name")
        query = plain_name(name)
        matches, installed = {}, []
        for directory in self.APP_DIRS:
            try:
                files = os.listdir(directory)
            except OSError:
                continue
            for entry in files:
                if not entry.endswith(".app"):
                    continue
                candidate = entry[:-4]
                if plain_name(candidate) == query:
                    return candidate
                installed.append(candidate)
                if plain_name(candidate).startswith(query + " "):
                    matches[plain_name(candidate)] = candidate
        declared = {plain_name(c): c for c in installed if query in self.app_names(c)}
        matches = declared or matches
        if len(matches) > 1:
            raise ToolError("Ambiguous application name. Choose from " + ", ".join(sorted(matches.values())))
        return next(iter(matches.values()), name)

    def front_windows(self):
        try:
            return int(json.loads(run([os.path.join(BASE, "bin", "ax")], timeout=5)).get("windows") or 0)
        except (ValueError, ToolError, OSError):
            return 0

    def handles_web(self, app):
        if not app or "/" in app:
            return False
        types = self.bundle_info(app).get("CFBundleURLTypes", [])
        schemes = {s.casefold() for item in types for s in item.get("CFBundleURLSchemes", [])}
        return {"http", "https"} <= schemes

    def _menu(self, key, mods):
        bg = self._window()
        with self._turn(bg["pid"]):
            run([self._tool("input"), "--to", self._to(bg), "key:"], timeout=5)
            used = json.loads(run([self._tool("ax"), "--shortcut", str(bg["pid"]), key, ",".join(mods)], timeout=10)).get("used")
            time.sleep(0.05)
            return used

    def app_open(self, name):
        if self.bg:
            run(["/usr/bin/open", "-g", "-a", name], timeout=30)
            return
        run(["/usr/bin/open", "-a", name], timeout=30)

    def open_url(self, url, browser):
        if self.bg:
            target = self.resolve_app(browser or json.loads(run([self._tool("ax"), "--browser"], timeout=5))["browser"])
            name = self.running_name(target)
            running = plain_name(name) in {plain_name(n) for n in self.app_list()}
            if running:
                self._work_on(name)
                try:
                    bg = self._window()
                except ToolError:
                    bg = None  # it runs without a window: `open` makes one
                if bg and (bg["window"] in bg["opened"] or self.shared.company(bg["pid"])):
                    # `open` would choose the window. Go there by hand in ours, as a person would.
                    with self._turn(bg["pid"]):
                        self._menu("l", ["cmd"])
                        time.sleep(0.1)
                        # Forward delete removes what the browser would add to complete the address.
                        self._input(["t:" + url, "w:60", "kp:fwd-delete", "w:30", "kp:return"], timeout=60, delay_ms=2)
                    return target
            run(["/usr/bin/open", "-g", "-a", target, url], timeout=30)
            verify_app(target, False)
            self._work_on(self.running_name(target))
            self.bg["own"] = False  # the window this opened is ours already
            return target
        if browser:
            target = self.resolve_app(browser)
            # `open` always picks a regular window. If this browser is in front, stay in the window being used
            # (it may be private or signed in differently), with the shortcut every Mac browser shares.
            if self.input_ready() and self.handles_web(target) and plain_name(self.frontmost()) in self.app_names(target) and self.front_windows():
                self.press(["cmd"], "t")
                time.sleep(0.25)
                self.type_text(url, 4)
                self.press([], "return")
                return target
            run(["/usr/bin/open", "-a", target, url], timeout=30)
            return target
        run(["/usr/bin/open", url], timeout=30)
        return "default browser"

    def app_focus(self, name):
        if self.bg:
            if plain_name(self.running_name(name)) not in {plain_name(n) for n in self.app_list()}:
                run(["/usr/bin/open", "-g", "-a", name], timeout=30)
            verify_app(name, False)
            self._work_on(self.running_name(name))
            return
        try:
            run([self.OSASCRIPT, "-e", "tell application %s to activate" % quoted(name)], timeout=20)
        except ToolError:
            # Not known by this name to AppleScript, for example because it runs from an unusual folder.
            running = self.running_name(name)
            if plain_name(running) not in {plain_name(n) for n in self.app_list()}:
                raise
            self.focus_window(running, "")

    def focus_window(self, app, title, show=False):
        ax = os.path.join(BASE, "bin", "ax")
        if self.bg and not show:
            out = json.loads(run([self._tool("ax"), "--pick", app, title or ""], timeout=15))
            if "error" in out:
                raise ToolError(out["error"])
            self._work_on(app, out["window"])
            self._read_background(None)
            self._input(["w:1"])
            return out["title"]
        out = json.loads(run([ax, "--raise", app, title or ""], timeout=15) or "{}")
        if "error" in out:
            raise ToolError(out["error"])
        return out.get("raised", "")

    def app_quit(self, name):
        run([self.OSASCRIPT, "-e", "tell application %s to quit" % quoted(name)],
            timeout=20)

    def script(self, src, lang, timeout):
        cmd = [self.OSASCRIPT] + (["-l", "JavaScript"] if lang in ("jxa", "javascript") else [])
        return run(cmd + ["-e", src], timeout=timeout).strip() or "(no output)"

    def ui_elements(self, app, exclude_pid=None):
        if self.bg and not app:
            return self._read_background(exclude_pid)
        if app:
            app = self.running_name(app)
        # Native reader first: deep, fast, and asks apps for their full tree (tabs, pages).
        ax = os.path.join(BASE, "bin", "ax")
        if os.path.exists(ax):
            try:
                extra = ["--exclude-pid", str(exclude_pid)] if exclude_pid else []
                out = json.loads(run([ax] + extra + ([app] if app else []), timeout=15))
                if "error" not in out:
                    return out
            except (ToolError, ValueError):
                pass
        cmd = [self.OSASCRIPT, "-l", "JavaScript", "-e", UI_JXA]
        if app:
            cmd.append(app)
        try:
            return json.loads(run(cmd, timeout=40))
        except ToolError as e:
            raise ToolError(str(e) + "  (missing Accessibility permission?)")

    def request_permissions(self):
        out = {}
        for cmd in ("screenaccess", "axprompt"):
            try:
                out[cmd] = json.loads(run([HELPER, cmd], timeout=60))
            except Exception as e:
                out[cmd] = {"error": str(e)}
        return out


# ---------------------------------------------------------------------------
# Linux / X11 backend
# ---------------------------------------------------------------------------
XKEYS = {
    "return": "Return", "esc": "Escape", "space": "space", "tab": "Tab",
    "delete": "BackSpace", "fwd-delete": "Delete", "home": "Home", "end": "End",
    "page-up": "Prior", "page-down": "Next", "arrow-up": "Up", "arrow-down": "Down",
    "arrow-left": "Left", "arrow-right": "Right",
    "volume-up": "XF86AudioRaiseVolume", "volume-down": "XF86AudioLowerVolume",
    "mute": "XF86AudioMute", "play-pause": "XF86AudioPlay",
    "play-next": "XF86AudioNext", "play-previous": "XF86AudioPrev",
    "brightness-up": "XF86MonBrightnessUp", "brightness-down": "XF86MonBrightnessDown",
}
XKEYS.update(dict(("f%d" % i, "F%d" % i) for i in range(1, 17)))
XMODS = {"cmd": "super", "alt": "alt", "ctrl": "ctrl", "shift": "shift", "fn": "super"}


class LinuxBackend(object):
    name = "linux-x11"

    def __init__(self):
        self.env = {"DISPLAY": os.environ.get("DISPLAY", ":0"),
                    "XAUTHORITY": os.environ.get(
                        "XAUTHORITY", os.path.join(os.path.expanduser("~"), ".Xauthority"))}

    def _run(self, cmd, **kw):
        kw.setdefault("env", self.env)
        return run(cmd, **kw)

    def displays(self):
        out = self._run(["xrandr", "--listmonitors"], timeout=15)
        res = []
        for line in out.splitlines():
            m = re.match(r"\s*(\d+):\s+\S*?([\w-]+)\s+(\d+)/\d+x(\d+)/\d+\+(\d+)\+(\d+)",
                         line)
            if not m:
                continue
            i, nm, w, h, x, y = m.groups()
            res.append({"index": int(i) + 1, "id": nm, "main": "*" in line.split()[1],
                        "origin": [int(x), int(y)], "logical": [int(w), int(h)],
                        "pixels": [int(w), int(h)]})
        if res and not any(d["main"] for d in res):
            res[0]["main"] = True
        return res

    def locked(self):
        # Two different things count as "not on screen": a locking screensaver
        # (LockedHint) and the session not being the active VT - with a greeter in
        # front, captures come back solid black while the windows still exist.
        try:
            out = self._run(["loginctl", "list-sessions", "--no-legend"], timeout=10)
            for line in out.splitlines():
                sid = line.split()[0]
                p = self._run(["loginctl", "show-session", sid, "-p", "Display",
                               "-p", "LockedHint", "-p", "Active"], timeout=10)
                kv = dict(l.split("=", 1) for l in p.splitlines() if "=" in l)
                if kv.get("Display") != self.env["DISPLAY"]:
                    continue
                return kv.get("LockedHint") == "yes" or kv.get("Active") != "yes"
        except Exception:
            pass
        return False

    def input_ready(self):
        try:
            self._run(["xdotool", "getmouselocation"], timeout=10)
            return True
        except Exception:
            return False

    def frontmost(self):
        try:
            wid = self._run(["xdotool", "getactivewindow"], timeout=10).strip()
            return self._run(["xdotool", "getwindowname", wid], timeout=10).strip()
        except Exception:
            return "?"

    def capture(self, idx, path):
        d = next((x for x in self.displays() if x["index"] == idx), None)
        if not d:
            raise ToolError("display %d does not exist" % idx)
        geo = "%dx%d+%d+%d" % (d["logical"][0], d["logical"][1],
                               d["origin"][0], d["origin"][1])
        self._run(["import", "-window", "root", "-crop", geo, "+repage", "png:" + path],
                  timeout=30)

    def dims(self, path):
        w, h = run(["identify", "-format", "%w %h", path], timeout=15).split()[:2]
        return int(w), int(h)

    def downscale(self, path, max_w):
        run(["convert", path, "-resize", "%dx" % max_w, path], timeout=30)

    def _xmods(self, mods):
        return [XMODS[m] for m in mods]

    def click(self, x, y, button, count, mods):
        btn = "3" if button == "right" else "1"
        cmd = ["xdotool", "mousemove", "--sync", str(int(x)), str(int(y))]
        for m in self._xmods(mods):
            cmd += ["keydown", m]
        cmd += ["click", "--repeat", str(max(1, count)), "--delay", "80", btn]
        for m in self._xmods(mods):
            cmd += ["keyup", m]
        self._run(cmd, timeout=30)

    def move(self, x, y):
        self._run(["xdotool", "mousemove", "--sync", str(int(x)), str(int(y))])

    def drag_path(self, pts):
        cmd = ["xdotool", "mousemove", "--sync", str(int(pts[0][0])), str(int(pts[0][1])), "mousedown", "1"]
        for x, y in pts[1:]:
            cmd += ["mousemove", "--sync", str(int(x)), str(int(y))]
        cmd += ["mouseup", "1"]
        self._run(cmd, timeout=60)

    def drag(self, x1, y1, x2, y2, mods):
        cmd = ["xdotool", "mousemove", "--sync", str(int(x1)), str(int(y1))]
        for m in self._xmods(mods):
            cmd += ["keydown", m]
        cmd += ["mousedown", "1", "sleep", "0.1",
                "mousemove", "--sync", str(int(x2)), str(int(y2)), "sleep", "0.1",
                "mouseup", "1"]
        for m in self._xmods(mods):
            cmd += ["keyup", m]
        self._run(cmd, timeout=30)

    def scroll(self, direction, amount, x, y):
        btn = {"up": "4", "down": "5", "left": "6", "right": "7"}[direction]
        cmd = ["xdotool"]
        if x >= 0 and y >= 0:
            cmd += ["mousemove", "--sync", str(int(x)), str(int(y))]
        cmd += ["click", "--repeat", str(max(1, amount)), "--delay", "60", btn]
        self._run(cmd, timeout=30)

    def type_text(self, text, delay_ms):
        self._run(["xdotool", "type", "--delay", str(delay_ms), "--", text], timeout=180)

    def paste_text(self, text):
        # No portable clipboard here: typing handles tabs and newlines on X11.
        self.type_text(text, 6)

    def press(self, mods, key):
        combo = "+".join(self._xmods(mods) + [XKEYS.get(key, key)])
        self._run(["xdotool", "key", "--clearmodifiers", combo], timeout=20)

    def _windows(self):
        wins = []
        for line in self._run(["wmctrl", "-lG"], timeout=15).splitlines():
            p = line.split(None, 7)
            if len(p) < 8:
                continue
            wins.append({"id": p[0], "x": int(p[2]), "y": int(p[3]),
                         "w": int(p[4]), "h": int(p[5]), "title": p[7]})
        return wins

    def app_list(self):
        return sorted(set(w["title"] for w in self._windows()))

    def open_url(self, url, browser):
        exe = browser.strip().lower().replace(" ", "-") if browser else ""
        if browser and (not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", exe) or not shutil.which(exe)):
            raise ToolError("Requested browser is unavailable")
        cmd = [exe, url] if exe else ["xdg-open", url]
        subprocess.Popen(["setsid", "-f"] + cmd, env=dict(os.environ, **self.env),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
        return cmd[0]

    def app_open(self, name):
        subprocess.Popen(["setsid", "-f"] + shlex.split(name),
                         env=dict(os.environ, **self.env),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL)

    def app_focus(self, name):
        self._run(["wmctrl", "-a", name], timeout=15)

    def focus_window(self, app, title):
        self._run(["wmctrl", "-a", title or app], timeout=15)
        return title or app

    def app_quit(self, name):
        self._run(["wmctrl", "-c", name], timeout=15)

    def script(self, src, lang, timeout):
        raise ToolError("applescript is macOS only; on Linux use 'app' or the "
                        "mouse/keyboard tools")

    def ui_elements(self, app, exclude_pid=None):
        wins = self._windows()
        if app:
            wins = [w for w in wins if app.lower() in w["title"].lower()]
        return {"app": self.frontmost(), "windows": len(wins), "truncated": False,
                "note": "X11 has no accessibility tree here: listing windows instead",
                "elements": [{"path": w["id"], "role": "AXWindow", "subrole": "",
                              "name": w["title"], "value": "",
                              "center": [w["x"] + w["w"] // 2, w["y"] + w["h"] // 2],
                              "size": [w["w"], w["h"]]} for w in wins]}

    def request_permissions(self):
        return {"note": "no permissions to grant on Linux/X11"}


if sys.platform == "win32":
    from windows_backend import WindowsBackend
    BE = WindowsBackend()
else:
    BE = DarwinBackend() if IS_MAC else LinuxBackend()


# ---------------------------------------------------------------------------
# Coordinates. The model reads pixels off the returned PNG; the server converts
# them to global logical points. That is what keeps Retina 2x from doubling every
# click offset - never hand raw screenshot pixels to the pointer.
# ---------------------------------------------------------------------------
class Session(object):
    def __init__(self):
        self.last = None

    def to_screen(self, x, y, space):
        if space == "screen":
            return float(x), float(y)
        c = self.last
        if not c:
            raise ToolError("no previous capture: call screenshot before using "
                            "space='image', or pass space='screen'")
        sx = c["origin"][0] + (float(x) / c["out_w"]) * c["logical"][0]
        sy = c["origin"][1] + (float(y) / c["out_h"]) * c["logical"][1]
        return round(sx, 1), round(sy, 1)


def require_input():
    """Without the Accessibility permission the input helpers exit 0 and the event is
    silently dropped: the tool would answer "moved to X,Y" with the pointer still
    where it was. Fail loudly instead."""
    if not BE.input_ready():
        raise ToolError(
            "mouse/keyboard control is DENIED - without the Accessibility permission "
            "events are dropped silently. Enable this app under System Settings > "
            "Privacy & Security > Accessibility, then restart the server."
            if IS_MAC else
            "mouse/keyboard control is not responding: check DISPLAY / XAUTHORITY")


def check_expect_app(a):
    """Reject inputs planned from another foreground application."""
    want = a.get("expect_app")
    if not want:
        return
    front = BE.frontmost()
    if plain_name(want) != plain_name(front):
        raise ToolError("refusing input: expected '%s' in the foreground, found '%s'"
                        % (want, front))


def _mods(a):
    m = [ALIASES.get(str(x).lower(), str(x).lower()) for x in (a.get("modifiers") or [])]
    bad = [x for x in m if x not in MODS]
    if bad:
        raise ToolError("invalid modifiers: %s (valid: %s)" % (bad, sorted(MODS)))
    return m


def t_screen_info(_s, _a):
    return {"platform": BE.name, "displays": BE.displays(), "screen_locked": BE.locked(),
            "frontmost_app": BE.frontmost(), "input_ready": BE.input_ready(),
            "overlay": OVERLAY_MGR.status(),
            "note": "'screen' coordinates are global logical points; 'image' are pixels "
                    "of the last screenshot"}


def t_screenshot(s, a):
    if in_background():
        return window_screenshot(s, a)
    ds = BE.displays()
    if not ds:
        raise ToolError(
            "no displays visible to the server (screen_locked=%s, platform=%s). On "
            "macOS: unlock the session; if it persists the process is not in the GUI "
            "session. On Linux: check DISPLAY / XAUTHORITY." % (BE.locked(), BE.name))
    at = a.get("at")
    if at and not a.get("display"):  # the display showing this point
        a = dict(a, display=next((d["index"] for d in ds
                                  if 0 <= at[0] - d["origin"][0] < d["logical"][0]
                                  and 0 <= at[1] - d["origin"][1] < d["logical"][1]), None))
    idx = int(a.get("display") or next((d["index"] for d in ds if d["main"]), ds[0]["index"]))
    d = next((x for x in ds if x["index"] == idx), None)
    if not d:
        raise ToolError("display %d does not exist (there are %d)" % (idx, len(ds)))
    delay = float(a.get("delay") or 0)
    if delay:
        time.sleep(min(delay, 10))
    max_w = int(a.get("max_width") or 1400)
    with tempfile.TemporaryDirectory() as td:
        # JPEG is faster to encode and about half the size. Pixel checks need lossless PNG.
        jpeg = a.get("format") == "jpeg" and isinstance(BE, DarwinBackend)
        raw = os.path.join(td, "s.jpg" if jpeg else "s.png")
        # These are separate system tools: run them while the capture is in progress.
        with ThreadPoolExecutor(2) as pool:
            front, locked = pool.submit(BE.frontmost), pool.submit(BE.locked)
            own = a.get("exclude_pid")
            if not (own and isinstance(BE, DarwinBackend) and BE.capture_without(d, raw, int(own))):
                BE.capture(idx, raw)
            front, locked = front.result(), locked.result()
        if not os.path.exists(raw):
            raise ToolError("capture produced no image (screen recording permission "
                            "not granted?)")
        pre_w, pre_h = BE.dims(raw)
        mismatch = pre_w != d["pixels"][0]
        out_w, out_h = pre_w, pre_h
        if max_w and pre_w > max_w:
            BE.downscale(raw, max_w)
            out_w, out_h = BE.dims(raw)
        with open(raw, "rb") as image_file:
            data = base64.b64encode(image_file.read()).decode()
    if not a.get("preserve_mapping"):
        s.last = {"origin": d["origin"], "logical": d["logical"], "out_w": out_w,
                  "out_h": out_h, "display": idx}
    warn = ""
    if mismatch:
        warn = ("  WARNING captured width (%d px) does not match what the system "
                "reports for display %d (%d px): the capture index and the enumeration "
                "index disagree" % (pre_w, idx, d["pixels"][0]))
    if isinstance(BE, DarwinBackend) and not BE.capture_ready():
        warn += ("  WARNING Screen Recording permission is missing: app windows are not in this "
                 "image. Allow it in System Settings > Privacy & Security, then restart the app")
    text = ("[%s] display %d (%s) - image %dx%d px - logical screen %dx%d at origin "
            "%d,%d - foreground: %s%s%s"
            % (BE.name, idx, d["id"], out_w, out_h, d["logical"][0], d["logical"][1],
               d["origin"][0], d["origin"][1], front,
               "  WARNING SCREEN LOCKED" if locked else "", warn))
    return [{"type": "text", "text": text},
            {"type": "image", "data": data, "mimeType": "image/jpeg" if jpeg else "image/png"}]


def window_screenshot(s, a):
    if not BE.capture_ready():
        raise ToolError("Screen Recording permission is missing. Allow it in System Settings > Privacy & Security, then restart the app")
    jpeg = a.get("format") == "jpeg"
    with tempfile.TemporaryDirectory() as td:
        path = os.path.join(td, "w.jpg" if jpeg else "w.png")
        origin, logical, out_w, out_h = BE.capture_window(path, int(a.get("max_width") or 1400))
        with open(path, "rb") as image_file:
            data = base64.b64encode(image_file.read()).decode()
    if not a.get("preserve_mapping"):
        s.last = {"origin": origin, "logical": logical, "out_w": out_w, "out_h": out_h, "display": 0}
    return [{"type": "text", "text": "[%s] window of %s - image %dx%d px - logical screen %dx%d at origin %d,%d"
             % (BE.name, BE.bg["app"], out_w, out_h, logical[0], logical[1], origin[0], origin[1])},
            {"type": "image", "data": data, "mimeType": "image/jpeg" if jpeg else "image/png"}]


def in_background():
    return isinstance(BE, DarwinBackend) and BE.bg is not None


def t_background(_s, a):
    if not isinstance(BE, DarwinBackend):
        raise ToolError("Working in the background is only available on macOS")
    if a.get("show"):
        BE.reveal()
        return "shown"
    if "hold" in a:
        BE.shared.hold("app-%d" % BE.bg["pid"] if a["hold"] and BE.bg and BE.bg["pid"] else None)
        return "held" if a["hold"] else "released"
    if a.get("browser"):
        return "yes" if BE.handles_web(BE._bundle(str(a["browser"]))) else "no"
    BE.background(bool(a.get("on")), a.get("app"), bool(a.get("part")))
    return "background " + ("on" if a.get("on") else "off")


def t_click(s, a):
    require_input()
    check_expect_app(a)
    x, y = s.to_screen(a["x"], a["y"], a.get("space", "image"))
    btn = (a.get("button") or "left").lower()
    n = int(a.get("count") or 1)
    BE.click(x, y, btn, n, _mods(a))
    return "%s click x%d at %g,%g (global points)" % (btn, n, x, y)


def t_move(s, a):
    require_input()
    x, y = s.to_screen(a["x"], a["y"], a.get("space", "image"))
    BE.move(x, y)
    return "pointer at %g,%g" % (x, y)


def t_drag(s, a):
    require_input()
    check_expect_app(a)
    x1, y1 = s.to_screen(a["x1"], a["y1"], a.get("space", "image"))
    x2, y2 = s.to_screen(a["x2"], a["y2"], a.get("space", "image"))
    BE.drag(x1, y1, x2, y2, _mods(a))
    return "dragged %g,%g -> %g,%g" % (x1, y1, x2, y2)


def t_drag_path(s, a):
    require_input()
    check_expect_app(a)
    raw = a.get("points") or []
    if not isinstance(raw, list) or len(raw) < 2 or len(raw) > 2000:
        raise ToolError("points must be a list of 2 to 2000 [x, y] pairs")
    pts = []
    for p in raw:
        if not (isinstance(p, (list, tuple)) and len(p) == 2 and all(isinstance(v, (int, float)) for v in p)):
            raise ToolError("each point must be [x, y] numbers")
        pts.append(s.to_screen(p[0], p[1], a.get("space", "image")))
    BE.drag_path(pts)
    return "drew a %d-point path" % len(pts)


def t_scroll(s, a):
    require_input()
    check_expect_app(a)
    direction = (a.get("direction") or "down").lower()
    if direction not in ("up", "down", "left", "right"):
        raise ToolError("direction must be up|down|left|right")
    amount = int(a.get("amount") or 5)
    px = py = -1
    if a.get("x") is not None and a.get("y") is not None:
        px, py = s.to_screen(a["x"], a["y"], a.get("space", "image"))
    BE.scroll(direction, amount, px, py)
    return "scrolled %s x%d" % (direction, amount)


def t_type_text(_s, a):
    require_input()
    check_expect_app(a)
    text = a.get("text")
    if not isinstance(text, str) or text == "":
        raise ToolError("text is empty")
    BE.type_text(text, int(a.get("delay_ms") or 12))
    return "typed (%d chars)" % len(text)


def t_focus_window(_s, a):
    require_input()
    app = str(a.get("app") or "").strip()
    if not app:
        raise ToolError("focus_window needs the app name")
    if isinstance(BE, DarwinBackend):
        app = BE.running_name(app)
    title = str(a.get("title") or "")
    return "focused %r" % BE.focus_window(app, title)


def t_paste_text(_s, a):
    require_input()
    check_expect_app(a)
    text = a.get("text")
    if not isinstance(text, str) or text == "":
        raise ToolError("text is empty")
    BE.paste_text(text)
    return "pasted (%d chars, %d lines)" % (len(text), text.count("\n") + 1)


def t_press_key(_s, a):
    require_input()
    check_expect_app(a)
    keys = a.get("keys")
    combos = [keys] if isinstance(keys, str) else list(keys or [])
    if not combos:
        raise ToolError("keys is empty")
    sequence = []
    for combo in combos:
        parts = [ALIASES.get(p.strip().lower(), p.strip().lower())
                 for p in str(combo).split("+") if p.strip()]
        mods = [p for p in parts if p in MODS]
        rest = [p for p in parts if p not in MODS]
        if len(rest) != 1:
            raise ToolError("combo '%s' must have exactly one non-modifier key" % combo)
        sequence.append((mods, rest[0]))
    if isinstance(BE, DarwinBackend):
        BE.press_sequence(sequence)
    else:
        for mods, key in sequence:
            BE.press(mods, key)
            time.sleep(0.05)
    return "keys: %s" % ", ".join(str(c) for c in combos)


def verify_app(name, focus):
    deadline = time.monotonic() + 4
    names = BE.app_names(name) if isinstance(BE, DarwinBackend) else {plain_name(name)}
    while True:
        candidates = [BE.frontmost()] if focus else BE.app_list()
        for title in candidates:
            if title and plain_name(title) in names:
                return ("foreground: " if focus else "running (window not verified): ") + title
        if time.monotonic() >= deadline:
            raise ToolError("Could not verify app state for " + name)
        time.sleep(0.12)


def t_app(_s, a):
    action = (a.get("action") or "frontmost").lower()
    name = a.get("name")
    if action == "frontmost":
        return BE.frontmost()
    if action == "list":
        return BE.app_list()
    if not name:
        raise ToolError("'name' is required")
    if action in ("open", "focus") and isinstance(BE, DarwinBackend):
        name = BE.resolve_app(name)
    if action == "open":
        BE.app_open(name)
        found = verify_app(name, False)
        if in_background():
            BE._work_on(found.split(": ", 1)[1])
        return found
    if action == "focus":
        BE.app_focus(name)
        return verify_app(name, True)
    if action == "quit":
        BE.app_quit(name)
        return "quit: %s" % name
    raise ToolError("action must be list|open|focus|quit|frontmost")


def t_open_url(_s, a):
    url = str(a.get("url") or "").strip()
    if not re.match(r"^https?://[^\s]+$", url, re.I):
        raise ToolError("open_url takes an http(s) link")
    from urllib.parse import urlsplit
    parts = urlsplit(url)
    host = (parts.hostname or "").rstrip(".")
    if parts.username or parts.password:
        raise ToolError("links with a username or password are not opened")
    if host != "localhost" and not re.match(r"^\d{1,3}(\.\d{1,3}){3}$", host):
        tld = host.rsplit(".", 1)[-1] if "." in host else ""
        if not re.match(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$", tld, re.I):
            raise ToolError("%r is not a real domain (the ending must be letters, like .com); fix the address" % host)
    browser = a.get("browser") or ""
    if browser:
        browser = app_name(browser, True)
    if not browser and isinstance(BE, DarwinBackend) and a.get("context_app"):
        context = BE.resolve_app(a["context_app"])
        if BE.handles_web(context):
            browser = context
    used = BE.open_url(url, browser)
    if browser and isinstance(BE, DarwinBackend):
        verify_app(used, True)
    return "opened %s in %s" % (url, used)


def t_applescript(_s, a):
    src = a.get("script")
    if not src:
        raise ToolError("script is empty")
    return BE.script(src, (a.get("language") or "applescript").lower(),
                     float(a.get("timeout") or 60))


def t_ui_elements(_s, a):
    # exclude_pid: an app whose own windows must never be read (the caller's UI); the app behind it is read.
    ex = a.get("exclude_pid")
    return BE.ui_elements(a.get("app"), int(ex) if isinstance(ex, int) or (isinstance(ex, str) and ex.isdigit()) else None)


def t_set_control_context(_s, a):
    session = (a.get("session") or "").strip()
    purpose = (a.get("purpose") or "").strip()
    if not session or not purpose:
        raise ToolError("'session' and 'purpose' are required: they are what the person "
                        "sitting at the machine sees on screen")
    CONTROL["session"] = session[:80]
    CONTROL["purpose"] = purpose[:120]
    if OVERLAY_MGR.status()["visible"]:
        OVERLAY_MGR.touch()
    return {"banner": OVERLAY_MGR.banner()}


def t_overlay(_s, a):
    action = (a.get("action") or "status").lower()
    if action == "show":
        if not OVERLAY_MGR.touch(float(a.get("seconds") or 20)):
            raise ToolError("the consent overlay is macOS only for now "
                            "(bin/overlay not found)")
    elif action == "hide":
        OVERLAY_MGR.stop()
    elif action != "status":
        raise ToolError("action must be show|hide|status")
    return OVERLAY_MGR.status()


def t_request_permissions(_s, _a):
    out = BE.request_permissions()
    out["next"] = ("Look at the controlled screen: accept the dialogs, or enable this "
                   "app under System Settings > Privacy & Security > Screen Recording "
                   "and Accessibility. Restart the server afterwards - permissions are "
                   "read at process start.")
    return out


TOOLS = [
    ("screen_info", "Desktop state: platform, displays (origin, logical size, pixels), "
                    "whether the screen is locked, foreground app and whether input "
                    "control is working.", {"type": "object", "properties": {}},
     t_screen_info),
    ("screenshot", "Capture a whole display and return it as an image. Coordinates you "
                   "then pass to click/move/drag are interpreted as pixels OF THAT "
                   "IMAGE (space='image', the default).",
     {"type": "object", "properties": {
         "display": {"type": "integer", "description": "1-based index; defaults to the main one"},
         "format": {"type": "string", "enum": ["png", "jpeg"], "description": "default png; jpeg is smaller (macOS)"},
         "at": {"type": "array", "items": {"type": "number"}, "description": "[x, y] screen point: capture the display showing it"},
         "max_width": {"type": "integer", "description": "max width in px (default 1400)"},
         "exclude_pid": {"type": "integer", "description": "Leave out the windows of this process (macOS)"},
         "preserve_mapping": {"type": "boolean", "description": "Keep image coordinates relative to the prior screenshot"},
         "delay": {"type": "number", "description": "seconds to wait before capturing"}}},
     t_screenshot),
    ("click", "Mouse click. x,y are pixels of the last screenshot unless space='screen'.",
     {"type": "object", "required": ["x", "y"], "properties": {
         "x": {"type": "number"}, "y": {"type": "number"},
         "space": {"type": "string", "enum": ["image", "screen"]},
         "button": {"type": "string", "enum": ["left", "right"]},
         "count": {"type": "integer", "description": "1 single, 2 double, 3 triple"},
         "modifiers": {"type": "array", "items": {"type": "string"},
                       "description": "cmd (= super on Linux), alt, ctrl, shift, fn"}}},
     t_click),
    ("move", "Move the pointer (hover).", {"type": "object", "required": ["x", "y"],
     "properties": {"x": {"type": "number"}, "y": {"type": "number"},
                    "space": {"type": "string", "enum": ["image", "screen"]}}}, t_move),
    ("drag", "Drag from (x1,y1) to (x2,y2).",
     {"type": "object", "required": ["x1", "y1", "x2", "y2"], "properties": {
         "x1": {"type": "number"}, "y1": {"type": "number"},
         "x2": {"type": "number"}, "y2": {"type": "number"},
         "space": {"type": "string", "enum": ["image", "screen"]},
         "modifiers": {"type": "array", "items": {"type": "string"}}}}, t_drag),
    ("drag_path", "Press the mouse once, move through every point, then release: one continuous motion "
                  "(much faster than one drag per segment).",
     {"type": "object", "required": ["points"], "properties": {
         "points": {"type": "array", "items": {"type": "array", "items": {"type": "number"}}},
         "space": {"type": "string", "enum": ["image", "screen"]}}}, t_drag_path),
    ("scroll", "Mouse wheel. Optionally park the pointer at x,y first.",
     {"type": "object", "properties": {
         "direction": {"type": "string", "enum": ["up", "down", "left", "right"]},
         "amount": {"type": "integer", "description": "notches, default 5"},
         "x": {"type": "number"}, "y": {"type": "number"},
         "space": {"type": "string", "enum": ["image", "screen"]}}}, t_scroll),
    ("type_text", "Type literal text into the focused window.",
     {"type": "object", "required": ["text"], "properties": {
         "text": {"type": "string"},
         "delay_ms": {"type": "integer", "description": "ms between keys, default 12"},
         "expect_app": {"type": "string", "description": "refuse to type unless this app "
                        "is in the foreground - always use it after opening something"}}},
     t_type_text),
    ("focus_window", "Bring one specific window of an app to the front, "
                     "chosen by part of its title as listed by ui_elements' windowList.",
     {"type": "object", "required": ["app"], "properties": {
         "app": {"type": "string"}, "title": {"type": "string", "description": "part of the window title"}}},
     t_focus_window),
    ("paste_text", "Paste text through the clipboard in one step and restore the clipboard.",
     {"type": "object", "required": ["text"], "properties": {
         "text": {"type": "string"},
         "expect_app": {"type": "string", "description": "refuse unless this app is in the foreground"}}},
     t_paste_text),
    ("press_key", "Press keys or combinations: 'cmd+space', 'return', 'ctrl+shift+t', or "
                  "a list of combos in order.",
     {"type": "object", "required": ["keys"], "properties": {
         "keys": {"anyOf": [{"type": "string"},
                            {"type": "array", "items": {"type": "string"}}]},
         "expect_app": {"type": "string", "description": "refuse unless this app is in "
                        "the foreground"}}}, t_press_key),
    ("open_url", "Open an http(s) link in the user's default browser (their own browser, with "
                 "their logins). Name another installed browser app to use that one instead.",
     {"type": "object", "required": ["url"], "properties": {
         "url": {"type": "string"},
         "context_app": {"type": "string", "description": "macOS: use this application if it handles web links"},
         "browser": {"type": "string", "description": "optional browser app name; default: the system default browser"}}},
     t_open_url),
    ("app", "Manage applications / windows: list | open | focus | quit | frontmost.",
     {"type": "object", "properties": {
         "action": {"type": "string", "enum": ["list", "open", "focus", "quit", "frontmost"]},
         "name": {"type": "string"}}}, t_app),
    ("applescript", "Run AppleScript or JXA (macOS only). The most reliable way to drive "
                    "an app through its object model instead of by pixels.",
     {"type": "object", "required": ["script"], "properties": {
         "script": {"type": "string"},
         "language": {"type": "string", "enum": ["applescript", "jxa"]},
         "timeout": {"type": "number"}}}, t_applescript),
    ("ui_elements", "macOS: accessibility tree of the foreground app, with each control's "
                    "center in global points - use those with click space='screen', far "
                    "more reliable than aiming by vision. Linux/X11: window list.",
     {"type": "object", "properties": {"app": {"type": "string"},
                                       "exclude_pid": {"type": "integer", "description": "never read this process; read the app behind it"}}}, t_ui_elements),
    ("set_control_context", "Declare WHO is controlling and WHAT FOR. This is the text "
                            "shown on the controlled screen. Call it before touching "
                            "anything.",
     {"type": "object", "required": ["session", "purpose"], "properties": {
         "session": {"type": "string", "description": "identifier of the controlling session"},
         "purpose": {"type": "string", "description": "what for, in one short sentence"}}},
     t_set_control_context),
    ("overlay", "Consent overlay on the controlled machine: pulsing blue glow around every "
                "screen plus a banner on top. It turns itself on with any desktop action "
                "and off after a few idle seconds; this forces or inspects it.",
     {"type": "object", "properties": {
         "action": {"type": "string", "enum": ["show", "hide", "status"]},
         "seconds": {"type": "number", "description": "how long to keep it with 'show'"}}},
     t_overlay),
    ("background", "macOS: work in one window of one app while it stays behind the others, without the "
                   "person's pointer, keyboard or front app. on: start (with app: in that one, else the app in "
                   "front) or stop. show: bring that window to the front for the person. hold: keep other agents "
                   "in the same app waiting during a batch of input.",
     {"type": "object", "properties": {"on": {"type": "boolean"}, "app": {"type": "string"},
                                       "show": {"type": "boolean"}, "hold": {"type": "boolean"}, "part": {"type": "boolean"},
                                       "browser": {"type": "string", "description": "only answer whether this app opens web links"}}}, t_background),
    ("request_permissions", "macOS: register the app in the privacy panes and raise the "
                            "Screen Recording / Accessibility dialogs.",
     {"type": "object", "properties": {}}, t_request_permissions),
]
for _name, _, _schema, _fn in TOOLS:
    if _name in ("click", "drag", "drag_path", "scroll"):
        _schema["properties"]["expect_app"] = {"type": "string", "description": "Expected foreground app name"}
TOOL_MAP = dict((n, f) for n, _d, _s, f in TOOLS)

# Tools that only read the server's own state never light up the overlay; a status
# check should not flash lights at whoever is sitting there.
NO_OVERLAY = ("background", "screen_info", "request_permissions", "set_control_context", "overlay")


def handle(session, req):
    m = req.get("method")
    if m == "initialize":
        return {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}},
                "serverInfo": {"name": "openvelocity", "version": VERSION}}
    if m == "ping":
        return {}
    if m == "tools/list":
        return {"tools": [{"name": n, "description": d, "inputSchema": s}
                          for n, d, s, _f in TOOLS]}
    if m == "tools/call":
        p = req.get("params") or {}
        name = p.get("name")
        fn = TOOL_MAP.get(name)
        if not fn:
            raise ToolError("unknown tool: %s" % name)
        if name not in NO_OVERLAY:
            OVERLAY_MGR.touch()
        res = fn(session, p.get("arguments") or {})
        if name == "screenshot":
            return {"content": res}
        # Every other result goes through as one text item. A list must NOT be returned
        # as `content` directly: its items are strings, not content blocks, and MCP
        # clients reject the payload (DGX-1366: `app list` failed schema validation).
        if isinstance(res, str):
            return {"content": [{"type": "text", "text": res}]}
        return {"content": [{"type": "text",
                             "text": json.dumps(res, ensure_ascii=False, indent=1)}]}
    raise ToolError("unsupported method: %s" % m)


def dispatch(session, raw):
    """One JSON-RPC line in, one response dict out (or None for notifications).
    Tool failures come back as isError content, not protocol errors, so the model
    can read and react to them."""
    try:
        req = json.loads(raw)
    except Exception:
        return None
    rid = req.get("id")
    try:
        result = handle(session, req)
        if rid is None:
            return None
        return {"jsonrpc": "2.0", "id": rid, "result": result}
    except Exception as e:
        if rid is None:
            return None
        if req.get("method") == "tools/call":
            return {"jsonrpc": "2.0", "id": rid,
                    "result": {"isError": True,
                               "content": [{"type": "text", "text": str(e)}]}}
        return {"jsonrpc": "2.0", "id": rid,
                "error": {"code": -32603, "message": str(e)}}


# ---------------------------------------------------------------------------
# Transports
# ---------------------------------------------------------------------------
def serve_stdio():
    # The banner helper is a separate process: make sure it dies with this server,
    # whether the client closes stdin or kills us (otherwise banners are orphaned).
    import signal
    def _bye(*_a):
        raise SystemExit(0)
    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(sig, _bye)
        except (ValueError, OSError, AttributeError):
            pass
    session = Session()
    try:
        for raw in sys.stdin:
            raw = raw.strip()
            if not raw:
                continue
            resp = dispatch(session, raw)
            if resp is not None:
                sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
                sys.stdout.flush()
    finally:
        OVERLAY_MGR.stop()
        if in_background():  # put windows back where they were, also when we are stopped half way
            BE.background(False)


