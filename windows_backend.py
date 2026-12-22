#!/usr/bin/env python3
"""Windows backend for desktop.py.

Implements the same public surface as ``desktop.LinuxBackend`` using only the
Windows standard library (ctypes) plus Pillow for image handling. Nothing here
goes through a shell: windows are driven through the Win32 API directly and
applications are launched with ``ShellExecuteW``.

The module is importable on any platform so the interface can be checked
without Windows; the Win32 libraries are loaded lazily, on first use.
"""
import ctypes
import ctypes.wintypes as wintypes
import shlex
import sys
import time

try:
    from PIL import Image
except Exception:  # pragma: no cover - Pillow is a runtime dependency
    Image = None

IS_WINDOWS = sys.platform == "win32"


class ToolError(Exception):
    """Same role as desktop.ToolError: a failure the model can read and react to."""


# ---------------------------------------------------------------------------
# Win32 constants
# ---------------------------------------------------------------------------
SRCCOPY = 0x00CC0020
DIB_RGB_COLORS = 0
BI_RGB = 0
MONITORINFOF_PRIMARY = 0x1
SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79
SPI_GETSCREENSAVERRUNNING = 0x0072
DESKTOP_SWITCHDESKTOP = 0x0100
UOI_NAME = 2
SW_SHOWNORMAL, SW_RESTORE = 1, 9
WM_CLOSE = 0x0010

INPUT_MOUSE, INPUT_KEYBOARD = 0, 1
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP = 0x0002, 0x0004
MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP = 0x0008, 0x0010
MOUSEEVENTF_WHEEL, MOUSEEVENTF_HWHEEL = 0x0800, 0x1000
MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_VIRTUALDESK = 0x8000, 0x4000

MOD_VK = {"cmd": 0x5B, "alt": 0x12, "ctrl": 0x11, "shift": 0x10, "fn": 0x5B}
VK = {
    "return": 0x0D, "esc": 0x1B, "space": 0x20, "tab": 0x09,
    "delete": 0x08, "fwd-delete": 0x2E, "home": 0x24, "end": 0x23,
    "page-up": 0x21, "page-down": 0x22,
    "arrow-up": 0x26, "arrow-down": 0x28, "arrow-left": 0x25, "arrow-right": 0x27,
    "volume-up": 0xAF, "volume-down": 0xAE, "mute": 0xAD,
    "play-pause": 0xB3, "play-next": 0xB0, "play-previous": 0xB1,
}
VK.update(dict(("f%d" % i, 0x6F + i) for i in range(1, 17)))

_WINFUNCTYPE = getattr(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE)


# ---------------------------------------------------------------------------
# ctypes structures
# ---------------------------------------------------------------------------
class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD),
                ("rcMonitor", wintypes.RECT),
                ("rcWork", wintypes.RECT),
                ("dwFlags", wintypes.DWORD),
                ("szDevice", wintypes.WCHAR * 32)]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG),
                ("biHeight", wintypes.LONG), ("biPlanes", wintypes.WORD),
                ("biBitCount", wintypes.WORD), ("biCompression", wintypes.DWORD),
                ("biSizeImage", wintypes.DWORD), ("biXPelsPerMeter", wintypes.LONG),
                ("biYPelsPerMeter", wintypes.LONG), ("biClrUsed", wintypes.DWORD),
                ("biClrImportant", wintypes.DWORD)]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wintypes.DWORD * 3)]


ULONG_PTR = ctypes.c_size_t


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ULONG_PTR)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD),
                ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


# ---------------------------------------------------------------------------
# Lazy Win32 loading
# ---------------------------------------------------------------------------
_LIBS = None


