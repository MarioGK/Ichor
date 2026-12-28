import { projectRole } from "./access.ts"
import { isOwnerEmail, type Me } from "./auth.ts"
import { createPrivateOnce, privateTable } from "./private-store.ts"
import { etaReceipts } from "./eta-release.ts"
import { approvedMetrics, compareGoal, goalWeek as week, sampleMetric, type GoalEvidence as Sample, type GoalView } from "./release-metrics.ts"
import { all, automationPaused, get, manualOnly } from "./store.ts"
import type { Quest } from "./types.ts"

const namespace = "release_goals"
const keyOf = (q: Pick<Quest, "project" | "id">) => JSON.stringify([q.project, q.id])
type Attachment = {
  kind: "attachment"
  project: string
  id: string
  created: number
  requester: string
  metric: string
  token: string
}
type Anchor = { kind: "anchor"; token: string; delivery: number; due: number; commit?: string }
type Baseline = { kind: "baseline"; token: string; sample: Sample | null }
type Result = { kind: "result"; token: string; sample: Sample | null; verdict: GoalView["verdict"] }
type Row = Attachment | Anchor | Baseline | Result

// Each checkpoint is immutable. A delayed write from another scan cannot replace
// a later checkpoint, even when two processes overlap during a restart.
export type GoalStorage = {
  get(key: string): Row | undefined
  entries(): [string, Row][]
  create(key: string, row: Row): Promise<Row>
}
const storage: GoalStorage = {
  ...privateTable<Row>(namespace),
  create: (key, row) => createPrivateOnce(namespace, key, row),
}
const running = new Set<string>()
type Actor = Pick<Me, "id" | "owner">
function account(id: string): Actor | undefined {
  const user = get("user", id)
  if (user && id !== "ichor-try") return { id, owner: user.role === "owner" && (id === "owner" || isOwnerEmail(user.email)) }
}
function owns(actor: Actor, project: string) {
  const p = get("project", project)
  return p && !p.archived && projectRole(actor, project) === "owner"
}
function linked(a: Attachment) {
  const q = get("quest", a.id)
  if (q && q.project === a.project && q.at === a.created) return q
}
function eligible(q: Quest) {
  return !q.joined && !q.reviewOnly && !q.report && !q.undo && !q.backWanted && q.state !== "stopped"
}
function delivered(q: Quest, now: number) {
  const end = q.ended
  if (eligible(q) && q.state === "delivered" && end && Number.isSafeInteger(end) && end >= q.at && end <= now) return end
}

type Option = { id: string; label: string }
export type GoalMetrics = {
  options(actor: Actor, project: string): Option[]
  read(actor: Actor, quest: Quest, metric: string, period: "baseline" | "outcome"): Promise<Sample | null>
}

export const historyMetrics: GoalMetrics = {
  options: actor => approvedMetrics.filter(m => m.eligibility === "global-owner" && actor.owner),
  async read(actor, target, metric, period) {
    if (!actor.owner) return null
    const project = target.project
    const quests = all("quest").filter(q => q.project === project)
    const ids = new Set(quests.map(q => q.id))
    return sampleMetric(metric, target, period, {
      owner: actor.owner, project, quests, tasks: all("task").filter(t => ids.has(t.quest)),
      receipts: quests.flatMap(q => etaReceipts(q.id)),
    }) ?? null
  },
}

