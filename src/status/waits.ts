/**
 * Plain wait, paused, and queue-position sentences for quest status.
 */
import { RECOVERY_REVIEW_WAIT } from "../recovery-hold.ts"
import { can } from "../rights.ts"
import type { Quest, QuestState, WaitCause } from "../types.ts"
import {
  clip,
  joinList,
  MAX_SENTENCE,
  oneLine,
  plainRoom,
  rentWaitSentence,
  SMALL_NEXT,
  type SayOpts,
} from "./shared.ts"

export const pausedBeforeNow: Record<QuestState, string> = {
  posted: "Paused before a Leader picked it up.",
  planning: "Paused while a Leader was planning.",
  asking: "Paused while waiting for you to review the plan.",
  working: "Paused while the team was building.",
  judging: "Paused while the Angel was checking the work.",
  "push?": "Paused before updating the repository.",
  pushing: "Paused during the repository update.",
  going: "Paused while waiting for the live site.",
  delivered: "Paused after delivery.",
  stopped: "Paused after being stopped.",
  stuck: "Paused while stuck.",
  paused: "This quest is paused.",
}

export const pausedBeforeSmall: Partial<Record<QuestState, string>> = {
  posted: "Paused before building began.",
  planning: "Paused before building began.",
  asking: "Paused before building began.",
  working: "Paused while building.",
}

export const smallPostedWait: Record<WaitCause, string> = {
  room: "Waiting for a free server before building begins.",
  limit: "Waiting for a model limit to reset before building.",
  git: "Waiting for the project storage before building.",
  quest: "Waiting for another quest to finish first.",
  owner: "Waiting for you before building can begin.",
}

export const waitByCause: Record<WaitCause, Record<"posted" | "planning" | "working" | "judging" | "short" | "pushing", string>> = {
  room: {
    posted: "Waiting for a free server before planning begins.",
    planning: "Waiting for a free server so the Leader can plan.",
    working: "Waiting for a free server to run the next task.",
    judging: "Waiting for a free server so the Angel can run.",
    short: "Waiting for a free server to run the short check.",
    pushing: "Waiting for a free server to finish adding the work.",
  },
  limit: {
    posted: "Waiting for a model limit to reset before planning.",
    planning: "Waiting for a model limit to reset so the Leader can plan.",
    working: "Waiting for a model limit to reset before the next task.",
    judging: "Waiting for a model limit to reset so the Angel can run.",
    short: "Waiting for a model limit to reset before the short check.",
    pushing: "Waiting for a model limit to reset before finishing.",
  },
  git: {
    posted: "Waiting for the project storage before planning.",
    planning: "Waiting for the project storage before planning.",
    working: "Waiting for the project storage before the next task.",
    judging: "Waiting for the project storage before the Angel runs.",
    short: "Waiting for the project storage before the short check.",
    pushing: "Waiting for the project storage to add the finished work.",
  },
  quest: {
    posted: "Waiting for another quest to finish first.",
    planning: "Waiting for another quest before planning.",
    working: "Waiting for another quest to finish first.",
    judging: "Waiting for another quest before the Angel runs.",
    short: "Waiting for another quest before the short check.",
    pushing: "Waiting for another quest before adding the work.",
  },
  owner: {
    posted: "Waiting for you before planning can begin.",
    planning: "Waiting for you before planning continues.",
    working: "Waiting for you before the next task starts.",
    judging: "Waiting for you before the Angel runs.",
    short: "Waiting for you before the short check.",
    pushing: "Waiting for you before adding the work.",
  },
}

export const genericWait: Record<"posted" | "planning" | "working" | "judging" | "short" | "pushing", string> = {
  posted: "Waiting before planning can begin.",
  planning: "Waiting before the Leader can plan.",
  working: "Waiting before the next task can start.",
  judging: "Waiting before the Angel can start.",
  short: "Waiting before the short check can start.",
  pushing: "Waiting to update the repository.",
}

