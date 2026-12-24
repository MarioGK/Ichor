#!/usr/bin/env bash
# Installs and supervises the agent of Ichor for one user on Linux. Ichor itself serves this file:
#
#   curl -fsSL https://ichor.example.com/web/agent.sh | bash -s -- --brain https://ichor.example.com --token ichor_...
#   curl -fsSL https://ichor.example.com/web/agent.sh | bash -s -- --brain https://ichor.example.com --for you@example.com
#
# With --for the machine asks to join, and somebody who is signed in compares a code and lets it in. --name says under which
# name it asks. Several agents can run on one machine, each for its own system user or in its own container, see
# docs/deploy.md. Later:
#   ~/.local/share/ichor-agent/service --status | --cancel | --remove
set -euo pipefail
umask 077
root="${ICHOR_AGENT_HOME:-${HOME:?}/.local/share/ichor-agent}"
unit="$HOME/.config/systemd/user/ichor-agent.service"
envfile="$HOME/.config/ichor/service.env"
offline=false
# A shell that `sudo -iu` opened does not know the user manager, although it runs.
if [[ -z ${XDG_RUNTIME_DIR:-} && -S /run/user/$(id -u)/bus ]]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi
# On NixOS the programs of the system come first: `claude` there knows how this machine signs in.
# An offline image supplies its own PATH. Host shims can select unrelated programs.
if [[ ${1:-} != --offline ]]; then
    export PATH="$HOME/.local/bin:/run/current-system/sw/bin:$HOME/.local/share/mise/shims:/usr/local/bin:$PATH"
fi
# A mirror has the same files at the same places.
releases=${ICHOR_RELEASES:-https://github.com/MarioGK/Ichor/releases}
if [[ -n ${WSL_DISTRO_NAME:-} ]] || grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null; then
    echo 'The agent requires a Linux machine.' >&2
    exit 1
fi
case "$(uname -sm)" in
    'Linux x86_64') platform=linux-x86_64 caddy=linux_amd64 ;;
    'Linux aarch64') platform=linux-arm64 caddy=linux_arm64 ;;
    *) echo "This agent requires Linux on x86_64 or arm64." >&2; exit 1 ;;
esac

