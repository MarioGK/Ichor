/** Bryta checks before the Angel: one build of the candidate, one of the old code, and still one result for each check.
 * Decides and reads only. `engine/shared-checks.ts` runs it. */
import { createHash } from "node:crypto"
import { baselinePairs, baselineShell, type BaselinePair, type BaselineStep } from "./bryta-baseline-checks.ts"
import { scopedBuildCommand, scopedBuildShell, selectSharedSolution } from "./bryta-solutions.ts"
import { onlyShared, posCoverage, posPairs, startupCommand, zeroWarnings } from "./bryta-pos-checks.ts"
import { brytaSteps, buildCommand, checkMinutes, compiles, environment, FULL_LOJA, journeyBuild, needsNativeRelease, reviewCommand, stepCommand, VOUCHER_GUARD, VOUCHER_STEP, type Step } from "./release-checks.ts"
import { faultOf, readSections, sectionShell, unclear } from "./shared-check-log.ts"
import type { ProofRun, Prove } from "./types.ts"

const sha = (text: string) => createHash("sha256").update(text).digest("hex")
type Part = { name: string; run: string }
/** `at` is the place of a check among those asked for, `parts` the names of its steps in their order. */
export type SharedCheck = { at: number; what: Prove; parts: string[]; needs?: string[] }
export type SharedRun = { what: Prove; role: "now" | "before"; base?: string; digest: string; parts: Part[]; checks: SharedCheck[]; baselines?: BaselinePair[] }

const order = (s: Step) => s.build ? 1 : s.clean ? 1.5 : s.baseline ? s.baseline.kind === "seed" ? 2.1 : 2.2 : s.startup ? 2 : s.pos ? 6 : !s.journey ? 0 : s.scenario ? 5 : s.journey.startsWith("--app ") ? 4 : 3

