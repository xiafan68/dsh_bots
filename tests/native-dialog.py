"""Read back the filename in our own Windows common dialog. Never submit it."""
import json, os, sys, threading, time
import win32gui as gui
import win32ui, win32con, win32process, pythoncom

initial = "运营周报-草稿-v1.docx"

def show():
    pythoncom.CoInitialize()
    try:
        flags = win32con.OFN_EXPLORER | win32con.OFN_NOCHANGEDIR | 0x02000000
        dialog = win32ui.CreateFileDialog(True, "docx", initial, flags, "Word|*.docx||")
        dialog.SetOFNInitialDir(os.getcwd())
        dialog.DoModal()
    finally:
        pythoncom.CoUninitialize()

def find(dialog, found):
    if win32process.GetWindowThreadProcessId(dialog)[1] != os.getpid() or gui.GetClassName(dialog) != "#32770":
        return
    def inspect(child, _):
        if gui.GetClassName(child) == "Edit" and gui.IsWindowVisible(child) and gui.GetWindowText(child) == initial:
            found.append((dialog, child))
    gui.EnumChildWindows(dialog, inspect, None)

if __name__ == "__main__":
    input()
    thread = threading.Thread(target=show, daemon=True)
    thread.start()
    found = []
    for _ in range(120):
        gui.EnumWindows(find, found)
        if found or not thread.is_alive(): break
        time.sleep(.08)
    if len(found) != 1:
        print(json.dumps({"error":"No unique filename field"}), flush=True)
        sys.exit(1)
    dialog, child = found[0]
    try:
        print(json.dumps({"result":{"pid":os.getpid(),"hwnd":child}}),flush=True)
        for line in sys.stdin:
            if not gui.IsWindowVisible(child) or win32process.GetWindowThreadProcessId(child)[1] != os.getpid():
                raise RuntimeError("Dialog closed")
            print(json.dumps({"result":{"filename":gui.GetWindowText(child)}}),flush=True)
    finally:
        if gui.IsWindow(dialog) and win32process.GetWindowThreadProcessId(dialog)[1] == os.getpid():
            gui.PostMessage(dialog, win32con.WM_CLOSE, 0, 0)
        thread.join(1)
