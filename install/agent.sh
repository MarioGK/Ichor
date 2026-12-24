#!/usr/bin/env bash
# Install and supervise a per-user Noe agent.
set -euo pipefail
umask 077
root="$HOME/.local/share/noe-agent"
unit="$HOME/.config/systemd/user/noe-agent.service"
envfile="$HOME/.config/noe/service.env"
offline=false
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
    if $offline; then
        cp "$root/inbox/$version/SHA256SUMS" sums
        cp "$root/inbox/$version/$name" "$name"
    else
        fetch "$url/SHA256SUMS" > sums
        fetch "$url/$name" > "$name"
    fi
    awk -v name="$name" '$2 == name { print $1 "  " name }' sums > sum
    [[ $(wc -l < sum) == 1 && $(cut -d' ' -f1 sum) =~ ^[a-f0-9]{64}$ ]] || exit 1
    if command -v sha256sum >/dev/null; then
        sha256sum -c sum
    else
        shasum -a 256 -c sum
    fi
    chmod 700 "$name"
    mv "$name" "$root/$version"
    cut -d' ' -f1 sum > "$root/$version.sum.new"
    mv "$root/$version.sum.new" "$root/$version.sum"
)

prepared() {
    local v=$1 expected
    [[ $v =~ ^[a-f0-9]{64}$ && -x $root/$v && ! -L $root/$v && -s $root/$v.sum ]] || return 1
    expected=$(cat "$root/$v.sum")
    [[ $expected =~ ^[a-f0-9]{64}$ ]] || return 1
    if command -v sha256sum >/dev/null; then
        [[ $(sha256sum < "$root/$v") == "$expected  -" ]]
    else
        [[ $(shasum -a 256 < "$root/$v") == "$expected  -" ]]
    fi
}

