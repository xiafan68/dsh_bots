"""Office objects live on the UI's STA. Do not open a file or launch an application."""
import ctypes
from pathlib import Path
import time
import pythoncom
import win32api
import win32gui
import win32process
from win32com.client import GetActiveObject, Dispatch
from worker import Binding, capture
from layout import LayoutBinding

APPS = {
    "WPS 文字": ("Word", "KWPS.Application", "wps.exe"),
    "WPS 表格": ("Excel", "KET.Application", "et.exe"),
    "WPS 演示": ("PowerPoint", "KWPP.Application", "wpp.exe"),
    "Microsoft Word": ("Word", "Word.Application", "winword.exe"),
    "Microsoft Excel": ("Excel", "Excel.Application", "excel.exe"),
    "PowerPoint": ("PowerPoint", "PowerPoint.Application", "powerpnt.exe"),
}

def owner(hwnd):
    pid = win32process.GetWindowThreadProcessId(hwnd)[1]
    handle = win32api.OpenProcess(0x410, False, pid)
    try:
        return pid, Path(win32process.GetModuleFileNameEx(handle, 0)).name.lower()
    finally:
        handle.Close()

def window(app):
    for obj in (app.ActiveWindow, app):
        for name in ("Hwnd", "HWND"):
            try:
                value = getattr(obj, name)
                h = int(value() if callable(value) else value)
                if h and win32gui.IsWindow(h):
                    return h
            except Exception:
                pass
    # WPS presentations can expose a stub HWND method. Match just one native
    # presentation frame and still check the live COM document before writing.
    matches = []
    try:
        title = app.ActivePresentation.Name
        names = {title, Path(title).stem}
        is_wps = Path(app.Path).name.lower() == "office6"
        def visit(hwnd, _):
            if not win32gui.IsWindowVisible(hwnd) or win32gui.GetClassName(hwnd) not in ("PP12FrameClass","PPTFrameClass"):
                return
            caption = win32gui.GetWindowText(hwnd)
            if not any(caption == n or caption.startswith(n+" - ") or caption.startswith(n+" * - ") for n in names):
                return
            exe = owner(hwnd)[1]
            if (is_wps and exe in ("wps.exe","wpp.exe")) or (not is_wps and exe=="powerpnt.exe"):
                matches.append(hwnd)
        win32gui.EnumWindows(visit,None)
    except Exception:
        pass
    if len(matches)==1:
        return matches[0]
    raise ValueError("无法确认唯一的文档窗口")

def matches_app(label, app):
    actual = owner(window(app))[1]
    return actual == APPS[label][2] or (label=="WPS 演示" and actual=="wps.exe" and
        Path(app.Path).name.lower()=="office6" and app.ActivePresentation is not None)

def native_office(exe):
    # Word.Application may point at WPS. Ask the actual Office document window
    # for its native object instead, without simulating a click or changing focus.
    handles = []
    def visit(hwnd, _):
        try:
            if win32gui.IsWindowVisible(hwnd) and owner(hwnd)[1] == exe:
                handles.append(hwnd)
        except Exception:
            pass
    win32gui.EnumWindows(visit, None)
    children = []
    def child(h, _):
        if win32gui.GetClassName(h) in ("_WwG", "EXCEL7", "paneClassDC"):
            children.append(h)
    for h in handles:
        win32gui.EnumChildWindows(h, child, None)
    for h in children:
        ptr = ctypes.c_void_p()
        iid = (ctypes.c_byte*16).from_buffer_copy(bytes(pythoncom.IID_IDispatch))
        if ctypes.windll.oleacc.AccessibleObjectFromWindow(ctypes.c_void_p(h), -16, ctypes.byref(iid), ctypes.byref(ptr)) == 0 and ptr.value:
            try:
                disp = pythoncom.ObjectFromAddress(ptr.value, pythoncom.IID_IDispatch)
                app = Dispatch(disp).Application
                if owner(window(app))[1] == exe:
                    return app
            except Exception:
                pass
            finally:
                table = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
                ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(table[2])(ptr)
    raise ValueError("请先打开对应的 Office 文档")

def connect(label):
    _, prog, exe = APPS[label]
    try:
        app = GetActiveObject(prog)
        if matches_app(label, app):
            return app
    except Exception:
        pass
    if prog.startswith("K"):
        raise ValueError("请先打开对应的 WPS 文档")
    return native_office(exe)

def document(app, kind):
    return getattr(app, {"Word":"ActiveDocument","Excel":"ActiveWorkbook","PowerPoint":"ActivePresentation"}[kind])

class Target:
    def __init__(self, app, label, layout=False):
        kind, _, exe = APPS[label]
        h = window(app)
        self.identity = (h, *owner(h))
        if not matches_app(label, app):
            raise ValueError("应用与窗口不匹配")
        self.kind, self.app, self.label, self.layout = kind, app, label, layout
        doc = document(app, kind)
        self.name = doc.Name
        self.binding = (LayoutBinding if layout else Binding)(kind, app, doc.FullName)
        if doc != self.binding.doc:
            raise ValueError("文档已切换")
        if layout:
            self.binding.continuous = True
            self.summary = str(len(self.binding.items)) + {"Word":" 段","Excel":" 行","PowerPoint":" 个文本框"}[kind]
        elif kind == "Word":
            self.summary = str(len(self.binding.version[0][-1].rstrip("\r"))) + " 字"
        elif kind == "Excel":
            self.summary = self.binding.obj.Address.replace("$", "")
        else:
            if app.ActiveWindow.Selection.Type != 2:
                raise ValueError("请选中整个文本框")
            self.summary = self.binding.obj.Name

    def same(self, other):
        return (other is not None and self.identity == other.identity and self.label == other.label and
                self.layout == other.layout and self.binding.doc == other.binding.doc and
                self.binding.version is not None and self.binding.version == other.binding.version)

    def execute(self, req):
        h = window(self.app)
        if (h, *owner(h)) != self.identity:
            raise ValueError("窗口已切换")
        if self.kind == "PowerPoint" and self.app.ActiveWindow.Selection.Type != 2:
            raise ValueError("请重新选择文本框")
        if document(self.app, self.kind).ReadOnly:
            raise ValueError("文档只读")
        if self.layout and req["op"] == "layout":
            return self.binding.layout(req["args"])
        if not self.layout and self.kind == "Word" and req["op"] == "delete":
            return self.delete()
        if self.layout or req["op"] != "apply":
            raise ValueError("请检查编辑模式")
        return self.binding.apply(req["code"])

    def delete(self):
        b = self.binding
        doc, r, version = capture("Word", self.app)
        if b.doc != doc or b.version != version:
            raise ValueError("选区已变化")
        text = r.Text
        if (not text.rstrip("\r") or "\x07" in text or r.Tables.Count or doc.TrackRevisions or
                r.End >= doc.Content.End or r.Fields.Count or r.InlineShapes.Count):
            raise ValueError("仅可删除普通正文选区，请避开修订、表格、对象及文末标记")
        start, end, length = r.Start, r.End, doc.Content.End
        tail = doc.Range(end, min(end+24, length)).Text
        b.version = None
        r.Delete()
        if doc.Content.End != length-(end-start) or doc.Range(start,min(start+24,doc.Content.End)).Text != tail:
            return {"status":"review","retry":False}
        return {"status":"verified","fields":["Delete"],"verifiedAt":time.time_ns()//1000000}
