"""Build and exercise the receiver only, without deployment configuration."""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

from verify_receiver import verify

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


def verify_inventory(directory):
    """Exercise the actual packaged Deno task with more than one audit batch."""
    env = {k: os.environ[k] for k in
           ("SystemRoot", "PATH", "USERPROFILE", "HOME", "LOCALAPPDATA", "TEMP", "TMP")
           if k in os.environ}
    env.update(STEWARD_INSTALLATION_ID="7", DENO_NO_UPDATE_CHECK="1", NO_COLOR="1")

    def task(name, *args, data=b"", code=0):
        result = subprocess.run(
            ["deno", "task", "receiver-" + name, *args], cwd=directory, env=env,
            input=data, capture_output=True, timeout=30,
        )
        if result.returncode != code or b"synthetic-" in result.stdout + result.stderr:
            raise ValueError(f"Unexpected receiver-{name} result")
        return result.stdout.strip().decode()

    task("init", "new")
    rows = []
    db = sqlite3.connect(Path(directory) / "steward.sqlite")
    try:
        with db:
            for i in range(3200):
                delivery = f"synthetic-{i:04d}"
                digest = sha256(delivery.encode()).hexdigest()
                db.execute("INSERT INTO deliveries VALUES(?,?)", (delivery, i + 1))
                db.execute("INSERT INTO webhook_receipts VALUES(?,?)", (delivery, digest))
                rows.append(dict(delivery=delivery, issue=i + 1, digest=digest))
    finally:
        db.close()

    def encode(records):
        header = dict(repo="Floorp-Projects/Floorp", installation=7, count=len(records))
        return "\r\n".join(map(json.dumps, [header, *records])).encode()

    checkpoint = task("checkpoint")
    valid = encode(rows)
    if task("verify-inventory", checkpoint, data=valid) != "Receiver inventory verified":
        raise ValueError("Missing full receiver inventory verification")
    no_holds = json.dumps(dict(repo="Floorp-Projects/Floorp", installation=7, holds=0)).encode()
    if task("verify-reviewed", checkpoint, data=no_holds + b"\n" + valid) != "Receiver deliveries and opening holds verified":
        raise ValueError("Missing reviewed inventory verification")
    if task("verify-reviewed", checkpoint, data=valid, code=1):
        raise ValueError("Missing hold inventory accepted")
    for bad in (valid[:-20], encode(rows[:-1]), valid.replace(b"synthetic-3000", b"synthetic-300X"),
                valid + b"\n{}"):
        if task("verify-inventory", checkpoint, data=bad, code=1):
            raise ValueError("Unexpected inventory error output")
    changed = [*rows[1:], dict(rows[0], delivery="synthetic-3200")]
    changed[3000] = dict(changed[3000], issue=1)
    report = json.loads(task("compare-inventory", checkpoint, data=encode(changed), code=2))
    if report != dict(matched=3198, senderOnly=1, receiverOnly=1, conflict=1,
                      firstSenderOnly=3200, firstReceiverOnly=1, firstConflict=3001):
        raise ValueError("Incorrect receiver inventory differences")
    if task("compare-inventory", checkpoint, data=encode(changed)[:-20], code=1):
        raise ValueError("Partial inventory report")
    if json.loads(task("compare-inventory", checkpoint, data=valid))["matched"] != len(rows):
        raise ValueError("Incorrect complete comparison")
    if task("checkpoint") != checkpoint:
        raise ValueError("Inventory checks changed the receiver copy")
    print("Receiver inventory task OK: 3200 synthetic deliveries, 4 refusals, unchanged copy")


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
    tasks = {key: config["tasks"][key] for key in ("receive", "receiver-init", "receiver-status", "receiver-audit", "receiver-checkpoint", "receiver-verify-inventory", "receiver-compare-inventory", "receiver-restore", "receiver-restore-inventory", "receiver-verify-reviewed", "receiver-restore-reviewed", "receiver-smoke")}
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
        directory = Path(tmp)
        digest = sha256(data).hexdigest()
        verify(data, digest, commit, directory)
        marker = directory / "REVISION"

        def refuse(checksum=digest, revision=commit):
            try:
                verify(data, checksum, revision, directory)
            except ValueError:
                return
            raise ValueError("Incorrect receiver extraction accepted")

        refuse(checksum="0" * 64)
        refuse(revision="0" * 40)
        marker.write_bytes(b"changed")
        refuse()
        marker.unlink()
        refuse()
        marker.write_bytes(payload["REVISION"])
        extra = directory / "unexpected"
        extra.touch()
        refuse()
        extra.unlink()
        verify(data, digest, commit, directory)
        print("Receiver extraction OK: archive, revision, manifest, 5 refusals")
        run("deno", "check", "--no-remote", "--no-npm", "github.ts", "receiver_smoke.ts", cwd=tmp)
        result = run("deno", "task", "receiver-smoke", cwd=tmp)
        if b"Receiver entry point OK:" not in result:
            raise ValueError("No receiver smoke completion")
        print(result.decode().strip())
        verify_inventory(tmp)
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
