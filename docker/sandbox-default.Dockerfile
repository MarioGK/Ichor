# syntax=docker/dockerfile:1.7
# Agent 37 `default` (gVisor) golden image for Noe sandboxes.
#
# Invariants (plan §10.7, §10.8; Astra H10, H11):
# - Multi-stage linux/amd64 build.
# - EVERYTHING baked in the image lives under /opt or /usr/local — NEVER inside /home/node,
#   because Agent 37 mounts the billed persistent disk over /home/node.
# - Operator-built private templates enable proprietary vendor CLIs via
#   --build-arg INSTALL_VENDOR_CLIS=true (never bake credentials into the image).
# - Tool versions & optional SHA-256 digests align with docker/manifest/toolchain.lock.json.
#   Set REQUIRE_PINNED_DIGESTS=true in CI/release builds to fail closed on unpinned artifacts.

ARG DEBIAN_VERSION=bookworm-slim
ARG DOTNET_SDK_VERSION=11.0.100
ARG DOTNET_SDK_SHA256=""
ARG GO_VERSION=1.27.5
ARG GO_SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG NODE_VERSION=24.24.0
ARG NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG PNPM_VERSION=12.30.1
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
ARG UV_VERSION=0.14.0
ARG UV_SHA256=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
ARG GH_VERSION=2.108.0
ARG GH_SHA256=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG TTYD_VERSION=1.7.7
ARG TTYD_SHA256=8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55
ARG NETBIRD_VERSION=0.85.2
ARG NETBIRD_SHA256=1bc4c4c2349919c64a3686df5c92ce4dd562a1d612d43d2af55035c656d0bf00
ARG REQUIRE_PINNED_DIGESTS=false

# Operator-build-arg hooks for vendor CLIs (private templates only; plan §2.2, §10.7)
ARG INSTALL_VENDOR_CLIS=false
ARG CLAUDE_CODE_VERSION=2.1.352
ARG CODEX_VERSION=0.179.0
ARG OPENCODE_VERSION=2.6.4
ARG OPENCODE_NPM_PACKAGE=@opencode/cli
ARG PI_CODING_AGENT_VERSION=0.73.1
ARG INSTALL_ANTIGRAVITY_ACP=false
ARG ANTIGRAVITY_ACP_NPM_PACKAGE=""
ARG ANTIGRAVITY_ACP_TARBALL_URL=""
ARG ANTIGRAVITY_ACP_SHA256=""

# Optional Noe binary installation (prebuilt release archive OR source build)
ARG BUILD_NOE_FROM_SOURCE=false
ARG NOE_BIN_URL=""
ARG NOE_BIN_SHA256=""
ARG NOE_HOME_SCHEMA_VERSION=1

# ------------------------------------------------------------------------------
# Stage 1: Common download helper base (linux/amd64)
# ------------------------------------------------------------------------------
FROM --platform=linux/amd64 debian:${DEBIAN_VERSION} AS downloader

ARG REQUIRE_PINNED_DIGESTS

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      tar \
      unzip \
      xz-utils \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

RUN <<'SCRIPT'
set -eu
cat <<'EOF' > /usr/local/bin/fetch-verified
#!/usr/bin/env bash
set -euo pipefail
url="$1"
out="$2"
expected_sha="${3:-}"
require_pin="${4:-false}"

if [[ "${require_pin}" == "true" && -z "${expected_sha}" ]]; then
  printf 'ERROR: REQUIRE_PINNED_DIGESTS=true but no SHA-256 provided for %s\n' "${url}" >&2
  exit 1
fi

curl -fsSL --retry 3 --retry-delay 2 -o "${out}" "${url}"

if [[ -n "${expected_sha}" ]]; then
  printf '%s  %s\n' "${expected_sha}" "${out}" | sha256sum -c -
fi
EOF
chmod 0755 /usr/local/bin/fetch-verified
SCRIPT

# ------------------------------------------------------------------------------
# Stage 2: .NET 11 SDK (11.0.100) -> /opt/dotnet
# ------------------------------------------------------------------------------
FROM downloader AS toolchain-dotnet

ARG DOTNET_SDK_VERSION
ARG DOTNET_SDK_SHA256
ARG REQUIRE_PINNED_DIGESTS

