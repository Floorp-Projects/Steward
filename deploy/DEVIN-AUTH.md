# Steward operator login on the VPS

Install devin-auth.sh as /etc/floorp-steward/devin, owned by root with mode
0700. The operator runs the login interactively over a verified SSH connection:

    sudo /etc/floorp-steward/devin login

Use the Floorp Projects account. Complete the official CLI flow in the
operator's own terminal. Never put the login response in a command argument,
repository, session transcript or chat. The 15-minute limit is for the
interactive command. It does not set the lifetime of the account grant.

The service runs the installed CLI with a dynamic user and a persistent systemd
state directory named steward-devin (0700). XDG_DATA_HOME points to that
directory. HOME, temporary files and the working directory use a private tmpfs.
The preflight and issue workers do not inherit the state directory.
Authentication of this operator profile is separate from permission to submit a
prompt.

Each invocation resolves the three configured destinations again and mounts a
generated hosts file. The systemd IP rules allow only the resolved public IPv4
addresses for this unit. These are address controls, not hostname or port
filtering. CDN addresses can be shared. No public listener or host firewall
change is needed. Use the connectivity command for TLS checks and check for CLI
version diagnostics. An HTTP 404 on an API root is not evidence of login.

After login, check auth status in a separate invocation. An exit code of zero
alone is inconclusive. Keep output private. If a provider changes endpoints,
confirm the required hosts before changing the allowlist. Do not share the
persistent directory with an issue checkout, the GitHub receiver or another
worker. The root-only acp-check mode exposes the tool-free summarizer over ACP
for the fixed test below. Do not connect it to unreviewed clients.

## One approved inference, 2026-12-16 JST

Login persisted across separate invocations. The CLI indicated Teams and the
operator confirmed Floorp Projects. Automatic reload was off at the preceding
dashboard check. No purchase or billing setting change was requested. Actual
credit usage was not measured.

The worker in gVisor used a disposable queue with a fixed synthetic report. The
authenticated CLI ran separately under systemd outside gVisor. The worker
received no credentials, network or repository. Only ACP messages passed through
the operator's test driver. The first launch stopped before initialization
because the supervisor could not resolve hostnames. The worker now has its own
network namespace and runsc networking off. The supervisor can resolve the
allowlisted addresses before starting the restricted CLI unit.

Exactly one live session/prompt was dispatched. The response was UI_STATE, the
expected classification. The transient workspace was removed. The CLI profile is
persistent and can retain summaries and session metadata. Do not use it for real
issue data until retention and isolation have been verified. The production
ledger remained at four receipts, two pending, zero jobs and zero operations.
This does not enable live issue automation.

The fixed driver checks a pinned prompt digest. Before sending it exclusively
creates /etc/floorp-steward/synthetic-900001.dispatched. Never clear that marker
to retry an uncertain result. No further inference is authorized. The following
command repeats only the offline fixture with a local reply.

    sudo -n systemd-run --unit=steward-synthetic --pipe --wait --collect -p MemoryMax=4G -p MemorySwapMax=0 -p CPUQuota=200% -p TasksMax=256 -p RuntimeMaxSec=150 -p RuntimeDirectory=steward-synthetic -p RuntimeDirectoryMode=0700 -p WorkingDirectory=/run/steward-synthetic -p PrivateTmp=yes /usr/bin/python3 -I /opt/floorp-steward/sandbox/synthetic.py

## Receipt-gated check, 2026-12-16 JST

A separate approval covered one public test and one additional synthetic
inference. Issue #3321 was opened at 2026-12-15T15:12:03Z. The first offline
attempt stopped before the webhook arrived. After receipt, --opening with the
number and creation timestamp passed using a local reply. The single
--live-opening invocation returned exactly UI_STATE. The issue was closed at
15:12:40Z. Both deliveries had receipts. The production database then held six
deliveries, three pending records, zero jobs and zero operations.

Both opening modes verify the installation, opening and time before starting and
again just before the prompt. The worker uses only the issue number and the
pinned fictional report. The live mode consumes the same exclusive, durable
/etc/floorp-steward/opening-probe-20261216.dispatched marker across all issue
numbers. Never remove it or retry an uncertain dispatch. Approval is spent. No
public reply, automatic claim or live user report processing was tested.
