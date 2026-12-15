"""Read-only installation check. Run in a separate systemd credential unit."""
import base64
import json
import os
import time
from http.client import HTTPSConnection
from pathlib import Path

APP = 1000001
INSTALLATION = 100000001
REPO = "Floorp-Projects/Floorp"
EXPECTED = {
    "contents": "write", "pull_requests": "write", "metadata": "read",
    "issues": "read", "actions": "read", "checks": "read", "statuses": "read",
}


def require(value):
    if not value:
        raise ValueError("unexpected GitHub configuration")


def verify_installation(info):
    require(info["id"] == INSTALLATION and info["app_id"] == APP)
    require(info["account"]["login"] == REPO.split("/")[0])
    require(info["repository_selection"] == "selected")
    require(info["suspended_at"] is None and info["permissions"] == EXPECTED)
    require({"issues", "issue_comment", "pull_request", "pull_request_review"}
            <= set(info["events"]))


def verify_scope(info):
    require(info["total_count"] == 1 and len(info["repositories"]) == 1)
    repo = info["repositories"][0]
    require(repo["full_name"] == REPO and repo["private"] is False)
    require(repo["archived"] is False and repo["default_branch"] == "main")


def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")


def sign():
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    key = serialization.load_pem_private_key(
        (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "app.pem").read_bytes(), None)
    require(isinstance(key, rsa.RSAPrivateKey))
    now = int(time.time())
    data = encode(b'{"alg":"RS256","typ":"JWT"}') + b"." + encode(json.dumps(
        {"iat": now - 60, "exp": now + 180, "iss": str(APP)}).encode())
    signature = key.sign(data, padding.PKCS1v15(), hashes.SHA256())
    return (data + b"." + encode(signature)).decode("ascii")


def api(method, path, bearer, status, body=None):
    conn = HTTPSConnection("api.github.com", timeout=10)
    try:
        conn.request(method, path, body=json.dumps(body) if body else None, headers={
            "Authorization": "Bearer " + bearer,
            "User-Agent": "Floorp-Steward-Check",
            "Content-Type": "application/json",
            "Accept": "application/vnd.github+json",
        })
        response = conn.getresponse()
        require(response.status == status)
        if status != 204:
            data = response.read(1048577)
            require(len(data) <= 1048576)
            return json.loads(data)
    finally:
        conn.close()


def check(request, signed):
    path = "/app/installations/" + str(INSTALLATION)
    verify_installation(request("GET", path, signed, 200))
    # No repository filter: verify the entire installation has only one repository.
    grant = request("POST", path + "/access_tokens", signed, 201,
                    {"permissions": {"metadata": "read"}})
    token = grant["token"]
    try:
        require(grant["permissions"] == {"metadata": "read"})
        verify_scope(request("GET", "/installation/repositories?per_page=2", token, 200))
    finally:
        request("DELETE", "/installation/token", token, 204)


if __name__ == "__main__":
    try:
        check(api, sign())
    except Exception:
        raise SystemExit("GitHub App verification failed; no worker started") from None
    print("Floorp installation, scope and events verified; check grant revoked")
