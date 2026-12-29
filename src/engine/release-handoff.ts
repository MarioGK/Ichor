/** Pending release builds belong to one freshly joined batch and one push request.
 * Their worker-side receipts can outlive the controller that dispatched them. */
import { createHash } from "node:crypto"
import type { NativeDispatch } from "../build-receipt.ts"
import type { nativeRelease } from "../release-checks.ts"
import { get, save } from "../store.ts"
import type { Joined } from "../together.ts"
import type { Project, Server } from "../types.ts"
import { fresh, type Kept } from "./kept.ts"

type Job = { server: string; worker: string; started: number; id: string }
export type ReleaseBuilds = { scope: string; jobs: Record<string, Job> }

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const machine = (on: Server) => digest([on.id, on.ssh, on.rented?.instance, on.rented?.made, on.rented?.key])
const push = (q: Kept) => q.events?.findLast(e => e.what === "pushing" || e.what === "paused" || e.what === "resumed")

export function releaseHandoff(p: Project, group: Kept[], j: Joined, native: NonNullable<ReturnType<typeof nativeRelease>>,
    current: () => boolean): NativeDispatch | undefined {
  const lead = group[0]!
  if (!group.every(q => q.state === "pushing" && !q.wait?.owner && push(q)?.what === "pushing")) return
  const scope = digest([p.id, p.url, p.branch, j.head, j.tree, j.main, group.map(q =>
    [q.id, q.n, q.commit, q.passed, q.tip, q.reviewTask, push(q)!.at])])
  const saved = lead.releaseBuilds?.scope === scope ? lead.releaseBuilds.jobs : undefined
  // A worker dispatched before this version has no receipt binding. Its
  // exact active lock can prevent duplication, but earns no release credit.
  const step = !lead.releaseBuilds && lead.events?.findLast(e => e.what === "step" && e.step === "test" && !!e.server)
  const old = step && step.at >= push(lead)!.at && get("server", step.server!)
  const legacy = step && old && (!old.rented || old.rented.made <= step.at) ? { on: old, started: step.at } : undefined
  const active = () => current() && group.every(q => {
    const now = fresh(q)
    return !!now && now.state === "pushing" && !now.wait?.owner && now.commit === q.commit &&
      push(now)?.what === "pushing" && push(now)?.at === push(q)!.at
  })
  return ({ key, cmd, role }) => {
    if (!(role === "now" ? native.what.run === cmd : native.comparisons.has(cmd))) return
    const prior = saved?.[key]
    const on = prior && get("server", prior.server)
    const pending = group.some(q => q.proofs?.some(pr => pr.state === "runs" && pr.what.run === cmd && !pr[role]))
    const source = prior && pending && on && machine(on) === prior.worker && Number.isSafeInteger(prior.started) &&
      prior.started > 0 && /^[0-9a-f-]{36}$/.test(prior.id) ? { on, started: prior.started, id: prior.id } : pending ? legacy : undefined
    const start = (worker: Server) => {
      const q = fresh(lead)
      if (!q || !active()) return
      const jobs = q.releaseBuilds?.scope === scope ? q.releaseBuilds.jobs : {}
      const job = { server: worker.id, worker: machine(worker), started: Date.now(), id: crypto.randomUUID() }
      save("quest", { ...q, releaseBuilds: { scope, jobs: { ...jobs, [key]: job } } } as Kept)
      return job.id
    }
    return { source, active, start }
  }
}
