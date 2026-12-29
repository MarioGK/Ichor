/** Exact safe Bryta host-startup seed/upgrade pairs. Both share one Release build and a private baseline directory
 * outside the checkout, while keeping their own proof IDs, commands, exit codes and logs. Decides only. */
import { createHash } from "node:crypto"
import type { Prove } from "./types.ts"

const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
const PATTERN = /^(?:(?:\.agents\/skills\/bryta-build\/scripts\/limited\.sh|bash) )?\.agents\/skills\/bryta-debugging\/scripts\/host-startup\.sh(?: (180|300))? --release --no-build (--seed-baseline|--upgrade-from) "\$PWD\/([^"]+)"$/
const SEGMENT = /^\.?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BLOCKED_ANY = new Set([".git", "node_modules"])
const BLOCKED_FIRST = new Set([".agents", "src", "tests", "docs"])

export type BaselineKind = "seed" | "upgrade"
export type BaselineStep = { kind: BaselineKind; rel: string; seconds: 180 | 300; key: string }
export type BaselinePair = {
  rel: string
  key: string
  seed: { run: string; seconds: 180 | 300 }
  upgrade: { run: string; seconds: 180 | 300 }
}

const keyOf = (rel: string) => createHash("sha256").update(rel).digest("hex").slice(0, 16)
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Only plain relative scratch paths under $PWD, never traversal, links to repo code, flags or shell characters. */
export function safeBaselinePath(rel: string): boolean {
  if (!rel || rel.length > 128) return false
  if (rel.toLowerCase() === "artifacts") return false
  const parts = rel.split("/")
  if (!parts.length || BLOCKED_FIRST.has(parts[0]!.toLowerCase())) return false
  return parts.every(seg => SEGMENT.test(seg) && !seg.startsWith("..") && !BLOCKED_ANY.has(seg.toLowerCase()))
}

/** Parse one exact seed-baseline or upgrade-from host-startup command. Any extra flag or operator returns undefined. */
export function parseBaseline(run: string): Omit<BaselineStep, "key"> | undefined {
  const match = PATTERN.exec(run)
  if (!match) return
  const [, seconds, flag, rel] = match
  if (!rel || !safeBaselinePath(rel)) return
  return { kind: flag === "--seed-baseline" ? "seed" : "upgrade", rel, seconds: seconds === "300" ? 300 : 180 }
}

/** The normalized command run inside the shared checkout against the private baseline directory under $HOME. */
export const baselineCommand = (step: BaselineStep) =>
  `baseline_${step.kind} ${step.key} '${step.rel}' ${limited} ${startup} ${step.seconds} --release --no-build`

/** Pair exact candidate seed/upgrade checks sharing one safe relative path. Conflicting variants, comparisons,
 * nonzero expectations, file overlays or any other check referencing the same path invalidate that pair. */
export function baselinePairs(wants: readonly Prove[]): BaselinePair[] {
  const byRel = new Map<string, { seeds: Map<string, 180 | 300>; upgrades: Map<string, 180 | 300> }>()
  for (const w of wants) {
    if (!w.run || w.before || w.exit || w.files?.length) continue
    const parsed = parseBaseline(w.run)
    if (!parsed) continue
    let group = byRel.get(parsed.rel)
    if (!group) { group = { seeds: new Map(), upgrades: new Map() }; byRel.set(parsed.rel, group) }
    ;(parsed.kind === "seed" ? group.seeds : group.upgrades).set(w.run, parsed.seconds)
  }
  const pairs: BaselinePair[] = []
  for (const [rel, { seeds, upgrades }] of [...byRel].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (seeds.size !== 1 || upgrades.size !== 1) continue
    const [seedRun, seedSeconds] = [...seeds][0]!
    const [upgradeRun, upgradeSeconds] = [...upgrades][0]!
    const boundary = new RegExp(`(^|[^A-Za-z0-9._-])${escapeRegExp(rel)}($|[^A-Za-z0-9._-])`)
    // Any other command touching or naming this path keeps the whole pair independent.
    const touched = wants.some(w => {
      if (!w.run) return false
      const inPair = !w.before && !w.exit && !w.files?.length && (w.run === seedRun || w.run === upgradeRun)
      return !inPair && boundary.test(w.run)
    })
    if (touched) continue
    pairs.push({ rel, key: keyOf(rel), seed: { run: seedRun, seconds: seedSeconds }, upgrade: { run: upgradeRun, seconds: upgradeSeconds } })
  }
  // No two paths may ever point at the same shell slot or log section.
  const unique = new Set(pairs.map(p => p.key))
  return unique.size === pairs.length ? pairs : []
}

const CHECK_REL = `baseline_check_rel() {
  local rel=$1 rest=$1 cur="" seg
  while [ -n "$rest" ]; do
    seg=\${rest%%/*}
    if [ "$seg" = "$rest" ]; then rest=""; else rest=\${rest#*/}; fi
    cur="\${cur:+$cur/}$seg"
    if [ -L "$cur" ]; then
      echo "host-startup: refusing symlink baseline path in checkout: $cur" >&2
      return 2
    fi
  done
  if [ -e "$rel" ] || [ -L "$rel" ]; then
    echo "host-startup: refusing existing baseline path in checkout: $rel" >&2
    return 2
  fi
}`

/** The proof runner owns a fresh HOME. Each seed attempt also gets its own directory.
 * Neither an old seed nor the checkout can supply the data for a successful upgrade. */
export const baselineShell = `${CHECK_REL}
declare -A baseline_dirs=()
declare -a baseline_roots=()
baseline_seed() {
  local key=$1 rel=$2 root
  shift 2
  if [ -z "\${HOME:-}" ] || [ ! -d "$HOME" ] || [ -L "$HOME" ]; then return 2; fi
  baseline_check_rel "$rel" || return $?
  root=$(mktemp -d -- "$HOME/ichor-baseline-XXXXXXXX") || return 2
  baseline_roots+=("$root")
  "$@" --seed-baseline "$root/data" || return $?
  if [ -L "$root" ] || [ -L "$root/data" ] || [ ! -d "$root/data" ]; then
    echo "host-startup: seed baseline directory was not created." >&2
    return 1
  fi
  baseline_dirs[$key]=$root
}
baseline_upgrade() {
  local key=$1 rel=$2 root=\${baseline_dirs[$1]:-}
  shift 2
  baseline_check_rel "$rel" || return $?
  if [ -z "$root" ] || [ -L "$root" ] || [ -L "$root/data" ] || [ ! -d "$root/data" ]; then
    echo "host-startup: no private baseline from a successful seed." >&2
    return 2
  fi
  "$@" --upgrade-from "$root/data"
}
baseline_cleanup() {
  local root
  for root in "\${baseline_roots[@]}"; do
    if [ -d "$root" ] && [ ! -L "$root" ]; then rm -rf -- "$root"; fi
  done
}`

/** The release already enforces a 180s startup. Keep that deadline and scope cleanup to this subshell. */
export const baselineReleaseChecks = (pairs: readonly BaselinePair[], start: string) => `(
${baselineShell}
trap baseline_cleanup EXIT
${pairs.map(p => `baseline_seed ${p.key} '${p.rel}' run_startup ${start}
baseline_upgrade ${p.key} '${p.rel}' run_startup ${start}`).join("\n")}
)`
