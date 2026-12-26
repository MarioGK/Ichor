// --- LeaderGlance, ServerGlance & text formatter ---
import { overAt } from "../../../clock.ts"
import { levelOf } from "../../../level.ts"
import { workerRole } from "../../../server-role.ts"
import { needsYou } from "../../../status.ts"
import type { Leader, Project, Quest, Routine, Server, Task } from "../../../types.ts"
import { counts } from "../../counts.ts"
import type { Doing, LeaderGlance, Line, QuestGlance, ServerGlance, Stat, Tone } from "../types.ts"
import { getAnalysis } from "./analyze.ts"
import { pickGets } from "./quest-text.ts"
import {
  EMPTY_ROUTINES,
  LEAST_DISK_GB,
  LEAST_GB,
  type LeaderGlanceCtx,
  MAX_LINE,
  sameArray,
  type ServerGlanceCtx,
  STALE_MS,
  TIME_BUCKET_MS,
} from "./shared.ts"
import { cleanPlain, fitLabel, oneLine, plural } from "./text.ts"

// --- LeaderGlance ---

type LeaderCacheEntry = { quests: readonly Quest[]; tasks: readonly Task[]; bucket: number; value: LeaderGlance }
const leaderCache = new WeakMap<Leader, LeaderCacheEntry>()

/** Projects one Leader into a LeaderGlance (what it does now, what it delivered, numbers). */
export function leaderGlance(leader: Leader, ctx: LeaderGlanceCtx): LeaderGlance {
  const now = ctx.now ?? Date.now()
  const tasks = ctx.tasks ?? []
  const bucket = Math.floor(now / TIME_BUCKET_MS)
  const hit = leaderCache.get(leader)
  if (hit && hit.bucket === bucket && sameArray(hit.quests, ctx.quests) && sameArray(hit.tasks, tasks)) {
    return hit.value
  }

  let active: Quest | undefined
  const finished: Quest[] = []
  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    if (leader.quest && q.id === leader.quest && q.state !== "delivered" && q.state !== "stopped") {
      active = q
    } else if (q.hero === leader.id) {
      if (q.state === "delivered" || q.state === "stopped") finished.push(q)
      else if (!active) active = q
    }
  }
  finished.sort((a, b) => (overAt(b) ?? b.at) - (overAt(a) ?? a.at) || b.n - a.n)

  let tone: Tone
  let state: string
  let nowText: string
  if (leader.archived) {
    tone = "calm"
    state = "Archived"
    nowText = `${leader.name} is archived.`
  } else if (active) {
    const cleanT = fitLabel(active.title, Math.max(20, MAX_LINE - leader.name.length - 36)) || `Quest ${active.n}`
    if (active.state === "planning" && active.leader && !active.leader.ended) {
      tone = "run"
      state = "Planning"
      nowText = `${leader.name} plans: ${cleanT}.`
    } else if (active.state === "stuck") {
      tone = "bad"
      state = "Stuck"
      nowText = `${leader.name}'s quest stopped: ${cleanT}.`
    } else if (needsYou(active)) {
      tone = "you"
      state = "Waiting for you"
      nowText = `${leader.name} waits on you: ${cleanT}.`
    } else if (active.state === "paused") {
      tone = "wait"
      state = "Paused"
      nowText = `${leader.name}'s quest paused: ${cleanT}.`
    } else {
      tone = "run"
      state = "Leading"
      nowText = `${leader.name} leads: ${cleanT}.`
    }
  } else {
    tone = "calm"
    state = "Resting"
    nowText = `${leader.name} is ready for the next quest.`
  }

  const did: Line[] = finished.map(q => {
    const qt = tasks.filter(t => t.quest === q.id)
    const an = getAnalysis(q, qt, q.ended ?? now)
    const ms = Math.round(an.workMinutes * 60_000)
    return {
      key: q.id,
      text: pickGets(q),
      state: "done",
      ...(ms > 0 && { ms }),
    }
  })

  const lvl = levelOf(leader.xp)
  const stats: Stat[] = [
    {
      key: "level",
      name: "Level",
      value: String(lvl.level),
      tip: `Level ${lvl.level} (${lvl.have} of ${lvl.need} XP to next level).`,
    },
    {
      key: "xp",
      name: "XP",
      value: String(leader.xp),
      tip: `${leader.xp} total experience points earned.`,
    },
    {
      key: "delivered",
      name: "Delivered",
      value: String(leader.delivered),
      tip: `${plural(leader.delivered, "quest")} delivered by ${leader.name}.`,
      ...(leader.delivered > 0 && { tone: "done" }),
    },
    {
      key: "skills",
      name: "Skills",
      value: String(leader.skills.length),
      tip: `${plural(leader.skills.length, "learned skill")} kept by ${leader.name}.`,
    },
    {
      key: "notes",
      name: "Notes",
      value: String(leader.memory.length),
      tip: `${plural(leader.memory.length, "remembered project note")}.`,
    },
  ]

  const value: LeaderGlance = {
    id: leader.id,
    name: leader.name,
    field: cleanPlain(leader.field) || "General",
    sigil: leader.avatar,
    tone,
    state,
    now: nowText,
    ...(active && { quest: { id: active.id, n: active.n, title: oneLine(active.title) } }),
    did,
    stats,
  }
  leaderCache.set(leader, { quests: ctx.quests, tasks, bucket, value })
  return value
}

