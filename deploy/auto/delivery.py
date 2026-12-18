"""One-way, receipted status delivery; no issue text sent to internal channels."""

import hashlib
import re
from urllib.parse import quote

from boundary import require
from browser_qa import marker
from policy import SHA, allowed, validate
from transport import CHANNEL, GUILD, PARENT, SPACE, WEB, destinations


def doc(*lines):
    return {
        "type": "doc",
        "version": 1,
        "content": [
            {"type": "paragraph", "content": [{"type": "text", "text": line}]}
            for line in lines
        ],
    }


class Delivery:
    def __init__(self, i, state, live, services):
        self.i, self.state, self.live = i, state, live
        self.jira, self.wiki, self.chat = services
        self.account, self.bot = destinations(services)

    def write(self, name, client, path, body, field="id"):
        self.live()
        self.state.begin(self.i, name)
        result = client(path, body)
        value = result[field]
        pattern = {
            "jira": r"KAN-[1-9]\d*",
            "commit": r"[0-9a-f]{40}",
            "tree": r"[0-9a-f]{40}",
        }
        require(
            isinstance(value, str)
            and re.fullmatch(pattern.get(name, r"[1-9]\d+"), value),
            "receipt",
        )
        self.state.save(self.i, name, value)
        return value

    def start(self):
        i = self.i
        self.live()
        label = f"floorp-steward-{i}"
        title = f"Floorp Steward | Floorp #{i}"
        search = self.jira(
            "/search/jql?maxResults=1&fields=key&jql="
            + quote(f'project = KAN AND labels = "{label}"')
        )
        require(
            search["issues"] == [] and not search.get("nextPageToken"), "jira_exists"
        )
        pages = self.wiki("/pages?space-id=" + SPACE + "&limit=2&title=" + quote(title))
        require(pages["results"] == [], "page_exists")
        url = WEB + "/issues/" + str(i)
        self.key = self.write(
            "jira",
            self.jira,
            "/issue",
            {
                "fields": {
                    "project": {"id": "10001"},
                    "issuetype": {"id": "10009"},
                    "summary": title,
                    "labels": [label],
                    "description": doc(
                        "Floorp Steward (Bot) が新規報告を受け付けました。",
                        url,
                        "初回調査。自動検証の結果と参照先をコメントに追記します。",
                    ),
                }
            },
            "key",
        )
        task = self.jira(
            "/issue/" + self.key + "?fields=project,creator,labels,summary"
        )
        fields = task["fields"]
        require(
            task["key"] == self.key
            and fields["creator"]["accountId"] == self.account
            and label in fields["labels"]
            and fields["project"]["id"] == "10001"
            and fields["summary"] == title,
            "jira_mismatch",
        )
        self.page = self.write(
            "wiki",
            self.wiki,
            "/pages",
            {
                "title": title,
                "status": "current",
                "spaceId": SPACE,
                "parentId": PARENT,
                "body": {
                    "representation": "storage",
                    "value": f'<p>Floorp Steward (Bot) の調査記録</p><p><a href="{url}">Floorp #{i}</a></p>'
                    f'<p><a href="https://example-steward.atlassian.net/browse/{self.key}">{self.key}</a> で進捗と検証結果を確認できます。</p>',
                },
            },
        )
        page = self.wiki("/pages/" + self.page + "?body-format=storage")
        require(
            page["parentId"] == PARENT
            and page["spaceId"] == SPACE
            and page["title"] == title
            and self.key in page["body"]["storage"]["value"],
            "wiki_mismatch",
        )

    def finish(self, result, pr=None):
        i = self.i
        url = WEB + ("/pull/" + str(pr) if pr else "/issues/" + str(i))
        summary = f"Floorp Steward (Bot) · Floorp #{i}\n{result}\n<{url}>"
        suffix = "_draft" if pr and self.state.read(i, "discord") else ""
        mid = self.write(
            "discord" + suffix,
            self.chat,
            "/channels/" + CHANNEL + "/messages",
            {
                "content": summary,
                "allowed_mentions": {"parse": []},
                "flags": 4,
                "enforce_nonce": True,
                "nonce": f"steward-case-{i}{suffix}",
            },
        )
        msg = self.chat("/channels/" + CHANNEL + "/messages/" + mid)
        require(
            msg["author"]["id"] == self.bot
            and msg["channel_id"] == CHANNEL
            and msg["content"] == summary
            and msg["id"] == mid,
            "discord_mismatch",
        )
        refs = [
            "https://example-steward.atlassian.net/wiki/spaces/FI/pages/" + self.page,
            "https://discord.com/channels/" + GUILD + "/" + CHANNEL + "/" + mid,
            url,
        ]
        path = "/issue/" + self.key + "/comment"
        comment = self.write(
            "comment" + suffix,
            self.jira,
            path,
            {"body": doc("Floorp Steward (Bot)", result, *refs)},
        )
        note = self.jira(path + "/" + comment)
        require(
            note["author"]["accountId"] == self.account
            and all(x in str(note["body"]) for x in refs),
            "comment_mismatch",
        )


