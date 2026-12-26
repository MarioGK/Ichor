/** A live quest is taken back, or brought in again. */
import * as liveTry from "../live-try.ts"
import { bringBack, takeBack } from "../takeback.ts"
import { all, get, save } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { lookUndo, type UndoLater, rememberRange } from "../undo.ts"
import type { Project, Quest, Undo, UndoFound } from "../types.ts"
import { tellChat } from "../waits.ts"
import { type Kept, branchOf, fresh, hasBegun } from "./kept.ts"
import { writeQuest } from "./record.ts"
import { addRepairTask } from "./orders.ts"
import { markMainMoved } from "./turn.ts"
import { goingState } from "./live.ts"
import { fails, once } from "../quests.ts"

// --- The owner takes a live quest back ---

/** The orders about a quest that is live. Nothing is taken out without the owner's "yes" to what was found. */
export function takeItBack(q: Kept, text: string) {
  const u = q.undo
  const go = (undo: Undo | undefined) => { fails.delete(`undo ${q.id}`); writeQuest(q, { undo }) }
  if (text.startsWith("repair\n")) {
    const words = text.slice(7).trim()
    if (u?.state === "taken" && q.state === "stopped" && words) go({ ...u, state: "bringing", at: Date.now(), why: undefined, words })
    return
  }
  if (q.state !== "delivered" || q.report || !q.commit) return
  if (text === "" && u?.state !== "taking") go({ state: "looking", at: Date.now() })
  else if (text === "no" && (u?.state === "looking" || u?.state === "asks")) go(undefined)
  else if (text === "yes" && u?.state === "asks" && u.found?.can === "yes") go({ ...u, state: "taking", at: Date.now(), why: undefined })
}

/** The quest as it is now, only while it is still where this step found it. Read anew after every wait. */
export function undoing(q: Quest, state: Undo["state"]) {
  const now = fresh(q), p = now && get("project", now.project)
  return now?.undo?.state === state && p && !p.archived ? { q: now, p, u: now.undo } : undefined
}

/** One that rode with another has no `tip`: its own work ends where the Angel passed it. */
export const undoQuest = (q: Kept) => ({ n: q.n, title: q.title, base: q.base, tip: q.tip ?? q.passed, commit: q.commit })
/** Quests of one train went live inside the last commit of the lead, so nobody knows exactly what is whose, and none is taken out alone. */
export const undoTarget = (q: Kept) => all("quest").some(o => o.project === q.project && o.commit === q.commit && !o.tip) ? { ...undoQuest(q), tip: undefined } : undoQuest(q)

/** What went live at the same time or later, and what is at work and builds on it. Those taken back since then come marked, only for their commits. */
export function laterThan(q: Kept): UndoLater[] {
  const since = q.pushed ?? q.ended ?? q.at, named = new RegExp(`^Builds on quest ${q.n}(?!\\d)`)
  const builds = (o: Quest) => !!o.after?.includes(q.n) || named.test(o.goal)
  return (all("quest") as Kept[])
    .filter(o => o.project === q.project && o.id !== q.id && (o.state === "delivered" || o.state === "going" || (o.state === "stopped" && !!o.undo?.back)
      ? (o.pushed ?? 0) >= since
      : o.state !== "stopped" && builds(o) && hasBegun(o)))
    .sort((a, b) => a.n - b.n)
    .map(o => ({ ...undoQuest(o), earlier: o.earlier, ...(o.state === "stopped" ? { taken: true } : builds(o) && { builds: true }) }))
}

/** Whether there is more to lose now than what the owner saw when they said yes. */
export const worse = (now: UndoFound, seen: UndoFound) => now.can !== "yes" || (now.more ?? 0) > (seen.more ?? 0) || now.data !== seen.data || now.payments !== seen.payments
  || now.newer.some(a => !seen.newer.some(b => a.n === b.n && (a.n !== undefined || a.title === b.title)))

/** A yes that did not go through: the question is there again, and the God's chat hears it once. */
export function notTaken(p: Project, q: Kept, found: UndoFound, why: string) {
  writeQuest(q, { undo: { state: "asks", at: Date.now(), found, why } })
  tellChat(`takeback-no-${q.id}-${q.undo!.at}`, p.id, `Quest ${q.n}: ${why}`, { quest: q.id })
}

/** It is out of the main branch. Its base, tip and commit stay, so that what it changed can still be read. */
export function tookOut(p: Project, q: Kept, back: string, found = q.undo?.found) {
  markMainMoved(p)
  writeQuest(q, { state: "stopped", undo: { state: "taken", at: Date.now(), found, back }, why: undefined }, { what: "stopped", why: "Taken back." })
  const now = get("project", p.id) ?? p
  if (now.live) save("project", { ...now, backCheck: { commit: back, quests: [q.n], saw: [], at: Date.now(), asked: true } })
  else tellChat(`takeback-${p.id}-${back.slice(0, 12)}`, p.id, liveTry.takenOut(q.n))
}

