"""One wakeup claims at most one reviewed opening. Never replay an uncertain action."""

import base64
import hashlib
import json
import re
import sys
from contextlib import ExitStack
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundary import Held, ask, evaluate, require
from browser_qa import poll
from delivery import Delivery, publish
from ledger import Intake, Ledger
from linked_modules import BROWSER, IMPORT, closure, repair
from policy import SHA, allowed, digest, edit, rank, source_ok, validate
from transport import connections, credentials, github_installation, github_writer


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

    def listing(self):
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
        return entries

    def read_source(self, entries, path):
        require(path in entries and allowed(path), "path")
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
        return src

    def read_source_at(self, gh, sha, path):
        from urllib.parse import quote

        content = gh("/contents/" + quote(path) + "?ref=" + sha)
        require(
            content["path"] == path
            and content["type"] == "file"
            and content["encoding"] == "base64",
            "resume_path",
        )
        return base64.b64decode(content["content"]).decode("utf8")

    def resume_comparison(self):
        self.stage = "resume_compare"
        self.state.record(self.i, "resume_compare", "compare-route-v2")
        self.base = self.state.read(self.i, "base")
        self.live()
        target = self.state.read(self.i, "target")
        path = target["path"]
        require(
            allowed(path)
            and digest(self.read_source_at(self.github, self.base, path))
            == target["digest"],
            "original",
        )
        prior = self.state.read(self.i, "baseline")
        after = self.state.read(self.i, "local_qa")["passed"]
        require(
            3 <= len(prior) == len(after) <= 12
            and all(v is True for v in after)
            and any(v is False for v in prior)
            and any(v is True for v in prior),
            "qa",
        )
        self.delivery = Delivery(self.i, self.state, self.live, self.services)
        self.delivery.key = self.state.read(self.i, "jira")
        self.delivery.page = self.state.read(self.i, "wiki")
        require(
            re.fullmatch(r"KAN-[1-9]\d*", self.delivery.key)
            and self.delivery.page.isdigit(),
            "tracking",
        )
        self.submit(path, None, prior, after)

    def run(self):
        if self.state.read(self.i, "commit"):
            return self.resume_comparison()
        report = self.live()
        fingerprint = re.sub(
            r"\s+", " ", report["title"] + " " + report["body"]
        ).casefold()
        previous = self.state.read(self.i, "base")
        if not previous:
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
        if hasattr(self, "authorized_fixture"):
            import pwa_selection

            if previous:
                require(previous == self.base, "base_changed")
            else:
                self.state.record(self.i, "base", self.base)
            return pwa_selection.run_case(self, report, self.authorized_fixture)
        evidence = None
        triage_input = report
        if previous:
            require(previous == self.base, "changed_base")
            entries = self.listing()
            mentioned = [p for p in entries if p in report["body"]]
            require(len(mentioned) == 1, "no_new_evidence")
            target = mentioned[0]
            source = self.read_source(entries, target)
            evidence = (target, source)
            self.state.record(self.i, "source_evidence", digest(source))
            triage_input = {
                "report": report,
                "verified_path": target,
                "current_module": source,
            }
        else:
            self.state.record(self.i, "base", self.base)
        triage = self.think(
            "source_triage" if evidence else "triage",
            'Classify this public browser report. Respond {"decision":"bug","priority":"normal"} '
            "only for a safe, specific defect with unambiguous expected and actual behavior. "
            "Hold synthetic exercises and all other reports. No product policy decisions. "
            "Choose priority low, normal or high.",
            triage_input,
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
        if evidence:
            path, src = evidence
            paths = [path]
            selected = {}
            sources = {path: src}
        else:
            entries = self.listing()
            triage_paths = rank(entries, report)
            require(triage_paths, "no_sources")
            selected = self.think(
                "source_selection",
                "Choose only modules that need edits. Dependencies imported by relative path are loaded automatically. For interacting features choose linked=true and include the path of a read-only caller as entry if needed to exercise all changes. gBrowser tabs and Services.prefs read fixtures are available. "
                'Return {"paths":["exact/path.ts"],"linked":false,"entry":null} or hold if any dependency or module cannot be covered.',
                {"report": report, "paths": triage_paths},
            )
            paths = selected.get("paths", [selected.get("path")])
            require(
                type(paths) is list
                and bool(paths)
                and all(allowed(p) and p in triage_paths for p in paths)
                and len(set(paths)) == len(paths),
                "selection",
            )
            entry = selected.get("entry")
            require(
                entry is None or (allowed(entry) and entry in triage_paths), "entry"
            )
            sources = closure(
                paths + ([entry] if entry else []), entries, self.read_source
            )
        linked = (
            selected.get("entry") is not None
            or selected.get("linked") is True
            or any(
                IMPORT.search(src) or BROWSER.search(src) for src in sources.values()
            )
        )
        if linked and evidence:
            sources = closure(paths, entries, self.read_source)
        require(sum(len(v.encode()) for v in sources.values()) <= 64000, "context")
        multi = len(sources) > 1
        target = {p: digest(v) for p, v in sources.items()}
        self.state.record(
            self.i,
            "targets" if multi else "target",
            target
            if multi
            else {"path": next(iter(target)), "digest": next(iter(target.values()))},
        )
        if linked:
            context, candidates, baseline, passed = repair(self, report, sources, paths)
        else:
            results = []
            candidates = {}
            baseline = []
            passed = []
            for index, (path, src) in enumerate(sources.items()):
                ctx, candidate, prior, after = self.fix(
                    report,
                    path,
                    src,
                    f"_{index}" if multi else "",
                    [p for p in sources if p != path],
                )
                results.append(ctx)
                candidates[path] = candidate
                baseline.extend(prior)
                passed.extend(after)
            context = {"report": report, "modules": results} if multi else results[0]
        review = self.think(
            "independent_review",
            "Review all edits together, including consistency across modules. You did not write the edit. Independently assess correctness, coverage, test oracle, "
            "upstream compatibility, scope, possible regressions and whether a public draft is safe. "
            'Only if all checks pass return {"verdict":"approve","scope":"local"}. '
            "This is local QA for a draft only. Never assert formal browser QA.",
            context,
        )
        require(review == {"verdict": "approve", "scope": "local"}, "review")
        self.submit(
            next(iter(candidates)),
            candidates if len(candidates) > 1 else next(iter(candidates.values())),
            baseline,
            passed,
        )

    def fix(self, report, path, src, suffix, related):
        context = {
            "report": report,
            "path": path,
            "source": src,
            "related_modules": related,
        }
        plan = self.think(
            "reproduction" + suffix,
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
        self.state.record(self.i, "baseline" + suffix, prior)
        context.update({"tests": plan, "baseline": prior})
        change = self.think(
            "implementation" + suffix,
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
            self.i, "local_qa" + suffix, {"hash": digest(patched), "passed": after}
        )
        context.update({"edit": change, "candidate_results": after})
        return context, patched, prior, after

    def submit(self, path, patched, prior, after):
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
                and not self.state.read(self.i, "discord")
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
    import pwa_selection

    for ticket in intake.candidates():
        if (
            state.take(ticket)
            or state.corroborate(ticket)
            or state.resume_comparison(ticket)
            or (
                isinstance(intake, pwa_selection.Existing)
                and pwa_selection.resume(state, ticket)
            )
        ):
            try:
                job = factory(ticket)
            except Exception:  # noqa: BLE001 - never log provider payloads
                state.status(ticket[0], "held:setup:unavailable")
                return "held:setup:unavailable"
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
        with ExitStack() as stack:

            def factory(ticket):
                reader = stack.enter_context(github_installation())
                return Job(ticket, intake, state, reader, connections(credentials()))

            from pwa_selection import Existing, eligible

            permit = Path("/etc/floorp-steward/approved-2825.json")
            if permit.is_file() and eligible(state):
                approved = Existing(intake)

                def one(ticket):
                    job = factory(ticket)
                    job.intake = approved
                    job.authorized_fixture = json.loads(permit.read_text())
                    return job

                result = tick(approved, state, one)
            else:
                result = tick(intake, state, factory)
        if result == "idle" and intake.running():
            poll(state.db, lambda: github_installation(observe=True))
        print("Steward automatic cycle:", result, flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - never print provider content
        raise SystemExit("Automatic cycle unavailable: " + type(exc).__name__) from None
