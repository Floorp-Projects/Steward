"""Local module closure and browser contracts for the existing networkless runner."""

import base64
import json
import posixpath
import re

from boundary import require
from policy import allowed, digest, edit, source_ok

IMPORT = re.compile(
    r"""(?m)^[ \t]*import[ \t]+(?:type\s+)?(?:[\w*,\s]+|\{[\w,\s]+\})\s+from\s+["'](?P<spec>\.{1,2}/[\w./-]+)["'][ \t]*;?[ \t]*$"""
)
BROWSER = re.compile(r"\b(?:gBrowser|Services|window|document)\b")


def runtime_imports(src):
    for match in IMPORT.finditer(src):
        if not re.match(r"import\s+type\s+\{", match.group().strip()):
            yield match


def resolve(path, spec, entries):
    raw = posixpath.normpath(posixpath.join(posixpath.dirname(path), spec))
    matches = [
        p
        for p in (raw, raw + ".ts", raw + ".js", raw + ".mjs", raw + "/index.ts")
        if allowed(p) and p in entries
    ]
    require(len(matches) == 1, "dependency")
    return matches[0]


def closure(paths, entries, read):
    queue = list(paths)
    modules = {}
    size = 0
    for path in queue:
        if path in modules:
            continue
        require(path in entries and allowed(path), "scope")
        size += entries[path]["size"]
        require(size <= 64000, "context")
        src = read(entries, path)
        source_ok(src)
        modules[path] = src
        for match in runtime_imports(src):
            queue.append(resolve(path, match["spec"], entries))
    return modules


# Use actual ESM bindings in the sandbox. Only local, verified imports are linked.
def link(modules, entry):
    encoded = {}
    visiting = set()

    def visit(path):
        require(path not in visiting and path in modules, "dependency_cycle")
        if path in encoded:
            return encoded[path]
        visiting.add(path)
        src = modules[path]
        source_ok(src)
        pieces = []
        last = 0
        size = len(src.encode())
        for match in runtime_imports(src):
            url = visit(resolve(path, match["spec"], modules))
            size += len(url)
            require(size <= 480000, "bundle_size")
            pieces.extend([src[last : match.start("spec")], url])
            last = match.end("spec")
        pieces.append(src[last:])
        visiting.remove(path)
        data = base64.b64encode("".join(pieces).encode()).decode()
        encoded[path] = "data:application/typescript;base64," + data
        return encoded[path]

    url = visit(entry)
    require(set(encoded) == set(modules), "unreachable")
    return url


FIXTURE = """
async function runContract(env, ...args){
 const tabs=env.tabs.map((t,i)=>({...t,_tPos:i,selected:i===env.selected}));
 const prefs=new Map(Object.entries(env.prefs));
 const get=(key,fallback)=>{if(prefs.has(key))return prefs.get(key);if(fallback!==undefined)return fallback;throw Error("missing preference")};
 const gBrowser={tabs,visibleTabs:tabs.filter(t=>!t.hidden),selectedTab:tabs[env.selected]};
 const subscriptions=new Map();
 const read=(type)=>(key,fallback)=>{
   const v=get(key,fallback);
   if(typeof v!==type) throw Error("preference type");
   return v;
 };
 const Services={prefs:{
   getBoolPref:read("boolean"),getIntPref:read("number"),getStringPref:read("string"),
   prefHasUserValue:k=>prefs.has(k),PREF_BOOL:128,PREF_INT:64,PREF_STRING:32,PREF_INVALID:0,
   getPrefType:k=>({boolean:128,number:64,string:32}[typeof prefs.get(k)]??0),
   addObserver(k,cb){if(!subscriptions.has(k))subscriptions.set(k,new Set());subscriptions.get(k).add(cb)},
   removeObserver(k,cb){if(!subscriptions.get(k)?.delete(cb))throw Error("observer mismatch")}
 }};
 Object.assign(globalThis,{window:globalThis,gBrowser,Services});
 const module=await import(__URL__+"#case-"+(counter++));
 if(env.observer){
   const writes=[];
   let value=env.observer.initial;
   const stop=await module[__NAME__](()=>value,v=>{value=v;writes.push(v)});
   for(const [k,v] of env.observer.changes){
     if(prefs.get(k)===v)continue;
     prefs.set(k,v);
     for(const cb of subscriptions.get(k)??[])cb(null,"nsPref:changed",k);
   }
   stop();
   if([...subscriptions.values()].some(s=>s.size))throw Error("observer leak");
   return writes;
 }
 return await module[__NAME__](...args);
}
let counter=0;
"""


