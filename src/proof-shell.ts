const reportGuard = [
  "trap 'ichor_failed=$?' ERR",
  "trap 'if [[ ${ichor_failed:-0} != 0 && $BASH_COMMAND =~ ^(echo|printf)[[:space:]] ]]; then ichor_report=$ichor_failed; fi; ichor_failed=0' DEBUG",
].join("\n")

const finalStatus = [
  "ichor_result() {",
  "  if (( $1 != 0 || ${!#} != 0 )); then return; fi",
  "  local rc=${ichor_report:-0} code",
  "  for code; do",
  "    if (( code != 0 && code != 141 )); then rc=$code; fi",
  "  done",
  "  if (( rc != 0 )); then exit \"$rc\"; fi",
  "}",
  "trap 'ichor_result \"$?\" \"${PIPESTATUS[@]}\"' EXIT",
].join("\n")

export function proofShell(command: string) {
  const lines: string[] = []
  const early = /\|\s*(?:head\b|(?:[er]?grep|rg)\s+(?:-[a-zA-Z]*q[a-zA-Z]*|--quiet)\b)/.test(command)
  const prints = /[;\n]\s*(?:echo|printf)\s/.test(command)
  if (!early && /(?<!\|)\|(?!\|)/.test(command)) lines.push("set -o pipefail")
  if (prints) lines.push(reportGuard)
  if (early || prints) lines.push(finalStatus)
  return [...lines, command].join("\n")
}

export function proofCachePrefix(program: string) {
  return program.includes("$") ? "literal-" : ""
}
