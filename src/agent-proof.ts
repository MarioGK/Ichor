/** Only Ichor's standalone question probe may borrow the workshop's T3 runtime. */
import { agentRuntime } from "./agent-workshop.ts"
import { repoOf } from "./github.ts"
import { hide } from "./secret.ts"
import type { Project } from "./types.ts"

const PY_EXTRACT_T3_ERR = `import json, os, sys
try:
  raw = open(os.environ["ICHOR_ERR_OUT"], "r", encoding="utf-8", errors="replace").read(262144).strip()
  i = raw.find("{")
  d = json.loads(raw[i:]) if i >= 0 else None
except Exception:
  d = None
if isinstance(d, dict):
  th = d.get("thread") if isinstance(d.get("thread"), dict) else {}
  lr = d.get("latestRun") if isinstance(d.get("latestRun"), dict) else {}
  st = str(th.get("status") or "")
  err = d.get("error")
  if err is None:
    err = th.get("error") or th.get("lastError") or th.get("failureReason") or lr.get("error")
  if err is None and st in ("failed", "error") and isinstance(d.get("messages"), list) and d["messages"]:
    last = d["messages"][-1]
    if isinstance(last, dict) and isinstance(last.get("text"), str) and last["text"].strip():
      err = last["text"]
  if err is not None or st in ("failed", "error"):
    msg = err if isinstance(err, str) else (json.dumps(err, separators=(",", ":")) if err is not None else "")
    msg = " ".join(msg.split())[:300]
    if msg or st in ("failed", "error"):
      sys.stdout.write("@t3-error " + (st or "error") + (": " + msg if msg else "") + "\\n")`

const JS_EXTRACT_T3_ERR = `const fs = require("fs");
let d = null;
try {
  const raw = fs.readFileSync(process.env.ICHOR_ERR_OUT, "utf8").slice(0, 262144).trim();
  const i = raw.indexOf("{");
  if (i >= 0) d = JSON.parse(raw.slice(i));
} catch {}
if (d && typeof d === "object" && !Array.isArray(d)) {
  const th = d.thread && typeof d.thread === "object" ? d.thread : {};
  const lr = d.latestRun && typeof d.latestRun === "object" ? d.latestRun : {};
  const st = typeof th.status === "string" ? th.status : "";
  let err = d.error != null ? d.error : (th.error ?? th.lastError ?? th.failureReason ?? lr.error ?? null);
  if (err == null && (st === "failed" || st === "error") && Array.isArray(d.messages) && d.messages.length) {
    const last = d.messages[d.messages.length - 1];
    if (last && typeof last === "object" && typeof last.text === "string" && last.text.trim()) err = last.text;
  }
  if (err != null || st === "failed" || st === "error") {
    const msg = (typeof err === "string" ? err : err != null ? JSON.stringify(err) : "").replace(/\\s+/g, " ").trim().slice(0, 300);
    if (msg || st === "failed" || st === "error") process.stdout.write("@t3-error " + (st || "error") + (msg ? ": " + msg : "") + "\\n");
  }
}`

export function agentProof(p: Project, command?: string) {
  const own = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"
  if (!command || p.archived || !(p.url === own || (repoOf(own) && repoOf(p.url) === repoOf(own)))) return
  if (/[\r\n]/.test(command)) return
  const [bun, script, ...args] = command.trim().split(/[ \t]+/)
  if (bun !== "bun" || script !== "deploy/ask-real.ts") return
  const flags = new Set<string>()
  let cases = "1,2,3,4"
  while (args.length) {
    const flag = args.shift()!
    if (flags.has(flag)) return
    flags.add(flag)
    if (flag === "--providers") continue
    const value = args.shift() ?? ""
    if (flag === "--cases" && /^[1-4](,[1-4])*$/.test(value)) cases = value
    else if (flag !== "--model" || !/^[\w.-]+\/[\w./:-]+$/.test(value)) return
  }
  return { cases, providers: flags.has("--providers") }
}

export const agentWait = { wait: "The T3 Code runtime is unavailable for the agent proof.", cause: "room" } as const

