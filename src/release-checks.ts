/** Repository-specific release requirements. The engine plans them, a workshop runs them at the joined commit. */
import { baselineCommand, baselinePairs, baselineReleaseChecks, type BaselineStep } from "./bryta-baseline-checks.ts"
import { hasVerifiedBefore } from "./bryta-before-reuse.ts"
import { parseBrytaBuild, releaseSolutionShell, type BrytaSolution } from "./bryta-solutions.ts"
import { posCommand, posCoverage, posPairs, posSteps, startupCommand, zeroWarnings, type PosProfile } from "./bryta-pos-checks.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import { repoKey } from "./ichor-repo.ts"
import type { ComparisonBuild } from "./proof-build.ts"
import type { ProveAllPlan, QuestProofPlan } from "./proof-comparison.ts"
import type { Proof, Prove } from "./types.ts"

type Candidate = { head: string; main: string; tree: string }
type Target = { url: string }
const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const review = ".agents/skills/bryta-review/scripts/review-diff.sh"
const build = `${limited} dotnet build Bryta.slnx -c Release`
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh"
// The first cold load of all modules can exceed the script's 60 second default.
// It returns as soon as readiness is healthy and shuts down its private host.
const start = `${limited} ${startup} 180 --release --no-build`
const journey = `${limited} dotnet run --project tests/Bryta.Journey -c Release`
/** Only the journey and what it uses, as `dotnet run` would build it. */
export const journeyBuild = `${limited} dotnet build tests/Bryta.Journey -c Release`

/** Bind to a canonical origin, never the display name, local path or a similarly named fork. */
export const needsNativeRelease = (repo: Target) => repoKey(repo.url) === "github.com/bryta-tech/bryta"

const vouchers = "tests/Bryta.Journey/Chapters/LojaJourney.Vouchers.cs"
const cleanup = "trap '.agents/skills/bryta-efficient-dev/scripts/mine.sh --stop' EXIT"
/** Minutes above the build, startup and review. A chapter starts its own host and browser, a suite runs in process.
 * A POS profile starts its own host too. `wait` is what a startup of 300 seconds may take longer. */
const MINUTES = { base: 15, chapter: 10, scenario: 5, pos: 5, suite: 2, wait: 2, most: 30 }

export type Step = { build?: true; solution?: BrytaSolution; locked?: boolean; startup?: true; seconds?: 300; clean?: true; pos?: PosProfile; journey?: string; scenario?: string; baseline?: BaselineStep }

/** The statements of a known wrapper. Only forms where every failed part fails the whole command are read. */
function statements(run: string): string[] | undefined {
  let rest = run.trim(), strict = false
  for (;;) {
    const set = /^set -(?:e|eu|euo pipefail)\s*[;\n]\s*/.exec(rest)
    if (set) { strict = true; rest = rest.slice(set[0].length); continue }
    // The runner ends every process of the checkout itself, and an EXIT trap keeps the exit code.
    if (rest.startsWith(cleanup) && /^\s*[;\n]/.test(rest.slice(cleanup.length))) {
      rest = rest.slice(cleanup.length).replace(/^\s*[;\n]\s*/, "")
      continue
    }
    const named = /^([A-Z][A-Z0-9_]*)=(\S+?)\s*[;\n]\s*/.exec(rest)
    if (!named || named[2] !== limited) break
    rest = rest.slice(named[0].length).replace(new RegExp(`"\\$${named[1]}"|"\\$\\{${named[1]}\\}"|\\$${named[1]}(?!\\w)`, "g"), () => limited)
  }
  const lines = rest.replace(/[;\s]+$/, "").split(/\s*[;\n]\s*/)
  // Without set -e a failed line is ignored, and even with it one before && is.
  if (lines.length > 1 && (!strict || lines.slice(0, -1).some(line => line.includes("&&")))) return
  return lines.flatMap(line => line.split(/\s*&&\s*/))
}

/** The exact arguments after `--`, as plain words. An app chapter reuses the host that was built. */
function journeyArgs(text: string) {
  const words = text.split(" ")
  if (words.length > 6 || !/^--[a-z]/.test(words[0]!) || words.includes("--help")
      || !words.every(w => /^(?:--[a-z][a-z0-9-]{0,63}|[a-z0-9][a-z0-9_-]{0,63})$/.test(w))) return
  return words[0] === "--app" ? [...words.filter(w => w !== "--no-build"), "--no-build"].join(" ") : text
}