export async function lookAtUndo(q: Kept) {
  const was = undoing(q, "looking")
  if (!was) return
  const r = await lookUndo(was.p, undoTarget(was.q), laterThan(was.q))
  const x = undoing(q, "looking")
  if (!x) return
  if ("wait" in r) throw new Error(r.wait)
  if ("taken" in r) return tookOut(x.p, x.q, r.taken)
  writeQuest(x.q, { undo: { state: "asks", at: Date.now(), found: r.found } })
}

export async function takeOut(q: Kept) {
  const was = undoing(q, "taking")
  if (!was) return
  // One version after the other: what goes live is looked at first, and so is what was taken back before.
  const busyLive = (was.p.live && was.p.backCheck) || (all("quest") as Kept[]).some(o => o.project === was.p.id && o.id !== q.id
    && ((o.state === "going" && Date.now() - (o.pushed ?? 0) < liveTry.tryTiming.checkMs)
      || (o.undo?.state === "taking" && (o.undo.at < was.u.at || (o.undo.at === was.u.at && o.n < was.q.n)))))
  if (busyLive) return
  const r = await lookUndo(was.p, undoTarget(was.q), laterThan(was.q))
  const seen = undoing(q, "taking")
  if (!seen) return
  if ("wait" in r) throw new Error(r.wait)
  // Ichor was started again right after the push.
  if ("taken" in r) return tookOut(seen.p, seen.q, r.taken)
  if (!seen.u.found || worse(r.found, seen.u.found)) return notTaken(seen.p, seen.q, r.found, "Something new came in meanwhile, so nothing was taken back.")
  const t = await takeBack(seen.p, { from: r.from, commit: r.tip ?? "", n: seen.q.n, title: seen.q.title })
  const x = undoing(q, "taking")
  if (!x) return
  if ("back" in t) return tookOut(x.p, x.q, t.back, r.found)
  if (t.why === "waits") throw new Error(t.err || "Git is not ready.")
  if (t.err) console.error(`Quest ${x.q.n} could not be taken back:`, t.err)
  notTaken(x.p, x.q, { ...r.found, can: t.why === "conflict" ? "clash" : "unknown" },
    t.why === "conflict" ? "Newer work changed the same places, so nothing was taken back."
      : t.why === "empty" ? "Nothing of this quest is left to take out, so nothing was changed."
      : t.why === "unknown" ? "Ichor does not know exactly what this quest changed, so nothing was taken back."
      : "Taking it back did not work, so nothing was changed.")
}

export const NOT_BROUGHT = "Its work could not be brought back just now. Try again."

/** Its work comes back on its own branch, and it goes on with a repair, like a quest that was never live. */
export async function bringIn(q: Kept) {
  const was = undoing(q, "bringing")
  if (!was) return
  const b = was.u.back ? await bringBack(was.p, { branch: branchOf(was.q), back: was.u.back, n: was.q.n, title: was.q.title }) : { why: "unknown" as const, err: undefined }
  const x = undoing(q, "bringing")
  if (!x) return
  if ("why" in b) {
    if (b.why === "waits") throw new Error(b.err || "Git is not ready.")
    if (b.err) console.error(`Quest ${x.q.n} could not be brought back:`, b.err)
    return void writeQuest(x.q, { undo: { ...x.u, state: "taken", at: Date.now(), why: NOT_BROUGHT } })
  }
  const words = x.u.words ?? ""
  clearQuestHelp(x.q.id)
  goingState.delete(x.q.id)
  const open = writeQuest(x.q, {
    earlier: rememberRange(x.q), commit: b.head, pushed: undefined, base: undefined, tip: undefined, broke: undefined, backWanted: undefined, tested: undefined, provedCommit: undefined,
    judge: undefined, short: undefined, moved: undefined, passed: undefined, ended: undefined, cleanup: undefined, closed: false, cleaned: false,
    state: "working", undo: undefined, clock: { from: Date.now() }, round: 1, tries: 0, merges: 0, found: [], why: undefined,
    words: [...(x.q.words ?? []), words].slice(-30),
  }, { what: "added", why: words })
  addRepairTask(open, [words], { title: "Repair what was taken back", files: b.files })
}

export function undoTick(q: Kept) {
  const state = q.undo!.state
  once(`undo ${q.id}`, () => state === "looking" ? lookAtUndo(q) : state === "taking" ? takeOut(q) : bringIn(q), (_, n) => {
    const x = undoing(q, state)
    if (!x) return
    if (state === "looking") { if (n >= 6) writeQuest(x.q, { undo: { state: "asks", at: Date.now(), why: "Ichor could not read the changes just now." } }) }
    else if (state === "bringing") { if (n >= 6) writeQuest(x.q, { undo: { ...x.u, state: "taken", at: Date.now(), why: NOT_BROUGHT } }) }
    // It goes on trying: whether it is out already is not known.
    else if (n >= 6 && !x.u.why) writeQuest(x.q, { undo: { ...x.u, why: "Ichor could not reach the repository just now. It tries again." } })
  })
}
