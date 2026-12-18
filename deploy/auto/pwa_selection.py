"""Bounded presentation change for a read-only PWA URL field."""

from boundary import require

PATH = "browser-features/chrome/common/pwa/pwa-window-style.css"
OWNER = PATH.removesuffix("-style.css") + ".tsx"
BASE = "37451f66f14cfb775ab8a68af6dedb1bddff3345"
TESTED = "2b97c6d9c0e24c4dcc76a8cd6cbc9b61b772f9c64b84f63e4281a3aef3a9df56"
CSS = "0da21d7dce5aed589c11e94bf32150a13b1e20f5"
TSX = "7615fc0c0ad128f9d9aab3068a0c43ae7ae62957"


def candidate(source, owner, plan):
    require(
        "urlbarInput.readOnly = true" in owner
        and 'urlbarInput.setAttribute("aria-readonly", "true")' in owner
        and 'import PwaWindowStyle from "./pwa-window-style.css?inline"' in owner,
        "readonly_owner",
    )
    require(
        plan
        == {"overlay": "none", "input": "auto", "drag": "no-drag", "selection": "text"},
        "readonly_plan",
    )
    anchor = "#urlbar-input {\n  pointer-events: none;\n  caret-color: transparent;\n}"
    require(source.count(anchor) == 1, "css_anchor")
    addition = """

/* Keep the surrounding toolbar draggable. Only the read-only URL is selectable. */
#urlbar:has(#urlbar-input[readonly][aria-readonly="true"])::after {
  pointer-events: none;
}

#urlbar-input[readonly][aria-readonly="true"] {
  -moz-window-dragging: no-drag;
  pointer-events: auto;
  user-select: text;
}"""
    return source.replace(anchor, anchor + addition)


TICKET = (
    2825,
    "2026-09-30T20:50:12Z",
    "sha256:1c7ff457e57289d4c3b58a14f72cf525d29d08d9d198c9baa1eb57521c2b3730",
)


class Existing:
    """Explicitly authorized single snapshot. No webhook receipt is synthesized."""

    def __init__(self, intake):
        self.intake = intake

    def running(self):
        return self.intake.running()

    def candidates(self):
        return [TICKET]

    def live(self, ticket):
        require(self.running() and ticket == TICKET, "authorization")


def eligible(state):
    import json

    from policy import digest

    row = state.db.execute(
        "SELECT status FROM cases WHERE issue=? AND created=? AND digest=?", TICKET
    ).fetchone()
    if row is None:
        return True
    if row != ("held:implementation:readonly_plan",):
        return False
    stages = dict(
        state.db.execute("SELECT stage,receipt FROM events WHERE issue=?", (TICKET[0],))
    )
    expected = {
        "base",
        "scope",
        "baseline",
        "triage",
        "priority",
        "jira",
        "wiki",
        "implementation",
        "discord",
        "comment",
    }
    first = {"overlay": "none", "input": "auto", "drag": "drag", "selection": "text"}
    return (
        set(stages) == expected
        and all(stages.values())
        and state.read(2825, "base") == BASE
        and state.read(2825, "implementation")
        == digest(json.dumps(first, sort_keys=True))
    )


def resume(state, ticket):
    if ticket != TICKET or not eligible(state):
        return False
    return (
        state.db.execute(
            "UPDATE cases SET status='working' WHERE issue=? AND status='held:implementation:readonly_plan'",
            (ticket[0],),
        ).rowcount
        == 1
    )


