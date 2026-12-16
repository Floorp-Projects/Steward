"""Prepare one additional, isolated cross-service trial. No general writer."""
from pathlib import Path
import subprocess
import sys

def build(target):
    src = Path(__file__).resolve().parent
    target.mkdir(mode=0o755)
    for name in ("trial_run", "trial_publish", "synthetic", "github_app_check", "trial_publish_test"):
        path = name + ".py"
        code = (src / path).read_text(encoding="utf8")
        if name == "trial_run":
            code = code.replace('/opt/floorp-steward/github-check', '/opt/floorp-steward/linked-trial')
            code = code.replace('sandbox / "synthetic.py"', 'directory / "synthetic.py"')
        if name in ("trial_run", "trial_publish"):
            code = code.replace("steward-publish-trial", "steward-publish-linked")
            code = code.replace("steward-trial-proof", "steward-linked-proof")
        if name == "synthetic":
            code = code.replace("repair-probe-20261216.dispatched", "linked-repair-20261216.dispatched")
        if name == "trial_publish":
            code = code.replace("[Steward integration test]", "[Steward linked test]")
            code = code.replace("[Steward test]", "[Steward linked test]")
        with (target / path).open("x", encoding="utf8", newline="\n") as out:
            out.write(code)
    subprocess.run([sys.executable,"-I",str(target / "trial_publish_test.py")],check=True)

if __name__ == "__main__":
    build(Path(sys.argv[1]))
