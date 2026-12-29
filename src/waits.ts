/**
 * Quest wait tracking, grouping, delayed notification to the conversation,
 * archived-room fallback, rented-server blocks, and persistent step-error counters.
 */
import type { Kept, KeptTask } from "./engine/kept.ts"
import { updateQuestWait } from "./engine/waits.ts"
import { WORKER_QUEUE, workerChecking, workshopWaitKey } from "./status/shared.ts"
import type { Wait } from "./models.ts"
import { isTechnicalHold, TECHNICAL_WAIT_KEY } from "./recovery-hold.ts"
import { allowed } from "./servers.ts"
import {
  cleanupGiveUpLine,
  groupWaitLine,
  needsYou,
  openWait,
  WAIT_PLACE,
  waitLine,
  type GroupWaitKind,
} from "./status.ts"
import { all, get, taskForQuest, save } from "./store.ts"
import type {
  Happened,
  Project,
  Quest,
  QuestWait,
  Run,
  Server,
  Settings,
  StepFails,
  Task,
  WaitCause,
} from "./types.ts"

/** Wait thresholds and step-error retry timings; replaceable in trials. */
export const waitTiming = {
  /** How long a non-owner wait must stand without a break before telling the conversation (10 minutes). */
  delayMs: 10 * 60_000,
  /** Base delay for step-error backoff: retryBaseMs * 2^n, capped at retryCapMs. */
  retryBaseMs: 2_000,
  retryCapMs: 60_000,
  /** Consecutive errors in a quest or task step before ending in stuck(). */
  stepTries: 6,
  /** Consecutive errors in finish() cleanup before stopping and telling the conversation. */
  finishTries: 30,
}

export type WaitInfo = {
  key: string
  cause?: WaitCause
  owner: boolean
  group?: GroupWaitKind
  rentWhy?: string
}

export type FailStore = {
  read: () => StepFails | undefined
  write: (s: StepFails | undefined) => void
}

const EVENTS_MAX = 400
const LINE_MAX = 200
const GIT_AUTH = /permission denied|authentication failed|could not read username|repository not found/i
const RENT_OFF_WHY = "Renting is off, so the rented server cannot wake."

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

function cutWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

/** Rooms are gone; kept as a helper returning undefined so callers route to the God's conversation. */
export function liveRoom(_roomId?: string): string | undefined {
  return undefined
}

/** A message of Ichor in the God's chat, once for each `id`. No model is needed for it. */
export function tellChat(
  id: string,
  project: string,
  text: string,
  x: { quest?: string; asks?: boolean; about?: string; media?: string[]; other?: string; by?: string; back?: boolean; hops?: number; todoOnly?: boolean; ownerOnly?: boolean } = {},
) {
  if (get("message", id)) return
  const lineAt = get("project", project)?.fresh?.at(-1)?.at ?? 0
  save("message", { id, project, from: "god", text, at: Math.max(Date.now(), lineAt), ...x })
}

/** Exponential backoff in ms for step error retry #n. */
export function failBackoffMs(n: number): number {
  return Math.min(waitTiming.retryCapMs, waitTiming.retryBaseMs * 2 ** n)
}

/** Persisted failure counter on a Quest document (survives restarts). */
export function questFailStore(questId: string, field: "stepFails" | "finishFails"): FailStore {
  return {
    read: () => get("quest", questId)?.[field],
    write: s => {
      const cur = get("quest", questId)
      if (!cur) return
      if (!s && !cur[field]) return
      save("quest", { ...cur, [field]: s })
    },
  }
}

/** Persisted failure counter on a Task document (survives restarts). */
export function taskFailStore(questId: string, taskId: string): FailStore {
  return {
    read: () => taskForQuest(questId, taskId)?.stepFails,
    write: s => {
      const cur = taskForQuest(questId, taskId)
      if (!cur) return
      if (!s && !cur.stepFails) return
      save("task", { ...cur, stepFails: s })
    },
  }
}

/** Posts one informational message when post-delivery or post-stop cleanup gives up after repeated errors. */
export function tellCleanupStopped(q: Quest, tries = waitTiming.finishTries) {
  tellChat(`wait-${q.id}-clean-${tries}`, q.project, cleanupGiveUpLine(q), { quest: q.id })
}

