#!/bin/bash
# Runs the agent on a machine at Agent 37, which has no systemd. The brain writes `~/.noe/start` through their API, with
# these lines: its address, the version of the agent, the token of this machine, and a token for Git or nothing. Until
# then this waits. A new file replaces the old token.
set -u
umask 077
root="$HOME/.local/share/noe-agent"
mkdir -p "$HOME/.noe" "$root"
ln -sfn /opt/noe/caddy "$root/caddy"
say() { echo "$(date '+%F %T') $*"; }

fetch_script() {
    curl -q --proto '=https' -fsSL --max-time 60 --retry 2 "https://github.com/MarioGK/Noe/releases/$1/agent.sh" -o "$HOME/.noe/agent.sh"
}

# The file goes only when everything worked.
install_agent() {
    local brain='' version='' token='' git='' args=()
    { read -r brain; read -r version; read -r token; read -r git; } < "$HOME/.noe/start"
    [[ $brain =~ ^https://[a-zA-Z0-9.-]+$ && -n $token ]] || { say 'The start file cannot be used'; return 1; }
    # A version is published some minutes after the brain runs it. The newest one comes until then, and the brain asks it
    # to update when it is idle.
    if [[ $version =~ ^[a-f0-9]{64}$ ]] && fetch_script "download/agent-$version"; then
        args=(--version "$version")
    else
        fetch_script latest/download || { say 'The agent cannot be downloaded'; return 1; }
    fi
    if [[ -n $git ]]; then
        git config --global credential.helper store
        printf 'https://x-access-token:%s@github.com\n' "$git" > "$HOME/.git-credentials"
    fi
    rm -f "$root/current"
    # The last step of an older agent.sh needs systemd. What counts is that the agent is in place.
    printf '%s\n' "$token" | bash "$HOME/.noe/agent.sh" --brain "$brain" "${args[@]}"
    [[ -s $root/current && -x $root/service ]] || { say 'The agent was not installed'; return 1; }
    rm -f "$HOME/.noe/start"
}

child=''
end_child() { [[ -n $child ]] && { kill -TERM "$child" 2>/dev/null; wait "$child"; child=''; }; }
trap 'end_child; exit 0' TERM INT
while :; do
    if [[ -s $HOME/.noe/start ]]; then
        end_child
        install_agent || { sleep 5; continue; }
    fi
    # After a sleep the old connections are dead. The brain asks for new ones with this file while no turn runs. The
    # agent would first try to send its last events, and its journal keeps them anyway.
    if [[ -e $HOME/.noe/again ]]; then
        rm -f "$HOME/.noe/again"
        [[ -n $child ]] && { pkill -KILL -P "$child"; kill -KILL "$child" 2>/dev/null; wait "$child" 2>/dev/null; child=''; }
    fi
    if [[ -s $root/current ]] && ! { [[ -n $child ]] && kill -0 "$child" 2>/dev/null; }; then
        say 'Starting the agent'
        bash "$root/service" --run &
        child=$!
    fi
    sleep 0.5
done