export function behindSentence(nums: number[] | undefined, stuckNums?: number[], stoppedNums?: number[], ownerNums?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const stoppedSet = new Set((stoppedNums ?? []).filter(n => unique.includes(n)))
  const stuckSet = new Set((stuckNums ?? []).filter(n => unique.includes(n) && !stoppedSet.has(n)))
  const stopped = unique.filter(n => stoppedSet.has(n))
  const ownerSet = new Set((ownerNums ?? []).filter(n => unique.includes(n) && !stuckSet.has(n)))
  const stuck = unique.filter(n => stuckSet.has(n))
  const owner = unique.filter(n => ownerSet.has(n))
  // Keep under 115 chars so line(say) stays under 160 chars together with `next`.
  const budget = 115
  let text: string
  if (unique.length === 1) {
    const n = unique[0]!
    if (owner.length && !stopped.length) return `Comes after quest ${n}, which waits for you.`
    text = stopped.length
      ? `Comes after quest ${n}, which was stopped.`
      : stuck.length
        ? `Comes after quest ${n}, which is stuck.`
        : `Comes after quest ${n}.`
  } else {
    const base = `Comes after quests ${joinList(unique.map(String))}`
    if (!stopped.length && !stuck.length) {
      text = `${base}.`
    } else if (!stopped.length) {
      if (stuck.length === unique.length) text = `${base}, which are stuck.`
      else if (stuck.length === 1) text = `${base} (quest ${stuck[0]} is stuck).`
      else text = `${base} (quests ${joinList(stuck.map(String))} are stuck).`
    } else if (!stuck.length) {
      if (stopped.length === unique.length) text = `${base}, which were stopped.`
      else if (stopped.length === 1) text = `${base} (quest ${stopped[0]} was stopped).`
      else text = `${base} (quests ${joinList(stopped.map(String))} were stopped).`
    } else {
      const stoppedPart = stopped.length === 1
        ? `quest ${stopped[0]} was stopped`
        : `quests ${joinList(stopped.map(String))} were stopped`
      const stuckPart = stuck.length === 1
        ? `quest ${stuck[0]} is stuck`
        : `quests ${joinList(stuck.map(String))} are stuck`
      text = `${base} (${stoppedPart}; ${stuckPart}).`
    }
  }
  if (text.length <= budget) return text
  if (stopped.length && stuck.length) {
    return clip(`Comes after ${unique.length} earlier quests (${stopped.length} stopped, ${stuck.length} stuck).`, budget)
  }
  if (stopped.length) {
    return clip(`Comes after ${unique.length} earlier quests (${stopped.length} stopped).`, budget)
  }
  return stuck.length
    ? clip(`Comes after ${unique.length} earlier quests (${stuck.length} stuck).`, budget)
    : owner.length
      ? clip(`Comes after ${unique.length} earlier quests (${owner.length} waiting for you).`, budget)
      : clip(`Comes after ${unique.length} earlier quests.`, budget)
}

function firstBehindSentence(nums: number[] | undefined, stuckNums?: number[], movedUp?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const stuckSet = new Set((stuckNums ?? []).filter(n => unique.includes(n)))
  const stuck = unique.filter(n => stuckSet.has(n))
  const moved = [...new Set(movedUp ?? [])].filter(n => Number.isFinite(n))
  const budget = 115
  const sameSet = moved.length > 0 && moved.length === unique.length && moved.every(n => unique.includes(n))
  const waitBase = unique.length === 1 ? `Waits for quest ${unique[0]}` : `Waits for quests ${joinList(unique.map(String))}`

  let text: string
  if (!moved.length) {
    if (!stuck.length) text = `First in line. ${waitBase}.`
    else if (stuck.length === unique.length) text = `First in line. ${waitBase}, which ${unique.length === 1 ? "is" : "are"} stuck.`
    else if (stuck.length === 1) text = `First in line. ${waitBase} (quest ${stuck[0]} is stuck).`
    else text = `First in line. ${waitBase} (quests ${joinList(stuck.map(String))} are stuck).`
  } else if (sameSet && !stuck.length) {
    text = `First in line. ${waitBase}, which moved up with it.`
  } else {
    let waitPart = waitBase
    if (stuck.length === unique.length) waitPart = `${waitBase} (stuck)`
    else if (stuck.length === 1) waitPart = `${waitBase} (quest ${stuck[0]} is stuck)`
    else if (stuck.length > 1) waitPart = `${waitBase} (quests ${joinList(stuck.map(String))} are stuck)`
    text = `First in line. ${waitPart}; ${joinList(moved.map(String))} moved up with it.`
  }
  if (text.length <= budget) return text

  const qCount = `${unique.length} ${unique.length === 1 ? "quest" : "quests"}`
  if (moved.length && stuck.length) {
    return clip(`First in line. Waits for ${qCount} (${stuck.length} stuck); ${moved.length} moved up with it.`, budget)
  }
  if (moved.length) {
    return sameSet
      ? clip(`First in line. Waits for ${qCount}, which moved up with it.`, budget)
      : clip(`First in line. Waits for ${qCount}; ${moved.length} moved up with it.`, budget)
  }
  return stuck.length
    ? clip(`First in line. Waits for ${qCount} (${stuck.length} stuck).`, budget)
    : clip(`First in line. Waits for ${qCount}.`, budget)
}

