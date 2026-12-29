import { awaitingAdminTurn } from "../admin/intake.ts"
import { mixedRequest } from "./admin-discovery.ts"
import { releaseWishes } from "../todos.ts"
import { validSource, validTurn } from "./targets.ts"
import { canRun } from "../catalog.ts"
import { recordGodWait } from "../god-waits.ts"
import { pickScheduleModel } from "../schedule-model.ts"
import { GOD_HOME } from "../server-role.ts"
import { noteGodEnd } from "../agents.ts"
import { citePreview } from "../cite.ts"
import * as home from "../home.ts"
import { recordModelFailure } from "../models.ts"
import { scrubEngineText } from "../owner-view.ts"
import * as prompts from "../prompts.ts"
import { patient, tellChat, tellRun, type KeptRun } from "../quests.ts"
import { limitModelOf } from "../small.ts"
import { get, save } from "../store.ts"
import { applyWakeAnswer } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { FollowUp, PendingFollow, Project, Run, RunTurn } from "../types.ts"
import { checkpoint, numbered, ordinary, reconcile, replyParts } from "./coverage-recovery.ts"
import { applyStep } from "./apply.ts"
import { redirectToolQuestion } from "./tool-question.ts"
import { hasGodVisuals, resolveGodVisuals } from "./visuals.ts"
import { addLeaving, drainLeaving, markSoundFailed, miss, settleNotes } from "./notes.ts"
import { formatNotes } from "./prompt.ts"
import { cloneTurn, flushTurnNotices, formatTurnDone, readHasCutSkill, saveNoteGuards } from "./saves.ts"
import {
  folderOf,
  freshId,
  GOD_ASKS,
  isAdminNote,
  missedId,
  missedLine,
  MISSES,
  noSavePromptLine,
  ofMembers,
  oneLine,
  privateNote,
  privateTurn,
  project,
  retryTiming,
  runOf,
  setTurn,
  shortHash,
  TURN_MS,
  turnLane,
  type Answer,
  type Kept,
  type Note,
} from "./shared.ts"
import { FreshChanged, otherWork, starting, waits } from "./start.ts"

// The clock already coalesces its ticks. Direct and recovery callers must also
// share the same claim from launch preparation through answer application.
const stepping = new Set<string>()
export async function godStep(project_: Project) {
  if (stepping.has(project_.id)) return
  stepping.add(project_.id)
  try { await advanceGod(project_) }
  finally { stepping.delete(project_.id) }
}

async function advanceGod(project_: Project) {
  const p = project(project_.id)
  if (!p || p.archived) return
  drainLeaving(p)
  const cur = project(project_.id)
  if (!cur || cur.archived) return
  settleNotes(cur)
  const after = project(project_.id)
  if (!after || after.archived) return
  return after.reading?.length ? reading(after) : starting(after, project_)
}

/** The God has nobody to ask: stop and carry on without turn.missed + 1, at most twice per turn, then fail with a message. */
function handleGodAsking(
  p: Kept,
  lane: string,
  run: KeptRun,
  notes: Note[],
  why: string,
  follow?: FollowUp,
) {
  void t3.stop(run).catch(() => {})
  const theirs = ofMembers(notes)
  const live = runOf(project(p.id) ?? p, theirs)
  const kept = live?.thread === run.thread ? live.turn ?? run.turn : run.turn
  const base: RunTurn = kept
    ? { ...kept, ...(follow && { follow }), pending: undefined }
    : cloneTurn(run, notes)
  const asked = base.toolAsks ?? 0
  if (asked < GOD_ASKS) {
    setTurn(p, theirs, undefined, undefined, { lane, turn: { ...base, toolAsks: asked + 1 } })
    return
  }
  const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
  if (openLeft.length) {
    flushTurnNotices(p, base, notes)
    saveNoteGuards(openLeft, base.done)
    for (const m of openLeft) {
      const nowM = get("message", m.id) as Note | undefined
      if (nowM?.note !== "open") continue
      save("message", { ...nowM, missed: MISSES, state: "failed" })
      tellChat(missedId(nowM), p.id, missedLine(nowM, scrubEngineText(why)), (nowM.todo || privateNote(nowM)) ? { ...(nowM.todo && { todoOnly: true }), ...(privateNote(nowM) && { ownerOnly: true }) } : undefined)
    }
    setTurn(p, theirs, undefined, undefined, { lane, turn: undefined })
    return
  }
  failTurn(p, lane, { ...base, missed: MISSES }, notes, why, undefined)
}

