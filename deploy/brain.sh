#!/bin/bash
# Runs the brain and Caddy. When /releases/current names another version, it starts that one and goes back if the new one
# does not answer. A brain that ends by itself is started again.
set -u
source /app/release.sh || exit 1
say() { echo "$(date '+%F %T') $*"; }
home=/run/noe
mkdir -p "$home" /dev/shm/noe /data
# The secrets come from a folder of the host. The brain gets its own copies in memory.
cp /secrets/* /dev/shm/noe/
chmod 500 /dev/shm/noe && chmod 400 /dev/shm/noe/* && chown -R noe:noe /dev/shm/noe
chown noe:noe /data
export HOME=/data NOE_DATA=/data NOE_PORT=8081 NOE_TERRASCALE_URL=http://127.0.0.1:8790 NOE_GITHUB_URL=http://127.0.0.1:8793 \
    NOE_TERRASCALE_KEY_FILE=/dev/shm/noe/terrascale NOE_OAUTH_FILE=/dev/shm/noe/oauth \
    NOE_AGE_KEY_FILE=/dev/shm/noe/age NOE_SERVERS_FILE=/dev/shm/noe/servers \
    NOE_ACCOUNTS_KEY_FILE=/dev/shm/noe/accounts NOE_PUSH_URL=http://127.0.0.1:8792 NOE_AGENT37_URL=http://127.0.0.1:8794 \
    NOE_SPEECH_FILE=/dev/shm/noe/speech
# Only Caddy knows this word, so nobody else can ask the brain for the keys of the accounts. Port 9 refuses.
NOE_DOOR=$(head -c 32 /dev/urandom | sha256sum | cut -d' ' -f1)
export NOE_DOOR NOE_ACCOUNTS=${NOE_ACCOUNTS:-}
export NOE_ACCOUNTS_AT=${NOE_ACCOUNTS:-127.0.0.1:9}

# `https://*.apps.example.com` gives every port of a thread a host name. Caddy needs only the name.
NOE_PORTS=${NOE_PORTS:-}
NOE_PORTS_HOST=${NOE_PORTS#*://}
NOE_PORTS_HOST=${NOE_PORTS_HOST%%[:/]*}
export NOE_PORTS NOE_PORTS_PORT=8083 NOE_PORTS_HOST=${NOE_PORTS_HOST:-ports.invalid}

pid=''
start() {
    if [ ! -x "$home/$1/noe-brain" ]; then
        mkdir -p "$home/$1" && cp -R "/releases/$1/noe-brain" "/releases/$1/web" "$home/$1/" || return 1
        chmod -R a+rX "$home/$1"
    fi
    NOE_VERSION=$1 NOE_WEB=$home/$1/web setpriv --reuid=noe --regid=noe --clear-groups "$home/$1/noe-brain" &
    pid=$!
    for _ in $(seq 150); do
        kill -0 "$pid" 2>/dev/null || return 1
        curl -s -m 1 http://127.0.0.1:8081/_noe/version | grep -q "$1" && return 0
        sleep 0.2
    done
    return 1
}
end() {
    [ -n "$pid" ] || return 0
    kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    pid=''
}
trap 'end; kill "$proxy" 2>/dev/null; exit 0' TERM INT

caddy run --config /app/Caddyfile &
proxy=$!
# The brain reads its data through Caddy when it starts.
until curl -s -m 5 -o /dev/null http://127.0.0.1:8790/; do kill -0 "$proxy" 2>/dev/null || exit 1; sleep 0.2; done
runs=''
refused=''
while :; do
    kill -0 "$proxy" 2>/dev/null || { say 'Caddy ended'; end; exit 1; }
    want=$(noe_release /releases /data) || want=$runs
    if [ -n "$want" ] && [ "$want" != "$runs" ] && [ "$want" != "$refused" ]; then
        # The copy is made first, so that the pause is only the restart.
        [ -d "$home/$want" ] || { mkdir -p "$home/$want" && cp -R "/releases/$want/noe-brain" "/releases/$want/web" "$home/$want/" && chmod -R a+rX "$home/$want"; }
        end
        if start "$want"; then
            say "runs $want"
            [ -n "$runs" ] && rm -rf -- "${home:?}/$runs"
            runs=$want
        else
            say "REFUSED $want: it did not start"
            end
            rm -rf -- "${home:?}/$want"
            # Without an older version the reason can be outside, such as TerraScale, so it tries again.
            if [ -n "$runs" ]; then
                refused=$want
                start "$runs" || say "The old version $runs does not start either"
            else
                sleep 3
            fi
        fi
    elif [ -n "$runs" ] && ! kill -0 "$pid" 2>/dev/null; then
        say 'The brain ended. Starting it again.'
        sleep 1
        start "$runs" || end
    fi
    sleep 1
done
