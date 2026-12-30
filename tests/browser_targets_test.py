"""Exercise the same Playwright transport against a synthetic, isolated page."""
import sys
import unittest
from pathlib import Path
from playwright.sync_api import sync_playwright, Error
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'plugins' / 'live-kit'))
from page import Page


class BrowserTargets(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(channel="chrome", headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def setUp(self):
        p = self.browser.new_page()
        self.addCleanup(p.close)
        p.route("**/*", lambda route: route.fulfill(content_type="text/html", body=
            '<input id="search" data-key="A"><script>window.writes=0;document.oninput=()=>writes++</script>'))
        # Use the production constructor, but inject the routed page instead of opening another browser.
        from unittest.mock import Mock
        pw = Mock()
        pw.chromium.launch.return_value.new_page.return_value = p
        self.binding = Page(pw, {"url":"http://localhost/", "mode":"browser",
            "targets":{"entry":{"op":"fill","selector":"#search","identity":"data-key"},
                       "legacy":{"op":"fill","selector":"#search"}}})
        self.p = p

    def fill(self, key="entry"):
        return self.binding.run({"target":key,"value":"new"})

    def test_remount_is_opt_in(self):
        self.p.evaluate("search.replaceWith(search.cloneNode(true))")
        with self.assertRaisesRegex(ValueError, "STALE_TARGET"):
            self.fill("legacy")
        self.assertTrue(self.fill()["rebound"])
        self.assertEqual(self.p.evaluate("writes"), 1)

    def test_changed_key_duplicate_role_or_type_are_blocked(self):
        for change in ["search.dataset.key='B'", "search.type='password'",
                       "search.setAttribute('role','button')", "document.body.append(search.cloneNode())"]:
            with self.subTest(change=change):
                self.p.evaluate("document.body.innerHTML='<input id=search data-key=A>';"+change)
                with self.assertRaisesRegex(ValueError, "STALE_TARGET"):
                    self.fill()
                self.assertEqual(self.p.evaluate("writes"), 0)

    def test_reload_same_url_invalidates_document(self):
        self.p.reload()
        with self.assertRaises((ValueError,Error)):
            self.fill()
        self.assertEqual(self.p.evaluate("writes"), 0)

    def test_existing_marker_does_not_prove_a_click_succeeded(self):
        self.binding.cfg["targets"]["entry"].update(op="click", verify="#search")
        self.p.evaluate("() => { search.onclick=()=>writes++ }")
        self.assertEqual(self.fill()["status"],"submitted")
        self.assertEqual(self.p.evaluate("writes"),1)

    def test_wrong_toggle_state_blocks_click(self):
        self.binding.cfg["targets"]["entry"].update(op="click", when='[aria-expanded="true"]')
        self.p.evaluate("() => { search.onclick=()=>writes++ }")
        self.assertEqual(self.fill()["status"],"blocked")
        self.assertEqual(self.p.evaluate("writes"),0)


if __name__ == '__main__':
    unittest.main()
