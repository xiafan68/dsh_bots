"""Exercise actual palette events against new, unsaved documents only."""
import json, sys, os, time, traceback, uuid
from pathlib import Path
from win32com.client import DispatchEx

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"plugins/dsh-office"))
from float_ui import Palette, main
from float_selection import APPS, connect, owner, window
folder=Path(os.environ["DSH_OFFICE_FLOAT_HOME"])
def log(**data):
    with (folder/'events.jsonl').open('a',encoding='utf8') as f:
        f.write(json.dumps(data,ensure_ascii=False)+'\n')

from PySide6.QtCore import QTimer,Qt
from PySide6.QtTest import QTest

def shot(widget,name):
    widget.grab().save(str(folder/(name+'.png')))

ORIGINAL='运营周报\r待删内容\r保留这一段。'
prompts=['把选中的文字加粗。','再改成纯红色，保持加粗。','刚刚改成了什么颜色？只回答，不修改。','删除我现在选中的这行文字。','把这次选中的内容改为18磅。']
class Check(Palette):
    def __init__(self,root):
        super().__init__(root)
        self.doc=self.fixture=None
        self.index=-1
        sys.excepthook=self.failed
        QTimer.singleShot(125000,self.timeout)
        log(start=True)

    def failed(self,*err):
        log(failed=True,error=''.join(traceback.format_exception(*err))[-750:])
        self.cleanup()
        self.close()

    def cleanup(self):
        if self.doc is not None:
            doc=self.doc
            self.doc=None
            doc.Close(0)
        if self.fixture and self.index==1 and not self.fixture.Documents.Count:
            self.fixture.Quit(0)
        self.fixture=None
        self.app=self.last_doc=self.current=None

    def timeout(self):
        log(timeout=True)
        self.cleanup()
        self.close()

    def setup(self):
        self.cleanup()
        self.index+=1
        if self.index==2:
            log(done=True)
            self.close()
            return
        self.step=0
        self.select_app([0,3][self.index])
        self.reset()
        label=self.label
        if self.index==0:
            try:self.fixture=connect(label)
            except Exception:self.fixture=DispatchEx('KWPS.Application')
        else:
            self.fixture=DispatchEx('Word.Application')
        a=self.fixture
        a.Visible=True
        self.doc=a.Documents.Add()
        d=self.doc
        assert not d.Path and not d.Content.Text.strip()
        d.Content.Text=ORIGINAL
        d.Range(0,4).Select()
        log(app=label,exe=owner(window(a))[1])
        QTimer.singleShot(800,self.next)

    def next(self):
        d=self.doc
        if self.step==3:d.Range(5,10).Select()
        if self.step==4:d.Range(0,4).Select()
        self.probe()
        if not self.current or self.current.binding.doc!=d:
            raise RuntimeError("Test document not selected: "+self.target)
        self.activate()
        self.entry.setText(prompts[self.step])
        QTimer.singleShot(120,self.press)

    def press(self):
        if self.step==0:
            shot(self,'ready'+str(self.index))
            self.fold()
            shot(self,'folded')
            self.fold()
        assert self.current.binding.doc==self.doc or self.owns_slide()
        self.start=time.monotonic()
        self.applied=None
        QTest.keyClick(self.entry,Qt.Key.Key_Return)
        if not self.busy:raise RuntimeError("Enter did not submit")
        if self.step==4:self.doc.Range(5,7).Select()

    def receive(self,req):
        super().receive(req)
        if req["event"]=="ready":
            QTimer.singleShot(250,self.setup)
        if req["event"]=="tool":
            self.applied=round((time.monotonic()-self.start)*1000)
        if req["event"]=="done":
            d=self.doc
            text=d.Content.Text.rstrip('\r')
            r=d.Range(0,4)
            expected=ORIGINAL if self.step<3 else ORIGINAL.replace('待删内容\r','')
            ok=text==expected and bool(r.Font.Bold) and (self.step==0 or r.Font.Color==255)
            if self.step in (0,1,3):ok=ok and req["receipt"]=='verified' and req["ok"]
            if self.step==2:ok=ok and req["receipt"] is None and '红' in req["text"]
            if self.step==4:ok=ok and req["receipt"]=='blocked' and r.Font.Size!=18 and d.Range(5,7).Font.Size!=18
            log(app=self.label,step=self.step+1,ok=ok,ms=self.applied,total=round((time.monotonic()-self.start)*1000),
                receipt=req["receipt"],reply=req["text"][:110])
            self.step+=1
            QTimer.singleShot(400,self.setup if self.step==len(prompts) else self.next)

