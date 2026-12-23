#!/usr/bin/env bash
# Stage only the files that belong in the amd64 brain image.
set -euo pipefail
version=${1:?supply the commit ID}
context=$(mktemp -d)
trap 'rm -rf -- "$context"' EXIT
cp -R web docker out/noe-brain THIRD_PARTY_NOTICES.md "$context/"
cp /etc/ssl/certs/ca-certificates.crt "$context/"
(
  cd "$context"
  curl -fsSL --retry 3 https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz -o caddy.tar.gz
  curl -fsSL --retry 3 https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz -o age.tar.gz
  sha256sum -c <<'SUMS'
5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb  caddy.tar.gz
63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  age.tar.gz
SUMS
  tar xzf caddy.tar.gz caddy
  tar xzf age.tar.gz age/age age/age-keygen
  rm -- ./*.tar.gz
  docker buildx build --load -f docker/noe-brain.Containerfile --build-arg "VERSION=$version" -t "ghcr.io/mariogk/noe-brain:$version" .
)
