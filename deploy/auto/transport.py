"""Fixed origins, no redirects or automatic POST retries."""

import base64
import contextlib
import json
import os
import re
import runpy
from http.client import HTTPSConnection
from pathlib import Path

from boundary import decode, require
from policy import ROOT

CLOUD = "00000000-0000-4000-8000-000000000001"
CHANNEL = "1000000000000000002"
GUILD = "1000000000000000001"
PARENT = "10000002"
SPACE = "100001"
WEB = "https://github.com/Floorp-Projects/Floorp"


class Client:
    def __init__(self, host, prefix, authorization=""):
        self.host, self.prefix, self.authorization = host, prefix, authorization

    def __call__(self, path, data=None):
        require(
            (path.startswith("/") and ".." not in path and not path.startswith("//"))
            or (
                self.host == "api.github.com"
                and self.prefix == ROOT
                and data is None
                and re.fullmatch(r"/compare/[a-f0-9]{40}\.\.\.[a-f0-9]{40}", path)
            ),
            "path",
        )
        headers = {"Accept": "application/json", "User-Agent": "Floorp-Steward/1.0"}
        if self.authorization:
            headers["Authorization"] = self.authorization
        if data is not None:
            headers["Content-Type"] = "application/json"
        c = HTTPSConnection(self.host, timeout=16)
        try:
            c.request(
                "GET" if data is None else "POST",
                self.prefix + path,
                body=None if data is None else json.dumps(data, allow_nan=False),
                headers=headers,
            )
            r = c.getresponse()
            require(
                r.status in (200, 201)
                and r.getheader("Content-Type", "").startswith("application/json"),
                "http_" + str(r.status),
            )
            raw = r.read(12582913)
            require(len(raw) <= 12582912, "size")
            return decode(raw)
        finally:
            c.close()


def credentials():
    return decode((Path(os.environ["CREDENTIALS_DIRECTORY"]) / "links").read_bytes())


def connections(values):
    require(
        values["cloud"] == CLOUD and values["discord"] and values["token"],
        "credentials",
    )
    basic = (
        "Basic "
        + base64.b64encode((values["email"] + ":" + values["token"]).encode()).decode()
    )
    return (
        Client("api.atlassian.com", "/ex/jira/" + CLOUD + "/rest/api/3", basic),
        Client("api.atlassian.com", "/ex/confluence/" + CLOUD + "/wiki/api/v2", basic),
        Client("discord.com", "/api/v10", "Bot " + values["discord"]),
    )


def destinations(services):
    jira, wiki, chat = services
    me = jira("/myself")
    require(
        me["active"] and me["accountId"] and jira("/project/KAN")["id"] == "10001",
        "project",
    )
    meta = jira("/issue/createmeta/KAN/issuetypes?maxResults=50")
    require(
        any(
            t["id"] == "10009" and t["subtask"] is False
            for t in meta.get("issueTypes", meta.get("values", []))
        ),
        "task",
    )
    grants = jira(
        "/mypermissions?projectId=10001&permissions=BROWSE_PROJECTS,CREATE_ISSUES,ADD_COMMENTS,DELETE_ISSUES"
    )["permissions"]
    require(
        all(
            grants[k]["havePermission"] is True
            for k in ("BROWSE_PROJECTS", "CREATE_ISSUES", "ADD_COMMENTS")
        )
        and grants["DELETE_ISSUES"]["havePermission"] is False,
        "permissions",
    )
    parent = wiki("/pages/" + PARENT)
    require(
        parent["spaceId"] == SPACE
        and parent["status"] == "current"
        and parent["id"] == PARENT,
        "parent",
    )
    bot = chat("/users/@me")
    room = chat("/channels/" + CHANNEL)
    require(
        bot["bot"]
        and bot["id"].isdigit()
        and room["id"] == CHANNEL
        and room["guild_id"] == GUILD
        and room["type"] == 0,
        "channel",
    )
    return me["accountId"], bot["id"]


@contextlib.contextmanager
def github_installation(write=False, observe=False):
    gh = runpy.run_path(
        str(Path(__file__).resolve().parent.parent / "github_app_check.py")
    )
    api = gh["api"]
    path = "/app/installations/100000001"
    signed = gh["sign"]()
    gh["verify_installation"](api("GET", path, signed, 200))
    rights = {
        "issues": "read",
        "contents": "write" if write else "read",
        "pull_requests": "write" if write else "read",
        "metadata": "read",
    }
    if observe:
        require(not write, "read_only")
        rights.update(actions="read", statuses="read")
    grant = api(
        "POST",
        path + "/access_tokens",
        signed,
        201,
        {"repositories": ["Floorp"], "permissions": rights},
    )
    token = grant["token"]
    try:
        require(grant["permissions"] == rights, "scope")
        gh["verify_scope"](
            api("GET", "/installation/repositories?per_page=2", token, 200)
        )
        yield Client("api.github.com", ROOT, "Bearer " + token)
    finally:
        api("DELETE", "/installation/token", token, 204)


def github_writer():
    return github_installation(write=True)