function rentReasonKey(why: string): string {
  const w = oneLine(why).toLowerCase()
  if (w.includes("missing") || w.includes("still needs")) return "missing"
  if (w.includes("past due")) return "past-due"
  if (w.includes("balance")) return "balance"
  if (w.includes("month")) return "month"
  if (w.includes("day")) return "day"
  return "other"
}

type RentBlock =
  | { key: string; cause: WaitCause; owner: boolean; group: GroupWaitKind; why: string; rentWhy?: string }

function rentBlockFor(settings: Settings | undefined, needsAsleepRented: boolean): RentBlock | undefined {
  if (needsAsleepRented && !settings?.rent.on) {
    return { key: "owner:rent-off", cause: "owner", owner: true, group: "owner:rent-off", why: RENT_OFF_WHY }
  }
  if (!settings?.rent.on) return undefined
  const rs = settings.rent_state
  if (!rs) return undefined
  if (rs.halted) {
    const why = rs.why || "Everything is stopped until you say go."
    return { key: "rent:halted", cause: "room", owner: false, group: "rent", why, rentWhy: why }
  }
  if (rs.owner === true && rs.why) {
    return {
      key: `rent:owner:${rentReasonKey(rs.why)}`,
      cause: "room",
      owner: true,
      group: "rent",
      why: rs.why,
      rentWhy: rs.why,
    }
  }
  if (rs.why && /limit for one day/i.test(rs.why)) {
    return { key: "rent:day", cause: "room", owner: false, group: "rent", why: rs.why, rentWhy: rs.why }
  }
  return undefined
}

/** Classifies a quest wait into a stable reason key, owner flag, cause, and optional workspace group. */
export function classifyWait(
  q: Pick<Quest, "behind" | "behindStuck" | "behindOwner" | "anyway">,
  w: Pick<Wait, "wait" | "cause" | "owner" | "wants">,
  settings?: Settings,
): WaitInfo {
  if (w.wants) {
    const hasFree = w.wants.models.some(m => m.until === undefined)
    if (hasFree) {
      return { key: `owner:model:${w.wants.tier}:${w.wants.model}`, cause: "owner", owner: true }
    }
    return { key: `limit:${w.wants.tier}`, cause: "limit", owner: false }
  }

  const low = oneLine(w.wait).toLowerCase()
  const isOwner = w.cause === "owner" || (w.owner === true && w.cause !== "limit")
  if (isOwner) {
    if (low.includes("no model is chosen")) {
      const tier = low.match(/no model is chosen for the ([a-z]+)/)?.[1] ?? "any"
      return { key: `owner:no-model:${tier}`, cause: "owner", owner: true }
    }
    if (low.includes("allows no server")) {
      return { key: "owner:no-server", cause: "owner", owner: true, group: "owner:no-server" }
    }
    if (low.includes("disk is full")) {
      return { key: "owner:disk", cause: "owner", owner: true, group: "owner:disk" }
    }
    if (low.includes("renting is off") || low.includes("rented server cannot wake")) {
      return { key: "owner:rent-off", cause: "owner", owner: true, group: "owner:rent-off" }
    }
    if (GIT_AUTH.test(w.wait)) {
      return { key: "owner:git-access", cause: "owner", owner: true, group: "owner:git-access" }
    }
    return { key: "owner:other", cause: "owner", owner: true }
  }

  if (w.cause === "quest" || (!q.anyway && (q.behind?.length ?? 0) > 0)) {
    const behind = [...new Set(q.behind ?? [])].sort((a, b) => a - b)
    const stuck = [...new Set(q.behindStuck ?? [])].filter(n => behind.includes(n)).sort((a, b) => a - b)
    const ownerB = [...new Set(q.behindOwner ?? [])].filter(n => behind.includes(n) && !stuck.includes(n)).sort((a, b) => a - b)
    const key = `behind:${behind.join(",")}${stuck.length ? `:s${stuck.join(",")}` : ""}${ownerB.length ? `:o${ownerB.join(",")}` : ""}`
    return { key, cause: "quest", owner: false }
  }

  if (w.cause === "limit") return { key: "limit", cause: "limit", owner: false }
  if (w.cause === "git" && isTechnicalHold(w.wait)) return { key: TECHNICAL_WAIT_KEY, cause: "git", owner: false }
  if (w.cause === "git") return { key: "git", cause: "git", owner: false, group: "git" }

  if (w.cause === "room") {
    if (workerChecking(w.wait)) return { key: "worker:checking", cause: "room", owner: false }
    if (w.wait === WORKER_QUEUE) return { key: "worker:queue", cause: "room", owner: false }
    if (w.wait === WAIT_PLACE) return { key: "place", cause: "room", owner: false }
    // A specific workshop wait still clears when an owned worker opens.
    // A genuinely sleeping worker is handled separately by waitsTick.
    const workshop = workshopWaitKey(w.wait)
    if (workshop) return { key: workshop, cause: "room", owner: false, group: workshop }
    const rb = rentBlockFor(settings, false)
    if (rb) {
      return {
        key: rb.key,
        cause: rb.cause,
        owner: rb.owner,
        group: rb.group,
        ...(rb.rentWhy && { rentWhy: rb.rentWhy }),
      }
    }
    if (/no server answers/i.test(w.wait)) {
      return { key: "server:down", cause: "room", owner: false, group: "server:down" }
    }
    if (/all servers are full/i.test(w.wait)) {
      return { key: "server:full", cause: "room", owner: false, group: "server:full" }
    }
    const srv = /^Server (\S+) /i.exec(w.wait)?.[1]
    if (srv) return { key: `server:fail:${srv}`, cause: "room", owner: false, group: "server:fail" }
    return { key: "server:full", cause: "room", owner: false, group: "server:full" }
  }

  return { key: "error", owner: false }
}