say() { echo "$*" >&2; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi; }
fetch() {
    # Only a mirror on this machine may do without encryption.
    local proto='=https'
    if [[ $releases =~ ^http://(127\.0\.0\.1|localhost)(:|/) ]]; then proto='=http,https'; fi
    curl -q -g --proto "$proto" -fsSL --max-time 120 --retry 2 "$@"
}

download() (
    set -e
    version=$1
    [[ $version =~ ^[a-f0-9]{64}$ ]] || exit 1
    url="$releases/download/agent-$version"
    name=ichor-agent-$platform
    tmp=$(mktemp -d "$root/download.XXXXXX")
    trap 'rm -rf -- "${tmp:?}"' EXIT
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
    # An agent that something else starts has nothing to do with the unit of this user.
    if [[ ${ICHOR_SERVICE_MODE:-systemd} != keep && ${ICHOR_SERVICE_MODE:-systemd} != external ]]; then own_service; fi
    [[ $v =~ ^[a-f0-9]{64}$ && $v != "$(cat "$root/current")" ]] || exit 1
    if [[ -n $mirror ]]; then
        [[ $mirror =~ ^https://[a-zA-Z0-9.:-]+(/[a-zA-Z0-9._/-]+)?$ ]] || exit 1
        releases=${mirror%/}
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
    trap 'rm -rf -- "${tmp:?}"' EXIT
    cd "$tmp"
    fetch "$url/caddy_2.11.9_checksums.txt" > sums
    fetch "$url/$file" > "$file"
    awk -v name="$file" '$2 == name { print $1 "  " name }' sums > sum
    [[ -s sum ]] || exit 1
    if command -v sha512sum >/dev/null; then sha512sum -c sum >&2; else shasum -a 512 -c sum >&2; fi
    tar xzf "$file" caddy
    mv caddy "$root/caddy"
)

activate() {
    printf '%s\n' "$1" > current.new
    mv current.new current
}

# The user whose program listens on a port of this machine, or nothing.
port_owner() {
    local hex
    hex=$(printf '%04X' "$1")
    cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v end=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == end { print $8; exit }' || true
}

# The ports of a machine belong to all its users, so each agent looks for ports that are free and keeps them.
choose_port() {
    local count n owner waited=0
    [[ -z ${ICHOR_AGENT_PORT:-} ]] || return 0
    count=$(grep -c . brain)
    port=$(cat port 2>/dev/null || echo 8791)
    [[ $port =~ ^[0-9]{4,5}$ ]] || port=8791
    n=0
    while (( n <= count )); do
        owner=$(port_owner $((port + n)))
        if [[ -z $owner ]]; then n=$((n + 1)); continue; fi
        # The last door of this agent may need some seconds to close.
        if [[ $owner == "$(id -u)" ]] && (( waited < 8 )); then waited=$((waited + 1)); sleep 1; continue; fi
        port=$((port + 10)) n=0
        (( port < 60000 )) || { say 'No port of this machine is free.'; exit 1; }
    done
    echo "$port" > port
}

# How the agent reaches Ichor. One address without encryption needs nothing. Otherwise Caddy is a door on this machine: with
# several addresses it takes the first that answers, looks again every 20 seconds, and says in `Ichor-Route` which one it was.
write_door() {
    local port address inner doors=''
    port=${ICHOR_AGENT_PORT:-$(cat port 2>/dev/null || echo 8791)}
    if [[ $(grep -c . brain) == 1 ]] && ! grep -q '^https://' brain; then
        head -n 1 brain > door
        return 0
    fi
    if [[ ! -x $root/caddy ]]; then
        if [[ -n ${ICHOR_CADDY:-} ]]; then ln -sfn "$ICHOR_CADDY" "$root/caddy"
        elif $offline; then say 'HTTPS and multiple addresses require Caddy.'; exit 1
        else download_caddy; fi
    fi
    inner=$port
    {
        printf '{\n    admin off\n    auto_https off\n    persist_config off\n    # An order stream stays open for ever, so without this a stopping Caddy would never end.\n    grace_period 5s\n}\n'
        while read -r address; do
            [[ -n $address ]] || continue
            inner=$((inner + 1))
            doors+=" 127.0.0.1:$inner"
            printf 'http://127.0.0.1:%s {\n    bind 127.0.0.1\n    reverse_proxy %s {\n        header_up Host %s\n        header_down Ichor-Route %s\n        flush_interval -1\n        transport http {\n            dial_timeout 5s\n        }\n    }\n}\n' "$inner" "$address" "${address#*://}" "$address"
        done < brain
        printf 'http://127.0.0.1:%s {\n    bind 127.0.0.1\n    reverse_proxy%s {\n        lb_policy first\n        lb_try_duration 6s\n        health_uri /_ichor/livez\n        health_interval 20s\n        health_timeout 5s\n        fail_duration 20s\n        unhealthy_status 502 503 504\n        flush_interval -1\n    }\n}\n' "$port" "$doors"
    } > Caddyfile
    echo "http://127.0.0.1:$port" > door
}

# The active agent owns the journal until it exits. Start the verified replacement
# beside it, but let it open the journal only on a matching idle update order.
stage_worker() {
    local target mirror
    target=$(head -n 1 update.stage)
    mirror=$(sed -n 2p update.stage)
    rm -f update.stage
    [[ $target =~ ^[a-f0-9]{64}$ && $target != "$current" ]] || return 0
    discard_standby
    standby_version=$target
    (
        prepare_release "$target" "$mirror" no
        prepared "$target" || exit 1
        export ICHOR_STANDBY=1 ICHOR_VERSION="$target"
        exec "$root/$target" run --brain "$(cat door)" --token-file "$root/token" --data "$root/data"
    ) &
    standby=$!
}

discard_standby() {
    if [[ -n ${standby:-} ]]; then
        kill -TERM "$standby" 2>/dev/null || true
        wait "$standby" 2>/dev/null || true
        standby=''
    fi
    rm -f update.ready update.start
}

run_agent() {
    cd "$root"
    export ICHOR_UPDATE_FILE="$root/update" ICHOR_SERVICE_HOME="$root" ICHOR_CAN_STANDBY=1
    # Not local: the trap at the end still has to know them when a command fails in here.
    standby='' standby_version=''
    rm -f update.stage update.ready update.start
    # The agent writes the addresses here when somebody changes them in Ichor.
    export ICHOR_ROUTES_FILE="$root/brain"
    export ICHOR_SERVICE_MODE=external
    if $offline; then export ICHOR_SERVICE_MODE=offline
    elif [[ ${ICHOR_SERVICE:-} == keep ]]; then export ICHOR_SERVICE_MODE=keep
    elif [[ -n ${INVOCATION_ID:-} && -f $unit ]]; then export ICHOR_SERVICE_MODE=systemd; fi
    if [[ $ICHOR_SERVICE_MODE != external ]]; then export ICHOR_PREPARE_RELEASES=1; fi
    choose_port
    write_door
    if [[ $(cat door) != "$(head -n 1 brain)" ]]; then
        "$root/caddy" run --config "$root/Caddyfile" --adapter caddyfile &
        proxy=$!
        # The token goes through this door, so it must be the own one and not one that another user opened there.
        if [[ -r /proc/net/tcp ]]; then
            door_port=$(sed 's/.*://' door)
            for ((n=0; n<75; n++)); do
                if [[ -n $(port_owner "$door_port") ]] || ! kill -0 "$proxy" 2>/dev/null; then break; fi
                sleep 0.2
            done
            if [[ $(port_owner "$door_port") != "$(id -u)" ]]; then say "Port $door_port of this machine is not free."; kill "$proxy" 2>/dev/null || true; exit 1; fi
        fi
    fi
    trap 'discard_standby; if [[ -n ${proxy:-} ]]; then kill "$proxy" 2>/dev/null || true; fi' EXIT
    current=$(cat current)
    [[ $current == local || $current =~ ^[a-f0-9]{64}$ ]] || { echo 'The installed version is invalid.' >&2; exit 1; }
    next=$current
    if [[ -f update ]]; then
        next=$(head -n 1 update)
        mirror=$(sed -n 2p update)
        rm -- update
        if [[ -n $mirror ]]; then
            [[ $mirror == https://* && $mirror != *'@'* && $mirror != *'?'* && $mirror != *'#'* ]] || next=$current
            releases=${mirror%/}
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
                cp update-result problem
                echo 'Update failed. Keeping the installed agent.' >&2
                next=$current
            fi
        fi
    fi
    export ICHOR_VERSION="$next"
    "$root/$next" run --brain "$(cat door)" --token-file "$root/token" --data "$root/data" &
    child=$!
    if $offline; then echo "$child" > service.pid; fi
    trap 'kill -TERM "$child" 2>/dev/null || true; wait "$child" || true; exit 0' TERM INT
    while :; do
        if [[ $next != "$current" ]]; then
            for ((n=0; n<10; n++)); do
                sleep 1
                if ! kill -0 "$child" 2>/dev/null; then break; fi
            done
            if ! kill -0 "$child" 2>/dev/null; then
                echo 'New agent exited during startup. Restoring previous version.' >&2
                echo 'Startup failed. Restored previous version.' > update-result
                cp update-result problem
                wait "$child" || true
                export ICHOR_VERSION="$current"
                "$root/$current" run --brain "$(cat door)" --token-file "$root/token" --data "$root/data" &
                child=$!
                if $offline; then echo "$child" > service.pid; fi
            else
                activate "$next"
                echo 'Update installed.' > update-result
                rm -f -- "${root:?}/${current:?}" "$root/$current.sum" problem
            fi
            current=$(cat current)
            next=$current
        fi
        while kill -0 "$child" 2>/dev/null; do
            if [[ -s update.stage ]]; then stage_worker; fi
            if [[ $ICHOR_SERVICE_MODE == keep && ( -f restart || -f stop ) ]]; then
                rm -f restart
                kill -TERM "$child" || true
                break
            fi
            if $offline && [[ -f restart ]]; then
                rm -- restart
                kill -TERM "$child" || true
                wait "$child" || true
                if [[ -n ${proxy:-} ]]; then kill "$proxy" || true; wait "$proxy" || true; fi
                discard_standby
                exec bash "$root/service" --offline --run
            fi
            if [[ -n ${proxy:-} ]] && ! kill -0 "$proxy" 2>/dev/null; then
                kill -TERM "$child" || true
                break
            fi
            sleep 2
        done
        if [[ -z $standby || ! -s update || ! -s update.ready || ! -s token ]] ||
           [[ $(head -n 1 update) != "$standby_version" || $(cat update.ready) != "$standby_version:$standby" ]] ||
           ! kill -0 "$standby" 2>/dev/null; then break; fi
        wait "$child" || true
        next=$standby_version
        child=$standby
        standby=''
        rm -f update prepared
        if $offline; then echo "$child" > service.pid; fi
        mv update.ready update.start
    done
    discard_standby
    if $offline && [[ -s update || -f $unit ]] && [[ -x $root/service ]]; then
        wait "$child" || true
        if [[ -n ${proxy:-} ]]; then kill "$proxy" || true; wait "$proxy" || true; fi
        if [[ ! -s update ]]; then sleep 5; fi
        exec bash "$root/service" --offline --run
    fi
    wait "$child"
}

# Without systemd this keeps the agent alive, for as long as the machine runs.
keep_running() {
    cd "$root"
    rm -f stop restart
    echo $$ > keeper.pid
    trap 'kill -TERM "$inner" 2>/dev/null || true; wait "$inner" || true; rm -f keeper.pid; exit 0' TERM INT
    while [[ -s token ]]; do
        "$root/service" --run >> agent.log 2>&1 &
        inner=$!
        wait "$inner" || true
        [[ -s token && ! -f stop ]] || break
        sleep 5
    done
    rm -f keeper.pid
}

# Keep the agent running when there is no user manager. Explicit `none` leaves it to an external supervisor.
service_manager() {
    if $offline; then echo systemd
    elif [[ -n ${ICHOR_SERVICE:-} ]]; then echo "$ICHOR_SERVICE"
    elif [[ -d /run/systemd/system ]] && systemctl --user show-environment >/dev/null 2>&1; then echo systemd
    else echo keep; fi
}

stop_service() {
    case "$(service_manager)" in
        systemd) systemctl --user disable --now ichor-agent.service 2>/dev/null || true ;;
        keep)
            [[ -f $root/keeper.pid ]] || return 0
            kill -TERM "$(cat "$root/keeper.pid")" 2>/dev/null || true
            for _ in {1..80}; do [[ -f $root/keeper.pid ]] || break; sleep 0.1; done ;;
    esac
}

start_service() {
    case "$(service_manager)" in
        systemd) install_unit ;;
        keep)
            stop_service
            say 'There is no user service manager here, so the agent runs until this machine stops.'
            ICHOR_SERVICE=keep nohup "$root/service" --keep </dev/null >/dev/null 2>&1 & ;;
    esac
}

forget_request() { rm -f -- "${root:?}/join" "${root:?}/join.code" "${root:?}/token.asked"; }

# Asks to join: the machine makes its own token and sends only its SHA-256, so nobody who sees the request can use it.
ask_to_join() {
    local who=$1 hash id state answer
    id=$(cat "$root/join" 2>/dev/null || true)
    if [[ -z $id ]]; then
        head -c 32 /dev/urandom | sha256 | awk '{ print "ichor_" $1 }' > "$root/token.asked"
        hash=$(tr -d '\n' < "$root/token.asked" | sha256 | awk '{ print $1 }')
        answer=$(curl -q -fsS --max-time 30 --data-urlencode "for=$who" --data-urlencode "token=$hash" --data-urlencode "name=${label:-$(hostname -s 2>/dev/null || uname -n)}" \
            --data-urlencode "system=$(uname -sm)" "$brain/join/ask") || { say 'Ichor did not take the request.'; return 1; }
        id=${answer%% *}
        [[ $id =~ ^jo_[a-z0-9_]+$ ]] || { say "$answer"; return 1; }
        printf '%s\n' "$id" > "$root/join"
        printf '%s\n' "${answer#* }" > "$root/join.code"
    fi
    say "This machine asks to join $brain."
    say "Open Ichor, go to Settings, Servers, and compare this code: $(cat "$root/join.code")"
    say "Machine key fingerprint: $(tr -d '\n' < "$root/token.asked" | sha256 | awk '{ print $1 }')"
    while :; do
        state=$(curl -q -fsS --max-time 30 "$brain/join/$id" 2>/dev/null || echo wait)
        case $state in
            yes) mv "$root/token.asked" "$root/token.new"; forget_request; say 'It is in.'; return 0 ;;
            no|gone) forget_request; say 'The request was rejected, or it is older than 7 days.'; return 1 ;;
            *) sleep 3 ;;
        esac
    done
}

