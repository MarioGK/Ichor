// --- GodGlance ---
import { overAt } from "../../../clock.ts"
import type { Leader, Message, Project, Quest, Routine, Server, Settings, Task, User } from "../../../types.ts"
import { counts, formatCountLine, type ScopeCounts } from "../../counts.ts"
import type { GodGlance, QuestGlance, Stat, Tone } from "../types.ts"
import { getCachedEtaModel, questGlanceInternal } from "./quest.ts"
import {
  countSlots,
  EMPTY_MESSAGES,
  EMPTY_ROUTINES,
  EMPTY_USERS,
  type GodGlanceCtx,
  sameArray,
  TIME_BUCKET_MS,
} from "./shared.ts"
import { plural, shortModel } from "./text.ts"

type GodCacheEntry = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects: readonly Project[] | undefined
  messages: readonly Message[]
  users: readonly User[]
  leaders: readonly Leader[]
  servers: readonly Server[]
  routines: readonly Routine[]
  settings: Settings | undefined
  guest: boolean
  owner: boolean
  member: string | undefined
  bucket: number
  value: GodGlance
}
const godCache = new WeakMap<Project, GodCacheEntry>()

function buildGodLine(
  project: Project,
  scope: ScopeCounts,
  deliveredCount: number,
  guest: boolean,
): string {
  if (project.archived) return "This workspace is archived."
  const summary = formatCountLine(scope, { guest })
  if (summary) return summary
  if (deliveredCount > 0) return `All quiet. ${plural(deliveredCount, "quest")} delivered.`
  return "All quiet. No quests yet."
}

