import base64
import hashlib
import json
import sys
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundary import Held
from ledger import Ledger
from policy import REPO, ROOT, digest, edit
from worker import Job, tick

BASE = "a" * 40
HEAD = "b" * 40
TREE = "c" * 40
PATH = "browser-features/example/calc.ts"
SOURCE = "export function limit(n:number){return n>1?1:n;}\n"
FIXED = SOURCE.replace("n>1?1", "n>2?2")


def blob(s):
    return hashlib.sha1(("blob " + str(len(s)) + "\x00" + s).encode()).hexdigest()


class Demo:
    def __init__(self):
        self.created = "2026-12-16T14:00:00Z"
        self.issue = {
            "number": 77,
            "user": {"type": "User", "id": 12},
            "repository_url": "https://api.github.com" + ROOT,
            "title": "Regression in limit",
            "body": "Return 2 rather than 1 for the upper bound. Preserve values below 2.",
            "assignees": [],
            "comments": 0,
            "labels": [],
            "state": "open",
            "locked": False,
            "created_at": self.created,
            "updated_at": self.created,
        }
        self.writes = []
        self.roles = []
        self.arrange()
        self.stopped = False
        self.approve = True
        self.loss = False

    def arrange(self):
        data = [
            "manual-v1",
            REPO,
            77,
            12,
            "User",
            [],
            self.issue["title"],
            self.issue["body"],
        ]
        self.ticket = (
            77,
            self.created,
            "sha256:" + digest(json.dumps(data, separators=(",", ":"))),
        )

    def candidates(self):
        return [self.ticket]

    def live(self, ticket):
        if self.stopped or ticket != self.ticket:
            raise Held("stopped")

    def running(self):
        return not self.stopped

    def call(self, path, data=None):
        if data:
            self.writes.append(path)
        if path == "/pulls/3363":
            return {
                "number": 3363,
                "merged": False,
                "base": {"ref": "main", "repo": {"full_name": REPO}},
            }
        if path == "/issues/77":
            return self.issue
        if path.startswith(("/issues?", "/git/matching-refs/")):
            return []
        if path == "/git/ref/heads/main":
            return {"object": {"sha": BASE}}
        if path.endswith("?recursive=1"):
            return {
                "sha": BASE,
                "truncated": False,
                "tree": [
                    {
                        "mode": "100644",
                        "type": "blob",
                        "path": PATH,
                        "sha": blob(SOURCE),
                        "size": len(SOURCE),
                    }
                ],
            }
        if path.startswith("/git/blobs/"):
            return {"content": base64.b64encode(SOURCE.encode()), "sha": blob(SOURCE)}
        if path == "/git/commits/" + BASE:
            return {"sha": BASE, "tree": {"sha": TREE}}
        if path == "/git/trees":
            if data["tree"][0]["content"] != FIXED:
                raise AssertionError
            return {"sha": "d" * 40}
        if path == "/git/commits":
            return {"sha": HEAD, "tree": {"sha": "d" * 40}, "parents": [{"sha": BASE}]}
        if path.startswith("/compare/"):
            return {
                "files": [{"filename": PATH, "status": "modified", "sha": blob(FIXED)}],
                "ahead_by": 1,
                "behind_by": 0,
            }
        if path in ("/git/refs", "/git/ref/heads/steward/77"):
            return {"ref": "refs/heads/steward/77", "object": {"sha": HEAD}}
        if path == "/pulls":
            if (
                not data["draft"]
                or data["head"] != "steward/77"
                or data["base"] != "main"
            ):
                raise AssertionError
            if self.loss:
                raise TimeoutError
            return {"number": 78}
        if path == "/pulls/78":
            return {
                "state": "open",
                "draft": True,
                "merged": False,
                "user": {"login": "floorp-steward[bot]"},
                "head": {"ref": "steward/77", "sha": HEAD},
                "base": {"ref": "main", "sha": BASE},
            }
        raise AssertionError(path)

    def ai(self, role, *_):
        self.roles.append(role)
        return {
            "triage": {"decision": "bug", "priority": "normal"},
            "source_selection": {"path": PATH},
            "reproduction": {
                "name": "limit",
                "cases": [{"args": [i], "expected": min(i, 2)} for i in range(4)],
            },
            "implementation": {"before": "n>1?1", "after": "n>2?2"},
            "independent_review": {
                "verdict": "approve" if self.approve else "reject",
                "scope": "local",
            },
        }[role]

    def run(self, state):
        with patch("worker.Delivery"):
            return tick(
                self,
                state,
                lambda t: Job(
                    t,
                    self,
                    state,
                    self.call,
                    None,
                    self.ai,
                    lambda src, *_: [True, True, src == FIXED, src == FIXED],
                    lambda: nullcontext(self.call),
                ),
            )


