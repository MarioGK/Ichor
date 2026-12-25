#!/usr/bin/env bun
/**
 * Counts how many push notifications per device quests 1..21 of a workspace would have sent
 * before quest 30 vs. now (using src/needs.ts openNeeds() and src/push.ts decide()).
 *
 * Usage:
 *   bun deploy/push-count.ts --file state.json [--workspace Ichor] [--from 1] [--to 21] [--tz UTC]
 *   bun deploy/push-count.ts [--workspace Ichor] [--from 1] [--to 21] [--tz UTC]
 *
 * Without --file, reads from ICHOR_URL (default https://ichor.mariogk.com) using ICHOR_KEY or
 * ~/.config/ichor-app/key (read-only: /api/state + owner /live socket hello & older).
 * Never prints a key, cookie, endpoint, or message text.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { lastTextEndsWithQuestion } from "../src/blocks.ts"
import { openNeeds, RULE, type Need, type NeedKind } from "../src/needs.ts"
import type { DeviceView, PushPrefs, ToldRow } from "../src/push.ts"
import type { Happened, Message, Project, Quest, QuestState, Room, Settings, Task, User } from "../src/types.ts"

export type CountInput = {
  projects: Project[]
  quests: Quest[]
  messages?: Message[]
  rooms?: Room[]
  users?: User[]
  tasks?: Task[]
  settings?: Settings
}

export type CountOptions = {
  workspace?: string
  from?: number
  to?: number
  tz?: string
  quietFrom?: string
  quietTo?: string
}

export type KindCounts = {
  plan: number
  ready: number
  stuck: number
  model: number
  owner: number
  delivered: number
  question: number
  unread: number
  bundled: number
  reminder: number
}

export type CountReport = {
  workspace: string
  from: number
  to: number
  tz: string
  questCount: number
  messageCount: number
  ambiguousOldQuestions: number
  explicitGodQuestions: number
  truncatedQuests: number
  eventlessQuests: number
  before: KindCounts & { total: number }
  nowLow: KindCounts & { total: number }
  nowHigh: KindCounts & { total: number }
}

type PushModule = typeof import("../src/push.ts")

let pushModPromise: Promise<PushModule> | undefined
let tempIchorHome: string | undefined

async function loadPushModule(): Promise<PushModule> {
  if (!pushModPromise) {
    if (!process.env.ICHOR_HOME) {
      tempIchorHome = mkdtempSync(join(tmpdir(), "ichor-push-count-"))
      process.env.ICHOR_HOME = tempIchorHome
      process.on("exit", () => {
        if (tempIchorHome) rmSync(tempIchorHome, { recursive: true, force: true })
      })
    }
    pushModPromise = import("../src/push.ts")
  }
  return pushModPromise
}

const emptyCounts = (): KindCounts => ({
  plan: 0,
  ready: 0,
  stuck: 0,
  model: 0,
  owner: 0,
  delivered: 0,
  question: 0,
  unread: 0,
  bundled: 0,
  reminder: 0,
})

const sumCounts = (c: KindCounts) =>
  c.plan + c.ready + c.stuck + c.model + c.owner + c.delivered + c.question + c.unread + c.bundled + c.reminder

const NOTICE_PREFIXES = Object.keys(RULE.notice).sort((a, b) => b.length - a.length) as (keyof typeof RULE.notice)[]
function isSuppressedNotice(id: string): boolean {
  for (const p of NOTICE_PREFIXES) {
    if (id.startsWith(`${p}-`)) return !RULE.notice[p].yes
  }
  return false
}

type QuestMutation = {
  at: number
  seq: number
  questId: string
  apply: (q: Quest) => Quest
}

type BeforeEvent = {
  at: number
  kind: "plan" | "ready" | "stuck" | "delivered"
}

const PLAN_FOLLOWERS = new Set<Happened["what"]>([
  "go", "begun", "done", "check", "judge", "passed", "pushing", "delivered", "stuck", "paused", "stopped", "leader", "planned",
])

function isAskingPlanned(events: readonly Happened[], idx: number, finalState: QuestState): boolean {
  for (let j = idx + 1; j < events.length; j++) {
    const w = events[j]!.what
    if (!PLAN_FOLLOWERS.has(w)) continue
    return w === "go" || w === "leader" || w === "planned" || w === "paused" || w === "stopped"
  }
  return finalState === "asking"
}

function isImmediatePush(events: readonly Happened[], idx: number): boolean {
  const cur = events[idx]!
  const next = events[idx + 1]
  return !!next && next.what === "pushing" && next.at - cur.at <= 1_000
}

function isModelWaitWhy(why?: string): boolean {
  if (!why) return false
  const s = why.toLowerCase()
  return s.includes("limit") && (s.includes("model") || s.includes("choose"))
}

/**
 * Reconstructs both the "before" notification events and the timeline mutations for "now"
 * from a quest's recorded events.
 */