// Resolve outside both fake homes. The probe forwards only PATH and T3CODE_HOME
// to its child. Both src/t3.ts and rawShow/removeTempProject reset T3 to 't3'
// and run bash -lc. Skip host profiles in that private launcher so neither HOME
// nor PATH can be reset by /etc/profile.
export const agentSetup = `
runtime() (
  set -e
  ${agentRuntime}
  [[ "$T3CODE_HOME" = /* && "$T3" = /* && -x "$T3" ]] || exit 1
  printf '%s\\n' "$T3CODE_HOME" "$T3" >&3
)
resolve_agent() {
  set +e
  resolved=$(runtime 3>&1 >/dev/null 2>&1)
  local status=$?
  set -e
  if [ "$status" != 0 ] || [ -z "$resolved" ]; then echo '@agent-unavailable'; exit 0; fi
}
resolve_agent
mapfile -t paths <<< "$resolved"
mkdir -m 700 "$hd/bin" "$hd/tmp" "$hd/ichor"
ln -s -- "\${paths[1]}" "$hd/bin/t3"
printf '#!%s\\n' "$(type -P bash)" > "$hd/bin/bash"
cat >> "$hd/bin/bash" <<'LAUNCH'
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
root_hd="\${0%/bin/bash}"
export TMPDIR="$root_hd/tmp" T3="$(readlink -f -- "\${0%/bash}/t3")"
if [ "\${1:-}" = "-lc" ]; then
  tmp_out=$(mktemp "$TMPDIR/t3out.XXXXXX" 2>/dev/null || true)
  if [ -n "$tmp_out" ]; then
    "$BASH" --noprofile "$@" > "$tmp_out"
    rc=$?
    cat "$tmp_out"
    if [ -s "$tmp_out" ] && grep -aqE '"(status|error)"[[:space:]]*:' "$tmp_out" 2>/dev/null; then
      py=$(type -P python3 2>/dev/null || true)
      js=""
      if [ -n "$py" ]; then
        ICHOR_ERR_OUT="$tmp_out" "$py" -I -c '${PY_EXTRACT_T3_ERR}' </dev/null >> "$root_hd/t3-errors.log" 2>/dev/null || true
      elif js=$(type -P bun 2>/dev/null || type -P node 2>/dev/null || true) && [ -n "$js" ]; then
        ICHOR_ERR_OUT="$tmp_out" "$js" -e '${JS_EXTRACT_T3_ERR}' </dev/null >> "$root_hd/t3-errors.log" 2>/dev/null || true
      fi
    fi
    rm -f "$tmp_out"
    exit "$rc"
  fi
fi
exec "$BASH" --noprofile "$@"
LAUNCH
chmod 700 "$hd/bin/bash"
# The external runtime sees the same absolute repo path outside the private
# /tmp mount. The runner's EXIT trap removes hd even on a timeout.
keep=("HOME=$hd" "ICHOR_HOME=$hd/ichor" "TMPDIR=$hd/tmp" "PATH=$hd/bin:$PATH"
      "GIT_CONFIG_NOSYSTEM=1" "GIT_CONFIG_GLOBAL=/dev/null" "T3CODE_HOME=\${paths[0]}" "T3=\${paths[1]}")
`

// Collect verdicts before either output cap. Keep the order of the repeated
// Case 2 lines so each provider has to prove delivery itself.
export const agentFinish = `
resolve_agent
if [[ "$resolved" != "\${paths[0]}"$'\\n'"\${paths[1]}" ]]; then echo '@agent-unavailable'; exit 0; fi
if grep -aEi '(^|[ :/])t3: (command not found|No such file or directory)|(cannot get the repository:|rawShow failed:|Temp project remove note:|Provider probe .*NOT PROVEN).*(ECONNREFUSED|connection refused|T3 Code is not running)' "$out" >/dev/null; then
  echo '@agent-unavailable'; exit 0
fi
awk '
  /^Temp project remove note:/ || /ENOTEMPTY/ { cleanup_fail=1 }
  /Not proven yet \\(|Production attend\\(\\) recorded no open question|Production routing produced kind=|Case 2: NOT PROVEN|Agent ended in state="done"|^(TypeError|ReferenceError|SyntaxError|RangeError|AssertionError):/ { assertion_fail=1 }
  /^(Case [1-4]|Provider probe .*): NOT PROVEN/ { not_proven=1 }
  /^(Case [1-4]|Provider probe .*): (NOT )?PROVEN/ || /^Cleaning up / || /^Temp project remove note:/ || /ENOTEMPTY/ ||
  /^t3.send succeeded! t3.look/ || /^t3.send threw an error:/ || /^error:.*started nothing:/ || /^The server .* started nothing:/ ||
  /^\\[(Case [1-4]|Provider probe ).*\\] (Starting waiting agent|Agent ended in state=|Not proven yet|rawShow failed:|Production )/ {
    if (++n <= 80) print substr($0,1,300)
    else overflow=1
  }
  END {
    if (cleanup_fail) print "@agent-cleanup-fail"
    if (assertion_fail) print "@agent-assertion-fail"
    if (overflow) print "@agent-evidence-overflow"
    if (cleanup_fail || assertion_fail || not_proven || overflow) print "Agent proof failed."
  }
' "$out" > "$hf"
if [ -s "$hd/t3-errors.log" ]; then
  awk '!seen[$0]++ && ++m <= 16 { print substr($0,1,300) }' "$hd/t3-errors.log" >> "$hf"
fi
printf '@agent '; base64 < "$hf" | tr -d '\\n'; echo
`

