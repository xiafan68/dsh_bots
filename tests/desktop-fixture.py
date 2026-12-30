"""Isolated native Windows controls owned by the E2E fixture."""
import json
import os
import sys
import threading
import win32gui as gui
import win32con as con


def run():
    global edit, other
    parent = gui.CreateWindow("Static", "DSH fixture", con.WS_OVERLAPPEDWINDOW, 20, 20, 420, 200,
                              0, 0, 0, None)
    edit = gui.CreateWindow("Edit", "Status: Pending", con.WS_CHILD | con.WS_VISIBLE, 15, 10, 250, 30,
                            parent, 101, 0, None)
    other = gui.CreateWindow("Edit", "Keep", con.WS_CHILD | con.WS_VISIBLE, 15, 60, 250, 30,
                             parent, 102, 0, None)
    ready.set()
    gui.PumpMessages()


ready = threading.Event()
threading.Thread(target=run, daemon=True).start()
ready.wait()
for line in sys.stdin:
    print(json.dumps({"result":{"pid":os.getpid(),"hwnd":edit,
                                "text":gui.GetWindowText(edit),"other":gui.GetWindowText(other)}}), flush=True)