function parseQuestTimeline(q: Quest): { before: BeforeEvent[]; mutations: QuestMutation[]; initQuest: Quest } {
  const events = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
  const before: BeforeEvent[] = []
  const mutations: QuestMutation[] = []
  let seq = 0

  const baseQuest: Quest = {
    ...q,
    state: "posted",
    before: undefined,
    why: undefined,
    wants: undefined,
    events: [],
  }

  if (events.length === 0) {
    // Legacy quest with no recorded events: approximate from final state only.
    const t = q.state === "delivered" ? (q.ended ?? q.at) : q.at
    if (q.state === "asking") before.push({ at: t, kind: "plan" })
    else if (q.state === "push?") before.push({ at: t, kind: "ready" })
    else if (q.state === "stuck") before.push({ at: t, kind: "stuck" })
    else if (q.state === "delivered") before.push({ at: t, kind: "delivered" })

    mutations.push({
      at: t,
      seq: seq++,
      questId: q.id,
      apply: () => ({ ...q }),
    })
    return { before, mutations, initQuest: baseQuest }
  }

  let pausedFrom: QuestState = "working"

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    const evSlice = events.slice(0, i + 1)

    if (ev.what === "planned") {
      const asks = isAskingPlanned(events, i, q.state)
      if (asks) before.push({ at: ev.at, kind: "plan" })
      const nextState: QuestState = asks ? "asking" : "working"
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: nextState, why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "go") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "working", why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "passed") {
      const autoPush = isImmediatePush(events, i)
      if (!autoPush) before.push({ at: ev.at, kind: "ready" })
      const nextState: QuestState = autoPush ? "pushing" : "push?"
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: nextState, why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "pushing") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "pushing", why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "delivered") {
      before.push({ at: ev.at, kind: "delivered" })
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "delivered", why: undefined, wants: undefined, ended: ev.at, events: evSlice }),
      })
      continue
    }

    if (ev.what === "stuck") {
      before.push({ at: ev.at, kind: "stuck" })
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "stuck", why: ev.why ?? q.why, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "paused") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => {
          pausedFrom = cur.state
          return { ...cur, state: "paused", before: cur.state, events: evSlice }
        },
      })
      continue
    }

    if (ev.what === "resumed") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => {
          const target: QuestState = cur.state === "paused" ? (cur.before ?? pausedFrom) : "posted"
          return { ...cur, state: target, before: undefined, why: undefined, wants: undefined, events: evSlice }
        },
      })
      continue
    }

    if (ev.what === "stopped") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "stopped", why: ev.why, wants: undefined, ended: ev.at, events: evSlice }),
      })
      continue
    }

    if (ev.what === "waits") {
      const isLastWait = !events.slice(i + 1).some(e =>
        e.what === "on" || e.what === "resumed" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck" || e.what === "waits",
      )
      const wantsForWait = isLastWait && q.wants
        ? q.wants
        : ev.cause === "owner" && isModelWaitWhy(ev.why)
          ? { tier: "party" as const, model: ev.model ?? "model/a", models: [{ model: "model/b" }] }
          : undefined
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, why: ev.why ?? cur.why, wants: wantsForWait, events: evSlice }),
      })
      continue
    }

    if (ev.what === "on") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "leader") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "planning", why: undefined, wants: undefined, events: evSlice }),
      })
      continue
    }

    if (ev.what === "begun" || ev.what === "check" || ev.what === "done" || ev.what === "back") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "working", events: evSlice }),
      })
      continue
    }

    if (ev.what === "judge") {
      mutations.push({
        at: ev.at,
        seq: seq++,
        questId: q.id,
        apply: cur => ({ ...cur, state: "judging", events: evSlice }),
      })
      continue
    }

    // posted, taken, added, again, lost, step: keep events slice updated (added updates personAt).
    mutations.push({
      at: ev.at,
      seq: seq++,
      questId: q.id,
      apply: cur => ({ ...cur, events: evSlice }),
    })
  }

  return { before, mutations, initQuest: baseQuest }
}

