# The machine that Ichor starts at Agent 37. The brain sends this folder to their builder when it or `versions` changes,
# see brain/elastic_image.blood. The home folder is a disk that hides what the image has there, so nothing goes into it.
FROM docker.io/library/node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential ca-certificates chromium chromium-sandbox curl fd-find file fonts-dejavu-core fonts-liberation fonts-noto-color-emoji gh git jq less \
        openssh-client procps python3 python3-pip python3-venv ripgrep sudo tini unzip vim-tiny wget xz-utils zip \
    && rm -rf /var/lib/apt/lists/* \
    && echo 'node ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/ichor
RUN set -eu; cd /tmp; url=https://github.com/caddyserver/caddy/releases/download/v2.11.9; \
    curl -fsSL --retry 5 "$url/caddy_2.11.9_linux_amd64.tar.gz" -o caddy_2.11.9_linux_amd64.tar.gz; \
    curl -fsSL --retry 5 "$url/caddy_2.11.9_checksums.txt" | grep ' caddy_2.11.9_linux_amd64.tar.gz$' | sha512sum -c -; \
    mkdir -p /opt/ichor; tar xzf caddy_2.11.9_linux_amd64.tar.gz -C /opt/ichor caddy; rm caddy_*
COPY --chmod=644 versions /opt/ichor/versions
RUN set -eu; . /opt/ichor/versions; \
    npm install -g "@anthropic-ai/claude-code@$CLAUDE" "@openai/codex@$CODEX" "opencode-ai@$OPENCODE"; npm cache clean --force
RUN HOME=/opt/agy bash -c 'mkdir -p /opt/agy && curl -fsSL https://antigravity.google/cli/install.sh | bash' \
    && install -m 755 "$(readlink -f /opt/agy/.local/bin/agy)" /usr/local/bin/agy && rm -rf /opt/agy
COPY --chmod=755 boot.sh /opt/ichor/boot.sh
# A program that does not start must stop the build, not the first machine.
# The browser of the agent runs without its own sandbox when the machine does not allow one.
ENV ICHOR_BROWSER_SANDBOX=optional
USER node
RUN claude --version && codex --version && opencode --version && agy --version && chromium --version && bash -n /opt/ichor/boot.sh && test -x /opt/ichor/caddy
WORKDIR /home/node
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/bin/bash", "/opt/ichor/boot.sh"]
