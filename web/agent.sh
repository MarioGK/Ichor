#!/usr/bin/env bash
# Installs and supervises the agent of Noe for one user, on Linux and macOS. Noe itself serves this file:
#
#   curl -fsSL https://noe.example.com/web/agent.sh | bash -s -- --brain https://noe.example.com --token noe_...
#   curl -fsSL https://noe.example.com/web/agent.sh | bash -s -- --brain https://noe.example.com --for you@example.com
#
# With --for the machine asks to join, and somebody who is signed in compares a code and lets it in. Later:
#   ~/.local/share/noe-agent/service --status | --cancel | --remove
set -euo pipefail
umask 077
root="${NOE_AGENT_HOME:-${HOME:?}/.local/share/noe-agent}"
unit="$HOME/.config/systemd/user/noe-agent.service"
envfile="$HOME/.config/noe/service.env"
offline=false
# On NixOS the programs of the system come first: `claude` there knows how this machine signs in.
# An offline image supplies its own PATH. Host shims can select unrelated programs.
if [[ ${1:-} != --offline ]]; then
    export PATH="$HOME/.local/bin:/run/current-system/sw/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"
fi
# A mirror has the same files at the same places.
releases=${NOE_RELEASES:-https://github.com/MarioGK/Noe/releases}
case "$(uname -sm)" in
    'Linux x86_64') platform=linux-x86_64 caddy=linux_amd64 ;;
    'Linux aarch64') platform=linux-arm64 caddy=linux_arm64 ;;
    'Darwin arm64') platform=macos-arm64 caddy=mac_arm64 ;;
    'Darwin x86_64') platform=macos-x86_64 caddy=mac_amd64 ;;
    *) echo "There is no agent for $(uname -sm). On Windows use WSL: install a distro, and run this command in it." >&2; exit 1 ;;
esac
label=noe.agent
# Independent installations on the same Mac need distinct launchd jobs.
if [[ -n ${NOE_LAUNCHD_INSTANCE:-} ]]; then
    [[ $NOE_LAUNCHD_INSTANCE =~ ^[a-zA-Z0-9_-]{1,64}$ ]] || { echo 'Invalid launchd instance name.' >&2; exit 1; }
    label=$label.$NOE_LAUNCHD_INSTANCE
fi
plist="$HOME/Library/LaunchAgents/$label.plist"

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
    name=noe-agent-$platform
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
    own_service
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

# How the agent reaches Noe. One address without encryption needs nothing. Otherwise Caddy is a door on this machine: with
# several addresses it takes the first that answers, looks again every 20 seconds, and says in `Noe-Route` which one it was.
write_door() {
    local port=${NOE_AGENT_PORT:-8791} address inner doors=''
    if [[ $(grep -c . brain) == 1 ]] && ! grep -q '^https://' brain; then
        head -n 1 brain > door
        return 0
    fi
    if [[ ! -x $root/caddy ]]; then
        if [[ -n ${NOE_CADDY:-} ]]; then ln -sfn "$NOE_CADDY" "$root/caddy"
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
            printf 'http://127.0.0.1:%s {\n    bind 127.0.0.1\n    reverse_proxy %s {\n        header_up Host %s\n        header_down Noe-Route %s\n        flush_interval -1\n        transport http {\n            dial_timeout 5s\n        }\n    }\n}\n' "$inner" "$address" "${address#*://}" "$address"
        done < brain
        printf 'http://127.0.0.1:%s {\n    bind 127.0.0.1\n    reverse_proxy%s {\n        lb_policy first\n        lb_try_duration 6s\n        health_uri /_noe/livez\n        health_interval 20s\n        health_timeout 5s\n        fail_duration 20s\n        unhealthy_status 502 503 504\n        flush_interval -1\n    }\n}\n' "$port" "$doors"
    } > Caddyfile
    echo "http://127.0.0.1:$port" > door
}