function movedUpBehindSentence(nums: number[] | undefined, stuckNums: number[] | undefined, forN: number, stoppedNums?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const budget = 115
  const suffix = `; moved up for quest ${forN}.`
  const base = behindSentence(unique, stuckNums, stoppedNums)
  if (base) {
    const full = `${base.replace(/\.$/, "")}${suffix}`
    if (full.length <= budget) return full
  }
  const stuck = unique.filter(n => (stuckNums ?? []).includes(n))
  return stuck.length
    ? clip(`Comes after ${unique.length} quests (${stuck.length} stuck)${suffix}`, budget)
    : clip(`Comes after ${unique.length} quests${suffix}`, budget)
}

export function movedUpPlaceSentence(forN: number): string {
  return clip(`Moved up for quest ${forN}. Gets the next free place.`, 115)
}

/** A stuck quest keeps the original wait link for delivery verification.
 * Its current blockers can change while that saved link stays the same. */
export function recoveryWaitLine(q: Quest) {
  const h = q.help
  if (h?.after === undefined) return
  if (!h.forIchor && !h.repairKey && !q.part && !q.small && q.after?.includes(h.after) && q.behind) {
    if (!q.behind.length) return "Prerequisites finished. Waiting for recovery."
    const line = behindSentence(q.behind, q.behindStuck, q.behindStopped, q.behindOwner)?.replace(/^Comes after/, "Waits for")
    if (line) return line.length <= 90 ? line : `Waits for ${q.behind.length} earlier quests.`
  }
  return `Waits for quest ${h.after}, then goes on by itself.`
}

export function waitingFor(q: Quest): string | undefined {
  if (q.first) {
    if (q.behindStopped?.some(n => q.behind?.includes(n))) {
      const wait = behindSentence(q.behind, q.behindStuck, q.behindStopped, q.behindOwner)!.replace(/^Comes after/, "Waits for")
      const moved = q.first.with.length ? ` ${joinList(q.first.with.map(String))} moved up with it.` : ""
      const text = `First in line. ${wait}${moved}`
      if (text.length <= 115) return text
    }
    return firstBehindSentence(q.behind, q.behindStuck, q.first.with)
  }
  return q.firstFor !== undefined
    ? movedUpBehindSentence(q.behind, q.behindStuck, q.firstFor, q.behindStopped)
    : behindSentence(q.behind, q.behindStuck, q.behindStopped, q.behindOwner)
}

export function behindYou(q: Pick<Quest, "behind" | "behindStuck" | "first" | "may" | "behindStopped">, opts: SayOpts): string {
  const unique = [...new Set(q.behind ?? [])].filter(n => Number.isFinite(n))
  const stopped = [...new Set(q.behindStopped ?? [])].filter(n => unique.includes(n))
  const stuck = [...new Set(q.behindStuck ?? [])].filter(n => unique.includes(n) && !stopped.includes(n))
  if (!stopped.length && !stuck.length) return q.first || !can(q, "first") ? "You have nothing to do." : "You have nothing to do, or press This one first."
  if (stopped.length && !stuck.length) {
    if (stopped.length === 1) return `Start quest ${stopped[0]} again.`
    const plain = `Start quests ${joinList(stopped.map(String))} again.`
    if (plain.length <= MAX_SENTENCE) return plain
    return clip("Start the stopped quests again.", MAX_SENTENCE)
  }
  if (stopped.length && stuck.length) {
    const stoppedPart = stopped.length === 1
      ? `Start quest ${stopped[0]} again`
      : `Start quests ${joinList(stopped.map(String))} again`
    const stuckPart = stuck.length === 1
      ? `help quest ${stuck[0]} on`
      : `help quests ${joinList(stuck.map(String))} on`
    const full = `${stoppedPart}, ${stuckPart}.`
    if (full.length <= MAX_SENTENCE) return full
    return clip("Start the stopped quests again, help the stuck ones on.", MAX_SENTENCE)
  }
  const suffix = " on."
  if (stuck.length === 1) {
    const n = stuck[0]!
    const prefix = `Help quest ${n}`
    const rawTitle = oneLine(opts.title?.(n) ?? "")
    const room = Math.min(50, MAX_SENTENCE - prefix.length - suffix.length - 3)
    if (rawTitle && room >= 12) return `${prefix} (${clip(rawTitle, room)})${suffix}`
    return `${prefix}${suffix}`
  }
  const withTitles = stuck.map(n => {
    const raw = oneLine(opts.title?.(n) ?? "")
    return raw ? `quest ${n} (${clip(raw, 28)})` : `quest ${n}`
  })
  const full = `Help ${joinList(withTitles)}${suffix}`
  if (full.length <= MAX_SENTENCE) return full
  const plain = `Help quests ${joinList(stuck.map(String))}${suffix}`
  if (plain.length <= MAX_SENTENCE) return plain
  return clip(`Help the stuck quests${suffix}`, MAX_SENTENCE)
}