own_service() {
    [[ ! -L $unit && ! -L $root && ! -L $envfile ]] || { echo 'Refusing to change linked service files.' >&2; exit 1; }
    if [[ -e $unit ]] && ! grep -Fxq 'ExecStart="'"$root"'/service" --run' "$unit" && ! grep -Fxq 'ExecStart=%h/.local/share/ichor-agent/service --run' "$unit"; then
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
Description=Ichor agent
[Service]
EnvironmentFile=-%h/.config/ichor/service.env
ExecStart=%h/.local/share/ichor-agent/service --run
Restart=always
RestartSec=5
[Install]
WantedBy=default.target
UNIT
    mv "$tmp" "$unit"
    if $offline; then
        mkdir -p "${unit%/*}/default.target.wants"
        ln -sfn ../ichor-agent.service "${unit%/*}/default.target.wants/ichor-agent.service"
        return
    fi
    systemctl --user daemon-reload
    systemctl --user enable ichor-agent.service
    systemctl --user --no-block restart ichor-agent.service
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
        if systemctl --user is-active --quiet ichor-agent.service; then running=yes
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
    printf 'Installed: %s · Running: %s · Version: %s\nLog: user journal / ichor-agent.service\n' "$installed" "$running" "$version"
}

remove_service() {
    own_service
    if [[ -f $unit ]]; then
        if ! $offline; then systemctl --user disable ichor-agent.service; fi
        rm -f -- "${unit%/*}/default.target.wants/ichor-agent.service" "$unit"
    fi
    if [[ $1 == uninstall ]]; then remove_files; fi
    if ! $offline; then
        systemctl --user --no-block stop ichor-agent.service
        systemctl --user daemon-reload
    fi
    echo 'Removed. Data and service.env are kept.'
}

