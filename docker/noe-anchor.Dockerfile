# syntax=docker/dockerfile:1.7

# Noe anchor image (multi-stage, linux/amd64 and linux/arm64 compatible).
#
# Licensing note:
# - Noe's own code is MIT.
# - Only the unmodified BSD-3-Clause `netbird` client/CLI package is installed
#   from NetBird's signed APT repository. NetBird's AGPLv3 server components
#   are NEVER vendored, linked, or bundled in this image.
#
# Usage:
#   docker build -f docker/noe-anchor.Dockerfile -t noe-anchor:local .
#   docker buildx build --platform linux/amd64,linux/arm64 \
#     -f docker/noe-anchor.Dockerfile -t <registry>/noe-anchor:local .

# ---------------------------------------------------------------------------
# Stage 1: Build & publish Noe.Host (assembly: `noe`)
# ---------------------------------------------------------------------------
FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build

ARG TARGETARCH
WORKDIR /src

# Copy root build descriptors first for clearer layer structure.
COPY global.json Directory.Build.props Directory.Build.targets Directory.Packages.props Noe.slnx ./
COPY src/ ./src/

RUN set -eux; \
    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \
    case "${arch}" in \
        amd64) rid="linux-x64" ;; \
        arm64) rid="linux-arm64" ;; \
        *) echo "Unsupported TARGETARCH: ${arch}" >&2; exit 1 ;; \
    esac; \
    dotnet publish src/Noe.Host/Noe.Host.csproj \
        -c Release \
        -r "${rid}" \
        --no-self-contained \
        -p:PublishReadyToRun=true \
        -p:DebugType=None \
        -p:DebugSymbols=false \
        -o /app/publish; \
    rm -f /app/publish/*.pdb

# ---------------------------------------------------------------------------
# Stage 2: Minimal runtime image with non-root `noe` user and NetBird CLI
# ---------------------------------------------------------------------------
FROM mcr.microsoft.com/dotnet/aspnet:11.0 AS runtime

# Optional APT version pin for reproducible builds (empty = latest stable client package;
# upstream client reference version in docker/manifest/toolchain.lock.json is 0.85.2,
# while Debian APT revisions vary by release/codename).
ARG NETBIRD_VERSION=""

LABEL org.opencontainers.image.title="noe-anchor" \
      org.opencontainers.image.description="Noe self-hosted anchor host (private UI/SSE + public webhook listener)" \
      org.opencontainers.image.source="https://github.com/MarioGK/Noe" \
      org.opencontainers.image.licenses="MIT"

# Install runtime utilities and the unmodified BSD-3 NetBird client CLI only,
# strip docs/manpages, and create non-root `noe` user (fixed UID/GID 10001).
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        gnupg; \
    mkdir -p /usr/share/keyrings; \
    curl -fsSL https://pkgs.netbird.io/debian/public.key \
        | gpg --dearmor --output /usr/share/keyrings/netbird-archive-keyring.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/netbird-archive-keyring.gpg] https://pkgs.netbird.io/debian stable main" \
        > /etc/apt/sources.list.d/netbird.list; \
    apt-get update; \
    if [ -n "${NETBIRD_VERSION}" ]; then \
        apt-get install -y --no-install-recommends "netbird=${NETBIRD_VERSION}"; \
    else \
        apt-get install -y --no-install-recommends netbird; \
    fi; \
    apt-get purge -y --auto-remove gnupg; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /usr/share/man/* /usr/share/info/*; \
    find /usr/share/doc -depth -type f ! -name copyright -delete; \
    find /usr/share/doc -empty -delete; \
    groupadd --system --gid 10001 noe; \
    useradd --system --uid 10001 --gid noe --home-dir /data --shell /usr/sbin/nologin noe; \
    mkdir -p /data /app; \
    chown -R noe:noe /data

COPY --from=build --chown=noe:noe /app/publish/ /app/
COPY --chmod=0755 docker/anchor-entrypoint.sh /usr/local/bin/anchor-entrypoint.sh

ENV PATH="/app:${PATH}" \
    NOE_HOME=/data \
    NOE_ALLOWED_HOSTS="localhost,127.0.0.1,[::1]" \
    NOE_ROLE=anchor \
    NOE_PRIVATE_LISTEN=http://0.0.0.0:8420 \
    NOE_PUBLIC_LISTEN=http://0.0.0.0:8421 \
    DOTNET_CLI_HOME=/data/.dotnet \
    DOTNET_NOLOGO=1

VOLUME ["/data"]
WORKDIR /data

# Separate listeners:
# - 8420: private UI, SSE, commands, uploads, PTY (mesh-only)
# - 8421: public webhook listener (/hooks/* and optional /s/*)
EXPOSE 8420 8421

USER noe

# Never use /health (reserved by the Agent 37 edge across Noe surfaces).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${NOE_UI_PORT:-8420}/_noe/livez" || exit 1

STOPSIGNAL SIGTERM

ENTRYPOINT ["/usr/local/bin/anchor-entrypoint.sh"]
