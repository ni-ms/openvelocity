import inspect
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import desktop  # noqa: E402
import windows_backend  # noqa: E402
from windows_backend import ToolError, WindowsBackend  # noqa: E402


def public_methods(cls):
    return {name for name, _ in inspect.getmembers(cls, predicate=inspect.isfunction)
            if not name.startswith("_")}


class InterfaceTest(unittest.TestCase):
    def test_public_interface_matches_linux_backend(self):
        self.assertEqual(public_methods(WindowsBackend),
                         public_methods(desktop.LinuxBackend))

    def test_identity_and_construction(self):
        be = WindowsBackend()
        self.assertEqual(be.name, "windows")

    def test_request_permissions_needs_no_win32(self):
        self.assertIn("note", WindowsBackend().request_permissions())

    def test_script_raises_tool_error(self):
        with self.assertRaises(ToolError):
            WindowsBackend().script("echo hi", "powershell", 10)

    @unittest.skipIf(sys.platform == "win32", "would touch a real desktop")
    def test_win32_calls_refuse_off_windows(self):
        be = WindowsBackend()
        for call in (be.displays, be.app_list):
            with self.assertRaises(ToolError):
                call()
        # State probes degrade instead of raising, like the Linux backend's guards.
        self.assertEqual(be.frontmost(), "?")
        self.assertFalse(be.locked())
        self.assertFalse(be.input_ready())

    def test_no_shell_interpolation(self):
        with open(windows_backend.__file__, encoding="utf-8") as f:
            src = f.read()
        for token in ("subprocess", "os.system", "os.popen", "shell=True"):
            self.assertNotIn(token, src)


class ImageHelpersTest(unittest.TestCase):
    def test_dims_and_downscale(self):
        from PIL import Image
        be = WindowsBackend()
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "shot.png")
            Image.new("RGB", (200, 100), (10, 20, 30)).save(path)
            self.assertEqual(be.dims(path), (200, 100))
            be.downscale(path, 50)
            self.assertEqual(be.dims(path), (50, 25))
            with Image.open(path) as im:
                self.assertEqual(im.size, (50, 25))

    def test_downscale_leaves_small_images_alone(self):
        from PIL import Image
        be = WindowsBackend()
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "shot.png")
            Image.new("RGB", (40, 20)).save(path)
            be.downscale(path, 100)
            self.assertEqual(be.dims(path), (40, 20))


if __name__ == "__main__":
    unittest.main()
