"""Build and exercise the receiver only, without deployment configuration."""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
ENV = {**os.environ, "DENO_NO_UPDATE_CHECK": "1", "NO_COLOR": "1"}


def run(*args, cwd=ROOT):
    return subprocess.run(args, cwd=cwd, env=ENV, check=True, stdout=subprocess.PIPE).stdout


def source_files(entry):
    info = json.loads(run("deno", "info", "--json", "--no-remote", "--no-npm", entry))
    for module in info["modules"]:
        if module.get("kind") == "node":
            continue
        if module.get("kind") not in ("esm", "asserted") or "error" in module:
            raise ValueError("Unexpected receiver dependency")
        path = Path(module["local"]).resolve().relative_to(ROOT)
        if path != Path("deno.json") and (path.suffix != ".ts" or path.name.endswith("_test.ts")):
            raise ValueError("Non-source dependency")
        yield path.as_posix()


def package(destination):
    commit = run("git", "rev-parse", "HEAD").decode().strip()
    files = {"deploy/RECEIVER.md", "deno.json"}
    for entry in ("github.ts", "receiver_smoke.ts"):
        files.update(source_files(entry))
    names = sorted(files)
    if run("git", "status", "--porcelain", "--", *names):
        raise ValueError("Commit receiver sources before packaging")
    raw = run("git", "archive", "--format=zip", commit, "--", *names)
    with ZipFile(BytesIO(raw)) as source:
        payload = {name: source.read(name) for name in names}
    config = json.loads(payload["deno.json"])
    tasks = {key: config["tasks"][key] for key in ("receive", "receiver-init", "receiver-status", "receiver-audit", "receiver-checkpoint", "receiver-verify-inventory", "receiver-restore", "receiver-restore-inventory", "receiver-smoke")}
    payload["deno.json"] = (json.dumps({"tasks": tasks}, indent=2) + "\n").encode()
    payload["REVISION"] = (commit + "\n").encode()
    payload["SHA256SUMS"] = "".join(
        f"{sha256(data).hexdigest()}  {name}\n" for name, data in sorted(payload.items())
    ).encode()
    output = BytesIO()
    with ZipFile(output, "w") as bundle:
        for name, data in sorted(payload.items()):
            bundle.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
    data = output.getvalue()
    # Only publish a local archive after the actual extracted tree passes.
    with TemporaryDirectory(dir=ROOT / ".test") as tmp:
        with ZipFile(BytesIO(data)) as bundle:
            bundle.extractall(tmp)
        run("deno", "check", "--no-remote", "--no-npm", "github.ts", "receiver_smoke.ts", cwd=tmp)
        result = run("deno", "task", "receiver-smoke", cwd=tmp)
        if b"Receiver entry point OK:" not in result:
            raise ValueError("No receiver smoke completion")
        print(result.decode().strip())
    name = destination / f"Steward-receiver-{commit[:12]}.zip"
    if not name.exists():
        with name.open("xb") as f:
            f.write(data)
    if name.read_bytes() != data:
        raise ValueError("Existing file differs")
    checksum = f"{sha256(data).hexdigest()}  {name.name}\n".encode()
    receipt = name.with_suffix(".zip.sha256")
    if not receipt.exists():
        with receipt.open("xb") as f:
            f.write(checksum)
    if receipt.read_bytes() != checksum:
        raise ValueError("Existing checksum differs")
    print(checksum.decode().strip())


if __name__ == "__main__":
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_dir():
        raise SystemExit("Usage: python deploy/package_receiver.py EXISTING_OUTPUT_DIRECTORY")
    (ROOT / ".test").mkdir(exist_ok=True)
    package(Path(sys.argv[1]).resolve())
