import runpy
import unittest
from pathlib import Path

app = runpy.run_path(str(Path(__file__).with_name("github_app_check.py")))


class Installation(unittest.TestCase):
    def setUp(self):
        self.info = dict(id=app["INSTALLATION"], app_id=app["APP"],
                         account={"login": "Floorp-Projects"}, suspended_at=None,
                         permissions=app["EXPECTED"].copy(), repository_selection="selected",
                         events=["issues", "issue_comment", "pull_request", "pull_request_review"])
        self.scope = dict(total_count=1, repositories=[dict(
            full_name=app["REPO"], archived=False, private=False, default_branch="main")])
        self.calls = []

    def request(self, method, path, auth, status, body=None):
        self.calls.append(method)
        if len(self.calls) == 1:
            return self.info
        if method == "POST":
            self.assertEqual(body, {"permissions": {"metadata": "read"}})
            return {"token": "fixture", **body}
        self.assertEqual(auth, "fixture")
        if method == "DELETE":
            self.assertEqual(path, "/installation/token")
            return
        return self.scope

    def test_scope(self):
        app["check"](self.request, "fixture-app")
        self.assertEqual(self.calls, ["GET", "POST", "GET", "DELETE"])

    def test_revoke_even_on_extra_repository(self):
        self.scope["total_count"] = 2
        with self.assertRaises(ValueError):
            app["check"](self.request, "fixture-app")
        self.assertEqual(self.calls[-1], "DELETE")

    def test_unexpected_authority(self):
        for change in ({"app_id": 1}, {"id": 1}, {"repository_selection": "all"},
                       {"events": []}, {"suspended_at": "now"},
                       {"permissions": dict(app["EXPECTED"], administration="write")}):
            with self.assertRaises(ValueError):
                app["verify_installation"]({**self.info, **change})

    def test_unexpected_repo(self):
        for change in ({"full_name": "other/Floorp"}, {"private": True},
                       {"archived": True}, {"default_branch": "other"}):
            with self.assertRaises(ValueError):
                app["verify_scope"](dict(total_count=1, repositories=[
                    {**self.scope["repositories"][0], **change}]))


if __name__ == "__main__":
    unittest.main()