function classifyGodMessage(m: Message): "explicit" | "ambiguous" | "none" {
  if (m.from !== "god" || m.suggest || m.about) return "none"
  if (isSuppressedNotice(m.id)) return "none"
  if (m.asks === true) return "explicit"
  if (m.asks === false) return "none"
  if (m.quest) return "none"
  return lastTextEndsWithQuestion(m.text, true) ? "ambiguous" : "none"
}

function selectWorkspace(projects: readonly Project[], name?: string): Project {
  if (name) {
    const hit = projects.find(p => p.id === name)
      ?? projects.find(p => !p.archived && p.name.toLowerCase() === name.toLowerCase())
      ?? projects.find(p => p.name.toLowerCase() === name.toLowerCase())
    if (!hit) throw new Error(`There is no workspace named ${name}.`)
    return hit
  }
  const ichor = projects.find(p => !p.archived && p.name.toLowerCase() === "ichor")
    ?? projects.find(p => p.name.toLowerCase() === "ichor")
  if (ichor) return ichor
  const active = projects.filter(p => !p.archived)
  if (active.length === 1) return active[0]!
  if (projects.length === 1) return projects[0]!
  throw new Error("Could not pick a workspace. Pass --workspace <name>.")
}

function questSpan(q: Quest): { min: number; max: number } {
  let min = q.at
  let max = q.ended ?? q.at
  for (const e of q.events ?? []) {
    if (e.at < min) min = e.at
    if (e.at > max) max = e.at
  }
  return { min, max }
}

/**
 * Replays the given state snapshot for quests `from..to` in one workspace and returns
 * before vs. now (low and high bounds for ambiguous old God "?" answers) counts per device.
 */