function sharedRun(role: SharedRun["role"], wants: { at: number; what: Prove; steps: Step[] }[], pairs: ReturnType<typeof posPairs>, baselines: BaselinePair[] = [], files?: string[], base?: string): SharedRun {
  const locked = wants.some(w => w.steps.some(s => s.locked))
  const solution = role === "now" ? selectSharedSolution(wants.flatMap(w => w.steps)) : "full"
  const limited = ".agents/skills/bryta-build/scripts/limited.sh"
  const runOf = (s: Step) => s.build ? scopedBuildCommand(limited, solution, locked) : compiles(s) ? stepCommand(s) : reviewCommand
  const steps = new Map<string, Step>()
  // Each of them needs the build, also one that would have built by itself.
  for (const s of [{ build: true } as Step, ...wants.flatMap(w => w.steps)]) steps.set(runOf(s), s)
  const names = new Map<string, string>()
  const parts = [...steps].sort(([a, x], [b, y]) => order(x) - order(y) || (a < b ? -1 : 1)).map(([run, s]) => {
    const plain = s.baseline ? `${s.baseline.kind}-${s.baseline.key}` : s.clean ? "warnings" : s.pos ? `pos-${s.pos}` : ["review", "build", "startup"][order(s)] ?? (s.scenario ? `voucher-${s.scenario}`
      : s.journey!.replace(/ --no-build$/, "").replace(/^--/, "").replace(/ /g, "-"))
    const name = [...names.values()].includes(plain) ? `${plain}-${names.size}` : plain
    names.set(run, name)
    return { name, run }
  })
  const seedNames = new Map<string, string>()
  for (const [run, step] of steps) {
    if (step.baseline?.kind === "seed") seedNames.set(step.baseline.key, names.get(run)!)
  }
  const checks = wants.map(({ at, what, steps }) => {
    const own = steps.map(runOf)
    // The old code may not build for a reason that this check has nothing to do with. See `alone`.
    if (role === "now" && !own.includes(runOf({ build: true }))) own.splice(own[0] === reviewCommand ? 1 : 0, 0, runOf({ build: true }))
    const pair = steps.find(s => s.baseline?.kind === "upgrade")?.baseline
    const seed = pair && seedNames.get(pair.key)
    return { at, what, parts: [...new Set(own.map(run => names.get(run)!))], ...(seed && { needs: [seed] }) }
  })
  const digest = sha(JSON.stringify([role, parts, checks.map(c => [c.what.run, c.parts]), ...pairs, ...(baselines.length ? [baselines] : [])])).slice(0, 16)
  const full = parts.find(p => p.run === stepCommand({ journey: FULL_LOJA }))
  const shorter = parts.find(p => p.run === stepCommand({ startup: true }))
  // Those on the old code that did not ask for the whole build themselves.
  const lone = new Set(role === "before" ? wants.filter(w => !w.steps.some(s => s.build)).flatMap(w => w.steps.map(runOf)) : [])
  const lines = parts.flatMap(({ name, run }) => {
    const words = run.replace(/^(?=BRYTA_)/, "env ")
    if (name === "review" || name === "build") return [`step ${name} ${words}`]
    const scenario = /^BRYTA_/.test(run)
    // Only the current code can show that the full chapter ran them. On the old code each one has to fail by itself.
    if (lone.has(run)) return [`alone ${name} ${words}`]
    const journey = pairs.find(p => p.journey === run), direct = pairs.find(p => p.direct === run)
    if (journey) return [`built ${name} pos_journey ${journey.profile} ${words}`]
    if (direct) {
      const source = names.get(direct.journey)!
      return [`if [ "\${codes[${source}]}" = 0 ] && reuse_pos ${direct.profile} >"$HOME/${name}.log"; then
  codes[${name}]=0 took[${name}]=\${took[${source}]}
  show ${name}
elif [ "\${codes[${source}]}" = 1 ] && same_pos_failure ${direct.profile} >"$HOME/${name}.log"; then
  codes[${name}]=1 took[${name}]=\${took[${source}]}
  show ${name}
else built ${name} ${words}; fi`]
    }
    // The same script on the same build. Healthy within the shorter wait is healthy within the longer one. A failure runs again.
    if (role === "now" && run === startupCommand && shorter) {
      return [`if [ "\${codes[${shorter.name}]}" = 0 ] && { echo 'Healthy within the shorter wait of the other startup check.'; cat "$HOME/${shorter.name}.log"; } >"$HOME/${name}.log"; then
  codes[${name}]=0 took[${name}]=\${took[${shorter.name}]}
  show ${name}
else built ${name} ${words}; fi`]
    }
    const baseStep = steps.get(run)?.baseline
    if (role === "now" && baseStep?.kind === "upgrade") {
      const seedName = seedNames.get(baseStep.key)
      if (!seedName) throw new Error("Missing baseline seed in the shared Bryta plan")
      return [`if [ "\${codes[${seedName}]}" = 0 ]; then
  built ${name} ${words}
elif [ "\${codes[build]}" != 0 ]; then
  codes[${name}]=\${codes[build]} took[${name}]=0
  printf 'Not run: the build failed.\\n' >"$HOME/${name}.log"
  show ${name}
else
  codes[${name}]=2 took[${name}]=0
  printf 'Not run: the seed baseline step failed.\\n' >"$HOME/${name}.log"
  show ${name}
fi`]
    }
    return scenario && full && role === "now"
      ? [`if [ "\${codes[${full.name}]}" = 0 ] && ${VOUCHER_GUARD} && ${VOUCHER_STEP(`"$HOME/${full.name}.log"`)}; then covered ${name} ${full.name}; else built ${name} ${words}; fi`]
      : [`built ${name} ${words}`]
  })
  const script = `set -uo pipefail
test "$(git rev-parse HEAD)" = "$CHECKOUT" || exit 3
if [ "\${ROLE:-}" != ${role} ]; then
  printf '%s\\n' 'The current code is checked in the shared run of the candidate.'
  exit 0
fi
${role === "now" ? "git diff --quiet HEAD -- || exit 3\n" : ""}${environment}
declare -A codes=() took=()
${sectionShell(role, parts.length)}
step() {
  local name=$1 start=$SECONDS code=0
  shift
  "$@" >"$HOME/$name.log" 2>&1 || code=$?
${role === "now" ? `  # One fresh try, as every check that fails gets. A build says the same twice.
  if [ "$code" != 0 ] && [ "$name" != build ] && [ "$name" != review ]; then
    code=0
    "$@" >"$HOME/$name.log" 2>&1 || code=$?
  fi
` : ""}  codes[$name]=$code took[$name]=$((SECONDS - start))
  show "$name"
}
built() {
  if [ "\${codes[build]}" = 0 ]; then step "$@"; return; fi
  codes[$1]=\${codes[build]} took[$1]=0
  printf 'Not run: the build failed.\\n' >"$HOME/$1.log"
  show "$1"
}
${lone.size ? `# The whole solution does not build here. That says nothing about a check that needs only a part of it, so it gets that part.
journeys=
alone() {
  local name=$1
  if [ "\${codes[build]}" = 0 ]; then step "$@"; return; fi
  if [ "$name" = startup ]; then step "$name" ${stepCommand({ startup: true }).replace(/ --no-build$/, "")}; return; fi
  if [ -z "$journeys" ]; then journeys=0; ${journeyBuild} >"$HOME/journeys.log" 2>&1 || journeys=$?; fi
  if [ "$journeys" = 0 ]; then step "$@"; return; fi
  codes[$name]=$journeys took[$name]=0
  cp "$HOME/journeys.log" "$HOME/$name.log"
  show "$name"
}
` : ""}covered() {
  codes[$1]=0 took[$1]=\${took[$2]}
  printf 'The full Loja chapter ran this scenario.\\n' >"$HOME/$1.log"
  show "$1"
}
${solution !== "full" ? scopedBuildShell + "\n" : ""}${baselines.length ? baselineShell + "\n" : ""}${pairs.length ? posCoverage + "\n" : ""}${parts.some(p => p.name === "warnings") ? zeroWarnings + "\n" : ""}printf '%s\\n' 'Bryta start ${digest}'
${lines.join("\n")}
${baselines.length ? "baseline_cleanup || exit 3\n" : ""}end=0
${role === "now" ? `git diff --quiet HEAD -- && test "$(git rev-parse HEAD)" = "$CHECKOUT" || exit 3
# A failure is never kept as a finished success. The next test of the same version runs it again.
for code in "\${codes[@]}"; do if [ "$code" != 0 ]; then end=1; fi; done` : "end=1"}
printf 'Bryta checks ${digest}:${parts.map(() => " %s").join("")}\\n' ${parts.map(({ name }) => `"\${codes[${name}]}"`).join(" ")}
exit "$end"`
  const most = Math.max(checkMinutes(wants.flatMap(w => w.steps), role === "now"), ...wants.map(w => Math.min(30, w.what.minutes ?? 0)))
  return { role, base, digest, parts, checks, ...(baselines.length && { baselines }), what: { run: script, minutes: most, ...(role === "before" && { before: true, ...(files?.length && { files }) }) } }
}