run_agent() {
    cd "$root"
    export NOE_UPDATE_FILE="$root/update" NOE_SERVICE_HOME="$root"
    # The agent writes the addresses here when somebody changes them in Noe.
    export NOE_ROUTES_FILE="$root/brain"
    export NOE_SERVICE_MODE=external
    if $offline; then export NOE_SERVICE_MODE=offline
    elif [[ -n ${INVOCATION_ID:-} && -f $unit ]]; then export NOE_SERVICE_MODE=systemd; fi
    if [[ $NOE_SERVICE_MODE != external ]]; then export NOE_PREPARE_RELEASES=1; fi
    write_door
    if [[ $(cat door) != "$(head -n 1 brain)" ]]; then
        "$root/caddy" run --config "$root/Caddyfile" --adapter caddyfile &
        proxy=$!
        trap 'kill "$proxy" 2>/dev/null || true' EXIT
    fi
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
    export NOE_VERSION="$next"
    "$root/$next" run --brain "$(cat door)" --token-file "$root/token" --data "$root/data" &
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
            cp update-result problem
            wait "$child" || true
            export NOE_VERSION="$current"
            "$root/$current" run --brain "$(cat door)" --token-file "$root/token" --data "$root/data" &
            child=$!
            if $offline; then echo "$child" > service.pid; fi
        else
            activate "$next"
            echo 'Update installed.' > update-result
            rm -f -- "${root:?}/${current:?}" "$root/$current.sum" problem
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

# Without systemd and launchd this keeps the agent alive, for as long as the machine runs.
keep_running() {
    cd "$root"
    echo $$ > keeper.pid
    trap 'kill -TERM "$inner" 2>/dev/null || true; wait "$inner" || true; rm -f keeper.pid; exit 0' TERM INT
    while :; do
        "$root/service" --run >> agent.log 2>&1 &
        inner=$!
        wait "$inner" || true
        sleep 5
    done
}

# `keep` is for machines without either. `none` leaves it to somebody else, such as web/worker/boot.sh.
service_manager() {
    if $offline; then echo systemd
    elif [[ -n ${NOE_SERVICE:-} ]]; then echo "$NOE_SERVICE"
    elif [[ $platform == macos-* ]]; then echo launchd
    elif [[ -d /run/systemd/system ]]; then echo systemd
    else echo none; fi
}

stop_service() {
    case "$(service_manager)" in
        systemd) systemctl --user disable --now noe-agent.service 2>/dev/null || true ;;
        launchd) launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true ;;
        keep)
            [[ -f $root/keeper.pid ]] || return 0
            kill -TERM "$(cat "$root/keeper.pid")" 2>/dev/null || true
            for _ in {1..80}; do [[ -f $root/keeper.pid ]] || break; sleep 0.1; done ;;
    esac
}

start_service() {
    case "$(service_manager)" in
        systemd) install_unit ;;
        launchd)
            mkdir -p "$(dirname "$plist")"
            local home_xml root_xml
            home_xml=$(printf '%s' "$HOME" | sed 's/\&/\&amp;/g;s/</\&lt;/g;s/>/\&gt;/g')
            root_xml=$(printf '%s' "$root" | sed 's/\&/\&amp;/g;s/</\&lt;/g;s/>/\&gt;/g')
            cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>Label</key><string>$label</string>
    <key>ProgramArguments</key><array><string>/bin/bash</string><string>$root_xml/service</string><string>--run</string></array>
    <key>EnvironmentVariables</key><dict>
        <key>HOME</key><string>$home_xml</string>
        <key>NOE_AGENT_HOME</key><string>$root_xml</string>
        <key>NOE_LAUNCHD_INSTANCE</key><string>${NOE_LAUNCHD_INSTANCE:-}</string>
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>StandardOutPath</key><string>$root_xml/agent.log</string>
    <key>StandardErrorPath</key><string>$root_xml/agent.log</string>
</dict></plist>
PLIST
            launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
            launchctl bootstrap "gui/$(id -u)" "$plist" ;;
        keep)
            stop_service
            NOE_SERVICE=keep nohup "$root/service" --keep </dev/null >/dev/null 2>&1 & ;;
    esac
}

forget_request() { rm -f -- "${root:?}/join" "${root:?}/join.code" "${root:?}/token.asked"; }