class OtherApps(Check):
    def __init__(self,root):
        super().__init__(root)
        self.queue=[int(i) for i in os.environ["DSH_FLOAT_TEST_APPS"].split(',')]
    def cleanup(self):
        if self.doc is not None:
            doc=self.doc
            self.doc=None
            if self.kind=="Excel":doc.Close(False)
            else:
                doc.Saved=True
                doc.Close()
        if self.fixture is not None and self.index_app>=3:
            group=self.fixture.Workbooks if self.kind=="Excel" else self.fixture.Presentations
            if not group.Count:self.fixture.Quit()
        self.fixture=self.app=self.last_doc=self.current=None
    def setup(self):
        self.cleanup()
        if not self.queue:
            log(done=True)
            self.close()
            return
        self.index=self.queue.pop(0)
        self.step=0
        self.select_app(self.index)
        self.reset()
        label=self.label
        self.kind,prog,exe=APPS[label]
        log(opening=label)
        if prog.startswith("K"):
            try:a=connect(label)
            except Exception:a=DispatchEx(prog)
        else:a=DispatchEx(prog)
        self.fixture=a
        a.Visible=True
        if self.kind=="Excel":
            self.doc=d=a.Workbooks.Add()
            assert not d.Path
            s=d.ActiveSheet
            s.Range("A1:B3").Value2=(("项目","金额"),("运营",24.35),("研究",16.50))
            s.Range("B2:B3").Select()
            self.requests=["选区显示两位小数，不加千分位，不要改变原值。","保持格式，给刚才选中的单元格加粗。"]
        else:
            self.doc=d=a.Presentations.Add(-1)
            assert not d.Path
            boxes=d.Slides.Add(1,12).Shapes
            self.box1=boxes.AddTextbox(1,32,50,220,64)
            self.box1.TextFrame.AutoSize=0
            self.marker="运营周报 "+uuid.uuid4().hex[:12]
            self.box1.TextFrame.TextRange.Text=self.marker
            self.box1.Select()
            self.requests=["把选中的文本框左边缘移到距左侧 100 磅处。","刚才这个框里的字加粗并设成 22 磅。"]
        log(app=label,exe=owner(window(a))[1])
        self.probes=0
        QTimer.singleShot(1100,self.next)
    def owns_slide(self):
        # ActivePresentation can use a different COM proxy from Presentations.Add.
        return (self.kind=="PowerPoint" and self.current.identity[0]==window(self.fixture) and
                self.doc.FullName==self.current.binding.doc.FullName and self.current.binding.obj.Id==self.box1.Id
                and self.current.binding.obj.TextFrame.TextRange.Text==self.marker)
    def next(self):
        self.probe()
        if not self.current or not (self.current.binding.doc==self.doc or self.owns_slide()):
            if self.probes<4:
                self.probes+=1
                QTimer.singleShot(750,self.next)
                return
            raise RuntimeError("Wrong target: "+self.target)
        self.activate()
        self.entry.setText(self.requests[self.step])
        QTimer.singleShot(140,self.press)
    def receive(self,req):
        Palette.receive(self,req)
        if req["event"]=="ready":QTimer.singleShot(200,self.setup)
        if req["event"]=="tool":self.applied=round((time.monotonic()-self.start)*1000)
        if req["event"]!="done":return
        ok=req["ok"] and req["receipt"]=="verified"
        if self.kind=="Excel":
            r=self.doc.ActiveSheet.Range("B2:B3")
            ok=ok and r.NumberFormat=="0.00" and r.Value2==((24.35,),(16.5,)) and (self.step==0 or bool(r.Font.Bold))
        else:
            r=self.box1.TextFrame.TextRange
            ok=ok and self.box1.Left==100 and r.Text==self.marker and (self.step==0 or (r.Font.Bold and r.Font.Size==22))
        log(app=self.label,step=self.step+1,ok=bool(ok),ms=self.applied,reply=req["text"][:110])
        self.step+=1
        QTimer.singleShot(350,self.setup if self.step==2 else self.next)

class Flow(Check):
    requests=["把选中文字改成 14 磅。","把选中文字改成 39 磅。","把选中文字改为 29 磅。",
              "把三个完整段落排成简报，大标题 24 磅，正文 12 磅，标题用 #184766。",
              "只把大标题调为 26 磅，其他设置保持不变。"]
    def next(self):
        if self.step==3:
            self.mode.trigger()
            self.doc.Range(0,self.doc.Content.End-1).Select()
        self.probe()
        if not self.current or self.current.binding.doc!=self.doc:raise RuntimeError("Unexpected test target")
        self.activate()
        self.entry.setText(self.requests[self.step])
        QTimer.singleShot(120,self.press)
    def press(self):
        self.start=time.monotonic()
        self.applied=None
        QTest.keyClick(self.entry,Qt.Key.Key_Return)
        assert self.busy
        if self.step==1:QTimer.singleShot(150,self.steer)
        if self.step==2:QTimer.singleShot(150,self.stop.click)
    def steer(self):
        self.entry.setText("等等，刚才说错了，改成 19 磅，别用 39 磅。")
        QTest.keyClick(self.entry,Qt.Key.Key_Return)
    def receive(self,req):
        Palette.receive(self,req)
        if req["event"]=="ready":QTimer.singleShot(200,self.setup)
        if req["event"]=="tool":
            self.applied=round((time.monotonic()-self.start)*1000)
            log(submitted=req['request'])
        if req["event"]!="done":return
        sizes=[self.doc.Paragraphs(i).Range.Font.Size for i in (1,2,3)]
        title=self.doc.Range(0,4).Font.Size
        ok=title==[14,19,19,24,26][self.step] and self.doc.Content.Text.rstrip('\r')==ORIGINAL
        if self.step>=3:ok=ok and sizes[1:]==[12,12]
        ok=ok and (req["receipt"] is None and not req["ok"] if self.step==2 else req["receipt"]=="verified")
        log(app=self.label,step=self.step+1,ok=ok,ms=self.applied,title=title,sizes=sizes,reply=req["text"][:100])
        self.step+=1
        if self.step==len(self.requests):
            self.cleanup()
            log(done=True)
            self.close()
        else:QTimer.singleShot(400,self.next)

mode=os.environ.get("DSH_FLOAT_TEST_APPS")
main(Flow if mode=="flow" else OtherApps if mode else Check)
