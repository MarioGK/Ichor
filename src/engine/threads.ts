/** Agents of a quest: start one, look at it, write to it, stop it. */
import { launchedBuilder, pendingTurnEvidence, type TurnSource } from "./repair-turns.ts"
import { voiceDeliveryFor } from "../voice-delivery.ts"
import { ensureReviewGroup } from "../groups.ts"
import { firstMessage } from "../agent-search.ts"
import { tellShape } from "../shapes.ts"
import { receipt, uncertainTurns } from "../voice-receipt.ts"
import { holdVoice } from "./voice-hold.ts"
import { hasUnreadAsk, wordsTotal } from "../ask.ts"
import { withQuestThread } from "../thread-pending.ts"
import { sending } from "../thread-sending.ts"
import type { TellOpts } from "../ask-run.ts"
import { blames } from "../ill.ts"
import { heard } from "../hear.ts"
import { scoutFiles } from "../history.ts"
import { adaptiveReason, adapts, pickAdaptive } from "../adaptive.ts"
import { atCapacity } from "../model-capacity.ts"
import { canRun } from "../catalog.ts"
import { AudioUnavailable, TranscriptUnavailable } from "../transcript-unavailable.ts"
import { bringFilesWithSound, type BringSoundOptions } from "../files.ts"
import { getHearing, needsTry } from "../hearing.ts"
import { rentedName } from "../rent-models.ts"
import { decideSound } from "../sound.ts"
import { flashImageFailure } from "../flash-image-failure.ts"
import { failedFlash } from "./flash-recovery.ts"
import { FLASH_ANGEL, isFlash } from "../model-sets.ts"
import { atLimit, modelFailure, limitHit, noServer, pick, recordModelError, recordModelFailure, type Wait } from "../models.ts"
import * as prompts from "../prompts.ts"
import { leftBehind } from "../behind.ts"
import { whyHere } from "../spread.ts"
import { angelHost } from "../server-role.ts"
import { claimWorker, run, takes, type Ran } from "../servers.ts"
import { refuseProvider } from "../project-providers.ts"
import { eligibleBuilder, queueBuilder } from "./builder-dispatch.ts"
import { angelPlace, reviewServer } from "./angel-place.ts"
import { all, get, isUnsaved, save, taskForQuest } from "../store.ts"
import { maybeOpenTwiceCase } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Quest, Run, Server, Task, Tier, Went } from "../types.ts"
import { limitModelOf, withEffort } from "../small.ts"
import { splitModel } from "../model-list.ts"
import { exactPartyServer } from "../party-order-route.ts"
import { supportsTask } from "../task-dispatch.ts"
import { readyVoiceNotes } from "../task-routing-media.ts"
import { routeSeraph } from "../seraph-routing.ts"
import { routeAngel, routeTask } from "../task-routing.ts"
import { scoutsOnly } from "../review-only.ts"
import { TRIES, type Kept, type KeptTask, type KeptRun, message, hash, clean, fresh } from "./kept.ts"
import { type Event, move, stepEvent, closeWait } from "./record.ts"
import { clearLaunchBackoff, recordLaunchCancel, recordLaunchUnsaved } from "./launch-backoff.ts"
import { attemptKey, checking, recoverWorker, workerSlot, type Selection, type WorkerSlot } from "./worker-start.ts"
import { stuck } from "./say.ts"

export const LOOK_MS = 2_500
/** A thread that has just been written to can look finished before it began. */
export const QUIET_MS = 60_000
export const LOST_MS = 180_000

// --- Threads ---

export type Pause = { at: number; runCount?: number; text: string }
export type LookEntry = { at: number; look: t3.Look; started: number; lost?: number; empty?: number; pause?: Pause; refused?: number }
export { sending }
export const looks = new Map<string, LookEntry>()
/** A turn can end in the middle of the work, and T3 Code begins the next one by itself. Without the asked answer an end counts only after this. */
export const pauseTiming = { ms: QUIET_MS, lookMs: LOOK_MS, lostMs: LOST_MS }
export type Seen = t3.Look & { lost?: boolean }
export type WaitAnswer = {
  source?: TurnSource
  /** A replan or review follow-up cannot use the previous turn, even after the quiet time. */
  requireFresh?: boolean
  /** Whether `text` holds the asked answer for this role. */
  answer: (text: string) => boolean
  flashReview?: boolean
  followUp?: string | ((text: string) => string)
  correctionGuard?: () => boolean
  /** Stores an updated Run (mark before/after asking). Returns false when the run is no longer current. */
  keep: (r: KeptRun) => boolean
  /** While true, hold any new question until the quest works again. */
  paused?: () => boolean
}