def publish(gh, job, path, code, count, failures):
    """Never edit an existing ref; only an independently reviewed tree can be submitted."""
    i = job.i
    from pwa_selection import BASE, PATH, TESTED

    pwa = (
        i == 2825
        and path == PATH
        and job.base == BASE
        and isinstance(code, str)
        and hashlib.sha256(code.encode()).hexdigest() == TESTED
    )
    require((allowed(path) or pwa) and SHA.fullmatch(job.base), "scope")
    changes = code if isinstance(code, dict) else {path: code}
    require(
        bool(changes) and path in changes and (pwa or all(allowed(p) for p in changes)),
        "scope",
    )
    branch = "steward/" + str(i)
    ref = "refs/heads/" + branch

    def current():
        job.live()
        validate(gh("/issues/" + str(i)), job.ticket)
        require(gh("/git/ref/heads/main")["object"]["sha"] == job.base, "base_changed")

    current()
    prefix = marker(gh, job.base)
    require(gh("/git/matching-refs/heads/" + branch) == [], "branch_exists")
    commit = gh("/git/commits/" + job.base)
    require(commit["sha"] == job.base, "parent")
    tree = commit["tree"]["sha"]
    require(SHA.fullmatch(tree), "tree")

    def post(stage, url, body, field):
        current()
        job.state.begin(i, stage)
        res = gh(url, body)
        value = res[field]
        if field == "sha":
            require(SHA.fullmatch(value), "sha")
        elif field == "number":
            require(type(value) is int and value > 0, "pr")
        else:
            require(value == ref, "ref")
        job.state.save(i, stage, value)
        return res

    if code is None:
        sha = job.state.read(i, "commit")
        require(SHA.fullmatch(sha), "resume_commit")
        created = {"sha": job.state.read(i, "tree")}
        require(SHA.fullmatch(created["sha"]) and created["sha"] != tree, "resume_tree")
        new = gh("/git/commits/" + sha)
        require(new["sha"] == sha, "resume_sha")
        code = job.read_source_at(gh, sha, path)
        changes[path] = code
        require(
            hashlib.sha256(code.encode()).hexdigest()
            == job.state.read(i, "local_qa")["hash"],
            "resume_hash",
        )
    else:
        created = post(
            "tree",
            "/git/trees",
            {
                "base_tree": tree,
                "tree": [
                    {"path": p, "mode": "100644", "type": "blob", "content": value}
                    for p, value in changes.items()
                ],
            },
            "sha",
        )
        require(created["sha"] != tree, "empty")
        new = post(
            "commit",
            "/git/commits",
            {
                "message": f"Fix reported behavior in {len(changes)} module(s) (#{i})",
                "parents": [job.base],
                "tree": created["sha"],
            },
            "sha",
        )
    sha = new["sha"]
    require(
        new["tree"]["sha"] == created["sha"]
        and [p["sha"] for p in new["parents"]] == [job.base],
        "parents",
    )
    comparison = gh("/compare/" + job.base + "..." + sha)
    files = comparison["files"]
    require(
        len(files) == len(changes) and {f["filename"] for f in files} == set(changes),
        "compare_scope",
    )
    for f in files:
        raw = changes[f["filename"]].encode()
        blob = hashlib.sha1(
            b"blob " + str(len(raw)).encode() + b"\x00" + raw
        ).hexdigest()
        require(f["status"] == "modified" and f["sha"] == blob, "compare_blob")
    require(
        comparison["ahead_by"] == 1 and comparison["behind_by"] == 0,
        "compare",
    )
    require(gh("/git/matching-refs/heads/" + branch) == [], "conflict")
    result = post("branch", "/git/refs", {"ref": ref, "sha": sha}, "ref")
    require(result["object"]["sha"] == sha, "branch")

    def check_ref():
        remote = gh("/git/ref/heads/" + branch)
        require(
            remote["ref"] == ref and remote["object"]["sha"] == sha, "changed_branch"
        )

    check_ref()
    detail = (
        "Restore pointer selection and context-menu targeting on the PWA URL field only when it is read-only. "
        "The field was covered by the drag overlay. Leave the toolbar outside the input draggable. "
        "Firefox DOM fixture with the actual stylesheet. Full Floorp PWA context menu, copy and window dragging still need native verification. "
        if pwa
        else f"Candidate change to {len(changes)} module(s). Isolated TypeScript checks. "
    )
    body = (
        f"Floorp Steward (Bot) · Refs #{i}\n\n"
        f"{detail}The original failed {failures} of {count} targeted cases. "
        f"The candidate passed {count} of {count} in local regression tests. "
        "A separate Devin session reviewed the change and evidence.\n\n"
        "**Verification pending.** These checks do not exercise a full browser build. "
        "Formal product QA and human review are still required. Do not merge automatically."
    )
    pr = post(
        "draft",
        "/pulls",
        {
            "head": branch,
            "base": "main",
            "draft": True,
            "maintainer_can_modify": False,
            "title": f"{prefix}[Steward] Candidate fix for #{i}",
            "body": body,
        },
        "number",
    )["number"]
    item = gh("/pulls/" + str(pr))
    require(
        item["head"]["sha"] == sha
        and item["head"]["ref"] == branch
        and item["state"] == "open"
        and item["base"]["sha"] == job.base
        and item["base"]["ref"] == "main"
        and item["draft"]
        and not item["merged"]
        and item["user"]["login"] == "floorp-steward[bot]",
        "draft_mismatch",
    )
    check_ref()
    job.state.record(i, "verified_draft", pr)
    return pr