def _load_libs():
    """Load and type the Win32 entry points once. Never called at import time."""
    global _LIBS
    if _LIBS is not None:
        return _LIBS
    if not IS_WINDOWS:
        raise ToolError("WindowsBackend requires Windows (running on %s)" % sys.platform)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    shell32 = ctypes.WinDLL("shell32", use_last_error=True)

    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    user32.ReleaseDC.restype = ctypes.c_int
    gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    gdi32.CreateCompatibleDC.restype = wintypes.HDC
    gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
    gdi32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
    gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    gdi32.SelectObject.restype = wintypes.HGDIOBJ
    gdi32.BitBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                            ctypes.c_int, wintypes.HDC, ctypes.c_int, ctypes.c_int,
                            wintypes.DWORD]
    gdi32.BitBlt.restype = wintypes.BOOL
    gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT,
                               wintypes.UINT, ctypes.c_void_p,
                               ctypes.POINTER(BITMAPINFO), wintypes.UINT]
    gdi32.GetDIBits.restype = ctypes.c_int
    gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    gdi32.DeleteObject.restype = wintypes.BOOL
    gdi32.DeleteDC.argtypes = [wintypes.HDC]
    gdi32.DeleteDC.restype = wintypes.BOOL

    global MONITORENUMPROC, WNDENUMPROC
    MONITORENUMPROC = _WINFUNCTYPE(wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC,
                                  ctypes.POINTER(wintypes.RECT), ctypes.c_void_p)
    WNDENUMPROC = _WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, ctypes.c_void_p)
    user32.EnumDisplayMonitors.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT),
                                          MONITORENUMPROC, ctypes.c_void_p]
    user32.EnumDisplayMonitors.restype = wintypes.BOOL
    user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFOEXW)]
    user32.GetMonitorInfoW.restype = wintypes.BOOL
    user32.EnumWindows.argtypes = [WNDENUMPROC, ctypes.c_void_p]
    user32.EnumWindows.restype = wintypes.BOOL

    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int
    user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
    user32.SendInput.restype = wintypes.UINT
    user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
    user32.SetCursorPos.restype = wintypes.BOOL
    user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user32.GetCursorPos.restype = wintypes.BOOL
    user32.VkKeyScanW.argtypes = [wintypes.WCHAR]
    user32.VkKeyScanW.restype = ctypes.c_short
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    user32.GetWindowRect.restype = wintypes.BOOL
    user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.ShowWindow.restype = wintypes.BOOL
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.SetForegroundWindow.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
    user32.AttachThreadInput.restype = wintypes.BOOL
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM,
                                   wintypes.LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL
    user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    user32.OpenInputDesktop.restype = wintypes.HANDLE
    user32.CloseDesktop.argtypes = [wintypes.HANDLE]
    user32.CloseDesktop.restype = wintypes.BOOL
    user32.GetUserObjectInformationW.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                ctypes.c_void_p, wintypes.DWORD,
                                                ctypes.POINTER(wintypes.DWORD)]
    user32.GetUserObjectInformationW.restype = wintypes.BOOL
    user32.SystemParametersInfoW.argtypes = [wintypes.UINT, wintypes.UINT,
                                            ctypes.c_void_p, wintypes.UINT]
    user32.SystemParametersInfoW.restype = wintypes.BOOL
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD
    shell32.ShellExecuteW.argtypes = [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                      wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_int]
    shell32.ShellExecuteW.restype = ctypes.c_void_p
    _LIBS = (user32, gdi32, kernel32, shell32)
    return _LIBS


# Filled in by _load_libs (the callback prototypes need WINFUNCTYPE on Windows).
MONITORENUMPROC = None
WNDENUMPROC = None