// Only fold an entire, known sequence of successful checks. A custom shell program or an expected
// nonzero exit still gets its own checkout, exit code and evidence.
export function brytaSteps(what: Prove): Step[] | undefined {
  if (!what.run || what.exit || (what.files?.length && !what.before)) return
  // On the old code these keep a run of their own: there each project has to fail by itself.
  const pos = posSteps(what.run)
  if (pos) return what.before ? undefined : pos
  const steps: Step[] = []
  for (const raw of statements(what.run) ?? [""]) {
    const scenario = /^BRYTA_JOURNEY_VOUCHERS=(ledger|payment|printing|recovery) /.exec(raw)
    const part = raw.slice(scenario?.[0].length ?? 0).replace(/^bash (?=\.agents\/)/, "")
    if (part.startsWith(journey)) {
      const args = /^(?: --no-build)? -- (.+)$/.exec(part.slice(journey.length))?.[1]
      const exact = args && journeyArgs(args)
      if (!exact || (scenario && exact !== "--app loja --no-build")) return
      steps.push({ journey: exact, ...(scenario && { scenario: scenario[1] }) })
      continue
    }
    if (scenario) return
    if (part === review) { steps.push({}); continue }
    const built = parseBrytaBuild(part, limited)
    if (built) { steps.push({ build: true, solution: built.solution, ...(built.locked && { locked: true }) }); continue }
    const cmd = part.startsWith(limited + " ") ? part.slice(limited.length + 1) : part
    if (cmd !== startup + " --release" && cmd !== startup + " --release --no-build" && part !== start) return
    steps.push({ startup: true })
  }
  // A review says nothing about the old code, so such a comparison stays as it was asked for.
  return what.before && !steps.some(compiles) ? undefined : steps
}
export const compiles = (s: Step) => !!(s.build || s.startup || s.journey || s.clean || s.pos)
export { build as buildCommand, command as stepCommand, review as reviewCommand }
const command = (s: Step) => s.baseline ? baselineCommand(s.baseline) : s.clean ? "zero_warnings" : s.pos ? posCommand(s.pos) : s.startup ? s.seconds ? startupCommand : start
  : `${s.scenario ? `BRYTA_JOURNEY_VOUCHERS=${s.scenario} ` : ""}${journey} --no-build -- ${s.journey}`
const unique = (list: string[]) => [...new Set(list)].sort()

// The worker that admitted this check already set its share. Elsewhere four is the most.
export const environment = `if [[ ! "\${ICHOR_BUILD_CPUS:-}" =~ ^[1-8]$ ]]; then
  case "\${BRYTA_CPUS:-}" in 1|2|3|4) ;; *) export BRYTA_CPUS=4 ;; esac
fi
export BRYTA_HEAVY_SLOTS=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_UI_LANGUAGE=en
unset BRYTA_JOURNEY_VOUCHERS`

export const FULL_LOJA = "--app loja --no-build"
/** This commit's full chapter fails unless all four voucher scenarios ran, and this run of it reached them. */
export const VOUCHER_GUARD = `grep -qF 'if (executed.Count != 4)' ${vouchers}`
export const VOUCHER_STEP = (log: string) => `grep -qE '^PASS loja / [0-9]+ voucher features and isolated register session are prepared ' ${log}`

/** The time that these steps and one build need. */
export function checkMinutes(steps: readonly Step[], fullCovers: boolean) {
  const of = (want: (s: Step) => unknown) => new Set(steps.filter(s => s.journey && want(s)).map(command)).size
  const covered = fullCovers && steps.some(s => s.journey === FULL_LOJA && !s.scenario)
  return Math.min(MINUTES.most, MINUTES.base + of(s => !s.scenario && s.journey!.startsWith("--app ")) * MINUTES.chapter
    + new Set(steps.flatMap(s => s.pos ?? [])).size * MINUTES.pos + (steps.some(s => s.seconds) ? MINUTES.wait : 0)
    + of(s => !s.journey!.startsWith("--app ")) * MINUTES.suite + (covered ? 0 : of(s => s.scenario) * MINUTES.scenario))
}

