"""Production browser worker with a local test login and out-of-band assertions."""
import sys, os
from pathlib import Path
base=Path(__file__).resolve().parent
sys.path[:0]=[str(base),str(base.parent/"plugins/live-kit")]
from capcity_browser import login
from page import Page, serve

class CapcityPage(Page):
    def navigate(self):
        self.page.set_viewport_size({"width":1360,"height":650})
        self.inputs=[]
        self.page.expose_function("noteQueryInput",lambda value:self.inputs.append(value))
        self.page.add_init_script("""document.addEventListener('input', e=>{
          if(e.target.id==='bq')window.noteQueryInput(e.target.value)
        },true)""")
        login(self.page,os.environ["DSH_CAPCITY_CASE"])
        if self.page.url != self.url:
            raise ValueError("Incorrect test page")

    def run(self,req):
        if req.get("audit"):
            p=self.page
            path=Path(os.environ["OFFICE_BENCH_LOG"]).parent/("web-"+str(int(req["audit"]))+".png")
            p.screenshot(path=str(path))
            inputs=self.inputs.copy()
            self.inputs.clear()
            return {"shot":path.name,"query":p.input_value("#bq"),"inputs":inputs,
                    "expanded":p.get_attribute("#navtoggle","aria-expanded"),
                    "count":p.locator(".wcard.needs-act").count(),"samePage":p.url==self.url and self.document.evaluate("d=>d===document")}
        return super().run(req)

serve(CapcityPage)
