"""Observe trusted workflow revisions and browser checks. Never approve a deployment."""

import json
import re
import time

from boundary import require
from policy import REPO, SHA

FILES = {
    "agentic_qa.yml": "cf15aca89c6cf28f8f4cd5f016bdc8df3b836053",
    "agentic_qa_pr.yml": "82f3298cb6ca5845c6fde9cfe7cd5ef4fd7fa304",
    "agentic_qa_product.yml": "3bbc83ac4df9562b1d915da40bd87341a8b38675",
    "package.yml": "75be725ae779d5562e156f8cc5672e66d4a44163",
    "pr_qa_candidate.yml": "406286b28ff68f522e3d83ed37762ffe3c3b4de4",
}
PREFIX = ".github/workflows/"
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
        *(
            "Native Runtime / " + os
            for os in (
                "ubuntu-24.04",
                "windows-latest",
                "macos-latest",
                "ubuntu-24.04-arm",
            )
        ),
    },
    CANDIDATE: {
        "QA contract tests",
        "pr-trial / trial-plan",
        "pr-trial / verify-trial",
        *(
            "pr-trial / pr-trial / " + target
            for target in ("windows-x64", "linux-x64", "macos-arm64")
        ),
        *(
            "package (" + target + ") / main"
            for target in ("Windows-x64", "Linux-x64", "macOS-x64")
        ),
    },
}


def incomplete(gh, workflow, run, attempt, head):
    require(
        type(run) is int and run > 0 and type(attempt) is int and attempt > 0, "attempt"
    )
    page = gh(f"/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100")
    require(page["total_count"] == len(page["jobs"]) < 100, "jobs")
    seen = {}
    for j in page["jobs"]:
        if j["name"] not in REQUIRED[workflow]:
            continue
        require(
            j["run_id"] == run
            and j["run_attempt"] == attempt
            and j["head_sha"] == head
            and j["name"] not in seen,
            "job_binding",
        )
        seen[j["name"]] = j["conclusion"]
    return sorted(name for name in REQUIRED[workflow] if seen.get(name) != "success")


def rollout(gh, base):
    require(SHA.fullmatch(base), "base")
    pr = gh("/pulls/3312")
    require(
        pr["number"] == 3312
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
            and gate["head_sha"] == base,
            "gate_binding",
        )
        attempt = gate["run_attempt"]
        page = gh(f"{route}/attempts/{attempt}/jobs?per_page=100")
        require(page["total_count"] == len(page["jobs"]) < 100, "gate_jobs")
        must = {
            "qa / plan",
            "qa / Verify every required observation",
            "status",
            *(
                "qa / execute / gate / " + os
                for os in ("linux-x64", "windows-x64", "macos-arm64")
            ),
        }
        if not shadow:
            must.add("independent-review")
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
            "formal": "unverified",
        }
        if (
            not gaps
            and gate["conclusion"] == "success"
            and status["state"] == "success"
            and status["description"] == "All required observations verified"
        ):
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
        if (
            path not in [PREFIX + n for n in (PRODUCT, RUNNER, CANDIDATE)]
            or r["display_title"] == "Metadata only"
        ):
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
    audit = gate_evidence(gh, head, base)
    if audit["gate"]:
        require(
            any(x["id"] == audit["status_id"] for x in statuses["statuses"]),
            "status_changed",
        )
    gaps = {
        name: incomplete(gh, name, v[0], v[1], head)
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
        phase = (
            "pending_independent_evidence"
            if audit["formal"] == "reported"
            else "waiting_formal"
        )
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
            WHERE p.receipt IS NOT NULL AND (q.issue IS NULL OR json_extract(q.result,'$.phase') NOT IN ('closed','superseded'))
            ORDER BY COALESCE(q.observed,0),c.issue LIMIT 6
        """).fetchall():
            try:
                result = inspect(
                    gh, i, json.loads(pr), json.loads(head), json.loads(parent)
                )
            except Exception:  # noqa: BLE001 - discard stale observations on transport failure
                result = {"phase": "unverified"}
            result["head"] = json.loads(head)
            save(i, result)