/** Looks at a thread, not more often than needed. A server that does not answer for a while is no failure yet. Only the God uses this, because a person waits; the others go through `patientAnswer()`. */
export async function patient(r: KeptRun): Promise<Seen> {
  const now = Date.now(), last = looks.get(r.thread)
  const busy = (l?: t3.Look): Seen => ({ text: "", link: r.link, ...l, state: "busy" })
  if (sending.has(r.thread)) return busy()
  if (last && now - last.at < LOOK_MS && !heard(r)) return busy(last.look)
  let look: t3.Look
  try { look = await t3.look(r) } catch (e) {
    if (e instanceof t3.AgentFailure && e.gone === "agent") return { state: "failed", text: "", link: r.link, gone: "agent", why: e.message }
    if (e instanceof t3.AgentFailure && e.gone === "server") return { state: "failed", text: "", link: r.link, gone: "server", lost: true, why: e.message }
    return { state: "failed", text: "", link: r.link, why: message(e), lost: true }
  }
  if (sending.has(r.thread)) return busy()
  if (look.gone === "server") {
    looks.delete(r.thread)
    return { ...look, state: "failed", lost: true, why: look.why ?? `The server ${r.server} is gone.` }
  }
  if (look.gone === "agent") {
    looks.delete(r.thread)
    return { ...look, state: "failed", why: look.why ?? "The agent is gone." }
  }
  const empty = look.state === "done" && !look.text ? last?.empty ?? now : undefined
  const lost = look.state === "unknown" ? last?.lost ?? now : undefined
  looks.set(r.thread, { at: now, look, started: r.started, lost, empty })
  if (lost) return now - lost > LOST_MS ? { ...look, state: "failed", lost: true, why: `The server ${r.server} did not answer for three minutes.` } : busy(look)
  if (empty && now - Math.max(r.started, empty) < QUIET_MS) return busy(look)
  // The same words as before the last message: the new answer is not there yet.
  const sameTurn = r.seenCount === undefined || look.runCount === undefined || look.runCount <= r.seenCount
  if (look.state === "done" && sameTurn && r.seen && hash(look.text) === r.seen && now - r.started < QUIET_MS) return busy(look)
  if (look.state !== "busy") looks.delete(r.thread)
  return look
}

export type TellPayload = string | { text: string; sound?: t3.SoundSendOptions; went?: Went[]; validate?: () => void }

function imageError(r: Run, e: unknown): Seen | undefined {
  if (!(e instanceof t3.AgentFailure)) return
  const error = { diagnostic: e.diagnostic, why: e.message }
  if (!flashImageFailure(error)) return
  looks.delete(r.thread)
  return { state: "failed", text: "", link: r.link, ...error }
}

/**
 * Like `patient()`, but a turn that finishes without the asked answer waits a quiet time, asks once in the same thread,
 * and waits the quiet time again before counting the loss. One clock covers empty and in-between answers alike.
 * A question the server refuses is asked again, and after the patience of a silent server the server counts as lost.
 */
export async function patientAnswer(r: KeptRun, opts: WaitAnswer): Promise<Seen> {
  const now = Date.now()
  const rawLast = looks.get(r.thread)
  const last = rawLast?.started === r.started ? rawLast : undefined
  const busy = (l?: t3.Look): Seen => ({ text: "", link: r.link, ...l, state: "busy" })
  if (sending.has(r.thread)) return busy()
  if (last && now - last.at < pauseTiming.lookMs && !heard(r)) return busy(last.look)
  let look: t3.Look
  try { look = await t3.look(r) } catch (e) {
    const image = opts.flashReview && imageError(r, e)
    if (image) return image
    if (e instanceof t3.AgentFailure && e.gone === "agent") return { state: "failed", text: "", link: r.link, gone: "agent", why: e.message }
    if (e instanceof t3.AgentFailure && e.gone === "server") return { state: "failed", text: "", link: r.link, gone: "server", lost: true, why: e.message }
    return { state: "failed", text: "", link: r.link, why: message(e), lost: true }
  }
  if (sending.has(r.thread)) return busy()
  const at = Date.now()
  if (opts.flashReview && look.state !== "asks" && look.state !== "busy" && flashImageFailure(look)) {
    looks.delete(r.thread)
    return { ...look, state: "failed" }
  }
  if (look.state === "unknown") {
    const lost = last?.lost ?? at
    looks.set(r.thread, { at, look, started: r.started, lost, pause: last?.pause, refused: last?.refused })
    return at - lost > pauseTiming.lostMs
      ? { ...look, state: "failed", lost: true, why: `The server ${r.server} did not answer for three minutes.` }
      : busy(look)
  }
  if (look.gone === "server") {
    looks.delete(r.thread)
    return { ...look, state: "failed", lost: true, why: look.why ?? `The server ${r.server} is gone.` }
  }
  if (look.gone === "agent") {
    looks.delete(r.thread)
    return { ...look, state: "failed", why: look.why ?? "The agent is gone." }
  }
  if (look.state === "failed" || look.state === "asks" || limitHit(look)) {
    looks.delete(r.thread)
    return look
  }
  const sendingArrived = r.asked?.state === "sending"
    && r.asked.count !== undefined
    && look.runCount !== undefined
    && look.runCount > r.asked.count
  if (look.state === "busy") {
    looks.set(r.thread, { at, look, started: r.started })
    if (sendingArrived) opts.keep({ ...r, asked: { ...r.asked!, state: "sent" } })
    return look
  }
  let curRun: KeptRun = r
  if (sendingArrived) {
    const upgraded: KeptRun = { ...r, asked: { ...r.asked!, state: "sent" } }
    if (opts.keep(upgraded)) curRun = upgraded
  }
  const sameTurn = curRun.seenCount === undefined || look.runCount === undefined || look.runCount <= curRun.seenCount
  const staleSeen = sameTurn && !!curRun.seen && hash(look.text) === curRun.seen
  if (opts.answer(look.text)) {
    if (staleSeen && opts.requireFresh && at - curRun.started >= pauseTiming.lostMs) {
      looks.delete(r.thread)
      return { ...look, state: "failed", why: "The agent still shows the answer from before the request." }
    }
    if (staleSeen && (opts.requireFresh || at - curRun.started < pauseTiming.ms)) {
      looks.set(r.thread, { at, look, started: r.started })
      return busy(look)
    }
    looks.delete(r.thread)
    return look
  }
  // A restart can lose the acknowledgement. Without a turn count a resend could duplicate it.
  const resumeSend = curRun.asked?.state === "sending" &&
    (!opts.flashReview || (curRun.asked.count !== undefined && look.runCount === curRun.asked.count))
  const textHash = look.text ? hash(look.text) : ""
  const progressed = !!last?.pause && (
    textHash !== last.pause.text
    || (look.runCount !== undefined && last.pause.runCount !== undefined && look.runCount > last.pause.runCount)
  )
  const pause: Pause = !last?.pause || progressed
    ? { at, runCount: look.runCount, text: textHash }
    : { at: last.pause.at, runCount: look.runCount ?? last.pause.runCount, text: textHash }
  if (!resumeSend && at - pause.at < pauseTiming.ms) {
    looks.set(r.thread, { at, look, started: r.started, pause })
    return busy(look)
  }
  if (curRun.asked && !resumeSend) {
    looks.delete(r.thread)
    return look
  }
  if (opts.paused?.()) {
    looks.set(r.thread, { at, look, started: r.started, pause })
    return busy(look)
  }
  const count = curRun.asked?.count ?? look.runCount
  const marked: KeptRun = { ...curRun, asked: { state: "sending", count, since: curRun.asked?.since ?? curRun.started } }
  if (!opts.keep(marked)) return busy(look)
  try {
    await tellRun(marked, () => (typeof opts.followUp === "function" ? opts.followUp(look.text) : opts.followUp) ?? prompts.askAnswer(), next => {
      const sent: KeptRun = { ...next, asked: { state: "sent", count, since: marked.asked!.since } }
      if (!opts.keep(sent)) void halt(sent)
    }, opts.flashReview ? {
      guardAsk: "judge",
      guard: current => (count === undefined || current === count) && (opts.correctionGuard?.() ?? true),
    } : opts.correctionGuard ? { guard: opts.correctionGuard } : opts.source ? { source: opts.source } : undefined)
    return busy(look)
  } catch (e) {
    const image = opts.flashReview && imageError(r, e)
    if (image) return image
    if (e instanceof t3.AgentFailure && e.gone === "agent") {
      looks.delete(r.thread)
      return { ...look, state: "failed", gone: "agent", why: e.message }
    }
    if (e instanceof t3.AgentFailure && e.gone === "server") {
      looks.delete(r.thread)
      return { ...look, state: "failed", gone: "server", lost: true, why: e.message }
    }
    console.warn("Could not ask thread for answer:", message(e))
    const failed = Date.now(), refused = last?.refused ?? failed
    if (failed - refused > pauseTiming.lostMs) {
      looks.delete(r.thread)
      return { ...look, state: "failed", lost: true, why: `The server ${r.server} did not take the question for three minutes.` }
    }
    looks.set(r.thread, { at: failed, look, started: r.started, pause, refused })
    return busy(look)
  }
}

