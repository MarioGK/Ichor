# syntax=docker/dockerfile:1.7
# Agent 37 `vm` (KVM) golden image for Noe sandboxes.
#
# Extends BASE_IMAGE (sandbox-default) and adds:
# - dockerd + Docker CLI + containerd + Compose + buildx
#   (storage pinned to /home/node/.docker-data via docker/docker-daemon.json so
#    image pulls never target the writable OS overlay!)
# - Playwright + headless Chromium
#   (runtime PLAYWRIGHT_BROWSERS_PATH=/home/node/.caches/ms-playwright,
#    baked payload under /opt/noe/defaults/ms-playwright and seeded on first boot)
#
# Invariants (plan §10.7, §10.8; Astra H10, H11):
# - Multi-stage linux/amd64 build.
# - Nothing baked inside /home/node.

# Default matches local images.yml builds; override via --build-arg BASE_IMAGE=<private-registry-ref> as needed.
ARG BASE_IMAGE=noe-sandbox-default:local
FROM --platform=linux/amd64 ${BASE_IMAGE} AS vm-runtime

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG PLAYWRIGHT_VERSION=1.66.1
ARG BAKE_CHROMIUM=true
ARG DOCKER_DATA_ROOT=/home/node/.docker-data

LABEL org.opencontainers.image.title="Noe Sandbox (vm / KVM)" \
      org.opencontainers.image.description="Agent 37 KVM golden image for Noe sandboxes with Docker-on-persistent-disk and Playwright Chromium" \
      dev.noe.runtime="vm"

# Install Docker Engine, containerd, Compose, buildx, and KVM/mesh networking helpers.
# Debian APT package versions carry distro suffixes, so docker-ce/containerd.io/plugins
# install unpinned here; reference upstream pins live in docker/manifest/toolchain.lock.json (vmExtras).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      dbus \
      fuse-overlayfs \
      gnupg \
      iproute2 \
      iptables \
      slirp4netns \
      uidmap \
      wireguard-tools \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && . /etc/os-release \
    && printf 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian %s stable\n' "${VERSION_CODENAME}" \
       > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      containerd.io \
      docker-buildx-plugin \
      docker-ce \
      docker-ce-cli \
      docker-compose-plugin \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/man/* /usr/share/info/* \
    && find /usr/share/doc -depth -type f ! -name copyright -delete \
    && find /usr/share/doc -empty -delete \
    && find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'C*' ! -name 'locale.alias' -exec rm -rf {} +

# Configure Docker daemon to store images, layers, containers, and volumes on persistent disk.
COPY docker/docker-daemon.json /etc/docker/daemon.json

# Install Playwright under /opt/playwright and bake headless Chromium under /opt/noe/defaults/ms-playwright
# (NEVER inside /home/node; entrypoint.sh seeds /home/node/.caches/ms-playwright on first boot).
RUN set -euo pipefail; \
    export HOME=/tmp/pw-build-home; \
    export npm_config_cache=/tmp/pw-npm-cache; \
    export PLAYWRIGHT_BROWSERS_PATH=/opt/noe/defaults/ms-playwright; \
    mkdir -p "${HOME}" "${npm_config_cache}" /opt/playwright "${PLAYWRIGHT_BROWSERS_PATH}"; \
    npm install --prefix /opt/playwright --no-audit --no-fund "playwright@${PLAYWRIGHT_VERSION}"; \
    /opt/playwright/node_modules/.bin/playwright install-deps chromium; \
    if [[ "${BAKE_CHROMIUM}" == "true" ]]; then \
      /opt/playwright/node_modules/.bin/playwright install chromium; \
    fi; \
    ln -sf /opt/playwright/node_modules/.bin/playwright /usr/local/bin/playwright; \
    find /opt/playwright/node_modules -type f -name '*.map' -delete; \
    apt-get clean; \
    rm -rf "${HOME}" "${npm_config_cache}" /var/lib/apt/lists/* /var/cache/apt/* /usr/share/man/* /usr/share/info/*; \
    find /usr/share/doc -depth -type f ! -name copyright -delete; \
    find /usr/share/doc -empty -delete; \
    find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'C*' ! -name 'locale.alias' -exec rm -rf {} +

# Runtime environment for persistent-disk Docker & Playwright storage (preserves NOE_RUN_AS_USER=node)
ENV NOE_RUNTIME_TYPE=vm \
    NOE_ENABLE_DOCKERD=auto \
    NOE_RUN_AS_USER=node \
    DOCKER_DATA_ROOT=${DOCKER_DATA_ROOT} \
    PLAYWRIGHT_BROWSERS_PATH=/home/node/.caches/ms-playwright \
    NOE_PLAYWRIGHT_DEFAULTS_DIR=/opt/noe/defaults/ms-playwright

# Configure standalone containerd root on persistent disk, record VM metadata under /opt/noe,
# and verify /home/node was not polluted during build (Astra H10).
RUN <<'SCRIPT'
set -euo pipefail
mkdir -p /etc/containerd
cat <<EOF > /etc/containerd/config.toml
version = 2
root = "${DOCKER_DATA_ROOT}/containerd"
state = "/run/containerd"
EOF

printf '{"runtimeType":"vm","arch":"linux/amd64","dockerDataRoot":"%s","playwrightVersion":"%s","chromiumBaked":%s,"playwrightBrowsersPath":"/home/node/.caches/ms-playwright","playwrightDefaultsDir":"/opt/noe/defaults/ms-playwright"}\n' \
  "${DOCKER_DATA_ROOT}" \
  "${PLAYWRIGHT_VERSION}" \
  "${BAKE_CHROMIUM}" \
  > /opt/noe/image-meta-vm.json

test -z "$(ls -A /home/node 2>/dev/null || true)" \
  || { echo "ERROR: /home/node must stay empty in the golden image (Astra H10)" >&2; exit 1; }
SCRIPT

WORKDIR /opt/noe
EXPOSE 18420

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:18420/_noe/livez >/dev/null || exit 1

# Explicit root startup required for dockerd, persistent-disk ownership, and NetBird TUN;
# entrypoint.sh drops `noe` to NOE_RUN_AS_USER=node (UID 1000) before exec.
USER root

ENTRYPOINT ["/opt/noe/bin/entrypoint.sh"]
