[Unit]
Description=Forward Steward traffic to receiver loopback
After=steward-receiver.service
PartOf=steward-receiver.service
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd --exit-idle-time=60s 127.0.0.1:8788
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
CapabilityBoundingSet=
IPAddressDeny=any
IPAddressAllow=localhost ${COOLIFY_PROXY_IPV4}/32
MemoryMax=64M