# Asks to join: the machine makes its own token and sends only its SHA-256, so nobody who sees the request can use it.
ask_to_join() {
    local who=$1 hash id state answer
    id=$(cat "$root/join" 2>/dev/null || true)
    if [[ -z $id ]]; then
        head -c 32 /dev/urandom | sha256 | awk '{ print "noe_" $1 }' > "$root/token.asked"
        hash=$(tr -d '\n' < "$root/token.asked" | sha256 | awk '{ print $1 }')
        answer=$(curl -q -fsS --max-time 30 --data-urlencode "for=$who" --data-urlencode "token=$hash" --data-urlencode "name=$(hostname -s 2>/dev/null || uname -n)" \
            --data-urlencode "system=$(uname -sm)" "$brain/join/ask") || { say 'Noe did not take the request.'; return 1; }
        id=${answer%% *}
        [[ $id =~ ^jo_[a-z0-9_]+$ ]] || { say "$answer"; return 1; }
        printf '%s\n' "$id" > "$root/join"
        printf '%s\n' "${answer#* }" > "$root/join.code"
    fi
    say "This machine asks to join $brain."
    say "Open Noe, go to Settings, Servers, and compare this code: $(cat "$root/join.code")"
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
    if [[ -e $unit ]] && ! grep -Fxq 'ExecStart="'"$root"'/service" --run' "$unit" && ! grep -Fxq 'ExecStart=%h/.local/share/noe-agent/service --run' "$unit"; then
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
case ${1:-} in
    --run) run_agent; exit 0 ;;
    --keep) keep_running; exit 0 ;;
    --status)
        if [[ -f $root/join ]]; then
            state=$(curl -q -fsS --max-time 30 "$(head -n 1 "$root/brain")/join/$(cat "$root/join")" 2>/dev/null || echo 'Noe does not answer')
            echo "This machine asks to join $(head -n 1 "$root/brain") with the code $(cat "$root/join.code"): $state"
        elif [[ -f $root/token ]]; then
            echo "Installed for $(head -n 1 "$root/brain"), version $(cut -c 1-12 "$root/current"), started by $(service_manager)."
        else echo 'No agent is installed here.'; fi
        exit 0 ;;
    --cancel)
        [[ -f $root/join ]] || { echo 'Nothing is asked.'; exit 0; }
        curl -q -fsS --max-time 30 -X POST "$(head -n 1 "$root/brain")/join/$(cat "$root/join")/cancel" >/dev/null || true
        forget_request
        echo 'The request is taken back.'
        exit 0 ;;
    --restart)
        stop_service
        start_service
        exit 0 ;;
    --remove)
        # Remove only the public key that Noe added on this machine. A key already there belongs to its owner.
        keys="$HOME/.ssh/authorized_keys"
        if [[ -s $root/repair.pub && -f $keys && ! -L $keys ]]; then
            tmp=$(mktemp "$keys.XXXXXX")
            awk 'NR==FNR { added[$0]=1; next } !($0 in added)' "$root/repair.pub" "$keys" > "$tmp"
            mv "$tmp" "$keys"
            rm -f -- "${root:?}/repair.pub"
        fi
        rm -f -- "${root:?}/token"
        case "$(service_manager)" in
            systemd) remove_service remove ;;
            launchd) stop_service; rm -f -- "${plist:?}" ;;
            keep) stop_service ;;
        esac
        echo "The agent is stopped. Its data is still in $root/data."
        exit 0 ;;
esac

brain='' token='' token_file='' version=${NOE_AGENT_VERSION:-} program='' who=''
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
        *) say 'Use --brain URL (--token TOKEN | --token-file PATH | --for EMAIL) [--route URL]... [--version SHA] [--program FILE].'; exit 1 ;;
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
# A script that comes through a pipe has no file of its own, so it is fetched again from the same Noe.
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
# Over SSH the standard input is a socket, which cannot be opened by name.
elif [[ -n $token_file ]]; then cat "$token_file" > "$root/token.new"
else cat > "$root/token.new"; fi
[[ -s $root/token.new ]] || { say 'Missing token.'; exit 1; }
if [[ ! -x $root/caddy ]] && { grep -q '^https://' "$root/brain" || (( ${#more[@]} )); }; then
    # A machine that has it already does not need another one.
    if [[ -n ${NOE_CADDY:-} ]]; then ln -sfn "$NOE_CADDY" "$root/caddy"; else download_caddy; fi
fi
if [[ -n $program ]]; then
    # Somebody brought the agent along, for example over SSH.
    version=${version:-local}
    [[ $version == local || $version =~ ^[a-f0-9]{64}$ ]] || exit 1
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
