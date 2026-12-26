/**
 * Entry point for executing the God's decision on a wake note.
 */
import { alike } from "../leaders.ts"
import { allow } from "../models.ts"
import { act, clean, post, reopenQuest, type Kept } from "../quests.ts"
import { hide } from "../secret.ts"
import { inferStuckCause } from "../status.ts"
import { all, get, save } from "../store.ts"
import { ichorWorkspace } from "../suggest.ts"
import type { Message, Project, Quest, QuestHelp } from "../types.ts"
import { checkWaitChain } from "../wait-chain.ts"
import { applySlowCaseAnswer, applyTwiceCaseAnswer } from "./answer-cases.ts"
import { bumpReasons, isCaseStillActive, reasonKey, sameReason } from "./reasons.ts"
import {
  activeCaseOf,
  buildIchorGoal,
  closeWakeNote,
  cutWord,
  formatTwoLines,
  hasTwiceStepMovedOn,
  oneLine,
  plainCause,
  saveFixChat,
  storeWaitLookup,
  urgentTitle,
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
  const q = get("quest", m.wake.quest) as Kept | undefined
  if (!q || !q.help || q.help.n !== m.wake.n || q.help.state !== "looking") {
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

  if (hCase) {
    return hCase.what === "twice"
      ? applyTwiceCaseAnswer(p, q, m, hCase, fix, replyRaw)
      : applySlowCaseAnswer(p, q, m, hCase, fix, replyRaw)
  }

  const action = typeof fix.do === "string" ? fix.do.trim() : ""
  if (!["repair", "smaller", "model", "wait", "ichor", "ask"].includes(action)) {
    return { ok: false, why: `Unknown fix action "${action}".` }
  }
  if (q.help.mustAsk && action !== "ask") {
    return { ok: false, why: 'Repair limit reached; only "ask" is allowed.' }
  }

  const cause = inferStuckCause(q)
  const key = reasonKey(q, cause)
  const fixText = hide(clean(fix.text, 10_000))
  const wakeN = m.wake.n

  const recordTry = (kind: string, text?: string): QuestHelp => {
    const reasons = bumpReasons(q.help!.reasons, key, cause)
    const triedKey = reasons.find(r => sameReason(r.key, key, cause))?.key
    return {
      ...q.help!,
      reasons,
      total: q.help!.total + 1,
      mustAsk: undefined,
      blocked: undefined,
      after: undefined,
      afterId: undefined,
      forIchor: undefined,
      until: undefined,
      then: undefined,
      question: undefined,
      tried: [...(q.help!.tried ?? []), { n: wakeN, do: kind, ...(text && { text: cutWord(text, 200) }), at: Date.now(), ...(triedKey !== undefined && { key: triedKey }) }].slice(-12),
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
    return askOwner(qText, `Quest ${q.n} needs your decision.`)
  }

  // 2. repair
  if (action === "repair") {
    if (!fixText && !(q.pushed && q.commit)) {
      return { ok: false, why: 'Action "repair" needs instructions in fix.text.' }
    }
    const nextHelp = recordTry("repair", fixText)
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, "Starting a targeted repair now.")
    saveFixChat(p, q, wakeN, chat, false)
    reopenQuest(p, q, {
      keepReplanned: true,
      parkStuck: true,
      repairText: fixText,
      cause,
      help: nextHelp,
    })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 3. smaller
  if (action === "smaller") {
    if (!fixText) return { ok: false, why: 'Action "smaller" needs guidance in fix.text.' }
    const nextHelp = recordTry("smaller", fixText)
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, "Replanning the remaining work in a smaller cut.")
    saveFixChat(p, q, wakeN, chat, false)
    reopenQuest(p, q, {
      keepReplanned: true,
      forSmaller: fixText,
      wholeQuest: true,
      help: nextHelp,
    })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 4. model
  if (action === "model") {
    const tier = fix.tier === "party" || fix.tier === "judge" ? fix.tier : undefined
    const rawModel = typeof fix.model === "string" ? hide(fix.model.trim()).slice(0, 120) : ""
    const chosen = tier ? allow(p, tier, rawModel) : undefined
    if (!tier || !chosen) {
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
    const nextHelp = recordTry("model", `${tier}=${chosen}${fixText ? `: ${fixText}` : ""}`)
    const chat = formatTwoLines(replyRaw, `Quest ${q.n} got stuck (${plainCause[cause]}).`, `Retrying with ${chosen} for ${tier === "judge" ? "the Angel" : "the party"}.`)
    saveFixChat(p, q, wakeN, chat, false)
    reopenQuest(p, q, {
      keepReplanned: true,
      parkStuck: true,
      repairText: fixText,
      cause,
      model: { tier, model: chosen },
      help: nextHelp,
    })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  // 5. wait
  if (action === "wait") {
    const rawAfter = typeof fix.after === "number" && Number.isInteger(fix.after) && fix.after > 0 ? fix.after : undefined
    const rawMinutes = typeof fix.minutes === "number" && Number.isFinite(fix.minutes) ? fix.minutes : undefined
    const other = rawAfter !== undefined
      ? all("quest").find(o => o.project === p.id && o.n === rawAfter && o.state !== "delivered" && o.state !== "stopped")
      : undefined
    if (other) {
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

  // 6. ichor
  if (action === "ichor") {
    if (q.fault) {
      return askOwner(
        `Quest ${q.n} is already an Ichor fault quest and got stuck. Try it again? Yes or no.`,
        `Quest ${q.n} cannot open another Ichor fault quest.`,
      )
    }
    const target = ichorWorkspace()
    if (!target) {
      return askOwner(
        `Quest ${q.n} hit an Ichor fault, but no Ichor workspace exists. Try quest ${q.n} again? Yes or no.`,
        `Quest ${q.n} looks like a fault of Ichor itself.`,
      )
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
      const walk = checkWaitChain(q, existing, storeWaitLookup)
      if (!walk.ok) return { ok: false, why: walk.why }
      urgent = existing
    } else {
      const goal = buildIchorGoal(p, q, cause, fixText)
      urgent = post(target, {
        title,
        goal,
        words: [fixText],
        ...(target.id !== p.id && { by: p.id }),
        fault: q.id,
      })
      // Urgent fault quest must never wait behind the stuck quest that waits for it.
      act(urgent, "anyway")
    }

    const nextHelp: QuestHelp = {
      ...recordTry("ichor", `quest ${urgent.n}: ${fixText}`),
      state: "waiting",
      after: urgent.n,
      afterId: urgent.id,
      forIchor: true,
      then: { text: "" },
    }
    const chat = formatTwoLines(
      replyRaw,
      `Quest ${q.n} hit a fault of Ichor itself.`,
      `Opened urgent quest ${urgent.n} in ${target.name}; quest ${q.n} waits for it.`,
    )
    saveFixChat(p, q, wakeN, chat, false)
    save("quest", { ...q, help: nextHelp })
    closeWakeNote(m.id, q.id, "answer")
    return { ok: true }
  }

  return { ok: false, why: "Unhandled fix action." }
}
