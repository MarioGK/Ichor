/** Finds and reserves an eligible own workshop whose T3 Code runtime and matching CLI executable are reachable. */
import { hide } from "./secret.ts"
import { run, shopFits, takes, type Ran } from "./servers.ts"
import { ownShopCandidate, releaseWait, shopOpen, takeOwnShop, type Shop } from "./shop.ts"
import { WAIT_SHOP } from "./status.ts"
import { all, get } from "./store.ts"
import type { Project, Server } from "./types.ts"

/** Distinct exit code (EX_UNAVAILABLE) returned by `agentRuntime` on infrastructure failure. */
export const AGENT_RUNTIME_EXIT = 69
/** Distinct stderr prefix emitted by `agentRuntime` on infrastructure failure. */
export const AGENT_RUNTIME_PREFIX = "ICHOR_AGENT_RUNTIME_UNAVAILABLE:"

const PROBE_TIMEOUT_MS = 20_000
const STALE_LOAD_MS = 60_000

const PY_PARSE_RUNTIME = `import json, os, re, sys
try:
  with open(os.environ["ICHOR_RT_FILE"], "r", encoding="utf-8") as f:
    d = json.load(f)
except Exception:
  sys.exit(2)
if not isinstance(d, dict):
  sys.exit(2)
v = d.get("serverVersion")
if not isinstance(v, str) or ".." in v or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,127}", v):
  sys.exit(3)
p = d.get("port")
if p is None:
  ps = ""
elif isinstance(p, bool) or not isinstance(p, int) or p < 1 or p > 65535:
  sys.exit(4)
else:
  ps = str(p)
h = d.get("host")
if h is None or h == "":
  hs = ""
elif not isinstance(h, str) or not re.fullmatch(r"[A-Za-z0-9.:-]+", h):
  sys.exit(4)
else:
  hs = h
o = d.get("origin")
os_ = ""
if isinstance(o, str):
  m = re.match(r"^(https?://(?:\\[[0-9A-Fa-f:]+\\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?)(?:/|$)", o)
  if m:
    os_ = m.group(1)
sys.stdout.write(v + "\\n" + hs + "\\n" + ps + "\\n" + os_ + "\\n")`

const JS_PARSE_RUNTIME = `const fs = require("fs");
let d;
try { d = JSON.parse(fs.readFileSync(process.env.ICHOR_RT_FILE, "utf8")); } catch { process.exit(2); }
if (!d || typeof d !== "object" || Array.isArray(d)) process.exit(2);
const v = d.serverVersion;
if (typeof v !== "string" || v.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(v)) process.exit(3);
const p = d.port;
let ps = "";
if (p !== undefined && p !== null) {
  if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535) process.exit(4);
  ps = String(p);
}
const h = d.host;
let hs = "";
if (h !== undefined && h !== null && h !== "") {
  if (typeof h !== "string" || !/^[A-Za-z0-9.:-]+$/.test(h)) process.exit(4);
  hs = h;
}
let os = "";
if (typeof d.origin === "string") {
  const m = /^(https?:\\/\\/(?:\\[[0-9A-Fa-f:]+\\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?)(?:\\/|$)/.exec(d.origin);
  if (m) os = m[1];
}
process.stdout.write(v + "\\n" + hs + "\\n" + ps + "\\n" + os + "\\n");`

const PY_PARSE_MCP = `import json, os, re, sys
raw = os.environ.get("ICHOR_RT_MCP", "").strip()
obj = None
try:
  obj = json.loads(raw)
except Exception:
  idx = raw.rfind("\\n{")
  if idx >= 0:
    try:
      obj = json.loads(raw[idx + 1:])
    except Exception:
      obj = None
if not isinstance(obj, dict) or not isinstance(obj.get("url"), str):
  sys.exit(1)
m = re.match(r"^(https?://(?:\\[[0-9A-Fa-f:]+\\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?)(?:/|$)", obj["url"])
if not m:
  sys.exit(1)
sys.stdout.write(m.group(1) + "\\n")`

