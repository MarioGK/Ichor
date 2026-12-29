/**
 * A God that used the question tool of its provider. T3 Code tells that a question waits, never its words, so only that thread can say
 * it again. It is asked once, in the same thread, to put the question in its JSON answer. A permission is never answered.
 */
import { mixedRequest } from "./admin-discovery.ts"
import { tellRun, type KeptRun } from "../quests.ts"
import { GOD_ASK_TOOL } from "../question-prompt.ts"
import * as t3 from "../t3.ts"
import type { FollowUp } from "../types.ts"
import { addLeaving } from "./notes.ts"
import { cloneTurn } from "./saves.ts"
import { freshId, isAdminNote, ofMembers, project, runOf, setTurn, type Kept, type Note } from "./shared.ts"

/** T3 Code can show the old request for a moment after it was answered; replaceable in trials. */
export const toolTiming = { quietMs: 10_000 }
const told = new Map<string, number>()

/** True when the turn goes on in its thread, or is no longer ours. False when the caller has to stop it and start again. */
export async function redirectToolQuestion(p: Kept, lane: string, run: KeptRun, notes: Note[], look: t3.Look, follow?: FollowUp): Promise<boolean> {
  const at = told.get(run.thread)
  if (at !== undefined && Date.now() - at < toolTiming.quietMs) return true
  told.delete(run.thread)
  // The fix of a stuck quest has nobody to ask.
  if (run.turn?.toolAsks || t3.isConfirmedApproval(look) || notes.some(m => m.wake)) return false
  const theirs = ofMembers(notes), line = freshId(p)
  const current = () => {
    const now = project(p.id), live = now && runOf(now, theirs)
    return now && !now.archived && freshId(now) === line && live?.thread === run.thread && live.started === run.started ? now : undefined
  }
  // A setting change is decided in a turn without a past.
  const candidates = notes.filter(isAdminNote)
  if (candidates.length) {
    const { adminMessage } = await import("./admin-catalog.ts")
    if (!current()) return true
    if (candidates.some(m => mixedRequest(m.text) || adminMessage(m.text))) return false
  }
  const turn = { ...(run.turn ?? cloneTurn(run, notes)), ...(follow && { follow }), pending: undefined, toolAsks: 1 }
  const reading = p.reading
  // Counted before it is sent, so that a restart never sends it twice.
  setTurn(p, theirs, { ...run, turn }, reading, { lane, turn })
  let sent = false
  try {
    sent = await tellRun({ ...run, turn }, () => current() ? GOD_ASK_TOOL : "", next => {
      const now = current()
      if (now) setTurn(now, theirs, { ...next, turn }, reading, { lane, turn })
      else addLeaving(p.id, next)
    }, { god: true, answers: true, guard: () => !!current() })
  } catch (e) {
    console.error(`The God of ${p.name} could not be asked to repeat its question:`, e instanceof Error ? e.message : e)
  }
  if (sent) told.set(run.thread, Date.now())
  return sent || !current()
}
