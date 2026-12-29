/** Repository-specific release requirements. The engine plans them, a workshop runs them at the joined commit. */
import { sameGitObjectFormat } from "./git-object-format.ts"
import { repoKey } from "./ichor-repo.ts"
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

/** Bind to a canonical origin, never the display name, local path or a similarly named fork. */
export const needsNativeRelease = (repo: Target) => repoKey(repo.url) === "github.com/bryta-tech/bryta"

// Only fold an entire, known sequence of successful checks. A custom shell program, regression
// comparison or expected nonzero exit still gets its own checkout, exit code and evidence.
function brytaSteps(what: Prove) {
  if (!what.run || what.before || what.exit || what.files?.length) return
  const apps: string[] = []
  let locked = false, compile = false
  for (const part of what.run.trim().split(/\s*&&\s*/)) {
    if (part === review) continue
    compile = true
    if (part === build) continue
    if (part === build + " -p:RestoreLockedMode=true") { locked = true; continue }
    const cmd = part.startsWith(limited + " ") ? part.slice(limited.length + 1) : part
    if (cmd === startup + " --release" || cmd === startup + " --release --no-build" || part === start) continue
    if (!part.startsWith(journey)) return
    const app = /^(?: --no-build)? -- --app ([a-z0-9][a-z0-9_-]{0,63})(?: --no-build)?$/.exec(part.slice(journey.length))
    if (!app) return
    apps.push(app[1]!)
  }
  return { apps, locked, compile }
}

/** One checkout is essential. Separate proofs do not share their build artifacts. */
export function nativeRelease(repo: Target, requested: readonly Prove[]) {
  if (!needsNativeRelease(repo)) return
  const steps = requested.flatMap(what => brytaSteps(what) ?? [])
  const apps = [...new Set(steps.flatMap(step => step.apps))].sort()
  const locked = steps.some(step => step.locked)
  const compile = steps.some(step => step.compile)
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
if ${compile ? "true" : "changed . ':(exclude)docs/**' ':(exclude).agents/skills/**' ':(exclude)README.md'"}; then
  case "\${BRYTA_CPUS:-}" in 1|2|3|4) ;; *) export BRYTA_CPUS=4 ;; esac
  export BRYTA_HEAVY_SLOTS=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_UI_LANGUAGE=en
  flags=()
  if ${locked ? "true" : "changed '*.csproj' '*.props' '*.targets' '*packages.lock.json' ':(icase)*nuget.config' 'global.json'"}; then
    flags+=(-p:RestoreLockedMode=true)
  fi
  ${build} -warnaserror "\${flags[@]}"
  if changed ':(icase)**/Migrations/**' ':(icase)**/Schema/**'; then
    ${start} --seed-baseline "$HOME/upgrade-baseline"
    ${start} --upgrade-from "$HOME/upgrade-baseline"
  else
    ${start}
  fi
${apps.map(app => `  ${journey} --no-build -- --app ${app} --no-build\n`).join("")}fi
verify_checkout
printf 'Verified Bryta %s on %s\\n' "$CHECKOUT" "$COMPARISON_MAIN"`
  const what = { run, minutes: apps.length ? 20 : 15, why: "Verify the combined Bryta release." }
  const key = (w: Prove) => w.run === run && !w.exit && !w.before ? "bryta-release" : undefined
  return {
    what, key,
    plan(plan: QuestProofPlan): QuestProofPlan {
      const entries = plan.entries.filter(e => !brytaSteps(e.what) && !key(e.what))
      const last = Math.max(0, ...plan.entries.map(e => Number(e.id.slice(1)) || 0))
      entries.push({ id: `P${last + 1}`, what })
      const runIndexes = entries.flatMap((e, i) => plan.runIds.includes(e.id) || e.what === what ? [i] : [])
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
