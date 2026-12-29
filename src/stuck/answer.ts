/**
 * Entry point for executing the God's decision on a wake note.
 */
import { checkRepairQuestion } from "./check-repair.ts"
import { technicalRecovery } from "./technical.ts"
import { tasksOf } from "../engine/kept.ts"
import { isFlash } from "../model-sets.ts"
import { allow } from "../models.ts"
import { clean, reopenQuest, type Kept } from "../quests.ts"
import { finishRepair, repairExhausted, reserveRepair } from "../repair-ledger.ts"
import { hide } from "../secret.ts"
import { inferStuckCause } from "../status.ts"
import { all, automationPaused, get, manualOnly, save } from "../store.ts"
import type { Message, Project, QuestHelp } from "../types.ts"
import { checkWaitChain } from "../wait-chain.ts"
import { applySlowCaseAnswer, applyTwiceCaseAnswer } from "./answer-cases.ts"
import { escalateStuckRepair, repairBlocked, reviewStuckRepair } from "./repair.ts"
import { bumpExactReason, bumpReasons, isCaseStillActive, onQuestStuck, reasonKey, sameReason } from "./reasons.ts"
import {
  activeCaseOf,
  askIchorFault,
  closeWakeNote,
  cutWord,
  formatTwoLines,
  hasTwiceStepMovedOn,
  investigatedRepair,
  oneLine,
  ownsWake,
  plainCause,
  repairScope,
  saveFixChat,
  storeWaitLookup,
  TOTAL_MAX_TRIES,
  WAIT_MAX_MINUTES,
  WAIT_MIN_MINUTES,
  type RawFix,
} from "./shared.ts"
import { dropQuestCase } from "./tick.ts"

/**
 * Applies the God's decision for a wake note. Reads ONLY `a.fix` and `a.reply`.
 * All mutations are synchronous and idempotent so a restart between answer and action never repeats anything.
 */