export function roomWaitNow(q: Quest, stage: "posted" | "planning" | "working" | "judging" | "short" | "pushing"): string {
  if (q.wait?.key.startsWith("rent:")) {
    return rentWaitSentence(q.wait.rentWhy, {
      owner: q.wait.owner,
      halted: q.wait.key === "rent:halted",
      rentOn: true,
    })
  }
  if (RECOVERY_REVIEW_WAIT.test(q.why ?? "")) return q.why!
  if (plainRoom(q.why)) return q.why
  if (/no server answers/i.test(q.why ?? "")) return "No server answers right now."
  return waitByCause.room[stage]
}

export function nextAfterJudge(opts: SayOpts, guest?: boolean): string {
  if (guest) {
    if (opts.ask) return "Then the owner decides when to finish it."
    return opts.live ? "Then it goes live." : "Then Ichor updates the repository."
  }
  if (opts.ask) return "If it passes, you decide when to finish it."
  return opts.live ? "If it passes, it goes live." : "If it passes, Ichor updates the repository."
}

export function ownerWaitYou(q: Quest): string {
  const w = oneLine(q.why ?? "").toLowerCase()
  if (RECOVERY_REVIEW_WAIT.test(q.why ?? "")) return "Review the recovery records before retrying this task."
  if (w.includes("no model is chosen")) return "Choose a model in workspace settings so work can continue."
  if (w.includes("allows no server")) return "Allow an active server in workspace settings so work can continue."
  if (w.includes("disk is full")) return "Free some disk space on a server so work can continue."
  if (w.includes("renting is off") || w.includes("rented server cannot wake")) return "Turn renting back on in server settings so work can continue."
  if (/permission denied|authentication failed|could not read username|repository not found/.test(w)) {
    return "Check project access or sign-in so work can continue."
  }
  return "Open workspace settings to fix what holds this quest up."
}

export function ownerWaitNext(q: Quest, opts: SayOpts): string {
  if (q.small && (q.state === "posted" || q.state === "planning" || q.state === "working")) return SMALL_NEXT
  if (q.state === "posted") return "Next, a Leader will plan the work."
  if (q.state === "planning") return "Then the plan is reviewed or building begins."
  if (q.state === "working") return "Then the Angel tries the whole."
  if (q.state === "judging") return nextAfterJudge(opts, false)
  if (q.state === "pushing") return opts.live ? "Then it waits for the live site to update." : "It will be marked delivered once added."
  return "It will be marked delivered once the update is live."
}

export function ownerWaitNow(q: Quest): string {
  if (RECOVERY_REVIEW_WAIT.test(q.why ?? "")) return q.why!
  if (q.small && (q.state === "posted" || q.state === "planning")) return smallPostedWait.owner
  if (q.state === "posted") return waitByCause.owner.posted
  if (q.state === "planning") return waitByCause.owner.planning
  if (q.state === "working") return waitByCause.owner.working
  if (q.state === "judging") return q.short ? waitByCause.owner.short : waitByCause.owner.judging
  if (q.state === "pushing") return waitByCause.owner.pushing
  return "Waiting for you before going live."
}
