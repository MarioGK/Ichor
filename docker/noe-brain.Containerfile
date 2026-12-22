# Noe Brain fast incremental OCI Containerfile (Buildah & Docker compatible).
#
# Layer layout:
#   1. Restore layer: copies ONLY root build descriptors and all src/**/*.csproj,
#      *.props, and *.targets files (including src/upstream/codealta/**), then
#      runs `dotnet restore`. Code-only edits hit the cached restore layer.
#   2. Publish layer: copies src/ and runs `dotnet publish --no-restore` with
#      ReadyToRun enabled and NOE_BUILD_VERSION stamped into InformationalVersion.
#   3. Provider-CLI stage: downloads pinned, SHA-256-verified official provider CLIs
#      (docker/install-provider-clis.sh). Only the verified binaries reach the runtime.
#        - OpenAI Codex CLI (Apache-2.0): always installed; `codex login --device-auth`.
#        - Claude Code CLI (proprietary): opt-in with INSTALL_CLAUDE_CODE=1, for private
#          images only. Never enable it for an image pushed to a shared/public registry;
#          mount a host binary or let an owner install it privately on first sign-in.
#   4. Worker stage: the portable program that connected servers download and run
#      (scripts/noe-worker.py, docker/noe-worker.Containerfile).
#   5. Runtime stage: lean ASP.NET runtime running as non-root noe (1654:1654,
#      matching the HomeLab Incus idmap convention).
#
# Signing in (per workspace, no secrets baked in), e.g. inside the running container:
#   CODEX_HOME=<workspace home>/accounts/codex codex login --device-auth
#   CLAUDE_CONFIG_DIR=<workspace home>/accounts/claude claude auth login
#
# Example:
#   docker build \
#     -f docker/noe-brain.Containerfile \
#     --build-arg NOE_BUILD_VERSION="$(git rev-parse --short HEAD)" \
#     -t ghcr.io/mariogk/noe-brain:dev .

ARG SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:11.0.100-resolute
ARG RUNTIME_IMAGE=mcr.microsoft.com/dotnet/aspnet:11.0.0-resolute
ARG NOE_BUILD_VERSION=dev

# Provider CLI pins (linux-x64). See docker/install-provider-clis.sh for how to refresh them.
ARG CODEX_VERSION=0.179.0
ARG CODEX_SHA256=8b465d21c85547983e2b4c789f5c05075b746fcff7cd67455b65481c78c93e74
ARG INSTALL_CLAUDE_CODE=0
ARG CLAUDE_CODE_VERSION=2.1.352
ARG CLAUDE_CODE_SHA256=8bc94a846d365351c589c3e249b3c15de0f4fa7b17e32b903ad137d9cfdfa2fa

# ---------------------------------------------------------------------------
# Stage 1: Layer-cached restore + ReadyToRun publish (linux-x64)
# ---------------------------------------------------------------------------
FROM ${SDK_IMAGE} AS sources

ARG NOE_BUILD_VERSION=dev

WORKDIR /src

ENV DOTNET_NOLOGO=1 \
    DOTNET_CLI_TELEMETRY_OPTOUT=1

# Layer 1: Root build descriptors and project graph only (cache-friendly restore).
COPY global.json Directory.Build.props Directory.Packages.props Noe.slnx ./
COPY src/upstream/codealta/Directory.Build.props src/upstream/codealta/Directory.Build.targets src/upstream/codealta/

# Noe projects (src/Noe.*)
COPY src/Noe.Abstractions/Noe.Abstractions.csproj src/Noe.Abstractions/
COPY src/Noe.Agents/Noe.Agents.csproj src/Noe.Agents/
COPY src/Noe.Authority/Noe.Authority.csproj src/Noe.Authority/
COPY src/Noe.CodeAlta.Bridge/Noe.CodeAlta.Bridge.csproj src/Noe.CodeAlta.Bridge/
COPY src/Noe.Compaction/Noe.Compaction.csproj src/Noe.Compaction/
COPY src/Noe.Contracts/Noe.Contracts.csproj src/Noe.Contracts/
COPY src/Noe.Data/Noe.Data.csproj src/Noe.Data/
COPY src/Noe.Events/Noe.Events.csproj src/Noe.Events/
COPY src/Noe.Execution/Noe.Execution.csproj src/Noe.Execution/
COPY src/Noe.Git/Noe.Git.csproj src/Noe.Git/
COPY src/Noe.GitHub/Noe.GitHub.csproj src/Noe.GitHub/
COPY src/Noe.Host/Noe.Host.csproj src/Noe.Host/
COPY src/Noe.Identity/Noe.Identity.csproj src/Noe.Identity/
COPY src/Noe.Ledger/Noe.Ledger.csproj src/Noe.Ledger/
COPY src/Noe.Mesh/Noe.Mesh.csproj src/Noe.Mesh/
COPY src/Noe.Policy/Noe.Policy.csproj src/Noe.Policy/
COPY src/Noe.Primitives/Noe.Primitives.csproj src/Noe.Primitives/
COPY src/Noe.Provider.OpenCode/Noe.Provider.OpenCode.csproj src/Noe.Provider.OpenCode/
COPY src/Noe.Provider.Pi/Noe.Provider.Pi.csproj src/Noe.Provider.Pi/
COPY src/Noe.Providers/Noe.Providers.csproj src/Noe.Providers/
COPY src/Noe.Queues/Noe.Queues.csproj src/Noe.Queues/
COPY src/Noe.Registry/Noe.Registry.csproj src/Noe.Registry/
COPY src/Noe.Sandboxes/Noe.Sandboxes.csproj src/Noe.Sandboxes/
COPY src/Noe.Secrets/Noe.Secrets.csproj src/Noe.Secrets/
COPY src/Noe.Upstream.Extract/Noe.Upstream.Extract.csproj src/Noe.Upstream.Extract/
COPY src/Noe.Vpn/Noe.Vpn.csproj src/Noe.Vpn/
COPY src/Noe.Web/Noe.Web.csproj src/Noe.Web/

