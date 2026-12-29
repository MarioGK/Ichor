# syntax=docker/dockerfile:1
# The machine that Ichor rents: every tool of our own servers, in the same versions, so that an agent or a test finds there what it finds at home.
# It lies at a stranger's, so it holds no key, token or login. What a machine may use it gets at its start, see SETUP in src/elastic.ts.
# The home folder is a disk of its own there and hides what an image puts into it, so everything lies in /usr/local and /opt.
# The versions stand here alone. When a tool on our servers changes, Ichor puts its version in and builds anew (src/rent-image.ts).
# The builder of Agent 37 knows no SHELL line, so every step is plain sh.
FROM node:24.21.0-trixie AS tools
ARG T3=0.1.18-nightly.20261225.6761 CLAUDE=2.1.357 CODEX=0.180.0 OPENCODE=2.6.7 \
  BUN=1.5.0 BUNS=1.4.5 NODES=22.22.0 DOTNET=11.0.100 ASPIRE=17.0.0 GO=1.27.3 RUST=1.99.1 PYTHON=3.15.2 UV=0.13.7 PNPM=12.30.1 \
  GH=2.108.0 MISE=2026.12.11 MERGIRAF=0.20.0 PLAYWRIGHT=1.63.0 MAILPIT=1.31.5 NATS=2.15.2 TAILSCALE=1.106.6 TOFU=1.13.9 SHELLCHECK=0.11.0 SHFMT=3.14.1 GITLEAKS=8.30.1
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
  git curl ca-certificates jq ripgrep fd-find python3 python3-venv python3-yaml build-essential clang lld cmake ninja-build pkg-config libssl-dev zlib1g-dev libicu-dev \
  unzip zip xz-utils zstd rsync patch file tree less bc bsdextrautils procps psmisc lsof iproute2 iputils-ping dnsutils netcat-openbsd openssh-client socat sqlite3 \
  strace time tini fontconfig fonts-dejavu-core >/dev/null && ln -s /usr/bin/fdfind /usr/local/bin/fd && rm -rf /var/lib/apt/lists/*

# Tools that are one file, side by side.
RUN mkdir -p /tmp/g /opt/bun /opt/mergiraf/bin && cd /tmp/g && export get="curl -fsSL --retry 5 --retry-all-errors" && gh=https://github.com && \
  $get $gh/cli/cli/releases/download/v$GH/gh_${GH}_linux_amd64.tar.gz | tar xz && mv gh_${GH}_linux_amd64/bin/gh /usr/local/bin/ && \
  $get $gh/jdx/mise/releases/download/v$MISE/mise-v$MISE-linux-x64 -o /usr/local/bin/mise && \
  $get $gh/astral-sh/uv/releases/download/$UV/uv-x86_64-unknown-linux-gnu.tar.gz | tar xz && mv uv-*/uv uv-*/uvx /usr/local/bin/ && \
  $get $gh/anomalyco/opencode/releases/download/v$OPENCODE/opencode-linux-x64.tar.gz | tar xz && mv opencode /usr/local/bin/ && \
  $get $gh/axllent/mailpit/releases/download/v$MAILPIT/mailpit-linux-amd64.tar.gz | tar xz mailpit && mv mailpit /usr/local/bin/ && \
  $get $gh/nats-io/nats-server/releases/download/v$NATS/nats-server-v$NATS-linux-amd64.tar.gz | tar xz && mv nats-server-*/nats-server /usr/local/bin/ && \
  $get $gh/opentofu/opentofu/releases/download/v$TOFU/tofu_${TOFU}_linux_amd64.tar.gz | tar xz tofu && mv tofu /usr/local/bin/ && \
  $get $gh/koalaman/shellcheck/releases/download/v$SHELLCHECK/shellcheck-v$SHELLCHECK.linux.x86_64.tar.xz | tar xJ && mv shellcheck-v*/shellcheck /usr/local/bin/ && \
  $get $gh/mvdan/sh/releases/download/v$SHFMT/shfmt_v${SHFMT}_linux_amd64 -o /usr/local/bin/shfmt && \
  $get $gh/gitleaks/gitleaks/releases/download/v$GITLEAKS/gitleaks_${GITLEAKS}_linux_x64.tar.gz | tar xz gitleaks && mv gitleaks /usr/local/bin/ && \
  $get https://codeberg.org/mergiraf/mergiraf/releases/download/v$MERGIRAF/mergiraf_x86_64-unknown-linux-gnu.tar.gz | tar xz -C /opt/mergiraf/bin && ln -s /opt/mergiraf/bin/mergiraf /usr/local/bin/ && \
  $get https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE}_amd64.tgz | tar xz && mv tailscale_*/tailscale tailscale_*/tailscaled /usr/local/bin/ && \
  for v in $BUN $BUNS; do rm -rf bun-linux-x64 b.zip; $get $gh/oven-sh/bun/releases/download/bun-v$v/bun-linux-x64.zip -o b.zip; unzip -oq b.zip; mkdir -p /opt/bun/$v/bin; mv bun-linux-x64/bun /opt/bun/$v/bin/bun; ln -s bun /opt/bun/$v/bin/bunx; done && rm -rf bun-linux-x64 b.zip && \
  ln -s /opt/bun/$BUN/bin/bun /opt/bun/$BUN/bin/bunx /usr/local/bin/ && chmod 755 /usr/local/bin/* && rm -rf /tmp/g

# The languages.
RUN export get="curl -fsSL --retry 5 --retry-all-errors"; \
  mkdir -p /opt/dotnet && $get https://builds.dotnet.microsoft.com/dotnet/Sdk/$DOTNET/dotnet-sdk-$DOTNET-linux-x64.tar.gz | tar xz -C /opt/dotnet && ln -s /opt/dotnet/dotnet /usr/local/bin/ && \
  $get https://go.dev/dl/go$GO.linux-amd64.tar.gz | tar xz -C /opt && ln -s /opt/go/bin/go /opt/go/bin/gofmt /usr/local/bin/ && \
  export RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo && $get https://sh.rustup.rs | sh -s -- -y -q --no-modify-path --profile minimal -c clippy -c rustfmt --default-toolchain $RUST && \
  UV_PYTHON_INSTALL_DIR=/opt/python uv python install -q $PYTHON && ln -s /opt/python/cpython-$PYTHON-*/bin/python3 /usr/local/bin/python3