const JS_PARSE_MCP = `const raw = (process.env.ICHOR_RT_MCP || "").trim();
let obj = null;
try { obj = JSON.parse(raw); } catch {
  const idx = raw.lastIndexOf("\\n{");
  if (idx >= 0) { try { obj = JSON.parse(raw.slice(idx + 1)); } catch {} }
}
if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.url !== "string") process.exit(1);
const m = /^(https?:\\/\\/(?:\\[[0-9A-Fa-f:]+\\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?)(?:\\/|$)/.exec(obj.url);
if (!m) process.exit(1);
process.stdout.write(m[1] + "\\n");`

const PY_HEAD = `import os, sys, urllib.error, urllib.request
req = urllib.request.Request(os.environ["ICHOR_RT_URL"], method="HEAD")
try:
  with urllib.request.urlopen(req, timeout=5) as r:
    sys.stdout.write(str(r.status))
except urllib.error.HTTPError as e:
  sys.stdout.write(str(e.code))
except Exception:
  sys.stdout.write("000")`

const JS_HEAD = `fetch(process.env.ICHOR_RT_URL, { method: "HEAD", signal: AbortSignal.timeout(5000) })
  .then(r => process.stdout.write(String(r.status)))
  .catch(() => process.stdout.write("000"));`

/**
 * Reusable Bash fragment that resolves explicit `T3CODE_HOME` or the host's original `$HOME/.t3` before isolation,
 * validates `userdata/server-runtime.json`, prefers the running version's `t3` binary (accepting a `PATH` fallback
 * only when verified compatible), establishes runtime reachability via a bounded read-only request without starting
 * agents or printing credentials, and exports `T3CODE_HOME` and `T3` as absolute paths.
 * On infrastructure failure it prints `ICHOR_AGENT_RUNTIME_UNAVAILABLE: ...` to stderr and returns/exits with code 69.
 */
