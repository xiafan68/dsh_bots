"""One host-bound, non-password Win32 Edit. No keystrokes, clipboard, or arbitrary messages."""
import ctypes as c
from ctypes import wintypes as w
import json
import sys
import win32gui as gui
import win32process

send = c.windll.user32.SendMessageTimeoutW
send.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, c.POINTER(c.c_size_t)]
send.restype = w.LPARAM


def message(code, size, address=0):
    out = c.c_size_t()
    if not send(hwnd, code, size, address, 2, 800, c.byref(out)):
        raise ValueError("Unresponsive target")
    return out.value


def read():
    if (not gui.IsWindow(hwnd) or gui.GetClassName(hwnd) != "Edit" or
            win32process.GetWindowThreadProcessId(hwnd)[1] != pid or
            gui.GetWindowLong(hwnd, -16) & (0x20 | 0x800) or not gui.IsWindowEnabled(hwnd)):
        raise ValueError("Unavailable or protected text control")
    units = message(14, 0)
    if units > 8192:
        raise ValueError("Text exceeds 8192 units")
    buf = c.create_unicode_buffer(units + 1)
    if message(13, units + 1, c.addressof(buf)) != units:
        raise ValueError("Unstable control")
    return buf.value


def handle(req):
    global hwnd, pid, expected
    if not hwnd:
        hwnd, pid = req["hwnd"], req["pid"]
        expected = read()
        return {"status":"ready"}
    old, new = req["before"], req["after"]
    if not old or "\0" in new or len(new) > 8192 or read() != expected:
        raise ValueError("STALE_CONTROL")
    if expected.find(old) < 0 or expected.find(old) != expected.rfind(old):
        raise ValueError("Expected unique match")
    text = expected.replace(old, new)
    if len(text.encode("utf-16-le")) > 16384:
        raise ValueError("Result too long")
    buf = c.create_unicode_buffer(text)
    if not message(12, 0, c.addressof(buf)) or read() != text:
        raise ValueError("Write uncertain")
    expected = text
    return {"status":"verified"}


hwnd = 0
for line in sys.stdin:
    try:
        print(json.dumps({"result":handle(json.loads(line))}), flush=True)
    except Exception as exc:
        print(json.dumps({"error":str(exc) if isinstance(exc, ValueError) else type(exc).__name__}), flush=True)
