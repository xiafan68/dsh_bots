"""Persistent Windows COM worker. Parse a deliberately small Python subset; never exec."""
import ast
import json
import math
import sys
import time


def path_of(node):
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if not isinstance(node, ast.Name) or node.id != "selection" or not parts:
        raise ValueError("Use selection.<property>")
    return ".".join(reversed(parts))


def number(x, lo, hi):
    return type(x) in (int, float) and math.isfinite(x) and lo <= x <= hi


def valid_text(x):
    return isinstance(x, str) and 0 < len(x) <= 2000 and x.isprintable()


# No dynamic attribute traversal, method invocation, formulas or arbitrary code.
FONT = {"Font.Bold": "bold", "Font.Size": "size", "Font.Color": "color"}
FIELDS = {
    "Word": {**FONT, "Text": "text"},
    "Excel": {**FONT, "NumberFormat": "format", "Value2": "cell"},
    "PowerPoint": {"Left": "position", "Top": "position", "Width": "dimension",
                   "Height": "dimension", "TextFrame.TextRange.Text": "text",
                   "TextFrame.TextRange.Font.Size": "size",
                   "TextFrame.TextRange.Font.Bold": "bold"},
}


def parse(app, code):
    if not isinstance(code, str) or not 0 < len(code) <= 4096:
        raise ValueError("Expected a short Python assignment")
    body = ast.parse(code).body
    if not 1 <= len(body) <= 6:
        raise ValueError("Expected 1-6 assignments")
    result = {}
    for instr in body:
        if not isinstance(instr, ast.Assign) or len(instr.targets) != 1:
            raise ValueError("Only simple literal assignments are supported")
        name = path_of(instr.targets[0])
        kind = FIELDS[app].get(name)
        node = instr.value
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant):
            value = ast.literal_eval(node)
        elif isinstance(node, ast.Name) and node.id in ("true", "false"):
            value = node.id == "true"
        elif isinstance(node, ast.Constant):
            value = node.value
        else:
            raise ValueError("Expected a literal")
        ok = (kind == "bold" and (type(value) is bool or type(value) is int and value in (-1, 0, 1))
              or kind == "color" and type(value) is int and 0 <= value <= 0xFFFFFF
              or kind == "size" and number(value, 1, 400)
              or kind == "dimension" and number(value, 1, 4000)
              or kind == "position" and number(value, 0, 4000)
              or kind == "format" and isinstance(value, str) and value in
              ("0", "0.0", "0.00", "0.000", "#,##0", "#,##0.00", "0%", "0.00%", "yyyy-mm-dd")
              or kind == "text" and valid_text(value)
              or kind == "cell" and (number(value, -1e15, 1e15) or
                  valid_text(value) and value.strip() and value.lstrip()[0] not in "=+-@"))
        if not ok or name in result:
            raise ValueError("Invalid or repeated property: " + name)
        result[name] = bool(value) if kind == "bold" else value
    if len(result) > 1 and any(FIELDS[app][n] in ("text", "cell") for n in result):
        raise ValueError("Replace content separately")
    return result


def resolve(obj, path):
    parts = path.split(".")
    for name in parts[:-1]:
        obj = getattr(obj, name)
    return obj, parts[-1]


def read(obj, path):
    parent, name = resolve(obj, path)
    return getattr(parent, name)


def match(val, expected):
    if type(expected) is bool:
        return val in (0, -1, 1) and bool(val) == expected
    if type(expected) in (float, int):
        return type(val) in (float, int) and abs(val - expected) < 0.01
    return val == expected


def capture(kind, app):
    if kind == "Word":
        doc, obj = app.ActiveDocument, app.Selection.Range
        if obj.Start == obj.End or obj.End - obj.Start > 4096 or obj.StoryType != 1:
            raise ValueError("Select up to 4096 characters in the document body")
        key = (doc.FullName, obj.Start, obj.End, obj.Text)
    elif kind == "Excel":
        doc, obj = app.ActiveWorkbook, app.Selection
        if obj.Areas.Count != 1 or obj.CountLarge > 1000:
            raise ValueError("Select one range with up to 1000 cells")
        key = (doc.FullName, obj.Worksheet.Name, obj.Address, obj.Formula)
    else:
        doc, shapes = app.ActivePresentation, app.ActiveWindow.Selection.ShapeRange
        if shapes.Count != 1:
            raise ValueError("Select a single shape")
        obj = shapes.Item(1)
        key = (doc.FullName, obj.Parent.SlideID, obj.Id,
               obj.TextFrame.TextRange.Text if obj.HasTextFrame else None)
    state = {k: read(obj, k) for k in FIELDS[kind]
             if not k.startswith("TextFrame.") or obj.HasTextFrame}
    return doc, obj, (key, state)


