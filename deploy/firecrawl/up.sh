#!/bin/bash
# Beta (Apple container on macOS 15). Only publish on the VM bridge, never on the LAN.
set -eu
export PATH=/usr/local/bin:$PATH
cd "$(dirname "$0")"
bridge=192.168.64.1
firecrawl=ghcr.io/firecrawl/firecrawl@sha256:de8becba9fa3e4d5e6ceff1043a59114a61ae5e7bcf9eb5e1f09b737be9f986f
index=docker.io/searxng/searxng@sha256:65fbc80818551d6709ec3e231a4c33fa10fa51102be750fae1cffa0f5d29103b
container image pull --progress none --platform linux/arm64 "$index"
container image pull --progress none --platform linux/arm64 "$firecrawl"
for name in ichor-firecrawl ichor-search-index; do
  if container ls -aq -l ichor.service=research | grep -qx "$name"; then
    container stop "$name" || true
    container rm "$name"
  fi
done
common=(-d --cpus 1 --memory 512M -l homelab.autostart=true -l ichor.service=research)
container run "${common[@]}" --name ichor-search-index -p "$bridge:18381:8080" \
  -e GRANIAN_WORKERS=1 --entrypoint sh "$index" -ec '
  if [ ! -f /etc/searxng/settings.yml ]; then
    sed -i "s/image_proxy: true/image_proxy: false/;s/use_default_settings: true/use_default_settings:\\n  engines:\\n    keep_only: [duckduckgo, mojeek, startpage, yahoo]/" settings.template.yml
    printf "\nsearch:\n  formats: [html, json]\noutgoing:\n  request_timeout: 3.5\n  max_request_timeout: 4.5\n" >> settings.template.yml
  fi
  exec ./entrypoint.sh'
container run "${common[@]}" --name ichor-firecrawl -p "$bridge:18382:3002" -u node \
  -e SEARXNG_ENDPOINT="http://$bridge:18381" -e SEARXNG_ENGINES=duckduckgo,mojeek,startpage,yahoo \
  -e LOGGING_LEVEL=error "$firecrawl" node -e "$(cat search.cjs)"
for attempt in {1..20}; do
  if curl -fsS --max-time 2 "http://$bridge:18381/healthz" 2>/dev/null &&
     curl -fsS --max-time 2 "http://$bridge:18382/health" 2>/dev/null; then
    container exec -u bun ichor-app touch /data/ichor/firecrawl
    echo " Enabled private Firecrawl search."
    exit 0
  fi
  sleep 1
done
echo "Check container logs for ichor-firecrawl and ichor-search-index." >&2
exit 1