/** When the time of a run began: to be asked for its answer gives it no new time. */
export const runSince = (r: KeptRun) => r.asked?.since ?? r.started

/** Writes into a thread that runs or ran, one message after the other. `keep` stores the run before anybody looks again. */
export function tellRun(r: Run, text: () => Promise<TellPayload> | TellPayload, keep: (r: KeptRun) => void, opts?: TellOpts): Promise<boolean> {
  const repair = !!r.ended && !!opts?.guard && /^ichor\/q\d+-\d+-/.test(r.branch ?? "")
  const send = async () => {
    const before = await t3.look(r, repair)
    if (opts?.guardAsk === "judge" && isFlash(r.model) && flashImageFailure(before)) return false
    if (opts?.guardAsk) {
      if (before.state === "asks" || before.state === "unknown" || before.state === "failed") {
        looks.delete(r.thread)
        return false
      }
      if (before.state === "done" && !limitHit(before) && hasUnreadAsk(opts.guardAsk, t3.answer(before.text))) {
        looks.delete(r.thread)
        return false
      }
    }
    const payload = await text()
    const body = typeof payload === "string" ? payload : payload.text
    const sound = typeof payload === "string" ? undefined : payload.sound
    const went = typeof payload === "string" ? undefined : payload.went
    if (!body) return false
    const stamp: KeptRun = {
      ...r, ...(went?.length ? { went: [...went] } : {}),
      asked: undefined,
      started: Date.now(),
      ended: undefined,
      seen: before.state === "asks" ? undefined : (before.text ? hash(before.text) : undefined),
      seenCount: before.runCount,
    }
    const record = opts?.source && pendingTurnEvidence(opts.source, r, before)
    let received: [t3.SentMessage, t3.ThreadShown] | undefined
    try {
      const validate = typeof payload === "string" ? undefined : payload.validate
      const guarded = !validate ? opts : { ...opts, guard: async (count?: number) => {
        if (opts?.guard && !await opts.guard(count)) return false
        validate()
        return true
      } }
      if (repair && before.settled) {
        const s = get("server", r.server)
        const info = s?.on && await t3.threadInfo(s, r.thread, true).catch(() => undefined)
        if (!info || !info.ok || !info.thread.settled || info.thread.threadId !== r.thread ||
            info.thread.branch !== r.branch || info.thread.activeRunId != null ||
            !t3.endedWorker(info.thread) || t3.pendingTurn(info.thread) ||
            !await guarded?.guard?.(info.thread.runCount) || !(await t3.unsettle(r)).ok)
          throw new t3.SendCancelled()
      }
      await t3.send(r, body, record ? { ...guarded, onSent: (message, prior) => { received = [message, prior] } } : guarded, sound)
    } catch (e) {
      if (e instanceof t3.SoundDeliveryUnknown) uncertainTurns.set(e, receipt(stamp, [tellShape(body)]))
      throw e
    }
    looks.delete(r.thread)
    const next = { ...stamp, started: Date.now(), ...(went?.length && { went: [...went] }) }
    if (next.repairTurns) next.repairTurns = received && record?.(next, ...received)
    keep(next)
    return true
  }
  const next = (sending.get(r.thread) ?? Promise.resolve()).catch(() => {}).then(() =>
    repair ? withQuestThread(r.server, r.thread, send) : send())
  sending.set(r.thread, next)
  return next.finally(() => { if (sending.get(r.thread) === next) sending.delete(r.thread) })
}

