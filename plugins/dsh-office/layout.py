"""Batch layout for one explicitly bound selection. No document-wide implicit fallback."""
import math
import time


def integer(value, lo, hi):
    if type(value) is not int or not lo <= value <= hi:
        raise ValueError("Invalid layout size or index")
    return value


def color(value):
    import re
    if not isinstance(value, str) or not re.fullmatch("#[0-9A-Fa-f]{6}", value):
        raise ValueError("Expected #RRGGBB")
    return int.from_bytes(bytes.fromhex(value[1:]), "little")


def snapshot(kind, app):
    if kind == "Word":
        doc, r = app.ActiveDocument, app.Selection.Range
        if r.StoryType != 1 or r.Tables.Count or not 2 <= r.Paragraphs.Count <= 80:
            raise ValueError("Select 2-80 complete body paragraphs without tables")
        items = [r.Paragraphs(i).Range for i in range(1, r.Paragraphs.Count + 1)]
        if r.Start != items[0].Start or r.End < items[-1].End - 1:
            raise ValueError("Select complete paragraphs")
        state = [(x.Start, x.Text, x.Font.Size, x.Font.Color, x.Font.Bold,
                  x.ParagraphFormat.SpaceAfter, x.ParagraphFormat.Alignment,
                  x.ParagraphFormat.KeepWithNext) for x in items]
        key = (doc.FullName, state)
    elif kind == "Excel":
        doc, r = app.ActiveWorkbook, app.Selection
        if r.Areas.Count != 1 or not 2 <= r.Rows.Count <= 100 or r.CountLarge > 1000 or r.MergeCells != False:
            raise ValueError("Select one unmerged range including a header and at least one data row")
        items = [r.Rows(i) for i in range(1, r.Rows.Count + 1)]
        key = (doc.FullName, r.Worksheet.Name, r.Address, r.Formula,
               [(x.Interior.Color, x.Font.Bold, x.Font.Color, x.HorizontalAlignment) for x in items])
    else:
        doc, r = app.ActivePresentation, app.ActiveWindow.Selection.ShapeRange
        if not 2 <= r.Count <= 20:
            raise ValueError("Select 2-20 unrotated text boxes")
        items = sorted([r.Item(i) for i in range(1, r.Count+1)], key=lambda x: (x.Top, x.Left, x.Id))
        if any(x.Rotation or x.Type != 17 for x in items):
            raise ValueError("Only unrotated text boxes are supported")
        key = (doc.FullName, items[0].Parent.SlideID,
               [(x.Id, x.Left, x.Top, x.Width, x.Height, x.TextFrame.TextRange.Text) for x in items])
    return doc, items, key