/** Computes the stored `wait` and monotonic `waitSeq` for a quest, preserving start time and `told` across restarts. */
export function nextQuestWait(
  q: Pick<Quest, "wait" | "waitSeq" | "why">,
  info: WaitInfo,
  now = Date.now(),
): { wait: QuestWait; waitSeq: number; changed: boolean } {
  const prev = q.wait
  // Correct a previously misclassified workshop wait in place. It is the
  // same ongoing queue entry, including any reminder already delivered.
  const correction = prev?.cause === "room" && (prev.key.startsWith("rent:") || prev.key === "server:full")
    && workshopWaitKey(q.why) === info.key
  if (prev && (prev.key === info.key || correction)) {
    const updated: QuestWait = {
      ...prev, key: info.key,
      ...(info.cause ? { cause: info.cause } : { cause: undefined }),
      ...(info.owner ? { owner: true } : { owner: undefined }),
      ...(info.group ? { group: info.group } : { group: undefined }),
      ...(info.rentWhy ? { rentWhy: info.rentWhy } : { rentWhy: undefined }),
    }
    const waitSeq = Math.max(q.waitSeq ?? 0, prev.n)
    const changed = prev.key !== updated.key || prev.cause !== updated.cause
      || prev.owner !== updated.owner
      || prev.group !== updated.group
      || prev.rentWhy !== updated.rentWhy
      || (q.waitSeq ?? 0) !== waitSeq
    return { wait: updated, waitSeq, changed }
  }
  const n = Math.max(q.waitSeq ?? 0, prev?.n ?? 0) + 1
  return {
    wait: {
      n,
      key: info.key,
      ...(info.cause && { cause: info.cause }),
      ...(info.owner && { owner: true }),
      ...(info.group && { group: info.group }),
      ...(info.rentWhy && { rentWhy: info.rentWhy }),
      at: now,
    },
    waitSeq: n,
    changed: true,
  }
}

/** Timestamp of the currently open `waits` event on `q`, if any. */
export function openWaitAt(q: Pick<Quest, "events" | "at">): number {
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") return e.at
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") break
  }
  return q.at
}

function waitsOnlyOnQuestions(q: Quest, tasks: readonly Task[]): boolean {
  const open = (q.questions ?? []).filter(x => x.state === "open")
  if (!open.length) return false
  const openThreads = new Set(open.map(x => x.thread))
  if (q.state === "planning") return !!q.leader && !q.leader.ended && openThreads.has(q.leader.thread)
  if (q.state === "judging") return !!q.judge && !q.judge.ended && openThreads.has(q.judge.thread)
  if (q.state === "working") {
    const done = (n: number) => tasks.find(t => t.n === n)?.state === "done"
    for (const t of tasks) {
      if (t.state === "waiting" && t.after.every(done)) return false
      if (t.state === "running") {
        if (t.commit && t.checked) return false
        if (t.check && !t.check.ended) {
          if (!openThreads.has(t.check.thread)) return false
        } else if (t.run && !t.run.ended) {
          if (!openThreads.has(t.run.thread)) return false
        } else {
          return false
        }
      }
    }
    return true
  }
  return false
}

