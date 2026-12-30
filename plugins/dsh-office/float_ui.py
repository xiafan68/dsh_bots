"""Local DSH palette. The only command channel is the child process's stdio."""
import ctypes
from ctypes import wintypes
import json
import math
import os
from pathlib import Path
import queue
import sys
import threading
import time

sys.path.insert(0,str(Path(__file__).resolve().parent))
runtime=Path(os.environ.get("DSH_HOME") or Path.home()/".dsh")/"office-float"/"ui-runtime"
if runtime.is_dir():
    sys.path.insert(0,str(runtime))
from float_selection import APPS, Target, connect
from PySide6.QtCore import Qt, QRectF, QPointF, QPoint, QTimer, QEvent
from PySide6.QtGui import (QColor, QFont, QFontMetrics, QPainter, QPen, QBrush, QCursor,
                            QLinearGradient, QRadialGradient, QPainterPath, QAction)
from PySide6.QtWidgets import QApplication, QWidget, QLineEdit, QMenu, QPushButton

INK="#1b1b1f"
WHITE="#f7f7f8"
GRAY="#bbbcc4"
MINT="#88ebc2"
PEACH="#ffbda6"
LEFT=Qt.AlignmentFlag.AlignLeft | Qt.AlignmentFlag.AlignVCenter
CENTER=Qt.AlignmentFlag.AlignCenter
FLAGS=Qt.WindowType.Tool|Qt.WindowType.FramelessWindowHint|Qt.WindowType.WindowStaysOnTopHint
SHORT=["WPS 文字","WPS 表格","WPS 演示","Word","Excel","PowerPoint"]

def font(size,weight=QFont.Weight.Normal):
    f=QFont("Microsoft YaHei UI")
    f.setPixelSize(size)
    f.setWeight(weight)
    return f

def send(**data):
    print(json.dumps(data,ensure_ascii=False),flush=True)

def listen(inbox):
    try:
        for line in sys.stdin:
            inbox.put(json.loads(line))
    finally:
        inbox.put({"event":"exit"})

def pill(p,r,color):
    p.setPen(Qt.PenStyle.NoPen)
    # Subtle layered shadow, including on a white document.
    for i in range(9,0,-1):
        p.setBrush(QColor(0,0,10,int(2+(9-i)*1.2)))
        p.drawRoundedRect(r.adjusted(-i,-i+2,i,i+2),r.height()/2+i,r.height()/2+i)
    p.setBrush(QColor(color))
    p.setPen(QPen(QColor("#444449"),.8))
    p.drawRoundedRect(r,r.height()/2,r.height()/2)

def orb(p,x,y,r,phase):
    p.save()
    p.translate(x,y)
    p.scale(r/20,r/20)
    clip=QPainterPath()
    clip.addEllipse(QPointF(0,0),20,20)
    p.setClipPath(clip)
    g=QLinearGradient(-12,-20,8,20)
    for at,c in [(0,"#f7fdff"),(.25,"#bbfaff"),(.5,"#76d8ff"),(.73,"#4572fb"),(1,"#6155d9")]:
        g.setColorAt(at,QColor(c))
    p.fillRect(QRectF(-21,-21,42,42),g)
    p.rotate(phase*12-12)
    for i,c in enumerate(["#eefcff","#b7ebff","#7faaff","#6064fc"]):
        path=QPainterPath()
        h=i*4+phase*2
        path.moveTo(-24,h-7)
        path.cubicTo(-8,h+12,2+phase*6,h-18,24,h-7)
        path.lineTo(24,28)
        path.lineTo(-24,28)
        path.closeSubpath()
        grad=QLinearGradient(-18,0,15,10)
        grad.setColorAt(0,QColor(c))
        grad.setColorAt(1,QColor(128,108,255,70+i*37))
        p.fillPath(path,grad)
    glow=QRadialGradient(-6,-13,29)
    glow.setColorAt(0,QColor(255,255,255,200))
    glow.setColorAt(1,QColor(255,255,255,0))
    p.fillRect(QRectF(-25,-25,50,50),glow)
    p.restore()

