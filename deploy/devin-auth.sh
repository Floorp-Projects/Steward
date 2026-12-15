#!/bin/bash
# Only the operator runs login, directly on a private interactive terminal.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID = 0 && $# = 1 ]] || exit 2
root=/opt/floorp-steward/sandbox/rootfs
cli=/opt/devin/bin/devin
io=--pipe
case "$1" in
  login) [[ -t 0 && -t 1 ]] || exit 2
         io=--pty
         task=("$cli" auth login --process-model in-process --force-manual-token-flow) ;;
  connectivity) task=(/bin/deno eval --cached-only 'for (const host of ["app.devin.ai","api.devin.ai","server.codeium.com"]) {
    try {
      const r=await fetch("https://"+host+"/",{method:"HEAD",redirect:"manual",signal:AbortSignal.timeout(6000)});
      console.log(host,"TLS OK",r.status);
    } catch(e) {console.error(host,e.message.slice(0,150));Deno.exitCode=1;}
  }') ;;
  check) if [[ -t 0 && -t 1 ]]; then io=--pty; fi; task=("$cli" --version) ;;
  acp-check) task=("$cli" acp --process-model in-process --agent-type summarizer) ;;
  status) task=("$cli" auth status --process-model in-process) ;;
  *) exit 2 ;;
esac
# Resolve at startup. These are HTTPS service destinations, not a general
# egress grant. Pin the lookup results inside the private filesystem.
state=/var/lib/steward-devin
dir=$(mktemp -d /run/steward-login.XXXXXXXX)
trap 'rm -f -- "$dir/hosts"; rmdir "$dir"' EXIT
python3 -I - "$dir/hosts" <<'PY'
import ipaddress, socket, sys
with open(sys.argv[1],"x") as f:
    for host in ("app.devin.ai","api.devin.ai","server.codeium.com"):
        ips = {e[4][0] for e in socket.getaddrinfo(host,443,socket.AF_INET,socket.SOCK_STREAM)}
        if not ips or not all(ipaddress.ip_address(ip).is_global for ip in ips):
            raise SystemExit("Unusable Devin endpoint")
        for ip in sorted(ips):
            print(ip,host,file=f)
PY
chmod 644 "$dir/hosts"
allowed=$(cut -d' ' -f1 "$dir/hosts" | sort -u | paste -sd' ')
systemd-run --quiet --wait --collect "$io" --unit=steward-devin-auth \
  -p DynamicUser=yes -p User=steward-devin \
  -p StateDirectory=steward-devin -p StateDirectoryMode=0700 \
  -p "RootDirectory=$root" -p MountAPIVFS=yes -p "BindReadOnlyPaths=$dir/hosts:/etc/hosts" \
  -p "TemporaryFileSystem=/tmp:mode=1777,size=256M" -p WorkingDirectory=/tmp \
  -p UMask=0077 -p NoNewPrivileges=yes -p CapabilityBoundingSet= \
  -p ProtectSystem=strict -p ProtectHome=yes -p ProtectKernelTunables=yes \
  -p ProtectControlGroups=yes -p PrivateDevices=yes -p RestrictSUIDSGID=yes \
  -p "RestrictAddressFamilies=AF_UNIX AF_INET" -p IPAddressDeny=any -p "IPAddressAllow=$allowed" \
  -p CPUQuota=200% -p MemoryMax=1G -p TasksMax=128 -p RuntimeMaxSec=900 \
  -E DENO_NO_UPDATE_CHECK=1 -E DENO_DIR=/tmp/deno -E HOME=/tmp -E "XDG_DATA_HOME=$state" -E PATH=/bin:/opt/devin/bin -E TERM=xterm-256color \
  "${task[@]}"
