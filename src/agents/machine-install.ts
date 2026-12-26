/** Generates the shell install script served by GET /agent/install. */
export function installScript(org: string): string {
  if (!/^https?:\/\/[A-Za-z0-9.:\[\]-]+$/.test(org)) throw new Error("Invalid Ichor origin.")
  return `#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "Ichor agent refuses to run as root (uid 0)." >&2
  exit 1
fi

ORIGIN='${org}'
case "$ORIGIN" in
  https://*|http://127.0.0.1|http://127.0.0.1:*|http://localhost|http://localhost:*|http://\\[::1\\]|http://\\[::1\\]:*) ;;
  *) echo "Refusing non-TLS Ichor origin: $ORIGIN" >&2; exit 1 ;;
esac

BUN="$(command -v bun || true)"
if [ -z "$BUN" ]; then
  echo "Bun is required on PATH to install the Ichor agent." >&2
  exit 1
fi
BUN="$("$BUN" -e 'console.log(process.execPath)')"

umask 077
DIR="$HOME/.ichor/agent"
mkdir -p "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"
chmod 700 "$DIR" "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"

TMP="$DIR/tmp/program.$$.ts"
HDR="$DIR/tmp/program.$$.hdr"
trap 'rm -f "$TMP" "$HDR"' EXIT

curl -fsS --max-redirs 0 -D "$HDR" -o "$TMP" "$ORIGIN/agent/program"
HDR_SHA="$(tr -d '\\r' < "$HDR" | awk 'tolower($1)=="x-ichor-sha256:" {print $2; exit}')"
SHA="$("$BUN" -e 'const d = await Bun.file(process.argv[1]).bytes(); console.log(new Bun.CryptoHasher("sha256").update(d).digest("hex"))' "$TMP")"
if [ -n "$HDR_SHA" ] && [ "$HDR_SHA" != "$SHA" ]; then
  echo "Downloaded Ichor agent hash did not match." >&2
  exit 1
fi
chmod 600 "$TMP"
mv -f "$TMP" "$DIR/versions/$SHA.ts"

ICHOR_ORIGIN="$ORIGIN" "$BUN" "$DIR/versions/$SHA.ts" join
unset ICHOR_CODE || true

REAL_HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
if [ -z "$REAL_HOME" ]; then
  REAL_HOME="$("$BUN" -e 'console.log(require("node:os").userInfo().homedir)' 2>/dev/null || true)"
fi

USE_SYSTEMD=0
if [ "\${ICHOR_AGENT_NO_SERVICE:-}" != "1" ] && [ -n "$REAL_HOME" ] && [ "$HOME" = "$REAL_HOME" ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    USE_SYSTEMD=1
  fi
fi

if [ "$USE_SYSTEMD" -eq 1 ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  UNIT="$UNIT_DIR/ichor-agent.service"
  cat > "$UNIT" <<EOF
[Unit]
Description=Ichor agent
After=network-online.target

[Service]
Type=simple
ExecStart=$BUN $DIR/versions/$SHA.ts keep
Restart=always
RestartSec=2
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet ichor-agent.service; then
    systemctl --user enable ichor-agent.service >/dev/null 2>&1 || true
  else
    systemctl --user enable --now ichor-agent.service >/dev/null 2>&1
  fi
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
else
  # After a fresh boot the pid in keep.pid can belong to another program, so its command line has to fit too.
  is_agent() {
    case "$1" in ''|*[!0-9]*) return 1 ;; esac
    kill -0 "$1" 2>/dev/null || return 1
    local line
    line="$( { tr '\\0' ' ' < "/proc/$1/cmdline"; } 2>/dev/null || ps -ww -p "$1" -o args= 2>/dev/null || true)"
    case "$line" in *"$DIR/versions/"*".ts keep"*) return 0 ;; esac
    return 1
  }
  ALIVE=0
  if [ -f "$DIR/keep.pid" ]; then
    PID="$(cat "$DIR/keep.pid" 2>/dev/null || true)"
    if is_agent "$PID"; then
      ALIVE=1
    fi
  fi
  if [ "$ALIVE" -eq 0 ]; then
    rm -f "$DIR/keep.pid"
    if command -v setsid >/dev/null 2>&1; then
      nohup setsid "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    else
      nohup "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    fi
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      [ -f "$DIR/keep.pid" ] && is_agent "$(cat "$DIR/keep.pid" 2>/dev/null || true)" && break
      sleep 0.1
    done
  fi
fi
`
}
