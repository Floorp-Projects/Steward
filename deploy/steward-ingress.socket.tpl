[Unit]
Description=Steward webhook ingress from Coolify
After=docker.service
PartOf=steward-receiver.service
[Socket]
ListenStream=${COOLIFY_GATEWAY}:18788
BindToDevice=${COOLIFY_BRIDGE}
IPAddressDeny=any
IPAddressAllow=${COOLIFY_PROXY_IPV4}/32
[Install]
WantedBy=steward-receiver.service