remove_files() {
    local artifact
    for artifact in "$root"/*; do
        if [[ ${artifact##*/} =~ ^[a-f0-9]{64}(\.sum)?$ && -f $artifact ]]; then rm -- "$artifact"; fi
    done
    rm -f -- "$root/service" "$root/caddy" "$root/current" "$root/update" "$root/restart" "$root/update-result" "$root/Caddyfile" "$root/token" "$root/brain"
    rm -f -- "$root/prepared" "$root/service.pid" "$root/port"
}

# For provisioning a home in an offline image, never contact the host's user manager.
if [[ ${1:-} == --offline ]]; then offline=true; shift; fi
if [[ ${1:-} == --service ]]; then
    if ! $offline && [[ ${ICHOR_SERVICE_MODE:-} == keep ]]; then
        # This supervisor owns only its installation folder, never a systemd unit.
        case ${2:-} in
            status) echo 'Running in the background until the next machine restart. Log: agent.log' ;;
            repair|restart)
                [[ -f $root/service && ! -L $root/service && -s $root/current && -s $root/token ]] || exit 1
                if [[ $2 == repair ]]; then chmod 700 "$root/service"; fi
                touch "$root/restart" ;;
            remove) touch "$root/stop" ;;
            uninstall) touch "$root/stop"; remove_files ;;
            prepare) prepare_release "$3" "${4:-}" "${5:-no}" ;;
            *) exit 1 ;;
        esac
        exit 0
    fi
    case ${2:-} in
        status) service_status ;;
        prepare) prepare_release "$3" "${4:-}" "${5:-no}" ;;
        repair) [[ -x $root/service && -s $root/current ]] || exit 1; install_unit ;;
        restart)
            own_service
            [[ -s $unit && -x $root/service ]] || exit 1
            if $offline; then touch "$root/restart"; else systemctl --user --no-block restart ichor-agent.service; fi ;;
        remove|uninstall) remove_service "$2" ;;
        *) echo 'Choose status, repair, restart, remove or uninstall.' >&2; exit 1 ;;
    esac
    exit 0