class Test(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "auto.sqlite"
        self.demo = Demo()

    def open(self):
        state = Ledger(self.path)
        self.addCleanup(state.db.close)
        return state

    def test_new_source_evidence(self):
        self.demo.issue["body"] += " " + PATH
        self.demo.arrange()
        state = self.open()
        state.take(self.demo.ticket)
        state.record(77, "base", BASE)
        state.begin(77, "triage")
        state.status(77, "held:triage:hold_evidence")
        old = self.demo.ai

        def classify(role, *args):
            if role == "source_triage":
                self.assertEqual(args[-1]["current_module"], SOURCE)
                return {"priority": "normal", "decision": "bug"}
            return old(role, *args)

        self.demo.ai = classify
        self.assertEqual(self.demo.run(state), "draft_qa_pending")
        self.assertEqual(self.demo.run(state), "idle")
        self.assertNotIn("triage", self.demo.roles)

    def test_private_hold_no_retry(self):
        state = self.open()
        state.take(self.demo.ticket)
        state.record(77, "base", BASE)
        state.begin(77, "triage")
        state.status(77, "held:triage:hold_sensitive")
        self.assertEqual(self.demo.run(state), "idle")
        self.assertFalse(self.demo.roles)

    def test_compare_route(self):
        from transport import Client

        client = Client("api.github.com", ROOT)
        path = "/compare/" + BASE + "..." + HEAD
        with patch("transport.HTTPSConnection") as https:
            resp = https.return_value.getresponse.return_value
            resp.status = 200
            resp.getheader.return_value = "application/json"
            resp.read.return_value = b"{}"
            self.assertEqual(client(path), {})
            for route, data in [
                (path, {}),
                (path + "/more", None),
                ("/../files", None),
            ]:
                with self.assertRaises(Held):
                    client(route, data)
            https.assert_called_once()

    def test_resume_before_branch(self):
        old = self.demo.call

        def fail(path, data=None):
            if path.startswith("/compare/"):
                raise Held("path")
            return old(path, data)

        self.demo.call = fail
        state = self.open()
        self.assertEqual(self.demo.run(state), "held:publication:path")
        self.assertEqual(self.demo.run(state), "idle")
        state.record(77, "jira", "KAN-9")
        state.record(77, "wiki", "12")
        roles = self.demo.roles.copy()

        def resume(path, data=None):
            if path.startswith("/contents/"):
                return {
                    "path": PATH,
                    "type": "file",
                    "encoding": "base64",
                    "content": base64.b64encode(
                        (FIXED if path.endswith(HEAD) else SOURCE).encode()
                    ).decode(),
                }
            if path == "/git/commits/" + HEAD:
                return {
                    "sha": HEAD,
                    "tree": {"sha": "d" * 40},
                    "parents": [{"sha": BASE}],
                }
            return old(path, data)

        self.demo.call = resume
        self.assertEqual(self.demo.run(self.open()), "draft_qa_pending")
        self.assertEqual(self.demo.run(self.open()), "idle")
        self.assertEqual(roles, self.demo.roles)
        self.assertEqual(
            self.demo.writes, ["/git/trees", "/git/commits", "/git/refs", "/pulls"]
        )

    def multi(self, fail=False, missing=False):
        second = "libs/helpers/limit.ts"
        old = self.demo.call
        role_call = self.demo.ai

        def ai(role, *args):
            if role == "source_selection":
                return {"paths": [PATH, second]}
            if role == "implementation_1" and fail:
                raise Held("rejected")
            if role == "independent_review":
                self.assertEqual(len(args[-1]["modules"]), 2)
            return role_call(role.removesuffix("_0").removesuffix("_1"), *args)

        def api(path, data=None):
            result = old(path, data)
            if path.endswith("?recursive=1"):
                result["tree"].append({**result["tree"][0], "path": second})
            if path == "/git/trees":
                self.assertEqual(
                    {x["path"]: x["content"] for x in data["tree"]},
                    {PATH: FIXED, second: FIXED},
                )
            if path.startswith("/compare/") and not missing:
                result["files"].append({**result["files"][0], "filename": second})
            return result

        self.demo.ai = ai
        self.demo.call = api
        return self.demo.run(self.open())

    def test_five_files_one_draft(self):
        paths = [PATH] + [f"libs/helpers/other{i}.ts" for i in range(4)]
        old = self.demo.call
        model = self.demo.ai

        def ai(role, *args):
            if role == "source_selection":
                return {"paths": paths}
            if role == "independent_review":
                self.assertEqual(len(args[-1]["modules"]), 5)
            return model(role.rsplit("_", 1)[0] if role[-1].isdigit() else role, *args)

        def api(path, data=None):
            result = old(path, data)
            for key in ("tree", "files"):
                if isinstance(result, dict) and type(result.get(key)) is list:
                    result[key].extend(
                        {**result[key][0], ("path" if key == "tree" else "filename"): p}
                        for p in paths[1:]
                    )
            if path == "/git/trees":
                self.assertEqual({x["path"] for x in data["tree"]}, set(paths))
            return result

        self.demo.ai = ai
        self.demo.call = api
        self.assertEqual(self.demo.run(self.open()), "draft_qa_pending")
        self.assertEqual(
            self.demo.writes, ["/git/trees", "/git/commits", "/git/refs", "/pulls"]
        )

    def test_atomic_multi(self):
        self.assertEqual(self.multi(), "draft_qa_pending")
        self.assertEqual(
            self.demo.writes, ["/git/trees", "/git/commits", "/git/refs", "/pulls"]
        )
        self.assertEqual(self.demo.roles.count("independent_review"), 1)
        self.assertEqual(self.demo.run(self.open()), "idle")

    def test_second_failure(self):
        self.assertIn("held:implementation_1", self.multi(fail=True))
        self.assertFalse(self.demo.writes)

    def test_missing_file(self):
        self.assertIn("compare_scope", self.multi(missing=True))
        self.assertNotIn("/git/refs", self.demo.writes)

    def test_rollout(self):
        import browser_qa as qa

        def gh(path):
            if path == "/pulls/3363":
                return {
                    **self.demo.call(path),
                    "merged": True,
                    "merged_at": self.demo.created,
                }
            if path.startswith("/contents/" + qa.SELECTOR + "?"):
                return {"type": "file", "sha": qa.SELECTOR_SHA, "path": qa.SELECTOR}
            name = path.split("?")[0].split("/")[-1]
            return {"type": "file", "sha": qa.FILES[name], "path": qa.PREFIX + name}

        self.assertEqual(qa.marker(self.demo.call, BASE), "")
        self.assertEqual(qa.marker(gh, BASE), "[QA trial] ")

        for filename, previous in (
            ("agentic_qa.yml", "fed105b4c13b1672859dd812595a404ed1f00cd6"),
            ("agentic_qa_pr.yml", "39ed9cb42a763d821053f9380651bde894b79943"),
        ):

            def mixed(path, target=filename, old=previous):
                row = gh(path)
                if f"/{target}?ref=" in path:
                    row["sha"] = old
                return row

            self.assertEqual(qa.rollout(mixed, BASE), "definition_changed")

        def previous_package(path):
            row = gh(path)
            if "/package.yml?ref=" in path:
                row["sha"] = "2a2dd7faa6db9a55c496d2ed8052689150a9f80e"
            return row

        self.assertEqual(qa.marker(previous_package, BASE), "")
        self.assertEqual(qa.marker(lambda p: {**gh(p), "sha": BASE}, BASE), "")
        state = self.open()

        def waiting(path):
            return self.demo.call(path)

        qa.poll(state.db, lambda: nullcontext(waiting), lambda: 1200)
        qa.poll(state.db, lambda: None, lambda: 1400)
        self.assertIn(
            "waiting_merge",
            state.db.execute("SELECT result FROM browser_checks").fetchone()[0],
        )

    def test_native_paths(self):
        import browser_qa as qa

        def required(**edit):
            change = {
                "filename": "browser-features/chrome/common/example/file.ts",
                "status": "modified",
                "patch": "+let x = 3;",
                "changes": 1,
            }
            return qa.desktop_required(lambda _: [change | edit], 9)

        self.assertFalse(required())
        self.assertTrue(
            required(filename="browser-features/chrome/common/pwa/readonlyAddress.ts")
        )
        self.assertTrue(required(patch="+if (isWindows) return;"))
        self.assertTrue(required(changes=2))
        self.assertTrue(required(previous_filename="before.ts"))
        self.assertTrue(qa.desktop_required(lambda _: [], 9))

    def test_native_impact_jobs(self):
        import browser_qa as qa

        names = set(qa.REQUIRED[qa.RUNNER])
        skipped = set()

        def gh(_):
            jobs = [
                {
                    "run_id": 3,
                    "run_attempt": 1,
                    "head_sha": HEAD,
                    "name": name,
                    "conclusion": "skipped" if name in skipped else "success",
                }
                for name in names
            ]
            return {"total_count": len(jobs), "jobs": jobs}

        def gaps(desktop=True):
            return qa.incomplete(gh, qa.RUNNER, 3, 1, HEAD, require_desktop=desktop)

        skipped.add("macos-integration")
        self.assertEqual(gaps(False), [])
        self.assertIn("macos-integration", gaps())
        skipped.clear()
        self.assertIn("Native Runtime / windows-latest", gaps())
        names.add("Native Runtime / windows-latest")
        self.assertIn("Python OS API Auth / windows-latest", gaps(False))
        names.add("Python OS API Auth / windows-latest")
        self.assertEqual(gaps(), [])
        names.add("Native Runtime / ubuntu-24.04-arm")
        skipped.add("Native Runtime / ubuntu-24.04-arm")
        self.assertEqual(gaps(), ["Native Runtime / ubuntu-24.04-arm"])

    def test_browser_checks(self):
        import browser_qa as qa

        repo = {"id": qa.REPOSITORY}
        item = self.demo.call("/pulls/78")
        item["number"] = 78
        item["head"]["repo"] = item["base"]["repo"] = repo
        runs = [
            {
                "id": idx + 1,
                "run_attempt": 1,
                "event": "pull_request",
                "repository": repo,
                "head_repository": repo,
                "head_sha": HEAD,
                "head_branch": "steward/77",
                "pull_requests": [item],
                "path": qa.PREFIX + name,
                "status": "completed",
                "conclusion": "success",
                "display_title": "QA",
            }
            for idx, name in enumerate((qa.PRODUCT, qa.RUNNER, qa.CANDIDATE))
        ]

        def gh(path):
            if path == "/pulls/78/files?per_page=100":
                return [{"filename": "docs/fixture.md", "status": "modified"}]
            if path == "/pulls/78":
                return item
            if path == "/git/ref/heads/main":
                return {"object": {"sha": BASE}}
            if "/attempts/" in path:
                run = int(path.split("/")[3])
                jobs = [
                    {
                        "run_id": run,
                        "run_attempt": 1,
                        "head_sha": HEAD,
                        "name": n,
                        "conclusion": "skipped" if n == skip else "success",
                    }
                    for n in qa.REQUIRED[(qa.PRODUCT, qa.RUNNER, qa.CANDIDATE)[run - 1]]
                ]
                return {"total_count": len(jobs), "jobs": jobs}
            if "/statuses?" in path:
                return []
            if path.startswith("/commits/"):
                return {
                    "sha": HEAD,
                    "total_count": 1,
                    "statuses": [
                        {"context": "Floorp / Agentic QA (shadow)", "state": "success"}
                    ],
                }
            return {"total_count": len(runs), "workflow_runs": runs}

        def phase():
            return qa.inspect(gh, 77, 78, HEAD, BASE)["phase"]

        skip = "pr-trial / pr-trial / macos-arm64"
        self.assertEqual(phase(), "missing_jobs")
        skip = None
        self.assertEqual(phase(), "waiting_formal")
        for shadow, expected in ((True, "blocked_shadow"), (False, "blocked_formal")):
            with patch.object(
                qa,
                "gate_evidence",
                return_value={"gate": None, "formal": "failed", "shadow": shadow},
            ):
                self.assertEqual(phase(), expected)
        runs[1]["conclusion"] = "failure"
        self.assertEqual(phase(), "blocked_ci")
        runs[1]["head_sha"] = BASE
        with self.assertRaises(Held):
            phase()
        item["head"]["sha"] = BASE
        self.assertEqual(phase(), "superseded")
        item["state"] = "closed"
        self.assertEqual(phase(), "closed")

    def test_gate_contract(self):
        import browser_qa as qa

        ctx = "Floorp / Agentic QA"
        status = {
            "id": 9,
            "creator": {"id": 41898282, "login": "github-actions[bot]"},
            "context": ctx,
            "state": "success",
            "target_url": "https://github.com/" + REPO + "/actions/runs/89",
            "description": "All required observations verified",
        }
        names = [
            "qa / plan",
            "qa / Verify every required observation",
            "status",
            "qa / execute / gate / linux-x64",
            "qa / execute / gate / windows-x64",
            "qa / execute / gate / macos-arm64",
        ]

        artifacts = [
            {
                "id": i,
                "name": f"qa-{kind}-89-2",
                "expired": False,
                "size_in_bytes": 42,
                "workflow_run": {
                    "id": 89,
                    "head_sha": BASE,
                    "repository_id": qa.REPOSITORY,
                },
            }
            for i, kind in enumerate(("plan", "adapt", "verdict"), 1)
        ]

        def gh(path):
            if path == "/pulls/3363":
                return {
                    **self.demo.call(path),
                    "merged": True,
                    "merged_at": self.demo.created,
                }
            if path.startswith("/contents/" + qa.SELECTOR + "?"):
                return {"type": "file", "sha": qa.SELECTOR_SHA, "path": qa.SELECTOR}
            if path.startswith("/contents/"):
                name = path.split("?")[0].split("/")[-1]
                return {"type": "file", "path": qa.PREFIX + name, "sha": qa.FILES[name]}
            if "/artifacts?" in path:
                return {"artifacts": artifacts, "total_count": len(artifacts)}
            if "/statuses?" in path:
                return [status]
            if "/jobs?" in path:
                return {
                    "jobs": [
                        {
                            "name": n,
                            "run_id": 89,
                            "run_attempt": 2,
                            "head_sha": BASE,
                            "conclusion": "success",
                        }
                        for n in names
                    ],
                    "total_count": len(names),
                }
            return {
                "id": 89,
                "workflow_id": 457988575,
                "path": qa.PREFIX + "agentic_qa_pr.yml",
                "head_branch": "main",
                "head_sha": BASE,
                "event": "workflow_run",
                "repository": {"id": qa.REPOSITORY},
                "run_attempt": 2,
                "conclusion": "success",
            }

        def outcome():
            return qa.gate_evidence(gh, HEAD, BASE)["formal"]

        self.assertEqual(outcome(), "unverified")
        names.append("independent-review")
        self.assertEqual(outcome(), "unverified")
        names.pop()
        names.extend(
            [
                "qa / Inspect diagnostic and audit follow-up",
                "qa / Revalidate uploaded verdict and current candidate",
                "qa / probe / probe / windows-x64",
            ]
        )
        status["context"] = ctx + " (shadow)"
        self.assertEqual(outcome(), "shadow_only")
        status["context"] = ctx
        self.assertEqual(outcome(), "reported")
        for i in range(len(names)):
            missing = names.pop(i)
            self.assertEqual(outcome(), "unverified", missing)
            names.insert(i, missing)
        names.append("qa / probe / probe / linux-x64")
        self.assertEqual(outcome(), "unverified")
        names.pop()
        self.assertEqual(qa.gate_evidence(gh, HEAD, TREE)["formal"], "stale_main")
        artifacts[-1]["expired"] = True
        self.assertEqual(outcome(), "unverified")
        artifacts[-1]["expired"] = False
        artifacts[-1]["name"] = "qa-verdict-89-1"
        self.assertEqual(outcome(), "unverified")
        artifacts[-1]["name"] = "qa-verdict-89-2"
        artifacts[-1]["workflow_run"]["head_sha"] = HEAD
        with self.assertRaises(Held):
            outcome()
        artifacts[-1]["workflow_run"]["head_sha"] = BASE
        status["state"] = "pending"
        self.assertEqual(outcome(), "pending")
        self.assertNotIn("missing", qa.gate_evidence(gh, HEAD, BASE))
        status["state"] = "failure"
        self.assertEqual(outcome(), "failed")
        status["state"] = "success"
        status["creator"]["id"] = 42
        with self.assertRaises(Held):
            outcome()

    def test_pwa_recovery(self):
        from pwa_selection import BASE, TICKET, eligible, resume

        state = self.open()
        state.take(TICKET)
        state.status(2825, "held:implementation:readonly_plan")
        self.assertFalse(eligible(state))
        for stage in (
            "scope",
            "baseline",
            "triage",
            "priority",
            "jira",
            "wiki",
            "discord",
            "comment",
        ):
            state.record(2825, stage, "recorded")
        state.record(2825, "base", BASE)
        state.record(
            2825,
            "implementation",
            digest(
                json.dumps(
                    {
                        "overlay": "none",
                        "input": "auto",
                        "drag": "drag",
                        "selection": "text",
                    },
                    sort_keys=True,
                )
            ),
        )
        self.assertTrue(eligible(state))
        self.assertTrue(resume(state, TICKET))
        self.assertFalse(resume(state, TICKET))
        state.status(2825, "held:implementation:readonly_plan")
        state.begin(2825, "branch")
        self.assertFalse(eligible(state))

    def test_source_imports(self):
        from policy import source_ok

        source_ok(
            "/**\n * The settings page can import it too.\n */\nexport const x=2;"
        )
        for src in [
            'import {a} from "remote";',
            'import("thing");',
            'export {a} from "./other.ts";',
        ]:
            with self.assertRaises(Held):
                source_ok(src)

    def test_superseded_head_is_not_a_permanent_stop(self):
        import browser_qa as qa

        state = self.open()
        self.assertEqual(self.demo.run(state), "draft_qa_pending")
        with patch("browser_qa.inspect", return_value={"phase": "superseded"}) as check:

            def poll(t):
                qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: t)

            poll(500)
            poll(900)
            check.assert_called_once()
            state.begin(77, "verified_revision")
            poll(1300)
            check.assert_called_once()
            state.save(77, "verified_revision", TREE)
            poll(1700)
            self.assertEqual(check.call_args.args[3:], (TREE, BASE))
            check.return_value = {"phase": "closed"}
            state.record(77, "verified_revision_2", {"head": TREE, "base": HEAD})
            poll(2100)
            self.assertEqual(check.call_args.args[3:], (TREE, HEAD))
            poll(2500)
            self.assertEqual(check.call_count, 3)
            state.record(77, "verified_revision_3", {"head": HEAD, "base": BASE})
            poll(2900)
            self.assertEqual(check.call_count, 4)
            self.assertEqual(check.call_args.args[3:], (HEAD, BASE))

    def test_checked_revision(self):
        import browser_qa as qa

        state = self.open()
        self.assertEqual(self.demo.run(state), "draft_qa_pending")
        state.record(77, "matrix_commit", "f" * 40)
        with patch("browser_qa.inspect", return_value={"phase": "waiting_ci"}) as check:
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 500)
            self.assertEqual(check.call_args.args[3], HEAD)
            state.record(77, "verified_revision", "f" * 40)
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 900)
            self.assertEqual(check.call_args.args[3], "f" * 40)
            state.begin(77, "verified_revision_2")
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 1300)
            self.assertEqual(check.call_args.args[3], "f" * 40)
            state.save(77, "verified_revision_2", "e" * 40)
            check.reset_mock()
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 1700)
            check.assert_called_once()
            self.assertEqual(check.call_args.args[3], "e" * 40)
            state.record(77, "verified_revision_10", "a" * 40)
            state.record(77, "verified_revision_9", "b" * 40)
            state.record(77, "verified_revision_11_pending", "c" * 40)
            state.record(77, "verified_revision_012", "d" * 40)
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 2100)
            self.assertEqual(check.call_args.args[3], "a" * 40)
            state.record(77, "verified_revision_11", {"base": TREE, "head": HEAD})
            qa.poll(state.db, lambda: nullcontext(self.demo.call), lambda: 2500)
            self.assertEqual(check.call_args.args[3:], (HEAD, TREE))
            self.assertEqual(state.read(77, "base"), BASE)
            self.assertEqual(state.read(77, "verified_revision"), "f" * 40)
            self.assertEqual(state.read(77, "commit"), HEAD)

    def test_complete(self):
        state = self.open()
        self.assertEqual(self.demo.run(state), "draft_qa_pending")
        self.assertEqual(state.read(77, "verified_draft"), 78)
        self.assertEqual(self.demo.run(self.open()), "idle")
        self.assertEqual(
            self.demo.writes, ["/git/trees", "/git/commits", "/git/refs", "/pulls"]
        )
        self.assertEqual(
            self.demo.roles,
            [
                "triage",
                "source_selection",
                "reproduction",
                "implementation",
                "independent_review",
            ],
        )

    def test_lost_reply(self):
        self.demo.loss = True
        self.assertIn("held:publication", self.demo.run(self.open()))
        self.assertEqual(self.demo.run(self.open()), "idle")
        self.assertEqual(self.demo.writes.count("/pulls"), 1)

    def test_review(self):
        self.demo.approve = False
        self.assertIn("held:independent_review", self.demo.run(self.open()))
        self.assertFalse(self.demo.writes)

    def test_interrupted(self):
        self.open().take(self.demo.ticket)
        self.assertEqual(self.demo.run(self.open()), "idle")
        self.assertFalse(self.demo.roles)

        self.assertEqual(
            self.open().db.execute("SELECT status FROM cases").fetchone()[0],
            "interrupted",
        )

    def test_setup_failure(self):
        def unavailable(_ticket):
            raise TimeoutError

        self.assertEqual(
            tick(self.demo, self.open(), unavailable), "held:setup:unavailable"
        )
        self.assertEqual(self.demo.run(self.open()), "idle")

    def test_generic_hold_does_not_retry(self):
        state = self.open()
        state.take(self.demo.ticket)
        state.record(77, "base", BASE)
        state.begin(77, "triage")
        state.status(77, "held:triage:review_hold")
        self.assertEqual(self.demo.run(self.open()), "idle")

    def test_sensitive(self):
        self.demo.issue["body"] += " This is a security report"
        self.demo.arrange()
        self.assertIn("private", self.demo.run(self.open()))
        self.assertFalse(self.demo.roles)

    def test_assigned(self):
        self.demo.issue["assignees"] = [{}]
        self.assertIn("superseded", self.demo.run(self.open()))
        self.assertFalse(self.demo.roles)

    def test_stop(self):
        self.demo.stopped = True
        self.assertEqual(self.demo.run(self.open()), "stopped")
        self.assertFalse(self.demo.roles)

    def test_change(self):
        self.demo.issue["title"] += "!"
        self.assertIn("changed", self.demo.run(self.open()))
        self.assertFalse(self.demo.roles)

    def test_partial_identifier(self):
        with self.assertRaises(Held):
            edit("export const getValue = 5;", {"before": "Val", "after": "true"})

    def test_scope(self):
        with self.assertRaises(Held):
            edit(SOURCE, {"before": "n>1", "after": "newCall(n)"})


if __name__ == "__main__":
    unittest.main()