# Upstream CodeAlta projects referenced via Noe.CodeAlta.Bridge
COPY src/upstream/codealta/CodeAlta.Acp/CodeAlta.Acp.csproj src/upstream/codealta/CodeAlta.Acp/
COPY src/upstream/codealta/CodeAlta.Acp.Generator/CodeAlta.Acp.Generator.csproj src/upstream/codealta/CodeAlta.Acp.Generator/
COPY src/upstream/codealta/CodeAlta.Agent/CodeAlta.Agent.csproj src/upstream/codealta/CodeAlta.Agent/
COPY src/upstream/codealta/CodeAlta.Agent.Anthropic/CodeAlta.Agent.Anthropic.csproj src/upstream/codealta/CodeAlta.Agent.Anthropic/
COPY src/upstream/codealta/CodeAlta.Agent.Claude/CodeAlta.Agent.Claude.csproj src/upstream/codealta/CodeAlta.Agent.Claude/
COPY src/upstream/codealta/CodeAlta.Agent.GoogleGenAI/CodeAlta.Agent.GoogleGenAI.csproj src/upstream/codealta/CodeAlta.Agent.GoogleGenAI/
COPY src/upstream/codealta/CodeAlta.Agent.Mistral/CodeAlta.Agent.Mistral.csproj src/upstream/codealta/CodeAlta.Agent.Mistral/
COPY src/upstream/codealta/CodeAlta.Agent.ModelsDev.Updater/CodeAlta.Agent.ModelsDev.Updater.csproj src/upstream/codealta/CodeAlta.Agent.ModelsDev.Updater/
COPY src/upstream/codealta/CodeAlta.Agent.OpenAI/CodeAlta.Agent.OpenAI.csproj src/upstream/codealta/CodeAlta.Agent.OpenAI/
COPY src/upstream/codealta/CodeAlta.Agent.Xai/CodeAlta.Agent.Xai.csproj src/upstream/codealta/CodeAlta.Agent.Xai/
COPY src/upstream/codealta/CodeAlta.Artifacts/CodeAlta.Artifacts.csproj src/upstream/codealta/CodeAlta.Artifacts/
COPY src/upstream/codealta/CodeAlta.Artifacts.Format/CodeAlta.Artifacts.Format.csproj src/upstream/codealta/CodeAlta.Artifacts.Format/
COPY src/upstream/codealta/CodeAlta.Browser/CodeAlta.Browser.csproj src/upstream/codealta/CodeAlta.Browser/
COPY src/upstream/codealta/CodeAlta.Catalog/CodeAlta.Catalog.csproj src/upstream/codealta/CodeAlta.Catalog/
COPY src/upstream/codealta/CodeAlta.CodeMode/CodeAlta.CodeMode.csproj src/upstream/codealta/CodeAlta.CodeMode/
COPY src/upstream/codealta/CodeAlta.CodexAppServer/CodeAlta.CodexAppServer.csproj src/upstream/codealta/CodeAlta.CodexAppServer/
COPY src/upstream/codealta/CodeAlta.CodexAppServer.Generator/CodeAlta.CodexAppServer.Generator.csproj src/upstream/codealta/CodeAlta.CodexAppServer.Generator/
COPY src/upstream/codealta/CodeAlta.Core/CodeAlta.Core.csproj src/upstream/codealta/CodeAlta.Core/
COPY src/upstream/codealta/CodeAlta.Credentials/CodeAlta.Credentials.csproj src/upstream/codealta/CodeAlta.Credentials/
COPY src/upstream/codealta/CodeAlta.Fleet.Protocol/CodeAlta.Fleet.Protocol.csproj src/upstream/codealta/CodeAlta.Fleet.Protocol/
COPY src/upstream/codealta/CodeAlta.Hosting/CodeAlta.Hosting.csproj src/upstream/codealta/CodeAlta.Hosting/
COPY src/upstream/codealta/CodeAlta.NativeEngines/CodeAlta.NativeEngines.csproj src/upstream/codealta/CodeAlta.NativeEngines/
COPY src/upstream/codealta/CodeAlta.Orchestration/CodeAlta.Orchestration.csproj src/upstream/codealta/CodeAlta.Orchestration/
COPY src/upstream/codealta/CodeAlta.Plugin.Browser/CodeAlta.Plugin.Browser.csproj src/upstream/codealta/CodeAlta.Plugin.Browser/
COPY src/upstream/codealta/CodeAlta.Plugin.CodexCli/CodeAlta.Plugin.CodexCli.csproj src/upstream/codealta/CodeAlta.Plugin.CodexCli/
COPY src/upstream/codealta/CodeAlta.Plugin.Git/CodeAlta.Plugin.Git.csproj src/upstream/codealta/CodeAlta.Plugin.Git/
COPY src/upstream/codealta/CodeAlta.Plugin.Mcp/CodeAlta.Plugin.Mcp.csproj src/upstream/codealta/CodeAlta.Plugin.Mcp/
COPY src/upstream/codealta/CodeAlta.Plugin.Statistics/CodeAlta.Plugin.Statistics.csproj src/upstream/codealta/CodeAlta.Plugin.Statistics/
COPY src/upstream/codealta/CodeAlta.Plugins/CodeAlta.Plugins.csproj src/upstream/codealta/CodeAlta.Plugins/
COPY src/upstream/codealta/CodeAlta.Plugins.Abstractions/CodeAlta.Plugins.Abstractions.csproj src/upstream/codealta/CodeAlta.Plugins.Abstractions/
COPY src/upstream/codealta/CodeAlta.Search/CodeAlta.Search.csproj src/upstream/codealta/CodeAlta.Search/

