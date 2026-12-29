#!/bin/bash
# On beta: `switch.sh new` puts this Ichor at the address of the Blood version, `switch.sh back` takes that back. Nothing is deleted:
# the containers of the old version are only stopped, and their data stays.
set -eu
export PATH=/usr/local/bin:$PATH
root=$HOME/ichor-app old="ichor-builder ichor-bots-terrascale ichor-bots-bryta ichor-bots-ichor ichor-brain ichor-accounts"
set_to() { sed -i '' "s|^$1=.*|$1=$2|" "$root/settings"; }
healthy() { for _ in $(seq 60); do curl -fs -m 1 "http://10.10.10.106:$1/$2" >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }
case ${1:-} in
    new)
        touch "$root/is-live"
        for c in $old; do container stop -t 20 "$c" >/dev/null 2>&1 & done; wait
        set_to ICHOR_LISTEN 10.10.10.106:18410; set_to ICHOR_ORIGIN https://ichor.mariogk.com
        if "$root/deploy/up.sh" && healthy 18410 health; then echo "The new Ichor is live."; else echo "It does not answer. Going back." >&2; "$0" back; exit 1; fi ;;
    back)
        rm -f "$root/is-live"
        container stop -t 15 ichor-app >/dev/null 2>&1 || true
        for c in ichor-accounts ichor-brain; do container start "$c"; done
        for c in ichor-bots-terrascale ichor-bots-bryta ichor-bots-ichor ichor-builder; do container start "$c" & done; wait
        healthy 18410 _ichor/version && echo "The Blood version is live again." ;;
    boot)
        # After a start of the Mac HomeLab starts every container that wants it, so both versions. For ten minutes only one may stay.
        # Right after a start the service or the address can still be missing, so a failed try is not the end.
        for _ in $(seq 120); do
            [ -e "$root/is-live" ] || exit 0
            list=" $(container ls 2>/dev/null | awk '{printf "%s ", $1}')"
            for c in $old noe-builder noe-brain noe-bots noe-accounts; do case "$list" in *" $c "*) container stop -t 10 "$c" || true ;; esac; done
            case "$list" in *" ichor-app "*) ;; *) container start ichor-app || true ;; esac
            sleep 5
        done ;;
    *) echo "switch.sh new|back|boot" >&2; exit 2 ;;
esac