RUN mkdir -p /opt/dotnet \
    && /usr/local/bin/fetch-verified \
      "https://builds.dotnet.microsoft.com/dotnet/Sdk/${DOTNET_SDK_VERSION}/dotnet-sdk-${DOTNET_SDK_VERSION}-linux-x64.tar.gz" \
      /tmp/dotnet-sdk.tar.gz \
      "${DOTNET_SDK_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xzf /tmp/dotnet-sdk.tar.gz -C /opt/dotnet \
    && rm -f /tmp/dotnet-sdk.tar.gz \
    && find /opt/dotnet -type f -name '*.pdb' -delete \
    && find /opt/dotnet/packs -path '*/ref/*/*.xml' -type f -delete \
    && find /opt/dotnet/sdk -type f -name '*.xml' ! -path '*/SdkResolvers/*' \
         -exec sh -c 'for f do if grep -q "<doc>" "$f"; then rm -f "$f"; fi; done' _ {} + \
    && find /opt/dotnet -type f -name '*.resources.dll' -delete \
    && find /opt/dotnet/sdk -type d -empty -delete

# ------------------------------------------------------------------------------
# Stage 3: Go -> /opt/go
# ------------------------------------------------------------------------------
FROM downloader AS toolchain-go

ARG GO_VERSION
ARG GO_SHA256
ARG REQUIRE_PINNED_DIGESTS

RUN /usr/local/bin/fetch-verified \
      "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
      /tmp/go.tar.gz \
      "${GO_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xzf /tmp/go.tar.gz -C /opt \
    && rm -rf /tmp/go.tar.gz /opt/go/doc /opt/go/test /opt/go/misc

# ------------------------------------------------------------------------------
# Stage 4: Node 24 + pnpm -> /opt/node
# ------------------------------------------------------------------------------
FROM downloader AS toolchain-node

ARG NODE_VERSION
ARG NODE_SHA256
ARG PNPM_VERSION
ARG REQUIRE_PINNED_DIGESTS

RUN mkdir -p /opt/node \
    && /usr/local/bin/fetch-verified \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
      /tmp/node.tar.xz \
      "${NODE_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 \
    && rm -f /tmp/node.tar.xz \
    && PATH="/opt/node/bin:${PATH}" HOME=/tmp/pnpm-build npm_config_cache=/tmp/pnpm-cache \
         /opt/node/bin/npm install -g --prefix /opt/node --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
    && rm -rf \
         /tmp/pnpm-build \
         /tmp/pnpm-cache \
         /opt/node/share/doc \
         /opt/node/share/man \
         /opt/node/lib/node_modules/npm/man \
         /opt/node/lib/node_modules/npm/docs/content \
         /opt/node/lib/node_modules/npm/docs/output \
         /opt/node/CHANGELOG.md \
         /opt/node/README.md \
    && find /opt/node/lib/node_modules -type f -name '*.map' -delete

# ------------------------------------------------------------------------------
# Stage 5: Bun, uv, gh, ttyd, netbird (BSD-3 client) -> /opt & /usr/local/bin
# ------------------------------------------------------------------------------
FROM downloader AS toolchain-tools

ARG BUN_VERSION
ARG BUN_SHA256
ARG UV_VERSION
ARG UV_SHA256
ARG GH_VERSION
ARG GH_SHA256
ARG TTYD_VERSION
ARG TTYD_SHA256
ARG NETBIRD_VERSION
ARG NETBIRD_SHA256
ARG REQUIRE_PINNED_DIGESTS

RUN mkdir -p /opt/bun/bin /opt/tools/bin \
    && /usr/local/bin/fetch-verified \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
      /tmp/bun.zip \
      "${BUN_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && unzip -q /tmp/bun.zip -d /tmp/bun-unpack \
    && install -m 0755 /tmp/bun-unpack/bun-linux-x64/bun /opt/bun/bin/bun \
    && ln -sf /opt/bun/bin/bun /opt/bun/bin/bunx \
    && rm -rf /tmp/bun.zip /tmp/bun-unpack

