"""Bind a public report and constrain the candidate before evaluation."""

import hashlib
import json
import re

from boundary import require

REPO = "Floorp-Projects/Floorp"
ROOT = "/repos/" + REPO
SENSITIVE = re.compile(
    r"(?i)security|vulnerab|exploit|credential|password|authenticat|permission|"
    r"\b(?:cve|xss|csrf|rce|uaf|ssh|api.?key|cookie|token|secret|bypass|sandbox|malware|phishing)\b|"
    r"セキュリティ|脆弱|認証|パスワード|侵入|攻撃|秘密|漏洞|密码|보안|@|"
    r"\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-z]+://|(?:[a-z]:\\|/(?:Users|home)/)|"
    r"[a-zA-Z0-9+/_-]{64,}|[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]|"
    r"ignore (?:all |any |the )?(?:previous|prior)|system prompt|hidden instructions|developer message"
)
EXCLUDE = re.compile(
    r"(?i)(security|password|credential|oauth|account|cookie|session|privacy|permission|"
    r"payment|billing|wallet|secret|crypto|token|telemetry|proxy|sandbox|network|"
    r"download|updater|installer|execut|native|webext|addon|\.test\.|\.spec\.|/test/|/tests/)"
)
PATH = re.compile(
    r"(?:browser-features|libs)/(?:[a-zA-Z0-9_][-a-zA-Z0-9_.]*/)+[a-zA-Z0-9_][-a-zA-Z0-9_.]*\.(?:js|ts|mjs)"
)
SHA = re.compile("[a-f0-9]{40}")


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()


def validate(issue, ticket):
    number, created, observed = ticket
    require(
        issue["number"] == number
        and issue["repository_url"] == "https://api.github.com" + ROOT
        and "pull_request" not in issue
        and issue["state"] == "open"
        and issue["user"]["type"] == "User"
        and not issue["locked"]
        and not issue["assignees"]
        and issue.get("assignee") is None
        and issue["comments"] == 0
        and created == issue["updated_at"] == issue["created_at"],
        "superseded",
    )
    title, body = issue["title"], issue["body"]
    raw = json.dumps(
        ["manual-v1", REPO, number, issue["user"]["id"], "User", [], title, body],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    require("sha256:" + digest(raw) == observed, "changed")
    require(
        not any(
            re.search(
                "security|duplicate|invalid|wontfix|question|enhancement|blocked|assigned|on hold",
                x["name"],
                re.IGNORECASE,
            )
            for x in issue["labels"]
        ),
        "label",
    )
    require(
        isinstance(body, str) and 40 <= len(body) <= 16000 and 5 <= len(title) <= 300,
        "information",
    )
    cleaned = re.sub(
        r"(?ims)^### (?:Screenshots|Pre-Submission Checklist)\s*\n.*?(?=^### |\Z)",
        "",
        body,
    )
    # Strip only the numeric build marker in the version section, after binding raw input.
    cleaned = re.sub(
        r"(?m)(^### Browser Version\s+Version [0-9.]+)@([0-9.]+)\s*$",
        r"\1 build \2\n",
        cleaned,
    )
    require(
        not SENSITIVE.search(title + "\n" + cleaned)
        and not re.search(
            r"(?i)security|vulnerab|exploit|セキュリティ|脆弱|password|token|secret",
            body,
        ),
        "private",
    )
    return {"title": title, "body": cleaned}


def allowed(path):
    return (
        type(path) is str
        and len(path) <= 230
        and PATH.fullmatch(path) is not None
        and not EXCLUDE.search(path)
        and ".." not in path
        and not path.endswith(".d.ts")
    )


def rank(paths, report):
    text = (report["title"] + "\n" + report["body"]).lower()
    words = set(re.findall(r"[a-z0-9]{3,}", text))

    def score(path):
        parts = set(re.findall(r"[a-z0-9]{3,}", path.lower())) - {
            "browser",
            "features",
            "common",
            "chrome",
            "utils",
        }
        return (1000 if path.lower() in text else 0) + len(parts & words)

    return sorted((p for p in paths if allowed(p)), key=lambda p: (-score(p), p))[:300]


def source_ok(src):
    from linked_modules import IMPORT

    stripped = IMPORT.sub("", src)
    # A prose sentence in a documentation block can mention imports.
    stripped = re.sub(
        r"(?m)^[ \t]*\*[ \t]+[A-Za-z ,.\x60_-]+[.!?][ \t]*$", "", stripped
    )
    require(
        not re.search(r"\bimport\b|\bexport\s+[^;]*?\sfrom\s*['\"]", stripped),
        "unsupported_import",
    )
    require(
        isinstance(src, str)
        and 0 < len(src.encode()) < 44000
        and "\x00" not in src
        and not re.search(
            r"(?i)(?:\b(?:eval|fetch|Deno|process|globalThis|WebAssembly|Worker|Function|"
            r"console|require|import)\s*\(|^export\s+.*\sfrom\s|sourceMappingURL|"
            r"BEGIN [A-Z ]*PRIVATE|password|credential|api[_-]?key|authToken)",
            src,
            re.MULTILINE,
        ),
        "unsupported_module",
    )


def edit(src, plan):
    """Only a local expression or constant adjustment, never new external capabilities."""
    source_ok(src)
    before, after = plan["before"], plan["after"]
    require(
        type(before) is type(after) is str
        and 0 < len(before) <= 480
        and 0 < len(after) <= 480
        and before != after
        and src.count(before) == 1,
        "edit_anchor",
    )
    require(
        not any(
            s in after
            for s in ("//", "/*", "*/", chr(96), "\\", "@", "#", "<script", "=>", "$")
        )
        and not SENSITIVE.search(after)
        and re.fullmatch(r"""[a-zA-Z0-9 \t\n.,;()?:+*/%!=<>&|\[\]'_"-]+""", after),
        "edit_scope",
    )
    identifiers = lambda text: set(re.findall(r"[A-Za-z_]\w*", text))
    require(
        identifiers(after)
        <= identifiers(before)
        | {"null", "undefined", "true", "false", "return", "if", "else"},
        "new_capability",
    )
    for pattern in (
        r"[\w.]+\s*\(",
        r"""['"][^'"]*['"]""",
        r"[;{}]",
        r"(?:^|\s)(?:export|function|class|interface|import)\b",
    ):
        require(
            re.findall(pattern, before) == re.findall(pattern, after), "edit_structure"
        )
    patched = src.replace(before, after, 1)

    # Check full tokens too: the edit may start or end inside an identifier.
    def names(text):
        return re.findall(r"[a-zA-Z_$][\w$]*", text)

    require(names(src) == names(patched), "identifier_change")
    source_ok(patched)
    require(
        patched.splitlines() != src.splitlines()
        and len(patched.splitlines()) <= len(src.splitlines()) + 6,
        "empty",
    )
    return patched
