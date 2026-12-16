import hashlib
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest

inspect_patch = runpy.run_path(str(Path(__file__).with_name("review_patch.py")))["inspect_patch"]


class Review(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git("init", "--template=", "--quiet")
        self.file = self.root / "restore.js"
        self.file.write_bytes(b"export const restore = (a, b) => a || b;\n")
        self.git("add", "restore.js")
        self.git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
                 "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "baseline")
        self.base = self.git("rev-parse", "HEAD").decode().strip()
        self.file.write_bytes(self.file.read_bytes().replace(b"||", b"??"))
        self.patch = self.git("diff", "--no-ext-diff", "--no-textconv")
        self.digest = hashlib.sha256(self.patch).hexdigest()

    def git(self, *args):
        return subprocess.run(["git", "-c", "core.autocrlf=false", *args], cwd=self.root,
                              capture_output=True, check=True).stdout

    def verify(self, paths=("restore.js",)):
        return inspect_patch(self.root / ".git", self.base, paths, self.patch, self.digest)

    def test_exact_tree(self):
        original = self.git("write-tree")
        result = self.verify()
        self.assertEqual(original, self.git("write-tree"))
        self.git("add", "restore.js")
        self.assertEqual(result["tree"], self.git("write-tree").decode().strip())
        self.assertEqual(result["files"]["restore.js"], hashlib.sha256(self.file.read_bytes()).hexdigest())

    def test_outside_scope(self):
        for names in [("other.js",), (".github/workflows/build.yml",), ("restore.js", "RESTORE.js")]:
            with self.assertRaises(ValueError):
                self.verify(names)

    def test_mismatched_bytes(self):
        self.patch += b"extra\n"
        with self.assertRaises(ValueError):
            self.verify()

    def test_wrong_base(self):
        self.base = "a" * 40
        with self.assertRaises(ValueError):
            self.verify()


if __name__ == "__main__":
    unittest.main()