// Both may throw at once, when the server is gone.
/** A turn ending alone proves nothing. Quest cleanup reads the final saved receipt separately. */
export const settle = async (_: Run) => {}
export const halt = (r: Run) => Promise.resolve().then(() => t3.stop(r)).then(() => {}, e => console.error("A thread could not be stopped:", message(e)))
export const over = (r: Run, link = r.link): Run => ({ ...r, link, ended: Date.now() })
export const serverOf = (r: Run): Server | undefined => get("server", r.server)

/** Match the provider route used by T3 on a machine without logins. */
function receivingModel(s: Server | undefined, model: string) {
  return (s?.rented || s?.proxied ? rentedName(model)?.model : undefined) ?? model
}

export async function bring(s: Server | undefined, ids: string[] | undefined, project?: string, model = ""): Promise<string> {
  // Legacy text-only callers cannot carry attachments.
  return (await bringFilesWithSound(s, ids, { project, model: receivingModel(s, model), forceWords: true })).text
}

/** Puts files on a server and routes audio files as sound or words for the target model. */
export async function bringWithSound(s: Server | undefined, ids: string[] | undefined, opts: BringSoundOptions & { party?: boolean }) {
  // Use only a current probe for this exact destination. Only the owner's hearing order may run a probe.
  const model = receivingModel(s, opts.model)
  const project = opts.project && get("project", opts.project)
  const audio = !!project && voiceDeliveryFor(project, model) === "audio"
  const textOnly = opts.party && isFlash(model) && !!ids?.length
  const route = { ...opts, model, forceWords: audio ? false : opts.forceWords, completeSources: textOnly || opts.completeSources }
  // These tasks were admitted on the strength of transcripts alone. Never let
  // a probe switch them to audio or a late edit send stale or missing words.
  const notes = textOnly && ids?.map(id => get("media", id))
  if (notes) {
    if (!project || !readyVoiceNotes(project, ids, model))
      throw new TranscriptUnavailable("Flash needs complete voice transcripts. Check the attachments or choose another Party model.")
    return prepare(undefined)
  }
  const heard = s && model && getHearing(s.id, model)
  if (!s || !model || !heard || heard.real !== "heard" || !heard.at || !Number.isFinite(heard.at) || heard.at > Date.now() || needsTry(s.id, model)) {
    return prepare(undefined)
  }
  return prepare({ decideSound, getHearing })

  async function prepare(directSound: BringSoundOptions["directSound"]) {
    const result = await bringFilesWithSound(s, ids, { ...route, directSound })
    const validate = () => {
      if (!project || !result.went.length) return
      const latest = get("project", project.id)
      const server = s && get("server", s.id)
      if (!latest || latest.archived || (server && receivingModel(server, opts.model) !== model)
        || voiceDeliveryFor(latest, model) !== voiceDeliveryFor(project, model)) {
        throw new AudioUnavailable("The voice delivery settings changed while the files were being prepared.")
      }
      if (notes && ids?.some((id, i) => get("media", id) !== notes[i]))
        throw new TranscriptUnavailable("The voice notes changed while their transcripts were being prepared. Try again.")
      if (result.audioRequired && s) {
        const record = getHearing(s.id, model)
        if (record?.real !== "heard" || !record.at || !Number.isFinite(record.at) || record.at > Date.now() || needsTry(s.id, model))
          throw new AudioUnavailable("The hearing check for this model and server is no longer current.")
      }
    }
    return { ...result, validate }
  }
}

/** Build both transport forms from the same guarded answer or steering message. */
export async function voiceTurn(r: Run, project: string, ids: string[] | undefined, format: (files: string) => string,
  options: { forceWords?: boolean; party?: boolean } = {}): Promise<TellPayload> {
  if (!ids?.length) return format("")
  const brought = await bringWithSound(serverOf(r), ids, { project, model: r.model, noteText: format(""), ...options })
  brought.validate()
  return {
    text: format(brought.text),
    validate: brought.validate,
    went: brought.went,
    ...(brought.attachments.length ? { sound: {
      attachments: brought.attachments,
      audioRequired: brought.audioRequired,
      buildFallback: async () => format(await brought.buildFallbackText()),
    } } : {}),
  }
}

export const pickFor = (p: Project, tier: Tier, q?: Quest, wanted?: string, instead?: Partial<Record<Tier, string>>, fit?: string[], avoid?: string[], skip?: ReadonlySet<string>, eligible?: (model: string) => boolean) => {
  const x = { wanted, own: q?.own, instead: instead ?? q?.instead, fit, avoid, skip,
    eligible: eligible ?? (tier === "leader" ? model => all("server").some(s => s.on && takes(p, s) && s.load?.online !== false && canRun(s, model)) : undefined) }
  return tier === "leader" ? pickAdaptive(p, tier, x) : pick(p, tier, x)
}

