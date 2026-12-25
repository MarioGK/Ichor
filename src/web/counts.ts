/**
 * One pure source of truth for quest, need and agent counts across all pages
 * (Menu, Start page, Board, PhoneBar, GodGlance, Servers).
 * No React, no fetch, no side effects. Memoized by document references so unchanged
 * inputs return the exact same object.
 */
import { inferCause } from "../history.ts"
import { openNeeds, type Need } from "../needs.ts"
import { isOwner } from "../rights.ts"
import { say, type StatusGroup } from "../status.ts"
import type {
  Leader,
  Message,
  Project,
  Quest,
  QuestState,
  Room,
  Routine,
  Run,
  Settings,
  Task,
  User,
} from "../types.ts"
import type { Doing } from "./game/types.ts"

export type CountGroup = StatusGroup

export type AgentEntry = Doing & {
  /** Plain description of what this agent is doing (same as `does`). */
  what: string
  projectId: string
  projectName: string
  questId?: string
  questN?: number
  roomId?: string
  routineId?: string
  level?: number
  href: string
}

export type ScopeCounts = {
  /** Items needing the owner (= needs.length; always 0 for guests). */
  needsYou: number
  /** Quests waiting for the owner (for owners: quest needs in scope; for guests: asking/push?/stuck). */
  forOwner: number
  /** Running quests (= runningQuests.length). */
  running: number
  /** Waiting quests (= waitingQuests.length). */
  waiting: number
  /** Active agents (= agents.length; always 0 for guests). */
  agentsCount: number
  /** All open needs in this scope (empty for guests). */
  needs: Need[]
  /** Open needs that are not quests (God questions, unread notes, money). */
  otherNeeds: Need[]
  /** Quests in the "you" group. */
  youQuests: Quest[]
  /** Quests in the "run" group. */
  runningQuests: Quest[]
  /** Quests in the "wait" group. */
  waitingQuests: Quest[]
  /** Delivered and stopped quests in this scope. */
  doneQuests: Quest[]
  /** Live agents in this scope, oldest first (empty for guests). */
  agents: AgentEntry[]
}

export type Counts = {
  all: ScopeCounts
  byProject: Map<string, ScopeCounts>
  byRoom: Map<string, ScopeCounts>
  questGroup: Map<string, CountGroup>
  hasMoney: boolean
  forProject: (projectId: string) => ScopeCounts
  forRoom: (roomId: string) => ScopeCounts
}

export type CountsInput = {
  projects: readonly Project[]
  rooms?: readonly Room[]
  quests: readonly Quest[]
  tasks: readonly Task[]
  messages?: readonly Message[]
  users?: readonly User[]
  leaders?: readonly Leader[]
  routines?: readonly Routine[]
  settings?: Settings
  guest?: boolean
  owner?: boolean
  now?: number
}

export type LiveLike = {
  project: readonly Project[]
  room: readonly Room[]
  quest: readonly Quest[]
  task: readonly Task[]
  message: readonly Message[]
  user: readonly User[]
  leader: readonly Leader[]
  routine: readonly Routine[]
  settings: readonly Settings[]
  me?: User
}

const TIME_BUCKET_MS = 60_000
const MAX_LABEL = 90
const EMPTY_ROOMS: readonly Room[] = []
const EMPTY_MESSAGES: readonly Message[] = []
const EMPTY_USERS: readonly User[] = []
const EMPTY_LEADERS: readonly Leader[] = []
const EMPTY_ROUTINES: readonly Routine[] = []
const EMPTY_TASKS: Task[] = []

/** Quest states whose runs do not count as active agents, matching work() in src/servers.ts. */
const OVER_AGENT_STATES = new Set<QuestState>(["delivered", "stopped", "stuck", "paused", "going"])

