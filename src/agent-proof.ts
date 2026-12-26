/** Only Ichor's standalone question probe may borrow the workshop's T3 runtime. */
import { agentRuntime } from "./agent-workshop.ts"
import { repoOf } from "./github.ts"
import type { Project } from "./types.ts"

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
# The helper drops the reason when a waiting agent fails. Keep only a fixed
# diagnosis alongside the attempt, never the thread JSON or provider message.
ln "$out" "$hd/events"
cat > "$hd/provider.js" <<'PROVIDER'
try {
  const raw = require("fs").readFileSync(0, "utf8")
  const d = JSON.parse(raw.slice(raw.indexOf("{")))
  const error = d.error ?? d.thread?.error ?? d.thread?.lastError ?? d.latestRun?.error ?? ""
  const detail = JSON.stringify(error)
  if (!["failed", "error", "errored"].includes(d.thread?.status)) process.exit(0)
  if (error === "Claude API rate limit reached. Try again later.") {
    console.log("Provider rate limited: Claude API")
  } else if (/(?:http|status(?:code)?|api error|code)[" :]*429\\b|\\b429\\b.*(?:limit|too many requests|quota)/i.test(detail)) {
    console.log(/monthly spending limit/i.test(detail) ? "Provider HTTP 429: monthly spending limit" : "Provider HTTP 429: rate limited")
  }
} catch {}
PROVIDER
printf '#!%s\\n' "$(type -P bash)" > "$hd/bin/bash"
cat >> "$hd/bin/bash" <<'LAUNCH'
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export TMPDIR="\${0%/bin/bash}/tmp" T3="$(readlink -f -- "\${0%/bash}/t3")"
if [ "\${1:-}" != -lc ]; then exec "$BASH" --noprofile "$@"; fi
reply=$(mktemp "$TMPDIR/reply-XXXXXX") || exit 1
trap 'rm -f -- "$reply"' EXIT
"$BASH" --noprofile "$@" | tee "$reply"
rc=\${PIPESTATUS[0]}
if grep -aqE '429|Claude API rate limit reached' "$reply"; then
  bun "$TMPDIR/../provider.js" < "$reply" >> "$TMPDIR/../events" 2>/dev/null
fi
exit "$rc"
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
  /^\\[.* attempt .*\\] Starting / { reported=0 }
  /^Provider (HTTP 429|rate limited): / && reported++ { next }
  /^Temp project remove note:|^The thread .* is not settled:|^Not settled:|ENOTEMPTY/ { failed=1 }
  /^(Case [1-4]|Provider probe .*): (NOT )?PROVEN/ || /^Cleaning up / || /^Temp project remove note:/ ||
  /^t3.send succeeded! t3.look/ || /^t3.send threw an error:/ || /^\\[.* attempt .*\\] (Starting |Agent ended |Not proven yet)/ ||
  /^Provider (HTTP 429|rate limited): / {
    if (++n <= 64) print substr($0,1,300)
    else failed=1
  }
  END { if (failed) print "Agent proof failed." }
' "$out" > "$hf"
printf '@agent '; base64 < "$hf" | tr -d '\\n'; echo
`

const providers = ["antigravity/gemini-helium", "opencode/opencode-go/deepseek-v4.1-flash", "codex/gpt-6.2-sol"]
type Probe = NonNullable<ReturnType<typeof agentProof>>

/** Every unsuccessful attempt must have a provider error of its own. A retry
 * that reaches an assertion, or another failed check, is still a product failure. */
export function providerWait(probe: Probe, evidence: string) {
  const blocked = new Map<string, Set<string>>()
  const unavailable = new Set<string>()
  let active = "", reason = "", wait = ""
  for (const line of evidence.split("\n")) {
    const start = /^\[(.+) attempt (\d+)\/\d+\] Starting /.exec(line)
    if (start) { active = start[1] + " attempt " + start[2]; reason = ""; continue }
    if (/^Provider (HTTP 429: (monthly spending limit|rate limited)|rate limited: Claude API)$/.test(line)) reason = line
    const ended = /^\[(.+) attempt (\d+)\] Agent ended in state="failed"/.exec(line)
    if (ended && reason && active === ended[1] + " attempt " + ended[2]) {
      const attempts = blocked.get(ended[1]!) ?? new Set<string>()
      attempts.add(ended[2]!)
      blocked.set(ended[1]!, attempts)
    }
    if (line.includes("Not proven yet")) return
    if (!line.includes(": NOT PROVEN")) continue
    const failed = /^(.+): NOT PROVEN after (\d+) tries\.$/.exec(line)
    if (!failed || blocked.get(failed[1]!)?.size !== Number(failed[2])) return
    unavailable.add(failed[1]!)
    wait = reason
  }
  if (wait && !agentFailure(probe, evidence, unavailable)) return { wait, cause: "room" as const }
}

export function agentFailure(probe: Probe, evidence: string, unavailable = new Set<string>()) {
  const lines = evidence.split("\n")
  if (lines.includes("Agent proof failed.") || (!unavailable.size && lines.some(l => l.includes(": NOT PROVEN")))) return "An agent assertion or cleanup failed."
  const expected: string[] = []
  const delivery = "Case 2: PROVEN (via production answerQuestion/deliverAnswer)."
  const routed = (label: string) => label + ": PROVEN (via production attend/handleToolAsk)."
  if (!unavailable.has("Case 1")) {
    if (/[12]/.test(probe.cases)) expected.push(routed("Case 1"))
    if (probe.cases.includes("2")) expected.push(delivery)
  }
  // Case 3 prints the observation instead of a PROVEN line.
  if (probe.cases.includes("3") && !unavailable.has("Case 3")) {
    const seen = lines.some(l => l.startsWith("t3.send succeeded!") || /^t3\.send threw an error: .*waiting on 2 questions/.test(l))
    if (!seen) return "Missing Case 3 observation."
  }
  if (probe.cases.includes("4") && !unavailable.has("Case 4")) {
    const start = lines.findIndex(l => /^\[Case 4 attempt \d+\/\d+\] Starting waiting agent\.\.\.$/.test(l))
    if (start < 0 || start >= lines.indexOf("Case 4: PROVEN.")) return "Missing Case 4 waiting agent or successful assertion."
    expected.push("Case 4: PROVEN.")
  }
  if (probe.providers) for (const model of providers) {
    const label = `Provider probe (${model})`
    if (!unavailable.has(label)) expected.push(routed(label), delivery)
  }
  let index = -1
  for (const line of expected) {
    index = lines.indexOf(line, index + 1)
    if (index < 0) return `Missing agent assertion: ${line}`
  }
  if (!lines.slice(index + 1).some(l => /^Cleaning up [1-9]\d* thread\(s\) and temporary project\.\.\.$/.test(l))) return "Missing agent cleanup evidence."
}