/** The models that wrote the quest, used to prefer a different stand-in only at a limit. */
export const builtWith = (quest: string) => [...new Set(all("task").filter(t => t.quest === quest && t.role !== "scout" && t.run?.model).map(t => splitModel(t.run!.model).key))]

export const dispatchTask = (p: Project, t: Partial<KeptTask> & Pick<Task, "title" | "brief">, q: Quest) =>
  routeTask(p, t, q)

export function limitReason(p: Project, q: Quest, tier: "leader" | "judge", model: string) {
  const selected = q.own?.[tier] || p.models[tier]
  if (selected && selected !== model && atCapacity(selected)) return `${selected} is at capacity. Using ${model}.`
  if (selected && selected !== model && atLimit(selected)) return `${selected} reached its limit. Using ${model}.`
  return tier === "leader" && selected && selected !== model && adapts(p, tier, q.own) && !q.instead?.leader
    ? adaptiveReason(p, tier, selected, model) : undefined
}

export const decisionFor = (p: Project, q: Quest, t: KeptTask) =>
  t.merge ? pickFor(p, "leader", q) : dispatchTask(p, t, q)

/** Puts the history of this workspace's quests on a scout's server, and says where. */
export async function bringHistory(s: Server, q: Quest): Promise<string> {
  const quests = all("quest").filter(o => o.project === q.project)
  const paths: string[] = []
  for (const [name, text] of Object.entries(scoutFiles(quests, all("task")))) {
    const r = await run(s, `set -e; umask 077; d="$HOME/ichor/history/$ID"; mkdir -p "$d"; cat > "$d/.part$$"; mv "$d/.part$$" "$d/$NAME"; echo "$d/$NAME"`, { ID: q.project, NAME: name }, text, 60_000).catch((e): Ran => ({ ok: false, out: "", err: message(e) }))
    if (!r.ok) return "\nThe history of the earlier quests could not be copied to you; go on without it."
    paths.push(`- ${r.out.trim().split("\n").at(-1)}`)
  }
  return `\nThe history of this workspace's quests, to read when it helps:\n${paths.join("\n")}`
}

export const placeFlashAngel = (p: Project, quest?: string) => reviewServer(p, FLASH_ANGEL, quest)

type Prompt = { branch: string; message: (files: string, extra?: string) => string }
const dispatching = new Set<string>()
export const isDispatching = (key: string): boolean => dispatching.has(key)
type Start = { reviewGuard?: () => boolean; /** Takes only a place that leaves one for the next. */ spare?: boolean; /** Independent Seraph subtask: prefers idle allowed Flash in Auto. */ seraph?: boolean; onIntent?: (token?: string) => void; had?: number; fields?: Selection; prepare?: () => Promise<string | Wait>; title: string; base: string; media?: string[]; model?: string; effort?: string; instead?: Partial<Record<Tier, string>>; fit?: string[]; avoid?: string[]; task?: KeptTask; n?: number; noteText?: string; forceWords?: boolean; extra?: (s: Server) => Promise<string> }
  & (Prompt | { review: (model: string) => Promise<Prompt> })

/** Starts an agent of a tier where there is room, or says why it waits. */
export function agent(p: Project, tier: Tier, quest: string | undefined, x: Start): Promise<Run | Wait> {
  if (x.task) return queueBuilder(x.task, commit => placeAgent(get("project", p.id) ?? p, tier, quest, x, commit), x.model)
  const placed = placeAgent(p, tier, quest, x)
  if (tier !== "judge" || !quest) return placed
  return placed.then(run => {
    const q = get("quest", quest)
    if (q && q.project === p.id && "thread" in run) groupReview(q, run)
    return run
  })
}

export function groupReview(q: Quest, run: Run) {
  const p = get("project", q.project), s = get("server", run.server)
  if (!p || p.archived || !s?.on || !angelHost(p, s) || run.ended) return
  ensureReviewGroup(q, run, request => t3.runMcpSound(s, { ID: p.id }, request, 20_000))
}