function failTurn(
  p: Kept,
  lane: string,
  turn: RunTurn,
  notes: Note[],
  why: string,
  nextRun: Run | undefined,
) {
  const cleanWhy = scrubEngineText(why)
  const theirs = ofMembers(notes)
  const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
  if (openLeft.length) miss(p, openLeft, cleanWhy)
  const nextMissed = (turn.missed ?? 0) + 1
  const openStillActive = openLeft.some(m => ((get("message", m.id) as Note | undefined)?.missed ?? 0) < MISSES)
  const givenUp = nextMissed >= MISSES || (openLeft.length > 0 && !openStillActive)
  const cleanTurn: RunTurn = { ...turn, pending: undefined, missed: nextMissed }

  if (givenUp) {
    flushTurnNotices(p, cleanTurn, notes)
    if (openLeft.length) {
      saveNoteGuards(openLeft, cleanTurn.done)
    } else {
      const first = (get("message", cleanTurn.notes[0]!) as Note | undefined) ?? notes[0]
      if (first) {
        const priv = privateNote(first) || privateTurn(notes)
        tellChat(
          `unanswered-${first.id}-${cleanTurn.started}`,
          p.id,
          `I could not answer the question in ${priv ? "your private message" : `"${oneLine(first.text || citePreview(first.cites)).slice(0, 200)}"`} (${oneLine(cleanWhy).slice(0, 200)}). Ask it again.`,
          (first.todo || priv) ? { ...(first.todo && { todoOnly: true }), ...(priv && { ownerOnly: true }) } : undefined,
        )
      }
    }
    setTurn(p, theirs, nextRun, undefined, { lane, turn: undefined })
    return
  }

  // Keep the turn record with the open/waiting notes so the next try continues from it.
  setTurn(p, theirs, nextRun, undefined, { lane, turn: cleanTurn })
}

