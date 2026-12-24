#!/usr/bin/env bash
# Install and supervise a per-user Noe agent.
set -euo pipefail
umask 077
root="$HOME/.local/share/noe-agent"
# On NixOS the programs of the system come first: `claude` there knows how this machine signs in.
export PATH="$HOME/.local/bin:/run/current-system/sw/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"
repo=https://github.com/MarioGK/Noe/releases
case "$(uname -sm)" in
    'Linux x86_64') platform=linux-x86_64 caddy=linux_amd64 ;;
    'Linux aarch64') platform=linux-arm64 caddy=linux_arm64 ;;
    *) echo 'Unsupported agent platform.' >&2; exit 1 ;;
esac

fetch() {
    curl -q -g --proto '=https' -fsSL --max-time 120 --retry 2 "$@"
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

# Blood has no audited TLS, so Caddy makes the encrypted connection.
download_caddy() (
    set -e
    url=https://github.com/caddyserver/caddy/releases/download/v2.11.9
    file=caddy_2.11.9_$caddy.tar.gz
    tmp=$(mktemp -d "$root/download.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    cd "$tmp"
    fetch "$url/caddy_2.11.9_checksums.txt" > sums
    fetch "$url/$file" > "$file"
    awk -v name="$file" '$2 == name { print $1 "  " name }' sums > sum
    [[ -s sum ]] || exit 1
    if command -v sha512sum >/dev/null; then sha512sum -c sum; else shasum -a 512 -c sum; fi
    tar xzf "$file" caddy
    mv caddy "$root/caddy"
)

activate() {
    printf '%s\n' "$1" > current.new
    mv current.new current
}

run_agent() {
    cd "$root"
    NOE_BRAIN=$(cat brain)
    export NOE_UPDATE_FILE="$root/update"
    if [[ $NOE_BRAIN == https://* ]]; then
        "$root/caddy" run --config "$root/Caddyfile" &
        proxy=$!
        trap 'kill "$proxy" 2>/dev/null || true' EXIT
        NOE_BRAIN=http://127.0.0.1:8791
    fi
    current=$(cat current)
    next=$current
    if [[ -f update ]]; then
        mapfile -t request < update
        next=${request[0]:-}
        mirror=${request[1]:-}
        rm -- update
        if [[ -n $mirror ]]; then
            [[ $mirror == https://* && $mirror != *'@'* && $mirror != *'?'* && $mirror != *'#'* ]] || next=$current
            repo=${mirror%/}
        fi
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
    "$root/$next" run --brain "$NOE_BRAIN" --token-file "$root/token" --data "$root/data" &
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
token=''
version=''
while (( $# )); do
    case $1 in
        --brain) brain=$2 ;;
        --token-file) token=$2 ;;
        --version) version=$2 ;;
        *) echo 'Use --brain URL [--token-file PATH] [--version SHA].' >&2; exit 1 ;;
    esac
    shift 2
done
[[ $brain =~ ^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] ||
    { echo 'Supply the address of the brain.' >&2; exit 1; }
mkdir -p "$root/data"
if [[ $brain == https://* && ! -x $root/caddy ]]; then download_caddy; fi
if [[ -z $version ]]; then
    tag=$(fetch "$repo/latest" -o /dev/null -w '%{url_effective}')
    version=${tag##*/agent-}
fi
download "$version"
install -m 700 "$0" "$root/service"
# Over SSH the standard input is a socket, which cannot be opened by name.
if [[ -n $token ]]; then cat "$token"; else cat; fi > "$root/token.new"
[[ -s $root/token.new ]] || { echo 'Missing token.' >&2; exit 1; }
cd "$root"
mv token.new token
echo "$brain" > brain
cat > Caddyfile <<CONFIG
{
    admin off
    auto_https off
    persist_config off
    # An order stream stays open for ever, so without this a stopping Caddy would never end.
    grace_period 5s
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
# Without systemd somebody else runs `service --run`, such as web/worker/boot.sh.
[[ -d /run/systemd/system ]] || exit 0
mkdir -p "$HOME/.config/systemd/user"
mkdir -p "$HOME/.config/noe"
touch "$HOME/.config/noe/service.env"
chmod 600 "$HOME/.config/noe/service.env"
cat > "$HOME/.config/systemd/user/noe-agent.service" <<'UNIT'
[Unit]
Description=Noe agent
[Service]
EnvironmentFile=-%h/.config/noe/service.env
ExecStart=%h/.local/share/noe-agent/service --run
Restart=always
RestartSec=5
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable noe-agent.service
systemctl --user restart noe-agent.service