/** What can share a build. The rest, and every other repository, keeps its own check. Undefined when nothing needs a build. */
export function sharedChecks(repo: { url: string }, wants: readonly Prove[], bases: readonly (string | undefined)[], alone = false): SharedRun[] | undefined {
  if (!needsNativeRelease(repo)) return
  const baselines = baselinePairs(wants)
  const baselineOf = new Map<string, BaselineStep>()
  for (const pair of baselines) {
    baselineOf.set(pair.seed.run, { kind: "seed", rel: pair.rel, seconds: pair.seed.seconds, key: pair.key })
    baselineOf.set(pair.upgrade.run, { kind: "upgrade", rel: pair.rel, seconds: pair.upgrade.seconds, key: pair.key })
  }
  const known = wants.flatMap((what, at) => {
    const baseline = !what.before && !what.exit && !what.files?.length && what.run ? baselineOf.get(what.run) : undefined
    const steps = baseline ? [{ startup: true as const, baseline, ...(baseline.seconds === 300 && { seconds: 300 as const }) }] : brytaSteps(what)
    // Without a verified old version the runner has to say so itself.
    return steps?.some(compiles) && (!what.before || bases[at]) ? [{ at, what, steps }] : []
  })
  if (!known.length || (!alone && known.length === 1 && onlyShared(known[0]!.steps))) return
  const old = new Map<string, typeof known>()
  for (const w of known) if (w.what.before) {
    // A locked restore can fail where the plain one does not, so those have a build of their own.
    const id = JSON.stringify([bases[w.at], [...w.what.files ?? []].sort(), w.steps.some(s => s.locked)])
    old.set(id, [...old.get(id) ?? [], w])
  }
  const pairs = alone ? [] : posPairs(known.map(w => w.what))
  return [sharedRun("now", known, pairs, baselines), ...[...old.values()].map(list => sharedRun("before", list, [], [], list[0]!.what.files, bases[list[0]!.at]))]
}