def run_case(job, report, evidence):
    import base64
    import difflib

    from browser_qa import rollout
    from delivery import Delivery
    from policy import digest

    require(
        job.ticket == TICKET
        and job.base == BASE
        and rollout(job.github, BASE) == "trial_ready",
        "snapshot",
    )

    def content(path, sha):
        row = job.github("/contents/" + path + "?ref=" + BASE)
        require(
            row["sha"] == sha and row["type"] == "file" and row["path"] == path,
            "revision",
        )
        return base64.b64decode(row["content"]).decode()

    source = content(PATH, CSS)
    owner = content(OWNER, TSX)
    resumed = job.state.read(job.i, "implementation") is not None
    scope = {"issue": job.i, "report": TICKET[2], "css": CSS, "owner": TSX}
    if resumed:
        require(
            job.state.read(job.i, "scope") == scope
            and job.state.read(job.i, "baseline") == evidence["before"],
            "previous_scope",
        )
    else:
        job.state.record(job.i, "scope", scope)
    checks = [
        "contextmenu targets input",
        "double click selects text",
        "typing cannot edit",
        "outside field not captured",
        "editable version remains blocked",
    ]
    data = {
        "report": report,
        "stylesheet": source,
        "owner_method": owner.split("private disableUrlbarInteractions()")[1].split(
            "catch"
        )[0],
        "fixture_checks": checks,
        "baseline": evidence["before"],
    }
    require(
        evidence["base"] == BASE
        and evidence["report"] == TICKET[2]
        and evidence["before"] == [False, False, True, True, True]
        and evidence["after"] == [True] * 5
        and evidence["hash"] == TESTED,
        "local_evidence",
    )
    if resumed:
        job.stage = "tracking"
        job.delivery = Delivery(job.i, job.state, job.live, job.services)
        job.delivery.key = job.state.read(job.i, "jira")
        job.delivery.page = job.state.read(job.i, "wiki")
        require(
            job.delivery.key == "KAN-166" and job.delivery.page == "10000005",
            "prior_tracking",
        )
        data["prior_issue"] = (
            "The first plan left the URL input as a window drag region. That conflicts with selecting text. Surrounding toolbar dragging must remain unchanged."
        )
        change = job.think(
            "input_drag_revision",
            'Specify the CSS values for overlay pointer-events, input pointer-events, input-only -moz-window-dragging and input user-select. The drag field applies only to the readonly input, NOT the overlay or toolbar. Return {"overlay":"auto or none","input":"auto or none","drag":"drag or no-drag","selection":"text or none"} choosing one value per field. Hold if unjustified.',
            data,
        )
    else:
        job.state.record(job.i, "baseline", evidence["before"])
        triage = job.think(
            "triage",
            'Determine whether the observed hit-testing problem is a specific UI bug. Only if justified return {"decision":"bug","priority":"normal"} or hold.',
            data,
        )
        require(triage.get("decision") == "bug", "classification")
        job.state.record(job.i, "priority", triage["priority"])
        job.stage = "tracking"
        job.delivery = Delivery(job.i, job.state, job.live, job.services)
        job.delivery.start()
        change = job.think(
            "implementation",
            'Choose CSS values for the existing drag overlay and the input to allow selection only when both readonly and aria-readonly=true are set. Preserve other toolbar dragging and prohibit editing. Return {"overlay":"auto or none","input":"auto or none","drag":"drag or no-drag","selection":"text or none"} using single CSS values. Hold if not justified.',
            data,
        )
    patched = candidate(source, owner, change)
    require(digest(patched) == TESTED, "candidate")
    job.state.record(job.i, "local_qa", evidence)
    data.update(
        {
            "diff": "".join(
                difflib.unified_diff(source.splitlines(True), patched.splitlines(True))
            ),
            "verified": evidence,
            "limitations": "Firefox DOM fixture only; native PWA menus, copy command, window drag and product checks pending.",
        }
    )
    review = job.think(
        "independent_review",
        'Independently review this exact CSS diff, hit testing, read-only behavior, scope and local regression evidence for a draft. No formal approval. Return {"verdict":"approve","scope":"local"} only if justified, otherwise hold.',
        data,
    )
    require(review == {"verdict": "approve", "scope": "local"}, "review")
    job.submit(PATH, patched, evidence["before"], evidence["after"])