class Palette(QWidget):
    def __init__(self,root):
        super().__init__(None,FLAGS)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setWindowTitle("DSH 选区助手")
        self.setMouseTracking(True)
        self.inbox=queue.Queue()
        self.ready=self.busy=self.folded=self.cancelled=self.closed=False
        self.app=self.current=self.locked=self.previous=self.last_doc=None
        self.changed=False
        self.context=self.serial=self.index_app=0
        self.label=next(iter(APPS))
        self.last_probe=self.until=0
        self.note=""
        self.target="正在连接 DSH…"
        self.origin=None
        self.hover=""
        self.mode=QAction("批量排版",self,checkable=True)
        self.mode.triggered.connect(self.reset)
        self.entry=QLineEdit(self)
        self.entry.setFont(font(15))
        self.entry.setMaxLength(2000)
        self.entry.setAccessibleName("给 DSH 的指令")
        self.entry.setStyleSheet("QLineEdit { color:#f9f9fa; background:transparent; border:0; padding:0; selection-background-color:#475ea6; }")
        palette=self.entry.palette()
        palette.setColor(palette.ColorRole.PlaceholderText,QColor("#a5a5ae"))
        self.entry.setPalette(palette)
        self.entry.returnPressed.connect(self.submit)
        self.entry.textChanged.connect(self.typing)
        self.entry.installEventFilter(self)
        self.stop=QPushButton(self)
        self.stop.setAccessibleName("停止")
        self.stop.setToolTip("停止当前操作")
        self.stop.setCursor(Qt.CursorShape.PointingHandCursor)
        self.stop.setStyleSheet("QPushButton{background:transparent;border:0}")
        self.stop.clicked.connect(self.cancel)
        self.stop.hide()
        self.resize(466,124)
        area=QApplication.primaryScreen().availableGeometry()
        self.move(area.center().x()-self.width()//2,area.bottom()-self.height()-22)
        self.arrange()
        self.timer=QTimer(self)
        self.timer.timeout.connect(self.tick)
        self.timer.start(30)
        self.key=bool(ctypes.windll.user32.RegisterHotKey(ctypes.c_void_p(int(self.winId())),721,0x4003,0x20))
        if not self.key:
            print('Global shortcut unavailable',file=sys.stderr,flush=True)

    def typing(self,text):
        if not self.busy:
            self.note=""
            if not text:self.changed=False
        self.update()

    def arrange(self):
        w=self.width()
        self.orbx=36 if self.folded else 41
        self.cy=self.height()-42
        self.sendx=w-41
        self.menu_x=self.sendx-47
        self.stop.setGeometry(self.menu_x-20,self.cy-20,40,40)
        self.stop.setVisible(self.busy and not self.folded)
        self.entry.setGeometry(69,self.cy-19,self.menu_x-96,38)
        self.entry.setVisible(not self.folded)
        self.entry.setPlaceholderText("继续补充要求…" if self.busy else "想怎么改？" if not self.mode.isChecked() else "描述排版要求…")
        self.update()

    def nativeEvent(self,kind,message):
        msg=wintypes.MSG.from_address(int(message))
        if msg.message==0x0312 and msg.wParam==721:
            QTimer.singleShot(0,self.activate)
            return True,0
        return super().nativeEvent(kind,message)

    def activate(self):
        if self.folded:self.fold()
        self.raise_()
        self.activateWindow()
        self.entry.setFocus()

    def eventFilter(self,obj,event):
        if event.type()==QEvent.Type.KeyPress and event.key()==Qt.Key.Key_Escape:
            if self.busy:self.cancel()
            else:self.fold()
            return True
        return super().eventFilter(obj,event)

    def paintEvent(self,e):
        p=QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        y=self.cy
        w=self.width()
        phase=math.sin(time.monotonic()*4) if self.busy else 0
        if self.folded:
            pill(p,QRectF(12,10,48,48),INK)
            orb(p,36,34,16+phase,phase)
            if self.busy:
                p.setBrush(QColor(MINT))
                p.setPen(QPen(QColor(INK),2))
                p.drawEllipse(QPointF(53,18),5,5)
            p.end()
            return
        pill(p,QRectF(11,y-30,w-22,60),INK)
        orb(p,self.orbx,y,18+phase,phase)
        if self.busy:
            p.setBrush(QColor("#39393e"))
            p.setPen(Qt.PenStyle.NoPen)
            p.drawEllipse(QPointF(self.menu_x,y),16,16)
            p.setBrush(QColor(WHITE))
            p.drawRoundedRect(QRectF(self.menu_x-5,y-5,10,10),2,2)
        else:
            p.setPen(Qt.PenStyle.NoPen)
            p.setBrush(QColor("#f4f4f7" if self.hover=="menu" else GRAY))
            for dx in (-6,0,6):p.drawEllipse(QPointF(self.menu_x+dx,y),1.65,1.65)
        active=bool(self.entry.text().strip()) and self.ready
        p.setPen(Qt.PenStyle.NoPen)
        p.setBrush(QColor(WHITE if active else "#3a3a40"))
        p.drawEllipse(QPointF(self.sendx,y),18,18)
        p.setPen(QPen(QColor(INK if active else GRAY),2.1,Qt.PenStyle.SolidLine,Qt.PenCapStyle.RoundCap))
        p.drawLine(self.sendx,y+7,self.sendx,y-7)
        for dx in (-6,6):p.drawLine(self.sendx,y-7,self.sendx+dx,y-1)
        notification=self.note and (self.busy or time.monotonic()<self.until)
        label=self.note if notification else self.target
        color=self.note_color if notification else MINT if self.current else GRAY
        f=font(12)
        fm=QFontMetrics(f)
        label=fm.elidedText(label,Qt.TextElideMode.ElideMiddle,w-92)
        tw=fm.horizontalAdvance(label)+48
        x=(w-tw)/2
        pill(p,QRectF(x,12,tw,32),"#28282d")
        p.setBrush(QColor(color))
        p.setPen(Qt.PenStyle.NoPen)
        p.drawEllipse(QPointF(x+17,28),3.1,3.1)
        p.setPen(QColor(WHITE))
        p.setFont(f)
        p.drawText(QRectF(x+28,12,tw-38,32),LEFT,label)
        p.end()

    def hit(self,pos):
        if self.folded:return "orb"
        if pos.y()<50:return "target"
        if pos.x()<66:return "orb"
        if pos.x()>self.sendx-22:return "send"
        if pos.x()>self.menu_x-22:return "menu"
        return "drag"

    def mousePressEvent(self,e):
        if e.button()==Qt.MouseButton.RightButton:self.menu();return
        self.origin=(e.globalPosition().toPoint(),self.pos(),self.hit(e.position()))

    def mouseMoveEvent(self,e):
        if self.origin:
            delta=e.globalPosition().toPoint()-self.origin[0]
            self.move(self.origin[1]+delta)
            return
        hover=self.hit(e.position())
        if hover!=self.hover:
            self.hover=hover
            self.setCursor(Qt.CursorShape.PointingHandCursor)
            self.setToolTip({"orb":"点击展开或收起 · 拖动调整位置","send":"发送 · Enter","menu":"切换应用、排版或退出",
                             "target":self.note if self.note and time.monotonic()<self.until else self.target}.get(hover,"拖动调整位置"))
            self.update()

    def mouseReleaseEvent(self,e):
        if not self.origin:return
        start,_,action=self.origin
        self.origin=None
        if (e.globalPosition().toPoint()-start).manhattanLength()>4:return
        if action=="orb":self.fold()
        elif action=="send":self.submit()
        elif action in ("target","menu"):self.menu()

    def fold(self):
        center=self.mapToGlobal(QPoint(self.width()//2,self.cy))
        self.folded=not self.folded
        self.resize(72,76) if self.folded else self.resize(466,124)
        self.arrange()
        screen=QApplication.screenAt(center) or QApplication.primaryScreen()
        a=screen.availableGeometry()
        self.move(max(a.left(),min(center.x()-self.width()//2,a.right()-self.width())),
                  max(a.top(),min(center.y()-self.cy,a.bottom()-self.height())))
        if not self.folded:
            self.last_probe=0
            self.activate()

    def menu(self):
        m=QMenu(self)
        m.setFont(font(13))
        m.setStyleSheet("QMenu{background:#242428;color:white;border:1px solid #48484f;padding:6px;}QMenu::item{padding:7px 25px 7px 22px;border-radius:6px;}QMenu::item:selected{background:#424249;}QMenu::item:disabled{color:#888;}QMenu::separator{height:1px;background:#444449;margin:5px;}")
        for i,label in enumerate(APPS):
            if i==3:m.addSeparator()
            a=m.addAction(label)
            a.setCheckable(True)
            a.setChecked(i==self.index_app)
            a.setEnabled(not self.busy)
            a.triggered.connect(lambda _,n=i:self.select_app(n))
        m.addSeparator()
        self.mode.setEnabled(not self.busy)
        m.addAction(self.mode)
        if self.busy:m.addAction("停止当前操作",self.cancel)
        m.addAction("展开" if self.folded else "收起",self.fold)
        m.addAction("退出选区助手",self.close)
        m.exec(self.mapToGlobal(QPoint(self.width()-m.sizeHint().width()-12,self.cy-35-m.sizeHint().height())))
        m.deleteLater()

    def select_app(self,index):
        if self.busy:return
        self.index_app=index
        self.label=tuple(APPS)[index]
        self.reset()
        self.activate()

    def reset(self,*args):
        self.app=self.current=self.previous=None
        self.changed=bool(self.entry.text().strip())
        self.note=""
        self.last_probe=0
        self.arrange()

    def status(self,text,color=GRAY):
        self.note,self.note_color,self.until=text,color,time.monotonic()+5
        self.update()

    def probe(self):
        try:
            if self.app is None:self.app=connect(self.label)
            new=Target(self.app,self.label,self.mode.isChecked())
            if new.layout and new.same(self.previous):new.binding.applied=self.previous.binding.applied
            else:self.previous=None
            if self.current and not new.same(self.current) and self.entry.text().strip():self.changed=True
            self.current=new
            self.target=f"{SHORT[self.index_app]}   ·   {new.name}   ·   {new.summary}"+("   ·   排版" if new.layout else "")
        except Exception as exc:
            if self.current and self.entry.text().strip():self.changed=True
            self.current=None
            self.app=None
            tips=["请选择正文","请选择单元格","请选中整个文本框"]
            if self.mode.isChecked():tips=["请选择至少两个完整段落","请选择含表头的区域","请选中多个文本框"]
            if isinstance(exc,AttributeError):
                self.target=SHORT[self.index_app]+"   ·   请激活文档窗口"
            else:
                self.target=SHORT[self.index_app]+"   ·   "+tips[self.index_app%3]
        self.last_probe=time.monotonic()
        self.update()

    def submit(self):
        text=self.entry.text().strip()
        if not text or not self.ready or self.cancelled:return
        if not self.busy:
            self.probe()
            if not self.current:
                self.status(self.target,PEACH)
                return
            if self.changed:
                self.changed=False
                self.status("选区已变，核对目标后再发送",PEACH)
                self.until=time.monotonic()+1.6
                return
            self.locked=self.current
            self.busy=True
            self.serial+=1
        self.entry.clear()
        self.arrange()
        self.status("正在处理，可以继续补充", "#92caff")
        target=self.locked
        if self.last_doc!=target.binding.doc:
            self.last_doc=target.binding.doc
            self.context+=1
        send(event="prompt",serial=self.serial,kind=target.kind,layout=target.layout,context=self.context,
             text=text,at=time.time_ns()//1000000)

    def cancel(self):
        if not self.busy:return
        self.cancelled=True
        self.status("正在停止…")
        send(event="cancel",serial=self.serial)

    def closeEvent(self,e):
        self.closed=self.cancelled=True
        self.timer.stop()
        if self.key:ctypes.windll.user32.UnregisterHotKey(ctypes.c_void_p(int(self.winId())),721)
        send(event="close")
        QApplication.quit()

    def receive(self,req):
        event=req["event"]
        if event=="exit":
            self.closed=True
            QApplication.quit()
            return
        if event=="ready":
            self.ready=True
            self.last_probe=0
            return
        if req.get("serial")!=self.serial or not self.busy:return
        if event=="tool":
            try:
                if self.cancelled:raise ValueError("操作已停止")
                result=self.locked.execute(req["request"])
            except Exception as exc:
                msg=str(exc) if isinstance(exc,ValueError) else "应用或选区已变化，请检查文档"
                result={"status":"blocked","reason":msg,"retry":False}
            if result.get("status")=="verified":self.status("已修改，未自动保存",MINT)
            send(event="result",id=req["id"],serial=self.serial,result=result)
        if event=="done":
            self.previous=self.locked if self.locked.layout and not self.cancelled else None
            self.locked=self.current=None
            self.busy=self.cancelled=self.changed=False
            self.status(req["text"][:180],MINT if req["ok"] else PEACH)
            self.arrange()
            self.last_probe=0

    def tick(self):
        while not self.inbox.empty():
            self.receive(self.inbox.get())
            if self.closed:return
        if self.busy:self.update()
        if self.ready and not self.folded and not self.busy and time.monotonic()-self.last_probe>.95:
            self.probe()

def main(cls=Palette):
    root=QApplication(sys.argv)
    root.setQuitOnLastWindowClosed(False)
    ui=cls(root)
    ui.show()
    threading.Thread(target=listen,args=(ui.inbox,),daemon=True).start()
    root.exec()

if __name__=="__main__":
    main()
