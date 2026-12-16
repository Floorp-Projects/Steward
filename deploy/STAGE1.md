# Stage 1 receiver — 2026-12-15

The installed unit pins release 8c0c6856f42710ec1bd75a883c9ef610d6f0db40 (ZIP
SHA-256 6a8f114ce5f5c0e60c337723e06d60ea948e19f70e92883ee6ef8c7a8b00f78f). Deno
2.9.4 and receiver/ are under /opt/floorp-steward/releases/8c0c6856f427. At
first staging, steward-receiver.service was disabled and inactive. No webhook
routing, real credentials or production ledger were provisioned.

## Checks on the VPS

- Independent archive, revision and extracted-file verification before and after
  testing.
- Private network and temporary SQLite. Receiver smoke passed including crash
  recovery, verified inventory restore, replay, conflict, offline gaps and
  writer timeout.
- Transient unit with the same limits and executable, private network and
  temporary working directory. Two starts with the same synthetic ledger,
  graceful SIGTERM, /healthz and /readyz 204 both times. Unsigned JSON POST
  /hooks/github returned 401 both times. Zero deliveries, pending items, jobs
  and operations.
- Separate DynamicUser units reused the same synthetic StateDirectory database
  across two starts (same inode, /readyz 204 both times). Test state removed.
- Installed unit skipped startup with missing environment file. No persistent
  database or listener. Four Coolify-related containers running after checks.
- Not tested with real GitHub traffic, production storage, network routing or
  host reboot.

## Activation procedure

Follow RECEIVER.md for receiver identity, initialisation and restore. This unit
uses /var/lib/steward-receiver as the working directory for steward.sqlite and
absolute module paths in the pinned release. Keep the state directory managed by
systemd (DynamicUser). Do not initialise a ledger in the release tree. Before
activation establish production backup and restore, and provision the
installation ID and signing secret via the approved secret manager in a
root-only /etc/floorp-steward/receiver.env. Never commit this file. No automatic
ledger creation. The service binds only 127.0.0.1:8788. External routing
requires a separate cutover. Never expose the whole listener.

Rollback before cutover leaves the unit disabled and stopped. After intake
begins, stop upstream delivery first, preserve the database and reconcile
receipts per RECEIVER.md before switching versions. Never replace the ledger
with an empty one.

## HTTPS staging — 2026-12-15

The receiver is now enabled and running on an installation-bound empty ledger.
The preview has separate network and state. At staging the GitHub App remained
disconnected until its webhook shared a new signing value with the receiver. The
initial random server-only value must never be exported. Do not use the preview
value.

Traefik uses steward.traefik.yaml.tpl as a dedicated dynamic file, without a
second TLS proxy. Substitute the verified Docker gateway, interface and proxy IP
in the route and steward-ingress templates. Match the internal UFW rule to that
exact interface, source, gateway and port. Recheck the mapping whenever Coolify
recreates its network or proxy. No public listener on port 18788. The systemd
socket is wanted by the receiver. Restarting the receiver preserved local
readiness (204) and HTTPS rejection of unsigned JSON (401). The public DNS
resolver and VPS resolved correctly. Windows required an explicit address during
the first check. At this point host reboot and external signed delivery were
untested.

For first activation only, replace **INSTALLATION_ID** in
provision-receiver.sh.tpl with the confirmed numeric installation ID before
installing root-only as /etc/floorp-steward/provision. Run interactively on the
server, never pass the secret as an argument. After the provisioned marker
exists the helper refuses another run. Verify a signed GitHub ping before
relying on event delivery.

Rollback before live intake: deactivate GitHub delivery first, remove the
Steward route only, stop and disable the receiver and its socket, then remove
the matching internal firewall rule. Retain the ledger and private
configuration.

## Live webhook verification — 2026-12-15

Floorp Steward is installed for Floorp-Projects/Floorp with read-only Issues,
Pull requests and Metadata permissions. Webhook active, SSL verification on.
GitHub confirmed the subscription update for issues, issue_comment, pull_request
and pull_request_review. Recent Deliveries showed HTTP 204 for both ping and
installation.new_permissions_accepted. The receiver verifies the signature
before acknowledging these control events and does not queue them.

The subsequent read-only ledger check returned zero deliveries, pending items,
jobs and operations. No test issue or PR was created. Signed transport is
verified. Live issue persistence, downstream work and host reboot remain
unverified. Do not infer application processing from a successful ping.

## Live Issue receipt check — 2026-12-15

One explicitly synthetic public test issue was created and then closed:
https://github.com/Floorp-Projects/Floorp/issues/3319

The receiver started at zero deliveries. Before closure, a read-only query for
issue 3319 showed one receipt with a digest, tracked=1 and pending=1. After
closure the same issue had two receipts with digests, revision 2, action=closed
and state=closed. It had no entry in github_first_openings. The intake-only
deployment retains the latest revision pending classification. The totals were
two deliveries, one pending, zero jobs and zero operations. No manual ledger
edits were made. This verifies live Issue intake and persistence, not comment or
PR delivery, classification, or outbound automation.

## Follow-up on 2026-12-16 JST

The receiver is still intake-only. A separate single-use controller completed
[the scoped synthetic trial](PRODUCTION-CONNECTIONS.md) from signed opening to
draft #3324. The trial did not claim a production job. The automatic opening
watcher performs read-only checks and cannot start an ACP session.
