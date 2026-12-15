# Stage 1 receiver — 2026-12-15

The installed unit pins release 8c0c6856f42710ec1bd75a883c9ef610d6f0db40
(ZIP SHA-256 6a8f114ce5f5c0e60c337723e06d60ea948e19f70e92883ee6ef8c7a8b00f78f).
Deno 2.9.4 and receiver/ are under /opt/floorp-steward/releases/8c0c6856f427.
The installed /etc/systemd/system/steward-receiver.service is disabled and inactive.
No webhook routing, real credentials or production ledger were provisioned.

## Checks on the VPS

- Independent archive, revision and extracted-file verification before and after testing.
- Private network and temporary SQLite. Receiver smoke passed including crash recovery,
  verified inventory restore, replay, conflict, offline gaps and writer timeout.
- Transient unit with the same limits and executable, private network and temporary
  working directory. Two starts with the same synthetic ledger, graceful SIGTERM,
  /healthz and /readyz 204 both times. Unsigned JSON POST /hooks/github returned
  401 both times. Zero deliveries, pending items, jobs and operations.
- Separate DynamicUser units reused the same synthetic StateDirectory database
  across two starts (same inode, /readyz 204 both times). Test state removed.
- Installed unit skipped startup with missing environment file. No persistent
  database or listener. Four Coolify-related containers running after checks.
- Not tested with real GitHub traffic, production storage, network routing or host reboot.

## Activation boundary

Follow RECEIVER.md for receiver identity, initialisation and restore. This unit uses
/var/lib/steward-receiver as the working directory for steward.sqlite and absolute
module paths in the pinned release. Keep the state directory managed by systemd
(DynamicUser). Do not initialise a ledger in the release tree. Before activation
establish production backup and restore, and
provision the installation ID and signing secret via the approved secret manager
in a root-only /etc/floorp-steward/receiver.env. Never commit this file.
No automatic ledger creation. The service binds only 127.0.0.1:8788.
External routing requires a separate cutover. Never expose the whole listener.

Rollback before cutover leaves the unit disabled and stopped. After intake begins,
stop upstream delivery first, preserve the database and reconcile receipts per
RECEIVER.md before switching versions. Never replace the ledger with an empty one.
