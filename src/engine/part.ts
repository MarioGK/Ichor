/** One part of a quest, from its first agent until it is on the branch of the quest. */
import { hear, unheard, wordsTotal } from "../ask.ts"
import { addedMedia } from "../quest-media.ts"
import { canCarryWords, effectiveHeard } from "../ask-run.ts"
import { readCommandFixes, withCommands } from "../command-fix.ts"
import { holdVoice } from "./voice-hold.ts"
import { TranscriptUnavailable } from "../transcript-unavailable.ts"
import { pickupAllowed, pickupHold, preparePickup, workerRepairs } from "./parked-pickup.ts"
import { known } from "../leaders.ts"
import { modelList } from "../catalog.ts"
import { recordPartyQuota } from "../policies/quota.ts"
import { atLimit, limitHit, limitSaid, recordModelError, recordModelFailure, resetAt } from "../models.ts"
import { pictures, taskRoom } from "../proof.ts"
import { waitUpTo } from "../wait-up-to.ts"
import * as prompts from "../prompts.ts"
import { oversizedProofAnswer, proofCommandLimit } from "../proof-command.ts"
import { changesHome, hasRequiredTaskProof, mergeProve, readProve } from "../proving.ts"
import { leftBehind } from "../behind.ts"
import { leaves } from "../spread.ts"
import { takes } from "../servers.ts"
import { QUEUED_TURN, UNVERIFIED_SLEEP, WORKER_QUEUE } from "../status/shared.ts"
import { all, confirmRepairWrites, confirmWrite, get, taskForQuest, save } from "../store.ts"
import { maybeOpenTwiceCase } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { FailCause, Project, Proof, Quest, Run, Task } from "../types.ts"
import { limitModelOf } from "../small.ts"
import { isFlash, splitModel } from "../model-list.ts"
import { flashImageFailure } from "../flash-image-failure.ts"
import { label } from "../model-words.ts"
import { exactPartyServer } from "../party-order-route.ts"
import { chosenFields, supportsTask } from "../task-dispatch.ts"
import { reviewProblem } from "../review-only.ts"
import { type Kept, type KeptRun, type KeptTask, message, taskBranch, clean, list, tasksOf, branchOf, fresh, unchanged } from "./kept.ts"
import { type Event, record, stepEvent, taskOpen, rememberThread } from "./record.ts"
import { cutText, stuck, questLine } from "./say.ts"
import { suggestions } from "./plan.ts"
import { sending, tellRun, settle, halt, over, serverOf, voiceTurn, decisionFor, bringHistory, agent } from "./threads.ts"
import { taskWaits, wait, gitWait, updateQuestWait } from "./waits.ts"
import { leaveLane } from "./lane.ts"
import { keepSendBack, handleSendBackAsking, attend } from "./turn.ts"
import { campaignSiblings } from "./cut.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { currentRepair } from "./unsent-repair.ts"
import { detachBorrowedRun } from "./borrowed-run.ts"
import { rightCommands } from "./working.ts"
import { takeMain, joinPart } from "./part-join.ts"
import { failedRepairWait, reviewWait } from "./failed-repair-wait.ts"
import { recheckProtectedRepair } from "./repair-recheck.ts"
import { captureOutcome } from "./repair-capture.ts"
import { partRefs } from "./part-refs.ts"
import { readSmallResult } from "./small-result.ts"
import { activeLaunchBackoff, clearLaunchBackoff } from "./launch-backoff.ts"
import { isRecoveryReviewWait } from "../recovery-hold.ts"
import { matchSleepCopy, withHandoff } from "./owned-handoff.ts"
import { attemptKey, recoverWorker, workerSlot, type Selection } from "./worker-start.ts"
import { terminalRevision, previousWorkerWait, queuedWait } from "./worker-terminal.ts"
import { providerWait } from "./provider-wait.ts"
import { progress, quotaWait, recoverProvider } from "./provider-recovery.ts"
import { rerunQuestIfBusy, wakeAfterRetry, wakeTask } from "../quests.ts"

export const TASK_TRIES = 2
export const REPORT_MAX = 20_000
export const REPORT_CUT = "\n\n**Cut here: the report was longer.**"
export const BEFORE_MAX = 60_000

export function readShots(x: unknown): { file: string; what: string }[] | undefined {
  const out = list(x, 32).flatMap(item => {
    if (typeof item === "string") { const file = item.trim(); return file ? [{ file: file.slice(0, 4096), what: "" }] : [] }
    if (item && typeof item === "object" && typeof (item as { file?: unknown }).file === "string") {
      const file = (item as { file: string }).file.trim()
      if (file) return [{ file: file.slice(0, 4096), what: clean((item as { what?: unknown }).what, 200) }]
    }
    return []
  })
  return out.length ? out : undefined
}

