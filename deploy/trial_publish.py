"""One approved public integration trial. Never enable as a general writer."""
import hashlib
import json
import os
import re
import runpy
import sys
from pathlib import Path

gh = runpy.run_path(str(Path(__file__).with_name("github_app_check.py")))
require = gh["require"]
repo = gh["REPO"]
root = "/repos/" + repo
title = "[Steward integration test] Preserve explicit values when restoring a preference"
body = "Authorized synthetic test of Floorp Steward. This is a fictional example, not a product defect. No maintainer action is needed. The test issue and draft PR will be closed after verification.\n\nIn this isolated JavaScript example, `function restore(saved, fallback) { return saved || fallback; }` replaces false, 0 and an empty string with the fallback. Preserve those values. Only null or undefined should use the fallback."
source = "export function restore(saved, fallback) { return saved ?? fallback; }"
path = "steward-trial/restore.test.mjs"
tests = """import { strictEqual } from "node:assert";

for (const value of [false, 0, "", true, 12, "open"]) {
  strictEqual(restore(value, "default"), value);
}
strictEqual(restore(null, "default"), "default");
strictEqual(restore(undefined, "default"), "default");
"""
content = "// Synthetic Steward integration trial only. Do not merge.\n" + source + "\n\n" + tests


def verify_issue(data, issue, created):
    require(data["number"] == issue and data["state"] == "open"
            and data["created_at"] == created == data["updated_at"]
            and data["title"] == title and data["body"].replace("\r\n", "\n") == body
            and data["user"]["login"].lower() == "ryosuke-asano"
            and data["repository_url"] == "https://api.github.com" + root
            and "pull_request" not in data and data["assignees"] == []
            and not data["locked"] and data["comments"] == 0)


def record(stage, value):
    with Path(stage).open("x") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    if os.name == "nt":  # local tests only; deployment is Linux
        return
    fd = os.open(".", os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def publish(call, issue, created, base, verified):
    require(verified == source and re.fullmatch("[a-f0-9]{40}", base))
    branch = "steward/" + str(issue)
    ref = "refs/heads/" + branch

    def current():
        verify_issue(call("GET", "/issues/" + str(issue)), issue, created)
        main = call("GET", "/git/ref/heads/main")
        require(main["ref"] == "refs/heads/main" and main["object"]["sha"] == base)

    current()
    require(call("GET", "/git/matching-refs/heads/" + branch) == [])
    parent = call("GET", "/git/commits/" + base)
    require(parent["sha"] == base)
    tree = parent["tree"]["sha"]
    entries = call("GET", "/git/trees/" + tree)
    require(entries["sha"] == tree and not entries["truncated"]
            and all(e["path"].lower() != path.split("/")[0] for e in entries["tree"]))
    record("started", [issue, created, base, hashlib.sha256(content.encode()).hexdigest()])
    new = call("POST", "/git/trees", {"base_tree": tree, "tree": [
        {"path": path, "mode": "100644", "type": "blob", "content": content}]})
    commit = call("POST", "/git/commits", {"message": "Test Steward restore semantics (do not merge)",
                                          "parents": [base], "tree": new["sha"]})
    sha = commit["sha"]
    require(re.fullmatch("[a-f0-9]{40}", sha) and sha != base and
            commit["tree"]["sha"] == new["sha"] and [p["sha"] for p in commit["parents"]] == [base])
    record("commit", sha)
    current()
    record("ref-dispatched", ref)
    result = call("POST", "/git/refs", {"ref": ref, "sha": sha})
    require(result["ref"] == ref and result["object"]["sha"] == sha)

    def check_ref():
        live = call("GET", "/git/ref/heads/" + branch)
        require(live["ref"] == ref and live["object"]["sha"] == sha)

    current()
    check_ref()
    record("draft-dispatched", sha)
    pr = call("POST", "/pulls", {"title": "[Steward test] Preserve explicit preferences (do not merge)",
        "head": branch, "base": "main", "draft": True, "maintainer_can_modify": False,
        "body": "Floorp Steward (Bot) · Synthetic integration test for #" + str(issue) +
        ".\n\nOne isolated example. The previous fallback lost false, 0 and the empty string. "
        "All eight local checks passed after the fix. No product changes. "
        "Formal QA is pending and was not run. Do not merge."})
    number = pr["number"]
    require(type(number) is int and number > 0)
    record("pull", number)
    live = call("GET", "/pulls/" + str(number))
    require(live["state"] == "open" and live["draft"] is True and not live["merged"]
            and live["user"]["login"] == "floorp-steward[bot]"
            and live["base"]["ref"] == "main" and live["head"]["ref"] == branch
            and live["head"]["repo"]["full_name"] == repo and live["head"]["sha"] == sha)
    check_ref()
    record("verified", number)
    print("Verified draft", number, sha)


def verify_directory(expected):
    # DynamicUser may expose /var/lib/private instead of the public symlink.
    require(Path.cwd().samefile(expected))


def main():
    issue, created, base = sys.argv[1:]
    require(issue.isdigit() and str(int(issue)) == issue and int(issue) > 0)
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", created))
    verify_directory("/var/lib/steward-publish-trial")
    require(not Path("started").exists())
    proof = json.loads(Path("/run/steward-trial-proof/result.json").read_text())
    require(proof == [issue, created, base, source, hashlib.sha256(content.encode()).hexdigest()])
    api = gh["api"]
    jwt = gh["sign"]()
    target = "/app/installations/" + str(gh["INSTALLATION"])
    gh["verify_installation"](api("GET", target, jwt, 200))
    rights = {"issues": "read", "contents": "write", "pull_requests": "write", "metadata": "read"}
    grant = api("POST", target + "/access_tokens", jwt, 201,
                {"repositories": ["Floorp"], "permissions": rights})
    token = grant["token"]
    try:
        require(grant["permissions"] == rights)
        gh["verify_scope"](api("GET", "/installation/repositories?per_page=2", token, 200))

        def call(method, route, data=None):
            return api(method, root + route, token, 201 if method == "POST" else 200, data)

        publish(call, int(issue), created, base, proof[3])
    finally:
        api("DELETE", "/installation/token", token, 204)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        raise SystemExit("Trial held. Inspect the stage markers, never replay.") from None
