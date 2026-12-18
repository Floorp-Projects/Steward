"""Observe trusted workflow revisions and browser checks. Never approve a deployment."""

import json
import re
import time

from boundary import require
from policy import REPO, SHA

FILES = {
    "agentic_qa.yml": "c22f0de39284859aa004ada6d74e1a82c684a347",
    "agentic_qa_pr.yml": "a76a27d9af144bbb608439aa61e18d5370a8b094",
    "agentic_qa_product.yml": "3d40407de47ec0044cf8c74e3ae9b78378a27b75",
    "package.yml": "75be725ae779d5562e156f8cc5672e66d4a44163",
    "pr_qa_candidate.yml": "ae143539629e866742f93901dff212e9e50427b5",
    "colocated_runner_test.yml": "50027cdcd1f2b489e8f9680482f71512d3f83f10",
    "firefox_product_gate.yml": "27a3623db04e7df5819e2816ad7cba5f2eabe759",
}
TARGETS = ("windows-x64", "linux-x64", "macos-arm64")
PREFIX = ".github/workflows/"
SELECTOR = ".github/scripts/native_ci.py"
SELECTOR_SHA = "395b3fcb245f5162b4bd6e2284f548fa6306d11e"
PRODUCT = "firefox_product_gate.yml"
RUNNER = "colocated_runner_test.yml"
CANDIDATE = "pr_qa_candidate.yml"
REPOSITORY = 437505831


REQUIRED = {
    PRODUCT: {
        "Get the latest Daily Debug Runtime",
        "product assemble (linux-x86_64)",
        "firefox-product-cohort (linux-x86_64)",
    },
    RUNNER: {
        "smoke",
        "floorp-build",
        "Native Runtime / ubuntu-24.04",
        "Native Runtime / macos-latest",
        "macos-integration",
        "Python OS API Auth / ubuntu-24.04",
        "Windows Native Token / Debug",
        "Windows Native Token / Release",
    },
    CANDIDATE: {
        "QA contract tests",
        "pr-trial / trial-plan",
        "pr-trial / verify-trial",
        *("pr-trial / pr-trial / " + target for target in TARGETS),
        *(
            "package (" + target + ") / main"
            for target in ("Windows-x64", "Linux-x64", "macOS-x64")
        ),
    },
}


def desktop_required(gh, pr):
    # Only allow the reduced matrix for a complete, unambiguous low-impact
    # comparison. Missing patches, renamed files and large lists fail closed.
    files = gh(f"/pulls/{pr}/files?per_page=100")
    if not isinstance(files, list) or not 0 < len(files) < 100:
        return True
    for change in files:
        path = change["filename"].lower()
        if change.get("previous_filename") or change["status"] not in (
            "added",
            "modified",
            "removed",
        ):
            return True
        if path.endswith(".md") or path.startswith(("docs/", "i18n/", "_qa/")):
            continue
        if not path.startswith(
            (
                "browser-features/pages-",
                "browser-features/chrome/common/",
                "browser-features/skin/",
                "tools/agentic_qa/",
            )
        ):
            return True
        if re.search(
            r"macos|darwin|app[-_]?shim|web[-_]?app|pwa|windows|win32|native|runtime|signing|notari[sz]|profile[-_]token|window-drag|os[-_]api",
            path,
        ):
            return True
        if path.startswith("browser-features/"):
            patch = change.get("patch") or ""
            lines = [
                line[1:] for line in patch.splitlines() if line.startswith(("+", "-"))
            ]
            if (
                not lines
                or len(lines) != change.get("changes")
                or any(
                    re.search(
                        r"macos|macintel|darwin|xp_(macosx|win)|win32|winnt|ismac|iswindows|['\"]mac['\"]",
                        line,
                        re.IGNORECASE,
                    )
                    for line in lines
                )
            ):
                return True
    return False