RUN /usr/local/bin/fetch-verified \
      "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" \
      /tmp/uv.tar.gz \
      "${UV_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xzf /tmp/uv.tar.gz -C /tmp \
    && install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uv /opt/tools/bin/uv \
    && install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uvx /opt/tools/bin/uvx \
    && rm -rf /tmp/uv.tar.gz /tmp/uv-x86_64-unknown-linux-gnu

RUN /usr/local/bin/fetch-verified \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      /tmp/gh.tar.gz \
      "${GH_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xzf /tmp/gh.tar.gz -C /tmp \
    && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /opt/tools/bin/gh \
    && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_amd64"

RUN /usr/local/bin/fetch-verified \
      "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64" \
      /opt/tools/bin/ttyd \
      "${TTYD_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && chmod 0755 /opt/tools/bin/ttyd

# NetBird BSD-3 client binary only (never vendor AGPL server code)
RUN /usr/local/bin/fetch-verified \
      "https://github.com/netbirdio/netbird/releases/download/v${NETBIRD_VERSION}/netbird_${NETBIRD_VERSION}_linux_amd64.tar.gz" \
      /tmp/netbird.tar.gz \
      "${NETBIRD_SHA256}" \
      "${REQUIRE_PINNED_DIGESTS}" \
    && tar -xzf /tmp/netbird.tar.gz -C /tmp netbird \
    && install -m 0755 /tmp/netbird /opt/tools/bin/netbird \
    && rm -f /tmp/netbird.tar.gz /tmp/netbird

# ------------------------------------------------------------------------------
# Stage 6: Optional vendor CLI layer (operator-built private templates only)
# ------------------------------------------------------------------------------
FROM --platform=linux/amd64 debian:${DEBIAN_VERSION} AS vendor-clis

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG INSTALL_VENDOR_CLIS
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG OPENCODE_VERSION
ARG OPENCODE_NPM_PACKAGE
ARG PI_CODING_AGENT_VERSION
ARG INSTALL_ANTIGRAVITY_ACP
ARG ANTIGRAVITY_ACP_NPM_PACKAGE
ARG ANTIGRAVITY_ACP_TARBALL_URL
ARG ANTIGRAVITY_ACP_SHA256
ARG REQUIRE_PINNED_DIGESTS

COPY --from=toolchain-node /opt/node /opt/node
COPY --from=downloader /usr/local/bin/fetch-verified /usr/local/bin/fetch-verified

ENV PATH="/opt/vendor-clis/bin:/opt/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      tar \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* \
    && mkdir -p /opt/vendor-clis/bin

# Never write build caches or credentials under /home/node.
RUN set -euo pipefail; \
    export HOME=/tmp/vendor-build-home; \
    export npm_config_cache=/tmp/vendor-npm-cache; \
    mkdir -p "${HOME}" "${npm_config_cache}"; \
    if [[ "${INSTALL_VENDOR_CLIS}" == "true" ]]; then \
      npm install -g --prefix /opt/vendor-clis --no-audit --no-fund \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
        "${OPENCODE_NPM_PACKAGE}@${OPENCODE_VERSION}" \
        "@mariozechner/pi-coding-agent@${PI_CODING_AGENT_VERSION}"; \
      command -v pi >/dev/null 2>&1 || { echo "ERROR: @mariozechner/pi-coding-agent (pi) is mandatory when INSTALL_VENDOR_CLIS=true" >&2; exit 1; }; \
    fi; \
    if [[ "${INSTALL_ANTIGRAVITY_ACP}" == "true" ]]; then \
      if [[ -n "${ANTIGRAVITY_ACP_TARBALL_URL}" ]]; then \
        /usr/local/bin/fetch-verified \
          "${ANTIGRAVITY_ACP_TARBALL_URL}" \
          /tmp/antigravity-acp.tar.gz \
          "${ANTIGRAVITY_ACP_SHA256}" \
          "${REQUIRE_PINNED_DIGESTS}"; \
        tar -xzf /tmp/antigravity-acp.tar.gz -C /opt/vendor-clis; \
        rm -f /tmp/antigravity-acp.tar.gz; \
      elif [[ -n "${ANTIGRAVITY_ACP_NPM_PACKAGE}" ]]; then \
        npm install -g --prefix /opt/vendor-clis --no-audit --no-fund "${ANTIGRAVITY_ACP_NPM_PACKAGE}"; \
      else \
        echo "ERROR: INSTALL_ANTIGRAVITY_ACP=true requires ANTIGRAVITY_ACP_TARBALL_URL or ANTIGRAVITY_ACP_NPM_PACKAGE (operator private template only)" >&2; \
        exit 1; \
      fi; \
    fi; \
    if [[ -d /opt/vendor-clis/lib/node_modules ]]; then \
      find /opt/vendor-clis/lib/node_modules -type f -name '*.map' -delete; \
      find /opt/vendor-clis/lib/node_modules -type d \
        \( -name 'test' -o -name 'tests' -o -name '__tests__' -o -name 'docs' \) \
        ! -path '*/dist/*' ! -path '*/build/*' ! -path '*/lib/*' \
        ! -path '*/@types/*' ! -path '*/@mariozechner/pi-coding-agent/docs' \
        -prune -exec rm -rf {} +; \
    fi; \
    rm -rf "${HOME}" "${npm_config_cache}"

