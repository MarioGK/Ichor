#!/usr/bin/env bash
set -euo pipefail
SLOT="${1:-1}"
export NOE_SLOT="$SLOT"
export NOE_TEST_PORT_BASE="$((20000 + SLOT * 100))"
export NOE_HOME="${NOE_HOME:-$(mktemp -d -t noe-home-s"${SLOT}"-XXXXXX)}"
export NUGET_PACKAGES="${NUGET_PACKAGES:-$HOME/.nuget/packages}"
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
echo "NOE_SLOT=$NOE_SLOT NOE_TEST_PORT_BASE=$NOE_TEST_PORT_BASE NOE_HOME=$NOE_HOME"