prepare_release() {
    local v=$1 mirror=${2:-} auto=${3:-no} cost uptime status
    own_service
    [[ $v =~ ^[a-f0-9]{64}$ && $v != "$(cat "$root/current")" ]] || exit 1
    if [[ -n $mirror ]]; then
        [[ $mirror =~ ^https://[a-zA-Z0-9.:-]+(/[a-zA-Z0-9._/-]+)?$ ]] || exit 1
        repo=${mirror%/}
    fi
    if prepared "$v"; then echo "Prepared $v"; return; fi
    # The offline inbox is a local, preloaded directory. It never uses a
    # network, even on a short-lived or metered machine.
    if [[ $auto == yes ]] && ! $offline; then
        uptime=$(cut -d. -f1 /proc/uptime)
        if (( uptime < 172800 )); then echo 'Preparing on request: machine has been up less than two days.'; return; fi
        cost=$(LC_ALL=C nmcli -t -f GENERAL.METERED device show 2>/dev/null || true)
        if [[ -z $cost || $cost == *:yes* || $cost == *:unknown* || $cost != *:no* || $cost == *:guess-yes* ]]; then
            echo 'Preparing on request: metered or unknown network.'; return
        fi
    fi
    set +e
    download "$v"
    status=$?
    set -e
    if (( status )) || ! prepared "$v"; then echo 'Download failed. Previous version kept.' > "$root/update-result"; exit 1; fi
    printf '%s\n' "$v" > "$root/prepared.new"
    mv "$root/prepared.new" "$root/prepared"
    rm -f -- "$root/update-result"
    echo "Prepared $v"
}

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
    export NOE_SERVICE_MODE=external
    if $offline; then export NOE_SERVICE_MODE=offline
    elif [[ -n ${INVOCATION_ID:-} && -f $unit ]]; then export NOE_SERVICE_MODE=systemd; fi
    if [[ $NOE_SERVICE_MODE != external ]]; then export NOE_PREPARE_RELEASES=1; fi
    if [[ $NOE_BRAIN == https://* ]]; then
        "$root/caddy" run --config "$root/Caddyfile" &
        proxy=$!
        trap 'kill "$proxy" 2>/dev/null || true' EXIT
        NOE_BRAIN=http://127.0.0.1:8791
    fi
    current=$(cat current)
    [[ $current =~ ^[a-f0-9]{64}$ ]] || { echo 'The installed version is invalid.' >&2; exit 1; }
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
            status=0
            if prepared "$next"; then
                rm -f -- prepared
            elif $offline; then
                # The image builder can stage a local executable without a network.
                [[ $next =~ ^[a-f0-9]{64}$ && -x $root/$next && ! -L $root/$next && ! -e $root/$next.sum ]] || status=1
            else
                set +e
                download "$next"
                status=$?
                set -e
            fi
            if (( status )); then
                echo 'Download failed. Previous version kept.' > update-result
                echo 'Update failed. Keeping the installed agent.' >&2
                next=$current
            fi
        fi
    fi
    export NOE_VERSION="$next"
    "$root/$next" run --brain "$NOE_BRAIN" --token-file "$root/token" --data "$root/data" &
    child=$!
    if $offline; then echo "$child" > service.pid; fi
    trap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" || true; exit 0' TERM INT
    if [[ $next != "$current" ]]; then
        for ((n=0; n<10; n++)); do
            sleep 1
            if ! kill -0 "$child" 2>/dev/null; then break; fi
        done
        if ! kill -0 "$child" 2>/dev/null; then
            echo 'New agent exited during startup. Restoring previous version.' >&2
            echo 'Startup failed. Restored previous version.' > update-result
            wait "$child" || true
            export NOE_VERSION="$current"
            "$root/$current" run --brain "$NOE_BRAIN" --token-file "$root/token" --data "$root/data" &
            child=$!
            if $offline; then echo "$child" > service.pid; fi
        else
            activate "$next"
            echo 'Update installed.' > update-result
            rm -f -- "$root/$current" "$root/$current.sum"
        fi
    fi
    if $offline || [[ -n ${proxy:-} ]]; then
        while kill -0 "$child" 2>/dev/null; do
            if $offline && [[ -f restart ]]; then
                rm -- restart
                kill -TERM "$child" || true
                wait "$child" || true
                if [[ -n ${proxy:-} ]]; then kill "$proxy" || true; wait "$proxy" || true; fi
                exec bash "$root/service" --offline --run
            fi
            if [[ -n ${proxy:-} ]] && ! kill -0 "$proxy" 2>/dev/null; then
                kill -TERM "$child" || true
                break
            fi
            sleep 2
        done
    fi
    if $offline && [[ -s update || -f $unit ]] && [[ -x $root/service ]]; then
        wait "$child" || true
        if [[ -n ${proxy:-} ]]; then kill "$proxy" || true; wait "$proxy" || true; fi
        if [[ ! -s update ]]; then sleep 5; fi
        exec bash "$root/service" --offline --run
    fi
    wait "$child"
}

own_service() {
    [[ ! -L $unit && ! -L $root && ! -L $envfile ]] || { echo 'Refusing to change linked service files.' >&2; exit 1; }
    if [[ -e $unit ]] && ! grep -Fxq 'ExecStart=%h/.local/share/noe-agent/service --run' "$unit"; then
        echo 'A different service owns this unit. It was left unchanged.' >&2
        exit 1
    fi
}

install_unit() {
    own_service
    mkdir -p "${unit%/*}" "${envfile%/*}"
    touch "$envfile"
    chmod 600 "$envfile"
    local tmp
    tmp=$(mktemp "$unit.XXXXXX")
    cat > "$tmp" <<'UNIT'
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
    mv "$tmp" "$unit"
    if $offline; then
        mkdir -p "${unit%/*}/default.target.wants"
        ln -sfn ../noe-agent.service "${unit%/*}/default.target.wants/noe-agent.service"
        return
    fi
    systemctl --user daemon-reload
    systemctl --user enable noe-agent.service
    systemctl --user --no-block restart noe-agent.service
}

service_status() {
    local installed=no running=no version=unknown pid
    [[ ! -f $unit ]] || installed=yes
    [[ ! -f $root/current ]] || version=$(cat "$root/current")
    if $offline; then
        pid=$(cat "$root/service.pid" 2>/dev/null || true)
        if [[ $pid =~ ^[0-9]+$ && $(readlink "/proc/$pid/exe" 2>/dev/null) == "$root/$version" ]]; then running=yes
        elif [[ $installed == yes ]]; then echo 'service-stopped: restart the service.'; fi
    elif ! systemctl --user show-environment >/dev/null 2>&1; then
        echo 'user-manager-unavailable: start the user session, then repair the service.'
    else
        if systemctl --user is-active --quiet noe-agent.service; then running=yes
        elif [[ $installed == yes ]]; then echo 'service-stopped: restart the service.'; fi
        if [[ $(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null) == no ]]; then
            echo 'linger-disabled: enable lingering to keep the agent running after logout.'
        fi
    fi
    [[ ! -s $root/update ]] || echo 'restart-pending: restart when no work is running.'
    if [[ -s $root/prepared ]] && prepared "$(cat "$root/prepared")"; then echo "Prepared $(cat "$root/prepared")"; fi
    if [[ -f $root/update-result ]]; then
        case $(head -c 80 "$root/update-result") in
            'Startup failed. Restored previous version.'|'Download failed. Previous version kept.'|'Update installed.') head -c 80 "$root/update-result" ;;
        esac
    fi
    printf 'Installed: %s · Running: %s · Version: %s\nLog: user journal / noe-agent.service\n' "$installed" "$running" "$version"
}

remove_service() {
    own_service
    if [[ -f $unit ]]; then
        if ! $offline; then systemctl --user disable noe-agent.service; fi
        rm -f -- "${unit%/*}/default.target.wants/noe-agent.service" "$unit"
    fi
    if [[ $1 == uninstall ]]; then
        local artifact
        for artifact in "$root"/*; do
            if [[ ${artifact##*/} =~ ^[a-f0-9]{64}(\.sum)?$ && -f $artifact ]]; then rm -- "$artifact"; fi
        done
        rm -f -- "$root/service" "$root/caddy" "$root/current" "$root/update" "$root/restart" "$root/update-result" "$root/Caddyfile" "$root/token" "$root/brain"
        rm -f -- "$root/prepared" "$root/service.pid"
    fi
    if ! $offline; then
        systemctl --user --no-block stop noe-agent.service
        systemctl --user daemon-reload
    fi
    echo 'Removed. Data and service.env are kept.'
}