class Binding:
    def __init__(self, kind, app, expected):
        self.kind, self.app = kind, app
        self.doc, self.obj, self.version = capture(kind, app)
        if not expected or self.doc.FullName != expected:
            raise ValueError("Unexpected active document")

    def apply(self, code):
        # Report a stale target before model syntax errors. No corrected expression
        # could safely run on a different selection.
        if self.version is None:
            raise ValueError("STALE_SELECTION: bind again")
        doc, target, version = capture(self.kind, self.app)
        if doc != self.doc or version != self.version:
            self.version = None
            raise ValueError("STALE_SELECTION: bind again")
        updates = parse(self.kind, code)
        if "Value2" in updates and (target.CountLarge != 1 or target.HasFormula or target.MergeCells):
            raise ValueError("Select one unmerged cell without a formula")
        if self.kind == "Word" and "Text" in updates and any(c in target.Text for c in "\r\x07"):
            raise ValueError("Do not replace paragraph or table boundaries")
        if self.kind == "PowerPoint":
            w, h = doc.PageSetup.SlideWidth, doc.PageSetup.SlideHeight
            if updates.get("Left", target.Left) + updates.get("Width", target.Width) > w or \
               updates.get("Top", target.Top) + updates.get("Height", target.Height) > h:
                raise ValueError("Shape would be outside slide")
        ops = [(resolve(target, path), value) for path, value in updates.items()]
        if all(match(version[1].get(k), v) for k, v in updates.items()):
            return {"status": "unchanged", "fields": list(updates)}
        self.version = None  # No automatic retry following a partial write or COM error.
        for (parent, key), value in ops:
            if self.kind == "PowerPoint" and type(value) is bool:
                value = -1 if value else 0
            setattr(parent, key, value)
        observed = {k: read(target, k) for k in updates}
        if not all(match(observed[k], v) for k, v in updates.items()):
            raise RuntimeError("Write could not be verified")
        verified = time.time_ns() // 1000000
        # Preserve unmodified preconditions. Do not adopt unrelated concurrent edits
        # as our own. The next command will compare the entire live selection again.
        if all(FIELDS[self.kind][k] not in ("text", "cell") for k in updates):
            self.version = (version[0], {**version[1], **observed})
        result = {"status": "verified", "fields": list(updates), "verifiedAt": verified}
        if self.version is None:
            result["rebind"] = True
        if "Text" in updates:
            result["formatPreserved"] = all(read(target, k) == v for k, v in version[1].items()
                                            if k.startswith("Font."))
        return result


def connect(kind, expected, layout=False):
    from win32com.client import GetActiveObject
    if layout:
        from pathlib import Path
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from layout import LayoutBinding
        return LayoutBinding(kind, GetActiveObject(kind + ".Application"), expected)
    return Binding(kind, GetActiveObject(kind + ".Application"), expected)


def serve(factory=connect, extra=None):
    binding = None
    for line in sys.stdin:
        try:
            req = json.loads(line)
            op = req["op"]
            if op == "bind":
                binding = None
                binding = factory(req["kind"], req["document"], True) if req.get("layout") else factory(req["kind"], req["document"])
                if req.get("layout"):
                    binding.continuous = req.get("continuous") is True
                result = {"status": "bound"}
            elif op == "layout" and binding is not None:
                result = binding.layout(req["args"])
            elif op == "apply" and binding is not None:
                try:
                    result = binding.apply(req["code"])
                except ValueError as exc:
                    if str(exc) not in ("Shape would be outside slide", "STALE_SELECTION: bind again"):
                        raise
                    result = {"status": "blocked", "reason": str(exc), "retry": False,
                              "message": "未执行。请告知用户原因，不要重复尝试。"}
            elif extra:
                result = extra(req, binding)
            else:
                raise ValueError("Not bound")
            print(json.dumps({"result": result}), flush=True)
        except Exception as exc:
            msg = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
            print(json.dumps({"error": msg}), flush=True)


if __name__ == "__main__":
    serve()