/** Keep the same lock as older workers, inside the proof deadline. The
 * host cannot pass the descriptor to a build daemon. A lock error must
 * never be taken for the expected failure on the old code. */
const startupGuard = `run_startup() {
  if [ -z "\${ICHOR_BRYTA_STARTUP_LOCK:-}" ]; then "$@"; return; fi
  local status=0
  exec 6>>"$ICHOR_BRYTA_STARTUP_LOCK" || exit 126
  flock -x 6 || exit 126
  "$@" 6>&- || status=$?
  exec 6>&-
  return "$status"
}`

/** The old side of several regression checks, built once. Each one must fail there by itself: when one passes, the
 * whole check passes on the old code, and the runner then refuses it. The current side is the release check's. */
function comparison(wants: readonly Step[][]) {
  const lone = (steps: Step[]) => !steps.some(s => s.build)
  const guard = wants.some(steps => steps.some(s => s.startup)) ? "run_startup " : ""
  const checks = wants.map(steps => {
    const run = unique(steps.filter(s => s.startup || s.journey).map(command))
    // One that asked for the whole build fails with it. Another one gets the part that it needs.
    const parts = lone(steps) ? run.map(c => c === start ? "startup" : `journeys && ${c}`)
      : ['[ "$built" = 1 ]', ...run.map(c => c === start ? guard + c : c)]
    return { told: run.join(" && ") || "true", run: parts.join(" && ") }
  })
  return `set -uo pipefail
if [ "\${ROLE:-}" != before ]; then
  test "$(git rev-parse HEAD)" = "$CHECKOUT" || exit 1
  printf '%s\\n' 'The combined Bryta release check runs these on the current code:' ${unique(checks.map(c => c.told)).map(c => `'  ${c}'`).join(" ")}
  exit 0
fi
${environment}
built=1 journeys=
${build} || built=0
${guard ? startupGuard + "\n" : ""}startup() { if [ "$built" = 1 ]; then ${guard}${start}; else ${guard}${start.replace(/ --no-build$/, "")}; fi; }
journeys() {
  if [ "$built" = 1 ]; then return; fi
  if [ -z "$journeys" ]; then journeys=0; ${journeyBuild} || journeys=1; fi
  return "$journeys"
}
passed=0
${unique(checks.map(c => c.run)).map(run => `if ${run}; then passed=1; printf '%s\\n' 'Passes on the old code: ${checks.find(c => c.run === run)!.told}'; fi`).join("\n")}
if [ "$passed" = 1 ]; then exit 0; fi
if [ "$built" = 0 ]; then printf '%s\\n' 'The old code does not build with these checks.'; fi
printf '%s\\n' 'Every check fails on the old code.'
exit 1`
}