async function sendFollowUp(p: Kept, run: KeptRun, link: string, lineAtStart: string): Promise<void> {
  const changed = () => freshId(p) !== lineAtStart
  const turn = run.turn
  const pending = turn?.pending
  if (!turn || !pending) return
  const follow = pending.follow
  const allTurnNotes = turn.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  const nextNotes = pending.notes.map(id => get("message", id)).filter((m): m is Note => !!m)
  if (!validTurn(p, turn) || allTurnNotes.some(m => !validSource(p, m)) || pending.notes.some(id => !turn.notes.includes(id))) return
  const notesForPrompt = nextNotes.length ? nextNotes : allTurnNotes
  const lane = turnLane(p, turn, allTurnNotes[0] ?? notesForPrompt[0]!)
  const folderReady = home.status().state !== "off"
  const theirs = ofMembers(allTurnNotes)
  const noSaveNow = noSavePromptLine(allTurnNotes, folderReady)
  const doneText = formatTurnDone(turn.done)
  const contents = follow.kind === "read" ? await home.readForGod(follow.targets, prompts.READ_LIMIT, undefined, folderOf(p)) : ""
  const cutForm = follow.kind === "read" && readHasCutSkill(follow.targets, contents)
  if (changed()) { addLeaving(p.id, run); return }
  const afterRead = project(p.id)
  const stillSame = afterRead && runOf(afterRead, theirs)
  if (!afterRead || afterRead.archived || stillSame?.thread !== run.thread || stillSame.started !== run.started) return
  const pin = allTurnNotes.find(m => m.routineModel !== undefined)
  function mayFollow() {
    if (pin?.routineModel === undefined) return true
    const latest = project(p.id)
    if (!latest || latest.archived || runOf(latest, theirs)?.turn?.pending !== pending) return false
    if (allTurnNotes.length !== 1 || notesForPrompt.length !== 1 || notesForPrompt[0]?.id !== pin.id
      || run.model !== pin.routineModel || get("message", pin.id)?.note !== pin.note) return false
    const choice = pickScheduleModel(latest, "god", pin.routineModel, model => canRun(GOD_HOME, model))
    if ("model" in choice) return true
    recordGodWait(p.id, [pin], "routine:follow", choice.wait, choice.cause === "owner")
    return false
  }
  const refusedList = turn.refused.map(r => ({ path: r.path, error: r.error }))
  const canRemember = !theirs
  let stopped: Run | undefined
  let leftRun: Run | undefined
  try {
    await tellRun(run, () => {
      if (changed()) throw new FreshChanged()
      if (!mayFollow()) return ""
      const promptNotes = formatNotes(afterRead, notesForPrompt)
      if (follow.kind === "read") {
        return prompts.godRead(contents, promptNotes, follow.last, noSaveNow, {
          ...(doneText && { done: doneText }),
          ...(refusedList.length && { refused: refusedList }),
          ...(cutForm && { cutForm: true }),
        })
      }
      if (follow.kind === "near") return prompts.godNear(follow.what, promptNotes, doneText || undefined)
      if (follow.kind === "read-refused") {
        return prompts.godReadRefused(follow.why, promptNotes, noSaveNow, {
          ...(doneText && { done: doneText }),
          ...(refusedList.length && { refused: refusedList }),
          usedUp: follow.usedUp,
        })
      }
      if (follow.kind === "answer-only") {
        return prompts.godAnswerOnly(refusedList, promptNotes, {
          ...(doneText && { done: doneText }),
        })
      }
      return prompts.godSaveRefused(refusedList, promptNotes, follow.forbidden ? undefined : home.workspaceFolder(afterRead), {
        forbidden: follow.forbidden,
        secret: follow.secret,
        fixable: follow.fixable,
        canRemember,
        ...(doneText && { done: doneText }),
      })
    }, r => {
      if (changed()) { leftRun = r; return }
      if (project(p.id)?.archived) { stopped = r; return }
      const clearedTurn: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(afterRead, theirs, { ...r, link: link || r.link, told: run.told, heardNews: run.heardNews, heardMissed: run.heardMissed, turn: clearedTurn }, notesForPrompt.map(m => m.id), { lane, turn: clearedTurn })
    }, { god: true })
    if (leftRun) { addLeaving(p.id, leftRun); return }
    if (stopped) await t3.stop(stopped).catch(() => {})
  } catch (e) {
    if (e instanceof FreshChanged || changed()) {
      addLeaving(p.id, leftRun ?? run)
      return
    }
    if (project(p.id)?.archived) return
    const rawErr = e instanceof Error ? e.message : String(e)
    const plainErr = e instanceof t3.AgentFailure ? e.message : scrubEngineText(rawErr)
    console.error(`The God of ${p.name} could not send follow-up turn:`, plainErr)
    const cur = project(p.id)
    const curRun = cur && runOf(cur, theirs)
    if (!cur || cur.archived || curRun?.thread !== run.thread || curRun.started !== run.started) return
    if (e instanceof t3.Asking) {
      handleGodAsking(cur, lane, run, notesForPrompt, "I waited for an answer that Ichor cannot give", follow)
      return
    }
    const serverGone = !get("server", run.server) || (e instanceof t3.AgentFailure && e.gone === "server")
    const tracked = pin ?? allTurnNotes.find(m => m.routineRequestedModel)
    if (tracked && serverGone) return recordGodWait(p.id, [tracked], "routine:follow", "Waiting for beta to confirm the routine follow-up.", true)
    if (serverGone) {
      if (notesForPrompt[0]) waits(cur, notesForPrompt, "follow:server-gone", plainErr)
      const carried: RunTurn = { ...turn, follow, pending: undefined }
      setTurn(cur, theirs, undefined, undefined, { lane, turn: carried })
      return
    }
    const gone = e instanceof t3.AgentFailure && e.gone === "agent"
    const timedOut = Date.now() - (pending.at ?? run.started) > retryTiming.timeoutMs
    if (gone || timedOut) {
      failTurn(cur, lane, { ...turn, follow }, notesForPrompt, plainErr, undefined)
      return
    }
    const tries = (pending.tries ?? 0) + 1
    const nextPending: PendingFollow = { ...pending, tries, retryAt: Date.now() + Math.min(retryTiming.maxMs, tries * retryTiming.baseMs) }
    const turnWithPending: RunTurn = { ...turn, follow, pending: nextPending }
    setTurn(cur, theirs, { ...run, link: link || run.link, turn: turnWithPending }, notesForPrompt.map(m => m.id), { lane, turn: turnWithPending })
    if (tries >= MISSES && notesForPrompt[0]) waits(cur, notesForPrompt, "follow:failed", plainErr)
  }
}

