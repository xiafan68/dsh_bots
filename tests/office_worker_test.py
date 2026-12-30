import sys
from pathlib import Path
import unittest
from types import SimpleNamespace as Obj

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins" / "dsh-office"))
from worker import Binding, parse
from layout import build, color, check_layout, LayoutBinding


class LayoutSessionTest(unittest.TestCase):
    def setUp(self):
        self.items = [Obj(Start=i*4, End=i*4+4, Text="abc\r",
                          Font=Obj(Size=11, Color=0, Bold=0),
                          ParagraphFormat=Obj(SpaceAfter=0, Alignment=0, KeepWithNext=0)) for i in range(3)]
        class Paragraphs:
            Count = 3
            def __call__(_,i):
                return Obj(Range=self.items[i-1])
        selected = Obj(Start=0,End=11,StoryType=1,Tables=Obj(Count=0),Paragraphs=Paragraphs())
        self.doc = Obj(FullName="report",Range=lambda a,b:Obj(Information=lambda code:1))
        self.app = Obj(ActiveDocument=self.doc, Selection=Obj(Range=selected))
        self.binding = LayoutBinding("Word",self.app,"report")

    def test_continuation_requires_opt_in(self):
        self.assertTrue(self.binding.layout({})["rebind"])
        self.assertEqual(self.binding.layout({"titleSize":20})["status"],"blocked")

    def test_preview_never_becomes_the_next_baseline(self):
        b=self.binding
        b.continuous=True
        self.assertFalse(b.layout({"headings":[2],"spaceAfter":9})["rebind"])
        self.assertEqual(b.layout({"preview":True,"spaceAfter":24})["status"],"preview")
        with self.assertRaises(ValueError):
            b.layout({"bodySize":999})
        self.assertEqual(b.layout({"titleSize":27})["written"],1)
        self.assertEqual([r.Font.Size for r in self.items],[27,16,11])
        self.assertTrue(all(r.ParagraphFormat.SpaceAfter==9 for r in self.items))
        self.items[1].Font.Bold=0
        self.assertEqual(b.layout({"bodySize":13})["status"],"blocked")
        self.items[1].Font.Bold=-1
        self.assertEqual(b.layout({"bodySize":13})["status"],"blocked")
        self.assertEqual(self.items[-1].Font.Size,11)

    def test_inspection_failure_disables_continuation(self):
        self.binding.continuous=True
        self.doc.Range=None
        result=self.binding.layout({"titleSize":24})
        self.assertEqual(result["status"],"review")
        self.assertTrue(result["rebind"])
        self.assertEqual(self.binding.layout({"titleSize":23})["status"],"blocked")

    def test_external_content_change_after_write_is_not_adopted(self):
        self.binding.continuous=True
        self.binding.layout({"titleSize":24})
        self.items[1].Text="xyz\r"
        self.assertEqual(self.binding.layout({"titleSize":23})["status"],"blocked")
        self.assertEqual(self.items[0].Font.Size,24)