// --- ServerGlance ---

type ServerCacheEntry = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects: readonly Project[]
  leaders: readonly Leader[]
  routines: readonly Routine[]
  bucket: number
  value: ServerGlance
}
const serverCache = new WeakMap<Server, ServerCacheEntry>()

/** Projects one Server into a ServerGlance (what runs now, what finished recently, load numbers). */
export function serverGlance(server: Server, ctx: ServerGlanceCtx): ServerGlance {
  const now = ctx.now ?? Date.now()
  const projects = ctx.projects ?? []
  const leaders = ctx.leaders ?? []
  const routines = ctx.routines ?? EMPTY_ROUTINES
  const bucket = Math.floor(now / TIME_BUCKET_MS)

  const hit = serverCache.get(server)
  if (
    hit
    && hit.bucket === bucket
    && sameArray(hit.quests, ctx.quests)
    && sameArray(hit.tasks, ctx.tasks)
    && sameArray(hit.projects, projects)
    && sameArray(hit.leaders, leaders)
    && sameArray(hit.routines, routines)
  ) {
    return hit.value
  }

  const allCounts = counts({
    projects,
    quests: ctx.quests,
    tasks: ctx.tasks,
    leaders,
    routines,
    guest: false,
    now,
  })
  const running: Doing[] = allCounts.all.agents.filter(a => a.server === server.id)

  const leaderById = new Map<string, Leader>()
  for (let i = 0; i < leaders.length; i++) leaderById.set(leaders[i]!.id, leaders[i]!)

  const finishedRuns: { at: number; line: Line }[] = []

  for (let i = 0; i < ctx.quests.length; i++) {
    const q = ctx.quests[i]!
    const leader = q.hero ? leaderById.get(q.hero) : undefined
    const lName = leader?.name || "Leader"
    if (q.leader && q.leader.server === server.id && q.leader.ended) {
      finishedRuns.push({
        at: q.leader.ended,
        line: {
          key: `did-plan-${q.id}`,
          text: `${lName} planned Q${q.n}: ${fitLabel(q.title, Math.max(16, MAX_LINE - lName.length - 17)) || `Quest ${q.n}`}.`,
          state: "done",
          ms: Math.max(0, q.leader.ended - q.leader.started),
        },
      })
    }
    if (q.judge && q.judge.server === server.id && q.judge.ended) {
      finishedRuns.push({
        at: q.judge.ended,
        line: {
          key: `did-judge-${q.id}`,
          text: `Angel checked Q${q.n}: ${fitLabel(q.title, MAX_LINE - 19) || `Quest ${q.n}`}.`,
          state: "done",
          ms: Math.max(0, q.judge.ended - q.judge.started),
        },
      })
    }
  }

  for (let i = 0; i < ctx.tasks.length; i++) {
    const t = ctx.tasks[i]!
    if (t.check && t.check.server === server.id && t.check.ended) {
      finishedRuns.push({
        at: t.check.ended,
        line: {
          key: `did-check-${t.id}`,
          text: `Verified: ${fitLabel(t.title, MAX_LINE - 11) || `Part ${t.n}`}.`,
          state: "done",
          ms: Math.max(0, t.check.ended - t.check.started),
        },
      })
    }
    if (t.run && t.run.server === server.id && t.run.ended) {
      finishedRuns.push({
        at: t.run.ended,
        line: {
          key: `did-task-${t.id}`,
          text: `Built: ${fitLabel(t.title, MAX_LINE - 8) || `Part ${t.n}`}.`,
          state: "done",
          ms: Math.max(0, t.run.ended - t.run.started),
        },
      })
    }
  }

  finishedRuns.sort((a, b) => b.at - a.at)
  const did = finishedRuns.slice(0, 10).map(x => x.line)

  const l = server.load
  const r = server.rented
  const stale = !!l && now - l.at > STALE_MS
  const activeCount = running.length

  let tone: Tone
  let state: string
  let nowText: string

  if (r && r.state !== "awake") {
    if (r.state === "making") { tone = "wait"; state = "Starting"; nowText = "This rented machine is starting up." }
    else if (r.state === "asleep") { tone = "calm"; state = "Asleep"; nowText = "This rented machine is asleep until needed." }
    else { tone = "calm"; state = "Leaving"; nowText = "This rented machine is shutting down." }
  } else if (!server.on) {
    tone = "calm"; state = "Paused"; nowText = "This server is paused and takes no new work."
  } else if (!l) {
    tone = "wait"; state = "Measuring"; nowText = "Measuring this server before placing work."
  } else if (!l.online) {
    tone = "bad"; state = "Away"; nowText = "This server is not answering right now."
  } else if (stale) {
    tone = "wait"; state = "Stale"; nowText = "Waiting for fresh numbers from this server."
  } else if (l.diskGb !== undefined && l.diskGb < LEAST_DISK_GB) {
    tone = "bad"; state = "Full"; nowText = "Disk space is low, so no new work starts here."
  } else if (l.freeGb < Math.min(LEAST_GB, l.totalGb * 0.2)) {
    tone = "bad"; state = "Full"; nowText = "Free memory is low, so no new work starts here."
  } else if (activeCount > 0) {
    tone = "run"
    state = "Busy"
    nowText = `${plural(activeCount, "agent")} ${activeCount === 1 ? "is" : "are"} working on this server.`
  } else if (!workerRole(server)) {
    tone = "calm"; state = "Reserved"; nowText = "Reserved for Gods and Angels."
  } else {
    tone = "done"; state = "Free"; nowText = "Ready for new work."
  }

  const stats: Stat[] = [
    {
      key: "agents",
      name: "Agents",
      value: String(activeCount),
      tip: `${plural(activeCount, "agent")} working on ${server.id} right now.`,
      ...(activeCount > 0 && { tone: "run" }),
    },
  ]
  if (l?.online && (!r || r.state === "awake")) {
    const cpuPart = l.load1 / Math.max(1, l.cores)
    stats.push({
      key: "load",
      name: "Load",
      value: `${l.load1.toFixed(1)}/${l.cores}`,
      tip: `Processor load is ${l.load1.toFixed(1)} across ${plural(l.cores, "core")}.`,
      ...(cpuPart > 0.85 && { tone: "bad" }),
    })
    const memUsed = 1 - l.freeGb / Math.max(1, l.totalGb)
    stats.push({
      key: "memory",
      name: "Memory",
      value: `${Math.round(l.freeGb)}/${Math.round(l.totalGb)} GB`,
      tip: `${l.freeGb.toFixed(1)} GB of ${l.totalGb.toFixed(0)} GB memory is free.`,
      ...(memUsed > 0.85 && { tone: "bad" }),
    })
    if (l.diskGb !== undefined) {
      stats.push({
        key: "disk",
        name: "Disk",
        value: `${Math.round(l.diskGb)} GB`,
        tip: `${l.diskGb.toFixed(0)} GB of free disk space.`,
        ...(l.diskGb < LEAST_DISK_GB && { tone: "bad" }),
      })
    }
  }
  stats.push({
    key: "host",
    name: "Host",
    value: r ? "Rented" : "Own",
    tip: r ? "Rented automatically when own servers have no room." : workerRole(server) ? "One of your own servers." : "Reserved for Gods and Angels.",
  })

  const value: ServerGlance = {
    id: server.id,
    tone,
    state,
    now: nowText,
    rented: !!r,
    running,
    did,
    stats,
  }
  serverCache.set(server, { quests: ctx.quests, tasks: ctx.tasks, projects, leaders, routines, bucket, value })
  return value
}

