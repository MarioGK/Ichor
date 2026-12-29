/** Which earlier quests a wish names, and waiting behind them. */
import { isOpenQuest } from "../absent.ts"
import { needsYou, openWait } from "../status.ts"
import { all } from "../store.ts"
import type { Quest } from "../types.ts"
import { classifyWait, nextQuestWait } from "../waits.ts"
import { buildsOnNumbers } from "../first.ts"
import { type Kept, sameNums, tasksOf } from "./kept.ts"
import { type Event, move } from "./record.ts"
import { questNumsText } from "./say.ts"
import { idleForPrerequisite, prerequisiteTime } from "./waiting-clock.ts"

export function buildOnBlockers(q: Quest, opts: { afterOnly?: boolean } = {}): Quest[] {
  if (q.small) return []
  const fromWords = opts.afterOnly ? [] : buildsOnNumbers(q)
  const fromAfter = (q.after ?? []).filter(n => Number.isInteger(n) && n > 0 && n !== q.n)
  const afterSet = new Set(fromAfter)
  const wordsSet = new Set(fromWords)
  if (!afterSet.size && !wordsSet.size) return []
  return all("quest")
    .filter(o => {
      if (o.project !== q.project || o.id === q.id) return false
      // A Leader cut (part) can replan around a stopped sibling. Explicit dependencies from the God wait for the owner.
      if (!q.part && afterSet.has(o.n)) {
        return o.state !== "delivered" && !((o.state === "stopped" || o.state === "stuck") && !!o.pushed)
      }
      return !o.small && (wordsSet.has(o.n) || afterSet.has(o.n)) && isOpenQuest(o)
    })
    .sort((a, b) => a.n - b.n)
}

export function buildsOnWhy(blockers: Quest[]): string {
  return `Comes after ${questNumsText(blockers.map(o => o.n))}, which it builds on.`
}

/** Current dependency status, independent of the original recovery link. */
export function behindState(blockers: Quest[]) {
  const behind = blockers.map(o => o.n)
  const stuckNums = blockers.filter(o => o.state === "stuck" && (!o.help || o.help.state === "asked")).map(o => o.n)
  const ownerNums = blockers.filter(o => o.state !== "stuck" && needsYou(o)).map(o => o.n)
  const behindStuck = stuckNums.length ? stuckNums : undefined
  const behindOwner = ownerNums.length ? ownerNums : undefined
  const stoppedNums = blockers.filter(o => o.state === "stopped").map(o => o.n)
  const behindStopped = stoppedNums.length ? stoppedNums : undefined
  return { behind, behindStuck, behindOwner, behindStopped }
}

export function holdBehind(
  q: Kept,
  blockers: Quest[],
  opts: { why: string; ready?: number; recordWaited?: boolean },
) {
  const { behind, behindStuck, behindOwner, behindStopped } = behindState(blockers)
  const waited = opts.recordWaited ? [...new Set([...(q.waited ?? []), ...behind])].sort((a, b) => a - b) : q.waited
  const curWait = openWait(q)
  const waitEv: Event[] = !curWait.open || curWait.cause !== "quest"
    ? [{ what: "waits", cause: "quest", why: opts.why }]
    : []
  const info = classifyWait({ ...q, behind, behindStuck, behindOwner }, { wait: opts.why, cause: "quest" })
  const wState = nextQuestWait(q, info)
  const readyChanged = opts.ready !== undefined && q.ready !== opts.ready
  const clock = behind.length && (!q.clock?.held || !q.clock.prerequisites?.length) && idleForPrerequisite(q, tasksOf(q))
    ? prerequisiteTime(q, true) : undefined
  if (
    readyChanged
    || clock
    || !sameNums(q.behind, behind)
    || !sameNums(q.behindStuck, behindStuck)
    || !sameNums(q.behindOwner, behindOwner)
    || !sameNums(q.behindStopped, behindStopped)
    || (opts.recordWaited && !sameNums(q.waited, waited))
    || q.why !== opts.why
    || q.wants
    || waitEv.length
    || wState.changed
    || !q.wait
  ) {
    move(q, {
      ...(clock && { clock }),
      ...(opts.ready !== undefined && { ready: opts.ready }),
      behind,
      behindStuck,
      behindOwner,
      behindStopped,
      ...(opts.recordWaited && { waited }),
      why: opts.why,
      wait: wState.wait,
      waitSeq: wState.waitSeq,
    }, ...waitEv)
  }
}