def incomplete(gh, workflow, run, attempt, head, *, require_desktop=True):
    require(
        type(run) is int and run > 0 and type(attempt) is int and attempt > 0, "attempt"
    )
    page = gh(f"/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100")
    require(page["total_count"] == len(page["jobs"]) < 100, "jobs")
    required = REQUIRED[workflow].copy()
    if workflow == RUNNER:
        # #3359 runs ARM Linux on full builds. On PRs smoke chooses the native
        # matrix, and macos-latest validates the selection even when skipped.
        names = {j["name"] for j in page["jobs"]}
        windows = {
            "Native Runtime / windows-latest",
            "Python OS API Auth / windows-latest",
        }
        if require_desktop or names & windows:
            required.update(windows)
        if "Native Runtime / ubuntu-24.04-arm" in names:
            required.add("Native Runtime / ubuntu-24.04-arm")
    seen = {}
    for j in page["jobs"]:
        if j["name"] not in required:
            continue
        require(
            j["run_id"] == run
            and j["run_attempt"] == attempt
            and j["head_sha"] == head
            and j["name"] not in seen,
            "job_binding",
        )
        seen[j["name"]] = j["conclusion"]
    if (
        workflow == RUNNER
        and not require_desktop
        and seen.get("macos-integration") == "skipped"
    ):
        required.remove("macos-integration")
    return sorted(name for name in required if seen.get(name) != "success")


def rollout(gh, base):
    require(SHA.fullmatch(base), "base")
    pr = gh("/pulls/3363")
    require(
        pr["number"] == 3363
        and pr["base"]["ref"] == "main"
        and pr["base"]["repo"]["full_name"] == REPO,
        "origin",
    )
    if pr["merged"] is not True or not pr.get("merged_at"):
        return "waiting_merge"
    for name, sha in FILES.items():
        obj = gh("/contents/" + PREFIX + name + "?ref=" + base)
        if obj["type"] != "file" or obj["sha"] != sha or obj["path"] != PREFIX + name:
            return "definition_changed"
    selector = gh("/contents/" + SELECTOR + "?ref=" + base)
    if (selector["type"], selector["path"], selector["sha"]) != (
        "file",
        SELECTOR,
        SELECTOR_SHA,
    ):
        return "definition_changed"
    return "trial_ready"


def marker(gh, base):
    return "[QA trial] " if rollout(gh, base) == "trial_ready" else ""


def gate_evidence(gh, head, base):
    # Combined status omits creator. The per-commit history supplies the actor.
    history = gh("/commits/" + head + "/statuses?per_page=100")
    require(type(history) is list and len(history) < 100, "status_history")
    formal = "Floorp / Agentic QA"
    for status in history:
        if status["context"] not in (formal, formal + " (shadow)"):
            continue
        shadow = status["context"] != formal
        match = re.fullmatch(
            "https://github.com/" + REPO + "/actions/runs/([1-9][0-9]*)",
            status.get("target_url") or "",
        )
        require(
            match
            and status["creator"]["login"] == "github-actions[bot]"
            and status["creator"]["id"] == 41898282,
            "status_origin",
        )
        link = int(match[1])
        route = "/actions/runs/" + str(link)
        gate = gh(route)
        require(
            gate["id"] == link
            and gate["workflow_id"] == 457988575
            and gate["path"] == PREFIX + "agentic_qa_pr.yml"
            and gate["head_branch"] == "main"
            and gate["event"] == "workflow_run"
            and gate["repository"]["id"] == REPOSITORY
            and SHA.fullmatch(gate["head_sha"]),
            "gate_binding",
        )
        if gate["head_sha"] != base:
            return {"gate": link, "status_id": status["id"], "formal": "stale_main"}
        attempt = gate["run_attempt"]
        # The requested event publishes its own pending status. No diagnostic
        # job is expected until the separate completion workflow runs.
        if status["state"] == "pending":
            return {
                "gate": link,
                "attempt": attempt,
                "status_id": status["id"],
                "shadow": shadow,
                "formal": "pending",
            }
        page = gh(f"{route}/attempts/{attempt}/jobs?per_page=100")
        require(page["total_count"] == len(page["jobs"]) < 100, "gate_jobs")
        must = {
            "qa / plan",
            "qa / Inspect diagnostic and audit follow-up",
            "qa / Verify every required observation",
            "qa / Revalidate uploaded verdict and current candidate",
            "status",
            *("qa / execute / gate / " + os for os in TARGETS),
        }
        # The signed plan selects one diagnostic target. All three execute later.
        probes = [
            j["name"] for j in page["jobs"] if j["name"].startswith("qa / probe /")
        ]
        if len(probes) == 1 and probes[0] in {
            "qa / probe / probe / " + t for t in TARGETS
        }:
            must.add(probes[0])
        else:
            must.add("exactly one supported diagnostic probe")
        seen = {}
        for job in page["jobs"]:
            name = job["name"]
            if name not in must:
                continue
            require(
                job["run_id"] == link
                and job["run_attempt"] == attempt
                and job["head_sha"] == base
                and name not in seen,
                "gate_job_binding",
            )
            seen[name] = job["conclusion"]
        gaps = sorted(n for n in must if seen.get(n) != "success")
        evidence = {
            "gate": link,
            "attempt": attempt,
            "status_id": status["id"],
            "missing": gaps,
            "shadow": shadow,
            "formal": "failed"
            if status["state"] in ("failure", "error")
            else "unverified",
        }
        if (
            not gaps
            and gate["conclusion"] == "success"
            and status["state"] == "success"
            and status["description"] == "All required observations verified"
        ):
            if rollout(gh, base) != "trial_ready":
                evidence["missing"].append("reviewed workflow revision")
                return evidence
            artifacts = gh(f"{route}/artifacts?per_page=100")
            require(
                artifacts["total_count"] == len(artifacts["artifacts"]) < 100,
                "artifacts",
            )
            ids = {}
            for kind in ("plan", "adapt", "verdict"):
                name = f"qa-{kind}-{link}-{attempt}"
                matches = [a for a in artifacts["artifacts"] if a["name"] == name]
                if len(matches) != 1:
                    evidence["missing"].append(name)
                    continue
                a = matches[0]
                binding = a["workflow_run"]
                require(
                    binding["id"] == link
                    and binding["head_sha"] == base
                    and binding["repository_id"] == REPOSITORY
                    and type(a["id"]) is int
                    and a["id"] > 0
                    and a["id"] not in ids.values(),
                    "artifact_binding",
                )
                if a["expired"] is not False or a["size_in_bytes"] <= 0:
                    evidence["missing"].append(name)
                    continue
                ids[kind] = a["id"]
            evidence["artifacts"] = ids
            if not evidence["missing"]:
                evidence["formal"] = "shadow_only" if shadow else "reported"
        return evidence
    return {"formal": "absent", "gate": None}