const EMPTY_SCOPE: ScopeCounts = Object.freeze({
  needsYou: 0,
  forOwner: 0,
  running: 0,
  waiting: 0,
  agentsCount: 0,
  needs: [],
  otherNeeds: [],
  youQuests: [],
  runningQuests: [],
  waitingQuests: [],
  doneQuests: [],
  agents: [],
})

function hashStr(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

function godSigil(id: string): number {
  return (hashStr(id) % 12) + 1
}

function oneLine(s: string): string {
  if (!s) return ""
  if (!s.includes("\n") && !s.includes("\r") && !s.includes("\t") && !s.includes("  ")) return s.trim()
  return s.replace(/\s+/g, " ").trim()
}

function clip(text: string, max = MAX_LABEL): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  const cut = s.slice(0, max - 1)
  const sp = cut.lastIndexOf(" ")
  return `${(sp > 10 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

function shortModel(raw?: string): string | undefined {
  const s = oneLine(raw ?? "")
  if (!s) return undefined
  const last = s.slice(s.lastIndexOf("/") + 1)
  const colon = last.lastIndexOf(":")
  return colon > 0 ? `${last.slice(0, colon)} (${last.slice(colon + 1)})` : last
}

function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function makeScope(): ScopeCounts {
  return {
    needsYou: 0,
    forOwner: 0,
    running: 0,
    waiting: 0,
    agentsCount: 0,
    needs: [],
    otherNeeds: [],
    youQuests: [],
    runningQuests: [],
    waitingQuests: [],
    doneQuests: [],
    agents: [],
  }
}

function isJoinTask(t: Task, q: Quest): boolean {
  if (/bring it together|what others changed|\bjoin\b/i.test(t.title)) return true
  if (t.role !== "repair" || /repair what the (?:angel|short check) found/i.test(t.title)) return false
  if (t.state === "done") return false
  const evs = q.events ?? []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    if (e.what === "back") return inferCause(e) === "merge"
    if (e.what === "planned" || e.what === "posted") break
  }
  return false
}

function finalizeScope(s: ScopeCounts, guest: boolean): void {
  if (s.agents.length > 1) s.agents.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key))
  s.needsYou = guest ? 0 : s.needs.length
  s.forOwner = s.youQuests.length
  s.running = s.runningQuests.length
  s.waiting = s.waitingQuests.length
  s.agentsCount = guest ? 0 : s.agents.length
}

/** Exact three-word count summary ("3 need you · 10 running · 14 waiting"), omitting zeros. */
export function formatCountLine(
  scope: Pick<ScopeCounts, "needsYou" | "forOwner" | "running" | "waiting">,
  opts?: { guest?: boolean; sep?: string },
): string {
  const sep = opts?.sep ?? " · "
  const parts: string[] = []
  if (opts?.guest) {
    if (scope.forOwner > 0) parts.push(`${scope.forOwner} for the owner`)
  } else if (scope.needsYou > 0) {
    parts.push(scope.needsYou === 1 ? "1 needs you" : `${scope.needsYou} need you`)
  }
  if (scope.running > 0) parts.push(`${scope.running} running`)
  if (scope.waiting > 0) parts.push(`${scope.waiting} waiting`)
  return parts.join(sep)
}

/** Plain label for a needs-you count ("1 needs you" / "N need you"). */
export const needsLabel = (n: number): string => (n === 1 ? "1 needs you" : `${n} need you`)

/** Plain label for an agent count ("1 agent" / "N agents"). */
export const agentsLabel = (n: number): string => (n === 1 ? "1 agent" : `${n} agents`)

type CacheEntry = {
  projects: readonly Project[]
  rooms: readonly Room[]
  quests: readonly Quest[]
  tasks: readonly Task[]
  messages: readonly Message[]
  users: readonly User[]
  leaders: readonly Leader[]
  routines: readonly Routine[]
  settings: Settings | undefined
  guest: boolean
  owner: boolean
  bucket: number
  value: Counts
}

const CACHE_LIMIT = 8
const cache: CacheEntry[] = []

/** Computes all quest, need and agent counts for all Gods, every God and every room. */
export function counts(input: CountsInput): Counts {
  const projects = input.projects
  const rooms = input.rooms ?? EMPTY_ROOMS
  const quests = input.quests
  const tasks = input.tasks
  const messages = input.messages ?? EMPTY_MESSAGES
  const users = input.users ?? EMPTY_USERS
  const leaders = input.leaders ?? EMPTY_LEADERS
  const routines = input.routines ?? EMPTY_ROUTINES
  const settings = input.settings
  const guest = !!input.guest
  const owner = input.owner !== false
  const now = input.now ?? Date.now()
  const bucket = Math.floor(now / TIME_BUCKET_MS)

  for (let i = cache.length - 1; i >= 0; i--) {
    const hit = cache[i]!
    if (
      hit.guest === guest
      && hit.owner === owner
      && hit.bucket === bucket
      && hit.settings === settings
      && sameArray(hit.projects, projects)
      && sameArray(hit.rooms, rooms)
      && sameArray(hit.quests, quests)
      && sameArray(hit.tasks, tasks)
      && sameArray(hit.messages, messages)
      && sameArray(hit.users, users)
      && sameArray(hit.leaders, leaders)
      && sameArray(hit.routines, routines)
    ) {
      return hit.value
    }
  }

  const all = makeScope()
  const byProject = new Map<string, ScopeCounts>()
  const byRoom = new Map<string, ScopeCounts>()
  const questGroup = new Map<string, CountGroup>()

  const projectById = new Map<string, Project>()
  const archivedProjects = new Set<string>()
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i]!
    projectById.set(p.id, p)
    if (p.archived) archivedProjects.add(p.id)
    else byProject.set(p.id, makeScope())
  }

  const roomById = new Map<string, Room>()
  const archivedRooms = new Set<string>()
  for (let i = 0; i < rooms.length; i++) {
    const r = rooms[i]!
    roomById.set(r.id, r)
    if (r.archived) archivedRooms.add(r.id)
    byRoom.set(r.id, makeScope())
  }

  const getProjectScope = (pid: string): ScopeCounts | undefined => {
    if (archivedProjects.has(pid)) return undefined
    let sc = byProject.get(pid)
    if (!sc) { sc = makeScope(); byProject.set(pid, sc) }
    return sc
  }

  const getRoomScope = (rid: string): ScopeCounts => {
    let sc = byRoom.get(rid)
    if (!sc) { sc = makeScope(); byRoom.set(rid, sc) }
    return sc
  }

  const leaderById = new Map<string, Leader>()
  for (let i = 0; i < leaders.length; i++) {
    const l = leaders[i]!
    leaderById.set(l.id, l)
  }

  const tasksByQuest = new Map<string, Task[]>()
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]!
    let arr = tasksByQuest.get(t.quest)
    if (!arr) { arr = []; tasksByQuest.set(t.quest, arr) }
    arr.push(t)
  }

  const titleByProject = new Map<string, Map<number, string>>()
  const questById = new Map<string, Quest>()
  for (let i = 0; i < quests.length; i++) {
    const q = quests[i]!
    questById.set(q.id, q)
    if (q.n !== undefined) {
      let m = titleByProject.get(q.project)
      if (!m) { m = new Map(); titleByProject.set(q.project, m) }
      m.set(q.n, q.title)
    }
  }

  // 1. Quests: classified strictly by say(q, qTasks, opts).group.
  // Archived workspaces count nowhere. A quest in an archived room that would need the owner counts as waiting.
  const bucketNow = bucket * TIME_BUCKET_MS
  const pushQuest = (scope: ScopeCounts, group: CountGroup, q: Quest) => {
    if (group === "you") scope.youQuests.push(q)
    else if (group === "run") scope.runningQuests.push(q)
    else if (group === "wait") scope.waitingQuests.push(q)
    else scope.doneQuests.push(q)
  }

  for (let i = 0; i < quests.length; i++) {
    const q = quests[i]!
    if (archivedProjects.has(q.project) || (q as { archived?: number }).archived) continue
    const p = projectById.get(q.project)
    const qTasks = tasksByQuest.get(q.id) ?? EMPTY_TASKS
    const tMap = titleByProject.get(q.project)
    const st = say(q, qTasks, {
      guest,
      ask: p ? p.push === "ask" : undefined,
      live: !!p?.live,
      archived: false,
      title: tMap ? n => tMap.get(n) : undefined,
      now: bucketNow,
    })
    let group: CountGroup = st.group
    if (group === "you" && q.room && archivedRooms.has(q.room)) {
      group = "wait"
    }
    questGroup.set(q.id, group)
    pushQuest(all, group, q)
    const pScope = getProjectScope(q.project)
    if (pScope) pushQuest(pScope, group, q)
    if (q.room) pushQuest(getRoomScope(q.room), group, q)
  }

  // 2. Needs you: openNeeds() for each scope (empty for guests; money counts only in All Gods).
  let hasMoney = false
  if (!guest) {
    const needTasks: Task[] = []
    for (let i = 0; i < all.youQuests.length; i++) {
      const qt = tasksByQuest.get(all.youQuests[i]!.id)
      if (qt) for (let j = 0; j < qt.length; j++) needTasks.push(qt[j]!)
    }
    const needsList = openNeeds({
      quests,
      tasks: needTasks,
      messages,
      projects,
      rooms,
      users,
      settings,
    })
    for (let i = 0; i < needsList.length; i++) {
      const n = needsList[i]!
      // Questions and money wait for the owner; a member has what a quest waits for them with.
      if (!owner && (!n.quest || n.kind === "question" || n.kind === "unread")) continue
      if (n.kind === "money") hasMoney = true
      all.needs.push(n)
      if (!n.quest) all.otherNeeds.push(n)
      if (n.project) {
        const pScope = getProjectScope(n.project)
        if (pScope) {
          pScope.needs.push(n)
          if (!n.quest) pScope.otherNeeds.push(n)
        }
      }
      if (n.room && !archivedRooms.has(n.room)) {
        const rScope = getRoomScope(n.room)
        rScope.needs.push(n)
        if (!n.quest) rScope.otherNeeds.push(n)
      }
    }
  }

  // 3. Agents: unended runs deduplicated by (server, thread), matching work() in src/servers.ts.
  // Excludes archived workspaces, Ichor internal steps, and runs of delivered/stopped/stuck/paused/going quests.
  if (!guest) {
    const seenRuns = new Set<string>()
    const addAgent = (run: Run | undefined, fallbackKey: string, build: () => Omit<AgentEntry, "what">) => {
      if (!run || run.ended !== undefined) return
      const dedup = run.thread ? `${run.server || ""}\0${run.thread}` : fallbackKey
      if (seenRuns.has(dedup)) return
      seenRuns.add(dedup)
      const base = build()
      const entry: AgentEntry = { ...base, what: base.does }
      all.agents.push(entry)
      const pScope = getProjectScope(entry.projectId)
      if (pScope) pScope.agents.push(entry)
      if (entry.roomId) getRoomScope(entry.roomId).agents.push(entry)
    }

    // 3a. God answering & God reading in rooms (halls)
    for (let i = 0; i < projects.length; i++) {
      const p = projects[i]!
      if (p.archived) continue
      const pSigil = godSigil(p.id)
      addAgent(p.god, `god:${p.id}`, () => ({
        key: `god:${p.id}`,
        who: p.name,
        sigil: pSigil,
        kind: "ichor",
        does: `${p.name}'s God is answering`,
        since: p.god!.started,
        model: shortModel(p.god!.model),
        server: p.god!.server,
        projectId: p.id,
        projectName: p.name,
        level: 5,
        href: `w/${p.id}`,
      }))

      if (p.halls) {
        for (const [roomId, run] of Object.entries(p.halls)) {
          if (archivedRooms.has(roomId)) continue
          const room = roomById.get(roomId)
          addAgent(run, `hall:${p.id}:${roomId}`, () => ({
            key: `hall:${p.id}:${roomId}`,
            who: p.name,
            sigil: pSigil,
            kind: "ichor",
            does: `Reading ${room?.name ?? "room"}`,
            since: run.started,
            model: shortModel(run.model),
            server: run.server,
            projectId: p.id,
            projectName: p.name,
            roomId,
            level: 4,
            href: `r/${roomId}`,
          }))
        }
      }
    }

    // 3b. Quest runs: Leader, short check (q.short.by), Angel (q.judge), and running tasks (check & run)
    const questHref = (q: Quest) =>
      q.room && roomById.has(q.room) ? `r/${q.room}/quest/${q.id}` : `w/${q.project}/quest/${q.id}`

    for (let i = 0; i < quests.length; i++) {
      const q = quests[i]!
      if (archivedProjects.has(q.project) || (q as { archived?: number }).archived) continue
      if (OVER_AGENT_STATES.has(q.state)) continue
      const p = projectById.get(q.project)
      const pName = p?.name ?? q.project
      const hero = q.hero ? leaderById.get(q.hero) : undefined
      const leaderName = hero?.name || "The Leader"
      const heroLevel = hero?.level ?? 1
      const href = questHref(q)

      addAgent(q.leader, `leader:${q.id}`, () => ({
        key: `leader:${q.id}`,
        who: leaderName,
        ...(hero && { sigil: hero.avatar }),
        kind: "leader",
        does: q.replanned ? `${leaderName} writes a second plan` : `${leaderName} writes the plan`,
        since: q.leader!.started,
        model: shortModel(q.leader!.model),
        server: q.leader!.server,
        projectId: q.project,
        projectName: pName,
        questId: q.id,
        questN: q.n,
        ...(q.room && { roomId: q.room }),
        level: heroLevel,
        href,
      }))

      // Short check before judge so a shared (server, thread) keeps the short-check description.
      if (q.short?.by) {
        addAgent(q.short.by, `short:${q.id}`, () => ({
          key: `short:${q.id}`,
          who: "Checker",
          kind: "checker",
          does: "Quick check after other work went live",
          since: q.short!.by!.started,
          model: shortModel(q.short!.by!.model),
          server: q.short!.by!.server,
          projectId: q.project,
          projectName: pName,
          questId: q.id,
          questN: q.n,
          ...(q.room && { roomId: q.room }),
          level: heroLevel,
          href,
        }))
      }

      if (q.judge) {
        addAgent(q.judge, `angel:${q.id}`, () => ({
          key: q.short ? `short:${q.id}` : `angel:${q.id}`,
          who: q.short ? "Checker" : "Angel",
          kind: q.short ? "checker" : "judge",
          does: q.short
            ? "Quick check after other work went live"
            : q.round > 1
              ? `The Angel tries everything, round ${q.round}`
              : "The Angel tries everything",
          since: q.judge!.started,
          model: shortModel(q.judge!.model),
          server: q.judge!.server,
          projectId: q.project,
          projectName: pName,
          questId: q.id,
          questN: q.n,
          ...(q.room && { roomId: q.room }),
          level: heroLevel,
          href,
        }))
      }

      const qTasks = tasksByQuest.get(q.id) ?? EMPTY_TASKS
      for (let j = 0; j < qTasks.length; j++) {
        const t = qTasks[j]!
        if (t.state !== "running") continue
        const joining = isJoinTask(t, q)

        if (t.check) {
          addAgent(t.check, `check:${t.id}`, () => ({
            key: `check:${t.id}`,
            who: "Checker",
            kind: "checker",
            does: joining ? "Verifies the joined work" : `Checks: ${clip(t.title, MAX_LABEL - 8) || `Part ${t.n}`}`,
            since: t.check!.started,
            model: shortModel(t.check!.model),
            server: t.check!.server,
            projectId: q.project,
            projectName: pName,
            questId: q.id,
            questN: q.n,
            ...(q.room && { roomId: q.room }),
            level: heroLevel,
            href,
          }))
        }

        if (t.run) {
          addAgent(t.run, `task:${t.id}`, () => {
            let who = "Builder"
            let does: string
            if (t.role === "repair") {
              if (joining) {
                if (hero) {
                  who = leaderName
                  does = `${leaderName} joins it with what went live meanwhile`
                } else {
                  does = "Joins it with what went live meanwhile"
                }
              } else {
                const plainFix = t.plain ? clip(t.plain, MAX_LABEL - 9) : ""
                does = plainFix ? `Repairs: ${plainFix}` : "Repairs what the Angel found"
              }
            } else if (t.role === "scout") {
              who = "Scout"
              does = clip(t.title, MAX_LABEL) || `Part ${t.n}`
            } else if (t.role === "tester") {
              who = "Tester"
              does = clip(t.title, MAX_LABEL) || `Part ${t.n}`
            } else {
              does = clip(t.title, MAX_LABEL) || `Part ${t.n}`
            }
            return {
              key: `task:${t.id}`,
              who,
              ...(who === leaderName && hero && { sigil: hero.avatar }),
              kind: who === leaderName && hero ? "leader" : "builder",
              does,
              since: t.run!.started,
              model: shortModel(t.run!.model),
              server: t.run!.server,
              projectId: q.project,
              projectName: pName,
              questId: q.id,
              questN: q.n,
              ...(q.room && { roomId: q.room }),
              level: heroLevel,
              href,
            }
          })
        }
      }
    }

    // 3c. Running nightly routines
    for (let i = 0; i < routines.length; i++) {
      const r = routines[i]!
      if (r.state !== "running" || !r.run || r.run.ended !== undefined) continue
      if (archivedProjects.has(r.project)) continue
      const p = projectById.get(r.project)
      const pName = p?.name ?? r.project
      const does =
        r.kind === "improve"
          ? "Checking what to improve"
          : r.kind === "fresh"
            ? "Starting fresh"
            : "Tidying notes and memory"
      addAgent(r.run, `routine:${r.id}`, () => ({
        key: `routine:${r.id}`,
        who: "Nightly care",
        sigil: godSigil(r.project),
        kind: "ichor",
        does,
        since: r.run!.started,
        model: shortModel(r.run!.model),
        server: r.run!.server,
        projectId: r.project,
        projectName: pName,
        routineId: r.id,
        level: 3,
        href: `w/${r.project}/history`,
      }))
    }
  }

  finalizeScope(all, guest)
  for (const sc of byProject.values()) finalizeScope(sc, guest)
  for (const sc of byRoom.values()) finalizeScope(sc, guest)

  const value: Counts = {
    all,
    byProject,
    byRoom,
    questGroup,
    hasMoney,
    forProject: (pid: string) => byProject.get(pid) ?? EMPTY_SCOPE,
    forRoom: (rid: string) => byRoom.get(rid) ?? EMPTY_SCOPE,
  }

  if (cache.length >= CACHE_LIMIT) cache.shift()
  cache.push({
    projects,
    rooms,
    quests,
    tasks,
    messages,
    users,
    leaders,
    routines,
    settings,
    guest,
    owner,
    bucket,
    value,
  })
  return value
}

/** Convenience wrapper for components holding a live State and optional tasks list. */
export function liveCounts(live: LiveLike, tasks?: readonly Task[], now?: number): Counts {
  return counts({
    projects: live.project,
    rooms: live.room,
    quests: live.quest,
    tasks: tasks ?? live.task,
    messages: live.message,
    users: live.user,
    leaders: live.leader,
    routines: live.routine,
    settings: live.settings[0],
    guest: live.me?.role === "guest",
    owner: isOwner(live.me),
    now,
  })
}
