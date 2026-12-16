"""One wakeup claims at most one reviewed opening. Never replay an uncertain action."""

import base64
import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundary import Held, ask, evaluate, require
from delivery import Delivery, publish
from ledger import Intake, Ledger
from policy import ROOT, SHA, allowed, digest, edit, rank, source_ok, validate
from transport import Client, connections, credentials, github_writer


class Job:
    def __init__(
        self,
        ticket,
        intake,
        state,
        github,
        services,
        ai=ask,
        runner=evaluate,
        writer=github_writer,
    ):
        self.ticket, self.i = ticket, ticket[0]
        self.intake, self.state, self.github, self.services = (
            intake,
            state,
            github,
            services,
        )
        self.ai, self.runner, self.writer = ai, runner, writer
        self.base = None
        self.delivery = None
        self.stage = "opening"

    def live(self):
        self.intake.live(self.ticket)
        issue = self.github("/issues/" + str(self.i))
        report = validate(issue, self.ticket)
        if self.base:
            require(
                self.github("/git/ref/heads/main")["object"]["sha"] == self.base,
                "base_changed",
            )
        return report

    def think(self, role, instructions, data):
        self.stage = role
        self.live()
        self.state.begin(self.i, role)
        value = self.ai(role, instructions, data)
        self.state.save(self.i, role, digest(json.dumps(value, sort_keys=True)))
        self.intake.live(self.ticket)
        return value

    def run(self):
        report = self.live()
        fingerprint = re.sub(
            r"\s+", " ", report["title"] + " " + report["body"]
        ).casefold()
        self.state.unique(self.i, digest(fingerprint))
        # Use the existing signed receipt and public originals, never an edited backlog item.
        self.stage = "related"
        for page in range(1, 4):
            items = self.github(f"/issues?state=open&per_page=100&page={page}")
            require(type(items) is list, "issues")
            for row in items:
                if row["number"] == self.i:
                    continue
                if "pull_request" in row:
                    require(
                        not re.search(rf"#{self.i}\b", row.get("body") or ""),
                        "existing_pr",
                    )
                else:
                    require(
                        row["title"].strip().casefold()
                        != report["title"].strip().casefold(),
                        "duplicate",
                    )
            if len(items) < 100:
                break
        require(
            self.github("/git/matching-refs/heads/steward/" + str(self.i)) == [],
            "existing_branch",
        )
        self.base = self.github("/git/ref/heads/main")["object"]["sha"]
        require(SHA.fullmatch(self.base), "base")
        self.state.record(self.i, "base", self.base)
        triage = self.think(
            "triage",
            'Classify this public browser report. Respond {"decision":"bug","priority":"normal"} '
            "only for a safe, specific defect with unambiguous expected and actual behavior, including "
            "a fully specified isolated regression exercise. Otherwise hold. No product policy decisions. "
            "Choose priority low, normal or high.",
            report,
        )
        require(
            triage.get("decision") == "bug"
            and triage.get("priority") in ("low", "normal", "high"),
            "classification",
        )
        self.state.record(self.i, "priority", triage["priority"])
        self.stage = "tracking"
        self.delivery = Delivery(self.i, self.state, self.live, self.services)
        self.delivery.start()
        self.stage = "sources"
        listing = self.github("/git/trees/" + self.base + "?recursive=1")
        require(listing["sha"] == self.base and not listing["truncated"], "tree")
        entries = {
            e["path"]: e
            for e in listing["tree"]
            if e["type"] == "blob"
            and e["mode"] == "100644"
            and e.get("size", 50000) < 44000
            and allowed(e["path"])
        }
        paths = rank(entries, report)
        require(paths, "no_sources")
        selected = self.think(
            "source_selection",
            "Choose the one most relevant existing, independent TS/JS module from paths. "
            'Return {"path":"exact/path.ts"} or hold if multiple modules are required.',
            {"report": report, "paths": paths},
        )
        path = selected["path"]
        require(path in paths and allowed(path), "path")
        entry = entries[path]
        require(SHA.fullmatch(entry["sha"]), "source_sha")
        blob = self.github("/git/blobs/" + entry["sha"])
        raw = base64.b64decode(blob["content"])
        require(
            blob["sha"] == entry["sha"]
            and len(raw) == entry["size"]
            and hashlib.sha1(
                b"blob " + str(len(raw)).encode() + b"\x00" + raw
            ).hexdigest()
            == entry["sha"],
            "source",
        )
        src = raw.decode("utf8")
        source_ok(src)
        context = {"report": report, "path": path, "source": src}
        self.state.record(self.i, "target", {"path": path, "digest": digest(src)})
        plan = self.think(
            "reproduction",
            "Design regression tests for one exported synchronous pure function using the expected "
            "behavior as oracle. Include a failing example and unaffected controls. Return only "
            '{"name":"exportName","cases":[{"args":[1],"expected":2},...]} with 3 to 12 distinct '
            "JSON argument arrays, JSON results only. No code, browser dependencies or mocks.",
            context,
        )
        name, cases = plan["name"], plan["cases"]
        require(
            re.fullmatch(r"[A-Za-z_]\w{0,60}", name, re.ASCII)
            and re.search(
                r"\bexport\s+(?:function|const)\s+" + re.escape(name) + r"\b", src
            ),
            "function",
        )
        require(
            3 <= len(cases) <= 12
            and len({json.dumps(c["args"], sort_keys=True) for c in cases})
            == len(cases),
            "cases",
        )
        self.stage = "baseline"
        prior = self.runner(src, name, cases)
        require(any(prior) and not all(prior), "not_reproduced")
        self.state.record(self.i, "baseline", prior)
        context.update({"tests": plan, "baseline": prior})
        change = self.think(
            "implementation",
            'Fix the defect with a single minimal replacement. Return {"before":"exact substring",'
            '"after":"replacement substring"}. Use the shortest unique match. Change only an existing '
            "numeric constant or logical expression. No imports, new calls, strings or files.",
            context,
        )
        patched = edit(src, change)
        self.stage = "local_qa"
        after = self.runner(patched, name, cases)
        require(len(after) == len(prior) and all(after), "regression")
        self.state.record(
            self.i, "local_qa", {"hash": digest(patched), "passed": after}
        )
        context.update({"edit": change, "candidate_results": after})
        review = self.think(
            "independent_review",
            "You did not write the edit. Independently assess correctness, coverage, test oracle, "
            "upstream compatibility, scope, possible regressions and whether a public draft is safe. "
            'Only if all checks pass return {"verdict":"approve","scope":"local"}. '
            "This is local QA for a draft only. Never assert formal browser QA.",
            context,
        )
        require(review == {"verdict": "approve", "scope": "local"}, "review")
        self.stage = "publication"
        self.live()
        with self.writer() as gh:
            pr = publish(gh, self, path, patched, len(after), prior.count(False))
        self.stage = "notify"
        self.delivery.finish(
            f"対象の回帰試験 {len(after)} 件と独立レビューを通過。下書き PR を作成しました。正式 QA は保留中です。",
            pr,
        )
        self.state.status(self.i, "draft_qa_pending")

    def process(self):
        try:
            self.run()
        except Exception as err:  # noqa: BLE001 - stop at the operation boundary, no response bodies
            reason = str(err) if isinstance(err, Held) else type(err).__name__
            if not re.fullmatch("[A-Za-z0-9_]{1,60}", reason):
                reason = "unverified"
            self.state.status(self.i, "held:" + self.stage + ":" + reason)
            if (
                self.delivery
                and self.state.read(self.i, "wiki")
                and self.stage not in ("publication", "notify", "tracking")
            ):
                try:
                    self.delivery.finish(
                        "検証保留。工程 "
                        + self.stage
                        + " で停止しました。再開には条件の変更と担当者確認が必要です。"
                    )
                except Exception:  # noqa: BLE001 - never replay a failed notification
                    self.state.record(self.i, "notification_held", True)


def tick(intake, state, factory):
    if not intake.running():
        return "stopped"
    for ticket in intake.candidates():
        if state.take(ticket):
            job = factory(ticket)
            job.process()
            return state.db.execute(
                "SELECT status FROM cases WHERE issue=?", (ticket[0],)
            ).fetchone()[0]
    return "idle"


def main():
    import fcntl

    home = Path("/var/lib/steward-auto")
    with (home / "owner").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        since = Path("/etc/floorp-steward/automatic-since").read_text().strip()
        require(re.fullmatch(r"20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ", since), "activation")
        intake = Intake(
            "/var/lib/steward-receiver/steward.sqlite",
            "/var/lib/steward-opening-watch/observations.sqlite",
            since,
        )
        state = Ledger(home / "work.sqlite")
        github = Client("api.github.com", ROOT)
        result = tick(
            intake,
            state,
            lambda t: Job(t, intake, state, github, connections(credentials())),
        )
        print("Steward automatic cycle:", result, flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - never print provider content
        raise SystemExit("Automatic cycle unavailable: " + type(exc).__name__) from None
