import os
import sys
from pathlib import Path
import win32com.client as win
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "dsh-office"))
from worker import serve
from layout import LayoutBinding
sys.path.insert(0, str(Path(__file__).resolve().parent))
from layout_render import inspect_image

app = doc = None
original = ["季度运营简报", "一、客户增长", "本季新增客户 328 家，续约率为 92%。",
            "二、交付质量", "按期交付 47 个项目，延期 2 个项目。"]
sheet_data = (("Service", "Units", "Revenue"), ("Design", 12, 18000), ("Support", 8, 7200), ("Delivery", 5, 4000))


def setup(kind, expected, layout):
    global app, doc
    app = win.DispatchEx(kind + ".Application")
    if kind != "PowerPoint":
        app.DisplayAlerts = 0
    if kind == "Word":
        doc = app.Documents.Add()
        doc.Content.Text = "\r".join(original+["附注：本段不在排版范围内。"])
        doc.Range(0, doc.Paragraphs(5).Range.End-1).Select()
    elif kind == "Excel":
        doc = app.Workbooks.Add()
        s = doc.ActiveSheet
        s.Range("A1:C4").Value2 = sheet_data
        s.Range("A1:C4").ColumnWidth = 18
        s.Range("A1:C4").RowHeight = 24
        s.Range("C2:C4").NumberFormat = "#,##0.00"
        s.Range("D2").Formula = "=SUM(C2:C4)"
        s.Range("A1:C4").Select()
    else:
        doc = app.Presentations.Add(-1)
        shapes = doc.Slides.Add(1, 12).Shapes
        for i, text in enumerate(["Operations", "Delivery", "Retention", "Q4"]):
            box = shapes.AddTextbox(1, [33,126,98,530][i], 90+i*75, 170, 42)
            box.TextFrame.AutoSize = 0
            box.TextFrame.TextRange.Text = text
        for i in (1,2,3):
            shapes.Item(i).Select(-1 if i == 1 else 0)
    return LayoutBinding(kind, app, doc.FullName)


def audit(req, binding):
    if req['op'] not in ('audit','inspect'):
        raise ValueError("Unexpected request")
    appname = binding.kind
    dest = str(Path(os.environ['OFFICE_BENCH_LOG']).parent / appname)
    final = req['op'] == 'audit'
    render = inspect_image(appname, doc, app, dest) if final else None
    changed = req.get("changed",False)
    if appname == 'Word':
        if final:
            doc.SaveAs2(dest+'.docx', 16)
        pars = [doc.Paragraphs(i).Range for i in range(1,7)]
        ok = ([p.Text.rstrip("\r") for p in pars] == original+["附注：本段不在排版范围内。"]
              and [r.Font.Size for r in pars] == [26 if changed else 22,16,11,16,11,11]
              and [bool(r.Font.Bold) for r in pars] == [True,True,False,True,False,False]
              and all(p.ParagraphFormat.SpaceAfter == 8 for p in pars[:5])
              and pars[0].ParagraphFormat.Alignment == 1
              and all(pars[i].Font.Color == 0x664718 for i in (0,1,3)))
        return {"ok":ok and (not final or render["ok"]), "render":render, "sizes":[p.Font.Size for p in pars]}
    if appname == 'Excel':
        s=doc.Worksheets(1)
        if final:
            doc.SaveAs(dest+'.xlsx', 51)
        colors=[s.Cells(i,2).Interior.Color for i in range(1,5)]
        ok = (s.Range("A1:C4").Value2 == sheet_data and colors == [0x383020 if changed else 0x664718,0xf8f3ea,0xffffff,0xf8f3ea]
              and s.Range("C2:C4").NumberFormat == "#,##0.00" and s.Range("D2").Formula == "=SUM(C2:C4)"
              and bool(s.Range("A1:C1").Font.Bold) and s.Range("A1:C1").Font.Color == 0xffffff)
        return {"ok":ok and (not final or render["ok"]), "render":render, "colors":colors}
    slide = doc.Slides(1)
    shapes = [slide.Shapes.Item(i) for i in range(1,5)]
    xy=[[round(s.Left),round(s.Top)] for s in shapes]
    gap = 30 if changed else 18
    ok = (xy == [[72,60],[72,102+gap],[72,144+2*gap],[530,315]]
          and all((round(s.Width), round(s.Height)) == (170,42) for s in shapes)
          and [s.TextFrame.TextRange.Text for s in shapes] == ["Operations","Delivery","Retention","Q4"])
    return {"ok":ok and (not final or render["ok"]), "render":render, "xy":xy}


try:
    serve(setup, audit)
finally:
    if doc is not None:
        doc.Saved=True
        doc.Close()
    if app is not None and not getattr(app, {"Word":"Documents","Excel":"Workbooks","PowerPoint":"Presentations"}[app.Name.split()[-1]]).Count:
        app.Quit()