RUN dotnet restore src/Noe.Host/Noe.Host.csproj -r linux-x64

# Layer 2: Application sources (skips restore on code-only changes).
COPY src/ ./src/

# The program that runs work on other servers. Portable, because the servers are Linux and macOS and precompiled
# Linux files do not load on macOS. Without the dependency manifest the runtime uses the files that are present.
FROM sources AS worker
ARG NOE_BUILD_VERSION=dev
ARG CODEX_VERSION
ARG CODEX_SHA256
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_CODE_SHA256
RUN set -eux; \
    dotnet publish src/Noe.Host/Noe.Host.csproj \
        -c Release \
        --no-restore \
        --no-self-contained \
        -p:UseAppHost=false \
        -p:PublishReadyToRun=false \
        -p:CompressionEnabled=false \
        -p:InformationalVersion="${NOE_BUILD_VERSION}" \
        -p:DebugType=None \
        -p:DebugSymbols=false \
        -o /worker/publish; \
    mkdir -p /worker/package; \
    cd /worker/publish; \
    find . -maxdepth 1 -type f \( -name '*.dll' -o -name '*.runtimeconfig.json' \) -print0 \
        | sort -z | tar --null --owner=0 --group=0 -T - -czf /worker/package/noe-worker.tar.gz; \
    printf '%s\n' \
        "CODEX_VERSION=${CODEX_VERSION}" "CODEX_SHA256=${CODEX_SHA256}" INSTALL_CLAUDE_CODE=1 \
        "CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}" "CLAUDE_CODE_SHA256=${CLAUDE_CODE_SHA256}" \
        > /worker/package/provider-clis.env