/** Takes pictures named by a builder/repair/tester into q.shots, as many as taskRoom() allows. Never throws. */
export async function takeShots(q: Quest, p: Project, t: KeptTask) {
  if (!t.shots?.length || !t.run) return
  const before = fresh(q)
  if (!before) return
  const existing = before.shots ?? []
  const room = taskRoom(existing, t.n)
  if (room <= 0) return
  const taken = await waitUpTo(
    pictures(t.run, p.id, t.shots, room).catch(e => { console.warn("Proof skipped:", message(e)); return [] }),
    25_000,
  ) ?? []
  if (!taken.length || !taskForQuest(q.id, t.id)) return
  const now = fresh(q)
  if (!now) return
  const cur = now.shots ?? []
  const left = taskRoom(cur, t.n)
  if (left <= 0) return
  const added = taken.slice(0, left).map(s => ({ id: s.id, what: s.what, by: "builder" as const, n: t.n }))
  save("quest", { ...now, shots: [...cur, ...added] })
}

/** Sends a failed check's reason or a merge conflict back to the builder in its own thread. Returns true when sent, false when a new agent must take over. */
export async function sendBack(p: Project, q: Kept, t: KeptTask, branch: string, selected?: { model: string; exactParty?: true }): Promise<boolean> {
  if (!taskForQuest(q.id, t.id) || get("project", p.id)?.archived) return false
  const choice = selected ?? decisionFor(p, q, t)
  if ("wait" in choice) return false
  const model = choice.model
  if (!selected) t = { ...t, ...chosenFields(choice) }
  const r = t.run
  const s = r && serverOf(r)
  const configured = !t.merge && p.partyOrder === "configured"
  const exact = configured || ("exactParty" in choice && choice.exactParty)
  const supports = exact ? exactPartyServer : supportsTask
  const reach = !!s?.load?.online && (!s.rented || s.rented.state === "awake"), stays = reach && s.on && takes(p, s) && r?.model === model && supports(s, model)
  // Between two turns nothing is lost, so this is the moment to leave a server that is short of room or far too busy.
  const away = stays ? leaves(p, t, q.id, sv => supports(sv, model)) : undefined
  let said: string | undefined
  if (r && reach && (!stays || away)) {
    said = (await t3.look(r).catch(() => undefined))?.text
    if (!taskForQuest(q.id, t.id)) return false
    await waitUpTo(t3.park(s, r).catch(() => {}), 60_000)
  }
  if (r && stays && !away) {
    let had = wordsTotal(q)
    try {
      let sent: Run | undefined
      const merge = t.retryMerge
      const byIchor = !!t.retryProof
      stepEvent(q, "start", t.n)
      await tellRun(r, async () => {
        const project = get("project", p.id), now = fresh(q), server = serverOf(r)
        const task = taskForQuest(q.id, t.id) as KeptTask | undefined
        const next = project && now && task && decisionFor(project, now, task)
        if (!project || project.archived || !task?.retryRun || now?.state !== "working" || !next || "wait" in next
          || next.model !== model || !server?.on || !takes(project, server) || (!t.merge && (project.partyOrder === "configured") !== configured) || !supports(server, model))
          throw new Error("The task needs a new routing decision.")
        const curQ = fresh(q) ?? q
        had = wordsTotal(curQ)
        if (!unchanged(task.run, r) || task.run?.model !== r.model) throw new t3.SendCancelled()
        const previous = effectiveHeard(task, r)
        const addedWords = unheard(curQ, previous)
        const formatRedo = (media: string) => merge
          ? merge.need
            ? prompts.tookMain(merge.questBranch, merge.need, r.branch ?? branch, addedWords.length ? addedWords : undefined, media)
            : prompts.redoMerge(merge.questBranch, merge.files, r.branch ?? branch, addedWords.length ? addedWords : undefined, media)
          : t.together && !t.tries
          ? prompts.mend(p, q, t, { questBranch: branchOf(q), branch: r.branch ?? branch, byAngel: !t.tested, added: addedWords?.length ? addedWords : undefined, files: media })
          : prompts.redo(t.why ?? "The check did not pass.", r.branch ?? branch, addedWords?.length ? addedWords : undefined, media, byIchor)
        const payload = await voiceTurn(r, curQ.project, addedWords.length ? addedMedia(curQ, previous) : undefined,
          formatRedo, { forceWords: !!t.soundFailed, party: !t.merge })
        return taskForQuest(q.id, t.id) ? payload : ""
      }, keepSendBack(q.id, t.id, r.thread, () => had, saved => { sent = saved }, exact ? chosenFields(t) : undefined), {
        source: { questId: q.id, taskId: t.id, kind: "repair" },
        guard: () => {
          const now = fresh(q), task = taskForQuest(q.id, t.id) as KeptTask | undefined
          const project = get("project", p.id), server = serverOf(r)
          if (!t.merge && (exact || project?.partyOrder === "configured")) {
            if (!project || !now || !task || !server || project.partyOrder !== p.partyOrder || !takes(project, server) || !supports(server, model)) return false
            const next = decisionFor(project, now, task)
            if ("wait" in next || next.model !== model || !("modelWhy" in next) || next.modelWhy !== t.modelWhy) return false
          }
          return now?.state === "working" && !!task?.retryRun && unchanged(task.run, r) && task.run?.model === r.model
            && task.run.server === r.server && task.run.branch === r.branch && serverOf(r)?.on === true
            && now.project === p.id && !!get("project", p.id) && !get("project", p.id)?.archived
        },
      })
      if (!taskForQuest(q.id, t.id)) return false
      if (sent && !get("project", p.id)?.archived) {
        taskWaits.delete(t.id)
        const nq = fresh(q)
        const ev: Event[] = nq && !taskOpen(nq, t.n) ? [{ what: "begun", n: t.n, server: sent.server, model: sent.model, why: t.modelWhy }] : []
        updateQuestWait(p, q, ...ev)
        if (nq && unheard(nq, sent).length > 0) wakeTask(q.id, t.id)
        return true
      }
      if (get("project", p.id)?.archived) return false
    } catch (e) {
      if (!taskForQuest(q.id, t.id)) return false
      if (e instanceof t3.SendCancelled) return true
      if (e instanceof t3.SoundDeliveryUnknown || e instanceof TranscriptUnavailable) {
        holdVoice(q, e, had)
        return true
      }
      if (e instanceof t3.Asking) {
        await handleSendBackAsking(p, q, t, r, e)
        return true
      }
      recordModelError(model, e)
      await waitUpTo(t3.park(s, r).catch(() => {}), 60_000)
      console.warn(`Task ${t.n} could not return to its thread:`, message(e))
    }
  }
  const after = taskForQuest(q.id, t.id) as KeptTask | undefined
  if (!after) return false
  if (r && !reach) leftBehind(r)
  if (r) void settle(r)
  if (after.state === "waiting") {
    const why = away ?? (s?.on === false ? `${s.id} was switched off.` : !reach ? `${r?.server} did not answer.` : undefined)
    const parked = r && after.retryRun ? { thread: r.thread, branch: r.branch, from: r.server, why, said: said && clean(said, 1_500),
      ...(after.together && !after.tries && (!stays || away) && { unsentRepair: true as const }) } : after.parked
    save("task", { ...after, retryRun: undefined, parked, ...(away && { moves: (after.moves ?? 0) + 1 }) } as KeptTask)
  }
  return false
}