class WorkerTest(unittest.TestCase):
    def test_visual_diagnostics(self):
        doc = Obj(Range=lambda a,b:Obj(Information=lambda code:1 if a<10 else 2))
        word = check_layout("Word", doc, [Obj(Start=0,End=10),Obj(Start=10,End=19)], {})
        self.assertEqual(word["issues"], [["orphan_heading",1]])
        self.assertEqual(word["selectionPages"], 2)
        row = Obj(Columns=Obj(Count=2),Cells=lambda _,col:Obj(Text="###",Value2=123 if col==1 else "###"))
        self.assertEqual(check_layout("Excel",None,[row],{})["issues"], [["display_hashes",1,1]])
        text = Obj(BoundLeft=1,BoundTop=1,BoundWidth=90,BoundHeight=35)
        frame = Obj(TextRange=text,MarginLeft=1,MarginRight=1,MarginTop=1,MarginBottom=1)
        box = Obj(Left=0,Top=0,Width=100,Height=30,TextFrame=frame)
        self.assertFalse(check_layout("PowerPoint",None,[box],{})["ok"])
        box.Height=40
        self.assertTrue(check_layout("PowerPoint",None,[box],{})["ok"])
        with self.assertRaisesRegex(ValueError,"dark"):
            build("Word",None,[None,None],{"accent":"#ffffff"})

    def test_layout_preflights_contrast_and_all_targets(self):
        self.assertEqual(color("#184766"), 0x664718)
        with self.assertRaises(ValueError):
            build("Excel", None, [None, None], {"accent": "#ffffee"})
        with self.assertRaises(ValueError):
            build("Word", None, [None, None], {"headings": [3]})
        slide = Obj(Shapes=Obj(Count=0))
        shapes = [Obj(Id=i, Parent=slide, Width=100, Height=55) for i in (1, 2)]
        doc = Obj(PageSetup=Obj(SlideWidth=700, SlideHeight=150))
        with self.assertRaisesRegex(ValueError, "outside"):
            build("PowerPoint", doc, shapes, {"top":60})
        self.assertFalse(hasattr(shapes[0], "Top"))
        slide.Shapes = Obj(Count=1, Item=lambda i: Obj(Id=3, Left=35, Top=10, Width=90, Height=120, Visible=True))
        with self.assertRaisesRegex(ValueError, "overlap"):
            build("PowerPoint", doc, shapes, {"top":10})
    def setUp(self):
        self.font = Obj(Bold=0, Size=11, Color=0)
        self.target = Obj(Start=0, End=4, Text="Test", StoryType=1, Font=self.font)
        self.app = Obj(ActiveDocument=Obj(FullName="doc"), Selection=Obj(Range=self.target))
        self.bind = Binding("Word", self.app, "doc")

    def test_shape_and_injection(self):
        for code in ["import os", "selection.Application.Quit()", "selection.Font.Bold = f()",
                     "selection.Font.Bold = 1+2", "selection.Font.Bold = selection.Font.Bold",
                     "selection.__dict__ = 1", "selection.Font.Size = 1e400", "selection.Font.Size = True",
                     "selection.Font.Color = -1", "selection.Text = 'hi';selection.Font.Bold=True",
                     "selection.Font.Size = 14;selection.Font.Size = 12", "selection.Font.X = True"]:
            with self.subTest(code=code), self.assertRaises(ValueError):
                parse("Word", code)
        for value in ("=foo()", " @SUM(A1)", "+1", "-xyz", "\t=evil()"):
            with self.assertRaises(ValueError):
                parse("Excel", "selection.Value2 = " + repr(value))

    def test_partial_invalid(self):
        with self.assertRaises(ValueError):
            self.bind.apply("selection.Font.Size = 18; selection.Font.Color = 'red'")
        self.assertEqual(self.font.Size, 11)

    def test_repeat_and_stale(self):
        self.assertEqual(self.bind.apply("selection.Font.Bold = true")["status"], "verified")
        self.assertEqual(self.bind.apply("selection.Font.Bold = True")["status"], "unchanged")
        self.assertEqual(self.bind.apply("selection.Font.Size = 18")["status"], "verified")
        self.target.Text = "Next"
        with self.assertRaisesRegex(ValueError, "STALE"):
            self.bind.apply("selection.Font.Color = 255")
        self.assertEqual(self.font.Color, 0)

    def test_replace_invalidates_range(self):
        result = self.bind.apply("selection.Text = 'updated'")
        self.assertTrue(result["rebind"])
        with self.assertRaisesRegex(ValueError, "STALE"):
            self.bind.apply("selection.Font.Bold = True")

    def test_external_format_and_document(self):
        self.font.Size = 22
        with self.assertRaisesRegex(ValueError, "STALE"):
            self.bind.apply("selection.Font.Color = 255")
        with self.assertRaisesRegex(ValueError, "Unexpected"):
            Binding("Word", self.app, "wrong document")

    def test_target_change_takes_priority_over_syntax_repair(self):
        self.target.Start = 2
        with self.assertRaisesRegex(ValueError, "STALE"):
            self.bind.apply("print(selection)")
        self.target.Start = 0
        with self.assertRaisesRegex(ValueError, "STALE"):
            self.bind.apply("selection.Font.Size = 12")

    def test_ppt_atomic_validation(self):
        shape = Obj(Id=7, Parent=Obj(SlideID=3), Left=10, Top=10, Width=120, Height=40, HasTextFrame=False)
        app = Obj(ActivePresentation=Obj(FullName="slides", PageSetup=Obj(SlideWidth=800, SlideHeight=500)),
                  ActiveWindow=Obj(Selection=Obj(ShapeRange=Obj(Count=1, Item=lambda i: shape))))
        binding = Binding("PowerPoint", app, "slides")
        with self.assertRaises(ValueError):
            binding.apply("selection.Top = 120; selection.Left = 760")
        self.assertEqual(shape.Top, 10)


if __name__ == "__main__":
    unittest.main()
