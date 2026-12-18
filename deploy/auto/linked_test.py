"""Integration fixtures use synthetic tabs and prefs, never a browser profile."""

import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from boundary import Held, evaluate, require
from linked_modules import closure, link, repair


def local(code, name, cases):
    encoded = json.dumps(cases[0]["args"])
    src = code + "\nconsole.log(JSON.stringify(await runContract(..." + encoded + ")));"
    out = subprocess.check_output(
        ["deno", "run", "--no-config", "--no-prompt", "--cached-only", "--ext=ts", "-"],
        input=src.encode(),
        timeout=12,
    )
    return [json.loads(out) == cases[0]["expected"]]


def check(runner):
    root = "browser-features/chrome/common/"
    entry = root + "tabs/main.ts"
    paths = [root + "panels/m" + str(i) + ".ts" for i in range(5)]
    files = {
        p: f"export function m{i}(n:number){{ return n>0 ? 1 : 0; }}"
        for i, p in enumerate(paths)
    }
    files[entry] = (
        "".join(f'import {{m{i}}} from "../panels/m{i}.ts";\n' for i in range(5))
        + 'export function total(){const n=Services.prefs.getBoolPref("enabled") ? gBrowser.visibleTabs.length : 0;return '
        + "+".join(f"m{i}(n)" for i in range(5))
        + ";}"
    )
    entries = {p: {"size": len(s)} for p, s in files.items()}
    modules = closure([entry], entries, lambda _, p: files[p])
    require(modules == files)

    class Job:
        i = 1

        def live(self):
            pass

        def record(self, *args):
            pass

        def think(self, role, *_):
            if role == "linked_reproduction":
                return {
                    "entry": entry,
                    "name": "total",
                    "cases": [
                        {
                            "args": [
                                {
                                    "tabs": [{"hidden": hidden}],
                                    "selected": 0,
                                    "prefs": {"enabled": active},
                                }
                            ],
                            "expected": result,
                        }
                        for hidden, active, result in [
                            (False, True, 10),
                            (True, True, 0),
                            (False, False, 0),
                        ]
                    ],
                }
            return {"changes": {p: [{"before": "? 1", "after": "? 2"}] for p in paths}}

    job = Job()
    job.state = job
    job.runner = runner
    _, changes, before, after = repair(job, {}, modules, paths)
    require(
        len(changes) == 5
        and before == [False, True, True]
        and after == [True] * 3
        and entry not in changes
    )
    for bad in [
        {entry: 'import {x} from "./main.ts";'},
        {entry: 'import {x} from "../other/missing.ts";'},
        {entry: 'import {x} from "other";'},
    ]:
        try:
            link(bad, entry)
        except Held:
            continue
        raise AssertionError
    print(
        "linked suite OK: five edits plus read-only entry, three cases and five rollback checks"
    )


if __name__ == "__main__":
    check(evaluate if sys.argv[1:] == ["--sandbox"] else local)