def build(kind, doc, items, args):
    if not isinstance(args, dict):
        raise ValueError("Expected layout options")
    changes = []
    def change(obj, **props):
        for name, value in props.items():
            changes.append((obj, name, value))
    n = len(items)
    if kind == "Word":
        if set(args) - {"titleSize", "bodySize", "headingSize", "headings", "spaceAfter", "accent"}:
            raise ValueError("Unknown Word option")
        headings = args.get("headings", [])
        if not isinstance(headings, list):
            raise ValueError("Expected paragraph numbers")
        headings = {integer(i, 2, n) for i in headings}
        title = integer(args.get("titleSize", 22), 12, 54)
        heading = integer(args.get("headingSize", 16), 10, 36)
        body = integer(args.get("bodySize", 11), 8, 24)
        gap = integer(args.get("spaceAfter", 6), 0, 36)
        accent = color(args.get("accent", "#184766"))
        if contrast(accent) > 0.183:
            raise ValueError("Use a dark heading color for a white page")
        for i, r in enumerate(items, 1):
            major = i == 1 or i in headings
            change(r.Font, Size=title if i == 1 else heading if major else body,
                   Bold=-1 if major else 0, Color=accent if major else 0)
            change(r.ParagraphFormat, Alignment=1 if i == 1 else 0, SpaceAfter=gap,
                   KeepWithNext=-1 if major and i < n else 0)
    elif kind == "Excel":
        if set(args) - {"accent", "stripe"}:
            raise ValueError("Unknown Excel option")
        accent, stripe = color(args.get("accent", "#184766")), color(args.get("stripe", "#EAF3F8"))
        if contrast(accent) > 0.183 or contrast(stripe) < 0.18:
            raise ValueError("Use a dark header and light stripes for text contrast")
        for i, row in enumerate(items):
            change(row.Interior, Color=accent if not i else stripe if i % 2 else 0xFFFFFF)
            change(row.Font, Bold=not i, Color=0 if i else 0xFFFFFF)
        change(items[0], HorizontalAlignment=-4108)
    else:
        if set(args) - {"left", "top", "gap"}:
            raise ValueError("Unknown PowerPoint option")
        left = integer(args.get("left", 48), 0, 4000)
        y = integer(args.get("top", 48), 0, 4000)
        gap = integer(args.get("gap", 16), 0, 400)
        w, h = doc.PageSetup.SlideWidth, doc.PageSetup.SlideHeight
        selected = {x.Id for x in items}
        slide = items[0].Parent
        others = [slide.Shapes.Item(i) for i in range(1, slide.Shapes.Count + 1)]
        for x in items:
            if left + x.Width > w or y + x.Height > h:
                raise ValueError("Shape would be outside slide")
            for o in others:
                if (o.Id not in selected and o.Visible and left < o.Left+o.Width and o.Left < left+x.Width
                        and y < o.Top+o.Height and o.Top < y+x.Height):
                    raise ValueError("Layout would overlap an unselected shape")
            change(x, Left=left, Top=y)
            y += x.Height + gap
    return changes


def contrast(bgr):
    def linear(c):
        v = c / 255
        return v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4
    return sum(a * linear((bgr >> shift) & 255) for a, shift in [(0.2126, 0), (0.7152, 8), (0.0722, 16)])


def check_layout(kind, doc, items, args):
    """Use the application's layout metrics. Never rewrite content during inspection."""
    issues = []
    metrics = {}
    if kind == "Word":
        # wdActiveEndPageNumber uses physical pages even for restarted numbering.
        def page(pos):
            return doc.Range(pos, pos).Information(3)
        first, last = page(items[0].Start), page(items[-1].End - 1)
        if first < 1 or last < first:
            raise ValueError("Page numbers unavailable")
        metrics["selectionPages"] = last - first + 1
        for i in sorted({1, *args.get("headings", [])}):
            heading = items[i-1]
            end = page(heading.End - 1)
            if page(heading.Start) != end:
                issues.append(["split_heading", i])
            if i < len(items) and page(items[i].Start) != end:
                issues.append(["orphan_heading", i])
    elif kind == "Excel":
        count = 0
        for row_idx, row in enumerate(items, 1):
            for col_idx in range(1, row.Columns.Count + 1):
                cell = row.Cells(1, col_idx)
                displayed = str(cell.Text).strip()
                if displayed and not displayed.strip("#") and not isinstance(cell.Value2, str):
                    issues.append(["display_hashes", row_idx, col_idx])
                count += 1
        metrics["cellsChecked"] = count
    else:
        for i, shape in enumerate(items, 1):
            frame = shape.TextFrame
            text = frame.TextRange
            if (text.BoundWidth > shape.Width - frame.MarginLeft - frame.MarginRight + 1
                    or text.BoundHeight > shape.Height - frame.MarginTop - frame.MarginBottom + 1
                    or text.BoundLeft < shape.Left - 1 or text.BoundTop < shape.Top - 1
                    or text.BoundLeft + text.BoundWidth > shape.Left + shape.Width + 1
                    or text.BoundTop + text.BoundHeight > shape.Top + shape.Height + 1):
                issues.append(["text_overflow", i])
        metrics["boxesChecked"] = len(items)
    return {**metrics, "ok":not issues, "issueCount":len(issues), "issues":issues[:10]}


