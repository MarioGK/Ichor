/**
 * Applying the God's decisions for non-stuck wake cases (slow steps and stopped-twice agents).
 */
import { alike } from "../leaders.ts"
import { allow } from "../models.ts"
import { act, clean, post, resetTaskForRetry, tasksOf, type Kept, type KeptTask } from "../quests.ts"
import { hide } from "../secret.ts"
import { endedStepKey, type EndedStep } from "../slow.ts"
import { all, save } from "../store.ts"
import { ichorWorkspace } from "../suggest.ts"
import type { Message, Project, Quest, QuestHelp, QuestHelpCase, QuestHelpPending, Tier } from "../types.ts"
import { bumpExactReason, caseReasonKey, isCaseStillActive, twiceResetMark } from "./reasons.ts"
import {
  buildIchorGoal,
  clearedCaseHelp,
  closeWakeNote,
  cutWord,
  FIX_LINE_MAX,
  formatTwoLines,
  hasTwiceStepMovedOn,
  oneLine,
  saveFixChat,
  stepSubject,
  stepTier,
  urgentTitle,
  withGoOn,
  type RawFix,
} from "./shared.ts"
import { executeTwiceSmaller } from "./slow.ts"
import { dropQuestCase } from "./tick.ts"

export function applySlowCaseAnswer(
  p: Project,
  q: Kept,
  m: Message,
  hCase: QuestHelpCase,
  fix: RawFix,
  replyRaw: string,
): { ok: true } | { ok: false; why: string } {
  if (q.help?.pending || !isCaseStillActive(q, hCase)) {
    closeWakeNote(m.id, q.id, "dropped", "The step already moved on")
    if (!q.help?.pending) dropQuestCase(q, "The step already moved on")
    return { ok: true }
  }

  const action = typeof fix.do === "string" ? fix.do.trim() : ""
  if (action === "smaller") {
    return { ok: false, why: 'Action "smaller" is not possible for a slow step.' }
  }
  if (!["repair", "model", "wait", "ichor", "ask"].includes(action)) {
    return { ok: false, why: `Unknown fix action "${action}".` }
  }
  if (q.help!.mustAsk && action !== "ask") {
    return { ok: false, why: 'Restart limit reached; only "ask" is allowed.' }
  }
  if (hCase.step === "prepare" && (action === "repair" || action === "model")) {
    return { ok: false, why: 'Prepare has no agent; only "wait", "ichor" or "ask" is allowed.' }
  }

  const fixText = hide(clean(fix.text, 10_000))
  const wakeN = m.wake!.n

  // 1. wait: nothing changes; ONE line in owner's chat (<=200 chars); after/minutes ignored; does not count as a try.
  if (action === "wait") {
    const firstLine = hide(replyRaw).split(/\r?\n/).map(oneLine).find(Boolean)
    const fallback = `Quest ${q.n}: ${stepSubject(q, hCase)} takes long, waiting for it to finish.`
    const chat = cutWord(firstLine || fallback, FIX_LINE_MAX)
    saveFixChat(p, q, wakeN, chat, false)
    const base = clearedCaseHelp(q.help)!
    const tried = [...(base.tried ?? []), { n: wakeN, do: "wait", text: chat, at: Date.now() }].slice(-12)
    const goOn = withGoOn(q, hCase)
    save("quest", { ...q, ...(goOn && { goOn }), help: { ...base, tried } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 2. ask: quest 51's question; working agent goes on meanwhile.
  if (action === "ask") {
    const qText = fixText || oneLine(hide(replyRaw))
    if (!qText) return { ok: false, why: 'Action "ask" needs a question in fix.text.' }
    const question = cutWord(hide(qText), 160)
    const cleanReply = hide(replyRaw).trim()
    const firstReplyLine = cleanReply.split(/\r?\n/).map(oneLine).find(Boolean)
    const fallback1 = `Quest ${q.n} needs your decision.`
    const rawChat = cleanReply.includes("?") ? cleanReply : `${firstReplyLine || fallback1}\n${question}`
    const chat = formatTwoLines(rawChat, fallback1, question, { questN: q.n, ensureQuest: true })
    saveFixChat(p, q, wakeN, chat, true)
    const nextHelp: QuestHelp = {
      ...q.help!,
      state: "asked",
      question,
      case: hCase,
      pending: undefined,
      blocked: undefined,
      after: undefined,
      afterId: undefined,
      forIchor: undefined,
      until: undefined,
      then: undefined,
    }
    save("quest", { ...q, help: nextHelp })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 3. ichor: quest 51's urgent quest once; this quest does NOT wait for it and goes on.
  if (action === "ichor") {
    if (q.fault) {
      return { ok: false, why: 'This quest is already an Ichor fault quest and may not choose "ichor".' }
    }
    const target = ichorWorkspace()
    if (!target) {
      return { ok: false, why: 'No Ichor workspace is configured for "ichor".' }
    }
    if (!fixText) return { ok: false, why: 'Action "ichor" needs what was seen in fix.text.' }

    const title = urgentTitle(q, fixText)
    const existing = all("quest").find(o =>
      o.project === target.id
      && o.state !== "delivered"
      && o.state !== "stopped"
      && !!o.fault
      && (o.fault === q.id || alike(o.title, title)),
    )
    let urgent: Quest
    if (existing) {
      urgent = existing
    } else {
      const goal = buildIchorGoal(p, q, undefined, fixText, hCase)
      urgent = post(target, {
        title,
        goal,
        words: [fixText],
        ...(target.id !== p.id && { by: p.id }),
        fault: q.id,
      })
      act(urgent, "anyway")
    }
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n} hit a fault of Ichor itself.`,
      `Opened urgent quest ${urgent.n} in ${target.name}; quest ${q.n} goes on.`,
    )
    saveFixChat(p, q, wakeN, chat, false)
    const base = clearedCaseHelp(q.help)!
    const tried = [...(base.tried ?? []), { n: wakeN, do: "ichor", text: cutWord(`quest ${urgent.n}: ${fixText}`, 200), at: Date.now() }].slice(-12)
    const goOn = withGoOn(q, hCase)
    save("quest", { ...q, ...(goOn && { goOn }), help: { ...base, tried } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 4. repair or model: store decision in help.pending synchronously; tick carries it out after re-checking readLife().
  if (action === "repair") {
    if (!fixText) return { ok: false, why: 'Action "repair" needs instructions in fix.text.' }
    const pending: QuestHelpPending = {
      n: wakeN,
      do: "repair",
      text: fixText,
      reply: hide(replyRaw).trim().slice(0, 1_000),
    }
    save("quest", { ...q, help: { ...q.help!, pending, blocked: undefined } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  if (action === "model") {
    const tier = stepTier(q, hCase)
    if (!tier) return { ok: false, why: 'This step has no model to switch.' }
    const rawTier = typeof fix.tier === "string" ? fix.tier.trim() : ""
    if (rawTier && rawTier !== tier) {
      return { ok: false, why: `Tier "${rawTier}" does not match this step's tier "${tier}".` }
    }
    const rawModel = typeof fix.model === "string" ? hide(fix.model.trim()).slice(0, 120) : ""
    const chosen = allow(p, tier, rawModel)
    if (!chosen) {
      return { ok: false, why: `Model "${rawModel}" is not allowed for tier "${tier}".` }
    }
    const pending: QuestHelpPending = {
      n: wakeN,
      do: "model",
      text: fixText,
      tier,
      model: chosen,
      reply: hide(replyRaw).trim().slice(0, 1_000),
    }
    save("quest", { ...q, help: { ...q.help!, pending, blocked: undefined } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  return { ok: false, why: "Unhandled fix action." }
}

export function applyTwiceCaseAnswer(
  p: Project,
  q: Kept,
  m: Message,
  hCase: QuestHelpCase,
  fix: RawFix,
  replyRaw: string,
): { ok: true } | { ok: false; why: string } {
  if (q.help?.pending || hasTwiceStepMovedOn(q, hCase)) {
    closeWakeNote(m.id, q.id, "dropped", "The step already moved on")
    if (!q.help?.pending) dropQuestCase(q, "The step already moved on")
    return { ok: true }
  }

  const action = typeof fix.do === "string" ? fix.do.trim() : ""
  if (!["repair", "smaller", "model", "wait", "ichor", "ask"].includes(action)) {
    return { ok: false, why: `Unknown fix action "${action}".` }
  }
  if (q.help!.mustAsk && action !== "ask") {
    return { ok: false, why: 'Restart limit reached; only "ask" is allowed.' }
  }
  if (action === "smaller" && hCase.step !== "task") {
    return { ok: false, why: 'Action "smaller" is only possible for a task.' }
  }

  const fixText = hide(clean(fix.text, 10_000))
  const wakeN = m.wake!.n

  // 1. wait: nothing changes, the held step goes on as the engine would do it today, one line in the chat.
  if (action === "wait") {
    const firstLine = hide(replyRaw).split(/\r?\n/).map(oneLine).find(Boolean)
    const fallback = `Quest ${q.n}: ${stepSubject(q, hCase)} stopped twice, letting it go on as usual.`
    const chat = cutWord(firstLine || fallback, FIX_LINE_MAX)
    saveFixChat(p, q, wakeN, chat, false)
    const base = clearedCaseHelp(q.help)!
    const tried = [...(base.tried ?? []), { n: wakeN, do: "wait", text: chat, at: Date.now() }].slice(-12)
    save("quest", { ...q, help: { ...base, tried } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 2. ask: question stays open and step stays held until the owner's answer reaches add().
  if (action === "ask") {
    const qText = fixText || oneLine(hide(replyRaw))
    if (!qText) return { ok: false, why: 'Action "ask" needs a question in fix.text.' }
    const question = cutWord(hide(qText), 160)
    const cleanReply = hide(replyRaw).trim()
    const firstReplyLine = cleanReply.split(/\r?\n/).map(oneLine).find(Boolean)
    const fallback1 = `Quest ${q.n} needs your decision.`
    const rawChat = cleanReply.includes("?") ? cleanReply : `${firstReplyLine || fallback1}\n${question}`
    const chat = formatTwoLines(rawChat, fallback1, question, { questN: q.n, ensureQuest: true })
    saveFixChat(p, q, wakeN, chat, true)
    const nextHelp: QuestHelp = {
      ...q.help!,
      state: "asked",
      question,
      case: hCase,
      pending: undefined,
      blocked: undefined,
      after: undefined,
      afterId: undefined,
      forIchor: undefined,
      until: undefined,
      then: undefined,
    }
    save("quest", { ...q, help: nextHelp })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 3. ichor: urgent quest once; the held step goes on.
  if (action === "ichor") {
    if (q.fault) {
      return { ok: false, why: 'This quest is already an Ichor fault quest and may not choose "ichor".' }
    }
    const target = ichorWorkspace()
    if (!target) {
      return { ok: false, why: 'No Ichor workspace is configured for "ichor".' }
    }
    if (!fixText) return { ok: false, why: 'Action "ichor" needs what was seen in fix.text.' }

    const title = urgentTitle(q, fixText)
    const existing = all("quest").find(o =>
      o.project === target.id
      && o.state !== "delivered"
      && o.state !== "stopped"
      && !!o.fault
      && (o.fault === q.id || alike(o.title, title)),
    )
    let urgent: Quest
    if (existing) {
      urgent = existing
    } else {
      const goal = buildIchorGoal(p, q, undefined, fixText, hCase)
      urgent = post(target, {
        title,
        goal,
        words: [fixText],
        ...(target.id !== p.id && { by: p.id }),
        fault: q.id,
      })
      act(urgent, "anyway")
    }
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n} hit a fault of Ichor itself.`,
      `Opened urgent quest ${urgent.n} in ${target.name}; quest ${q.n} goes on.`,
    )
    saveFixChat(p, q, wakeN, chat, false)
    const base = clearedCaseHelp(q.help)!
    const tried = [...(base.tried ?? []), { n: wakeN, do: "ichor", text: cutWord(`quest ${urgent.n}: ${fixText}`, 200), at: Date.now() }].slice(-12)
    save("quest", { ...q, help: { ...base, tried } })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 4. smaller: only for a task, quest 51's way, once no other task of the quest runs; until then stored and held.
  if (action === "smaller") {
    if (!fixText) return { ok: false, why: 'Action "smaller" needs guidance in fix.text.' }
    const pending: QuestHelpPending = {
      n: wakeN,
      do: "smaller",
      text: fixText,
      reply: hide(replyRaw).trim().slice(0, 1_000),
    }
    save("quest", { ...q, help: { ...q.help!, pending, blocked: undefined } })
    closeWakeNote(m.id, q.id, "answer")
    executeTwiceSmaller(q.id)
    return { ok: true }
  }

  // 5. repair or model: restart the held step immediately and reset its streak without 'resumed'.
  let tier: Tier | undefined
  let chosen: string | undefined
  if (action === "repair") {
    if (!fixText) return { ok: false, why: 'Action "repair" needs instructions in fix.text.' }
  } else if (action === "model") {
    tier = stepTier(q, hCase)
    if (!tier) return { ok: false, why: "This step has no model to switch." }
    const rawTier = typeof fix.tier === "string" ? fix.tier.trim() : ""
    if (rawTier && rawTier !== tier) {
      return { ok: false, why: `Tier "${rawTier}" does not match this step's tier "${tier}".` }
    }
    const rawModel = typeof fix.model === "string" ? hide(fix.model.trim()).slice(0, 120) : ""
    chosen = allow(p, tier, rawModel)
    if (!chosen) {
      return { ok: false, why: `Model "${rawModel}" is not allowed for tier "${tier}".` }
    }
  } else {
    return { ok: false, why: "Unhandled fix action." }
  }

  const rKey = caseReasonKey(hCase)
  const logText = chosen ? `${tier}=${chosen}${fixText ? `: ${fixText}` : ""}` : fixText
  const base = clearedCaseHelp(q.help)!
  const nextHelp: QuestHelp = {
    ...base,
    reasons: bumpExactReason(base.reasons, rKey),
    total: base.total + 1,
    tried: [...(base.tried ?? []), { n: wakeN, do: action, ...(logText && { text: cutWord(logText, 200) }), at: Date.now() }].slice(-12),
  }
  const step = hCase.step as EndedStep
  const nextReset = {
    ...q.twiceReset,
    [endedStepKey(step, hCase.n)]: twiceResetMark(q, step, hCase.n, hCase.since),
  }

  if (step === "task") {
    const t = hCase.n !== undefined ? tasksOf(q).find(x => x.n === hCase.n) as KeptTask | undefined : undefined
    if (!t || (t.state !== "stuck" && t.state !== "waiting")) {
      closeWakeNote(m.id, q.id, "dropped", "The step already moved on")
      dropQuestCase(q, "The step already moved on")
      return { ok: true }
    }
    resetTaskForRetry(t, {
      parkWork: true,
      repairText: fixText || undefined,
      model: chosen && tier === "party" ? chosen : undefined,
    })
    save("quest", { ...q, help: nextHelp, twiceReset: nextReset })
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n}: ${cutWord(t.title, 80)} stopped twice without a result.`,
      chosen ? `Restarting with ${chosen} from its saved work.` : "Restarting from its saved work.",
    )
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  if (step === "leader") {
    const nextInstead = chosen && tier === "leader" ? { ...q.instead, leader: chosen } : q.instead
    const nextGodNote = fixText
      ? { step: "plan" as const, text: fixText }
      : (q.godNote?.step === "plan" ? undefined : q.godNote)
    save("quest", {
      ...q,
      leader: undefined,
      tries: 0,
      ...(nextInstead && { instead: nextInstead }),
      godNote: nextGodNote,
      help: nextHelp,
      twiceReset: nextReset,
    })
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n}: planning stopped twice without a result.`,
      chosen ? `Restarting planning with ${chosen}.` : "Restarting planning now.",
    )
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  if (step === "judge") {
    const nextPlan = chosen && tier === "judge" && q.plan ? { ...q.plan, judge: chosen } : q.plan
    const nextInstead = chosen && (tier === "judge" || tier === "helper")
      ? { ...q.instead, [tier]: chosen }
      : q.instead
    const nextShort = q.short ? { ...q.short, tries: 0 } : undefined
    const nextGodNote = fixText
      ? { step: "judge" as const, text: fixText }
      : (q.godNote?.step === "judge" ? undefined : q.godNote)
    save("quest", {
      ...q,
      judge: undefined,
      tries: 0,
      ...(nextShort && { short: nextShort }),
      ...(nextPlan && { plan: nextPlan }),
      ...(nextInstead && { instead: nextInstead }),
      godNote: nextGodNote,
      help: nextHelp,
      twiceReset: nextReset,
    })
    const who = q.short ? "the short check" : "the Angel"
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n}: ${who} stopped twice without a result.`,
      chosen ? `Restarting ${who} with ${chosen}.` : `Restarting ${who} now.`,
    )
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  if (step === "check") {
    const t = hCase.n !== undefined ? tasksOf(q).find(x => x.n === hCase.n) as KeptTask | undefined : undefined
    if (!t || t.state !== "running" || !t.commit || !!t.checked || (t.check && !t.check.ended)) {
      closeWakeNote(m.id, q.id, "dropped", "The step already moved on")
      dropQuestCase(q, "The step already moved on")
      return { ok: true }
    }
    save("task", { ...t, check: undefined, checkTries: 0 } as KeptTask)
    const nextInstead = chosen && tier === "helper" ? { ...q.instead, helper: chosen } : q.instead
    const nextGodNote = fixText
      ? { step: "check" as const, n: t.n, text: fixText }
      : (q.godNote?.step === "check" && q.godNote.n === t.n ? undefined : q.godNote)
    save("quest", {
      ...q,
      ...(nextInstead && { instead: nextInstead }),
      godNote: nextGodNote,
      help: nextHelp,
      twiceReset: nextReset,
    })
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n}: checking ${cutWord(t.title, 70)} stopped twice without a result.`,
      chosen ? `Restarting the check with ${chosen}.` : "Restarting the check now.",
    )
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  return { ok: false, why: "Unhandled step." }
}