/** Formats a QuestGlance as readable plain text (useful for terminal checks and proof). */
export function formatQuestGlance(g: QuestGlance): string {
  const lines: string[] = []
  lines.push(`Q${g.n} [${g.state} | ${g.tone} | ${Math.round(g.progress * 100)}%] ${g.title}`)
  lines.push(`  Gets: ${g.gets}`)
  if (g.you) lines.push(`  You: ${g.you.text} [${g.you.moves.map(m => m.say).join(" | ")}]`)
  if (g.now.length) {
    for (const d of g.now) {
      const extra = [d.model, d.server].filter(Boolean).join(" @ ")
      const label = d.does.startsWith(d.who) || d.does.startsWith(`The ${d.who}`) ? d.does : `${d.who}: ${d.does}`
      lines.push(`  Now: ${label}${extra ? ` (${extra})` : ""}`)
    }
  }
  if (g.why) lines.push(`  Why: ${g.why}`)
  if (g.eta) {
    const headline = g.eta.mid !== undefined
      ? `about ${g.eta.mid} min (at most ${g.eta.high} min)`
      : `at most ${g.eta.high} min`
    lines.push(`  ETA: ${headline}${g.eta.why ? ` — ${g.eta.why}` : ""}`)
  }
  if (g.left.length) {
    lines.push(`  Left (${g.left.length}):`)
    for (const l of g.left) lines.push(`    - [${l.state}] ${l.text}`)
  }
  if (g.done.length) {
    lines.push(`  Done (${g.done.length}):`)
    for (const d of g.done.slice(0, 5)) lines.push(`    - ${d.text}`)
    if (g.done.length > 5) lines.push(`    ... ${g.done.length - 5} more done`)
  }
  lines.push(`  Stats: ${g.stats.map(s => `${s.name}=${s.value}`).join(" | ")}`)
  return lines.join("\n")
}