# For provisioning a home in an offline image, never contact the host's user manager.
if [[ ${1:-} == --offline ]]; then offline=true; shift; fi
if [[ ${1:-} == --service ]]; then
    case ${2:-} in
        status) service_status ;;
        prepare) prepare_release "$3" "${4:-}" "${5:-no}" ;;
        repair) [[ -x $root/service && -s $root/current ]] || exit 1; install_unit ;;
        restart)
            own_service
            [[ -s $unit && -x $root/service ]] || exit 1
            if $offline; then touch "$root/restart"; else systemctl --user --no-block restart noe-agent.service; fi ;;
        remove|uninstall) remove_service "$2" ;;
        *) echo 'Choose status, repair, restart, remove or uninstall.' >&2; exit 1 ;;
    esac
    exit 0
fi
if [[ ${1:-} == --run ]]; then
    run_agent
    exit 0
fi

brain=''
token=''
version=${NOE_AGENT_VERSION:-}
binary=''
while (( $# )); do
    case $1 in
        --brain) brain=$2 ;;
        --token-file) token=$2 ;;
        --version) version=$2 ;;
        --binary) binary=$2 ;;
        *) echo 'Use --brain URL [--token-file PATH] [--version SHA].' >&2; exit 1 ;;
    esac
    shift 2
done
[[ $brain =~ ^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] ||
    { echo 'Supply the address of the brain.' >&2; exit 1; }
mkdir -p "$root/data"
own_service
if $offline && [[ -z $binary || $brain == https://* && ! -x $root/caddy ]]; then
    echo 'An offline image needs --binary and a local Caddy for HTTPS.' >&2; exit 1
fi
if [[ $brain == https://* && ! -x $root/caddy ]]; then download_caddy; fi
if [[ -n $binary ]]; then
    [[ $version =~ ^[a-f0-9]{64}$ && -x $binary ]] || { echo 'Choose an executable and a version.' >&2; exit 1; }
    install -m 700 "$binary" "$root/$version.new"
    mv -- "$root/$version.new" "$root/$version"
elif [[ -z $version ]]; then
    tag=$(fetch "$repo/latest" -o /dev/null -w '%{url_effective}')
    version=${tag##*/agent-}
fi
if [[ -z $binary ]]; then download "$version"; fi
install -m 700 "$0" "$root/service.new"
[[ -s $root/service.new ]] || { echo 'The installer needs a local script file.' >&2; exit 1; }
mv "$root/service.new" "$root/service"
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
if $offline || [[ -d /run/systemd/system ]]; then install_unit; fi