def inspect(gh, i, pr, head, base):
    require(
        type(pr) is int and pr > 0 and SHA.fullmatch(head) and SHA.fullmatch(base),
        "binding",
    )

    def current():
        item = gh("/pulls/" + str(pr))
        if item["state"] != "open" or item["merged"]:
            return "closed"
        if not (
            item["number"] == pr
            and item["head"]["ref"] == f"steward/{i}"
            and item["head"]["sha"] == head
            and item["base"]["sha"] == base
            and item["base"]["ref"] == "main"
            and item["head"]["repo"]["id"] == item["base"]["repo"]["id"] == REPOSITORY
            and item["user"]["login"] == "floorp-steward[bot]"
        ):
            return "superseded"
        return ""

    state = current()
    if state:
        return {"phase": state}
    runs = gh("/actions/runs?event=pull_request&head_sha=" + head + "&per_page=100")
    require(len(runs["workflow_runs"]) == runs["total_count"] < 100, "runs")
    evidence = {}
    for r in runs["workflow_runs"]:
        path = r["path"]
        if path not in [PREFIX + n for n in (PRODUCT, RUNNER, CANDIDATE)] or r[
            "display_title"
        ] in ("Metadata only", "Unrelated edit"):
            continue
        require(
            r["event"] == "pull_request"
            and r["repository"]["id"] == r["head_repository"]["id"] == REPOSITORY
            and r["head_sha"] == head
            and r["head_branch"] == f"steward/{i}"
            and any(
                p["number"] == pr
                and p["head"]["sha"] == head
                and p["base"]["sha"] == base
                for p in r["pull_requests"]
            ),
            "run_binding",
        )
        name = path.removeprefix(PREFIX)
        require(name not in evidence, "duplicate_run")
        evidence[name] = [r["id"], r["run_attempt"], r["status"], r["conclusion"]]
    statuses = gh("/commits/" + head + "/status?per_page=100")
    require(
        statuses["sha"] == head
        and statuses["total_count"] == len(statuses["statuses"]) < 100,
        "statuses",
    )
    # A later protected main can attest the merge of an older common ancestor.
    # Keep the original base for the candidate run. Never trust a stale main gate.
    main = gh("/git/ref/heads/main")["object"]["sha"]
    require(SHA.fullmatch(main), "main")
    audit = gate_evidence(gh, head, main)
    if audit["gate"]:
        require(
            any(x["id"] == audit["status_id"] for x in statuses["statuses"]),
            "status_changed",
        )
    gaps = {
        name: incomplete(
            gh,
            name,
            v[0],
            v[1],
            head,
            require_desktop=name == RUNNER and desktop_required(gh, pr),
        )
        for name, v in evidence.items()
        if v[2] == "completed"
    }
    phase = "waiting_ci"
    if any(v[2] == "completed" and v[3] != "success" for v in evidence.values()):
        phase = "blocked_ci"
    elif any(gaps.values()):
        phase = "missing_jobs"
    elif all(
        n in evidence and evidence[n][2:] == ["completed", "success"]
        for n in (PRODUCT, RUNNER, CANDIDATE)
    ):
        if audit["formal"] == "reported":
            require(gh("/git/ref/heads/main")["object"]["sha"] == main, "main_changed")
            phase = "gate_reported"
        elif audit["formal"] == "failed":
            phase = "blocked_shadow" if audit["shadow"] else "blocked_formal"
        elif audit["formal"] == "shadow_only":
            phase = "shadow_only"
        else:
            phase = "waiting_formal"
    return {
        "phase": current() or phase,
        "runs": evidence,
        "incomplete": gaps,
        **audit,
    }