async function placeAgent(p: Project, tier: Tier, quest: string | undefined, x: Start, commit?: () => void): Promise<Run | Wait> {
  p = get("project", p.id) ?? p
  if (p.archived) return { wait: "This workspace is archived." }
  const q = quest ? get("quest", quest) as Kept | undefined : undefined
  if (quest !== undefined && q?.project !== p.id) return { wait: "The quest is missing from this workspace." }
  const recovered = q?.voiceLaunch
  if (q && recovered && recovered.task === x.task?.id && (x.task || q.state === (tier === "judge" ? "judging" : "planning"))) {
    move(q, { voiceLaunch: undefined })
    return recovered.run
  }
  if (q?.reviewOnly && tier === "judge") {
    stuck(q, scoutsOnly, "plans")
    return { wait: scoutsOnly }
  }
  const decide = (skip?: ReadonlySet<string>, reload = false, held = false): { model: string; exactParty?: true } | Wait => {
    const project = reload ? (get("project", p.id) ?? p) : p
    const now = q && fresh(q)
    if (x.task) {
      const task = get("task", x.task.id) as KeptTask | undefined
      if (now?.project !== p.id || !task || !eligibleBuilder(now, task)) return { wait: "The task changed." }
      const choice = decisionFor(project, now, task)
      if (!task.merge && !("wait" in choice) && x.fields &&
          (project.partyOrder === "configured" || p.partyOrder === "configured" || "exactParty" in choice) &&
          ("modelWhy" in choice ? choice.modelWhy : undefined) !== x.fields.modelWhy)
        return { wait: "The Party selection changed. Choosing again." }
      return choice
    }
    if (tier === "party") return { wait: "The task is missing." }
    if (tier === "judge") {
      if (q && !now) return { wait: "The quest is missing." }
      if (q && (now?.state !== "judging" || now.reviewTask !== q.reviewTask)) return { wait: "The review candidate changed." }
      if (x.seraph) return routeSeraph(project, now ?? {}, now ? builtWith(now.id) : [], skip, undefined, !held)
      return routeAngel(project, now ?? {}, now ? builtWith(now.id) : [], skip)
    }
    return pickFor(project, tier, now, x.model, now ? now.instead : x.instead, x.fit, x.avoid, skip)
  }
  const supports = tier === "party" && p.partyOrder === "configured" ? exactPartyServer
    : x.task || tier === "judge" ? supportsTask : canRun
  // Merge repairs use the Leader model on workers.
  if (tier !== "judge" || x.task) {
    if (!q || q.project !== p.id) return { wait: "The quest is missing." }
    const slot = workerSlot(p, q, x.task), key = attemptKey(q, x.task)
    if (dispatching.has(key)) return { wait: "The agent is starting.", cause: "room" }
    dispatching.add(key)
    try {
      const pending = slot.pending()
      if (pending) {
        x.onIntent?.(pending.token)
        return await recoverWorker(p, q, pending, x.task)
      }
      // A retry changes the worker, not the checkout prepared for this turn.
      const prepare = x.prepare
      let prepared: Promise<string | Wait> | undefined
      if (prepare) x = { ...x, prepare: () => prepared ??= prepare() }
      const exclude = new Set<string>()
      let selected = x.task ? x.model : undefined
      for (;;) {
        const project = get("project", p.id)
        if (!project || !slot.unchanged() || slot.pending()) return { wait: "The assignment changed." }
        const m = decide(undefined, true)
        if ("wait" in m) return m
        selected ??= m.model
        if (m.model !== selected) return { wait: "The model changed. Choosing again." }
        const runModel = x.effort ? withEffort(m.model, x.effort) : m.model
        const accepts = m.exactParty ? exactPartyServer : supports
        const seat = claimWorker(project, quest, runModel, sv => accepts(sv, runModel), x.title, exclude)
        if ("full" in seat) {
          return { wait: seat.none ? noServer(m.model) : seat.full, ...(seat.cause && { cause: seat.cause }), ...(seat.cause === "owner" && { owner: true }) }
        }
        if (!exclude.size) commit?.()
        exclude.add(seat.server.id)
        try {
          return await launch(project, tier, quest, x, m.model, runModel, seat.server, seat.release, () => decide(undefined, true), accepts, slot)
        } catch (e) {
          if (!(e instanceof t3.WorkerStartRefused)) throw e
          x.onIntent?.()
        }
      }
    } finally {
      dispatching.delete(key)
    }
  }
  const skip = new Set<string>()
  let waiting: Wait | undefined
  for (;;) {
    const m = decide(skip)
    if ("wait" in m) return waiting ?? m
    if (waiting && skip.has(m.model)) return waiting
    const runModel = x.effort ? withEffort(m.model, x.effort) : m.model
    if (x.reviewGuard && !isFlash(runModel)) return { wait: "Waiting for a Flash Angel." }
    const exclude = new Set<string>()
    for (;;) {
      const seat = await angelPlace(p, quest, runModel, exclude, x.spare)
      if ("wait" in seat) {
        if (get("project", p.id)?.archived) return seat
        waiting ??= seat
        break
      }
      try {
        return await launch(p, tier, quest, x, m.model, runModel, seat.server, seat.release, () => decide(skip, true, true), supports)
      } catch (e) {
        if (!(e instanceof ProjectRefusal)) throw e
        refuseProvider(seat.server, p, runModel)
        exclude.add(seat.server.id)
        waiting ??= { wait: `The Angel is waiting for provider access on ${seat.server.id === "beta-gods" ? "beta" : seat.server.id}.`, cause: "room" }
      }
    }
    skip.add(m.model)
  }
}

class ProjectRefusal extends Error {}

