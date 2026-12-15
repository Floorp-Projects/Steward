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
if Path.cwd() != Path("/run/steward-synthetic") or sys.argv[1:] not in ([], ["--live"]):
    raise SystemExit("Expected a dedicated transient unit")
with Path("config.json").open("x") as config:
    json.dump(cfg, config)
live = sys.argv[1:] == ["--live"]
if live and Path("/etc/floorp-steward/synthetic-900001.dispatched").exists():
    raise SystemExit("Already dispatched; not starting the authenticated client")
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

            if (
                hashlib.sha256(prompt[0]["text"].encode()).hexdigest()
                != "101ba6966f1d36343b97d0537e04e6b77e8dadd468894d455b97d09e366b9dc8"
            ):
                if not live:
                    print(
                        "fixture hash",
                        hashlib.sha256(prompt[0]["text"].encode()).hexdigest(),
                    )
                raise SystemExit("Unapproved prompt")
            if live:
                Path("/etc/floorp-steward/synthetic-900001.dispatched").touch(
                    exist_ok=False
                )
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
                                "content": {"type": "text", "text": "UI_STATE"},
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
    if code or b"STEW-RESULT UI_STATE" not in summary:
        raise SystemExit("Response did not pass classification check")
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
