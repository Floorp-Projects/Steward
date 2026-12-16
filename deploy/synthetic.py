import json
import signal
import subprocess
import sys
from pathlib import Path

signal.alarm(135)
base = Path("/opt/floorp-steward/sandbox")
cfg = json.loads((base / "config.json").read_text())
cfg["root"]["path"] = str(base / "rootfs")
cfg["process"]["args"] = [
    "/bin/deno",
    "run",
    "--cached-only",
    "--no-prompt",
    "--allow-sys=uid",
    "/opt/steward/deploy/acp_synthetic.ts",
]
args = sys.argv[1:]
if Path.cwd() != Path("/run/steward-synthetic"):
    raise SystemExit("Expected a dedicated transient unit")
marker = Path("/etc/floorp-steward/synthetic-900001.dispatched")
issue = "900001"
gate = []
repair = bool(args) and args[0] in ("--repair", "--live-repair")
if repair:
    cfg["process"]["args"][-1] = "/opt/steward/deploy/trial_acp.ts"
if len(args) == 3 and args[0] in ("--opening", "--live-opening", "--live-repair"):
    _, issue, created = args
    gate = [str(base / "check-test-issue.sh"), "--verify-only", "100000001", issue, created]
    marker = marker.with_name("opening-probe-20261216.dispatched")
    if repair:
        marker = marker.with_name("repair-probe-20261216.dispatched")
    cfg["process"]["args"].append(issue)
elif args == ["--repair"]:
    cfg["process"]["args"].append(issue)
elif args not in ([], ["--live"]):
    raise SystemExit("Invalid mode")
live = bool(args) and args[0] in ("--live", "--live-opening", "--live-repair")
if live and marker.exists():
    raise SystemExit("Already dispatched; not starting the authenticated client")
if gate:
    subprocess.run(gate, check=True, timeout=20)
with Path("config.json").open("x") as config:
    json.dump(cfg, config)
worker = subprocess.Popen(
    [
        "/usr/bin/unshare",
        "--net",
        "--",
        str(base / "runtime/runsc"),
        "--root=" + str(Path.cwd() / "runtime"),
        "--network=none",
        "--ignore-cgroups=true",
        "run",
        "steward-synthetic",
    ],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
agent = None


def send(stream, obj):
    stream.write(json.dumps(obj).encode() + b"\n")
    stream.flush()


def read(stream):
    line = stream.readline(1048577)
    if not line or len(line) > 1048576:
        raise SystemExit("Missing or oversized ACP frame")
    try:
        return json.loads(line)
    except ValueError:
        raise SystemExit("Unexpected ACP output")


try:
    if live:
        agent = subprocess.Popen(
            ["/etc/floorp-steward/devin", "acp-check"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    session = "fixture"
    for i, method in enumerate(["initialize", "session/new", "session/prompt"], 1):
        req = read(worker.stdout)
        if req.get("method") != method or req.get("id") != i:
            raise SystemExit("Unexpected step")
        if i == 2 and req["params"] != {"cwd": "/workspace", "mcpServers": []}:
            raise SystemExit("Unexpected workspace")
        if i == 3:
            prompt = req["params"]["prompt"]
            if (
                len(prompt) != 1
                or req["params"]["sessionId"] != session
                or prompt[0]["type"] != "text"
            ):
                raise SystemExit("Unexpected prompt")
            import hashlib

            ref = '"ref":"' + issue + '/1"'
            text = prompt[0]["text"]
            if text.count(ref) != 1 or req["params"] != {
                "sessionId": session, "prompt": [{"type": "text", "text": text}]
            } or set(req) != {"method", "id", "params", "jsonrpc"} or req["jsonrpc"] != "2.0":
                raise SystemExit("Unexpected envelope")
            fixed = text.replace(ref, '"ref":"900001/1"')
            if (
                hashlib.sha256(fixed.encode()).hexdigest()
                != ("6d2f3b13683c5f10e5e56be7d83a3d4a89fbf7d180f449bbc12164f4e9b2098d"
                    if repair else "101ba6966f1d36343b97d0537e04e6b77e8dadd468894d455b97d09e366b9dc8")
            ):
                if not live:
                    print(
                        "fixture hash",
                        hashlib.sha256(prompt[0]["text"].encode()).hexdigest(),
                    )
                raise SystemExit("Unapproved prompt")
            if gate:
                subprocess.run(gate, check=True, timeout=20)
            if live:
                import os

                with marker.open("x") as record:
                    record.write(issue + "\n")
                    record.flush()
                    os.fsync(record.fileno())
                directory = os.open(marker.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        if agent:
            send(agent.stdin, req)
            while True:
                reply = read(agent.stdout)
                if "method" in reply:
                    if "id" in reply:
                        raise SystemExit("Unsupported callback")
                    if reply["method"] == "session/update":
                        send(worker.stdin, reply)
                    continue
                if reply.get("id") != i:
                    raise SystemExit("Wrong reply")
                if "error" in reply:
                    import re

                    tags = re.findall(
                        "authentication|unauthorized|forbidden|permission|login|network|timeout|quota|billing|credit|unavailable|connection|invalid|rate limit|model|dns|failed|payment|support",
                        str(reply["error"]).lower(),
                    )
                    print(
                        "Rejected",
                        method,
                        "code",
                        int(reply["error"]["code"]),
                        "categories",
                        sorted(set(tags)),
                    )
                    raise SystemExit(2)
                if i == 2:
                    session = reply["result"]["sessionId"]
                break
        else:
            if i == 3:
                send(
                    worker.stdin,
                    {
                        "jsonrpc": "2.0",
                        "method": "session/update",
                        "params": {
                            "sessionId": session,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "??" if repair else "UI_STATE"},
                            },
                        },
                    },
                )
            reply = {
                "jsonrpc": "2.0",
                "id": i,
                "result": [
                    {},
                    {"protocolVersion": 1},
                    {"sessionId": session},
                    {"stopReason": "end_turn"},
                ][i],
            }
        send(worker.stdin, reply)
        print("live" if live else "fixture", method, "acknowledged", flush=True)
    worker.stdin.close()
    code = worker.wait(timeout=12)
    summary = worker.stderr.read()
    if repair:
        expected = b"STEW-VERIFIED export function restore(saved, fallback) { return saved ?? fallback; }"
        if code or summary.splitlines() != [expected]:
            raise SystemExit("Unverified repair")
        print(expected.decode())
    elif code or b"STEW-RESULT UI_STATE exact" not in summary:
        raise SystemExit("Response did not pass classification check")
    else:
        print("UI_STATE", "exact" if b"UI_STATE exact" in summary else "extra-text")
finally:
    if worker.poll() is None:
        worker.kill()
    if agent:
        try:
            agent.stdin.close()
        except BrokenPipeError:
            pass
        try:
            agent.wait(timeout=12)
        except subprocess.TimeoutExpired:
            agent.terminate()