fi
case ${1:-} in
    --run) run_agent; exit 0 ;;
    --keep) keep_running; exit 0 ;;
    --status)
        if [[ -f $root/join ]]; then
            state=$(curl -q -fsS --max-time 30 "$(head -n 1 "$root/brain")/join/$(cat "$root/join")" 2>/dev/null || echo 'Ichor does not answer')
            echo "This machine asks to join $(head -n 1 "$root/brain") with the code $(cat "$root/join.code"): $state"
        elif [[ -f $root/token ]]; then
            echo "Installed for $(head -n 1 "$root/brain"), version $(cut -c 1-12 "$root/current"), started by $(service_manager)."
        else echo 'No agent is installed here.'; fi
        exit 0 ;;
    --cancel)
        [[ -f $root/join ]] || { echo 'Nothing is asked.'; exit 0; }
        # With an empty body curl says its length. Ichor takes no request from a stranger without one.
        if ! curl -q -fsS --max-time 30 --data '' "$(head -n 1 "$root/brain")/join/$(cat "$root/join")/cancel" >/dev/null; then
            say 'Ichor did not take the request back. It is still open, so try again.'
            exit 1
        fi
        forget_request
        echo 'The request is taken back.'
        exit 0 ;;
    --restart)
        stop_service
        start_service
        exit 0 ;;
    --remove)
        rm -f -- "${root:?}/token"
        case "$(service_manager)" in
            systemd) remove_service remove ;;
            keep) if [[ ${ICHOR_SERVICE_MODE:-} != keep ]]; then stop_service; fi ;;
        esac
        echo "The agent is stopped. Its data is still in $root/data."
        exit 0 ;;
