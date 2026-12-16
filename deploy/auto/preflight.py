"""Run the deployed isolation boundaries without creating or modifying remote records."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundary import ask, evaluate, require
from ledger import Intake, now
from transport import connections, credentials, destinations, github_writer


def check():
    source = Intake(
        "/var/lib/steward-receiver/steward.sqlite",
        "/var/lib/steward-opening-watch/observations.sqlite",
        now(),
    )
    require(source.running() and not source.candidates())
    print("intake ok", flush=True)
    destinations(connections(credentials()))
    print("destinations ok", flush=True)
    with github_writer() as app:
        require(app("/git/ref/heads/main")["ref"] == "refs/heads/main")
    print("installation ok", flush=True)
    for n in [1, 2]:
        values = evaluate(
            "export function f(n:number){return n+" + str(n) + "}",
            "f",
            [{"args": [1], "expected": 2}, {"args": [3], "expected": 4}],
        )
        require(values == [n == 1, n == 1])
    print("isolation ok", flush=True)
    result = ask(
        "verification",
        'This is a synthetic local arithmetic test only. No report or user data exists. Return exactly {"ready":true} if 2+2=4.',
        {},
    )
    require(result.get("ready") is True)
    print("ACP ok", flush=True)


if __name__ == "__main__":
    check()