export const agentRuntime: string = `_ichor_rt_fail() {
  printf '%s %s\\n' '${AGENT_RUNTIME_PREFIX}' "$1" >&2
  return ${AGENT_RUNTIME_EXIT}
}

_ichor_rt_find_bin() {
  local name="$1" p=""
  p=$(type -P "$name" 2>/dev/null || true)
  if [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ]; then
    printf '%s\\n' "$p"
    return 0
  fi
  for p in "/run/current-system/sw/bin/$name" "/usr/local/bin/$name" "/usr/bin/$name" "/bin/$name"; do
    if [ -f "$p" ] && [ -x "$p" ]; then
      printf '%s\\n' "$p"
      return 0
    fi
  done
  return 1
}

_ichor_rt_timeout() {
  local secs="$1" tbin=""
  shift
  tbin=$(_ichor_rt_find_bin timeout) || tbin=""
  if [ -n "$tbin" ]; then
    "$tbin" -k 2 "$secs" "$@"
  else
    "$@"
  fi
}

_ichor_rt_abs_file() {
  local p="$1" dir="" base=""
  [ -n "$p" ] || return 1
  case "$p" in
    /*) ;;
    *) p="\${PWD:-.}/$p" ;;
  esac
  [ -f "$p" ] && [ -x "$p" ] || return 1
  dir="\${p%/*}"
  base="\${p##*/}"
  [ -n "$dir" ] || dir="/"
  [ -n "$base" ] && [ "$base" != "." ] && [ "$base" != ".." ] || return 1
  dir=$(cd -P -- "$dir" 2>/dev/null && pwd -P) || return 1
  case "$dir" in
    /) printf '/%s\\n' "$base" ;;
    /*) printf '%s/%s\\n' "$dir" "$base" ;;
    *) return 1 ;;
  esac
}

_ichor_rt_ver_match() {
  local raw="$1" want="$2" line="" got="" cr=$'\\r'
  case "$want" in v[0-9]*) want="\${want#v}" ;; esac
  [ -n "$want" ] || return 1
  while IFS= read -r line; do
    line="\${line%"$cr"}"
    line="\${line#"\${line%%[![:space:]]*}"}"
    line="\${line%"\${line##*[![:space:]]}"}"
    if [ -n "$line" ]; then
      got="$line"
      break
    fi
  done <<< "$raw"
  [ -n "$got" ] || return 1
  case "$got" in
    t3[[:space:]]*)
      got="\${got#t3}"
      got="\${got#"\${got%%[![:space:]]*}"}"
      ;;
  esac
  case "$got" in v[0-9]*) got="\${got#v}" ;; esac
  [ -n "$got" ] && [ "$got" = "$want" ]
}

_ichor_rt_parse_json() {
  local file="$1" js=""
  if [ -n "$rt_python" ]; then
    ICHOR_RT_FILE="$file" "$rt_python" -I -c '${PY_PARSE_RUNTIME}' </dev/null 2>/dev/null
    return $?
  fi
  if js=$(_ichor_rt_find_bin bun) || js=$(_ichor_rt_find_bin node); then
    ICHOR_RT_FILE="$file" "$js" -e '${JS_PARSE_RUNTIME}' </dev/null 2>/dev/null
    return $?
  fi
  return 5
}

_ichor_rt_parse_mcp() {
  local raw="$1" js=""
  if [ -n "$rt_python" ]; then
    ICHOR_RT_MCP="$raw" "$rt_python" -I -c '${PY_PARSE_MCP}' </dev/null 2>/dev/null
    return $?
  fi
  if js=$(_ichor_rt_find_bin bun) || js=$(_ichor_rt_find_bin node); then
    ICHOR_RT_MCP="$raw" "$js" -e '${JS_PARSE_MCP}' </dev/null 2>/dev/null
    return $?
  fi
  return 1
}

_ichor_rt_http_head() {
  local url="$1" cbin="" js=""
  if cbin=$(_ichor_rt_find_bin curl); then
    _ichor_rt_timeout 6 "$cbin" -s -g -I -m 5 --connect-timeout 3 -o /dev/null -w '%{http_code}' "$url" </dev/null 2>/dev/null || true
    return 0
  fi
  if [ -n "$rt_python" ]; then
    _ichor_rt_timeout 6 env ICHOR_RT_URL="$url" "$rt_python" -I -c '${PY_HEAD}' </dev/null 2>/dev/null || true
    return 0
  fi
  if js=$(_ichor_rt_find_bin bun) || js=$(_ichor_rt_find_bin node); then
    _ichor_rt_timeout 6 env ICHOR_RT_URL="$url" "$js" -e '${JS_HEAD}' </dev/null 2>/dev/null || true
    return 0
  fi
  printf '000'
}

_ichor_rt_main() {
  # With an isolated HOME, a python3 version manager can exist without an interpreter.
  local rt_python=""
  rt_python=$(_ichor_rt_find_bin python3) && _ichor_rt_timeout 5 "$rt_python" -I -c "import json" </dev/null >/dev/null 2>&1 || rt_python=""
  local raw_home="" base_home="" t3_home="" rt_file=""
  local rt_parsed="" rt_rc=0 rt_ver="" rt_host="" rt_port="" rt_origin=""
  local pref="" pref_abs="" t3_bin="" mcp_out="" mcp_origin=""
  local v_out="" v_rc=0 fb="" fb_abs="" seen_bins="" nl=$'\\n'
  local saw_incompatible=0 saw_cli_fail=0
  local host_part="" probe_url="" http_code=""

  if [ -n "\${T3CODE_HOME:-}" ]; then
    raw_home="$T3CODE_HOME"
  else
    base_home="\${HOME:-}"
    if [ -z "$base_home" ]; then
      base_home=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)
    fi
    [ -n "$base_home" ] || { _ichor_rt_fail "T3 Code runtime directory not found."; return ${AGENT_RUNTIME_EXIT}; }
    raw_home="$base_home/.t3"
  fi

  case "$raw_home" in
    "~"/*)
      [ -n "\${HOME:-}" ] || { _ichor_rt_fail "T3 Code runtime directory not found."; return ${AGENT_RUNTIME_EXIT}; }
      raw_home="$HOME/\${raw_home#"~/"}"
      ;;
    "~")
      [ -n "\${HOME:-}" ] || { _ichor_rt_fail "T3 Code runtime directory not found."; return ${AGENT_RUNTIME_EXIT}; }
      raw_home="$HOME"
      ;;
    /*) ;;
    *) raw_home="\${PWD:-.}/$raw_home" ;;
  esac

  [ -d "$raw_home" ] || { _ichor_rt_fail "T3 Code runtime directory not found."; return ${AGENT_RUNTIME_EXIT}; }
  t3_home=$(cd -P -- "$raw_home" 2>/dev/null && pwd -P) || { _ichor_rt_fail "T3 Code runtime directory not found."; return ${AGENT_RUNTIME_EXIT}; }
  case "$t3_home" in
    /*) ;;
    *) _ichor_rt_fail "T3 Code runtime directory is not an absolute path."; return ${AGENT_RUNTIME_EXIT} ;;
  esac

  rt_file="$t3_home/userdata/server-runtime.json"
  [ -f "$rt_file" ] && [ -r "$rt_file" ] || { _ichor_rt_fail "T3 Code runtime metadata not found."; return ${AGENT_RUNTIME_EXIT}; }

  rt_parsed=$(_ichor_rt_parse_json "$rt_file") || rt_rc=$?
  if [ "$rt_rc" -eq 3 ]; then
    _ichor_rt_fail "T3 Code runtime version is invalid."
    return ${AGENT_RUNTIME_EXIT}
  elif [ "$rt_rc" -eq 5 ]; then
    _ichor_rt_fail "No JSON parser available to inspect T3 Code runtime metadata."
    return ${AGENT_RUNTIME_EXIT}
  elif [ "$rt_rc" -ne 0 ]; then
    _ichor_rt_fail "T3 Code runtime metadata is unreadable or invalid."
    return ${AGENT_RUNTIME_EXIT}
  fi

  {
    IFS= read -r rt_ver || true
    IFS= read -r rt_host || true
    IFS= read -r rt_port || true
    IFS= read -r rt_origin || true
  } <<< "$rt_parsed"
  [ -n "$rt_ver" ] || { _ichor_rt_fail "T3 Code runtime version is invalid."; return ${AGENT_RUNTIME_EXIT}; }

  seen_bins="$nl"
  pref="$t3_home/runtime/versions/$rt_ver/t3"
  if [ -x "$pref" ]; then
    # Callers such as src/t3.ts unconditionally pick an executable version-dir binary when present,
    # so if it is invalid, incompatible, or broken we must reject this host rather than falling back to PATH.
    pref_abs=$(_ichor_rt_abs_file "$pref") || { _ichor_rt_fail "T3 Code executable path for version $rt_ver is invalid."; return ${AGENT_RUNTIME_EXIT}; }
    v_rc=0
    v_out=$(_ichor_rt_timeout 5 "$pref_abs" --version </dev/null 2>/dev/null) || v_rc=$?
    if [ "$v_rc" -ne 0 ]; then
      _ichor_rt_fail "T3 Code executable for version $rt_ver failed the read-only runtime check."
      return ${AGENT_RUNTIME_EXIT}
    elif ! _ichor_rt_ver_match "$v_out" "$rt_ver"; then
      _ichor_rt_fail "T3 Code executable for version $rt_ver is incompatible."
      return ${AGENT_RUNTIME_EXIT}
    elif mcp_out=$(_ichor_rt_timeout 5 env T3CODE_HOME="$t3_home" "$pref_abs" mcp url --json </dev/null 2>/dev/null) && mcp_origin=$(_ichor_rt_parse_mcp "$mcp_out"); then
      t3_bin="$pref_abs"
    else
      _ichor_rt_fail "T3 Code executable for version $rt_ver failed the read-only runtime check."
      return ${AGENT_RUNTIME_EXIT}
    fi
  else
    while IFS= read -r fb; do
      [ -n "$fb" ] || continue
      fb_abs=$(_ichor_rt_abs_file "$fb") || continue
      case "$seen_bins" in
        *"$nl$fb_abs$nl"*) continue ;;
      esac
      seen_bins="$seen_bins$fb_abs$nl"
      v_rc=0
      v_out=$(_ichor_rt_timeout 5 "$fb_abs" --version </dev/null 2>/dev/null) || v_rc=$?
      if [ "$v_rc" -ne 0 ] || ! _ichor_rt_ver_match "$v_out" "$rt_ver"; then
        saw_incompatible=1
        continue
      fi
      if mcp_out=$(_ichor_rt_timeout 5 env T3CODE_HOME="$t3_home" "$fb_abs" mcp url --json </dev/null 2>/dev/null) && mcp_origin=$(_ichor_rt_parse_mcp "$mcp_out"); then
        t3_bin="$fb_abs"
        break
      else
        saw_cli_fail=1
      fi
    done < <(PATH="\${PATH:-}" type -aP t3 2>/dev/null || true)
  fi

  if [ -z "$t3_bin" ]; then
    if [ "$saw_incompatible" -ne 0 ]; then
      _ichor_rt_fail "No compatible T3 Code executable found for version $rt_ver."
    elif [ "$saw_cli_fail" -ne 0 ]; then
      _ichor_rt_fail "T3 Code executable failed the read-only runtime check."
    else
      _ichor_rt_fail "T3 Code executable not found for version $rt_ver."
    fi
    return ${AGENT_RUNTIME_EXIT}
  fi

  case "$rt_host" in
    ""|"0.0.0.0"|"::"|"*") rt_host="127.0.0.1" ;;
  esac
  host_part="$rt_host"
  case "$host_part" in
    \\[*\\]) ;;
    *:*) host_part="[$host_part]" ;;
  esac

  if [ -n "$rt_port" ]; then
    probe_url="http://\${host_part}:\${rt_port}/"
  elif [ -n "$mcp_origin" ]; then
    probe_url="\${mcp_origin%/}/"
  elif [ -n "$rt_origin" ]; then
    probe_url="\${rt_origin%/}/"
  else
    probe_url="http://\${host_part}:3773/"
  fi

  http_code=$(_ichor_rt_http_head "$probe_url")
  case "$http_code" in
    [234][0-9][0-9]) ;;
    *) _ichor_rt_fail "T3 Code runtime is not reachable."; return ${AGENT_RUNTIME_EXIT} ;;
  esac

  T3CODE_HOME="$t3_home"
  T3="$t3_bin"
  export T3CODE_HOME T3
  return 0
}

_ichor_rt_rc=0
_ichor_rt_main </dev/null || _ichor_rt_rc=$?
unset -f _ichor_rt_fail _ichor_rt_find_bin _ichor_rt_timeout _ichor_rt_abs_file _ichor_rt_ver_match _ichor_rt_parse_json _ichor_rt_parse_mcp _ichor_rt_http_head _ichor_rt_main
if [ "$_ichor_rt_rc" -ne 0 ]; then
  return "$_ichor_rt_rc" 2>/dev/null || exit "$_ichor_rt_rc"
fi
unset _ichor_rt_rc
`

