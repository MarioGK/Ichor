// --- QuestGlance cache, ETA cache, and projection ---
import { estimateEta, etaModel, type EtaModel } from "../../../eta.ts"
import type { ModelNames } from "../../../model-words.ts"
import { lookOnly } from "../../../status.ts"
import type { Leader, Project, Quest, Task } from "../../../types.ts"
import type { Line, QuestGlance } from "../types.ts"
import { getAnalysis } from "./analyze.ts"
import { buildDoing } from "./quest-doing.ts"
import { buildDone, buildLeft } from "./quest-lines.ts"
import { buildStateLabel, buildWhy, pickGets } from "./quest-text.ts"
import { buildProgress, buildQuestStats, buildYou } from "./quest-you.ts"
import { countSlots, type QuestGlanceCtx, sameArray, TIME_BUCKET_MS } from "./shared.ts"
import { oneLine } from "./text.ts"

type QuestCacheEntry = {
  modelNames?: ModelNames
  project?: Project
  guest: boolean
  tasks: readonly Task[]
  leader?: Leader
  behindKey: string
  etaModel?: EtaModel
  slots: number
  bucket: number
  value: QuestGlance
}
const questCache = new WeakMap<Quest, QuestCacheEntry>()

type EtaCacheEntry = { delivered: Quest[]; tasks: Task[]; model: EtaModel }
const etaByProject = new Map<string, EtaCacheEntry>()

export function getCachedEtaModel(
  quests: readonly Quest[],
  tasks: readonly Task[],
  project?: string,
  tasksByQuest?: Map<string, Task[]>,
  now?: number,
): EtaModel {
  const key = project ?? "__all__"
  const delivered: Quest[] = []
  const delivTasks: Task[] = []
  if (tasksByQuest) {
    for (let i = 0; i < quests.length; i++) {
      const q = quests[i]!
      if ((!project || q.project === project) && q.state === "delivered") {
        delivered.push(q)
        const qt = tasksByQuest.get(q.id)
        if (qt) for (let j = 0; j < qt.length; j++) delivTasks.push(qt[j]!)
      }
    }
  } else {
    const delivIds = new Set<string>()
    for (let i = 0; i < quests.length; i++) {
      const q = quests[i]!
      if ((!project || q.project === project) && q.state === "delivered") {
        delivered.push(q)
        delivIds.add(q.id)
      }
    }
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (delivIds.has(t.quest)) delivTasks.push(t)
    }
  }
  const hit = etaByProject.get(key)
  if (hit && sameArray(hit.delivered, delivered) && sameArray(hit.tasks, delivTasks)) return hit.model
  const model = etaModel(delivered, delivTasks, project, tasksByQuest, { now })
  if (etaByProject.size > 64) etaByProject.clear()
  etaByProject.set(key, { delivered, tasks: delivTasks, model })
  return model
}