/** The same checks once more, only those at these places. One that is left alone still runs as it ran with the others. */
export const again = (repo: { url: string }, run: SharedRun, places: readonly number[]) => {
  const picked = run.checks.filter(c => places.includes(c.at))
  const needPairs = (run.baselines ?? []).filter(p => picked.some(c => c.what.run === p.seed.run || c.what.run === p.upgrade.run))
  const extras = needPairs.flatMap(p => [
    ...(!picked.some(c => c.what.run === p.seed.run) ? [{ run: p.seed.run }] : []),
    ...(!picked.some(c => c.what.run === p.upgrade.run) ? [{ run: p.upgrade.run }] : []),
  ])
  const result = sharedChecks(repo, [...picked.map(({ what: { before: _b, files: _f, ...what } }) => what), ...extras], [], true)![0]!
  return extras.length ? { ...result, checks: result.checks.slice(0, picked.length) } : result
}

type Where = { commit: string; tree?: string; main?: string; from?: string }
/** The exit code of each step, in the order that the digest names, as the runner keeps only 200 characters of the line. Only from a finished run of
 * exactly this plan on exactly this version, whose own exit code says the same. `output` is its log. */
export function stepCodes(shared: SharedRun, run: ProofRun | undefined, where: Where, output = ""): Map<string, number> | undefined {
  if (!run || run.late || run.code === null || run.commit !== where.commit || run.requested !== where.commit
    || (where.tree && run.tree !== where.tree) || (where.main && run.comparisonMain !== where.main) || (where.from && run.from !== where.from)) return
  // The runner refuses a whole old side when one line in it speaks of a timeout or a missing module. That line belongs to one step.
  const refused = !!run.error
  if (refused && (shared.role !== "before" || run.code !== 1)) return
  const head = `Bryta checks ${shared.digest}: `, last = refused ? output.trimEnd().split("\n").at(-1)! : run.last
  const words = last.startsWith(head) ? last.slice(head.length).split(" ") : []
  if (words.length !== shared.parts.length) return
  const codes = new Map<string, number>()
  for (const [i, { name }] of shared.parts.entries()) {
    if (!/^\d{1,3}$/.test(words[i]!)) return
    codes.set(name, Number(words[i]))
  }
  // A receipt that reports a successful dependent step after a failed seed is inconsistent.
  for (const c of shared.checks) {
    if (c.needs?.some(name => codes.get(name) !== 0) && c.parts.every(name => codes.get(name) === 0)) return
  }
  if (run.code !== (shared.role === "before" || [...codes.values()].some(code => code !== 0) ? 1 : 0)) return
  if (refused && ![...readSections(output, codes).values()].some(unclear)) return
  return codes
}

/** What one check says: its own exit code, its own time and the output of its own steps. `lost` when a part of that output is missing,
 * and `fault` what went wrong in the step that stopped it. */
export function ownRun(shared: SharedRun, check: SharedCheck, codes: Map<string, number>, run: ProofRun, output: string) {
  const sections = readSections(output, codes)
  const code = check.parts.map(name => codes.get(name)!).find(c => c !== 0) ?? 0
  const told = check.parts.map(name => sections.get(name)?.text ?? `== ${name} exit ${codes.get(name)}`)
  const stopped = check.parts.find(name => codes.get(name) !== 0) ?? check.parts.at(-1)!
  const at = sections.get(stopped), ms = check.parts.reduce((sum, name) => sum + (sections.get(name)?.seconds ?? 0) * 1000, 0)
  const text = `One build served ${shared.checks.length} ${shared.checks.length === 1 ? "check" : "checks"} of this version.\n${told.join("\n")}`
  const error = shared.role === "before" && code && at ? unclear(at) : undefined
  const { error: _all, ...rest } = run, fault = code && (!check.needs || check.needs.every(n => codes.get(n) === 0)) ? faultOf(at) : undefined
  return {
    text, lost: check.parts.some(name => !sections.has(name)), ...(fault && { fault: `${stopped}: ${fault}` }),
    // The key names the check too, so a result that was taken apart is never read as the shared run.
    run: { ...rest, key: `${run.key}#${sha(JSON.stringify([check.what.run, check.parts])).slice(0, 16)}`, code, ms,
      ...(error && { error }), last: (error ?? at?.last ?? `exit ${code}`).slice(0, 300) } as ProofRun,
  }
}
