#!/bin/sh
# Starts Noe in the noe-brain container.
#
# A rollout that changes only the application does not replace the container. The deployer on alpha
# unpacks it to /opt/noe/releases/<commit>, points `current` at it and restarts the container.
# Without such a release, the application of the image runs.
set -e
app=$(readlink -e /opt/noe/releases/current) || app=/app
if [ -r "$app/build-version" ]; then
    NOE_BUILD_VERSION=$(cat "$app/build-version")
    export NOE_BUILD_VERSION
fi
export PATH="$app:$PATH"
if [ -r /secrets/noe-brain.env ]; then
    set -a
    # shellcheck source=/dev/null
    . /secrets/noe-brain.env
    set +a
fi
cd "$app"
exec "$app/noe" up --bind 0.0.0.0 --port 8080 --data-dir /data "$@"
