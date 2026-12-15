# KAN-155 / KAN-156 offline check, 2026-12-15

The VPS has an isolated, on-demand systemd unit. It uses standalone gVisor
release-20261207.4, Deno 2.9.4 and Devin CLI 3000.17.20. The receiver and Docker
are independent. This unit has no live intake, billing or prompt path.

Run `sudo systemctl start steward-acp-check.service`. Expect Result=success,
then inactive and no /run/steward-acp-check. Concurrent starts of this one unit
coalesced. A subsequent start also succeeded with a new workspace. The check
claims a synthetic issue from a disposable memory queue, invokes the real CLI as
UID 10001, checks the session pointer and stops before inference. The host
launches runsc as root. No Docker socket or host home is mounted. The root
filesystem is read-only. Workspace and /tmp each have a 256 MiB tmpfs limit. The
outer unit limits CPU, memory and execution time.

The bundle under /opt/floorp-steward/sandbox uses the pinned receiver source
from STAGE1.md with the updated acp.ts and deploy/acp_preflight.ts under
rootfs/opt/steward. Provide /bin/deno, its runtime libraries, the public OS CA
bundle, and /opt/devin/bin/devin in that root. Without public CAs the CLI exited
before initialization. Verify vendor archives before extraction.

- gVisor archive SHA512
  acef18193eb7922ce0b3eb04c8b958779a34eec4f198ad00e16774930c80ce9ddd999fa3e2f34bbe8323c51c9688a98ba063baa835b75e95ec56e7f6302332c9
- Devin Linux x86_64 archive SHA256
  a78743a1469192f4d747a6bda4b20781b86d1c7820a4f85012eccb0e11edec18

Do not run the preflight against live data. A real authenticated worker requires
a verified contract and usage grant, scoped network, separate per-job
authentication, managed lifecycle and validated results. The preflight neither
consumes the GitHub intake nor enables automatic replies.

## Recovery and account checks

On 2026-12-15 the unit was stopped while activating. Its private runtime
directory disappeared and a fresh invocation succeeded. The GitHub receiver
remained active and its local readiness endpoint returned 204. This tests
service interruption only. It does not establish recovery after VPS power loss.

The same isolated image reported "Not logged in" from the CLI even though the
status command exited successfully. Never infer a login from exit code, ACP
initialization or a new session ID. No live account was mounted. Only the
dedicated preflight unit was installed, with no boot activation or timer.

Run the local child termination regression from the repository root with a .test
directory present. It starts the local Deno binary as a deliberately non-ACP
child and requires two stop calls to complete after stdout closes.

    deno run --cached-only --allow-read --allow-write=./.test --allow-run=deno deploy/acp_exit_check.ts
