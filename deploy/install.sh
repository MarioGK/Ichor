#!/usr/bin/env bash
# Sets Ichor up on this machine as a service of the user: deploy/install.sh ADDRESS [PORT]. T3 Code must run here.
set -euo pipefail
host=${1:?The address Ichor listens on, for example the one of the tailnet}; port=${2:-4100}
units=$HOME/.config/systemd/user; root=$HOME/.local/share/ichor-releases; mkdir -p "$units" "$root"; touch "$root/version.env"
bun=$(readlink -f "$(command -v bun)")
common="Environment=PATH=$PATH
Environment=ICHOR_HOST=$host ICHOR_PORT=$port ICHOR_URL=http://$host:$port
Restart=always"
printf '[Unit]\nDescription=Ichor\n[Service]\nWorkingDirectory=%s/current\nEnvironmentFile=%s/version.env\nExecStart=%s src/main.ts\nRestartSec=1\n%s\n[Install]\nWantedBy=default.target\n' "$root" "$root" "$bun" "$common" > "$units/ichor.service"
printf '[Unit]\nDescription=Puts every commit of Ichor live\n[Service]\nWorkingDirectory=%s\nExecStart=%s %s/follow.ts\nRestartSec=1\n%s\n[Install]\nWantedBy=default.target\n' "$root" "$bun" "$root" "$common" > "$units/ichor-follow.service"
ln -sfn current/deploy/follow.ts "$root/follow.ts"; [ -e "$root/follow.ts" ] || cp "$(dirname "$0")/follow.ts" "$root/follow.ts" 2>/dev/null || { rm -f "$root/follow.ts"; cp "$(dirname "$0")/follow.ts" "$root/follow.ts"; }
systemctl --user daemon-reload; systemctl --user enable -q ichor ichor-follow; systemctl --user restart ichor-follow
echo "Ichor follows main. Open it once with: http://$host:$port/open/\$(cat ~/.local/share/ichor/key)"
