"""Run one synthetic repair after verified GitHub webhook delivery."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import time

directory = Path("/opt/floorp-steward/github-check")
sandbox = Path("/opt/floorp-steward/sandbox")
trial = runpy.run_path(str(directory / "trial_publish.py"))
require = trial["require"]


def public(path):
    from http.client import HTTPSConnection
    conn = HTTPSConnection("api.github.com", timeout=10)
    try:
        conn.request("GET", trial["root"] + path,
                     headers={"User-Agent": "Floorp-Steward-Trial", "Cache-Control": "no-cache"})
        reply = conn.getresponse()
        require(reply.status == 200)
        raw = reply.read(1048577)
        require(len(raw) <= 1048576)
        return json.loads(raw)
    finally:
        conn.close()


def validate(issue, created):
    trial["verify_issue"](public("/issues/" + issue), int(issue), created)
    ref = public("/git/ref/heads/main")
    require(ref["ref"] == "refs/heads/main")
    sha = ref["object"]["sha"]
    require(re.fullmatch("[0-9a-f]{40}", sha))
    return sha


def receipt(issue, created):
    return subprocess.run([str(sandbox / "check-test-issue.sh"), "--verify-only",
                           "100000001", issue, created], timeout=24,
                          capture_output=True).returncode == 0


def unit(name, *settings):
    args = ["systemd-run", "--unit=steward-" + name, "--quiet", "--pipe", "--wait", "--collect"]
    for setting in settings:
        args.extend(["-p", setting])
    return args


def check_code(code, success):
    args = unit("trial-test", "DynamicUser=yes", "PrivateNetwork=yes", "PrivateTmp=yes",
                "ProtectHome=yes", "ProtectSystem=strict", "RuntimeMaxSec=15", "MemoryMax=512M")
    args += ["-E", "DENO_DIR=/tmp/deno", "-E", "DENO_NO_UPDATE_CHECK=1",
             "/opt/floorp-steward/releases/8c0c6856f427/bin/deno", "run",
             "--cached-only", "--no-prompt", "-"]
    ret = subprocess.run(args, input=code.encode(), timeout=20, capture_output=True)
    if success:
        require(ret.returncode == 0)
    else:
        require(ret.returncode != 0 and b"AssertionError" in ret.stderr)


def run(issue, created):
    require(os.geteuid() == 0 and re.fullmatch("[1-9][0-9]{0,9}", issue))
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", created))
    require(not Path("/var/lib/steward-publish-trial/started").exists())
    for _ in range(30):
        if receipt(issue, created):
            break
        time.sleep(2)
    else:
        raise RuntimeError("No opening")
    base = validate(issue, created)
    print("Signed opening and exact public fixture verified", base, flush=True)
    check_code(trial["content"].replace("??", "||"), False)
    args = unit("synthetic", "MemoryMax=4G", "MemorySwapMax=0", "CPUQuota=200%",
                "TasksMax=256", "RuntimeMaxSec=150", "RuntimeDirectory=steward-synthetic",
                "RuntimeDirectoryMode=0700", "WorkingDirectory=/run/steward-synthetic",
                "PrivateTmp=yes")
    args += ["/usr/bin/python3", "-I", str(sandbox / "synthetic.py"),
             "--live-repair", issue, created]
    result = subprocess.run(args, capture_output=True, timeout=165)
    require(result.returncode == 0 and result.stdout.decode().splitlines() == [
        "live initialize acknowledged", "live session/new acknowledged",
        "live session/prompt acknowledged", "STEW-VERIFIED " + trial["source"]])
    check_code(trial["content"], True)
    print("Devin edit matched reviewed source. Baseline failed, corrected file passed", flush=True)
    require(receipt(issue, created) and validate(issue, created) == base)
    proof = Path("/run/steward-trial-proof")
    proof.mkdir(mode=0o755)
    with (proof / "result.json").open("x") as out:
        json.dump([issue, created, base, trial["source"],
                   hashlib.sha256(trial["content"].encode()).hexdigest()], out)
    os.chmod(proof / "result.json", 0o644)
    args = unit("publish-trial", "DynamicUser=yes", "UMask=0077", "PrivateTmp=yes",
                "ProtectSystem=strict", "ProtectHome=yes", "LimitCORE=0", "RuntimeMaxSec=120",
                "StateDirectory=steward-publish-trial", "StateDirectoryMode=0700",
                "WorkingDirectory=/var/lib/steward-publish-trial",
                "LoadCredential=app.pem:/etc/floorp-steward/github-app.pem")
    args += ["/usr/bin/python3", "-I", str(directory / "trial_publish.py"), issue, created, base]
    subprocess.run(args, check=True, timeout=130)


if __name__ == "__main__":
    run(*sys.argv[1:])
