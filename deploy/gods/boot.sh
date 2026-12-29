#!/bin/bash
# Starts as root: the door for Ichor (SSH), the way to the models, and T3 Code as the user `god`. Each one starts again when it ends.
set -u
umask 077
# The network of Apple's `container` passes joined packets on unsplit, and Cloudflare resets a connection that sends more than 1400 bytes
# at once. So Linux splits them itself. And 8 MB read for each small piece of a file emptied the memory for files again and again.
# Only these lines may change the network card: everything after them runs without that right.
if [ "${1:-}" != tuned ]; then
    ethtool -K eth0 tso off || echo "Packets may be too large: tso stays on." >&2
    for q in /sys/block/vd*/queue/read_ahead_kb; do echo 256 > "$q"; done
    exec setpriv --bounding-set -net_admin --inh-caps -net_admin "$0" tuned
fi
. /etc/profile.d/ichor-gods.sh
chmod 700 /root
mkdir -p /data/ssh /data/home/.ichor /data/home/.claude /data/home/.codex /data/home/.config/opencode /run/sshd
chmod 755 /data /run/sshd
[ -s /data/ssh/host_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -C ichor-gods -f /data/ssh/host_ed25519
install -m 644 /root/keys/ichor.pub /etc/ssh/ichor.pub
# Ichor sees by this file that Git here has no login of its own, and gives it one that is worth something only at Ichor.
# In it stands the nearest address of Ichor.
printf %s "${ICHOR_NEAR:-}" > /data/home/.ichor/wants-git
[ -s /data/home/.claude.json ] || echo '{"hasCompletedOnboarding":true}' > /data/home/.claude.json
[ "$(stat -c %U /data/home/.t3 2>/dev/null)" = god ] || chown -R god:god /data/home
chown god:god /data/home /data/home/.ichor /data/home/.ichor/wants-git /data/home/.claude /data/home/.codex /data/home/.claude.json /data/home/.config /data/home/.config/opencode
as_god() { setpriv --reuid=god --regid=god --init-groups env HOME=/data/home USER=god LOGNAME=god SHELL=/bin/bash "$@"; }
keep() {
    local name=$1 began; shift
    while :; do
        began=$SECONDS
        "$@"
        echo "$(date '+%F %T') $name ended with $?, it starts again"
        [ $((SECONDS - began)) -ge 10 ] && sleep 1 || sleep 3
    done
}
trap 'trap - TERM INT; kill -TERM 0; sleep 3; exit 0' TERM INT
keep "The door" /usr/sbin/sshd -D -e &
keep "The way to the models" bun /app/models.ts &
# Go Flash for OpenCode. Gemini is the internal transport for Antigravity on beta.
offer() {
    for _ in $(seq 60); do curl -fs -m 5 -o /tmp/models.json http://127.0.0.1:8317/v1/models && break; sleep 1; done
    [ -s /tmp/models.json ] || return
    jq '{provider:{cliproxy:{npm:"@ai-sdk/openai",name:"CLI proxy",options:{baseURL:"http://127.0.0.1:8317/v1",apiKey:"{env:ICHOR_MODEL_KEY}"},models:([.data[].id|select(. == "opencode-go/deepseek-v4.1-flash" or startswith("gemini-"))|{(.):{}}]|add // {})}}}' /tmp/models.json > /tmp/opencode.json &&
        install -o god -g god -m 600 /tmp/opencode.json /data/home/.config/opencode/opencode.json
}
offer &
# Codex asks the same way for its models.
printf 'model_provider = "ichor"\n[model_providers.ichor]\nname = "Ichor"\nbase_url = "http://127.0.0.1:8317/v1"\nenv_key = "ICHOR_MODEL_KEY"\nwire_api = "responses"\n' > /data/home/.codex/config.toml
chown god:god /data/home/.codex/config.toml
# T3 Code has OpenCode switched off until somebody switches it on. Everything else in its settings stays.
set=/data/home/.t3/userdata/settings.json
as_god mkdir -p "${set%/*}"
{ jq -e . "$set" 2>/dev/null || echo '{}'; } | jq '.providerInstances.opencode = ((.providerInstances.opencode // {}) + {driver:"opencode",enabled:true})' > /tmp/settings.json && [ -s /tmp/settings.json ] && install -o god -g god -m 600 /tmp/settings.json "$set"
cd /data/home
keep "T3 Code" as_god t3 serve --host 127.0.0.1 --port 3773 --no-browser &
wait
