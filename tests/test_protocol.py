"""Protocol-level tests for desktop.py's MCP dispatch.

Everything here goes through dispatch() with the backend mocked out: no real
screen capture, app launch or input event is ever produced.
"""
import base64
import json
import os
import plistlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import desktop  # noqa: E402


class DispatchTestCase(unittest.TestCase):
    def setUp(self):
        self.session = desktop.Session()
        # The overlay would otherwise touch the filesystem / spawn a process.
        patcher = mock.patch.object(desktop.OVERLAY_MGR, "touch", return_value=False)
        patcher.start()
        self.addCleanup(patcher.stop)

    def rpc(self, method, params=None, rid=1):
        req = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            req["params"] = params
        return desktop.dispatch(self.session, json.dumps(req))

    def call_tool(self, name, arguments=None):
        return self.rpc("tools/call", {"name": name,
                                      "arguments": arguments or {}})


class InitializeTest(DispatchTestCase):
    def test_initialize_returns_server_info(self):
        resp = self.rpc("initialize", {"protocolVersion": desktop.PROTOCOL_VERSION,
                                       "capabilities": {},
                                       "clientInfo": {"name": "test", "version": "0"}})
        self.assertIsNone(resp.get("error"))
        result = resp["result"]
        self.assertEqual(result["protocolVersion"], desktop.PROTOCOL_VERSION)
        self.assertEqual(result["capabilities"], {"tools": {}})
        self.assertEqual(result["serverInfo"]["name"], "openvelocity")
        self.assertEqual(result["serverInfo"]["version"], desktop.VERSION)

    def test_initialize_notification_has_no_response(self):
        req = {"jsonrpc": "2.0", "method": "initialize",
               "params": {"protocolVersion": desktop.PROTOCOL_VERSION,
                          "capabilities": {},
                          "clientInfo": {"name": "test", "version": "0"}}}
        self.assertIsNone(desktop.dispatch(self.session, json.dumps(req)))