export function questGlanceInternal(
  q: Quest,
  qTasks: readonly Task[],
  project: Project | undefined,
  leader: Leader | undefined,
  questByN: Map<number, Quest> | undefined,
  tasksByQuest: Map<string, Task[]> | undefined,
  model: EtaModel | undefined,
  slots: number,
  now: number,
  guest: boolean,
  modelNames?: ModelNames,
): QuestGlance {
  const closed = q.state === "delivered" || q.state === "stopped"
  const bucket = closed ? 0 : Math.floor(now / TIME_BUCKET_MS)
  let behindKey = ""
  if (!guest && q.behind?.length && questByN) {
    for (let i = 0; i < q.behind.length; i++) {
      const n = q.behind[i]!
      const b = questByN.get(n)
      behindKey += `${n}:${b?.id ?? ""}:${b?.state ?? ""}:${b?.round ?? 0}|`
    }
  }

  const hit = questCache.get(q)
  if (
    hit
    && hit.project === project
    && hit.guest === guest
    && hit.modelNames === modelNames
    && hit.leader === leader
    && hit.behindKey === behindKey
    && hit.etaModel === model
    && hit.slots === slots
    && hit.bucket === bucket
    && sameArray(hit.tasks, qTasks)
  ) {
    return hit.value
  }

  const bucketNow = bucket ? bucket * TIME_BUCKET_MS : now
  const an = getAnalysis(q, qTasks, now)
  const live = !!project?.live
  const ask = project?.push === "ask"
  const archived = !!project?.archived
  const looks = !!q.report || lookOnly(qTasks)
  let { state, tone } = buildStateLabel(q, qTasks, an, { live: project?.live, archived, guest })
  if (looks && q.state === "delivered") state = "Answered"
  if (looks && state === "Being built") state = "Looking"
  const doing = buildDoing(q, qTasks, an, leader, { live, archived, guest })
  // Collapsed rows only read progress and active workers. Build the details
  // once on first use, using this projection's immutable inputs.
  let left: Line[] | undefined
  let done: Line[] | undefined
  let stats: QuestGlance["stats"] | undefined
  const you = buildYou(q, { live, archived, guest, modelNames, questByN, tasks: qTasks })
  const why = buildWhy(q, an, bucketNow, { guest, archived, questByN, tasksByQuest, model, slots })
  const eta = !guest && !archived && !looks && model ? estimateEta(q, qTasks, model, bucketNow, slots) : undefined
  const progress = buildProgress(q, qTasks)

  const value: QuestGlance = {
    ...(q.plan?.sigil && { sigil: q.plan.sigil }),
    id: q.id,
    n: q.n,
    title: oneLine(q.title) || `Quest ${q.n}`,
    gets: pickGets(q),
    tone,
    state,
    ...(eta && { eta }),
    now: doing,
    get left() {
      if (!left) {
        left = !looks ? buildLeft(q, qTasks, { ask, live, archived, guest })
          : closed ? [] : [{ key: "step-build", text: "Look for the answer", state: "now" }]
      }
      return left
    },
    get done() { return done ??= buildDone(q, qTasks, an) },
    ...(you && { you }),
    ...(why && { why }),
    progress,
    get stats() { return stats ??= buildQuestStats(q, qTasks, an, doing, { project, guest }) },
  }

  questCache.set(q, { project, guest, modelNames, tasks: qTasks, leader, behindKey, etaModel: model, slots, bucket, value })
  return value
}

/** Projects one Quest into a QuestGlance. Returns the same object when inputs did not change. */
export function questGlance(q: Quest, ctx: QuestGlanceCtx): QuestGlance {
  const now = ctx.now ?? Date.now()
  const guest = !!ctx.guest
  const qTasks = ctx.tasks.every(t => t.quest === q.id)
    ? ctx.tasks
    : ctx.tasks.filter(t => t.quest === q.id)
  const leader = q.hero ? ctx.leaders?.find(l => l.id === q.hero) : undefined
  let questByN: Map<number, Quest> | undefined
  let tasksByQuest: Map<string, Task[]> | undefined
  if (q.behind?.length && ctx.quests?.length) {
    questByN = new Map()
    const blockerIds = new Set<string>()
    for (let i = 0; i < ctx.quests.length; i++) {
      const o = ctx.quests[i]!
      if (o.project === q.project) {
        questByN.set(o.n, o)
        if (q.behind.includes(o.n)) blockerIds.add(o.id)
      }
    }
    if (blockerIds.size) {
      tasksByQuest = new Map()
      for (let i = 0; i < ctx.tasks.length; i++) {
        const t = ctx.tasks[i]!
        if (!blockerIds.has(t.quest)) continue
        const arr = tasksByQuest.get(t.quest)
        if (arr) arr.push(t)
        else tasksByQuest.set(t.quest, [t])
      }
    }
  }
  const model = ctx.etaModel ?? (ctx.quests?.length ? getCachedEtaModel(ctx.quests, ctx.tasks, q.project, undefined, now) : undefined)
  const slots = countSlots(ctx.servers)
  return questGlanceInternal(q, qTasks, ctx.project, leader, questByN, tasksByQuest, model, slots, now, guest, ctx.modelNames)
}