async function launch(p: Project, tier: Tier, quest: string | undefined, x: Start, pickedModel: string,
  runModel: string, s: Server, release: () => void, decide: () => { model: string } | Wait,
  supports: (server: Server, model: string) => boolean, slot?: WorkerSlot): Promise<Run | Wait> {
  let hold: (() => void) | undefined = release
  const initial = quest ? get("quest", quest) : undefined
  const missing = () => quest !== undefined && get("quest", quest)?.project !== p.id
  const changed = { wait: "The quest is missing from this workspace." }
  try {
    if (missing()) return changed
    if (quest && x.n === undefined) {
      const cur = get("quest", quest) as Kept | undefined
      if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
    }
    const base = x.prepare ? await x.prepare() : x.base
    if (typeof base !== "string") return base
    const { branch, message: prompt } = "review" in x ? await x.review(runModel) : x
    if (missing()) return changed
    const here = whyHere(s)
    if (quest) stepEvent(quest, "start", x.n)
    // Quest history can be shortened or omitted in an agent prompt. Only suppress
    // a transcript if the actual prompt already carries the complete words.
    const brought = x.media?.length
      ? await bringWithSound(s, x.media, { project: p.id, model: runModel, party: tier === "party", noteText: x.noteText && prompt("").includes(x.noteText) ? x.noteText : undefined, forceWords: x.forceWords })
      : undefined
    const files = brought ? brought.text : ""
    const extra = await x.extra?.(s)
    const body = prompt(files, extra)
    if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
    const soundOpt: t3.SoundSendOptions | undefined = brought?.attachments.length
      ? {
          attachments: brought.attachments,
          audioRequired: brought.audioRequired,
          buildFallback: async () => prompt(await brought.buildFallbackText(), extra),
        }
      : undefined
    const metadata = () => ({ here, ...(runModel !== pickedModel && { picked: pickedModel }), ...(brought?.went.length ? { went: [...brought.went] } : {}) })
    const allowed = () => {
      brought?.validate()
      const current = decide(), server = get("server", s.id)
      return !("wait" in current) && current.model === pickedModel && !!server?.on
        && (slot ? slot.eligible(s, runModel) : angelHost(p, server)) && supports(server, runModel)
    }
    const submission = slot?.submission({
      server: s.id, title: x.title, branch, base, model: runModel, had: x.had ?? 0, fields: x.fields, ...metadata(),
    }, allowed)
    try {
      if (!(submission ? submission.guard() : allowed())) return { wait: "Model availability changed. Choosing again." }
      let launch: t3.SentMessage | undefined
      const starting = t3.start(s, p, { onLaunch: message => { launch = message }, questId: quest, repo: x.task?.repo, title: x.title, base, branch, model: runModel, message: body, sound: soundOpt,
        guard: x.reviewGuard,
        ...(submission && { guard: submission.guard, beforeLookup: submission.beforeLookup, beforeSubmit: async () => {
          await submission.beforeSubmit()
          x.onIntent?.(submission.token)
        } }) })
      hold(); hold = undefined
      const r = await starting
      // A pre-existing match on the replacement branch belongs to someone else.
      if (x.task?.parked?.ownedMerge && !submission?.submitted())
        throw new t3.SendCancelled("An existing launch cannot belong to this unsent repair.")
      if (x.task?.collisionRetry && !submission?.submitted()) return checking(s.id)
      if (submission && !submission.valid()) return checking(s.id)
      if (slot && initial) clearLaunchBackoff(attemptKey(initial, x.task))
      const run = { ...r, ...metadata() }
      if (get("project", p.id)?.archived) {
        await halt(run)
        return { wait: "This workspace is archived." }
      }
      return initial && x.task && submission?.submitted() && launch && s.rented
        ? launchedBuilder(initial, x.task, run, submission.token, launch) : run
    } catch (e) {
      if (x.task && get("task", x.task.id)?.quest !== quest) return { wait: "The task changed." }
      if (missing()) return changed
      if (e instanceof TranscriptUnavailable) {
        if (submission) submission.cancel(!submission.submitted())
        throw e
      }
      if (x.reviewGuard && e instanceof t3.SendCancelled) return { wait: "The review candidate changed." }
      const refused = submission && e instanceof t3.WorkerStartRefused
      const failure = modelFailure(message(e), runModel)
      if (submission) {
        if (e instanceof t3.WorkerStartUnknown) {
          const saving = submission.uncertain()
          if (!submission.submitted() && slot?.pending()?.token === submission.token) x.onIntent?.(submission.token)
          if (!await saving) return { wait: "The worker assignment changed." }
          return checking(s.id)
        }
        // T3 only raises SendCancelled at a guard before sending. An interrupted
        // transport (even one reporting a model limit) gives no such guarantee.
        if (e instanceof t3.SendCancelled) {
          if (!submission.cancelledBeforeSend()) return checking(s.id)
          submission.cancel(true)
          x.onIntent?.()
          if (
            x.task &&
            initial &&
            fresh(initial)?.state === "working" &&
            !get("project", p.id)?.archived &&
            taskForQuest(initial.id, x.task.id)?.state === "waiting"
          ) {
            const key = attemptKey(initial, x.task), id = x.task.id
            return e instanceof t3.LaunchUnsaved ? recordLaunchUnsaved(key, e.message, () => isUnsaved("task", id))
              : recordLaunchCancel(key, e.message)
          }
          return { wait: e.message, cause: "room" }
        }
        if (!submission.valid()) return checking(s.id)
        if (x.task?.collisionRetry && submission.submitted() && (refused || e instanceof t3.BranchTaken))
          return checking(s.id)
        if ((refused || e instanceof t3.BranchTaken) && submission.refuseRetiredSibling()) {
          x.onIntent?.()
          if (e instanceof t3.BranchTaken)
            return { wait: "Check the existing repair checkout before using the saved branch again.", cause: "room" }
          return { wait: "The worker refused the saved repair. Check its availability before another placement.", cause: "room" }
        }
        if (!submission.submitted()) submission.cancel(true)
        else if (refused || e instanceof t3.BranchTaken) submission.cancel()
        else if (!(e instanceof t3.SoundDeliveryUnknown)) return checking(s.id)
      }
      if (e instanceof t3.SoundDeliveryUnknown && quest) {
        const current = get("quest", quest)
        if (current?.project === p.id) {
          uncertainTurns.set(e, receipt({ server: s.id, model: runModel, branch, thread: "", link: "", started: Date.now(), went: brought?.went },
            [firstMessage(p, x.title, body)], x.title))
          holdVoice(initial ?? current, e, wordsTotal(initial ?? current), x.task?.id)
        }
        return { wait: e.message }
      }
      if (e instanceof t3.BranchTaken && quest) {
        // Leave the old checkout untouched. Persist the new name before another
        // attempt so recovery after a restart looks for exactly the same work.
        if (x.task) {
          const task = get("task", x.task.id) as KeptTask | undefined
          if (task?.state === "waiting" && task.quest === quest && task.branchRetry === x.task.branchRetry)
            save("task", { ...task, branchRetry: (task.branchRetry ?? 0) + 1 } as KeptTask)
        } else {
          const cur = get("quest", quest) as Kept | undefined
          if (cur && (cur.state === "planning" || cur.state === "judging") && branch.endsWith("-" + ((cur.starts ?? 0) + 1)))
            move(cur, { starts: (cur.starts ?? 0) + 1 })
        }
        return { wait: "The branch name is taken. Retrying with a new name.", cause: "room" }
      }
      if (tier === "judge" && !x.task && failure === "disabled") throw new ProjectRefusal(message(e))
      const blocked = recordModelError(pickedModel, e)
      if (blocked) {
        const next = decide()
        return "wait" in next ? next : { wait: blocked.why, cause: blocked.cause }
      }
      const blamed = blames(s.id, p.id, quest, message(e))
      if (refused) throw e
      if (blamed) {
        const wait = tier === "judge" && !x.task ? `The Angel could not start on ${s.id === "beta-gods" ? "beta" : s.id}. I will try again.` : `${s.id} could not start it. It goes to another server.`
        return { wait, cause: "room" }
      }
      throw e
    }
  } catch (e) {
    if (!(e instanceof TranscriptUnavailable) || !quest) throw e
    const current = get("quest", quest)
    if (current?.project === p.id) holdVoice(initial ?? current, e)
    return { wait: e.message }
  } finally {
    hold?.()
  }
}