class ListingTest(DispatchTestCase):
    def test_tools_list_exposes_every_tool(self):
        resp = self.rpc("tools/list")
        tools = resp["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], [n for n, _d, _s, _f in desktop.TOOLS])
        for tool in tools:
            self.assertTrue(tool["description"])
            self.assertEqual(tool["inputSchema"]["type"], "object")

    def test_tools_list_contains_screenshot(self):
        names = [t["name"] for t in self.rpc("tools/list")["result"]["tools"]]
        self.assertIn("screenshot", names)


class UnknownToolTest(DispatchTestCase):
    def test_unknown_tool_is_a_tool_error(self):
        resp = self.call_tool("does_not_exist")
        result = resp["result"]
        self.assertTrue(result["isError"])
        self.assertEqual(result["content"][0]["type"], "text")
        self.assertIn("unknown tool: does_not_exist", result["content"][0]["text"])


class ScreenshotTest(DispatchTestCase):
    PNG = b"\x89PNG\r\n\x1a\nnot-a-real-png-but-bytes"

    @mock.patch.object(desktop, "BE")
    def test_screenshot_returns_an_image_content_block(self, be):
        be.displays.return_value = [{"index": 1, "id": "main", "main": True,
                                    "origin": [0, 0], "logical": [100, 50],
                                    "pixels": [100, 50]}]
        be.frontmost.return_value = "Finder"
        be.locked.return_value = False
        be.dims.return_value = (100, 50)

        def capture(_idx, path):
            with open(path, "wb") as f:
                f.write(self.PNG)

        be.capture.side_effect = capture

        resp = self.call_tool("screenshot")
        self.assertNotIn("error", resp)
        content = resp["result"]["content"]
        self.assertEqual(content[0]["type"], "text")
        self.assertEqual(content[1]["type"], "image")
        self.assertEqual(content[1]["mimeType"], "image/png")
        self.assertEqual(base64.b64decode(content[1]["data"]), self.PNG)
        be.downscale.assert_not_called()
        initial = self.session.last
        self.call_tool("screenshot", {"preserve_mapping": True})
        self.assertIs(self.session.last, initial)


class AppOpenTest(DispatchTestCase):
    @mock.patch.object(desktop, "BE")
    @mock.patch.object(desktop.time, "monotonic", side_effect=[0,5])
    def test_open_errors_when_app_is_not_listed(self, clock, be):
        be.app_list.return_value = ["Finder"]
        resp = self.call_tool("app", {"action": "open", "name": "Calculator"})
        self.assertTrue(resp["result"]["isError"])
        self.assertIn("Calculator", resp["result"]["content"][0]["text"])
        be.app_open.assert_called_once_with("Calculator")

    @mock.patch.object(desktop.time, "sleep")
    @mock.patch.object(desktop, "BE")
    def test_open_runs_when_app_is_listed(self, be, _sleep):
        be.app_list.return_value = ["Finder", "Calculator"]
        resp = self.call_tool("app", {"action": "open", "name": "Calculator"})
        self.assertNotIn("isError", resp["result"])
        be.app_open.assert_called_once_with("Calculator")


class TargetingTest(DispatchTestCase):
    def setUp(self):
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.be = desktop.DarwinBackend.__new__(desktop.DarwinBackend)
        self.be.APP_DIRS = (folder.name,)
        self.be._trusted = lambda: False
        patcher = mock.patch.object(desktop, "BE", self.be)
        patcher.start()
        self.addCleanup(patcher.stop)

    def bundle(self, name, schemes=(), **info):
        contents = self.root / (name + ".app") / "Contents"
        contents.mkdir(parents=True)
        with (contents / "Info.plist").open("wb") as plist:
            plistlib.dump({"CFBundleURLTypes": [{"CFBundleURLSchemes": list(schemes)}], **info}, plist)

    @mock.patch.object(desktop, "run")
    def test_app_running_under_its_declared_name_is_recognised(self, run):
        self.bundle("Orbit Studio Code", CFBundleDisplayName="Orbit")
        self.bundle("Pager", CFBundleDisplayName="\u200ePager")
        for asked, running in [("Orbit Studio Code", "Orbit"), ("orbit", "Orbit"), ("Pager", "\u200ePager")]:
            with mock.patch.object(self.be, "frontmost", return_value=running), \
                 mock.patch.object(self.be, "app_list", return_value=["Other", running]):
                for action in ("open", "focus"):
                    result = self.call_tool("app", {"action": action, "name": asked})["result"]
                    self.assertNotIn("isError", result, asked)
                    self.assertTrue(result["content"][0]["text"].endswith(running))
                self.assertEqual(self.be.running_name(asked), running)

    def test_background_work_stays_in_one_window_and_puts_it_back(self):
        """Nothing may reach the pointer, the clipboard shortcut of the app in front, or another window."""
        self.bundle("Orbit")
        calls, moved = [], [[10, 20]]

        def run(cmd, timeout=None):
            calls.append([os.path.basename(cmd[0])] + list(cmd[1:]))
            tool = calls[-1]
            if tool[:2] == ["ax", "--background"]:
                out = {"app": "Orbit", "pid": 7, "window": 9, "web": True, "frame": [0, 20, 400, 300], "elements": []}
                return json.dumps(dict(out, moved=moved.pop()) if moved else out)
            if tool[:2] == ["ax", "--shortcut"]:
                return json.dumps({"used": tool[3] == "v"})
            if tool[:2] == ["capture", "--window"]:
                with open(tool[4], "wb") as image:
                    image.write(b"picture")
                return "0 20 400 300 800 600"
            return ""

        with mock.patch.object(desktop, "run", side_effect=run), mock.patch.object(self.be, "_tool", side_effect=lambda n: n), \
             mock.patch.object(self.be, "app_list", return_value=["Orbit"]), mock.patch.object(self.be, "capture_ready", return_value=True), \
             mock.patch.object(desktop, "require_input"), mock.patch.object(desktop.time, "sleep"):
            def tool(tool_name, **args):
                result = self.call_tool(tool_name, args)["result"]
                self.assertNotIn("isError", result, result)
                return result["content"]
            tool("background", on=True)
            tool("app", action="focus", name="Orbit")
            self.assertEqual(tool("app", action="frontmost")[0]["text"], "Orbit")
            shot = tool("screenshot", max_width=1280, format="jpeg")
            self.assertRegex(shot[0]["text"], r"image 800x600 px - logical screen 400x300 at origin 0,20")
            tool("click", x=400, y=300, expect_app="Orbit")
            self.assertEqual(calls[-1], ["input", "--to", "7:9:web", "m:200,170", "w:40", "c:200,170"])
            tool("scroll", direction="down", amount=2)
            self.assertEqual(calls[-1][3], "s:0,-80,200,170")
            tool("press_key", keys=["cmd+v", "cmd+shift+k", "return"])
            self.assertEqual([c for c in calls[-6:] if c[-1] != "key:"], [["ax", "--shortcut", "7", "v", "cmd"], ["ax", "--shortcut", "7", "k", "cmd,shift"],
                                          ["input", "--to", "7:9:web", "kd:cmd,shift", "t:k", "ku:cmd,shift"], ["input", "--to", "7:9:web", "kp:return"]])
            tool("app", action="open", name="Orbit")
            self.assertEqual([c for c in calls if c[0] == "open"], [["open", "-g", "-a", "Orbit"]])
            tool("background", on=False)
            self.assertEqual(calls[-2:], [["input", "--to", "7:9:web", "off:"], ["ax", "--place", "7", "9", "10", "20"]])
            self.assertIsNone(self.be.bg)
        self.assertTrue(all(c[2] == "7:9:web" for c in calls if c[0] == "input"))

    @mock.patch.object(desktop, "run")
    def test_shared_declared_name_is_ambiguous(self, run):
        self.bundle("Orbit One", CFBundleName="Nova")
        self.bundle("Orbit Two", CFBundleName="Nova")
        with self.assertRaisesRegex(desktop.ToolError, "Ambiguous"):
            self.be.resolve_app("nova")

    def test_jpeg_screenshots_are_captured_and_labelled_as_jpeg(self):
        self.be._can_capture = None
        display = {"index": 1, "main": True, "pixels": [10, 10], "logical": [10, 10], "origin": [0, 0], "id": "a"}
        def run(cmd, **_):
            if cmd[0] == self.be.SCREENCAPTURE:
                Path(cmd[-1]).write_bytes(cmd[cmd.index("-t") + 1].encode())
            return "pixelWidth: 10\npixelHeight: 10"
        with mock.patch.object(desktop, "run", side_effect=run), mock.patch.multiple(
                self.be, displays=lambda: [display], locked=lambda: False, frontmost=lambda: "Orbit"):
            for args, kind in [({"format": "jpeg"}, "jpg"), ({}, "png")]:
                image = self.call_tool("screenshot", args)["result"]["content"][1]
                self.assertEqual(base64.b64decode(image["data"]).decode(), kind)
                self.assertEqual(image["mimeType"], "image/jpeg" if kind == "jpg" else "image/png")

    def test_own_windows_are_left_out_or_the_system_tool_is_used(self):
        self.be._can_capture = None
        display = {"index": 1, "main": True, "pixels": [10, 10], "logical": [10, 10], "origin": [0, 0], "id": 7}
        works, used = True, []
        def run(cmd, **_):
            name = os.path.basename(cmd[0])
            if name in ("capture", "screencapture"):
                used.append(cmd)
                if name == "capture" and not works:
                    raise desktop.ToolError("no permission")
                Path(cmd[-1]).write_bytes(name.encode())
            return "pixelWidth: 10\npixelHeight: 10"
        def shot(args):
            return base64.b64decode(self.call_tool("screenshot", args)["result"]["content"][1]["data"]).decode()
        with tempfile.TemporaryDirectory() as base, mock.patch.object(desktop, "BASE", base), mock.patch.object(
                desktop, "run", side_effect=run), mock.patch.multiple(
                self.be, displays=lambda: [display], locked=lambda: False, frontmost=lambda: "Orbit"):
            self.assertEqual(shot({"exclude_pid": 42}), "screencapture")  # helper not built
            os.mkdir(os.path.join(base, "bin"))
            Path(base, "bin", "capture").touch()
            self.assertEqual(shot({"exclude_pid": 42}), "capture")
            self.assertEqual(used[-1][1:5], ["7", "42", "10", "10"])
            self.assertEqual(shot({}), "screencapture")
            works = False
            self.assertEqual(shot({"exclude_pid": 42}), "screencapture")

    def test_missing_screen_permission_is_reported(self):
        self.be._can_capture = mock.Mock(side_effect=[False, True, True])
        display = {"index": 1, "main": True, "pixels": [10, 10], "logical": [10, 10], "origin": [0, 0], "id": "a"}
        def capture(_index, path):
            Path(path).write_bytes(b"png")
        with mock.patch.multiple(self.be, displays=lambda: [display], capture=capture, dims=lambda _p: (10, 10),
                                 locked=lambda: False, frontmost=lambda: "Orbit"):
            texts = [self.call_tool("screenshot")["result"]["content"][0]["text"] for _ in range(2)]
            second = dict(display, index=2, main=False, origin=[10, 0])
            with mock.patch.multiple(self.be, displays=lambda: [display, second]):
                texts.append(self.call_tool("screenshot", {"at": [12, 5]})["result"]["content"][0]["text"])
        self.assertIn("display 2", texts[2])
        self.assertIn("Screen Recording permission is missing", texts[0])
        self.assertNotIn("WARNING", texts[1])

    @mock.patch.object(desktop.DarwinBackend, "frontmost", return_value="Orbit Studio")
    @mock.patch.object(desktop, "run")
    def test_link_uses_actual_registered_handler_from_context(self, run, frontmost):
        self.bundle("Orbit Studio", ["HTTP", "https"])
        self.bundle("Plain Viewer", ["other"])
        link = "https://example.org/"
        for context, command in [
            ("orbit", ["/usr/bin/open", "-a", "Orbit Studio", link]),
            ("Plain Viewer", ["/usr/bin/open", link]),
        ]:
            result = self.call_tool("open_url", {"url": link, "context_app": context})
            self.assertNotIn("isError", result["result"])
            run.assert_called_with(command, timeout=30)
        frontmost.assert_called_once()

    @mock.patch.object(desktop, "run")
    def test_focus_works_for_other_scripts_and_unknown_folders(self, run):
        self.be.bg = None
        self.be.app_focus('Caf\u00e9 "9"')
        self.assertEqual(run.call_args.args[0][-1], 'tell application "Caf\u00e9 \\"9\\"" to activate')
        run.side_effect = desktop.ToolError("Can't get application")
        with mock.patch.object(self.be, "app_list", return_value=["\u200ePager"]), mock.patch.object(self.be, "focus_window") as raised:
            self.be.app_focus("Pager")
            raised.assert_called_once_with("\u200ePager", "")
            with self.assertRaises(desktop.ToolError):
                self.be.app_focus("Missing")

    @mock.patch.object(desktop, "run")
    def test_link_stays_in_the_window_in_front(self, run):
        self.bundle("Orbit Studio", ["http", "https"])
        link = "https://example.org/"
        for front, windows, in_place in [("Orbit Studio", 2, True), ("Orbit Studio", 0, False), ("Other", 2, False)]:
            sent = []
            run.reset_mock()
            with mock.patch.multiple(self.be, frontmost=lambda: front, front_windows=lambda: windows, input_ready=lambda: True,
                                     press=lambda mods, key: sent.append((mods, key)), type_text=lambda text, _d: sent.append(text)):
                self.be.open_url(link, "orbit")
            self.assertEqual(sent, [(["cmd"], "t"), link, ([], "return")] if in_place else [])
            self.assertEqual(run.called, not in_place)

    @mock.patch.object(desktop, "run")
    def test_short_names_only_resolve_when_unambiguous(self, run):
        self.bundle("Orbit Viewer")
        self.assertEqual(self.be.resolve_app("orb"), "orb")
        self.bundle("Orbit Studio")
        with self.assertRaisesRegex(desktop.ToolError, "Ambiguous"):
            self.be.resolve_app("orbit")
        self.bundle("Orbit")
        self.assertEqual(self.be.resolve_app("orbit.app"), "Orbit")
        run.assert_not_called()

    @mock.patch.object(desktop, "run", side_effect=desktop.ToolError("missing"))
    def test_unavailable_explicit_target_never_opens_default(self, run):
        link = "https://example.org/"
        result = self.call_tool("open_url", {"url": link, "browser": "Unknown"})
        self.assertTrue(result["result"]["isError"])
        run.assert_called_once_with(["/usr/bin/open", "-a", "Unknown", link], timeout=30)

    @mock.patch.object(desktop, "require_input")
    def test_focus_change_prevents_pointer_and_keyboard_input(self, _):
        with mock.patch.object(self.be, "frontmost", return_value="Other Editor"):
            for name in ["click", "drag", "drag_path", "scroll", "type_text", "paste_text", "press_key"]:
                result = self.call_tool(name, {"expect_app": "Editor"})["result"]
                self.assertTrue(result["isError"])
                self.assertIn("refusing input", result["content"][0]["text"])


@unittest.skipIf(sys.platform == "win32", "needs POSIX file locks")
class SharedTest(unittest.TestCase):
    """Two servers at once. Locks belong to open files, so two objects stand in for two processes."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.a, self.b = desktop.Shared(), desktop.Shared()
        self.a.dir = self.b.dir = folder.name

    def test_a_window_belongs_to_one_agent(self):
        self.assertTrue(self.a.claim(5, 70))
        self.assertTrue(self.a.claim(5, 70), "again is fine")
        self.assertFalse(self.b.claim(5, 70))
        self.assertEqual((self.a.taken(5), self.b.taken(5)), (False, True))
        self.assertEqual((self.a.company(70), self.b.company(70), self.b.company(71)), (False, True, False))
        self.a.leave()
        self.assertFalse(self.b.company(70), "an old file alone means nothing")
        self.assertTrue(self.b.claim(5, 70))

    def test_turns_nest_and_a_held_one_keeps_others_waiting(self):
        import threading
        order = []
        self.a.hold("app-1")
        with self.a.turn("app-1"):  # does not wait for itself
            order.append("a")

        def other():
            with self.b.turn("app-1"):
                order.append("b")
        waiting = threading.Thread(target=other)
        waiting.start()
        waiting.join(0.1)
        self.assertEqual(order, ["a"])
        self.a.hold(None)
        waiting.join(2)
        self.assertEqual(order, ["a", "b"])


class OpenUrlTest(DispatchTestCase):
    @mock.patch.object(desktop, "BE")
    def test_opens_link_in_the_default_browser(self, be):
        be.open_url.return_value = "default browser"
        resp = self.call_tool("open_url", {"url": "https://example.com/"})
        self.assertNotIn("isError", resp["result"])
        be.open_url.assert_called_once_with("https://example.com/", "")

    @mock.patch.object(desktop, "BE")
    def test_rejects_non_http_links(self, be):
        for bad in ["file:///etc/passwd", "javascript:alert(1)", "example.org", "https://a b", "https://example.com7", "https://user:pw@example.com/", "https://nodot/"]:
            resp = self.call_tool("open_url", {"url": bad})
            self.assertTrue(resp["result"]["isError"], bad)
        be.open_url.assert_not_called()

    @mock.patch.object(desktop, "BE")
    def test_rejects_browser_paths_and_arguments(self, be):
        for name in ["../other", "-flag", "dir\\program.exe", "tool;more"]:
            result = self.call_tool("open_url", {"url": "https://example.org/", "browser": name})
            self.assertTrue(result["result"]["isError"])
        be.open_url.assert_not_called()


class TypingTest(DispatchTestCase):
    def test_permission_result_is_not_cached(self):
        be = desktop.DarwinBackend.__new__(desktop.DarwinBackend)
        be._trusted = mock.Mock(side_effect=[True, False])
        self.assertTrue(be.input_ready())
        self.assertFalse(be.input_ready())

    def test_darwin_validates_and_sends_one_sequence(self):
        be = desktop.DarwinBackend.__new__(desktop.DarwinBackend)
        with mock.patch.object(desktop, "BE", be), mock.patch.object(desktop, "require_input"), mock.patch.object(desktop, "run") as run:
            self.assertTrue(self.call_tool("press_key", {"keys": ["cmd+a", "ctrl+"]})["result"]["isError"])
            run.assert_not_called()
            self.call_tool("press_key", {"keys": ["cmd+a", "return"]})
            run.assert_called_once_with([be.CLICLICK, "kd:cmd", "t:a", "ku:cmd", "w:50", "kp:return"], timeout=30)

    def test_darwin_tabs_and_newlines_become_key_presses(self):
        be = desktop.DarwinBackend.__new__(desktop.DarwinBackend)
        with mock.patch.object(desktop, "run", return_value="") as run:
            be.type_text("Category\tBudget\nRent\t1800", 12)
        args = run.call_args[0][0]
        self.assertEqual(args[3:], ["t:Category", "kp:tab", "t:Budget", "kp:return", "t:Rent", "kp:tab", "t:1800"])

    @mock.patch.object(desktop, "BE")
    def test_paste_text_tool(self, be):
        with mock.patch.object(desktop, "require_input"):
            resp = self.call_tool("paste_text", {"text": "A\tB\n1\t2"})
        self.assertNotIn("isError", resp["result"])
        be.paste_text.assert_called_once_with("A\tB\n1\t2")


if __name__ == "__main__":
    unittest.main()
