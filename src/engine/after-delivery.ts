import { afterLanding, finishAfter, REPAIR_TITLE, repairGoal } from "../after.ts"
import { checkKey, coveredChecks } from "../merged-checks.ts"
import { checksAll } from "../proving.ts"
import { all, save } from "../store.ts"
import type { Joined } from "../together.ts"
import type { Project, Proof, Prove } from "../types.ts"
import { post } from "./orders.ts"

export function deliveryChecks(p: Project, commit: string, proofs: Proof[], joined?: Joined) {
  const checks = proofs.filter(pr => pr.state === "waits" && checksAll(pr.what.run ?? "")).map(pr => pr.what)
  const key = (what: Prove) => checkKey(what, joined)
  // Resolve the known-check fallback before removing coverage. An empty remainder must not bring it back.
  const after = afterLanding(p, commit, checks, Date.now(), key)
  if (!after || !joined) return after
  const covered = coveredChecks(joined.tree, proofs, joined)
  const done = (item: { commit: string; run: Prove }) => item.commit === commit && covered.has(key(item.run))
  const pending = after.pending?.filter(item => !done(item))
  const remaining = { ...after, pending: pending?.length ? pending : undefined }
  return remaining.state === "waits" && done(remaining) ? finishAfter(remaining, "ok") : remaining
}

export function reportFailure(p: Project, text: string) {
  const a = p.after!
  const open = all("quest").find(q => q.project === p.id && q.n === a.quest && !["delivered", "stopped"].includes(q.state))
  // proofText starts with the command. Identify a report independently of timings and output on a retry.
  const report = `Commit ${a.commit}, expected exit ${a.run.exit ?? 0}\n${text}`
  if (!open) return post(p, { title: REPAIR_TITLE, goal: repairGoal(report, a.commit) }).n
  const header = report.split("\n", 2).join("\n")
  if (!open.goal.includes(`${header}\n`)) save("quest", { ...open, goal: `${open.goal}\n\n${report}` })
  return open.n
}