export function makeReleaseGoals(metrics: GoalMetrics, store = storage, clock = Date.now) {
  function options(actor: Actor, project: string) {
    const user = account(actor.id)
    if (!user || user.owner !== actor.owner || !owns(actor, project)) return []
    return metrics.options(actor, project).filter(o => approvedMetrics.some(m => m.id === o.id)).map(({ id, label }) => ({ id, label }))
  }

  async function attach(id: string, actor: Me, metric: string) {
    const q = get("quest", id)
    if (!q || actor.trying || !eligible(q) || !options(actor, q.project).some(o => o.id === metric)) return 403
    const key = keyOf(q)
    if (store.get(key)) return 409
    const token = crypto.randomUUID()
    const winner = await store.create(key, {
      kind: "attachment", id, project: q.project, created: q.at, requester: actor.id, metric, token,
    })
    if (winner.kind !== "attachment" || winner.token !== token) return 409
    return linked(winner) && options(actor, q.project).some(o => o.id === metric) ? 200 : 403
  }

  async function advance(key: string, a: Attachment, now: number) {
    const q = linked(a)
    const end = q && delivered(q, now)
    if (!q || !end || store.get(key + ":result") || store.get(key)?.token !== a.token) return
    const anchorKey = key + ":anchor"
    const anchor = store.get(anchorKey) ?? await store.create(anchorKey, {
      kind: "anchor", token: a.token, delivery: end, due: end + week, commit: q.commit,
    })
    if (anchor.kind !== "anchor" || anchor.token !== a.token || anchor.commit !== q.commit || anchor.delivery !== end || anchor.due !== end + week) return
    const current = () => {
      const quest = linked(a), saved = store.get(key), stored = store.get(anchorKey)
      return saved?.kind === "attachment" && saved.token === a.token && quest && delivered(quest, now) === end &&
        stored?.kind === "anchor" && stored.token === a.token && stored.delivery === end && stored.commit === quest.commit
    }
    function requester() {
      const actor = account(a.requester)
      if (current() && actor && options(actor, a.project).some(o => o.id === a.metric)) return actor
    }
    const sample = async (period: "baseline" | "outcome") => {
      const actor = requester()
      if (!actor) return null
      try {
        const value = await metrics.read(actor, q, a.metric, period)
        return requester() ? value : null
      } catch {
        return null
      }
    }
    const baseKey = key + ":baseline"
    let base = store.get(baseKey)
    if (!base) {
      const value = await sample("baseline")
      if (!current()) return
      base = await store.create(baseKey, { kind: "baseline", token: a.token, sample: value })
    }
    if (base.kind !== "baseline" || base.token !== a.token || now < anchor.due || store.get(key + ":result")) return
    const outcome = await sample("outcome")
    if (!current()) return
    await store.create(key + ":result", {
      kind: "result", token: a.token, sample: outcome, verdict: compareGoal(a.metric, base.sample ?? undefined, outcome ?? undefined),
    })
  }

  async function tick(now = clock()) {
    if (automationPaused || manualOnly) return
    for (const [key, row] of store.entries()) {
      if (row.kind !== "attachment" || key !== keyOf(row) || running.has(key) || store.get(key + ":result")) continue
      running.add(key)
      try { await advance(key, row, now) }
      finally { running.delete(key) }
    }
  }

  function view(id: string, actor: Me) {
    const q = get("quest", id)
    if (!q || actor.trying) return
    const available = options(actor, q.project)
    if (!available.length) return
    const key = keyOf(q), a = store.get(key)
    if (!a) return { options: available, goal: null, canAttach: eligible(q) }
    if (a.kind !== "attachment" || !linked(a) || !available.some(o => o.id === a.metric)) return
    const goal: GoalView = { metric: a.metric, verdict: "waiting" }
    const anchor = store.get(key + ":anchor")
    const base = store.get(key + ":baseline"), result = store.get(key + ":result")
    if (!eligible(q)) goal.verdict = "unavailable"
    else if (anchor) {
      if (anchor.kind !== "anchor" || anchor.token !== a.token || anchor.delivery !== delivered(q, clock()) ||
        anchor.commit !== q.commit || anchor.due !== anchor.delivery + week) goal.verdict = "unavailable"
      else {
        goal.deliveredAt = anchor.delivery
        goal.dueAt = anchor.due
        goal.verdict = "scheduled"
        if (base?.kind === "baseline" && base.token === a.token) {
          if (base.sample) goal.baseline = base.sample.sample
          else goal.verdict = "unavailable"
          if (result?.kind === "result" && result.token === a.token) {
            goal.verdict = result.verdict
            if (result.sample) goal.outcome = result.sample.sample
          }
        }
      }
    }
    return { options: available, goal, canAttach: false }
  }
  return { attach, view, tick }
}

export const releaseGoals = makeReleaseGoals(historyMetrics)
export const tickReleaseGoals = (now = Date.now()) => releaseGoals.tick(now)
