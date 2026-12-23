#!/usr/bin/env bash
# Install and supervise a per-user Noe agent. Bash 3.2 works on macOS.
set -euo pipefail
umask 077
root="$HOME/.local/share/noe-agent"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
repo=https://github.com/MarioGK/Noe/releases
case "$(uname -sm)" in
    'Linux x86_64') platform=linux-x86_64 ;;
    'Linux aarch64') platform=linux-arm64 ;;
    'Darwin arm64') platform=macos-arm64 ;;
    *) echo 'Unsupported agent platform.' >&2; exit 1 ;;
esac

fetch() {
    curl -q --proto '=https' -fsSL --max-time 120 --retry 2 "$@"
}

download() (
    set -e
    version=$1
    [[ $version =~ ^[a-f0-9]{64}$ ]] || exit 1
    url="$repo/download/agent-$version"
    name=noe-agent-$platform
    tmp=$(mktemp -d "$root/download.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    cd "$tmp"
    fetch "$url/SHA256SUMS" > sums
    fetch "$url/$name" > "$name"
    awk -v name="$name" '$2 == name { print $1 "  " name }' sums > sum
    if command -v sha256sum >/dev/null; then
        sha256sum -c sum
    else
        shasum -a 256 -c sum
    fi
    chmod 700 "$name"
    mv "$name" "$root/$version"
)

activate() {
    printf '%s\n' "$1" > current.new
    mv current.new current
}

run_agent() {
    cd "$root"
    NOE_BRAIN=$(cat brain)
    NOE_ROLE=$(cat role)
    export NOE_BRAIN NOE_ROLE NOE_TOKEN_FILE="$root/token" NOE_DATA="$root/data"
    export NOE_UPDATE_FILE="$root/update"
    if [[ $NOE_BRAIN == https://* ]]; then
        caddy run --config "$root/Caddyfile" &
        proxy=$!
        trap 'kill "$proxy" 2>/dev/null || true' EXIT
        NOE_BRAIN=http://127.0.0.1:8791
    fi
    current=$(cat current)
    next=$current
    if [[ -f update ]]; then
        next=$(cat update)
        rm -- update
        if [[ $next != "$current" ]]; then
            # A subshell with its own errexit must fail closed on download errors.
            set +e
            download "$next"
            status=$?
            set -e
            if (( status )); then
                echo 'Update failed. Keeping the installed agent.' >&2
                next=$current
            fi
        fi
    fi
    export NOE_VERSION="$next"
    "$root/$next" --role "$NOE_ROLE" &
    child=$!
    trap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" || true; exit 0' TERM INT
    if [[ $next != "$current" ]]; then
        sleep 10
        if ! kill -0 "$child" 2>/dev/null; then
            echo 'New agent exited during startup. Restoring previous version.' >&2
            exit 1
        fi
        activate "$next"
        rm -f -- "$root/$current"
    fi
    if [[ -n ${proxy:-} ]]; then
        while kill -0 "$child" 2>/dev/null; do
            if ! kill -0 "$proxy" 2>/dev/null; then
                kill -TERM "$child" || true
                break
            fi
            sleep 2
        done
    fi
    wait "$child"
}

if [[ ${1:-} == --run ]]; then
    run_agent
    exit 0
fi

brain=''
role=workers
token=/dev/stdin
version=''
while (( $# )); do
    case $1 in
        --brain) brain=$2 ;;
        --role) role=$2 ;;
        --token-file) token=$2 ;;
        --version) version=$2 ;;
        *) echo 'Use --brain URL [--role bots|workers] [--token-file PATH] [--version SHA].' >&2; exit 1 ;;
    esac
    shift 2
done
[[ $brain =~ ^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$ && $role =~ ^(bots|workers)$ ]] ||
    { echo 'Supply a brain origin and a valid role.' >&2; exit 1; }
if [[ $brain == https://* ]]; then
    command -v caddy >/dev/null || { echo 'Install Caddy for HTTPS.' >&2; exit 1; }
fi
mkdir -p "$root/data"
if [[ -z $version ]]; then
    tag=$(fetch "$repo/latest" -o /dev/null -w '%{url_effective}')
    version=${tag##*/agent-}
fi
download "$version"
install -m 700 "$0" "$root/service"
cat "$token" > "$root/token.new"
[[ -s $root/token.new ]] || { echo 'Missing token.' >&2; exit 1; }
cd "$root"
mv token.new token
echo "$brain" > brain
echo "$role" > role
cat > Caddyfile <<CONFIG
{
    admin off
    auto_https off
    persist_config off
}
http://127.0.0.1:8791 {
    bind 127.0.0.1
    reverse_proxy $brain {
        header_up Host ${brain#*://}
        flush_interval -1
    }
}
CONFIG
activate "$version"
if [[ $platform == linux-* ]]; then
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$HOME/.config/systemd/user/noe-agent.service" <<'UNIT'
[Unit]
Description=Noe agent
[Service]
ExecStart=%h/.local/share/noe-agent/service --run
Restart=always
RestartSec=5
[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable noe-agent.service
    systemctl --user restart noe-agent.service
else
    mkdir -p "$HOME/Library/LaunchAgents"
    plist="$HOME/Library/LaunchAgents/com.mariogk.noe-agent.plist"
    plutil -create xml1 "$plist"
    plutil -insert Label -string com.mariogk.noe-agent "$plist"
    plutil -insert ProgramArguments -xml '<array/>' "$plist"
    plutil -insert ProgramArguments.0 -string "$root/service" "$plist"
    plutil -insert ProgramArguments.1 -string --run "$plist"
    plutil -insert KeepAlive -bool YES "$plist"
    launchctl bootout "gui/$UID/com.mariogk.noe-agent" 2>/dev/null || true
    launchctl bootstrap "gui/$UID" "$plist"
fi