/** Projects a workspace (God) and all of its quests into a GodGlance. */
export function godGlance(project: Project, ctx: GodGlanceCtx): GodGlance {
  const now = ctx.now ?? Date.now()
  const guest = !!ctx.guest
  const owner = ctx.owner !== false
  const member = !guest && !owner ? ctx.member : undefined
  const leaders = ctx.leaders ?? []
  const servers = ctx.servers ?? []
  const messages = ctx.messages ?? EMPTY_MESSAGES
  const users = ctx.users ?? EMPTY_USERS
  const routines = ctx.routines ?? EMPTY_ROUTINES
  const settings = ctx.settings
  const bucket = Math.floor(now / TIME_BUCKET_MS)

  const hit = godCache.get(project)
  if (
    hit
    && hit.guest === guest
    && hit.owner === owner
    && hit.member === member
    && hit.bucket === bucket
    && hit.settings === settings
    && (hit.projects === ctx.projects || (!!hit.projects && !!ctx.projects && sameArray(hit.projects, ctx.projects)))
    && sameArray(hit.quests, ctx.quests)
    && sameArray(hit.tasks, ctx.tasks)
    && sameArray(hit.messages, messages)
    && sameArray(hit.users, users)
    && sameArray(hit.leaders, leaders)
    && sameArray(hit.servers, servers)
    && sameArray(hit.routines, routines)
  ) {
    return hit.value
  }

  const allCounts = counts({
    projects: ctx.projects ?? [project],
    quests: ctx.quests,
    tasks: ctx.tasks,
    messages,
    users,
    leaders,
    routines,
    settings,
    guest,
    owner,
    ...(member ? { member } : {}),
    now,
  })
  const scope = allCounts.forProject(project.id)

  const pQuests: Quest[] = []
  const questByN = new Map<number, Quest>()
  const pQuestIds = new Set<string>()
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    if (q.project !== project.id) continue
    pQuests.push(q)
    pQuestIds.add(q.id)
    questByN.set(q.n, q)
  }

  const tasksByQuest = new Map<string, Task[]>()
  for (let i = 0; i < ctx.tasks.length; i++) {
    const t = ctx.tasks[i]!
    if (!pQuestIds.has(t.quest)) continue
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  const leaderById = new Map<string, Leader>()
  let activeLeaders = 0
  for (let i = 0; i < leaders.length; i++) {
    const l = leaders[i]!
    leaderById.set(l.id, l)
    if (l.project === project.id && !l.archived) activeLeaders++
  }

  const model = getCachedEtaModel(pQuests, ctx.tasks, project.id, tasksByQuest, now)
  const slots = countSlots(servers)

  pQuests.sort((a, b) => (overAt(b) ?? b.at) - (overAt(a) ?? a.at) || b.n - a.n)

  const you: QuestGlance[] = []
  const running: QuestGlance[] = []
  const waiting: QuestGlance[] = []
  const lately: QuestGlance[] = []

  let deliveredCount = 0

  for (let i = 0; i < pQuests.length; i++) {
    const q = pQuests[i]!
    const qTasks = tasksByQuest.get(q.id) ?? []
    const leader = q.hero ? leaderById.get(q.hero) : undefined
    const g = questGlanceInternal(q, qTasks, project, leader, questByN, tasksByQuest, model, slots, now, guest)
    const group = allCounts.questGroup.get(q.id)

    if (q.state === "delivered" || q.state === "stopped" || group === "done") {
      if (q.state === "delivered") deliveredCount++
      lately.push(g)
    } else if (group === "you") {
      you.push(g)
    } else if (group === "run") {
      running.push(g)
    } else {
      waiting.push(g)
    }
  }

  const youCount = guest ? scope.forOwner : scope.needsYou
  const runCount = scope.running
  const waitCount = scope.waiting
  const activeAgents = scope.agentsCount

  let tone: Tone
  if (project.archived) tone = "calm"
  else if (you.some(g => g.tone === "bad")) tone = "bad"
  else if (youCount > 0) tone = "you"
  else if (runCount > 0) tone = "run"
  else if (waitCount > 0) tone = "wait"
  else if (deliveredCount > 0) tone = "done"
  else tone = "calm"

  const openTotal = you.length + running.length + waiting.length
  const stats: Stat[] = [
    {
      key: "open",
      name: "Open",
      value: String(openTotal),
      tip: `${plural(openTotal, "open quest")} in ${project.name}.`,
      ...(openTotal > 0 && { tone: youCount ? "you" : runCount ? "run" : "wait" }),
    },
    ...(!guest
      ? [{
          key: "agents",
          name: "Agents",
          value: String(activeAgents),
          tip: `${plural(activeAgents, "agent")} working in ${project.name} right now.`,
          ...(activeAgents > 0 && { tone: "run" as Tone }),
        }]
      : []),
    {
      key: "delivered",
      name: "Delivered",
      value: String(deliveredCount),
      tip: `${plural(deliveredCount, "quest")} delivered in ${project.name}.`,
      ...(deliveredCount > 0 && { tone: "done" }),
    },
  ]
  if (model.medianWorkMin !== undefined) {
    const m = Math.max(1, Math.round(model.medianWorkMin))
    stats.push({
      key: "median",
      name: "Usual",
      value: `${m}m`,
      tip: `Usual working time of delivered quests is ${m} minutes.`,
    })
  }
  if (!guest) {
    const godModel = shortModel(project.models.god)
    if (godModel) {
      stats.push({
        key: "model",
        name: "God model",
        value: godModel,
        tip: `Model used by ${project.name}'s God: ${godModel}.`,
      })
    }
  }
  if (activeLeaders > 0) {
    stats.push({
      key: "leaders",
      name: "Leaders",
      value: String(activeLeaders),
      tip: `${plural(activeLeaders, "active Leader")} in ${project.name}.`,
    })
  }

  const value: GodGlance = {
    id: project.id,
    name: project.name,
    tone,
    line: buildGodLine(project, scope, deliveredCount, guest),
    you,
    running,
    waiting,
    lately,
    stats,
  }

  godCache.set(project, {
    quests: ctx.quests,
    tasks: ctx.tasks,
    projects: ctx.projects,
    messages,
    users,
    leaders,
    servers,
    routines,
    settings,
    guest,
    owner,
    member,
    bucket,
    value,
  })
  return value
}