async function reading(p: Kept) {
  if (p.archived) return
  const rawNotes = (p.reading ?? []).map(id => get("message", id)).filter((m): m is Note => !!m)
  if (!rawNotes.length || rawNotes.length !== p.reading?.length || rawNotes.some(m => !validSource(p, m))) return void save("project", { ...p, reading: undefined })
  const theirs = ofMembers(rawNotes)
  const lineAtStart = freshId(p)
  const changed = () => freshId(p) !== lineAtStart
  let run = runOf(p, theirs)
  if (!run || run.ended) return void save("project", { ...p, reading: undefined })
  const turn = run.turn
  if (turn && (!validTurn(p, turn) || turn.notes.some(id => !validSource(p, get("message", id)!))
    || turn.pending?.notes.some(id => !turn.notes.includes(id)))) {
    return void setTurn(p, theirs, { ...run, ended: Date.now() }, undefined)
  }
  // Fresh turns read only open notes; follow-up turns keep notes that closed as quest/steer while waiting for their answer.
  const notes = run.turn ? rawNotes : rawNotes.filter(m => m.note === "open")
  if (!notes.length) return void setTurn(p, theirs, { ...run, ended: Date.now() }, undefined)
  const lane = turnLane(p, run.turn, (run.turn?.notes[0] ? (get("message", run.turn.notes[0]) as Note | undefined) : undefined) ?? notes[0]!)

  // Never resume a pending follow-up on a former worker or in a different conversation.
  const scope = run.told?.questChat
  if (run.server !== GOD_HOME || rawNotes.some(m => m.questChat !== scope)) {
    const turn = run.turn && { ...run.turn, pending: undefined }
    setTurn(p, theirs, undefined, undefined, { lane, turn })
    addLeaving(p.id, run)
    return
  }

  const tracked = notes.find(m => m.routineModel !== undefined || m.routineLaunch || m.routineRequestedModel)
  const launch = tracked?.routineLaunch
  if (tracked && (rawNotes.length !== 1 || run.model !== (tracked.routineModel ?? tracked.routineRequestedModel ?? launch?.model)
    || (launch && (launch.server !== run.server || launch.branch !== run.branch || launch.model !== run.model)))) {
    return recordGodWait(p.id, notes, "routine:identity", "Check the routine thread and its selected model before resuming.", true)
  }
  const waitForResult = () => {
    recordGodWait(p.id, notes, "routine:read", "Check the original routine thread on beta. I will wait for its result.", true)
    // The note keeps its launch, so the same thread is found again later and never sent twice.
    // Meanwhile it gives its place to other work.
    const cur = project(p.id), note = tracked && get("message", tracked.id)
    const sent = note?.routineLaunch
    if (!cur || !note || note.note !== "open" || run!.turn || !sent || sent.submitted === false || !otherWork(cur, [note.id])) return
    save("message", { ...note, routineLaunch: { ...sent, started: run!.started } })
    setTurn(project(p.id) ?? cur, theirs, undefined, undefined)
  }
  let l: t3.Look & { lost?: boolean }
  if (run.turn?.pending) {
    const pending = run.turn.pending
    const pendingAt = pending.at ?? run.started
    if (pending.retryAt && Date.now() < pending.retryAt && Date.now() - pendingAt <= retryTiming.timeoutMs) return
    let look: t3.Look & { lost?: boolean }
    try {
      look = await t3.look(run)
    } catch (e) {
      if (e instanceof t3.AgentFailure && e.gone === "agent") {
        look = { state: "failed", text: "", link: run.link, gone: "agent", why: e.message }
      } else if (e instanceof t3.AgentFailure && e.gone === "server") {
        look = { state: "failed", text: "", link: run.link, gone: "server", lost: true, why: e.message }
      } else {
        const msg = e instanceof t3.AgentFailure ? e.message : scrubEngineText(e instanceof Error ? e.message : String(e))
        look = { state: "unknown", text: "", link: run.link, why: msg }
      }
    }
    if (changed()) { addLeaving(p.id, run); return }
    const now = project(p.id)
    const same = now && runOf(now, theirs)
    if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
    if (tracked && (look.lost || look.gone === "server" || look.state === "unknown")) return waitForResult()
    if (look.state === "unknown") {
      if (Date.now() - pendingAt > retryTiming.timeoutMs) {
        failTurn(now, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? "the turn took too long", undefined)
      }
      return
    }
    if (look.state === "busy") {
      // Follow-up already reached T3 before restart and is currently running; clear pending without sending again.
      const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
      setTurn(now, theirs, { ...run, link: look.link || run.link, started: Date.now(), ended: undefined, seen: pending.seen, seenCount: pending.runCount, turn: clearedTurn }, pending.notes, { lane, turn: clearedTurn })
      return
    }
    const sentAlready = (pending.runCount !== undefined && look.runCount !== undefined && look.runCount > pending.runCount)
      || (look.state === "done" && !!look.text && (!pending.seen || shortHash(look.text) !== pending.seen))
    if (look.state === "done" && !sentAlready) {
      // Previous answer is still the latest in T3: send the persisted follow-up without applying the first answer again.
      await sendFollowUp(now, run, look.link || run.link, lineAtStart)
      return
    }
    if (look.state === "asks") {
      if (await redirectToolQuestion(now, lane, run, notes, look, pending.follow)) return
      handleGodAsking(now, lane, run, notes, look.why ?? "I waited for an answer that Ichor cannot give", pending.follow)
      return
    }
    if (look.state === "failed" && !sentAlready) {
      if (look.lost || look.gone === "server") {
        if (notes[0]) waits(now, notes, "read:lost", look.why ?? `The server ${run.server} is gone.`)
        const carried: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
        setTurn(now, theirs, undefined, undefined, { lane, turn: carried })
        return
      }
      failTurn(now, lane, { ...run.turn, follow: pending.follow }, notes, look.why ?? (look.gone === "agent" ? "The agent is gone." : "The agent failed."), undefined)
      return
    }
    // Follow-up already ran and finished before restart: clear pending and process its answer directly.
    const clearedTurn: RunTurn = { ...run.turn, follow: pending.follow, pending: undefined }
    run = { ...run, link: look.link || run.link, turn: clearedTurn }
    setTurn(now, theirs, run, pending.notes, { lane, turn: clearedTurn })
    l = look
  } else {
    l = await patient(run)
  }

  // Load the registry only after startup and before the post-await identity check.
  const candidates = l.state === "done" ? notes.filter(isAdminNote) : []
  const requested = candidates.length ? await import("./admin-catalog.ts").then(({ adminMessage }) =>
    candidates.filter(m => mixedRequest(m.text) || adminMessage(m.text))) : []
  if (changed()) { addLeaving(p.id, run); return }
  const now = project(p.id)
  const same = now && runOf(now, theirs)
  if (!now || now.archived || same?.thread !== run.thread || same.started !== run.started) return
  if (tracked) {
    const current = get("message", tracked.id)
    if (same.ended || now.reading?.length !== 1 || now.reading[0] !== tracked.id
      || current?.note !== tracked.note || current?.routineLaunch !== launch || current?.retrySeq !== tracked.retrySeq
      || current?.routineRequestedModel !== tracked.routineRequestedModel || same.model !== run.model || same.server !== run.server) return
    // A lost connection or an overdue turn cannot prove that the request failed.
    if (l.lost || l.gone === "server" || l.state === "unknown" || (l.state === "busy" && Date.now() - run.started > TURN_MS)) {
      return waitForResult()
    }
    if (current?.routineLaunch && l.state !== "busy") {
      save("message", { ...current, routineLaunch: undefined })
    }
  }
  const done: Run = { ...run, link: l.link, ended: Date.now() }
  // A retry needs a full prompt. Losing the scope here would let ordinary notes reuse a private thread.
  const resetTold = run.told?.questChat ? { ...run.told, recoveryOnly: true as const } : undefined
  if (l.state === "busy") {
    if (Date.now() - run.started > TURN_MS) {
      void t3.stop(run).catch(() => {})
      noteGodEnd(now.id, run.started, "failed", "The turn took too long.")
      if (run.went?.some(w => w.way === "sound")) markSoundFailed(notes)
      if (run.turn) {
        failTurn(now, lane, run.turn, notes, "the turn took too long", undefined)
        return
      }
      setTurn(now, theirs, undefined, undefined)
      return miss(now, notes.filter(m => (get("message", m.id) ?? m).note === "open"), "the turn took too long")
    }
    if (l.link && l.link !== run.link && !awaitingAdminTurn(same)) setTurn(now, theirs, { ...run, link: l.link }, now.reading)
    return
  }
  // A model with nothing left and a server that is gone are not the fault of the notes.
  const failure = recordModelFailure(limitModelOf(run), l)
  if (failure) {
    noteGodEnd(now.id, run.started, "failed", failure.why)
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, theirs, { ...done, told: resetTold, turn: undefined }, undefined, carried ? { lane, turn: carried } : undefined)
  }
  if (l.lost || l.gone === "server") {
    const why = l.why ?? `The server ${run.server} is gone.`
    waits(now, notes, "read:lost", why)
    noteGodEnd(now.id, run.started, "lost", why)
    const carried = run.turn ? { ...run.turn, pending: undefined } : undefined
    return setTurn(now, theirs, undefined, undefined, carried ? { lane, turn: carried } : undefined)
  }
  if (l.state === "asks") {
    if (await redirectToolQuestion(now, lane, run, notes, l)) return
    handleGodAsking(now, lane, run, notes, l.why ?? "I waited for an answer that Ichor cannot give")
    return
  }
  const a = l.state === "done" ? t3.answer<Answer>(l.text) : undefined
  if (!a) {
    const why = scrubEngineText(l.why ?? "my answer could not be read")
    noteGodEnd(now.id, run.started, "failed", scrubEngineText(l.why ?? "The answer could not be read."))
    if (run.went?.some(w => w.way === "sound")) markSoundFailed(notes)
    // Even malformed JSON can be the only answer for a long source. Record
    // its numbered gaps before miss() hands it back to the normal retry lane.
    if (l.state === "done" && !requested.length) {
      const affected = notes.filter(m => ordinary(m) && (m.coverage || m.text.length > 8000 || m.media?.length
        || numbered(m.text).length || /"coverage"\s*:/.test(l.text)))
      const batch = checkpoint(affected, {}, () => undefined, run.started, ["Unreadable answer"])
      const text = reconcile(now, batch, [], new Set())
      replyParts(text).forEach((part, i) => tellChat(`coverage-${affected[0]!.id}-${run.started}-${i}`, now.id,
        part, privateTurn(notes) ? { ownerOnly: true } : {}))
    }
    const gone = l.state === "failed" && l.gone === "agent"
    const nextRun = gone ? undefined : { ...done, told: resetTold, turn: undefined }
    if (run.turn) {
      failTurn(now, lane, run.turn, notes, why, nextRun)
      return
    }
    const openLeft = notes.filter(m => (get("message", m.id) ?? m).note === "open")
    setTurn(now, theirs, nextRun, undefined)
    if (openLeft.length) miss(now, openLeft, why)
    return
  }

  // Wake turns only consider "fix" and "reply"; every other field is ignored so agent text cannot steer the God.
  const wakeNote = notes.length === 1 && notes[0]!.wake ? notes[0]! : undefined
  if (wakeNote) {
    const res = applyWakeAnswer(now, wakeNote, a)
    if (res.ok) {
      setTurn(now, theirs, { ...done, turn: undefined }, undefined, { lane, turn: undefined })
    } else {
      setTurn(now, theirs, { ...done, told: resetTold, turn: undefined }, undefined, { lane, turn: undefined })
      miss(now, [wakeNote], res.why)
    }
    return
  }

  // Never apply model prose, classifications or side effects alongside an
  // administrative decision. An omitted decision cannot become a coding quest.
  const explicit = Object.hasOwn(a, "admin")
  if (explicit || requested.length) {
    if (same !== run || now.reading !== (turn?.pending?.notes ?? p.reading)) return
    // A forged admin answer to ordinary work must not acknowledge any wish.
    // Preserve follow-up guards and use the usual bounded retry path.
    const recovering = notes.some(m => m.coverage)
    if (recovering || !requested.length) {
      const why = recovering ? "A recovery answer cannot authorize a setting change" : "I received an unrelated administration answer."
      const retry = { ...done, told: resetTold, turn: undefined }
      noteGodEnd(now.id, run.started, "failed", why)
      if (run.turn) return failTurn(now, lane, run.turn, notes, why, retry)
      setTurn(now, theirs, retry, undefined)
      return miss(now, notes, why)
    }
    const only = explicit && Object.keys(a).length === 1 && rawNotes.length === 1 && !turn &&
      !mixedRequest(requested[0]!.text)
    const { handleAdminTurn } = await import("./admin-turn.ts")
    const result = await handleAdminTurn(same, only ? a.admin ?? null : null)
    const current = project(now.id)
    if (changed() || !current || current.archived || runOf(current, theirs) !== same || current.reading !== now.reading) return
    // Older retained turns can predate per-note lanes. Return siblings to
    // normal dispatch with their original IDs and already-applied work.
    if (run.turn) {
      const siblings = run.turn.notes.map(id => get("message", id))
        .filter((m): m is Note => !!m && !requested.some(r => r.id === m.id))
      saveNoteGuards(siblings, run.turn.done)
    }
    const open = requested.filter(m => get("message", m.id) === m && m.note === "open")
    if (open.length) {
      const replyId = `reply-${open[0]!.id}-${run.started}`
      const text = rawNotes.length > 1 || mixedRequest(open[0]!.text) ? "Send each request separately so I can verify who asked." : result.text
      if (!get("message", replyId)) save("message", {
        id: replyId, project: now.id, from: "god", text, turn: run.started, at: Date.now(), asks: false,
        ...(privateTurn(notes) && { ownerOnly: true }), ...(scope && { questChat: scope, ownerOnly: true }),
      })
      for (const m of open) save("message", { ...m, note: "done", state: undefined, became: { kind: "answer", replyId } })
      releaseWishes(now.id, new Set(open.map(m => m.id)))
    }
    noteGodEnd(now.id, run.started, "done")
    setTurn(current, theirs, { ...done, ...(rawNotes.length > 1 && { told: resetTold }), turn: undefined }, undefined, { lane, turn: undefined })
    return
  }

  const visuals = hasGodVisuals(a)
    ? await resolveGodVisuals(now, run, a, { private: privateTurn(notes) })
    : undefined
  if (visuals) {
    if (changed()) { addLeaving(p.id, run); return }
    const latest = project(now.id)
    const latestRun = latest && runOf(latest, theirs)
    if (!latest || latest.archived || latestRun?.thread !== run.thread || latestRun.started !== run.started) return
  }

  const res = applyStep(now, notes, a, run, true, undefined, visuals)
  if (res.follow) {
    // Store the turn and pending follow-up synchronously with the applied actions before anything is awaited.
    const pending: PendingFollow = {
      follow: res.follow,
      notes: res.nextNotes.map(m => m.id),
      seen: l.text ? shortHash(l.text) : undefined,
      runCount: l.runCount,
      at: Date.now(),
    }
    const turnWithPending: RunTurn = { ...res.turn, follow: res.follow, pending }
    const runWithPending: KeptRun = { ...run, link: l.link || run.link, turn: turnWithPending }
    setTurn(now, theirs, runWithPending, pending.notes, { lane, turn: turnWithPending })
    if (res.newlySaved) home.homeTick()
    if (changed()) { addLeaving(p.id, runWithPending); return }
    const fresh = project(p.id)
    if (fresh && !fresh.archived) await sendFollowUp(fresh, runWithPending, l.link || run.link, lineAtStart)
    return
  }

  if (res.unhandled) {
    if (res.newlySaved) home.homeTick()
    const why = res.missWhy ?? "I did not deal with it"
    noteGodEnd(now.id, run.started, "done")
    if (run.turn) {
      failTurn(now, lane, res.turn, notes, why, { ...done, told: resetTold, turn: undefined })
      return
    }
    setTurn(now, theirs, { ...done, told: resetTold, turn: undefined }, undefined)
    if (res.left.length) miss(now, res.left, why)
    return
  }

  noteGodEnd(now.id, run.started, "done")
  // After a left-out note, keep dedup guards on open notes and clear `told` so the next turn sends everything in full again.
  if (res.left.length) saveNoteGuards(res.left, res.turn.done)
  const nextRun: Run = res.left.length
    ? { ...done, told: resetTold, heardNews: undefined, heardMissed: undefined, turn: undefined }
    : { ...done, heardNews: undefined, heardMissed: undefined, turn: undefined }
  setTurn(now, theirs, nextRun, undefined, { lane, turn: undefined })
  if (res.left.length) miss(now, res.left, res.missWhy ?? "I did not deal with it")
}
