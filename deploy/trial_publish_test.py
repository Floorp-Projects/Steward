import os
import runpy
import subprocess
import tempfile
import unittest
from pathlib import Path

app = runpy.run_path(str(Path(__file__).with_name("trial_publish.py")))
base, head = "a" * 40, "b" * 40


class Trial(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(tmp.name)
        self.issue = dict(number=42, state="open", updated_at="date", created_at="date",
                          body=app["body"], title=app["title"], user={"login": "Ryosuke-Asano"},
                          repository_url="https://api.github.com" + app["root"],
                          assignees=[], locked=False, comments=0)
        self.posts = []
        self.lost = False
        self.changed = False

    def call(self, method, route, data=None):
        if method == "POST":
            self.posts.append(route)
        if route == "/issues/42":
            return self.issue
        if route == "/git/ref/heads/main":
            return dict(ref="refs/heads/main", object=dict(sha=base))
        if route == "/git/matching-refs/heads/steward/42":
            return []
        if route == "/git/commits/" + base:
            return dict(sha=base, tree=dict(sha="tree"))
        if route == "/git/trees/tree":
            return dict(sha="tree", truncated=False, tree=[])
        if route == "/git/trees":
            self.assertEqual(data["tree"], [dict(path=app["path"], type="blob",
                             mode="100644", content=app["content"])])
            return dict(sha="new")
        if route == "/git/commits":
            if self.changed:
                self.issue["assignees"] = [{}]
            return dict(sha=head, tree=dict(sha="new"), parents=[dict(sha=base)])
        if route in ("/git/refs", "/git/ref/heads/steward/42"):
            if method == "POST":
                self.assertEqual(data, dict(ref="refs/heads/steward/42", sha=head))
            return dict(ref="refs/heads/steward/42", object=dict(sha=head))
        if route == "/pulls":
            self.assertTrue(data["draft"])
            if self.lost:
                raise TimeoutError()
            return dict(number=43)
        if route == "/pulls/43":
            return dict(state="open", draft=True, merged=False, user={"login":"floorp-steward[bot]"},
                        base=dict(ref="main"), head=dict(ref="steward/42", sha=head,
                        repo=dict(full_name=app["repo"])))
        raise AssertionError("Unexpected endpoint")

    def publish(self):
        app["publish"](self.call, 42, "date", base, app["source"])

    def test_state_directory_identity(self):
        Path("other").mkdir()
        app["verify_directory"](Path("other") / "..")
        with self.assertRaises(ValueError):
            app["verify_directory"](Path("other"))

    def test_success(self):
        self.publish()
        self.assertEqual(self.posts, ["/git/trees", "/git/commits", "/git/refs", "/pulls"])
        self.assertEqual(Path("verified").read_text(), "43")

    def test_unknown_result(self):
        self.lost = True
        with self.assertRaises(TimeoutError):
            self.publish()
        with self.assertRaises(FileExistsError):
            self.publish()
        self.assertEqual(self.posts.count("/pulls"), 1)

    def test_assignment(self):
        self.changed = True
        with self.assertRaises(ValueError):
            self.publish()
        self.assertNotIn("/git/refs", self.posts)

    def test_public_fixture(self):
        for data, ok in [(app["content"].replace("??","||"),False),(app["content"],True)]:
            result = subprocess.run(["node","--input-type=module","-"], input=data.encode(),
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode == 0, ok)

    def test_wrong_issue(self):
        self.issue["body"] += "edited"
        with self.assertRaises(ValueError):
            self.publish()
        self.assertFalse(self.posts)


if __name__ == "__main__":
    unittest.main()
