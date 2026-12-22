# A server that Noe starts on Agent 37 when the connected servers are full.
#
# Noe builds this as a private template in the owner's Agent 37 account. The build context is /app/worker of the
# noe-brain image: this file (as Dockerfile), the worker package, the provider CLI installer and its pins.
# No key and no sign-in is part of the image. NOE_WORKER_TOKEN is set per server, and sign-ins arrive per call.
#
# Agents get the whole machine, as on every connected server: the account becomes root without a password, and can
# install what a project needs.

FROM mcr.microsoft.com/dotnet/aspnet:11.0.0-resolute

RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        bash build-essential ca-certificates coreutils curl file git git-lfs jq less make openssh-client patch pkg-config \
        procps python3 python3-venv ripgrep rsync sudo tar unzip wget xz-utils zip; \
    rm -rf /var/lib/apt/lists/*; \
    echo 'app ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/noe; \
    chmod 0440 /etc/sudoers.d/noe; \
    visudo -c -q; \
    git config --system user.name Noe; \
    git config --system user.email noe@users.noreply.github.com

COPY install-provider-clis.sh provider-clis.env /tmp/provider-clis/
RUN set -eu; \
    set -a; . /tmp/provider-clis/provider-clis.env; set +a; \
    DEST=/usr/local/bin sh /tmp/provider-clis/install-provider-clis.sh; \
    rm -rf /tmp/provider-clis

ADD noe-worker.tar.gz /opt/noe-worker/

# A login shell reads the home folder from the account.
RUN mkdir -p /var/lib/noe-worker && chown 1654:1654 /var/lib/noe-worker && usermod -d /var/lib/noe-worker app
ENV HOME=/var/lib/noe-worker DOTNET_NOLOGO=1 DOTNET_gcServer=0
USER 1654:1654
WORKDIR /var/lib/noe-worker
EXPOSE 18420
ENTRYPOINT ["dotnet", "/opt/noe-worker/noe.dll", "worker", "--listen", "18420", "--state", "/var/lib/noe-worker/state"]