# ---------------------------------------------------------------------------
# Backend
# ---------------------------------------------------------------------------
class WindowsBackend(object):
    """Win32 implementation of the LinuxBackend interface."""

    name = "windows"

    def __init__(self):
        if IS_WINDOWS:
            self._set_dpi_aware()

    # -- process setup ------------------------------------------------------
    def _set_dpi_aware(self):
        """Physical pixels everywhere: screenshot pixels then equal pointer
        coordinates, exactly like the Linux backend's single coordinate space."""
        try:
            shcore = ctypes.WinDLL("shcore", use_last_error=True)
            shcore.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
            return
        except Exception:
            pass
        try:
            ctypes.WinDLL("user32").SetProcessDPIAware()
        except Exception:
            pass

    # -- displays / state ---------------------------------------------------
    def displays(self):
        user32, _gdi, _k, _s = _load_libs()
        found = []

        def enum(hmon, _hdc, _rect, _lparam):
            mi = MONITORINFOEXW()
            mi.cbSize = ctypes.sizeof(MONITORINFOEXW)
            if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                r = mi.rcMonitor
                found.append({
                    "id": str(mi.szDevice).replace("\\\\.\\", ""),
                    "main": bool(mi.dwFlags & MONITORINFOF_PRIMARY),
                    "origin": [int(r.left), int(r.top)],
                    "logical": [int(r.right - r.left), int(r.bottom - r.top)],
                    "pixels": [int(r.right - r.left), int(r.bottom - r.top)],
                })
            return True

        user32.EnumDisplayMonitors(None, None, MONITORENUMPROC(enum), 0)
        found.sort(key=lambda d: (d["origin"][0], d["origin"][1]))
        if found and not any(d["main"] for d in found):
            found[0]["main"] = True
        for i, d in enumerate(found, 1):
            d["index"] = i
        return found

    def locked(self):
        try:
            user32, _gdi, _k, _s = _load_libs()
            # A secure desktop (logon / UAC / lock screen) is not "Default".
            h = user32.OpenInputDesktop(0, False, DESKTOP_SWITCHDESKTOP)
            if not h:
                return True
            try:
                needed = wintypes.DWORD()
                buf = ctypes.create_unicode_buffer(256)
                ok = user32.GetUserObjectInformationW(
                    h, UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed))
                desktop = buf.value.lower() if ok else ""
            finally:
                user32.CloseDesktop(h)
            if desktop and desktop != "default":
                return True
        except Exception:
            pass
        try:
            running = wintypes.BOOL()
            user32.SystemParametersInfoW(SPI_GETSCREENSAVERRUNNING, 0,
                                         ctypes.byref(running), 0)
            if running.value:
                return True
        except Exception:
            pass
        return False

    def input_ready(self):
        try:
            user32, _gdi, _k, _s = _load_libs()
            pt = wintypes.POINT()
            if not user32.GetCursorPos(ctypes.byref(pt)):
                return False
            return not self.locked()
        except Exception:
            return False

    def frontmost(self):
        try:
            user32, _gdi, _k, _s = _load_libs()
            hwnd = user32.GetForegroundWindow()
            if not hwnd:
                return "?"
            n = user32.GetWindowTextLengthW(hwnd)
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            return buf.value or "?"
        except Exception:
            return "?"

    # -- screen capture -----------------------------------------------------
    def capture(self, idx, path):
        if Image is None:
            raise ToolError("Pillow is required for screen capture")
        user32, gdi32, _k, _s = _load_libs()
        d = next((x for x in self.displays() if x["index"] == idx), None)
        if not d:
            raise ToolError("display %d does not exist" % idx)
        x, y = d["origin"]
        w, h = d["pixels"]
        hdc_screen = user32.GetDC(None)
        hdc_mem = gdi32.CreateCompatibleDC(hdc_screen)
        hbmp = gdi32.CreateCompatibleBitmap(hdc_screen, w, h)
        old = gdi32.SelectObject(hdc_mem, hbmp)
        try:
            if not gdi32.BitBlt(hdc_mem, 0, 0, w, h, hdc_screen, x, y, SRCCOPY):
                raise ToolError("BitBlt failed (error %d)" % ctypes.get_last_error())
            bmi = BITMAPINFO()
            bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
            bmi.bmiHeader.biWidth = w
            bmi.bmiHeader.biHeight = -h  # top-down
            bmi.bmiHeader.biPlanes = 1
            bmi.bmiHeader.biBitCount = 32
            bmi.bmiHeader.biCompression = BI_RGB
            buf = (ctypes.c_ubyte * (w * h * 4))()
            if not gdi32.GetDIBits(hdc_mem, hbmp, 0, h, buf, ctypes.byref(bmi),
                                  DIB_RGB_COLORS):
                raise ToolError("GetDIBits failed (error %d)" % ctypes.get_last_error())
            img = Image.frombuffer("RGB", (w, h), bytes(buf), "raw", "BGRX", 0, 1)
            img.save(path)
        finally:
            gdi32.SelectObject(hdc_mem, old)
            gdi32.DeleteObject(hbmp)
            gdi32.DeleteDC(hdc_mem)
            user32.ReleaseDC(None, hdc_screen)

    def dims(self, path):
        if Image is None:
            raise ToolError("Pillow is required to read image dimensions")
        with Image.open(path) as im:
            return im.size

    def downscale(self, path, max_w):
        if Image is None:
            raise ToolError("Pillow is required to resize images")
        with Image.open(path) as im:
            if max_w and im.width > max_w:
                h = max(1, round(im.height * max_w / float(im.width)))
                im = im.resize((max_w, h), Image.LANCZOS)
                im.save(path)

    # -- input primitives ---------------------------------------------------
    def _input_mouse(self, flags, dx=0, dy=0, data=0):
        user32, _gdi, _k, _s = _load_libs()
        inp = INPUT()
        inp.type = INPUT_MOUSE
        inp.mi = MOUSEINPUT(dx, dy, data, flags, 0, 0)
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))

    def _input_key(self, vk, up=False, scan=0, unicode=False):
        user32, _gdi, _k, _s = _load_libs()
        inp = INPUT()
        inp.type = INPUT_KEYBOARD
        flags = (KEYEVENTF_KEYUP if up else 0) | (KEYEVENTF_UNICODE if unicode else 0)
        inp.ki = KEYBDINPUT(0 if unicode else vk, scan if unicode else 0, flags, 0, 0)
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))

    def _abs_point(self, x, y):
        user32, _gdi, _k, _s = _load_libs()
        vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
        vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
        vw = max(1, user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
        vh = max(1, user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
        nx = int(round((float(x) - vx) * 65535.0 / max(1, vw - 1)))
        ny = int(round((float(y) - vy) * 65535.0 / max(1, vh - 1)))
        return nx, ny

    def _move_abs(self, x, y):
        nx, ny = self._abs_point(x, y)
        self._input_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE |
                          MOUSEEVENTF_VIRTUALDESK, nx, ny)

    def _mods_down(self, mods):
        for m in mods:
            self._input_key(MOD_VK[m])

    def _mods_up(self, mods):
        for m in reversed(mods):
            self._input_key(MOD_VK[m], up=True)

    def click(self, x, y, button, count, mods):
        flags = ((MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
                 if button == "right" else
                 (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP))
        self._move_abs(x, y)
        time.sleep(0.03)
        self._mods_down(mods)
        try:
            for i in range(max(1, int(count))):
                self._input_mouse(flags[0])
                self._input_mouse(flags[1])
                if i + 1 < max(1, int(count)):
                    time.sleep(0.08)
        finally:
            self._mods_up(mods)

    def move(self, x, y):
        user32, _gdi, _k, _s = _load_libs()
        if not user32.SetCursorPos(int(round(x)), int(round(y))):
            raise ToolError("SetCursorPos failed (error %d)" % ctypes.get_last_error())

    def drag_path(self, pts):
        self._move_abs(*pts[0])
        time.sleep(0.03)
        self._input_mouse(MOUSEEVENTF_LEFTDOWN)
        try:
            for x, y in pts[1:]:
                self._move_abs(x, y)
                time.sleep(0.008)
        finally:
            self._input_mouse(MOUSEEVENTF_LEFTUP)

    def drag(self, x1, y1, x2, y2, mods):
        self._move_abs(x1, y1)
        time.sleep(0.05)
        self._mods_down(mods)
        try:
            self._input_mouse(MOUSEEVENTF_LEFTDOWN)
            time.sleep(0.1)
            steps = 12
            for i in range(1, steps + 1):
                self._move_abs(x1 + (x2 - x1) * i / steps,
                               y1 + (y2 - y1) * i / steps)
                time.sleep(0.01)
            time.sleep(0.1)
            self._input_mouse(MOUSEEVENTF_LEFTUP)
        finally:
            self._mods_up(mods)

    def scroll(self, direction, amount, x, y):
        if x >= 0 and y >= 0:
            self._move_abs(x, y)
            time.sleep(0.03)
        n = max(1, int(amount))
        if direction in ("up", "down"):
            delta = 120 * n * (1 if direction == "up" else -1)
            self._input_mouse(MOUSEEVENTF_WHEEL, data=delta & 0xFFFFFFFF)
        elif direction in ("left", "right"):
            delta = 120 * n * (1 if direction == "right" else -1)
            self._input_mouse(MOUSEEVENTF_HWHEEL, data=delta & 0xFFFFFFFF)
        else:
            raise ToolError("direction must be up|down|left|right")

    def paste_text(self, text):
        # Typing sends tabs and newlines as real keys, like a person typing.
        self.type_text(text, 4)

    def type_text(self, text, delay_ms):
        delay = max(0, int(delay_ms)) / 1000.0
        for ch in text:
            if ch == "\n":
                self._input_key(VK["return"])
                self._input_key(VK["return"], up=True)
            elif ch == "\t":
                self._input_key(VK["tab"])
                self._input_key(VK["tab"], up=True)
            else:
                data = ch.encode("utf-16-le")
                for i in range(0, len(data), 2):
                    unit = data[i] | (data[i + 1] << 8)
                    self._input_key(0, scan=unit, unicode=True)
                    self._input_key(0, up=True, scan=unit, unicode=True)
            if delay:
                time.sleep(delay)

    def _key_vk(self, key):
        if key in VK:
            return VK[key], []
        if len(key) == 1:
            scan = _load_libs()[0].VkKeyScanW(key)
            if scan == -1:
                raise ToolError("no virtual key for %r" % key)
            vk = scan & 0xFF
            extra = ["shift"] if (scan >> 8) & 1 else []
            return vk, extra
        raise ToolError("unknown key: %r" % key)

    def press(self, mods, key):
        vk, extra = self._key_vk(key)
        all_mods = list(mods) + extra
        for m in all_mods:
            if m not in MOD_VK:
                raise ToolError("invalid modifier: %s" % m)
        self._mods_down(all_mods)
        try:
            self._input_key(vk)
            time.sleep(0.02)
            self._input_key(vk, up=True)
        finally:
            self._mods_up(all_mods)

    # -- applications / windows --------------------------------------------
    def _windows(self):
        user32, _gdi, _k, _s = _load_libs()
        out = []

        def enum(hwnd, _lparam):
            hwnd = int(hwnd or 0)
            if not hwnd or not user32.IsWindowVisible(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if n <= 0:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            r = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            out.append({"id": hex(hwnd), "hwnd": hwnd,
                        "x": int(r.left), "y": int(r.top),
                        "w": int(r.right - r.left), "h": int(r.bottom - r.top),
                        "title": buf.value})
            return True

        user32.EnumWindows(WNDENUMPROC(enum), 0)
        return out

    def app_list(self):
        return sorted(set(w["title"] for w in self._windows()))

    def app_open(self, name):
        _u, _g, _k, shell32 = _load_libs()
        parts = shlex.split(name)
        if not parts:
            raise ToolError("empty application command")
        exe = parts[0]
        params = None
        if parts[1:]:
            # Build a plain command line; ShellExecuteW does the launching, no shell.
            params = " ".join(('"%s"' % p.replace('"', '\\"') if (" " in p or not p)
                              else p) for p in parts[1:])
        rc = shell32.ShellExecuteW(None, "open", exe, params, None, SW_SHOWNORMAL)
        rc = int(rc or 0)
        if rc <= 32:
            raise ToolError("could not open %r (ShellExecuteW returned %d)" % (name, rc))

    def open_url(self, url, browser):
        """Open a link via ShellExecuteW: the named browser executable if given, else the default handler."""
        _u, _g, _k, shell32 = _load_libs()
        if browser and int(shell32.ShellExecuteW(None, "open", browser, '"%s"' % url, None, SW_SHOWNORMAL) or 0) > 32:
            return browser
        if browser:
            raise ToolError("Requested browser is unavailable")
        rc = int(shell32.ShellExecuteW(None, "open", url, None, None, SW_SHOWNORMAL) or 0)
        if rc <= 32:
            raise ToolError("could not open %r (ShellExecuteW returned %d)" % (url, rc))
        return "default browser"

    def _find_window(self, name):
        wins = self._windows()
        exact = [w for w in wins if w["title"].lower() == name.lower()]
        if exact:
            return exact[0]
        partial = [w for w in wins if name.lower() in w["title"].lower()]
        if partial:
            return partial[0]
        raise ToolError("no window matching %r" % name)

    def focus_window(self, app, title):
        self.app_focus(title or app)
        return title or app

    def app_focus(self, name):
        user32, _gdi, kernel32, _s = _load_libs()
        w = self._find_window(name)
        hwnd = w["hwnd"]
        user32.ShowWindow(hwnd, SW_RESTORE)
        if user32.SetForegroundWindow(hwnd):
            return
        # Windows refuses foreground changes from a background process; borrow
        # the foreground thread's input state temporarily.
        foreground = user32.GetForegroundWindow()
        tid_fg = user32.GetWindowThreadProcessId(foreground, None)
        tid_me = kernel32.GetCurrentThreadId()
        attached = user32.AttachThreadInput(tid_fg, tid_me, True)
        try:
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(tid_fg, tid_me, False)

    def app_quit(self, name):
        user32, _gdi, _k, _s = _load_libs()
        w = self._find_window(name)
        if not user32.PostMessageW(w["hwnd"], WM_CLOSE, 0, 0):
            raise ToolError("could not close %r (error %d)"
                            % (w["title"], ctypes.get_last_error()))

    def script(self, src, lang, timeout):
        raise ToolError("applescript is macOS only; on Windows use 'app' or the "
                        "mouse/keyboard tools")

    def ui_elements(self, app, exclude_pid=None):
        wins = self._windows()
        if app:
            wins = [w for w in wins if app.lower() in w["title"].lower()]
        return {"app": self.frontmost(), "windows": len(wins), "truncated": False,
                "note": "no accessibility tree in this backend: listing windows instead",
                "elements": [{"path": w["id"], "role": "AXWindow", "subrole": "",
                              "name": w["title"], "value": "",
                              "center": [w["x"] + w["w"] // 2, w["y"] + w["h"] // 2],
                              "size": [w["w"], w["h"]]} for w in wins]}

    def request_permissions(self):
        return {"note": "no permissions to grant on Windows"}
