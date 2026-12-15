#!/bin/bash
set -euo pipefail
verify=false
if [[ ${1:-} == --verify-only ]]; then verify=true; shift; fi
[[ $# == 3 && $1 =~ ^[1-9][0-9]*$ && $2 =~ ^[1-9][0-9]*$ && $3 =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || exit 2
cd /opt/floorp-steward/sandbox
read_opening() {
  systemd-run --quiet --wait --pipe --collect --unit=steward-opening-check \
    -p User=steward-receiver -p DynamicUser=yes -p PrivateNetwork=yes \
    -p StateDirectory=steward-receiver -p StateDirectoryMode=0700 \
    -p WorkingDirectory=/var/lib/steward-receiver -p ProtectSystem=strict \
    -p ProtectHome=yes -p PrivateTmp=yes -p NoNewPrivileges=yes \
    -p RuntimeMaxSec=15 -E DENO_DIR=/tmp/deno -E DENO_NO_UPDATE_CHECK=1 \
    /opt/floorp-steward/releases/8c0c6856f427/bin/deno run --no-prompt --cached-only \
    --allow-read=./steward.sqlite --deny-net "$PWD/rootfs/opt/steward/deploy/receipt_probe.ts" "$@"
}
issue=$(read_opening "$@")
[[ "$issue" == "$2" ]] || exit 1
if $verify; then exit 0; fi
systemd-run --wait --pipe --collect --unit=steward-test-issue \
  -p PrivateNetwork=yes -p PrivateTmp=yes -p CPUQuota=200% \
  -p MemoryMax=4G -p MemorySwapMax=0 -p TasksMax=256 -p RuntimeMaxSec=60 \
  -p RuntimeDirectory=steward-test-issue -p RuntimeDirectoryMode=0700 \
  -p WorkingDirectory=/run/steward-test-issue \
  /usr/bin/python3 -I - "$issue" <<'PY'
import json,os,sys
root="/opt/floorp-steward/sandbox"
with open(root+"/config.json") as src:
    cfg=json.load(src)
cfg["root"]["path"]=root+"/rootfs"
cfg["process"]["args"].append(sys.argv[1])
with open("config.json","x") as dest:
    json.dump(cfg,dest)
os.execv(root+"/runtime/runsc",["runsc","--root=/run/steward-test-issue/runtime","--network=none","--ignore-cgroups=true","run","steward-test-issue"])
PY
[[ "$(read_opening "$@")" == "$issue" ]]
echo "Opening remains pending; no production claim or prompt."