export async function countHistory(input: CountInput, opts: CountOptions = {}): Promise<CountReport> {
  const push = await loadPushModule()
  const project = selectWorkspace(input.projects, opts.workspace)
  const from = opts.from ?? 1
  const to = opts.to ?? 21
  const tz = push.validZone(opts.tz ?? "UTC")
  const quietFrom = opts.quietFrom ?? "22:00"
  const quietTo = opts.quietTo ?? "07:00"

  const allProjQuests = input.quests.filter(q => q.project === project.id)
  const quests = allProjQuests.filter(q => q.n >= from && q.n <= to).sort((a, b) => a.n - b.n)
  const hasLaterQuests = allProjQuests.some(q => q.n > to)
  const hasEarlierQuests = allProjQuests.some(q => q.n < from)

  let minAt = Number.POSITIVE_INFINITY
  let maxAt = 0
  for (const q of quests) {
    const sp = questSpan(q)
    if (sp.min < minAt) minAt = sp.min
    if (sp.max > maxAt) maxAt = sp.max
  }

  const archivedRooms = new Set((input.rooms ?? []).filter(r => r.archived).map(r => r.id))
  const allProjMessages = (input.messages ?? [])
    .filter(m => m.project === project.id && (!m.room || !archivedRooms.has(m.room)))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))

  const messages = allProjMessages.filter(m => {
    if (quests.length === 0) return true
    if (hasEarlierQuests && m.at < minAt) return false
    if (hasLaterQuests && m.at > maxAt) return false
    return true
  })

  for (const m of messages) {
    if (m.at < minAt) minAt = m.at
    if (m.at > maxAt) maxAt = m.at
  }

  const before = emptyCounts()
  let truncatedQuests = 0
  let eventlessQuests = 0
  const initQuests = new Map<string, Quest>()
  const questMutations: QuestMutation[] = []

  for (const q of quests) {
    const evs = q.events ?? []
    if (evs.length >= 400) truncatedQuests++
    if (evs.length === 0) eventlessQuests++
    const parsed = parseQuestTimeline(q)
    initQuests.set(q.id, parsed.initQuest)
    for (const b of parsed.before) before[b.kind]++
    questMutations.push(...parsed.mutations)
  }

  let explicitGodQuestions = 0
  let ambiguousOldQuestions = 0
  for (const m of messages) {
    const cls = classifyGodMessage(m)
    if (cls === "explicit") {
      explicitGodQuestions++
      before.question++
    } else if (cls === "ambiguous") {
      ambiguousOldQuestions++
      before.question++
    }
  }

  const prefs: PushPrefs = {
    needs: true,
    live: false,
    called: false,
    quiet: true,
    from: quietFrom,
    to: quietTo,
  }
  const device: DeviceView = {
    id: "replay-owner",
    owner: true,
    endpoint: "https://fcm.googleapis.com/fcm/send/replay",
    tz,
    v: 2,
    prefs,
    visible: false,
    closesToday: 0,
  }

  const projects = input.projects
  const rooms = input.rooms ?? []
  const users = input.users ?? []
  const tasks = input.tasks ?? []

  function simulateNow(includeAmbiguous: boolean): KindCounts {
    const counts = emptyCounts()
    if (quests.length === 0 && messages.length === 0) return counts

    type Step =
      | { at: number; order: number; kind: "quest"; mut: QuestMutation }
      | { at: number; order: number; kind: "msg"; msg: Message }

    const steps: Step[] = []
    for (const mut of questMutations) {
      steps.push({ at: mut.at, order: mut.seq, kind: "quest", mut })
    }
    let msgSeq = 0
    for (const m of messages) {
      const cls = classifyGodMessage(m)
      const adjusted: Message = cls === "ambiguous"
        ? { ...m, asks: includeAmbiguous }
        : m
      steps.push({ at: m.at, order: 1_000_000 + msgSeq++, kind: "msg", msg: adjusted })
    }
    steps.sort((a, b) => a.at - b.at || a.order - b.order)
    if (steps.length === 0) return counts

    const simQuests = new Map<string, Quest>()
    for (const [id, q] of initQuests) simQuests.set(id, { ...q })
    const simMessages: Message[] = []
    const seen = new Map<string, number>()
    const told = new Map<string, ToldRow>()

    const getNeeds = (): Need[] => openNeeds({
      quests: [...simQuests.values()],
      tasks,
      messages: simMessages,
      projects,
      rooms,
      users,
    })

    const evalAt = (now: number, needs: readonly Need[]) => {
      for (const n of needs) {
        if (!seen.has(n.key)) seen.set(n.key, now)
      }
      const dec = push.decide({
        now,
        device,
        needs,
        seen,
        told: [...told.values()],
      })
      if (dec.send) {
        const { payload, toldKeys, remindedKeys } = dec.send
        for (const k of toldKeys) told.set(k, { key: k, told: now, reminded: 0, tag: payload.tag })
        for (const k of remindedKeys) {
          const prev = told.get(k)
          if (prev) told.set(k, { ...prev, reminded: now, tag: payload.tag })
        }
        const totalKeys = toldKeys.length + remindedKeys.length
        if (remindedKeys.length > 0 && toldKeys.length === 0) {
          counts.reminder++
        } else if (totalKeys >= 2) {
          counts.bundled++
        } else if (toldKeys.length === 1) {
          const n = needs.find(x => x.key === toldKeys[0])
          if (n) counts[n.kind as keyof KindCounts]++
        }
      }
      const cleared = new Set([...dec.clearTags, ...(dec.close?.tags ?? [])])
      if (cleared.size > 0) {
        for (const [k, row] of told) {
          if (row.tag && cleared.has(row.tag)) told.set(k, { ...row, tag: "" })
        }
      }
    }

    const nextWakeAfter = (now: number, needs: readonly Need[]): number | undefined => {
      if (needs.length === 0) return undefined
      const qEnd = push.quietUntil(now, tz, prefs)
      let best = Number.POSITIVE_INFINITY
      const consider = (t: number) => {
        if (t <= now) return
        const eff = push.quietUntil(t, tz, prefs) ?? t
        if (eff > now && eff < best) best = eff
      }
      if (qEnd !== undefined) consider(qEnd)
      for (const n of needs) {
        const r = told.get(n.key)
        if (!r) {
          const firstSeen = seen.get(n.key) ?? now
          consider(firstSeen + push.WAIT_MS)
        } else if (r.told > 0 && r.reminded === 0) {
          consider(push.nextMorning(r.told + push.REMIND_MIN_MS, tz, prefs.to))
        }
      }
      return Number.isFinite(best) ? best : undefined
    }

    const advanceTo = (target: number, current: number): number => {
      let cur = current
      for (let guard = 0; guard < 10_000; guard++) {
        const needs = getNeeds()
        const wake = nextWakeAfter(cur, needs)
        if (wake === undefined || wake > target) break
        cur = wake
        evalAt(cur, needs)
      }
      return target
    }

    let cursor = steps[0]!.at
    let idx = 0
    while (idx < steps.length) {
      const batchAt = steps[idx]!.at
      if (batchAt > cursor) cursor = advanceTo(batchAt, cursor)
      while (idx < steps.length && steps[idx]!.at === batchAt) {
        const st = steps[idx++]!
        if (st.kind === "quest") {
          const cur = simQuests.get(st.mut.questId)
          if (cur) simQuests.set(st.mut.questId, st.mut.apply(cur))
        } else {
          simMessages.push(st.msg)
        }
      }
      evalAt(cursor, getNeeds())
    }

    // Flush any need opened near the end of the timeline (and morning summary if timeline ended at night),
    // without inventing extra reminders days after the last recorded event.
    const tail = cursor + push.WAIT_MS
    const replayEnd = push.quietUntil(tail, tz, prefs) ?? tail
    advanceTo(replayEnd, cursor)

    return counts
  }

  const nowLow = simulateNow(false)
  const nowHigh = ambiguousOldQuestions > 0 ? simulateNow(true) : { ...nowLow }

  return {
    workspace: project.name,
    from,
    to,
    tz,
    questCount: quests.length,
    messageCount: messages.length,
    ambiguousOldQuestions,
    explicitGodQuestions,
    truncatedQuests,
    eventlessQuests,
    before: { ...before, total: sumCounts(before) },
    nowLow: { ...nowLow, total: sumCounts(nowLow) },
    nowHigh: { ...nowHigh, total: sumCounts(nowHigh) },
  }
}

