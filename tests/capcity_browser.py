"""Ephemeral Chromium with the official AIF extension. Test instances only."""
import json, re, sys, tempfile, os
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

def login(p, directory):
    home=Path(directory)
    origin=(home/"origin").read_text().strip()
    if not re.fullmatch(r"http://127\.0\.0\.1:\d+",origin):
        raise ValueError("Expected isolated origin")
    login=p.request.post(origin+"/v1/auth/login", data={"password":(home/"test-login").read_text()},headers={"Origin":origin})
    if login.status!=200:
        raise ValueError("Test login failed "+str(login.status))
    p.goto(origin+"/#watch",wait_until="domcontentloaded")
    p.wait_for_selector(".wcard.needs-act",timeout=25000)
    p.wait_for_function("()=>window.aif?.secure === true")
    return origin

def boot(context,req):
    w=context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
    p=context.pages[0]
    p.set_viewport_size({"width":1360,"height":650})
    origin=login(p,req["directory"])
    tab=w.evaluate("async () => (await chrome.tabs.query({active:true}))[0].id")
    panel=context.new_page()
    panel.goto(w.url.replace("worker.js",f"panel.html?tab={tab}"))
    panel.wait_for_selector("#code")
    if panel.inner_text("#site")!=origin:
        raise ValueError("Unexpected site")
    panel.fill("#code",req["pair"])
    panel.click("form button")
    p.wait_for_selector("dialog[open]")
    fingerprint=re.search(r"[a-f0-9]{8}",panel.inner_text("#status"))
    if not fingerprint or fingerprint[0] not in p.inner_text("dialog[open]"):
        raise ValueError("Pairing mismatch")
    allowed={"manifest.read","tool.read","state.read","accessibility.read","overlay.draw","ui.control"}
    for check in p.locator("dialog[open] input[type=checkbox]").all():
        if check.is_enabled():
            check.set_checked(check.get_attribute("value") in allowed)
    p.get_by_text("允许连接",exact=True).click()
    panel.wait_for_selector("#stop")
    p.bring_to_front()
    return p,origin

def inspect(p):
    return p.evaluate("""async()=>{
      await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)))
      const canvas=document.querySelector('canvas[data-aif-overlay]')
      const ctx=canvas?.getContext('2d')
      const rows=[...document.querySelectorAll('#tcard-watch .wcard')].map(card=>{
        const b=card.querySelector('.wcard-name').getBoundingClientRect()
        const x=b.left-6,y=b.top-3,w=b.width+12,h=b.height+6
        const visible=x>0&&y>0&&x+w<innerWidth&&y+h<innerHeight
        let hits=0
        if(ctx&&visible){
          for(let i=0;i<32;i++){
            const a=i*Math.PI/16
            const sx=x+w/2+(w/2+2)*Math.cos(a), sy=y+h/2+(h/2+2)*Math.sin(a)
            const data=ctx.getImageData(Math.round(sx)-2,Math.round(sy)-2,5,5).data
            if(data.some((v,j)=>j%4===3&&v>130))hits++
          }
        }
        return {id:card.dataset.aiItemId,name:card.querySelector('.wcard-name').innerText,attention:card.classList.contains('needs-act'),hits,visible,
          rect:{x:x/innerWidth,y:y/innerHeight,w:w/innerWidth,h:h/innerHeight}}
      })
      const drawer=document.querySelector('#stockdrawer:not([hidden])')
      return {rows,canvas:!!canvas,drawer:drawer?.querySelector('.sdhead-title b')?.innerText||null}
    }""")

def main():
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        req=json.loads(input())
        ext=Path(req["extension"]).resolve()
        context=pw.chromium.launch_persistent_context(profile,channel="chromium",headless=True,
            args=[f"--disable-extensions-except={ext}",f"--load-extension={ext}"])
        context.set_default_timeout(12000)
        try:
            p,origin=boot(context,req)
            initial=p.evaluate_handle("document")
            print(json.dumps({"result":inspect(p)}),flush=True)
            for line in sys.stdin:
                req=json.loads(line)
                if p.url!=origin+"/#watch" or not initial.evaluate("d=>d===document"):
                    raise ValueError("Target changed")
                if req["op"]=="scroll":
                    p.mouse.move(660,600)
                    p.mouse.wheel(0,req["amount"])
                    p.wait_for_timeout(280)
                if req["op"]=="shot":
                    path=Path(os.environ["OFFICE_BENCH_LOG"]).parent/(req["name"]+".png")
                    p.screenshot(path=str(path))
                print(json.dumps({"result":inspect(p)}),flush=True)
        finally:
            context.close()

if __name__=="__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"error":str(e)[:400]}),flush=True)
