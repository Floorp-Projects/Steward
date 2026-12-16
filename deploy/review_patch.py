"""Validate a candidate against a trusted, complete bare mirror without checkout.

The supervisor supplies the mirror, public base, scope and independently
reviewed SHA-256. No ref, index, credential or Git configuration is inherited.
The mirror must be read-only to the worker. Never execute candidate code here.
"""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile


def require(ok):
    if not ok:
        raise ValueError("Unconfirmed change")


def allowed(path):
    return (isinstance(path, str) and len(path) <= 240 and
            all(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", part)
                and not part.endswith(".") for part in path.split("/")))


def inspect_patch(mirror, base, paths, patch, digest):
    require(re.fullmatch("[0-9a-f]{40}", base) and 0 < len(paths) <= 64)
    require(all(allowed(p) for p in paths) and len(set(p.lower() for p in paths)) == len(paths))
    require(0 < len(patch) <= 1024 * 1024 and b"\0" not in patch)
    require(hashlib.sha256(patch).hexdigest() == digest)
    patch.decode("utf-8")
    objects = (Path(mirror).resolve(strict=True) / "objects")
    require(objects.is_dir() and os.pathsep not in str(objects))
    with tempfile.TemporaryDirectory() as folder:
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP") if k in os.environ}
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1",
                   GIT_ALLOW_PROTOCOL="", HOME=folder)

        def git(*args, data=None):
            result = subprocess.run(["git", "--no-pager", "-c", "core.autocrlf=false", *args],
                                    input=data, cwd=folder, env=env, capture_output=True,
                                    timeout=30)
            require(result.returncode == 0)
            return result.stdout

        git("init", "--bare", "--template=", "--quiet")
        env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] = str(objects)
        require(git("cat-file", "-t", base).strip() == b"commit")
        git("read-tree", base)
        flags = ("apply", "--cached", "--whitespace=error-all")
        git(*flags, "--check", "-", data=patch)
        git(*flags, "-", data=patch)
        common = ("diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv")
        raw = git(*common, "--raw", "--no-abbrev", "-z", base, "--").split(b"\0")
        require(raw.pop() == b"" and 0 < len(raw) <= 2 * len(paths) and len(raw) % 2 == 0)
        changed = {}
        for i in range(0, len(raw), 2):
            old, new, _, blob, status = raw[i].split()
            name = raw[i+1].decode("utf-8")
            require(name in paths and name not in changed)
            require((old, new, status) in [(b":000000", b"100644", b"A"),
                                           (b":100644", b"100644", b"M")])
            require(int(git("cat-file", "-s", blob.decode())) <= 1024 * 1024)
            content = git("cat-file", "blob", blob.decode())
            require(b"\0" not in content)
            content.decode("utf-8")
            changed[name] = hashlib.sha256(content).hexdigest()
        git(*common, "--check", base, "--")
        return dict(base=base, digest=digest, tree=git("write-tree").decode().strip(), files=changed)