esac

brain='' token='' token_file='' version=${ICHOR_AGENT_VERSION:-} program='' who='' label=''
more=()
while (( $# )); do
    case $1 in
        --brain) brain=${2%/} ;;
        --route) more+=("${2%/}") ;;
        --token) token=$2 ;;
        --token-file) token_file=$2 ;;
        --version) version=$2 ;;
        --binary|--program) program=$2 ;;
        --for) who=$2 ;;
        --name) label=$2 ;;
        *) say 'Use --brain URL (--token TOKEN | --token-file PATH | --for EMAIL [--name NAME]) [--route URL]... [--version SHA] [--program FILE].'; exit 1 ;;
    esac
    shift 2
done
for address in "$brain" ${more[@]+"${more[@]}"}; do
    [[ $address =~ ^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || { say 'Supply the address of the brain.'; exit 1; }
done
if $offline && [[ -z $program || $brain == https://* && ! -x $root/caddy ]]; then
    say 'An offline image needs --binary and a local Caddy for HTTPS.'; exit 1
fi
if [[ $(service_manager) == systemd ]]; then own_service; fi
mkdir -p "$root/data"
printf '%s\n' "$brain" ${more[@]+"${more[@]}"} > "$root/brain"
# A script that comes through a pipe has no file of its own, so it is fetched again from the same Ichor.
if [[ -s ${BASH_SOURCE[0]:-} ]]; then
    install -m 700 "${BASH_SOURCE[0]}" "$root/service.new"
    mv "$root/service.new" "$root/service"
else
    curl -q -fsS --max-time 60 "$brain/web/agent.sh" -o "$root/service.new"
    chmod 700 "$root/service.new"
    mv "$root/service.new" "$root/service"
fi
if [[ -n $who ]]; then ask_to_join "$who"
elif [[ -n $token ]]; then printf '%s\n' "$token" > "$root/token.new"
elif [[ -n $token_file ]]; then cat "$token_file" > "$root/token.new"
else cat > "$root/token.new"; fi
[[ -s $root/token.new ]] || { say 'Missing token.'; exit 1; }
if [[ ! -x $root/caddy ]] && { grep -q '^https://' "$root/brain" || (( ${#more[@]} )); }; then
    # A machine that has it already does not need another one.
    if [[ -n ${ICHOR_CADDY:-} ]]; then ln -sfn "$ICHOR_CADDY" "$root/caddy"; else download_caddy; fi
fi
if [[ -n $program ]]; then
    # A local installation image already includes the program.
    version=${version:-local}
    [[ $version == local || $version =~ ^[a-f0-9]{64}$ ]] || { say 'The version has to be a commit of Ichor with 64 letters and digits.'; exit 1; }
    install -m 700 "$program" "$root/$version.new"
    mv "$root/$version.new" "$root/$version"
else
    if [[ -z $version ]]; then
        tag=$(fetch "$releases/latest" -o /dev/null -w '%{url_effective}')
        version=${tag##*/agent-}
    fi
    download "$version"
fi
cd "$root"
mv token.new token
write_door
activate "$version"
start_service
say "The agent is installed in $root."
