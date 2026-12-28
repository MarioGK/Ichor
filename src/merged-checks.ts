/** Repository checks belong to the version Git joined, including scripts added by newer main. */
import { proveKey, startFirst, type QuestProofPlan } from "./proof-comparison.ts"
import { proofCachePrefix, proofShell } from "./proof-shell.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import { needsIchorTypecheck } from "./ichor-repo.ts"
import type { Project, Proof, Prove } from "./types.ts"

// Read blobs, never run project code on the Git server. Only fixed command names enter the plan.
export const CHECK_TARGETS = `if git cat-file -e HEAD:package.json 2>/dev/null; then
  echo "@package $(git show HEAD:package.json | base64 | tr -d '\\n')"
  for f in bun.lock bun.lockb pnpm-lock.yaml yarn.lock package-lock.json deploy/starts.ts; do
    if git cat-file -e "HEAD:$f" 2>/dev/null; then echo "@manager $f"; break; fi
  done
fi
for f in GNUmakefile makefile Makefile; do
  git cat-file -e "HEAD:$f" 2>/dev/null || continue
  if git show "HEAD:$f" | grep -Eq '^check[[:space:]]*:'; then echo '@check make check'; fi
  break
done
for f in justfile Justfile .justfile; do
  git cat-file -e "HEAD:$f" 2>/dev/null || continue
  if git show "HEAD:$f" | grep -Eq '^check[[:space:]]*:'; then echo '@check just check'; fi
  break
done`

type RepositoryChecks = { checks?: readonly string[]; checkScript?: string }

// Only normalize file invocations. A package script name and a file with that name are distinct.
function bunFile(run: string) {
  const file = /^bun[ \t]+(?:run[ \t]+)?(?:\.\/)*([\w./-]+\.[cm]?[jt]sx?)$/.exec(run)?.[1]
  return file ? `bun ${file}` : run
}

export function readChecks(out: string) {
  let checkScript = /^@check-script (.+)$/m.exec(out)?.[1]
  const checks = [...out.matchAll(/^@check ((?:make|just) check|(?:bun|pnpm|yarn|npm) run check)$/gm)].map(m => m[1]!)
  const encoded = /^@package (\S+)$/m.exec(out)?.[1]
  if (encoded) {
    try {
      const pkg = JSON.parse(Buffer.from(encoded, "base64").toString())
      if (typeof pkg?.scripts?.check === "string" && pkg.scripts.check.trim()) {
        const lock = /^@manager (\S+)$/m.exec(out)?.[1] ?? ""
        const manager = /^(bun|pnpm|yarn|npm)(?:@|$)/.exec(pkg.packageManager)?.[1]
          ?? (/^(bun\.|deploy\/)/.test(lock) ? "bun" : lock.startsWith("pnpm") ? "pnpm" : lock === "yarn.lock" ? "yarn" : "npm")
        checks.push(`${manager} run check`)
        // A direct script omits lifecycle hooks. Keep only a simple invocation, never arbitrary shell text.
        const script = bunFile(pkg.scripts.check.trim())
        if (!pkg.scripts.precheck && !pkg.scripts.postcheck && /^(bun|node|bash) [\w./-]+$/.test(script)) checkScript = script
      }
    } catch { /* No readable script declaration. */ }
  }
  return { checks, checkScript }
}

/** Only a successful install followed by the check proves that the check itself ran. */
export function checkKey(what: Prove, repo?: RepositoryChecks) {
  const check = repo?.checks?.find(run => run.endsWith(" run check"))
  if (!check || !what.run || (what.exit ?? 0) !== 0) return proveKey(what)
  const run = what.run.trim().replace(/^bun install --frozen-lockfile\s*&&\s*/, "")
  const named = run === check || (check === "bun run check" && /^bun[ \t]+(?:run[ \t]+)?check$/.test(run))
  const direct = repo?.checkScript && bunFile(run) === bunFile(repo.checkScript)
  return proveKey(named || direct ? { run: check } : what)
}

const adminRun = "bun deploy/tests/admin-coverage.ts"
const adminKey = proveKey({ run: adminRun })
// Only the guard is implicit. Keep each declared suite (including the discovery
// chain) as one proof with its own output, exit status and candidate identity.
const adminRuns = [
  adminRun,
  "bun deploy/tests/capability-audit.ts",
  "bun deploy/tests/admin-writers.ts",
  "bun deploy/tests/capability-contract.ts",
  "bun deploy/tests/admin-discovery-counts.ts",
  "bun deploy/tests/god-admin-discovery.ts",
  "bun deploy/tests/ichor-mcp-catalog.ts",
  "bun deploy/tests/admin-discovery-counts.ts && bun deploy/tests/god-admin-discovery.ts && bun deploy/tests/ichor-mcp-catalog.ts",
]
const adminKeys = new Map(adminRuns.map(run => [run, proveKey({ run })]))
function adminCommand(what: Prove) {
  if ((what.exit ?? 0) !== 0 || !what.run) return
  return adminKeys.get(bunFile(what.run.trim()))
}

type Candidate = { head: string; main: string; tree: string }