const PROVIDER_LIMIT_RE = /\b(?:http\s*429|api\s+error\s*:\s*429|(?:status|statuscode|code)["']?\s*[:=]\s*429\b|429\s+too\s+many\s+requests|too\s+many\s+requests|rate[_ -]?limit(?:ed|s|_error)?|spending\s+limits?|usage\s+limits?|monthly\s+limits?|credit\s+balance|insufficient[_ ]quota|quota\s+(?:exceeded|reached|limits?)|out\s+of\s+credits|billing\s+(?:limit|error|required)|usage\s+cap)\b/i
const PROVIDER_OUTAGE_RE = /\b(?:http\s*(?:502|503|504|529)|api\s+error\s*:\s*(?:502|503|504|529)|(?:status|statuscode|code)["']?\s*[:=]\s*(?:502|503|504|529)\b|overloaded(?:_error)?|service\s+unavailable|temporarily\s+unavailable|bad\s+gateway|gateway\s+timeout|econnrefused|econnreset|etimedout|connection\s+refused|not\s+authenticated|authentication[_ ]error|login\s+required|oauth[^\n]{0,40}expired|token\s+expired)\b/i

function cleanWaitDetail(raw: string): string {
  const stripped = raw
    .replace(/^@t3-error\s+(?:[a-z_]+:\s*)?/i, "")
    .replace(/^Provider probe \([^)]+\):\s*NOT PROVEN\s*/i, "")
    .replace(/\/tmp\/[^\s"')]+/g, "(temp)")
  const safe = hide(stripped).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()
  return safe.length > 160 ? `${safe.slice(0, 157).trimEnd()}...` : safe
}

/**
 * Classifies confirmed provider/infrastructure unavailability (such as HTTP 429 spending/rate limits
 * or upstream outages captured from failed T3 turns) as a wait instead of a product failure, while
 * never excusing cleanup failures, assertion failures, or missing assertions without confirmed evidence.
 */
export function agentUnavailable(
  probe: NonNullable<ReturnType<typeof agentProof>>,
  evidence: string,
  code: number | null = 0,
): { wait: string; cause: "limit" | "room" } | undefined {
  if (!agentFailure(probe, evidence)) return undefined
  const lines = evidence.split("\n")
  if (
    lines.includes("@agent-cleanup-fail")
    || lines.includes("@agent-assertion-fail")
    || lines.includes("@agent-evidence-overflow")
    || lines.some(l => /^Temp project remove note:|ENOTEMPTY/.test(l))
  ) return undefined

  const sources = lines.filter(
    l => l.startsWith("@t3-error ")
      || /^Provider probe .*: NOT PROVEN \(/.test(l)
      || /^(?:error:\s*)?The server .* started nothing:/i.test(l),
  )
  if (code !== 0 && !sources.some(l => /started nothing:/i.test(l))) return undefined

  const limitLine = sources.find(l => PROVIDER_LIMIT_RE.test(l))
  if (limitLine) {
    const detail = cleanWaitDetail(limitLine)
    return {
      wait: hide(detail ? `A model provider reached its limit during the agent proof: ${detail}` : "A model provider reached its limit during the agent proof."),
      cause: "limit",
    }
  }
  const outageLine = sources.find(l => PROVIDER_OUTAGE_RE.test(l))
  if (outageLine) {
    const detail = cleanWaitDetail(outageLine)
    return {
      wait: hide(detail ? `A model provider is unavailable for the agent proof: ${detail}` : "A model provider is unavailable for the agent proof."),
      cause: "room",
    }
  }
  return undefined
}

const providers = ["antigravity/gemini-helium", "opencode/opencode-go/glm-5.3-fast", "codex/gpt-6.2-sol"]
export function agentFailure(probe: NonNullable<ReturnType<typeof agentProof>>, evidence: string) {
  const lines = evidence.split("\n")
  if (lines.includes("Agent proof failed.")) return "An agent assertion or cleanup failed."
  const expected: string[] = []
  const delivery = "Case 2: PROVEN (via production answerQuestion/deliverAnswer)."
  const routed = (label: string) => label + ": PROVEN (via production attend/handleToolAsk)."
  if (/[12]/.test(probe.cases)) expected.push(routed("Case 1"))
  if (probe.cases.includes("2")) expected.push(delivery)
  // Case 3 prints the observation instead of a PROVEN line.
  if (probe.cases.includes("3")) {
    const seen = lines.some(l => l.startsWith("t3.send succeeded!") || /^t3\.send threw an error: .*waiting on 2 questions/.test(l))
    if (!seen) return "Missing Case 3 observation."
  }
  if (probe.cases.includes("4")) {
    const start = lines.findIndex(l => /^\[Case 4 attempt \d+\/\d+\] Starting waiting agent\.\.\.$/.test(l))
    if (start < 0 || start >= lines.indexOf("Case 4: PROVEN.")) return "Missing Case 4 waiting agent or successful assertion."
    expected.push("Case 4: PROVEN.")
  }
  if (probe.providers) for (const model of providers) expected.push(routed(`Provider probe (${model})`), delivery)
  let index = -1
  for (const line of expected) {
    index = lines.indexOf(line, index + 1)
    if (index < 0) return `Missing agent assertion: ${line}`
  }
  if (!lines.slice(index + 1).some(l => /^Cleaning up [1-9]\d* thread\(s\) and temporary project\.\.\.$/.test(l))) return "Missing agent cleanup evidence."
}
