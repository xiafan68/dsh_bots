"""Raster checks for synthetic fixtures only. Never capture the desktop."""
import ctypes
import io
import time

import win32gui
import win32ui
from PIL import Image


def word(doc):
    bits = doc.ActiveWindow.Panes(1).Pages(1).EnhMetaFileBits
    image = Image.open(io.BytesIO(bytes(bits)))
    image.load(dpi=120)
    image.thumbnail((720, 900))
    return image.convert("RGB")


def window_image(hwnd):
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    size = (right-left, bottom-top)
    dc = win32gui.GetWindowDC(hwnd)
    orig = win32ui.CreateDCFromHandle(dc)
    mem = orig.CreateCompatibleDC()
    bitmap = win32ui.CreateBitmap()
    try:
        bitmap.CreateCompatibleBitmap(orig, *size)
        mem.SelectObject(bitmap)
        if not ctypes.windll.user32.PrintWindow(hwnd, mem.GetSafeHdc(), 2):
            raise ValueError("Excel render failed")
        return Image.frombytes("RGB", size, bitmap.GetBitmapBits(True), "raw", "BGRX")
    finally:
        mem.DeleteDC()
        orig.DeleteDC()
        win32gui.ReleaseDC(hwnd, dc)
        win32gui.DeleteObject(bitmap.GetHandle())


def excel(app):
    # Capture only this test instance, retain only the four synthetic rows.
    app.Visible = True
    app.ActiveWindow.Zoom = 110
    app.ActiveSheet.Range("G9").Select()
    for _ in range(5):
        time.sleep(.25)
        im = window_image(app.Hwnd)
        px = im.load()
        # Locate the header by its fill, independent of Office's DPI and ribbon state.
        lines = []
        for y in range(im.height):
            xs = [x for x in range(0, im.width, 3) if px[x,y] == (24,71,102)]
            if len(xs) > 60:
                lines.append((y, min(xs), max(xs)))
        if not lines:
            continue
        top = lines[0][0]
        height = lines[-1][0] - top + 1
        left = min(x for _, x, _ in lines)
        right = max(x for _, _, x in lines)
        if 15 <= height <= 100 and top+height*4 <= im.height:
            return im.crop((left, top, right+1, top+height*4))
    raise ValueError("Could not locate the Excel fixture header")


def inspect_image(kind, doc, app, dest):
    if kind == "PowerPoint":
        doc.Slides(1).Export(dest+'.png', 'PNG', 960, 540)
        image = Image.open(dest+'.png').convert("RGB")
    else:
        image = word(doc) if kind == "Word" else excel(app)
        image.save(dest+'.png')
    w,h = image.size
    if kind == "Excel":
        rows = [image.crop((0, i*h//4, w, (i+1)*h//4)) for i in range(4)]
        fills = [(24,71,102), (234,243,248), (255,255,255), (234,243,248)]
        ok = all(row.getpixel((8, row.height//2)) == fill or
                 sum(n for n, c in row.getcolors(row.width*row.height) if c == fill) > w*h*.15
                 for row,fill in zip(rows,fills))
        ok = ok and all(len(row.getcolors(row.width*row.height)) > 8 for row in rows)
    else:
        # Count separated lines of visible ink and check the right/bottom edge.
        gray = image.convert("L")
        rows = [gray.crop((0,y,w,y+1)).getextrema()[0] < 160 for y in range(h)]
        lines = sum(on and not prev for prev,on in zip([False]+rows, rows))
        ok = lines >= (6 if kind == "Word" else 4) and not rows[-1] and gray.crop((w-1,0,w,h)).getextrema()[0] > 160
    return {"ok":ok, "pixels":[w,h]}