function adminReceipts(proofs: readonly Proof[], j: Candidate) {
  const receipts = new Map<string, Proof | undefined>()
  if (!sameGitObjectFormat(j.head, j.tree, j.main)) return receipts
  for (const pr of proofs) {
    const key = adminCommand(pr.what)
    if (!key || pr.repo) continue
    // One failed or incomplete receipt invalidates reuse for this command across the batch.
    if (receipts.has(key) && !receipts.get(key)) continue
    const { now, state } = pr
    const valid = state === "ok" && !!now?.key && now.requested === j.head && now.commit === j.head &&
      now.tree === j.tree && now.comparisonMain === j.main && now.code === 0 && !now.error && !now.late
    receipts.set(key, valid ? pr : undefined)
  }
  return receipts
}

export function validAdminCoverage(proofs: readonly Proof[] | undefined, j: Candidate, declared: readonly Prove[] = []) {
  const receipts = adminReceipts(proofs ?? [], j)
  return !!receipts.get(adminKey) && ![...receipts.values()].includes(undefined) && declared.every(what => {
    const key = adminCommand(what)
    return !key || !!receipts.get(key)
  })
}

// Apply after startup filtering so a landing with no task checks still verifies the candidate.
const adminStartup = {
  key: adminCommand,
  plan(plan: QuestProofPlan) {
    if (!plan.entries.some(e => adminCommand(e.what) === adminKey)) {
      const last = Math.max(0, ...plan.entries.map(e => Number(e.id.slice(1)) || 0))
      plan.entries.push({ id: `P${last + 1}`, what: { run: adminRun } })
    }
    for (const [i, entry] of plan.entries.entries()) {
      if (!adminCommand(entry.what) || plan.runIds.includes(entry.id)) continue
      plan.runIndexes.push(i)
      plan.runIds.push(entry.id)
      plan.runBases.push(entry.base)
      plan.runWants.push(entry.what)
    }
    return plan
  },
}

export function coveredChecks(tree: string, proofs: readonly Proof[], repo: RepositoryChecks & { head: string; main: string }) {
  const ok = new Map<string, Proof>()
  if (!repo?.head || !repo.main) return ok
  for (const pr of proofs) {
    // A command may inspect history through a script, even if its name never mentions Git.
    if (pr.now?.commit !== repo.head || pr.now.comparisonMain !== repo.main) continue
    if (pr.what.run && !pr.now.key?.startsWith(proofCachePrefix(proofShell(pr.what.run)))) continue
    if (pr.what.run && pr.state === "ok" && pr.now.tree === tree && !pr.now.error && !pr.now.late && pr.now.code === (pr.what.exit ?? 0))
      ok.set(checkKey(pr.what, repo), pr)
  }
  return ok
}

/** Restore deferred suites and add missing checks to each member so a shared failure can be isolated. */
export function mergedPlan(plan: QuestProofPlan, starts: string | undefined, landing: boolean, checks: readonly string[], known?: Prove, checkScript?: string, ichor = false) {
  const key = (what: Prove) => (ichor && adminCommand(what)) || checkKey(what, { checks, checkScript })
  const next = startFirst(plan, starts, landing)
  if (ichor) adminStartup.plan(next)
  const declared: Prove[] = checks.map(run => ({ run }))
  if (known?.run) declared.unshift({ run: known.run, exit: known.exit, minutes: known.minutes })
  // Ichor runs its own full suite after release, including on a joined tree.
  // Never defer a regression comparison, custom exit, other script or repository.
  const after = ichor && starts === "bun deploy/starts.ts" && checkScript === "bun deploy/check.ts"
    && checks.includes("bun run check")
  const required = new Set(declared.map(key))
  const keys = new Set(next.entries.map(e => key(e.what)))
  let last = Math.max(0, ...next.entries.map(e => Number(e.id.slice(1)) || 0))
  for (const what of declared) {
    if (keys.has(key(what))) continue
    next.entries.push({ id: `P${++last}`, what })
    keys.add(key(what))
  }
  for (const [i, e] of next.entries.entries()) {
    if (!e.what.run || next.runIds.includes(e.id)) continue
    if (after && e.what.run.trim() === "bun run check" && !e.what.before && !e.what.exit) {
      e.after = true
      continue
    }
    if (!e.after && !e.what.before && !required.has(key(e.what))) continue
    delete e.after
    next.runIndexes.push(i)
    next.runIds.push(e.id)
    next.runBases.push(e.base)
    next.runWants.push(e.what)
  }
  return next
}

/** Only a newer main restores repository checks. The primary Ichor guard applies to both paths. */
export function joinedChecks(p: Project, primary: boolean, j: Candidate & RepositoryChecks & { starts?: string },
    merged: boolean, landing: boolean, previous: readonly Proof[]) {
  const ichor = primary && needsIchorTypecheck(p)
  const mandatory = ichor ? adminStartup : undefined
  if (!merged) return { mandatory }
  const covered = coveredChecks(j.tree, previous, j)
  if (ichor) {
    for (const pr of previous) if (adminCommand(pr.what)) covered.delete(checkKey(pr.what, j))
    for (const [key, receipt] of adminReceipts(previous, j)) if (receipt) covered.set(key, receipt)
  }
  return { mandatory, merged: {
    plan: (plan: QuestProofPlan) => mergedPlan(plan, j.starts, landing, j.checks ?? [], p.after?.run, j.checkScript, ichor),
    key: (what: Prove) => checkKey(what, j),
    covered,
  } }
}
