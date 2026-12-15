#!/bin/bash
set -euo pipefail
umask 077
cd /etc/floorp-steward
[[ -t 0 && -f receiver.env && ! -e provisioned ]] || exit 1
exec 9>setup.lock
flock -n 9
[[ ! -e provisioned ]] || exit 1
IFS= read -rs -p "New Steward webhook secret (48-128 random alphanumeric characters): " first
echo
[[ "$first" =~ ^[A-Za-z0-9]{48,128}$ ]] || { echo "Invalid format. No change."; exit 1; }
IFS= read -rs -p "Repeat: " second
echo
[[ "$first" == "$second" ]] || { echo "Mismatch. No change."; exit 1; }
tmp=$(mktemp ./receiver.env.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
printf 'STEWARD_INSTALLATION_ID=__INSTALLATION_ID__\nSTEWARD_WEBHOOK_SECRET=%s\n' "$first" > "$tmp"
unset first second
mv -T "$tmp" receiver.env
touch provisioned
systemctl restart steward-receiver.service
curl --retry 5 --retry-connrefused --retry-delay 1 -fsS -o /dev/null --max-time 5 http://127.0.0.1:8788/readyz
echo "Steward is ready. Apply the same value to the GitHub App."