def unchanged_content(kind, previous, current):
    # Ignore only fields controlled by build(). Never adopt another selection.
    if kind == "Word":
        return previous[0] == current[0] and [r[:2] for r in previous[1]] == [r[:2] for r in current[1]]
    if kind == "Excel":
        return previous[:-1] == current[:-1] and [r[3] for r in previous[-1][1:]] == [r[3] for r in current[-1][1:]]
    return previous[:2] == current[:2] and [(r[0],r[3:]) for r in previous[2]] == [(r[0],r[3:]) for r in current[2]]


class LayoutBinding:
    def __init__(self, kind, app, expected):
        self.app, self.kind = app, kind
        self.continuous, self.applied = False, None
        self.doc, self.items, self.version = snapshot(kind, app)
        if not expected or self.doc.FullName != expected:
            raise ValueError("Unexpected active document")

    def layout(self, args):
        try:
            doc, items, key = snapshot(self.kind, self.app)
        except Exception:
            self.version = None
            raise
        if doc != self.doc or self.version != key:
            self.version = None
            return {"status": "blocked", "reason": "STALE_SELECTION", "retry": False}
        preview = args.get("preview", False)
        if type(preview) is not bool:
            raise ValueError("preview must be boolean")
        options = {**(self.applied or {}), **{k:v for k,v in args.items() if k != "preview"}}
        changes = build(self.kind, doc, items, options)
        if preview and self.applied is None:
            return {"status":"preview", "objects":len(items), "properties":len(changes), "options":options}
        before = [(obj, field, getattr(obj, field)) for obj, field, _ in changes]
        if self.applied is not None:
            delta = [(old, new) for old, new in zip(before, changes) if old[2] != new[2]]
            before = [old for old, _ in delta]
            writes = [new for _, new in delta]
        else:
            writes = changes
        if preview:
            return {"status":"preview", "objects":len(items), "properties":len(writes), "options":options}
        # Never retarget a batch if the user navigated away while computing the plan.
        self.version = None
        current, _, check = snapshot(self.kind, self.app)
        if current != doc or key != check:
            return {"status": "blocked", "reason": "STALE_SELECTION", "retry": False}
        written = 0
        next_version = None
        try:
            for obj, field, value in writes:
                setattr(obj, field, value)
                written += 1
            if self.continuous:
                current, _, after = snapshot(self.kind, self.app)
                if current == doc and unchanged_content(self.kind, key, after):
                    next_version = after
            for obj, field, value in changes:
                if not math.isclose(float(getattr(obj, field)), float(value), abs_tol=.03):
                    raise RuntimeError("Layout readback failed")
        except Exception:
            # Only restore scalar values which still match our write. Mixed values
            # cannot safely be reconstructed. Never claim a transactional rollback.
            for i in reversed(range(written)):
                obj, field, old = before[i]
                try:
                    if old not in (None, 9999999, -9999999) and getattr(obj, field) == writes[i][2]:
                        setattr(obj, field, old)
                except Exception:
                    pass
            raise ValueError("Partial layout possible. Verify and rebind before continuing.")
        applied_at = time.time_ns()//1000000
        try:
            visual = check_layout(self.kind, doc, items, options)
        except Exception:
            visual = {"ok":False, "issues":[["inspection_unavailable"]]}
        if self.continuous and next_version is None:
            visual = {"ok":False,"issues":[["selection_changed"]]}
        if visual["ok"] and next_version is not None:
            self.version, self.applied = next_version, options
        return {"status": "verified" if visual["ok"] else "review", "objects": len(items),
                "written":written, "options":options,
                "appliedAt":applied_at, "verifiedAt":time.time_ns()//1000000, "visual":visual,
                "retry":False, "rebind":self.version is None}