def program(modules, plan):
    entry = plan["entry"]
    name = plan["name"]
    require(
        entry in modules
        and re.fullmatch(r"[a-zA-Z_]\w{0,60}", name, re.ASCII)
        and re.search(
            r"\bexport\s+(?:async\s+)?(?:function|const)\s+" + name + r"\b",
            modules[entry],
        ),
        "entry",
    )
    return FIXTURE.replace("__URL__", json.dumps(link(modules, entry))).replace(
        "__NAME__", json.dumps(name)
    )


def suite(runner, modules, plan):
    cases = plan["cases"]
    require(
        3 <= len(cases) <= 12
        and len({json.dumps(c["args"], sort_keys=True) for c in cases}) == len(cases),
        "cases",
    )
    for case in cases:
        env = case["args"][0]
        require(
            set(env)
            in (
                {"tabs", "selected", "prefs"},
                {"tabs", "selected", "prefs", "observer"},
            )
            and type(env["tabs"]) is list
            and type(env["selected"]) is int
            and 0 <= env["selected"] < len(env["tabs"])
            and type(env["prefs"]) is dict
            and all(type(t) is dict for t in env["tabs"]),
            "fixture",
        )
    code = program(modules, plan)
    # Each case gets a fresh VM including a fresh ESM cache.
    return [runner(code, "runContract", [case])[0] for case in cases]


def repair(job, report, sources, paths):
    context = {"report": report, "sources": sources, "editable": paths}
    plan = job.think(
        "linked_reproduction",
        'Design one integration suite invoking the exported entry over the entire local dependency graph. Browser globals gBrowser.tabs, visibleTabs, selectedTab and read-only Services.prefs getters are fixtures. For a preference observer export taking getter,setter callbacks and returning teardown, add observer:{initial:value,changes:[[prefName,value]]} to the first argument; expected is the ordered list of writes. Return {"entry":"path","name":"exportName","cases":[{"args":[{"tabs":[{}],"selected":0,"prefs":{}},...function arguments],"expected":...}]}. Use 3 to 12 distinct cases with both failures and controls. No code. Hold if the contract is insufficient.',
        context,
    )
    job.stage = "linked_baseline"
    prior = suite(job.runner, sources, plan)
    require(any(prior) and not all(prior), "not_reproduced")
    job.state.record(job.i, "linked_baseline", prior)
    context.update({"plan": plan, "baseline": prior})
    result = job.think(
        "linked_implementation",
        'Coordinate the minimal fix across the listed editable modules. Return {"changes":{"path":[{"before":"unique expression","after":"replacement"}]}}. Existing identifiers, calls and structure only. No imports or new capabilities. Each changed file must be necessary for the suite.',
        context,
    )
    changes = result["changes"]
    require(type(changes) is dict and set(changes) == set(paths), "scope")
    patched = sources.copy()
    for path, edits in changes.items():
        require(type(edits) is list and edits, "edits")
        for e in edits:
            patched[path] = edit(patched[path], e)
        require(
            patched[path] != sources[path]
            and IMPORT.findall(patched[path]) == IMPORT.findall(sources[path]),
            "import_change",
        )
    job.stage = "linked_qa"
    after = suite(job.runner, patched, plan)
    require(all(after), "regression")
    for path in changes:
        if len(changes) > 1:
            job.live()
            require(
                not all(suite(job.runner, {**patched, path: sources[path]}, plan)),
                "unnecessary_edit",
            )
    job.state.record(
        job.i,
        "linked_qa",
        {
            "hashes": {p: digest(patched[p]) for p in changes},
            "passed": after,
            "fixture": True,
        },
    )
    context.update({"changes": changes, "candidate_results": after, "local_only": True})
    return context, {p: patched[p] for p in paths}, prior, after