/** One checkout is essential. Separate proofs do not share their build artifacts. */
export function nativeRelease(repo: Target, requested: readonly Prove[]) {
  if (!needsNativeRelease(repo)) return
  const baselines = baselinePairs(requested)
  const baselineSteps: Step[] = baselines.flatMap(p => [
    { startup: true, ...(p.seed.seconds === 300 && { seconds: 300 as const }) },
    { startup: true, ...(p.upgrade.seconds === 300 && { seconds: 300 as const }) },
  ])
  const steps = [...requested.flatMap(what => brytaSteps(what) ?? []), ...baselineSteps]
  const journeys = steps.filter(s => s.journey && !s.scenario).map(s => s.journey!)
  const suites = unique(journeys.filter(j => !j.startsWith("--app ")))
  const chapters = unique(journeys.filter(j => j.startsWith("--app ")))
  const scenarios = unique(steps.flatMap(s => s.scenario ?? []))
  const locked = steps.some(step => step.locked), clean = steps.some(s => s.clean)
  const compile = steps.some(compiles)
  const needsBackend = steps.some(s => s.startup || s.journey || s.baseline || s.pos || s.solution === "backend")
  const needsPos = steps.some(s => s.pos || s.solution === "pos")
  const needsMobile = steps.some(s => s.solution === "mobile")
  const needsFull = clean || steps.some(s => s.solution === "full") || (needsPos && needsBackend)
  // The release always starts the host within 180 seconds. That also answers a check that would wait for 300.
  const full = FULL_LOJA, covered = scenarios.length > 0 && chapters.includes(full)
  const single = scenarios.map(scenario => command({ journey: full, scenario }))
  const pairs = posPairs(requested)
  const runs = [
    ...(pairs.length ? [posCoverage] : []),
    ...suites.map(j => {
      const run = command({ journey: j }), pair = pairs.find(p => p.journey === run)
      return pair ? `pos_journey ${pair.profile} ${run}` : run
    }),
    ...chapters.map(j => command({ journey: j }) + (covered && j === full ? ` | tee "$HOME/loja.log"` : "")),
    // The full chapter runs every voucher scenario. Trust that only when this commit fails without all four
    // and this run reached them. Otherwise each scenario runs by itself.
    ...(covered ? [`if ${VOUCHER_GUARD} && ${VOUCHER_STEP('"$HOME/loja.log"')}; then
    printf '%s\\n' 'The full Loja chapter ran the voucher scenarios: ${scenarios.join(", ")}.'
  else
    ${single.join("\n    ")}
  fi`] : single),
    ...unique(steps.flatMap(s => s.pos ?? [])).map(profile => {
      const log = `"$HOME/pos-${profile}.log"`, run = `${posCommand(profile as PosProfile)} 2>&1 | tee ${log}`
      return pairs.some(p => p.profile === profile) ? `if reuse_pos ${profile} >${log}; then cat ${log}; else ${run}; fi` : run
    }),
  ]
  const run = `set -euo pipefail
verify_checkout() {
  test "$(git rev-parse HEAD)" = "$CHECKOUT"
  test "$(git rev-parse "refs/remotes/origin/$MAIN_BRANCH")" = "$COMPARISON_MAIN"
  git merge-base --is-ancestor "$COMPARISON_MAIN" HEAD
  git diff --quiet HEAD --
}
changed() {
  if git diff --quiet --no-renames "$COMPARISON_MAIN" HEAD -- "$@"; then return 1; else
    test "$?" = 1 || exit 2
  fi
}
verify_checkout
${review} "$COMPARISON_MAIN"
${startupGuard}
if ${compile ? "true" : "changed . ':(exclude)docs/**' ':(exclude).agents/skills/**' ':(exclude)README.md'"}; then
${environment.replace(/^/gm, "  ")}
  flags=()
  if ${locked ? "true" : "changed '*.csproj' '*.props' '*.targets' '*packages.lock.json' ':(icase)*nuget.config' 'global.json'"}; then
    flags+=(-p:RestoreLockedMode=true)
  fi
${releaseSolutionShell({ needsFull, needsBackend, needsPos, needsMobile })}
  ${clean ? `${zeroWarnings}\n  ` : ""}${limited} dotnet build "$release_slnx" -c Release -warnaserror "\${flags[@]}"${clean ? ' 2>&1 | tee "$HOME/build.log"\n  zero_warnings' : ""}
  if [ "$run_host_startup" = 1 ]; then
    ${baselines.length ? baselineReleaseChecks(baselines, start) : `if changed ':(icase)**/Migrations/**' ':(icase)**/Schema/**'; then
      run_startup ${start} --seed-baseline "$HOME/upgrade-baseline"
      run_startup ${start} --upgrade-from "$HOME/upgrade-baseline"
    else
      run_startup ${start}
    fi`}
  fi
${runs.map(line => `  ${line}\n`).join("")}fi
verify_checkout
printf 'Verified Bryta %s on %s\\n' "$CHECKOUT" "$COMPARISON_MAIN"`
  const minutes = checkMinutes(steps, true)
  const what = { run, minutes, why: "Verify the combined Bryta release." }
  const key = (w: Prove) => w.run === run && !w.exit && !w.before ? "bryta-release" : undefined
  const comparisons = new Map<string, ComparisonBuild>()
  return {
    what, key, comparisons,
    /** It builds, so it needs its own time and not the short one of an ordinary check. */
    timed: (w: Prove) => !!key(w) || (!!w.run && comparisons.has(w.run)),
    plan(plan: QuestProofPlan, priorProofs?: readonly Proof[]): QuestProofPlan {
      const entries: QuestProofPlan["entries"] = []
      // One old side for the checks of one part that copy the same files onto the same old code.
      const groups = new Map<string, { entry: QuestProofPlan["entries"][number]; wants: Step[][] }>()
      const planBaselines = new Set(baselinePairs(plan.entries.map(e => e.what)).map(p => p.rel))
      const foldedBaselines = new Set(baselines.filter(p => planBaselines.has(p.rel)).flatMap(p => [p.seed.run, p.upgrade.run]))
      for (const e of plan.entries) {
        const known = brytaSteps(e.what)
        const folded = !e.what.before && !e.what.exit && !e.what.files?.length && !!e.what.run && foldedBaselines.has(e.what.run)
        if (known && e.what.before && plan.runIds.includes(e.id)) {
          if (hasVerifiedBefore(priorProofs, e.what, e.base, e.n)) continue
          const id = JSON.stringify([e.n, e.base, [...e.what.files ?? []].sort()])
          const group = groups.get(id)
          if (group) group.wants.push(known)
          else groups.set(id, { entry: e, wants: [known] })
        } else if (!known && !folded && !key(e.what)) entries.push(e)
      }
      let last = Math.max(0, ...plan.entries.map(e => Number(e.id.slice(1)) || 0))
      const added = new Set<string>()
      const add = (entry: QuestProofPlan["entries"][number]) => { entries.push(entry); added.add(entry.id) }
      for (const { entry: { n, base, what: old }, wants } of groups.values()) {
        const run = comparison(wants)
        comparisons.set(run, wants.some(steps => steps.some(s => s.startup)) ? "bryta-startup" : "dotnet")
        add({ id: `P${++last}`, ...(n !== undefined && { n }), base,
          what: { run, before: true, ...(old.files?.length && { files: old.files }), minutes, why: "The old code fails each of these checks." } })
      }
      add({ id: `P${++last}`, what })
      const runIndexes = entries.flatMap((e, i) => plan.runIds.includes(e.id) || added.has(e.id) ? [i] : [])
      const runs = runIndexes.map(i => entries[i]!)
      return { entries, runIndexes, runIds: runs.map(e => e.id), runBases: runs.map(e => e.base), runWants: runs.map(e => e.what) }
    },
    valid(proofs: readonly Proof[] | undefined, j: Candidate) {
      const matches = proofs?.filter(pr => key(pr.what))
      if (matches?.length !== 1 || !sameGitObjectFormat(j.head, j.tree, j.main)) return false
      const { now, state } = matches[0]!
      return state === "ok" && !!now?.out && !!now.key && now.code === 0 && !now.late && !now.error &&
        now.requested === j.head && now.commit === j.head && now.tree === j.tree && now.comparisonMain === j.main &&
        now.last === `Verified Bryta ${j.head} on ${j.main}`
    },
  }
}