const PROBE_SCRIPT = `${agentRuntime}
printf '@agent-runtime-ok\\n'
`

function cleanReason(raw: string): string {
  const safe = hide(raw).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()
  if (!safe) return "T3 Code runtime probe failed."
  return safe.length > 120 ? `${safe.slice(0, 117).trimEnd()}...` : safe
}

function runtimeErrorFrom(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(AGENT_RUNTIME_PREFIX)
    if (idx >= 0) {
      const rest = line.slice(idx + AGENT_RUNTIME_PREFIX.length).trim()
      if (rest) return cleanReason(rest)
    }
  }
  return undefined
}

async function probeServer(s: Server): Promise<{ ok: true } | { ok: false; why: string }> {
  const r: Ran = await run(s, PROBE_SCRIPT, {}, "", PROBE_TIMEOUT_MS)
    .catch((e): Ran => ({ ok: false, out: "", err: e instanceof Error ? e.message : String(e) }))
  if (r.ok && /^@agent-runtime-ok$/m.test(r.out)) return { ok: true }
  const infra = runtimeErrorFrom(r.err) ?? runtimeErrorFrom(r.out)
  if (infra) return { ok: false, why: infra }
  return { ok: false, why: cleanReason(r.err || r.out || "T3 Code runtime probe did not succeed.") }
}