/** Returns an asleep rented server that an active run or unsent answer of `q` currently needs, if any. */
export function asleepRentedServerFor(q: Quest, tasks: readonly Task[]): Server | undefined {
  const openThreads = new Set((q.questions ?? []).filter(x => x.state === "open").map(x => x.thread))
  const serverIds: string[] = []
  const addRun = (r?: Run) => {
    if (r && !r.ended && !openThreads.has(r.thread)) serverIds.push(r.server)
  }
  if (q.state === "planning") addRun(q.leader)
  else if (q.state === "judging") addRun(q.judge)
  else if (q.state === "working") {
    for (const t of tasks) {
      if (t.state !== "running") continue
      addRun(t.run)
      addRun(t.check)
    }
  }
  for (const x of q.questions ?? []) {
    if (x.state === "answered" && !x.sent) serverIds.push(x.server)
  }
  for (const id of serverIds) {
    const s = get("server", id)
    if (s?.rented?.state === "asleep") return s
  }
  return undefined
}

const sameNums = (a?: number[], b?: number[]) =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i])

function appendEvents(q: Quest, added: Omit<Happened, "at">[], now: number): Happened[] {
  const next = added.map(e => {
    const out: Happened = { at: now, what: e.what }
    if (e.cause) out.cause = e.cause
    if (e.why) out.why = e.why.slice(0, 300)
    return out
  })
  return [...(q.events ?? []), ...next].slice(-EVENTS_MAX)
}

function formatSingleWait(p: Project, q: Quest, tasks: Task[], now: number): string {
  const sentence = waitLine(q, tasks, {
    guest: false,
    ask: p.push === "ask",
    live: !!p.live,
    archived: !!p.archived,
    title: n => all("quest").find(o => o.project === q.project && o.n === n)?.title,
    now,
  })
  const head = `Quest ${q.n}: `
  const sep = " — "
  const title = oneLine(q.title)
  const room = LINE_MAX - head.length - sep.length - sentence.length
  if (title && room >= 12) return `${head}${cutWord(title, room)}${sep}${sentence}`
  return cutWord(title ? `${head}${cutWord(title, 40)}${sep}${sentence}` : `${head}${sentence}`, LINE_MAX)
}

function isActiveWaitState(state: Quest["state"]): boolean {
  return state === "posted" || state === "planning" || state === "working" || state === "judging" || state === "pushing"
}

/**
 * Refreshes dynamic waits (rented-server blocks, blocker status, archived-room fallback)
 * and posts due wait messages — immediately for owner waits, after `waitTiming.delayMs` for others,
 * grouped across quests of one workspace that share a server, storage, or rent wait.
 */