/** A timed-out command is no evidence. A completed failure reproduced on main is a different outcome. */
export function noReleaseResult(proofs: readonly Proof[] | undefined, j: Candidate) {
  const attempted = proofs?.filter(pr => pr.what.run && pr.state !== "waits" &&
    (pr.now ? pr.now.commit === j.head : pr.state === "runs" || pr.state === "none"))
  return !!attempted?.length && attempted.every(pr => pr.now?.late || pr.now?.code == null)
}

/** Index into the shared execution list, but decide whether any check finished per quest.
 * A different quest's successful command cannot rescue this one. */
export function missingReleaseChecks(batch: ProveAllPlan<Proof>, j: Candidate, native: ReturnType<typeof nativeRelease>,
    results: Proof[], interrupted: boolean) {
  const retry = new Set<number>()
  for (const { where } of batch.plans) {
    const entries = where.map(k => typeof k === "number" ? results[k] : k).filter((pr): pr is Proof => !!pr)
    const empty = noReleaseResult(entries, j)
    for (const k of where) {
      if (typeof k !== "number") continue
      const pr = results[k]
      if (interrupted && (!pr || pr.state === "runs")) retry.add(k)
      // The runner skips later commands after an earlier failure. Preserve the failure for repair.
      if (!pr || pr.state === "waits" || (pr.state === "bad" && pr.now?.code != null && !pr.now.late)) continue
      if (native?.key(batch.wants[k]!) && !native.valid(entries, j)) retry.add(k)
      else if (empty && (!pr.now || pr.now.commit === j.head)) retry.add(k)
    }
  }
  return [...retry]
}