def poll(db, connect, clock=time.time):
    # This observer has no write capability on GitHub. Never modify the case ledger.
    db.execute(
        "CREATE TABLE IF NOT EXISTS browser_checks(issue INTEGER PRIMARY KEY,observed INTEGER,result TEXT)"
    )
    now = int(clock())

    def save(i, data):
        db.execute(
            "INSERT OR REPLACE INTO browser_checks VALUES(?,?,?)",
            (i, now, json.dumps(data)),
        )

    row = db.execute("SELECT observed FROM browser_checks WHERE issue=0").fetchone()
    if row and 0 <= now - row[0] < 300:
        return
    with connect() as gh:
        base = gh("/git/ref/heads/main")["object"]["sha"]
        save(0, {"phase": rollout(gh, base), "base": base})
        for i, pr, head, parent in db.execute("""
            SELECT c.issue,p.receipt,COALESCE(v.receipt,h.receipt),b.receipt FROM cases c
            JOIN events p ON p.issue=c.issue AND p.stage='verified_draft'
            JOIN events h ON h.issue=c.issue AND h.stage='commit'
            JOIN events b ON b.issue=c.issue AND b.stage='base'
            LEFT JOIN events v ON v.rowid=(
                SELECT r.rowid FROM events r WHERE r.issue=c.issue AND r.receipt IS NOT NULL
                AND (r.stage='verified_revision' OR (
                    r.stage='verified_revision_' || CAST(substr(r.stage,length('verified_revision_')+1) AS INTEGER)
                    AND CAST(substr(r.stage,length('verified_revision_')+1) AS INTEGER) >= 2
                ))
                ORDER BY CAST(substr(r.stage,length('verified_revision_')+1) AS INTEGER) DESC LIMIT 1
            )
            LEFT JOIN browser_checks q ON q.issue=c.issue
            WHERE p.receipt IS NOT NULL AND (
                q.issue IS NULL OR json_extract(q.result,'$.phase') NOT IN ('closed','superseded')
                OR json_extract(q.result,'$.head') IS NOT COALESCE(
                    json_extract(v.receipt,'$.head'),json_extract(v.receipt,'$'),json_extract(h.receipt,'$'))
                OR json_extract(q.result,'$.base') IS NOT COALESCE(
                    json_extract(v.receipt,'$.base'),json_extract(b.receipt,'$'))
            )
            ORDER BY COALESCE(q.observed,0),c.issue LIMIT 6
        """).fetchall():
            revision = json.loads(head)
            try:
                # Later verified updates can incorporate main. The original base
                # receipt remains immutable, as do all previously observed heads.
                if isinstance(revision, dict):
                    require(set(revision) == {"base", "head"}, "revision")
                    pinned_base = revision["base"]
                    pinned_head = revision["head"]
                else:
                    pinned_base, pinned_head = json.loads(parent), revision
                result = inspect(gh, i, json.loads(pr), pinned_head, pinned_base)
                result["base"] = pinned_base
            except Exception:  # noqa: BLE001 - discard stale observations on transport failure
                result = {"phase": "unverified"}
            result["head"] = (
                revision.get("head") if isinstance(revision, dict) else revision
            )
            save(i, result)
