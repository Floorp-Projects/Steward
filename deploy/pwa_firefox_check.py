"""Run only on a local QA host. Never use a personal browser profile."""

import base64
import json
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parent / "auto"))
from boundary import require
from policy import digest
from pwa_selection import BASE, CSS, OWNER, PATH, TSX, candidate


def get(path):
    return json.loads(
        subprocess.check_output(["gh", "api", "repos/Floorp-Projects/Floorp/" + path])
    )


def read(path, sha):
    row = get("contents/" + path + "?ref=" + BASE)
    require(row["sha"] == sha, "revision")
    return base64.b64decode(row["content"]).decode()


src = read(PATH, CSS)
owner = read(OWNER, TSX)
fixed = candidate(
    src,
    owner,
    {"overlay": "none", "input": "auto", "drag": "no-drag", "selection": "text"},
)
issue = get("issues/2825")
fingerprint = digest(
    json.dumps(
        [
            "manual-v1",
            "Floorp-Projects/Floorp",
            2825,
            issue["user"]["id"],
            "User",
            [],
            issue["title"],
            issue["body"],
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
)
print("report", fingerprint)


def check(page, css):
    page.set_content("""<div id="nav-bar"><div id="urlbar-container"><div id="urlbar">
    <div id="urlbar-input-container"><div class="urlbar-input-box">
    <input id="urlbar-input" readonly aria-readonly="true" value="example">
    </div></div></div></div></div>""")
    page.add_style_tag(content=css)
    field = page.locator("#urlbar-input")
    page.evaluate(
        "document.addEventListener('contextmenu',e=>{window.clicked=e.target.id;e.preventDefault()})"
    )
    box = field.bounding_box()
    x, y = box["x"] + 15, box["y"] + box["height"] / 2
    page.mouse.click(x, y, button="right")
    target = page.evaluate("window.clicked")
    page.mouse.dblclick(x, y)
    selected = field.evaluate("e=>e.selectionEnd>e.selectionStart")
    page.keyboard.type("xyz")
    readonly = field.evaluate("e=>e.readOnly && e.value==='example'")
    background = page.evaluate("document.elementFromPoint(550,18)?.id!=='urlbar-input'")
    field.evaluate("e=>e.removeAttribute('readonly')")
    guard = field.evaluate("e=>getComputedStyle(e).pointerEvents==='none'")
    return [target == "urlbar-input", selected, readonly, background, guard]


with sync_playwright() as p:
    browser = p.firefox.launch(headless=True)
    page = browser.new_page()
    page.route("**/*", lambda route: route.abort())
    prior = check(page, src)
    after = check(page, fixed)
    print(browser.version, prior, after, digest(fixed))
    browser.close()
    require(prior == [False, False, True, True, True] and all(after), "browser")
    if len(sys.argv) == 2:
        Path(sys.argv[1]).write_text(
            json.dumps(
                {
                    "base": BASE,
                    "report": "sha256:" + fingerprint,
                    "hash": digest(fixed),
                    "before": prior,
                    "after": after,
                    "engine": "Firefox " + browser.version,
                }
            ),
            encoding="utf8",
        )
