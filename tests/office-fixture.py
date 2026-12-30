"""Own temporary documents only. The audit reads through document objects, not tool receipts."""
import sys
from pathlib import Path
import win32com.client as win

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "dsh-office"))
from worker import Binding, serve

app = doc = None
kind = None


def setup(target, _):
    global app, doc, kind
    kind = target
    app = win.DispatchEx(target + ".Application")
    if kind == "Word":
        doc = app.Documents.Add()
        doc.Content.Text = "Q4 Report\rKeep this paragraph."
        doc.Range(0, 9).Select()
    elif kind == "Excel":
        doc = app.Workbooks.Add()
        sheet = doc.ActiveSheet
        sheet.Range("A1:B3").Value2 = ((12.345, 987), (45.678, 653), (100.213, 5))
        sheet.Range("A1:A3").Select()
    else:
        doc = app.Presentations.Add(-1)
        shapes = doc.Slides.Add(1, 12).Shapes
        box = shapes.AddTextbox(1, 20, 30, 300, 60)
        # A font change must not resize the shape and invalidate the bounds probe.
        box.TextFrame.AutoSize = 0
        box.TextFrame.TextRange.Text = "Sales"
        shapes.AddTextbox(1, 20, 260, 200, 80).TextFrame.TextRange.Text = "Keep"
        box.Select()
    return Binding(kind, app, doc.FullName)


def audit(req, binding):
    if req["op"] == "switch" and kind == "Excel":
        doc.ActiveSheet.Range("B1:B3").Select()
        return {"selected": "B1:B3"}
    if req["op"] != "audit":
        raise ValueError("Invalid operation")
    if kind == "Word":
        title = doc.Paragraphs(1).Range
        font = doc.Range(0, title.End - 1).Font
        other = doc.Paragraphs(2).Range
        return dict(title=title.Text.rstrip("\r"), bold=bool(font.Bold), size=font.Size, color=font.Color,
                    other=[other.Text, other.Font.Bold, other.Font.Size, other.Font.Color])
    if kind == "Excel":
        s = doc.Worksheets(1)
        return dict(values=s.Range("A1:B3").Value2, formats=[s.Cells(i, 1).NumberFormat for i in range(1, 4)],
                    bold=[bool(s.Cells(i, 1).Font.Bold) for i in range(1, 4)],
                    other=[s.Range("B1:B3").NumberFormat, s.Range("B1:B3").Font.Bold])
    shapes = doc.Slides(1).Shapes
    obj, other = shapes.Item(1), shapes.Item(2)
    return dict(left=obj.Left, top=obj.Top, text=obj.TextFrame.TextRange.Text,
                size=obj.TextFrame.TextRange.Font.Size, bold=bool(obj.TextFrame.TextRange.Font.Bold),
                other=[other.Left, other.Top, other.TextFrame.TextRange.Text])


try:
    serve(setup, audit)
finally:
    if doc is not None:
        doc.Saved = True
        doc.Close()
    if app is not None:
        group = {"Word": "Documents", "Excel": "Workbooks", "PowerPoint": "Presentations"}[kind]
        if not getattr(app, group).Count:
            app.Quit()