export function formatReport(r: CountReport): string {
  const rows: [string, number, number, number][] = [
    ["Plan approval (asking)", r.before.plan, r.nowLow.plan, r.nowHigh.plan],
    ["Ready to finish (push?)", r.before.ready, r.nowLow.ready, r.nowHigh.ready],
    ["Stuck", r.before.stuck, r.nowLow.stuck, r.nowHigh.stuck],
    ["Model choice (wants)", r.before.model, r.nowLow.model, r.nowHigh.model],
    ["Owner wait", r.before.owner, r.nowLow.owner, r.nowHigh.owner],
    ["Delivered", r.before.delivered, r.nowLow.delivered, r.nowHigh.delivered],
    ["God question", r.before.question, r.nowLow.question, r.nowHigh.question],
    ["Unread note", r.before.unread, r.nowLow.unread, r.nowHigh.unread],
    ["Bundled (2+ needs)", r.before.bundled, r.nowLow.bundled, r.nowHigh.bundled],
    ["Morning reminder", r.before.reminder, r.nowLow.reminder, r.nowHigh.reminder],
  ]

  const padR = (s: string, w: number) => s.padEnd(w)
  const padL = (n: number | string, w: number) => String(n).padStart(w)
  const lines: string[] = [
    `Notifications per device for ${r.workspace} (quests ${r.from}..${r.to}, ${r.questCount} quests, ${r.messageCount} messages, tz ${r.tz})`,
    "",
    `${padR("Kind", 26)} ${padL("Before", 8)} ${padL("Now low", 9)} ${padL("Now high", 10)}`,
    `${"-".repeat(26)} ${"-".repeat(8)} ${"-".repeat(9)} ${"-".repeat(10)}`,
  ]
  for (const [label, b, lo, hi] of rows) {
    if (b === 0 && lo === 0 && hi === 0) continue
    lines.push(`${padR(label, 26)} ${padL(b, 8)} ${padL(lo, 9)} ${padL(hi, 10)}`)
  }
  lines.push(`${"-".repeat(26)} ${"-".repeat(8)} ${"-".repeat(9)} ${"-".repeat(10)}`)
  lines.push(`${padR("Total per device", 26)} ${padL(r.before.total, 8)} ${padL(r.nowLow.total, 9)} ${padL(r.nowHigh.total, 10)}`)
  lines.push("")
  lines.push("What cannot be known from the past:")
  lines.push(
    `- Old God answers without 'asks': ${r.ambiguousOldQuestions} message(s) ended with '?' without an explicit asks flag (${r.explicitGodQuestions} had asks:true). `
    + "Now low assumes none of those old '?' messages stopped work; Now high assumes all of them did.",
  )
  lines.push(
    `- Quest event history is capped at 400 events per quest (${r.truncatedQuests} of ${r.questCount} quest(s) hit 400 events; ${r.eventlessQuests} had no recorded events).`,
  )
  lines.push("- Assumes one owner device not looking at Ichor, quiet hours 22:00-07:00, and 'When something is live' off.")
  return lines.join("\n")
}

