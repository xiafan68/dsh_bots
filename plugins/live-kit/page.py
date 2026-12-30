"""Isolated browser owned by this binding. Only host-configured targets are exposed."""
import json
import sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright


IDENTITY = """(el,attr)=>[el.tagName,el.getAttribute('type'),el.getAttribute('name'),
    el.getAttribute('role'),el.getAttribute('aria-label'),attr && el.getAttribute(attr)]"""


class Page:
    def __init__(self, pw, cfg):
        self.cfg = cfg
        self.url = cfg["url"]
        u = urlparse(self.url)
        if u.username or u.password or not (u.scheme == "https" or u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost")):
            raise ValueError("Use HTTPS or loopback")
        self.browser = pw.chromium.launch(channel=cfg.get("channel", "chrome"), headless=cfg.get("headless", False))
        p = self.page = self.browser.new_page(accept_downloads=False)
        p.set_default_timeout(5000)
        self.navigate()
        self.document = p.evaluate_handle("document")
        self.targets = {}
        if cfg["mode"] == "browser":
            for key, spec in cfg["targets"].items():
                node = p.locator(spec["selector"]).element_handle()
                attr = spec.get("identity")
                if attr is not None and not (isinstance(attr, str) and (attr == "id" or attr.startswith("data-"))):
                    raise ValueError("Expected an id or data-* identity attribute")
                identity = node.evaluate(IDENTITY, attr)
                if attr and not (identity[-1] or "").strip():
                    raise ValueError("Missing target identity")
                self.targets[key] = (node, identity)
        else:
            p.wait_for_function("() => !!window.aif")
            if p.evaluate("() => !!window.aif.secure"):
                raise ValueError("Use the DSH Browser authorization channel for secure AIF pages")

    def navigate(self):
        self.page.goto(self.url, wait_until="domcontentloaded")

    def resolve(self, key, spec):
        node, identity = self.targets[key]
        attr = spec.get("identity")
        selector = spec["selector"]
        # Resolve within the original document. Never retry a click or fill.
        current = self.document.evaluate_handle("""(d,s)=>{
            const matches=d.querySelectorAll(s)
            return d===document && matches.length===1 ? matches[0] : null
        }""", selector)
        try:
            if not current.as_element() or current.evaluate(IDENTITY, attr) != identity:
                raise ValueError("STALE_TARGET")
            if node.evaluate("(el,other)=>el===other", current):
                return node, False
            if not attr or node.evaluate("el=>el.isConnected"):
                raise ValueError("STALE_TARGET")
            self.targets[key] = (current, identity)
            node.dispose()
            return current, True
        finally:
            if self.targets[key][0] is not current:
                current.dispose()

    def run(self, req):
        p = self.page
        if p.url != self.url or not self.document.evaluate("d=>d===document"):
            raise ValueError("STALE_PAGE")
        key = req["target"]
        spec = self.cfg["targets"][key]
        value = req.get("value", "")
        if not isinstance(value, str) or len(value) > 1500:
            raise ValueError("Invalid value")
        rebound = False
        if self.cfg["mode"] == "browser":
            node, rebound = self.resolve(key, spec)
            op = spec["op"]
            if op == "fill":
                if not node.evaluate("e=>e.tagName==='TEXTAREA'||(e.tagName==='INPUT'&&['text','search','email','tel','url'].includes(e.type))"):
                    raise ValueError("Expected a text field")
                node.fill(value)
                after, replaced = self.resolve(key, spec)
                rebound |= replaced
                if after.input_value() != value:
                    return {"status":"unknown"}
            elif op == "click":
                if spec.get("when") and not node.evaluate("(el,s)=>el.matches(s)", spec["when"]):
                    return {"status":"blocked","reason":"Unexpected control state"}
                marker = p.locator(spec["verify"]) if spec.get("verify") else None
                already_visible = marker is not None and marker.is_visible()
                node.click()
                if marker is None or already_visible:
                    return {"status":"submitted"}
                marker.wait_for(state="visible")
            elif op == "read":
                return {"status":"read","untrustedText":node.inner_text()[:2000],"rebound":rebound}
            else:
                raise ValueError("Unsupported operation")
        else:
            result = self.document.evaluate("""async (d,{spec,value})=>{
              const a=window.aif
              if(d!==document || !a || a.secure) return {status:"blocked"}
              if(spec.action){
                const t=a.listTools().find(x=>x.name===spec.action)
                if(!t || t.risk==='high') return {status:"blocked"}
                const r=await a.callTool(spec.action,spec.param?{[spec.param]:value}:{})
                if(!r.ok) return {status:"blocked",reason:r.code}
              }
              const s=a.getState(spec.state)
              if(!s.ok || s.truncated) return {status:"unknown"}
              if(!spec.action) return {status:"read",untrustedState:s.value}
              return {status:s.value===(spec.param?value:spec.expected)?"verified":"unknown"}
            }""", {"spec":spec, "value":value})
            if result.get("status") != "verified":
                return result
        if p.url != self.url or not self.document.evaluate("d=>d===document"):
            return {"status":"unknown"}
        return {"status":"verified", **({"rebound":True} if rebound else {})}


def serve(factory=Page):
    with sync_playwright() as pw:
        instance = None
        try:
            for line in sys.stdin:
                try:
                    req = json.loads(line)
                    if instance is None:
                        instance = factory(pw, req)
                        result = {"status":"ready"}
                    else:
                        result = instance.run(req)
                    print(json.dumps({"result":result}), flush=True)
                except Exception as e:
                    print(json.dumps({"error":str(e) if isinstance(e,ValueError) else type(e).__name__}), flush=True)
        finally:
            if instance:
                instance.browser.close()


if __name__ == "__main__":
    serve()