# The .NET projects start their parts with it, and do not build without it.
RUN export HOME=/tmp/aspire-home; mkdir -p $HOME && curl -fsSL --retry 5 https://aspire.dev/install.sh -o $HOME/install.sh && \
  { bash $HOME/install.sh --version $ASPIRE --install-path /opt/aspire/bin --skip-path && /opt/aspire/bin/aspire setup; } >$HOME/log 2>&1 || { tail -20 $HOME/log; exit 1; }; \
  ls /opt/aspire/bundle >/dev/null && rm -rf $HOME /opt/aspire/cache /opt/aspire/logs && chown -R node:node /opt/aspire

# Those who write.
RUN npm install -g --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code t3@$T3 @anthropic-ai/claude-code@$CLAUDE @openai/codex@$CODEX pnpm@$PNPM >/dev/null && npm cache clean --force >/dev/null 2>&1

# The home volume can shadow an image tool. Bootstrap checks the actual executables against this public version list.
RUN printf 'ichor-tools-v1 %s %s %s %s %s\n' "$T3" "$CLAUDE" "$CODEX" "$OPENCODE" "$BUN" > /opt/ichor-tools

# At its first start T3 Code copies half a gigabyte of its own program into the home folder, which took ten seconds on each new machine. The copy
# lies ready here, and nothing else of that start is kept: what it made up for itself, such as its keys, each machine makes anew.
RUN export HOME=/tmp/t3-home; mkdir -p $HOME && cd $HOME; t3 serve --host 127.0.0.1 --port 3773 --no-browser >$HOME/log 2>&1 & p=$!; export HOME=/tmp/t3-home; \
  for i in $(seq 120); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ] && break; sleep 1; done; ls $HOME/.t3/runtime/versions || { tail -20 $HOME/log; exit 1; }; \
  kill $p; sleep 3; mv $HOME/.t3/runtime /opt/t3-runtime && cd / && rm -rf $HOME && chown -R node:node /opt/t3-runtime