async function fetchLiveInput(baseUrl: string, key: string, workspace?: string): Promise<CountInput> {
  const url = baseUrl.replace(/\/$/, "")
  const stateRes = await fetch(`${url}/api/state`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  })
  if (!stateRes.ok) throw new Error(`Could not read /api/state (HTTP ${stateRes.status}).`)
  const state = await stateRes.json() as { projects: Project[]; quests: Quest[] }
  const project = selectWorkspace(state.projects, workspace)

  // Open owner session cookie via /open/<key> (never log key or cookie).
  const openRes = await fetch(`${url}/open/${key}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  if (openRes.status !== 303) throw new Error(`Owner sign-in via /open failed (HTTP ${openRes.status}).`)
  const rawCookie = openRes.headers.getSetCookie().find(c => c.startsWith("__Host-ichor=") || c.startsWith("ichor="))
  const cookie = rawCookie?.split(";")[0] ?? ""
  if (!cookie) throw new Error("Owner sign-in did not return a session cookie.")

  const origin = new URL(url).origin
  const wsUrl = `${url.replace(/^http/, "ws")}/live`

  const messagesById = new Map<string, Message>()
  let rooms: Room[] = []
  let users: User[] = []
  let tasks: Task[] = []
  let settings: Settings | undefined

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { cookie, origin } } as never)
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error("Timed out reading messages from /live."))
    }, 60_000)

    const done = (err?: Error) => {
      clearTimeout(timer)
      try { ws.close() } catch {}
      if (err) reject(err)
      else resolve()
    }

    type QueueTarget = { project?: string; room?: string; before: number }
    const queue: QueueTarget[] = []
    let activeTarget: QueueTarget | undefined

    const nextPage = () => {
      if (!queue.length) {
        done()
        return
      }
      activeTarget = queue.shift()!
      const order = activeTarget.room
        ? { order: "older", room: activeTarget.room, before: activeTarget.before }
        : { order: "older", project: activeTarget.project, before: activeTarget.before }
      ws.send(JSON.stringify(order))
    }

    ws.onerror = () => done(new Error("WebSocket error while reading /live."))
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          hello?: string
          docs?: { message?: Message[]; room?: Room[]; user?: User[]; task?: Task[]; settings?: Settings[] }
          older?: Message[]
          wrong?: string
        }
        if (msg.hello && msg.docs) {
          rooms = msg.docs.room ?? []
          users = msg.docs.user ?? []
          tasks = msg.docs.task ?? []
          settings = msg.docs.settings?.[0]
          for (const m of msg.docs.message ?? []) messagesById.set(m.id, m)

          const projMsgs = [...messagesById.values()].filter(m => m.project === project.id)
          if (projMsgs.length >= 300) {
            const oldest = Math.min(...projMsgs.map(m => m.at))
            queue.push({ project: project.id, before: oldest })
          }
          nextPage()
          return
        }
        if (msg.older && activeTarget) {
          let added = 0
          let oldest = activeTarget.before
          for (const m of msg.older) {
            if (!messagesById.has(m.id)) {
              messagesById.set(m.id, m)
              added++
            }
            if (m.at < oldest) oldest = m.at
          }
          if (msg.older.length >= 300 && added > 0 && oldest < activeTarget.before) {
            queue.unshift({ ...activeTarget, before: oldest })
          }
          nextPage()
          return
        }
        if (msg.wrong) {
          done(new Error(`Ichor socket refused read: ${msg.wrong}`))
        }
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)))
      }
    }
  })

  return {
    projects: state.projects,
    quests: state.quests,
    messages: [...messagesById.values()],
    rooms,
    users,
    tasks,
    settings,
  }
}

function parseArgs(argv: string[]) {
  let file: string | undefined
  let workspace: string | undefined
  let from = 1
  let to = 21
  let tz = "UTC"
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--file" && argv[i + 1]) file = argv[++i]
    else if (a === "--workspace" && argv[i + 1]) workspace = argv[++i]
    else if (a === "--from" && argv[i + 1]) from = Number(argv[++i])
    else if (a === "--to" && argv[i + 1]) to = Number(argv[++i])
    else if (a === "--tz" && argv[i + 1]) tz = argv[++i]!
    else if (a === "--help" || a === "-h") {
      console.log("Usage: bun deploy/push-count.ts [--file state.json] [--workspace Ichor] [--from 1] [--to 21] [--tz UTC]")
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${a}`)
    }
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
    throw new Error("Give valid quest numbers for --from and --to.")
  }
  return { file, workspace, from, to, tz }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let input: CountInput
  if (args.file) {
    input = JSON.parse(readFileSync(args.file, "utf8")) as CountInput
  } else {
    const url = (process.env.ICHOR_URL ?? "https://ichor.mariogk.com").replace(/\/$/, "")
    const keyPath = `${process.env.HOME}/.config/ichor-app/key`
    const key = (process.env.ICHOR_KEY ?? (existsSync(keyPath) ? readFileSync(keyPath, "utf8") : "")).trim()
    if (!key) {
      console.error(`No key found in ICHOR_KEY or ${keyPath}. Run with --file deploy/fixtures/ichor-q1-21.json or set ICHOR_KEY.`)
      process.exit(2)
    }
    input = await fetchLiveInput(url, key, args.workspace)
  }
  const report = await countHistory(input, {
    workspace: args.workspace,
    from: args.from,
    to: args.to,
    tz: args.tz,
  })
  console.log(formatReport(report))
}

if (import.meta.main) {
  await main().catch(e => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
}