export const keepJudge = (q: Quest) => (r: Run) => {
  if (get("project", q.project)?.archived) return void halt(r)
  const now = fresh(q)
  if (now?.judge?.thread === r.thread) save("quest", { ...now, judge: r })
}

/** The words of a quest with one more, the newest 30. What was cut away stays counted. */
export function withWord(q: Quest, text: string, newMedia = false): Pick<Quest, "words" | "part" | "wordsCut" | "whole"> {
  const kept = { ...(q.part && { part: q.part }), ...(q.wordsCut !== undefined && { wordsCut: q.wordsCut }) }
  if (!newMedia && q.words?.includes(text)) return { words: q.words, ...kept }
  const all_ = [...(q.words ?? []), text], dropped = Math.max(0, all_.length - 30)
  return { words: all_.slice(dropped), ...kept, ...(q.whole && { whole: Math.max(0, q.whole - dropped) || undefined }), ...(dropped && { wordsCut: (q.wordsCut ?? 0) + dropped }), ...(q.part && { part: { ...q.part, words: Math.max(0, q.part.words - dropped) } }) }
}

/** A Leader or a judge that gave nothing to go on with. */
export function unusable(q: Kept, tier: "leader" | "judge", r: Run, l: Seen, what: string, noVerdictFor?: string) {
  const flash = tier === "judge" && isFlash(r.model)
  if (flash && flashImageFailure(l)) {
    if (l.reviewEnded) void t3.settle(r)
    else void t3.retireReview(r)
    return failedFlash(q, over(r, l.link), true, what, noVerdictFor)
  }
  void settle(r)
  const clearAsked = tier === "leader" ? { absentAsked: undefined, cutAsked: undefined, retryShorter: undefined } : {}
  const failure = recordModelFailure(limitModelOf(r), l)
  if (failure) {
    return move(q, { [tier]: undefined, ...clearAsked, why: failure.why }, { what: "lost", who: tier, server: r.server, model: r.model, ...failure })
  }
  if (l.lost) {
    leftBehind(r)
    const saved = move(q, { [tier]: undefined, ...clearAsked, why: l.why }, { what: "lost", who: tier, server: r.server, model: r.model, cause: "server", why: l.why })
    if (saved) maybeOpenTwiceCase(saved.id, { step: tier, run: over(r, l.link) })
    return saved
  }
  if (l.gone === "agent") {
    const why = l.why ?? "The agent is gone."
    if (flash) return failedFlash(q, over(r, l.link), false, why)
    return move(q, { [tier]: undefined, ...clearAsked, why }, { what: "lost", who: tier, server: r.server, model: r.model, cause: "answer", why })
  }
  if (flash) return failedFlash(q, over(r, l.link), false, what, noVerdictFor)
  const tries = (q.tries ?? 0) + 1
  const why = `${what}: ${l.why ?? (clean(l.text, 300) || "it ended without a word")}`
  const lost: Event = { what: "lost", who: tier, server: r.server, model: r.model, cause: "answer", why, noVerdictFor }
  const soundFailed = r.went?.some(w => w.way === "sound") ? { ...q.soundFailed, [tier]: true } : q.soundFailed
  if (tries < TRIES) {
    const saved = move(q, { [tier]: undefined, ...clearAsked, ...(soundFailed && { soundFailed }), tries, why }, lost)
    if (saved) maybeOpenTwiceCase(saved.id, { step: tier, run: over(r, l.link) })
  } else stuck(
    q,
    tier === "leader" && q.replanned ? `No new plan came (${why}). Tried before: ${q.replanned.slice(0, 900)}` : why,
    tier === "leader" && q.replanned ? "plans" : "answer",
    { [tier]: over(r, l.link), ...clearAsked, ...(soundFailed && { soundFailed }), tries: 0 },
    lost,
  )
}
