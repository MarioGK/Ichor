/** The order in which quests begin. */
import { projectOrder } from "../project-first.ts"
import { onlyQuestions } from "../ask.ts"
import { compareLine, decideLine, type LineQuest } from "../line.ts"
import { rentWait } from "../rent-money.ts"
import { agentCapacity, clearFirstClaim } from "../servers.ts"
import { openWait, WAIT_PLACE } from "../status.ts"
import { all, get, save } from "../store.ts"
import { classifyWait, nextQuestWait } from "../waits.ts"
import { isLeftover } from "../leftovers.ts"
import { buildsOnNumbers, orderGroup, syncFirstPlan } from "../first.ts"
import { reviewDecision } from "../review-only.ts"
import { type Kept, type KeptTask, fresh, hasBegun, hasLiveAgent } from "./kept.ts"
import { type Event, move, closeWait } from "./record.ts"
import { buildsOnWhy, holdBehind } from "./builds-on.ts"
import { resumeClock } from "./waiting-clock.ts"

export function lineSnapshot(): { quests: Kept[]; lineQuests: LineQuest[]; byId: Map<string, Kept>; byProjectN: Map<string, Kept> } {
  const archived = new Set(all("project").filter(p => p.archived).map(p => p.id))
  const tasksByQuest = new Map<string, KeptTask[]>()
  for (const t of all("task")) {
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }
  const quests = all("quest") as Kept[]
  const byId = new Map<string, Kept>()
  const byProjectN = new Map<string, Kept>()
  const lineQuests: LineQuest[] = []
  for (const q of quests) {
    byId.set(q.id, q)
    byProjectN.set(`${q.project}:${q.n}`, q)
    const tasks = tasksByQuest.get(q.id) ?? []
    const begun = hasBegun(q, tasks) || q.began !== undefined
    const taskFiles = tasks.flatMap(t => t.role === "scout" ? [] : t.files ?? [])
    const files = q.files?.length || taskFiles.length ? [...new Set([...(q.files ?? []), ...taskFiles])] : undefined
    lineQuests.push({
      id: q.id,
      n: q.n,
      project: q.project,
      state: q.state,
      at: q.at,
      priority: q.priority ?? "normal",
      ended: q.ended,
      ready: q.ready,
      pushed: q.pushed,
      files,
      tasks: tasks.length,
      open: tasks.filter(t => t.state !== "done").length,
      hard: q.plan?.hard,
      begun,
      liveAgent: begun && hasLiveAgent(q, tasks),
      waitingOnOwner: q.wait?.owner,
      pendingBuilder: tasks.some(t => t.state === "waiting" && t.workerStart),
      resuming: q.resuming,
      replanned: !!q.replanned,
      anyway: q.anyway,
      low: isLeftover(q),
      behind: q.behind,
      buildsOn: q.small || reviewDecision(q, tasks) ? [] : buildsOnNumbers(q),
      after: q.after,
      projectFirst: q.projectFirst,
      first: q.first,
      firstFor: q.firstFor,
      archived: archived.has(q.project),
      onlyQuestions: onlyQuestions(q, tasks),
      small: !!q.small,
    })
  }
  return { quests, lineQuests, byId, byProjectN }
}

export function holdRoom(q: Kept, now: number) {
  const curWait = openWait(q), place = rentWait(q.project) ?? WAIT_PLACE
  const waitEv: Event[] = !curWait.open || curWait.cause !== "room"
    ? [{ what: "waits", cause: "room", why: place }]
    : []
  const info = classifyWait({ ...q, behind: undefined }, { wait: place, cause: "room" }, get("settings", "main"))
  const wState = nextQuestWait(q, info, now)
  const keepReset = !!(q.behind?.length || q.resetBranch)
  if (
    q.ready === undefined
    || !!q.behind?.length
    || !!q.behindStuck?.length
    || !!q.behindOwner?.length
    || !!q.behindStopped?.length
    || (keepReset && !q.resetBranch)
    || q.why !== place
    || q.wants
    || waitEv.length
    || wState.changed
    || !q.wait
  ) {
    move(q, {
      ...resumeClock(q, now),
      ...(q.ready === undefined && { ready: now }),
      ...(keepReset && { resetBranch: true }),
      behind: undefined,
      behindStuck: undefined,
      behindOwner: undefined,
      behindStopped: undefined,
      why: place,
      wait: wState.wait,
      waitSeq: wState.waitSeq,
    }, ...waitEv)
  }
}

/** Refreshes the single "This one first" mark and decides once per tick which unbegun `working` quests may begin and which wait. */
export function admitLine() {
  const now = Date.now()
  const { lineQuests, byId, byProjectN } = lineSnapshot()
  const sync = syncFirstPlan(lineQuests)
  if (sync.updates.length) {
    const lineById = new Map(lineQuests.map(x => [x.id, x]))
    for (const u of sync.updates) {
      const cur = fresh(byId.get(u.id)!)
      if (!cur) continue
      const saved = save("quest", { ...cur, first: u.first, firstFor: u.firstFor } as Kept) as Kept
      byId.set(saved.id, saved)
      byProjectN.set(`${saved.project}:${saved.n}`, saved)
      const lq = lineById.get(u.id)
      if (lq) { lq.first = u.first; lq.firstFor = u.firstFor }
    }
  }
  if (!sync.markedId) clearFirstClaim()
  const decisions = decideLine(lineQuests, {
    now,
    agentsFit: pid => {
      const p = get("project", pid)
      return p ? agentCapacity(p) : 0
    },
  })
  for (const d of decisions) {
    const q = fresh(byId.get(d.id)!)
    if (!q || (!q.resuming && (q.state !== "working" || q.began !== undefined))) continue
    if (d.action === "admit" && q.resuming) {
      move(q, { ...resumeClock(q, now), ...(q.began === undefined && { began: now }), resuming: undefined, behind: undefined, behindStuck: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
    } else if (d.action === "admit") {
      const needsReset = !!(q.behind?.length || q.resetBranch || q.moved)
      move(q, {
        ...resumeClock(q, now),
        began: now,
        ...(q.ready === undefined && { ready: now }),
        ...(needsReset && { resetBranch: true }),
        ...(q.firstFor !== undefined && { firstFor: undefined }),
        behind: undefined,
        behindStuck: undefined,
        behindOwner: undefined,
        behindStopped: undefined,
        why: undefined,
      }, ...closeWait(q))
    } else if (d.action === "named") {
      const blockers = d.blockers.map(n => byProjectN.get(`${q.project}:${n}`)).filter((o): o is Kept => !!o)
      const why = buildsOnWhy(blockers)
      if (blockers.length) holdBehind(q, blockers, { why, recordWaited: true, ...(q.ready === undefined && { ready: now }) })
    } else {
      holdRoom(q, now)
    }
  }
  const orderedGroupIds = sync.groupIds.size
    ? orderGroup(
        lineQuests.filter(x => sync.groupIds.has(x.id)),
        lineQuests,
        (a, b) => compareLine(a, b, now),
      ).map(x => x.id)
    : []
  // Rank pending starts from the same snapshot, including already admitted quests
  // competing for their next builder. A live Leader only needs to be polled.
  const starts = lineQuests.filter(q => !q.archived && !q.small && !sync.groupIds.has(q.id) && (
    q.state === "posted" || (q.state === "planning" && !byId.get(q.id)?.leader) ||
    (q.state === "working" && q.open)
  )).sort((a, b) => compareLine(a, b, now))
  return { orderedGroupIds, groupIds: sync.groupIds, starts: projectOrder(starts, lineQuests) }
}