FROM sources AS build
ARG NOE_BUILD_VERSION=dev
RUN set -eux; \
    dotnet publish src/Noe.Host/Noe.Host.csproj \
        -c Release \
        -r linux-x64 \
        --no-restore \
        --no-self-contained \
        -p:PublishReadyToRun=true \
        -p:InformationalVersion="${NOE_BUILD_VERSION}" \
        -p:DebugType=None \
        -p:DebugSymbols=false \
        -o /app/publish; \
    rm -f /app/publish/*.pdb

# ---------------------------------------------------------------------------
# Stage 2: Pinned, digest-verified provider CLIs (download tooling stays here)
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS provider-clis

ARG CODEX_VERSION
ARG CODEX_SHA256
ARG INSTALL_CLAUDE_CODE
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_CODE_SHA256

RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl tar coreutils; \
    rm -rf /var/lib/apt/lists/*

COPY docker/install-provider-clis.sh /usr/local/bin/install-provider-clis.sh

RUN set -eu; \
    DEST=/opt/noe/provider-clis/bin \
    CODEX_VERSION="${CODEX_VERSION}" \
    CODEX_SHA256="${CODEX_SHA256}" \
    INSTALL_CLAUDE_CODE="${INSTALL_CLAUDE_CODE}" \
    CLAUDE_CODE_VERSION="${CLAUDE_CODE_VERSION}" \
    CLAUDE_CODE_SHA256="${CLAUDE_CODE_SHA256}" \
    sh /usr/local/bin/install-provider-clis.sh

# ---------------------------------------------------------------------------
# Stage 3: Lean Runtime (non-root noe 1654:1654 for HomeLab Incus idmap)
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime

ARG NOE_BUILD_VERSION=dev
ARG CODEX_VERSION
ARG INSTALL_CLAUDE_CODE
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_CODE_SHA256

LABEL org.opencontainers.image.title="noe-brain" \
      org.opencontainers.image.description="Noe Brain host for HomeLab alpha deployment" \
      org.opencontainers.image.source="https://github.com/MarioGK/Noe" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${NOE_BUILD_VERSION}" \
      io.noe.provider-cli.codex.version="${CODEX_VERSION}" \
      io.noe.provider-cli.claude-code.bundled="${INSTALL_CLAUDE_CODE}"

# Install minimal runtime packages and ensure non-root user/group `noe` (1654:1654).
# Official .NET aspnet images pre-create `app` on 1654:1654; rename it cleanly if present.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        gh \
        openssh-client \
        git; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/*; \
    if existing_group="$(getent group 1654 | cut -d: -f1)" && [ -n "${existing_group}" ]; then \
        if [ "${existing_group}" != "noe" ]; then \
            groupmod -n noe "${existing_group}"; \
        fi; \
    else \
        groupadd --gid 1654 noe; \
    fi; \
    if existing_user="$(getent passwd 1654 | cut -d: -f1)" && [ -n "${existing_user}" ]; then \
        if [ "${existing_user}" != "noe" ]; then \
            usermod -l noe -d /data -s /usr/sbin/nologin "${existing_user}"; \
        fi; \
    else \
        useradd --uid 1654 --gid 1654 --home-dir /data --shell /usr/sbin/nologin --no-create-home noe; \
    fi; \
    mkdir -p /app /data /opt/noe/host-clis/bin; \
    chown -R 1654:1654 /app /data

# Root-owned, read-only to noe: the runtime user cannot replace the CLIs it executes.
COPY --from=provider-clis --chown=0:0 /opt/noe/provider-clis/ /opt/noe/provider-clis/

COPY --from=build --chown=1654:1654 /app/publish/ /app/
COPY --from=worker --chown=0:0 /worker/package/ /app/worker/
COPY --chown=0:0 docker/install-provider-clis.sh /app/worker/
COPY --chown=0:0 docker/noe-worker.Containerfile /app/worker/Dockerfile

ENV NOE_BUILD_VERSION=${NOE_BUILD_VERSION}
ENV ASPNETCORE_URLS=http://0.0.0.0:8080
ENV NOE_DATA_DIR=/data
ENV NOE_HOME=/data
ENV NOE_PRIVATE_LISTEN=http://0.0.0.0:8080
ENV NOE_PUBLIC_LISTEN=""
ENV DOTNET_NOLOGO=1
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
# Host-mounted CLIs (/opt/noe/host-clis/bin, e.g. a read-only claude binary) win over bundled ones.
COPY docker/claude-on-demand.sh /opt/noe/on-demand/bin/claude
RUN sed -i "s/@VERSION@/${CLAUDE_CODE_VERSION}/g; s/@DIGEST@/${CLAUDE_CODE_SHA256}/g" /opt/noe/on-demand/bin/claude \
    && chmod 0755 /opt/noe/on-demand/bin/claude
COPY docker/antigravity-on-demand.sh /opt/noe/on-demand/bin/agy
COPY docker/opencode-on-demand.sh /opt/noe/on-demand/bin/opencode
RUN chmod 0755 /opt/noe/on-demand/bin/agy /opt/noe/on-demand/bin/opencode
ENV PATH="/app:/opt/noe/host-clis/bin:/opt/noe/provider-clis/bin:${PATH}:/opt/noe/on-demand/bin"

RUN printf '%s\n' \
    '#!/bin/sh' \
    'set -e' \
    'if [ -r /secrets/noe-brain.env ]; then' \
    '    set -a' \
    '    . /secrets/noe-brain.env' \
    '    set +a' \
    'fi' \
    'exec /app/noe up --bind 0.0.0.0 --port 8080 --data-dir /data "$@"' \
    > /app/entrypoint.sh && chmod 0755 /app/entrypoint.sh

VOLUME ["/data"]
WORKDIR /app
USER 1654:1654
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/_noe/livez || exit 1

STOPSIGNAL SIGTERM

ENTRYPOINT ["/app/entrypoint.sh"]
