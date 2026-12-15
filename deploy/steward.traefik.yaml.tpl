http:
  routers:
    floorp-steward:
      rule: "Host(`steward.ex.invalid`) && Path(`/hooks/github`) && Method(`POST`)"
      entryPoints: [https]
      tls:
        certResolver: letsencrypt
      middlewares: [floorp-steward-limit]
      service: floorp-steward
  middlewares:
    floorp-steward-limit:
      buffering:
        maxRequestBodyBytes: 1000000
  services:
    floorp-steward:
      loadBalancer:
        servers:
          - url: "http://${COOLIFY_GATEWAY}:18788"