function eligibleOwn(p: Project, s: Server): boolean {
  return !s.rented && s.on && takes(p, s) && shopFits(s)
}

function formatFailures(failed: readonly { id: string; why: string }[]): string {
  const parts = failed.slice(0, 4).map(f => `${cleanReason(f.id)}: ${f.why}`)
  if (failed.length > 4) parts.push(`+${failed.length - 4} more`)
  const joined = parts.join("; ")
  return joined.length > 220 ? `${joined.slice(0, 217).trimEnd()}...` : joined
}

function noWorkshopWait(
  p: Project,
  skip: ReadonlySet<string>,
  failed: readonly { id: string; why: string }[],
): { wait: string; cause: "room" } {
  const ownMay = all("server").filter(s => !s.rented && s.on && takes(p, s))
  const remaining = ownMay.filter(s => !skip.has(s.id))
  const priority = releaseWait(remaining)
  if (priority) return priority
  const hasBusy = remaining.some(s => shopFits(s) && !shopOpen(s))
  const hasUnmeasured = remaining.some(s => !s.load || (s.load.online && Date.now() - s.load.at > STALE_LOAD_MS))

  if (failed.length) {
    const details = formatFailures(failed)
    if (hasBusy) return { wait: hide(`Waits for its turn on another own server (${details}).`), cause: "room" }
    if (hasUnmeasured) return { wait: hide(`The servers are being measured (${details}).`), cause: "room" }
    return { wait: hide(`No eligible own server has a usable T3 Code runtime (${details}).`), cause: "room" }
  }

  if (!ownMay.length) return { wait: "This project allows no own server that is on.", cause: "room" }
  if (hasBusy) return { wait: WAIT_SHOP, cause: "room" }
  if (hasUnmeasured) return { wait: "The servers are being measured.", cause: "room" }
  if (!ownMay.some(s => s.load?.online)) return { wait: "No own server answers.", cause: "room" }
  return { wait: "The own servers are short of memory or disk. It is tested as soon as some is free.", cause: "room" }
}

/**
 * Finds and reserves an eligible own workshop with a reachable T3 Code runtime and matching CLI executable.
 * Reuses a suitable held workshop. Otherwise probe before reserving, then recheck availability
 * in case another job took the server while the probe was running.
 */
export async function agentWorkshop(
  p: Project,
  what: string,
  held?: Server,
): Promise<Shop | { wait: string; cause: "room" }> {
  const skip = new Set<string>()
  const failed: { id: string; why: string }[] = []

  if (held) {
    const current = get("server", held.id) ?? held
    skip.add(current.id)
    if (eligibleOwn(p, current)) {
      const probe = await probeServer(current)
      if (probe.ok) return { server: current, leave: () => {} }
      failed.push({ id: current.id, why: probe.why })
    }
  }

  for (;;) {
    const candidate = ownShopCandidate(p, skip)
    if (!candidate) return noWorkshopWait(p, skip, failed)
    const probe = await probeServer(candidate)
    if (!probe.ok) {
      skip.add(candidate.id)
      failed.push({ id: candidate.id, why: probe.why })
      continue
    }
    const shop = takeOwnShop(p, what, skip, candidate.id)
    if (shop) return shop
  }
}