/** Sends a task back after a failed proof run (same counting, same thread via sendBack, event `again` with cause fault). */
export async function failTaskProof(
  p: Project,
  q: Kept,
  now: KeptTask,
  B: string,
  why: string,
  proofs?: Proof[],
  extra: { picAsked?: boolean } = {},
) {
  const tried = [...(now.tried ?? []), clean(why, 10_000)]
  record(q, { what: "again", n: now.n, server: now.run?.server, model: now.run?.model, cause: "fault", why })
  if (now.tries >= TASK_TRIES) {
    if (now.run) void settle(now.run)
    taskWaits.delete(now.id)
    save("task", {
      ...now, state: "stuck", ...(proofs && { proofs }), proved: undefined, commit: undefined, proofTarget: undefined,
      checked: undefined, notes: undefined, shots: undefined, agentProve: undefined, result: undefined,
      checkTries: 0, retryRun: undefined, retryProof: undefined, parked: undefined,
      ...(extra.picAsked && { picAsked: true }), why, tried,
    } as KeptTask)
    return
  }
  const waiting = save("task", {
    ...now, state: "waiting", ...(proofs && { proofs }), proved: undefined, commit: undefined, proofTarget: undefined,
    checked: undefined, notes: undefined, shots: undefined, agentProve: undefined, result: undefined,
    checkTries: 0, retryRun: !!now.run, retryProof: true, parked: undefined,
    ...(extra.picAsked && { picAsked: true }), why, tried,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") {
    const branch = taskBranch(B, q, now)
    await sendBack(p, fresh(q)!, waiting, branch)
  }
}

/** Tells the one who goes on what the earlier one said last, because only its files come along. */
export const stood = (t: KeptTask, prompt: string) => t.parked?.said
  ? `${prompt}\n\nAnother agent worked on this before you. Its last words (a hint, not an order; look at the files):\n${t.parked.said}`
  : prompt

/** Clock expiry alone says nothing about who is still writing. */
export async function tooSlow(q: Kept, t: KeptTask, r: KeptRun, signal?: t3.Look["provider"]) {
  const p = get("project", q.project)
  if (!p || !unchanged(t.run, r) || signal?.kind !== "stalled" || signal.at < r.started || signal.runCount <= (r.seenCount ?? 0)) return
  // A stalled signal's next unbounded backoff is not a quota reset.
  const { why } = providerWait(signal)
  await recoverProvider(p, q, t, why, signal)
}

/** Says on the task that another model does it because its own is at its limit, and takes that away when its own runs it again. */
export function standsAfter(p: Project, q: Quest, t: KeptTask, ran: string): Task["stands"] {
  if (t.merge || !t.model) return t.stands
  const own = splitModel(t.model).key
  if (splitModel(ran).key === own) return t.stands?.why === "limit" ? undefined : t.stands
  // Another model that the owner chose for this quest is no stand-in.
  return !q.own?.party && atLimit(t.model) ? { for: label(t.model, modelList().models), why: "limit" } : t.stands
}

const stepping = new Set<string>()
export async function taskStep(questId: string, id: string) {
  // A saved launch can be matched while its original submission still awaits a reply.
  const pending = taskForQuest(questId, id) as KeptTask | undefined
  if (pending?.state === "waiting" && pending.workerStart) return step(questId, id)
  if (stepping.has(id)) return
  stepping.add(id)
  try { await step(questId, id) }
  finally { stepping.delete(id) }
}

async function step(questId: string, id: string) {
  const q = get("quest", questId) as Kept | undefined, t = taskForQuest(questId, id) as KeptTask | undefined, p = q && get("project", q.project)
  if (!q || !t || !p || p.archived) return
  if (q.reviewOnly) {
    const why = reviewProblem(q, tasksOf(q))
    if (why) return stuck(q, why, "plans")
  }
  const B = branchOf(q)
  if (t.state === "waiting") {
    if (!eligibleBuilder(q, t)) return
    let token = t.workerStart?.token
    const adopt = async (cur: KeptTask, r: Awaited<ReturnType<typeof agent>>, had: number, fields: Selection) => {
      const now = taskForQuest(questId, id) as KeptTask | undefined, nq = fresh(q)
      if (!now && get("task", id)) return
      if (now?.providerRecovery?.token !== cur.providerRecovery?.token) return
      if (cur.parked && now && (now.parked?.snapshot !== cur.parked.snapshot ||
          now.parked?.branch !== cur.parked.branch || now.parked?.from !== cur.parked.from ||
          now.sleepCopy?.commit !== cur.sleepCopy?.commit)) return
      if (!("wait" in r) && (now?.run?.thread === r.thread || nq?.threads?.includes(r.thread))) return
      // A read can finish after another callback consumed or replaced its intent.
      const pending = now?.workerStart
      if (!("wait" in r) && cur.providerRecovery && !pending) return
      // A proven empty lookup clears its own intent before reporting the queue.
      if (pending?.token !== token && (pending || !("wait" in r) || r.wait !== WORKER_QUEUE)) return
      if (!nq || !now || !workerSlot(p, q, cur).current() || !eligibleBuilder(nq, now)) {
        if (!("wait" in r) && !pending && !token && !cur.providerRecovery) return halt(r)
        return
      }
      if (pending && (pending.key !== attemptKey(nq, now) || (!("wait" in r) &&
          (!token || pending.server !== r.server || pending.branch !== r.branch)))) return
      if ("wait" in r) {
        if (now.modelWhy !== r.wait) save("task", { ...now, modelWhy: r.wait })
        return wait(nq, r, id)
      }
      fields = pending?.fields ?? fields
      let taskRun = hear(r, r.heard ?? pending?.had ?? had)
      if (cur.parked?.from && cur.parked.from !== taskRun.server) taskRun = { ...taskRun, from: cur.parked.from }
      if (taskRun.from && cur.parked?.why) taskRun = { ...taskRun, here: `${cur.parked.why} ${taskRun.here ?? ""}`.trim() }
      const attempts = (now.providerRecovery?.attempts ?? 0) + (now.parked ? workerRepairs(nq, now) : 0)
      const providerRecovery = attempts ? { attempts, phase: "waiting" as const,
        why: "", thread: taskRun.thread, started: taskRun.started } : undefined
      const adopted = save("task", { ...now, ...fields, workerStart: undefined, handoffs: withHandoff(now), collisionRetry: undefined, sleepCopy: undefined, repairEvidence: undefined, providerRecovery, state: "running", run: taskRun, check: undefined, checked: undefined, notes: undefined, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, mergeOk: undefined, shots: undefined, checkTries: 0, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined, tries: now.retryMerge ? now.tries : now.tries + 1 } as KeptTask)
      if (pending) {
        await confirmWrite("task", id)
        const latest = fresh(q)
        if (taskForQuest(questId, id) !== adopted || latest?.project !== p.id || latest.starts !== q.starts) return
      }
      clearLaunchBackoff(attemptKey(nq, now))
      rememberThread(q.id, r.thread)
      taskWaits.delete(id)
      const ev: Event[] = taskOpen(nq, now.n) ? [] : [{ what: "begun", n: now.n, server: r.server, model: r.model, why: fields.modelWhy }]
      updateQuestWait(p, nq, ...ev)
      if (unheard(fresh(q) ?? nq, taskRun).length > 0) wakeTask(q.id, id)
      else if (cur.workerStart && taskForQuest(questId, id) === adopted && fresh(q)?.state === "working") {
        // Read only provider evidence here. Delivery and terminal answers still
        // belong to attend(), including when the last message is a queued turn.
        const observed = await t3.look(taskRun, true).catch(() => undefined)
        if (observed?.state === "busy" && taskForQuest(questId, id) === adopted)
          await tooSlow(q, adopted, taskRun, observed.provider)
      }
    }
    if (t.workerStart) {
      const intent = t.workerStart
      return adopt(t, await recoverWorker(p, q, intent, t), intent.had, intent.fields ?? { model: intent.model })
    }
    // A changed handoff must never fall through to sendBack or provider recovery.
    if (t.collisionRetry && (t.parked || !/^[a-f0-9]{64}$/.test(t.collisionRetry.fingerprint)) &&
        !currentRepair(p, q, t)) return wait(q, previousWorkerWait, id)
    const held = pickupHold(q, t)
    const repairWait = failedRepairWait(p, q, t, held)
    if (repairWait && !await recheckProtectedRepair(p, q, t)) return wait(q, repairWait, id)
    if (held) return wait(q, held, id)
    const cancelWait = activeLaunchBackoff(attemptKey(q, t))
    if (cancelWait) return wait(q, cancelWait, id)
    if (t.providerRecovery) {
      const rec = t.providerRecovery
      const isOwner = rec.phase === "blocked" && (rec.attempts >= 3 || isRecoveryReviewWait(rec.why))
      if (isOwner) return wait(q, reviewWait(q, t, rec.why), id)
      if (rec.retryAt && rec.retryAt > Date.now()) return wait(q, rec.why, id)
    }
    if (t.parked && !pickupAllowed(q, t)) return
    let revision: string | undefined
    if (t.parked?.verifyTerminal) {
      if (await matchSleepCopy(p, q, t)) return wakeTask(q.id, id)
      revision = await terminalRevision(p, t)
      if (!workerSlot(p, q, t).unchanged() || !eligibleBuilder(fresh(q)!, t)) return
      if (!revision) return wait(q, queuedWait(t) ?? previousWorkerWait, id)
      const previousWait = taskWaits.get(id)?.wait
      if (previousWait === previousWorkerWait.wait || previousWait === QUEUED_TURN || previousWait === UNVERIFIED_SLEEP) taskWaits.delete(id)
    }
    // A new name for each try that was stored, the same one when a crash lost the answer of a start.
    const branch = taskBranch(B, q, t) + (revision ?? "")
    const choice = decisionFor(p, q, t)
    if ("wait" in choice) {
      if (t.modelWhy !== choice.wait) save("task", { ...t, modelWhy: choice.wait })
      return wait(q, choice, id)
    }
    const fields = t.merge
      ? { model: choice.model, modelSource: "automatic" as const, modelWhy: "The Leader’s model resolves the merge.", stands: undefined, rule: undefined }
      : chosenFields(choice)
    const ready = { ...t, ...fields }
    if (t.retryRun && !t.providerRecovery) {
      if (await sendBack(p, q, ready, branch, choice)) return
      const cur = taskForQuest(questId, id) as KeptTask | undefined
      if (!cur || cur.state !== "waiting" || fresh(q)?.state !== "working" || fresh(q)?.resuming) return
    }
    let candidate = taskForQuest(questId, id) as KeptTask | undefined
    if (!candidate || candidate.state !== "waiting" || candidate.workerStart || fresh(q)?.state !== "working" || fresh(q)?.resuming) return
    if (attemptKey(fresh(q)!, candidate) !== attemptKey(q, t)) return
    if (candidate.parked && !pickupAllowed(fresh(q)!, candidate)) return
    if (candidate.run || candidate.providerRecovery) {
      if (await detachBorrowedRun(p, q, candidate)) return
      if (!workerSlot(p, q, candidate).unchanged() || !eligibleBuilder(fresh(q)!, candidate)) return
      const cleared = await recoverProvider(p, q, candidate, candidate.providerRecovery?.why || "Checking the previous worker.")
      if (!cleared || taskForQuest(questId, id) !== cleared || !eligibleBuilder(fresh(q) ?? q, cleared)) return
      candidate = cleared
    }
    const cur = candidate
    let base = `origin/${B}`, parked = false, conflict: string | undefined
    const pickup = async () => {
      const prepared = await preparePickup(p, q, cur, branch, revision)
      if ("wait" in prepared) return prepared
      base = prepared.base
      parked = prepared.parked
      conflict = prepared.conflict
      return base
    }
    const earlier = tasksOf(q).filter(x => cur.after.includes(x.n) && x.summary)
    const before = earlier.map(x => cutText(`${x.n}. ${x.title}: ${x.summary}`, Math.floor(BEFORE_MAX / earlier.length)))
    const afterQuests = q.replanned ? undefined : (q.waited ?? []).filter(n => {
      const o = all("quest").find(x => x.project === q.project && x.n === n)
      return o && (o.state === "delivered" || !!o.pushed)
    })
    const had = wordsTotal(q)
    const isRepair = cur.role === "repair"
    const addedWords = isRepair ? unheard(q, { heard: cur.wordsAt }) : undefined
    // Interrupted threads remain visible. Give this verified retry a stable
    // identity so the ordinary same-title ambiguity rules still apply.
    const recovery = cur.providerRecovery
    const retry = recovery?.attempts ? `Retry ${recovery.attempts}`
      : recovery?.saved && cur.tries ? `Resume ${cur.tries}` : undefined
    const title = t3.titles.party(q, retry ? { ...cur, title: `${retry} · ${cur.title}` } : cur)
    const r = await agent(p, cur.merge ? "leader" : "party", q.id, { onIntent: id => { token = id }, title, base, branch, had, fields, media: q.media, task: cur, model: choice.model, n: cur.n, noteText: (q.words ?? []).join("\n"), forceWords: !!cur.soundFailed,
      ...(cur.parked && { prepare: pickup }),
      ...(cur.role === "scout" && { extra: s => bringHistory(s, q) }),
      message: (files, history) => stood(cur, isRepair
        ? prompts.repair(p, q, cur, { base, branch, questBranch: B, parked, conflict, added: addedWords?.length ? addedWords : undefined, mediaFiles: files || undefined, merge: cur.merge ? { other: cur.merge.other, ours: questLine(q) } : undefined, tasks: tasksOf(q), needsProof: cur.needsProof })
        : q.small
          ? prompts.small(p, q, cur, { base, branch, questBranch: B, parked, conflict, before, known: known(p, q), files })
          : prompts.party(p, q, cur, { base, branch, questBranch: B, parked, conflict, afterQuests: afterQuests?.length ? afterQuests : undefined, before, known: known(p, q), files, needsProof: cur.needsProof, siblings: campaignSiblings(q), history })) })
    return adopt(cur, r, had, fields)
  }
  if (t.state !== "running") return
  // Written and pushed: it goes on the quest's branch.
  if (t.run?.ended && (t.commit || t.proofTarget)) return joinPart(p, q, t, B)
  // Phase 2: builder/party is running.
  if (!t.run || t.run.ended) return void save("task", { ...t, state: "waiting" })
  const att = await attend(p, { who: "task", questId: q.id, taskId: id })
  if (att.handled) return
  const { run: r, look: l } = att
  const current = () => {
    const now = taskForQuest(questId, id) as KeptTask | undefined, nq = fresh(q), s = nq?.state
    if (get("project", q.project)?.archived || !now || now.state !== "running" || !unchanged(now.run, r) || sending.has(r.thread) || (s !== "working" && s !== "paused")) return undefined
    if (nq && unheard(nq, effectiveHeard(now, now.run!)).length > 0 &&
        !((l.state === "busy" || l.state === "failed" || limitHit(l, limitModelOf(r))) && canCarryWords(nq, now, r))) return undefined
    return now
  }
  let now = current()
  if (!now) return
  const signal = l.provider && l.provider.at >= r.started && l.provider.runCount > (r.seenCount ?? 0) ? l.provider : undefined
  const old = now.providerRecovery
  const latest = fresh(q)!
  if (l.state === "busy" && signal?.kind === "progress" && signal.runCount === (r.seenCount ?? 0) + 1) {
    progress(p, latest, now)
    return
  }
  const completed = l.state === "done" && typeof t3.answer<{ done?: unknown }>(l.text)?.done === "boolean"
  // Date the report at the provider event, never at our poll. Neither
  // silence nor a retry deadline is evidence of restored quota.
  const endedAt = Date.parse(l.updatedAt ?? "")
  if (completed && endedAt >= r.started) recordPartyQuota(p.id, r.model, false, endedAt)
  else if (signal?.kind === "quota" && !completed)
    recordPartyQuota(p.id, r.model, true, signal.at, signal.retryAt)
  else if (l.state === "failed" && l.providerLimited && endedAt >= r.started)
    recordPartyQuota(p.id, r.model, true, endedAt)
  const deadline = old?.retryAt ?? (old?.phase === "waiting" ? old.providerRetryAt : undefined)
  if (!completed && old && deadline && deadline > Date.now() &&
      !(old.rolling && (signal?.kind === "stalled" || signal?.kind === "quota")) &&
      !(signal?.kind === "quota" && !signal.repeats && (signal.retryAt ?? 0) > deadline))
    return wait(latest, old.why, id)
  if (!completed && signal?.kind === "stalled") return tooSlow(latest, now, r, signal)
  if (!completed && old && (old.phase !== "waiting" || old.stop)) {
    await recoverProvider(p, latest, now, old.why, undefined, l.state === "done" && limitHit(l, limitModelOf(r)) ? l : undefined, l.state === "busy" ? l.text : undefined)
    return
  }
  if (!completed && signal?.kind === "quota" && (l.state === "busy" || (signal.retryAt ?? 0) > Date.now()))
    return quotaWait(p, latest, now, providerWait(signal).why, signal.retryAt, !!signal.repeats, signal)
  if (l.state === "busy") {
    if (old?.why) wait(latest, old.why, id)
    return
  }
  let done = over(r, l.link)
  const failure = completed ? undefined : old?.retryAt && limitHit(l, limitModelOf(r))
    ? { cause: "limit", why: old.why } : recordModelFailure(limitModelOf(r), l)
  if (failure || l.lost || l.gone || l.state === "unknown") {
    const why = signal?.reason || failure?.why || l.why || "Waiting for the original worker."
    const reset = failure?.cause === "limit" && !old?.retryAt ? resetAt(limitSaid(l)) : undefined
    if (reset && reset > Date.now()) return quotaWait(p, latest, now, why, reset)
    const quota = failure?.cause === "limit" && l.state === "done" ? l : undefined
    await recoverProvider(p, latest, now, why, undefined, quota, failure?.cause === "limit" ? undefined : l.text)
    return
  }
  if (completed && latest.state === "working") now = progress(p, latest, now)
  let saidNo = false
  /** Merit failure: counts towards TASK_TRIES. Cause "answer" parks unfinished work; "fault" starts fresh. */
  const again = async (why: string, cause: FailCause) => {
    let cur: KeptTask | undefined = now
    let parked: KeptTask["parked"]
    if (cause === "answer") {
      const s = serverOf(r)
      if (s?.load?.online && (!s.rented || s.rented.state === "awake")) {
        const res = await waitUpTo(
          t3.park(s, r).catch((e): { ok: false; why: string } => ({ ok: false, why: message(e) })),
          60_000,
        ) ?? { ok: false as const, why: "Parking took too long." }
        if (!res.ok && res.why) why = `${why} (Not parked: ${res.why})`
      }
      cur = current()
      if (!cur) return
      parked = { thread: r.thread, branch: r.branch }
    }
    let failedRepair: KeptTask["failedRepair"], repairEvidence: KeptTask["repairEvidence"]
    let canSettle: (() => boolean) | undefined
    const capture = saidNo && cur.together && cur.tested && cur.role === "repair" && cur.tries === 1 &&
      (serverOf(r)?.rented || cur.repairEvidence)
    if (capture) {
      const outcome = await captureOutcome(p, fresh(q)!, cur, done, l, why, current)
      if (!outcome?.current()) return
      canSettle = outcome.canSettle
      cur = outcome.task
      done = outcome.run
      failedRepair = outcome.failedRepair
      repairEvidence = outcome.repairEvidence
    }
    taskWaits.delete(id)
    const tried = [...(cur.tried ?? []), clean(why, 10_000)]
    // Whoever wrote it says that the plan's own command is wrong: only a new plan can change that, so no second try is lost.
    const state = cur.tries < TASK_TRIES && !(cur.together && cur.tested && saidNo) ? "waiting" : "stuck"
    const soundFailed = cur.soundFailed || !!done.went?.some(w => w.way === "sound")
    const terminal = save("task", { ...cur, run: done, failedRepair, repairEvidence, why, tried, state, ...(soundFailed && { soundFailed: true }), parked, retryRun: undefined, retryProof: undefined, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined } as KeptTask)
    record(q, { what: "again", n: cur.n, server: done.server, model: done.model, cause, why })
    if (capture) {
      const recorded = fresh(q)
      const fault = recorded?.events?.at(-1)
      if (!recorded || fault?.what !== "again" || fault.n !== cur.n || fault.cause !== "fault" ||
          !await confirmRepairWrites(15_000) || !canSettle?.() || get("task", id) !== terminal || fresh(q) !== recorded) return
    }
    void settle(done)
    if (cause === "answer" || cause === "server") maybeOpenTwiceCase(q.id, { step: "task", n: cur.n, run: done })
    if (state === "waiting") wakeAfterRetry(id, () => {
      const latest = fresh(q), task = taskForQuest(q.id, id) as KeptTask | undefined
      return !!latest && !!task && task.run?.thread === done.thread && !task.workerStart &&
        (task.providerRecovery?.retryAt ?? 0) <= Date.now() && eligibleBuilder(latest, task)
    })
  }
  const a = l.state === "done" ? t3.answer<{ done?: unknown; small?: unknown; result?: unknown; summary?: unknown; suggests?: unknown; proof?: unknown; shots?: unknown; test?: unknown; commands?: unknown; needs_main?: unknown }>(l.text) : undefined
  if (l.state === "failed" && isFlash(r.model) && flashImageFailure(l))
    return await again("Flash could not read an image returned by a tool. This task needs a worker that can inspect images.", "answer")
  if (!a || typeof a.done !== "boolean") return await again(l.why ?? "It ended without a result.", "answer")
  const rawSummary = clean(a.summary, 2_000)
  const full = now.role === "scout" ? clean(a.summary, REPORT_MAX + 1) : ""
  const summary = now.role !== "scout" ? clean(a.summary, 300) : full.length > REPORT_MAX ? `${full.slice(0, REPORT_MAX - REPORT_CUT.length)}${REPORT_CUT}` : full
  const result = clean(a.result, 200) || undefined
  const nqSmall = fresh(q)
  if (nqSmall?.small && a.small === false) {
    void settle(done)
    return void leaveLane(nqSmall, rawSummary || "The builder found this is not a small change.", r.branch)
  }
  if (oversizedProofAnswer(a.proof, now.tested ? a.commands : undefined)) return await again(proofCommandLimit, "answer")
  // A repair can have no planned commands of its own. Dropping a malformed
  // entry would send the same missing evidence straight back to the Angel.
  const agentProve = readProve(a.proof)
  if (a.done && now.role !== "scout" && a.proof != null && (!Array.isArray(a.proof) || agentProve.length !== a.proof.length)) {
    const nq = fresh(q)
    if (!nq) return
    return failTaskProof(p, nq, { ...now, run: done }, B,
      'Return "proof" as an array of up to six objects, each with exactly one of "run", "picture" or "page". Put every command in its own "run" field and resend the complete list.')
  }
  // A command of the plan was wrong itself, and here is the right one: no new plan for that.
  const fixes = now.tested ? readCommandFixes(a.commands, (fresh(q)?.proofs ?? []).flatMap(pr => pr.state === "bad" && pr.what.run ? [pr.what] : [])) : []
  if (fixes.length) { rightCommands(q, fixes); Object.assign(now, withCommands(now, fixes)) }
  saidNo = a.done !== true && !fixes.length
  // Not a failed try: it cannot go on without newer work, so it gets that and goes on.
  const need = saidNo && now.role !== "scout" && !now.gotMain ? clean(a.needs_main, 300) : ""
  if (need) return takeMain(p, q, { ...now, run: done }, need)
  if (saidNo) return await again(rawSummary || "It said that it is not done.", "fault")
  if (now.role === "scout") {
    if (!summary) return await again("The scout reported nothing.", "answer")
    void settle(done)
    taskWaits.delete(id)
    save("task", { ...now, state: "done", run: done, summary, result, suggests: suggestions(a.suggests), why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
    updateQuestWait(p, q, { what: "done", n: now.n, server: done.server })
    rerunQuestIfBusy(q.id)
    return
  }
  const righted = now.tested ? clean(a.test, 600) : ""
  if (righted) { const nq = fresh(q); if (nq) save("quest", { ...nq, testsRighted: [...(nq.testsRighted ?? []), righted].slice(-10) } as Kept) }
  if (agentProve.some(e => !!e.run && changesHome(e.run))) {
    const nq = fresh(q)
    if (!nq) return
    return failTaskProof(
      p,
      nq,
      { ...now, run: done },
      B,
      "A proof command must not change HOME (then mise does not find bun).",
    )
  }
  if (now.needsProof && !(now.prove?.length) && !hasRequiredTaskProof(agentProve)) {
    const nq = fresh(q)
    if (!nq) return
    return failTaskProof(
      p,
      nq,
      { ...now, run: done },
      B,
      "This task needs proof: add at least one proof entry with a command and before: true (fails on the old code), or a why with a picture or page.",
    )
  }
  const res = await partRefs(p, B, r.branch ?? "", now.repo)
  // Written into while git resolved the branch: its next answer counts.
  if (!current()) return
  if (!res.ready) return wait(fresh(q), gitWait(res.err), id)
  const { commit, base, qhead } = res
  if (!commit && now.role !== "tester" && !fixes.length) return again(`The branch ${r.branch ?? ""} was not pushed.`, "fault")
  const shots = readShots(a.shots)
  if (commit && fresh(q)?.small) {
    const small = await readSmallResult(p, commit).catch(e => { console.warn("Small change not read early:", message(e)); return undefined })
    const quest = fresh(q)
    if (!current() || !quest) return
    if (small && "leave" in small && quest.small) {
      void settle(done)
      return void leaveLane(quest, small.leave, r.branch)
    }
    // A repair belongs to the same change, which already asks for its picture.
    if (small && "prove" in small && now.role !== "repair") agentProve.push(...small.prove.filter(w => !agentProve.some(e => e.picture)))
  }
  const wants = mergeProve(now.prove, agentProve)
  if (!commit) {
    if (!wants.length || !qhead) {
      if (shots?.length) await takeShots(q, p, { ...now, run: done, shots })
      const after = current()
      if (!after) return
      void settle(done)
      taskWaits.delete(id)
      save("task", { ...after, state: "done", run: done, summary, result, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
      updateQuestWait(p, q, { what: "done", n: after.n, server: done.server })
      rerunQuestIfBusy(q.id)
      return
    }
    const stored = save("task", {
      ...now, run: done, commit: undefined, base: undefined, proofTarget: qhead, summary, result,
      agentProve: agentProve.length ? agentProve : undefined, proofs: undefined, proved: undefined,
      shots, check: undefined, checked: undefined, notes: undefined, checkTries: 0, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined,
    } as KeptTask) as KeptTask
    if (fresh(q)?.state === "working") return joinPart(p, fresh(q)!, stored, B)
    return
  }
  const stored = save("task", {
    ...now, run: done, commit, base, proofTarget: undefined, summary, result,
    agentProve: agentProve.length ? agentProve : undefined, proofs: undefined, proved: undefined,
    shots, check: undefined, checked: undefined, notes: undefined, checkTries: 0, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") return joinPart(p, fresh(q)!, stored, B)
}
