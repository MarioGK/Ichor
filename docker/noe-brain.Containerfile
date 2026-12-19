# Noe Brain fast incremental OCI Containerfile (Buildah & Docker compatible).
#
# Layer layout:
#   1. Restore layer: copies ONLY root build descriptors and all src/**/*.csproj,
#      *.props, and *.targets files (including src/upstream/codealta/**), then
#      runs `dotnet restore`. Code-only edits hit the cached restore layer.
#   2. Publish layer: copies src/ and runs `dotnet publish --no-restore` with
#      ReadyToRun enabled and NOE_BUILD_VERSION stamped into InformationalVersion.
#   3. Runtime stage: lean ASP.NET runtime running as non-root noe (1654:1654,
#      matching the HomeLab Incus idmap convention).
#
# Example:
#   buildah bud --layers \
#     -f docker/noe-brain.Containerfile \
#     --build-arg NOE_BUILD_VERSION="$(git rev-parse --short HEAD)" \
#     -t registry.mariogk.com/homelab/noe-brain:dev .

ARG SDK_IMAGE=registry.mariogk.com/mcr/dotnet/sdk:11.0.100-resolute
ARG RUNTIME_IMAGE=registry.mariogk.com/mcr/dotnet/aspnet:11.0.0-resolute
ARG NOE_BUILD_VERSION=dev

# ---------------------------------------------------------------------------
# Stage 1: Layer-cached restore + ReadyToRun publish (linux-x64)
# ---------------------------------------------------------------------------
FROM ${SDK_IMAGE} AS build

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
COPY src/Noe.Provider.Antigravity/Noe.Provider.Antigravity.csproj src/Noe.Provider.Antigravity/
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

# Layer 2: Application sources and ReadyToRun publish (skips restore on code-only changes).
COPY src/ ./src/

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
# Stage 2: Lean Runtime (non-root noe 1654:1654 for HomeLab Incus idmap)
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE} AS runtime

ARG NOE_BUILD_VERSION=dev

LABEL org.opencontainers.image.title="noe-brain" \
      org.opencontainers.image.description="Noe Brain host for HomeLab alpha deployment" \
      org.opencontainers.image.source="https://github.com/MarioGK/Noe" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${NOE_BUILD_VERSION}"

# Install minimal runtime packages and ensure non-root user/group `noe` (1654:1654).
# Official .NET aspnet images pre-create `app` on 1654:1654; rename it cleanly if present.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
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
    mkdir -p /app /data; \
    chown -R 1654:1654 /app /data

COPY --from=build --chown=1654:1654 /app/publish/ /app/

ENV NOE_BUILD_VERSION=${NOE_BUILD_VERSION}
ENV ASPNETCORE_URLS=http://0.0.0.0:8080
ENV NOE_DATA_DIR=/data
ENV NOE_HOME=/data
ENV NOE_PRIVATE_LISTEN=http://0.0.0.0:8080
ENV NOE_PUBLIC_LISTEN=""
ENV DOTNET_NOLOGO=1
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
ENV PATH="/app:${PATH}"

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