# ------------------------------------------------------------------------------
# Stage 7: Optional Noe host binary staging (/opt/noe/bin)
# ------------------------------------------------------------------------------
FROM downloader AS noe-dist

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG BUILD_NOE_FROM_SOURCE
ARG NOE_BIN_URL
ARG NOE_BIN_SHA256
ARG REQUIRE_PINNED_DIGESTS

COPY --from=toolchain-dotnet /opt/dotnet /opt/dotnet
WORKDIR /src

# Build context copy is optional in prebuilt tarball flows; mount source read-only when enabled.
RUN --mount=type=bind,source=.,target=/repo,ro \
    set -euo pipefail; \
    mkdir -p /opt/noe/bin; \
    if [[ "${BUILD_NOE_FROM_SOURCE}" == "true" ]]; then \
      export HOME=/tmp/noe-build-home; \
      export DOTNET_CLI_HOME=/tmp/noe-build-home/.dotnet; \
      export NUGET_PACKAGES=/tmp/noe-build-home/.nuget; \
      export DOTNET_CLI_TELEMETRY_OPTOUT=1; \
      mkdir -p "${HOME}" "${DOTNET_CLI_HOME}" "${NUGET_PACKAGES}" /tmp/noe-artifacts; \
      /opt/dotnet/dotnet restore /repo/src/Noe.Host/Noe.Host.csproj \
        -r linux-x64 \
        -p:ArtifactsPath=/tmp/noe-artifacts \
        -p:PublishReadyToRun=true; \
      /opt/dotnet/dotnet publish /repo/src/Noe.Host/Noe.Host.csproj \
        -c Release \
        -r linux-x64 \
        --no-restore \
        --no-self-contained \
        -p:ArtifactsPath=/tmp/noe-artifacts \
        -p:PublishReadyToRun=true \
        -p:DebugType=None \
        -p:DebugSymbols=false \
        -o /opt/noe/bin; \
      rm -f /opt/noe/bin/*.pdb; \
      chmod 0755 /opt/noe/bin/noe; \
      rm -rf "${HOME}" /tmp/noe-artifacts; \
    elif [[ -n "${NOE_BIN_URL}" ]]; then \
      /usr/local/bin/fetch-verified \
        "${NOE_BIN_URL}" \
        /tmp/noe.tar.gz \
        "${NOE_BIN_SHA256}" \
        "${REQUIRE_PINNED_DIGESTS}"; \
      tar -xzf /tmp/noe.tar.gz -C /opt/noe/bin; \
      chmod 0755 /opt/noe/bin/noe; \
      rm -f /tmp/noe.tar.gz; \
    else \
      printf 'WARN: Noe binary not bundled in this build (pass BUILD_NOE_FROM_SOURCE=true or NOE_BIN_URL=...)\n' >&2; \
    fi

# ------------------------------------------------------------------------------
# Final Stage: Runtime image (default / gVisor)
# ------------------------------------------------------------------------------
FROM --platform=linux/amd64 debian:${DEBIAN_VERSION} AS runtime

ARG DOTNET_SDK_VERSION
ARG GO_VERSION
ARG NODE_VERSION
ARG PNPM_VERSION
ARG BUN_VERSION
ARG UV_VERSION
ARG GH_VERSION
ARG TTYD_VERSION
ARG NETBIRD_VERSION
ARG INSTALL_VENDOR_CLIS
ARG NOE_HOME_SCHEMA_VERSION

LABEL org.opencontainers.image.title="Noe Sandbox (default / gVisor)" \
      org.opencontainers.image.description="Agent 37 default golden image for Noe sandboxes (all baked artifacts under /opt and /usr/local)" \
      org.opencontainers.image.licenses="MIT" \
      dev.noe.runtime="default" \
      dev.noe.home-schema-version="${NOE_HOME_SCHEMA_VERSION}"

# OS baseline packages + build-essential + Python 3 + git + search/JSON utilities,
# strip docs/manpages/non-English locales, and create UID/GID 1000 `node` user
# WITHOUT populating /home/node (Agent 37 mounts over /home/node).
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      curl \
      fd-find \
      git \
      jq \
      libicu72 \
      libkrb5-3 \
      libssl3 \
      openssh-client \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      tar \
      tini \
      unzip \
      xz-utils \
    && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/man/* /usr/share/info/* \
    && find /usr/share/doc -depth -type f ! -name copyright -delete \
    && find /usr/share/doc -empty -delete \
    && find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'C*' ! -name 'locale.alias' -exec rm -rf {} + \
    && groupadd --gid 1000 node \
    && useradd --no-create-home --uid 1000 --gid 1000 --home-dir /home/node --shell /bin/bash node \
    && mkdir -p /home/node \
    && chown 1000:1000 /home/node

# Copy toolchains strictly under /opt and /usr/local (Node stage already includes pnpm)
COPY --from=toolchain-dotnet /opt/dotnet /opt/dotnet
COPY --from=toolchain-go /opt/go /opt/go
COPY --from=toolchain-node /opt/node /opt/node
COPY --from=toolchain-tools /opt/bun /opt/bun
COPY --from=toolchain-tools /opt/tools /usr/local
COPY --from=vendor-clis /opt/vendor-clis /opt/vendor-clis
COPY --from=noe-dist /opt/noe/bin /opt/noe/bin
COPY --chmod=0755 docker/entrypoint.sh /opt/noe/bin/entrypoint.sh

# Runtime environment: caches and state directed to persistent disk (/home/node)
ENV DOTNET_ROOT=/opt/dotnet \
    DOTNET_CLI_HOME=/home/node/.caches/dotnet \
    NUGET_PACKAGES=/home/node/.caches/nuget \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 \
    GOROOT=/opt/go \
    GOPATH=/home/node/.caches/go \
    GOMODCACHE=/home/node/.caches/go/pkg/mod \
    GOCACHE=/home/node/.caches/go-build \
    NODE_HOME=/opt/node \
    BUN_INSTALL=/opt/bun \
    PNPM_HOME=/home/node/.caches/pnpm \
    npm_config_cache=/home/node/.caches/npm \
    UV_CACHE_DIR=/home/node/.caches/uv \
    PIP_CACHE_DIR=/home/node/.caches/pip \
    XDG_CACHE_HOME=/home/node/.caches \
    NOE_ROLE=sandbox \
    NOE_PORT=18420 \
    NOE_RUNTIME_TYPE=default \
    NOE_HOME=/home/node \
    NOE_DEFAULTS_DIR=/opt/noe/defaults \
    NOE_MIGRATIONS_DIR=/opt/noe/home-migrations \
    NOE_NETBIRD_STATE_DIR=/home/node/.noe/netbird \
    NOE_RUN_AS_USER=node \
    PATH="/opt/noe/bin:/opt/vendor-clis/bin:/opt/dotnet:/opt/go/bin:/opt/node/bin:/opt/bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Prepare baked defaults under /opt/noe/defaults, versioned home migrations, image metadata,
# and verify /home/node was not polluted during build (Agent 37 mounts persistent disk here).
RUN <<'SCRIPT'
set -eu
mkdir -p \
  /opt/noe/bin \
  /opt/noe/defaults/project-skeleton \
  /opt/noe/home-migrations
printf '%s\n' "${NOE_HOME_SCHEMA_VERSION}" > /opt/noe/defaults/VERSION

cat <<'EOF' > /opt/noe/defaults/.gitconfig.template
[core]
  autocrlf = input
  fileMode = true
[init]
  defaultBranch = main
[pull]
  ff = only
[safe]
  directory = /home/node/repos/*
  directory = /home/node/worktrees/*
EOF

cat <<'EOF' > /opt/noe/defaults/.bashrc.noe
export DOTNET_ROOT="/opt/dotnet"
export DOTNET_CLI_HOME="${HOME}/.caches/dotnet"
export NUGET_PACKAGES="${HOME}/.caches/nuget"
export DOTNET_CLI_TELEMETRY_OPTOUT="1"
export DOTNET_SKIP_FIRST_TIME_EXPERIENCE="1"
export GOROOT="/opt/go"
export GOPATH="${HOME}/.caches/go"
export GOMODCACHE="${HOME}/.caches/go/pkg/mod"
export GOCACHE="${HOME}/.caches/go-build"
export BUN_INSTALL="/opt/bun"
export PNPM_HOME="${HOME}/.caches/pnpm"
export npm_config_cache="${HOME}/.caches/npm"
export UV_CACHE_DIR="${HOME}/.caches/uv"
export PIP_CACHE_DIR="${HOME}/.caches/pip"
export XDG_CACHE_HOME="${HOME}/.caches"
export PATH="/opt/noe/bin:/opt/vendor-clis/bin:/opt/dotnet:/opt/go/bin:/opt/node/bin:/opt/bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
EOF

cat <<'EOF' > /opt/noe/home-migrations/0001-base-layout.sh
#!/usr/bin/env bash
set -euo pipefail
mkdir -p \
  "${NOE_HOME}/repos" \
  "${NOE_HOME}/worktrees" \
  "${NOE_HOME}/.caches" \
  "${NOE_HOME}/.noe/state" \
  "${NOE_HOME}/.noe/netbird" \
  "${NOE_HOME}/.noe/projects"
chmod 0700 "${NOE_HOME}/.noe/netbird" "${NOE_HOME}/.noe/projects"
EOF
chmod 0755 /opt/noe/home-migrations/0001-base-layout.sh

printf '{"runtimeType":"default","arch":"linux/amd64","homeSchemaVersion":"%s","vendorClisIncluded":%s,"toolchains":{"dotnet":"%s","go":"%s","node":"%s","pnpm":"%s","bun":"%s","uv":"%s","gh":"%s","ttyd":"%s","netbird":"%s"}}\n' \
  "${NOE_HOME_SCHEMA_VERSION}" \
  "${INSTALL_VENDOR_CLIS}" \
  "${DOTNET_SDK_VERSION}" \
  "${GO_VERSION}" \
  "${NODE_VERSION}" \
  "${PNPM_VERSION}" \
  "${BUN_VERSION}" \
  "${UV_VERSION}" \
  "${GH_VERSION}" \
  "${TTYD_VERSION}" \
  "${NETBIRD_VERSION}" \
  > /opt/noe/image-meta.json

test -z "$(ls -A /home/node 2>/dev/null || true)" \
  || { echo "ERROR: /home/node must stay empty in the golden image (Astra H10)" >&2; exit 1; }
SCRIPT

# Keep WORKDIR outside /home/node so child builds never accidentally pollute the mount path.
WORKDIR /opt/noe

# Guest port 18420 (reserved Agent 37 ports 22022, 22023, 3737, 7681 are never bound).
EXPOSE 18420

# Never use /health (reserved by Agent 37 edge).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:18420/_noe/livez >/dev/null || exit 1

# Starts as root so entrypoint.sh can chown a freshly mounted /home/node persistent disk
# (kept empty in the image per Astra H10), initialize per-project UID homes, and start NetBird
# kernel TUN when /dev/net/tun is present; entrypoint.sh then drops `noe` to NOE_RUN_AS_USER=node (UID 1000).
# If launched directly as non-root `node` on a pre-chowned disk, entrypoint.sh skips root-only steps cleanly.
USER root

ENTRYPOINT ["/opt/noe/bin/entrypoint.sh"]
