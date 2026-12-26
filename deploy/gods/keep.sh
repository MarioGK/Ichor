#!/bin/bash
# Keeps the home of the Gods running on beta, beside Ichor: cron runs it each minute. After a power cut the Mac starts it by its label,
# and this one repairs it when that was too early. Inside, T3 Code and the rest start again by themselves (boot.sh).
# A file ~/ichor-app/gods-stopped says that it should stay away. Then the Gods work on the other servers.
export PATH=/usr/local/bin:/usr/bin:/bin
root=$HOME/ichor-app log=$HOME/ichor-app/gods-keep.log mark=$HOME/ichor-app/.gods-away
[ -e "$root/gods-stopped" ] && exit 0
state=$(container ls -a 2>/dev/null | awk '$1=="ichor-gods"{for(i=1;i<=NF;i++) if($i=="running"||$i=="stopped") print $i}')
if [ "$state" = running ]; then rm -f "$mark"; exit 0; fi
# Away twice in a row: `up.sh` replaces it within seconds, and must not be disturbed.
if [ ! -e "$mark" ]; then touch "$mark"; exit 0; fi
[ -n "$state" ] || container system start >/dev/null 2>&1
echo "$(date '+%F %T') The home of the Gods was away (${state:-container service off}), starting it: $(container start ichor-gods 2>&1 | tail -1)" >> "$log"
tail -200 "$log" > "$log.t" && mv "$log.t" "$log"
exit 0
