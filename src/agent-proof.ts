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
printf '#!%s\\n' "$(type -P bash)" > "$hd/bin/bash"
cat >> "$hd/bin/bash" <<'LAUNCH'
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export TMPDIR="\${0%/bin/bash}/tmp" T3="$(readlink -f -- "\${0%/bash}/t3")"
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
  /^(Case [1-4]|Provider probe .*): NOT PROVEN/ || /^Temp project remove note:/ || /ENOTEMPTY/ { failed=1 }
  /^(Case [1-4]|Provider probe .*): (NOT )?PROVEN/ || /^Cleaning up / || /^Temp project remove note:/ ||
  /^t3.send succeeded! t3.look/ || /^t3.send threw an error:/ || /^\\[Case 4 attempt .*Starting waiting agent/ {
    if (++n <= 64) print substr($0,1,300)
    else failed=1
  }
  END { if (failed) print "Agent proof failed." }
' "$out" > "$hf"
printf '@agent '; base64 < "$hf" | tr -d '\\n'; echo
`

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