# The same browser and the same font as on our servers: pages are measured to the pixel.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN npx -y playwright@$PLAYWRIGHT install --with-deps chromium webkit >/dev/null && rm -rf /var/lib/apt/lists/* ~/.npm && mkdir -p /opt/fonts && cp /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf /opt/fonts/ && \
  echo '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>/opt/fonts</dir><selectfont><rejectfont><glob>/usr/share/fonts/*</glob></rejectfont></selectfont></fontconfig>' > /etc/fonts/local.conf && \
  fc-cache -f && [ "$(fc-match -f '%{file}' monospace)" = /opt/fonts/DejaVuSans.ttf ]

# What the tools keep lies outside of the home folder too, and belongs to the one who works there.
ENV BUN_INSTALL_CACHE_DIR=/opt/cache/bun npm_config_cache=/opt/cache/npm NUGET_PACKAGES=/opt/cache/nuget GOMODCACHE=/opt/cache/go GOFLAGS=-modcacherw \
  RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo UV_PYTHON_INSTALL_DIR=/opt/python MISE_DATA_DIR=/opt/mise MISE_TRUSTED_CONFIG_PATHS=/ MISE_YES=1 \
  DOTNET_ROOT=/opt/dotnet DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1 DISABLE_AUTOUPDATER=1 \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/aspire/bin:/opt/cargo/bin:/opt/mise/shims
# Mise finds the versions that the projects name without fetching them.
RUN mkdir -p /opt/cache /opt/mise/installs/bun /opt/mise/installs/node /opt/mise/installs/go && for v in $BUN $BUNS; do ln -s /opt/bun/$v /opt/mise/installs/bun/$v; done && ln -s /opt/go /opt/mise/installs/go/$GO && \
  for v in $NODES; do mkdir -p /opt/node/$v && curl -fsSL --retry 5 https://nodejs.org/dist/v$v/node-v$v-linux-x64.tar.xz | tar xJ --strip-components=1 -C /opt/node/$v && ln -s /opt/node/$v /opt/mise/installs/node/$v; done && \
  chown -R node:node /opt/cache /opt/mise /opt/cargo && \
  env | grep -E '^(BUN_INSTALL|npm_config|NUGET|GOMOD|GOFLAGS|RUSTUP|CARGO|UV_PY|MISE|DOTNET|DISABLE_AUTO|PLAYWRIGHT_B|PATH)[A-Za-z_]*=' | sed 's/^/export /' > /etc/profile.d/ichor.sh

# What the projects need to be built, fetched once. Only lists of packages come in here (deploy/rent/seed.sh), and none of them stays in the image.
FROM tools AS caches
USER node
COPY --chown=node:node seed/ /tmp/seed/
RUN cd /tmp/seed && for d in $(find . -name bun.lock -printf '%h\n'); do (cd $d && bun install --frozen-lockfile --ignore-scripts >/dev/null 2>&1 && echo "bun $d" || echo "MISSING bun $d"); done; \
  for f in $(find . -name '*.slnx' | grep -v node_modules); do (cd $(dirname $f) && dotnet restore $(basename $f) -v q 2>&1 | tail -5 && echo "nuget $f" || echo "MISSING nuget $f"); done; \
  for d in $(find . -name go.mod -printf '%h\n' | grep -v node_modules); do (cd $d && go mod download 2>&1 | tail -2 && echo "go $d" || echo "MISSING go $d"); done; \
  for d in $(find . -name Cargo.lock -printf '%h\n' | grep -v node_modules); do (cd $d && cargo fetch --locked -q 2>&1 | tail -2 && echo "cargo $d" || echo "MISSING cargo $d"); done; mkdir -p /opt/cache/bun /opt/cache/npm /opt/cache/nuget /opt/cache/go /opt/cargo/registry; du -sh /opt/cache/* /opt/cargo

FROM tools
COPY --from=caches --chown=node:node /opt/cache /opt/cache
COPY --from=caches --chown=node:node /opt/cargo/registry /opt/cargo/registry
USER node
WORKDIR /home/node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