export function applyWakeAnswer(
  p: Project,
  m: Message,
  a: { fix?: unknown; reply?: unknown },
): { ok: true } | { ok: false; why: string } {
  if (!m.wake) return { ok: false, why: "Not a wake note." }
  if (automationPaused || manualOnly) return { ok: true }
  const q = get("quest", m.wake.quest) as Kept | undefined
  if (!q || !ownsWake(p.id, m, q)) return { ok: true }
  if (!q.help || q.help.n !== m.wake.n || q.help.state !== "looking") {
    closeWakeNote(m.id, m.wake.quest, "dropped", "Quest no longer needs this wake")
    return { ok: true }
  }

  const hCase = activeCaseOf(q)
  if (q.state !== "stuck" && !hCase) {
    closeWakeNote(m.id, m.wake.quest, "dropped", "Quest is no longer stuck or wake expired")
    if (q.help.blocked) save("quest", { ...q, help: { ...q.help, blocked: undefined } })
    return { ok: true }
  }
  if (hCase && (q.help.pending || !isCaseStillActive(q, hCase) || (hCase.what === "twice" && hasTwiceStepMovedOn(q, hCase)))) {
    closeWakeNote(m.id, q.id, "dropped", "The step already moved on")
    if (!q.help.pending) dropQuestCase(q, "The step already moved on")
    return { ok: true }
  }

  const raw = a.fix
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, why: 'Answer is missing a usable "fix" object.' }
  }
  const fix = raw as RawFix
  const replyRaw = typeof a.reply === "string" ? a.reply : ""

  const question = typeof fix.text === "string" ? fix.text.trim() : ""
  const sameQuestion = !question || !replyRaw.trim() || question === replyRaw.trim()
  const checkAsk = q.left && fix.do === "ask" && Object.keys(fix).every(k => k === "do" || k === "text")
    && checkRepairQuestion(q, question || replyRaw) && (sameQuestion || checkRepairQuestion(q, replyRaw))
  if (fix.do === "ask" && (q.left ? checkAsk : sameQuestion)
    && technicalRecovery(q, question || replyRaw)) return { ok: true }

  if (hCase) {
    return hCase.what === "twice"
      ? applyTwiceCaseAnswer(p, q, m, hCase, fix, replyRaw)
      : applySlowCaseAnswer(p, q, m, hCase, fix, replyRaw)
  }

  const action = typeof fix.do === "string" ? fix.do.trim() : ""
  if (!["repair", "smaller", "model", "wait", "ichor", "ask"].includes(action)) {
    return { ok: false, why: `Unknown fix action "${action}".` }
  }
  const fixText = hide(clean(fix.text, 10_000))
  const wakeN = m.wake.n
  if (action === "ichor") return askIchorFault(p, q, wakeN, m.id, fixText)
  // A disallowed model has its own owner question, even for a routine failure.
  const tier = fix.tier === "party" || fix.tier === "judge" ? fix.tier : undefined
  const rawModel = typeof fix.model === "string" ? hide(fix.model.trim()).slice(0, 120) : ""
  const project = get("project", p.id)!
  const chosen = tier ? allow(project, tier, rawModel) : undefined
  const protectedModel = action === "model" && (!chosen || (tier === "judge" && !isFlash(chosen)))
  const diagnosis = investigatedRepair(q)
  if (!protectedModel && action !== "ask" && diagnosis && repairExhausted(q, diagnosis)) {
    escalateStuckRepair(q, diagnosis)
    return get("quest", q.id)?.help?.state === "asked"
      ? { ok: true }
      : { ok: false, why: "Repair exhausted while another decision is pending." }
  }
  if (!protectedModel && (q.help.mustAsk || onQuestStuck(q, inferStuckCause(q)).mustAsk) && action !== "ask") {
    return { ok: false, why: 'Repair limit reached; only "ask" is allowed.' }
  }

  const cause = inferStuckCause(q)
  const key = reasonKey(q, cause)

  const recordTry = (kind: string, text?: string): QuestHelp => {
    const help = q.help!
    const reasons = diagnosis ? bumpExactReason(help.reasons, diagnosis.key) : bumpReasons(help.reasons, key, cause)
    const triedKey = diagnosis?.key ?? reasons.find(r => sameReason(r.key, key, cause))?.key
    return {
      ...help,
      reasons,
      total: help.total + 1,
      mustAsk: undefined,
      blocked: undefined,
      after: undefined,
      afterId: undefined,
      forIchor: undefined,
      until: undefined,
      then: undefined,
      question: undefined,
      tried: [...(help.tried ?? []), { n: wakeN, do: kind, ...(text && { text: cutWord(text, 200) }), at: Date.now(), ...(triedKey !== undefined && { key: triedKey }) }].slice(-12),
    }
  }

  const askOwner = (questionText: string, chatFallback1: string) => {
    const question = cutWord(hide(questionText), 160)
    const cleanReply = hide(replyRaw).trim()
    const firstReplyLine = cleanReply.split(/\r?\n/).map(oneLine).find(Boolean)
    const rawChat = cleanReply.includes("?") ? cleanReply : `${firstReplyLine || chatFallback1}\n${question}`
    const chat = formatTwoLines(rawChat, chatFallback1, question, { questN: q.n, ensureQuest: true })
    // Save chat message before updating quest so push.ts emits exactly one notification.
    saveFixChat(p, q, wakeN, chat, true)
    const nextHelp: QuestHelp = {
      ...q.help!,
      state: "asked",
      // The short card and two-line mirror can omit part of a mixed request.
      ...(q.left && !checkAsk && { mustAsk: true }),
      question,
      blocked: undefined,
      after: undefined,
      afterId: undefined,
      forIchor: undefined,
      until: undefined,
      then: undefined,
    }
    save("quest", { ...q, help: nextHelp })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true as const }
  }

  // 1. ask
  if (action === "ask") {
    const qText = fixText || oneLine(hide(replyRaw))
    if (!qText) return { ok: false, why: 'Action "ask" needs a question in fix.text.' }
    if (sameQuestion && q.help.total < TOTAL_MAX_TRIES && reviewStuckRepair(q, qText)) {
      closeWakeNote(m.id, q.id, "answer")
      return { ok: true }
    }
    return askOwner(qText, `Quest ${q.n} needs your decision.`)
  }

  const investigation = q.help.tried?.find(t => t.n === wakeN && t.do === "investigate")
  if (!protectedModel && investigation && (!diagnosis ||
    investigation.key !== "investigate:" + new Bun.CryptoHasher("sha256").update(diagnosis.key).digest("hex"))) {
    return { ok: false, why: "The investigated failure changed. Ask for a fresh decision." }
  }
  if (diagnosis && !protectedModel && (action !== "repair" || fixText !== hide(diagnosis.action).trim()
    || !oneLine(replyRaw).includes(oneLine(diagnosis.evidence)))) {
    return { ok: false, why: 'The action must match the investigated repair. Otherwise use "ask".' }
  }

  // 2. repair
  if (action === "repair") {
    if (!fixText && !(q.pushed && q.commit)) {
      return { ok: false, why: 'Action "repair" needs instructions in fix.text.' }
    }
    if (diagnosis && (!canReopen(project, q, m) || !allowedRepairModels(project, q))) {
      return { ok: false, why: "The wake or selected model is no longer eligible." }
    }
    const token = `wake:${q.id}:${wakeN}`
    if (diagnosis && !reserveRepair(q, diagnosis, token)) {
      return { ok: false, why: "This repair could not be reserved." }
    }
    let outcome: "cancelled" | "uncertain" | "sent" = "cancelled"
    try {
      // Recheck the stored wake and its policy after acquiring the reservation.
      const current = get("quest", q.id) as Kept | undefined
      const latestProject = get("project", p.id)
      if (current !== q || !latestProject || !canReopen(latestProject, current, m)) {
        return { ok: false, why: "This wake is no longer eligible for a repair." }
      }
      if (diagnosis) {
        const d = investigatedRepair(current)
        if (!d || d.key !== diagnosis.key || d.cause !== diagnosis.cause || d.evidence !== diagnosis.evidence
          || d.action !== diagnosis.action || !allowedRepairModels(latestProject, current)) {
          return { ok: false, why: "The diagnosis or allowed models changed." }
        }
      }
      const nextHelp = recordTry("repair", fixText)
      outcome = "uncertain"
      reopenQuest(latestProject, current, {
        keepReplanned: true,
        parkStuck: true,
        repairText: diagnosis ? `System repair. No owner approval was given. ${repairScope}\n${fixText}` : fixText,
        cause,
        help: nextHelp,
      })
      outcome = "sent"
    } finally {
      if (diagnosis) finishRepair(q, diagnosis, token, outcome)
    }
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, "Starting a targeted repair now.")
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 3. smaller
  if (action === "smaller") {
    if (!fixText) return { ok: false, why: 'Action "smaller" needs guidance in fix.text.' }
    if (!canReopen(project, q, m)) return { ok: false, why: "The wake is no longer eligible." }
    const nextHelp = recordTry("smaller", fixText)
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, "Replanning the remaining work in a smaller cut.")
    reopenQuest(project, q, {
      keepReplanned: true,
      forSmaller: fixText,
      wholeQuest: true,
      help: nextHelp,
    })
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 4. model
  if (action === "model") {
    if (!tier || !chosen || protectedModel) {
      // Anything outside the allowed list is never done and becomes a question, since it can cost money.
      const whoLabel = tier === "judge" ? "the Angel" : "the party"
      const question = rawModel
        ? `Quest ${q.n}: allow model ${rawModel} for ${whoLabel}, or retry with the usual model? Yes or no.`
        : `Quest ${q.n}: switch the model for this stuck quest? Yes or no.`
      const chat = formatTwoLines(
        `Quest ${q.n}: ${rawModel || "that model"} is not in the allowed list.\n${question}`,
        `Quest ${q.n}: ${rawModel || "that model"} is not in the allowed list.`,
        question,
        { questN: q.n, ensureQuest: true },
      )
      saveFixChat(p, q, wakeN, chat, true)
      save("quest", {
        ...q,
        help: {
          ...q.help!,
          state: "asked",
          question: cutWord(question, 160),
          blocked: undefined,
          after: undefined,
          afterId: undefined,
          forIchor: undefined,
          until: undefined,
          then: undefined,
        },
      })
      closeWakeNote(m.id, q.id, "answer")
      return { ok: true }
    }
    if (!canReopen(project, q, m)) return { ok: false, why: "The wake is no longer eligible." }
    const nextHelp = recordTry("model", `${tier}=${chosen}${fixText ? `: ${fixText}` : ""}`)
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, "Retrying with the selected model unless it has reached its limit.")
    reopenQuest(project, q, {
      keepReplanned: true,
      parkStuck: true,
      repairText: fixText,
      cause,
      model: { tier, model: chosen },
      help: nextHelp,
    })
    saveFixChat(p, q, wakeN, chat, false)
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 5. wait
  if (action === "wait") {
    const rawAfter = typeof fix.after === "number" && Number.isInteger(fix.after) && fix.after > 0 ? fix.after : undefined
    const rawMinutes = typeof fix.minutes === "number" && Number.isFinite(fix.minutes) ? fix.minutes : undefined
    const matches = rawAfter === undefined ? [] : all("quest").filter(o => o.project === p.id && o.n === rawAfter)
    const other = matches.length === 1 ? matches[0] : undefined
    if (other && other.state !== "delivered" && other.state !== "stopped") {
      const walk = checkWaitChain(q, other, storeWaitLookup)
      if (!walk.ok) return { ok: false, why: walk.why }
      const nextHelp: QuestHelp = {
        ...recordTry("wait", `after quest ${other.n}${fixText ? `: ${fixText}` : ""}`),
        state: "waiting",
        after: other.n,
        afterId: other.id,
        then: { text: fixText },
      }
      const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, `Waiting for quest ${other.n}, then continuing automatically.`)
      saveFixChat(p, q, wakeN, chat, false)
      save("quest", { ...q, help: nextHelp })
      closeWakeNote(m.id, q.id, "answer")
      return { ok: true }
    }
    if (rawMinutes !== undefined && rawMinutes >= WAIT_MIN_MINUTES && rawMinutes <= WAIT_MAX_MINUTES) {
      const mins = Math.round(rawMinutes)
      const until = Date.now() + mins * 60_000
      const nextHelp: QuestHelp = {
        ...recordTry("wait", `${mins}m${fixText ? `: ${fixText}` : ""}`),
        state: "waiting",
        until,
        then: { text: fixText },
      }
      const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, `Waiting ${mins} ${mins === 1 ? "minute" : "minutes"}, then continuing automatically.`)
      saveFixChat(p, q, wakeN, chat, false)
      save("quest", { ...q, help: nextHelp })
      closeWakeNote(m.id, q.id, "answer")
      return { ok: true }
    }
    return { ok: false, why: 'Action "wait" needs an open quest number in "after" or 1..720 in "minutes".' }
  }

  return { ok: false, why: "Unhandled fix action." }
}

function canReopen(p: Project, q: Kept, m: Message) {
  const h = q.help
  if (get("quest", q.id) !== q || !ownsWake(p.id, m, q) || q.state !== "stuck" || !h || h.n !== m.wake?.n || h.state !== "looking"
    || h.mustAsk || h.total >= TOTAL_MAX_TRIES || h.afterId !== undefined || h.after !== undefined || h.forIchor || h.until !== undefined
    || q.backWanted || q.workerStart || repairBlocked(q)) return false
  for (const n of new Set([...(q.after ?? []), ...(q.behind ?? [])])) {
    const matches = all("quest").filter(o => o.project === q.project && o.n === n)
    if (matches.length !== 1 || matches[0]?.state !== "delivered") return false
  }
  return true
}

export function allowedRepairModels(p: Project, q: Kept) {
  const angel = q.own?.judge ?? q.instead?.judge ?? q.plan?.judge ?? p.models.judge
  const party = q.own?.party ?? q.instead?.party ?? p.models.party
  return !q.pushed && isFlash(angel) && !!allow(p, "judge", angel) && !!allow(p, "party", party)
    && tasksOf(q).every(t => t.state === "done" || !t.model || !!allow(p, "party", t.model))
}