export function waitsTick(now = Date.now()) {
  const settings = get("settings", "main")
  const allQuests = all("quest")
  const allTasks = all("task")
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of allTasks) {
    const list = tasksByQuest.get(t.quest)
    if (list) list.push(t)
    else tasksByQuest.set(t.quest, [t])
  }
  const questByProjectN = new Map<string, Quest>()
  for (const q of allQuests) questByProjectN.set(`${q.project}:${q.n}`, q)

  const candidates: Quest[] = []

  for (const initial of allQuests) {
    const p = get("project", initial.project)
    if (!p || p.archived) continue
    if (!isActiveWaitState(initial.state)) continue

    let q = get("quest", initial.id) ?? initial
    const qTasks = tasksByQuest.get(q.id) ?? []

    // A quest that waits only on an open question is no silent wait.
    if (waitsOnlyOnQuestions(q, qTasks)) continue

    // 1. Dynamic blocker status for quests behind another quest.
    if (!q.anyway && q.behind?.length) {
      const blockers = q.behind
        .map(n => questByProjectN.get(`${q.project}:${n}`))
        .filter((o): o is Quest => !!o && o.state !== "delivered" && o.state !== "stopped")
      const stuckNums = blockers.filter(o => o.state === "stuck" && (!o.help || o.help.state === "asked")).map(o => o.n)
      const ownerNums = blockers.filter(o => o.state !== "stuck" && needsYou(o, now)).map(o => o.n)
      const behindStuck = stuckNums.length ? stuckNums : undefined
      const behindOwner = ownerNums.length ? ownerNums : undefined
      const nextQ: Quest = { ...q, behindStuck, behindOwner }
      const info = classifyWait(nextQ, { wait: q.why ?? "Waiting for another quest.", cause: "quest" }, settings)
      const wState = nextQuestWait(q, info, q.wait?.key === info.key ? q.wait.at : now)
      if (!sameNums(q.behindStuck, behindStuck) || !sameNums(q.behindOwner, behindOwner) || wState.changed || !q.wait) {
        const curW = openWait(q)
        const ev = !curW.open || curW.cause !== "quest"
          ? appendEvents(q, [{ what: "waits", cause: "quest", why: q.why ?? "Waiting for another quest." }], now)
          : q.events
        q = save("quest", { ...nextQ, wait: wState.wait, waitSeq: wState.waitSeq, ...(ev !== q.events && { events: ev }) })
      }
    }

    // Rebuild a launch wait before an old capacity notice can reach chat.
    // Adoption normally closes it immediately, but a crash can split the two writes.
    const pending = q.state === "planning" ? (q as Kept).workerStart
      : q.state === "working" && qTasks.some(t => t.state === "waiting" && (t as KeptTask).workerStart)
    const rental = q.wait?.key === "owner:rent-off" || q.wait?.key.startsWith("rent:")
    if ((pending || q.wait?.key === "worker:checking") && (q.anyway || !q.behind?.length)
        && !q.wants && (rental || (!q.wait?.owner && openWait(q).cause !== "owner"))) {
      updateQuestWait(p, q)
      q = get("quest", q.id) ?? q
    }

    // 2. Asleep rented machine needed by an active run or unsent answer when renting is not allowed.
    const recovering = q.wait?.key === "worker:checking" || q.wait?.key === "worker:queue"
    const asleep = !recovering && asleepRentedServerFor(q, qTasks)
    if (asleep) {
      const rb = rentBlockFor(settings, true)
      if (rb) {
        const info: WaitInfo = {
          key: rb.key,
          cause: rb.cause,
          owner: rb.owner,
          group: rb.group,
          ...(rb.rentWhy && { rentWhy: rb.rentWhy }),
        }
        const wState = nextQuestWait(q, info, now)
        const curW = openWait(q)
        const needEv = !curW.open || curW.cause !== rb.cause
        if (wState.changed || !q.wait || q.why !== rb.why || needEv) {
          const ev = needEv ? appendEvents(q, [{ what: "waits", cause: rb.cause, why: rb.why }], now) : q.events
          q = save("quest", { ...q, why: rb.why, wait: wState.wait, waitSeq: wState.waitSeq, ...(ev !== q.events && { events: ev }) })
        }
      } else if (q.wait && (q.wait.key === "owner:rent-off" || q.wait.key.startsWith("rent:"))) {
        const curW = openWait(q)
        const ev = curW.open ? appendEvents(q, [{ what: "on" }], now) : q.events
        q = save("quest", { ...q, why: undefined, wait: undefined, ...(ev !== q.events && { events: ev }) })
      }
    } else if (q.wait && (q.wait.key === "owner:rent-off" || q.wait.key.startsWith("rent:"))) {
      // No asleep rented run: if the wait came from an asleep rented server (why matches rent text), clear it;
      // otherwise the quest is still waiting on own servers (cause "room") — reclassify with current rent state.
      const ow = openWait(q)
      const fromAsleep = q.wait.key === "owner:rent-off" || (!!q.wait.rentWhy && q.why === q.wait.rentWhy)
      if (fromAsleep) {
        const ev = ow.open ? appendEvents(q, [{ what: "on" }], now) : q.events
        q = save("quest", { ...q, why: undefined, wait: undefined, ...(ev !== q.events && { events: ev }) })
      } else if (ow.open && ow.cause === "room" && q.why && q.why !== WAIT_PLACE) {
        const info = classifyWait(q, { wait: q.why, cause: "room" }, settings)
        const wState = nextQuestWait(q, info, now)
        if (wState.changed) {
          q = save("quest", { ...q, wait: wState.wait, waitSeq: wState.waitSeq })
        }
      }
    } else {
      // 3. Reclassify room waits if renting just became blocked, or hydrate legacy/seeded open waits.
      const ow = openWait(q)
      if (ow.open && ow.cause === "room" && q.why !== WAIT_PLACE) {
        const info = classifyWait(q, { wait: q.why ?? "All servers are full.", cause: "room" }, settings)
        const wState = nextQuestWait(q, info, q.wait ? now : openWaitAt(q))
        if (wState.changed || !q.wait) {
          q = save("quest", { ...q, wait: wState.wait, waitSeq: wState.waitSeq })
        }
      } else if (!q.wait && (ow.open || q.wants)) {
        const inferred: Pick<Wait, "wait" | "cause" | "owner" | "wants"> = {
          wait: q.why ?? (q.wants ? `The model ${q.wants.model} has reached its limit.` : "Waiting."),
          cause: ow.cause ?? (q.wants ? "owner" : undefined),
          owner: ow.cause === "owner" || (!!q.wants && q.wants.models.some(m => m.until === undefined)),
          wants: q.wants,
        }
        const info = classifyWait(q, inferred, settings)
        const wState = nextQuestWait(q, info, openWaitAt(q))
        q = save("quest", { ...q, wait: wState.wait, waitSeq: wState.waitSeq })
      }
    }

    // Clear server-down wait as soon as an allowed own server answers again, so an in-flight git/start never posts a stale outage.
    if (q.wait?.key === "server:down" && all("server").some(s => !s.rented && s.on && allowed(p, s) && s.load?.online)) {
      const ow = openWait(q)
      const ev = ow.open ? appendEvents(q, [{ what: "on" }], now) : q.events
      q = save("quest", { ...q, why: undefined, wait: undefined, ...(ev !== q.events && { events: ev }) })
    }

    if (q.wait) candidates.push(q)
  }

  // 4. Group shared waits (server / git / rent / shared owner server-or-git blocks) by (project, group, key).
  const grouped = new Map<string, Quest[]>()
  const singles: Quest[] = []
  for (const q of candidates) {
    if (!q.wait) continue
    if (q.wait.group) {
      const bKey = `${q.project}\0${q.wait.group}\0${q.wait.key}`
      const list = grouped.get(bKey)
      if (list) list.push(q)
      else grouped.set(bKey, [q])
    } else {
      singles.push(q)
    }
  }

  for (const items of grouped.values()) {
    items.sort((a, b) => a.n - b.n)
    const alreadyTold = items.find(q => q.wait?.told && get("message", q.wait.told))
    if (alreadyTold) {
      const msgId = alreadyTold.wait!.told!
      for (const q of items) {
        if (!q.wait || q.wait.told) continue
        if (q.wait.owner || now - q.wait.at >= waitTiming.delayMs) {
          save("quest", { ...q, wait: { ...q.wait, told: msgId } })
        }
      }
      continue
    }

    const due = items.some(q => q.wait && (q.wait.owner || now - q.wait.at >= waitTiming.delayMs))
    if (!due) continue

    const first = items[0]!
    const p = get("project", first.project)
    if (!p || p.archived) continue
    const msgId = `wait-${first.id}-${first.wait!.n}`
    const asks = items.some(q => !!q.wait?.owner)
    const kind = first.wait!.group as GroupWaitKind
    const text = items.length === 1
      ? formatSingleWait(p, first, tasksByQuest.get(first.id) ?? [], now)
      : groupWaitLine(items, kind, {
          rentWhy: first.wait!.rentWhy,
          rentOwner: asks,
          rentHalted: first.wait!.key === "rent:halted",
          rentOn: first.wait!.key !== "owner:rent-off",
        })
    tellChat(msgId, p.id, text, {
      ...(items.length === 1 && { quest: first.id }),
      ...(asks && { asks: true }),
    })
    for (const q of items) {
      if (!q.wait) continue
      save("quest", { ...q, wait: { ...q.wait, told: msgId } })
    }
  }

  for (const q of singles) {
    // A protected repair is a record in the quest, not a message to anybody.
    if (!q.wait || q.wait.told || q.wait.key === TECHNICAL_WAIT_KEY) continue
    if (!q.wait.owner && now - q.wait.at < waitTiming.delayMs) continue
    const p = get("project", q.project)
    if (!p || p.archived) continue
    const msgId = `wait-${q.id}-${q.wait.n}`
    const asks = !!q.wait.owner
    const text = formatSingleWait(p, q, tasksByQuest.get(q.id) ?? [], now)
    tellChat(msgId, p.id, text, {
      quest: q.id,
      ...(asks && { asks: true }),
    })
    save("quest", { ...q, wait: { ...q.wait, told: msgId } })
  }
}
