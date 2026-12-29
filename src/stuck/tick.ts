/**
 * Wake notes, fallback owner questions, waiting-quest resumption, and the synchronous stuck tick.
 */
import { checkPrerequisites } from "./prerequisites.ts"
import { rootRepairTick } from "./root-repair.ts"
import { technicalRecovery } from "./technical.ts"
import { isFlash } from "../model-sets.ts"
import { allow } from "../models.ts"
import { finishRepair, repairExhausted, reserveRepair } from "../repair-ledger.ts"
import { diagnoseRepair } from "../repair-policy.ts"
import { escalateStuckRepair, openInvestigation, repairBlocked, reviewStuckRepair } from "./repair.ts"
import { reopenQuest, type Kept } from "../quests.ts"
import { matchesReconnect, reconnect, reconnectWait } from "../recovery.ts"
import { hide } from "../secret.ts"
import { slowTiming } from "../slow.ts"
import { inferStuckCause } from "../status.ts"
import { all, automationPaused, get, manualOnly, save } from "../store.ts"
import type { Message, Project, Quest, QuestHelp, QuestHelpCase } from "../types.ts"
import { wakeReason } from "../wake-block.ts"
import { resolveWaitDependency } from "../wait-chain.ts"
import { logRepeatCause } from "./repeat-cause.ts"
import { caseReasonKey, isCaseStillActive, onQuestStuck, reasonKey, sameReason } from "./reasons.ts"
import {
  activeCaseOf,
  clearedCaseHelp,
  closeWakeNote,
  cutWord,
  FIX_LINE_MAX,
  freshAt,
  fixChatId,
  nextWakeN,
  hasTwiceStepMovedOn,
  lookAgain,
  matchesWake,
  oneLine,
  ownsWake,
  plainCause,
  QUESTION_MAX,
  RETRY_CHOICE,
  saveFixChat,
  slowWakeSummaryText,
  stepSubject,
  storeWaitLookup,
  stuckHelp,
  wakeNoteId,
  wakeSummaryText,
} from "./shared.ts"

/** Drops an active case on a non-stuck quest and closes its open wake note, keeping counts and history. */
export function dropQuestCase(q: Quest, why = "The step moved on"): Quest {
  const cur = get("quest", q.id) ?? q
  if (cur.state === "stuck" || !cur.help?.case) return cur
  closeWakeNote(wakeNoteId(cur.id, cur.help.n), cur.id, "dropped", why)
  return save("quest", { ...cur, help: clearedCaseHelp(cur.help) })
}

/** Formats the wake note body for the God's prompt with the resolved folder path on the God's server. */
export function formatWakeNote(m: Message, folderPath?: string, project = m.project): string {
  if (!m.wake) return m.text
  const q = get("quest", m.wake.quest)
  if (!q || project !== m.project || !isWakeActive(m)) return "This recovery request has expired."
  const mustAsk = !!q.help?.mustAsk
  const dir = folderPath || `$HOME/ichor/stuck/${m.id}`
  const hCase = activeCaseOf(q)
  if (hCase) return slowWakeSummaryText(q, hCase, mustAsk, dir)
  const cause = inferStuckCause(q)
  const summary = wakeSummaryText(q, cause, mustAsk, dir)
  const entry = q.help?.tried?.at(-1)
  if (mustAsk || entry?.do !== "investigate" || entry.n !== m.wake.n) return summary
  return [summary,
    "Investigate the cause before retrying. Check earlier attempts and replies in 00-start.md.",
    "Respect their original scope, dependencies, required approvals and model rules. Keep independent verification.",
  ].join("\n")
}

/** True iff this wake note still matches a stuck quest or active case waiting for this exact wake number. */
export function isWakeActive(m: Message): boolean {
  if (!m.wake) return false
  const q = get("quest", m.wake.quest)
  if (!q || !q.help || q.help.n !== m.wake.n) return false
  if (!ownsWake(m.project, m, q)) return false
  if (q.state === "stuck") return q.help.state === "looking"
  return !!q.help.case && q.help.state === "looking" && !q.help.pending && isCaseStillActive(q, q.help.case)
}

/** Closes any open wake notes for a quest that are not currently being read by the God. */
export function clearQuestHelp(questId: string) {
  const q = get("quest", questId)
  const p = q ? get("project", q.project) : undefined
  const activeReading = new Set(p?.reading ?? [])
  for (const m of all("message")) {
    if (!q || !m.wake || !matchesWake(m, q, m.wake.n) || m.note !== "open") continue
    if (activeReading.has(m.id)) continue
    save("message", { ...m, note: "done", state: undefined, became: { kind: "dropped", quest: questId, why: "Owner acted on the quest" } })
  }
}

/** Formats an owner's answer to a God question when stored in `q.words` via `add()`. */
export function formatOwnerAnswer(question: string, answer: string): string {
  const q = oneLine(question)
  const a = answer.trim()
  return `The God asked: "${q}" The owner answered: "${a}"`
}

function blockedFallbackQuestion(q: Pick<Quest, "n" | "title">, rawWhy: string): string | undefined {
  const cleanWhy = oneLine(hide(rawWhy)).replace(/[.!?]+$/, "").trim()
  if (!cleanWhy) return undefined

  const tail = ` ${RETRY_CHOICE}`
  const plainPrefix = `Quest ${q.n} is stuck; the God could not look: `
  const titleOpen = `Quest ${q.n} "`
  const titleMid = `" is stuck; the God could not look: `
  const minReason = 40
  const maxTitle = QUESTION_MAX - titleOpen.length - titleMid.length - 1 - tail.length - minReason
  const shortTitle = maxTitle >= 12 ? cutWord(hide(q.title), Math.min(36, maxTitle)) : ""
  const prefix = shortTitle ? `${titleOpen}${shortTitle}${titleMid}` : plainPrefix

  const reasonBudget = QUESTION_MAX - prefix.length - 1 - tail.length
  if (reasonBudget < 10) {
    return cutWord(`Quest ${q.n} is stuck; the God could not look. ${RETRY_CHOICE}`, QUESTION_MAX)
  }
  const shortWhy = cutWord(cleanWhy, reasonBudget)
    .replace(/[.!?]+…$/, "…")
    .replace(/[.!?]+$/, "")
    .trim()
  if (!shortWhy) return undefined
  const sep = shortWhy.endsWith("…") ? "" : "."
  return `${prefix}${shortWhy}${sep}${tail}`
}

/** After 3 misses or a wake note closed without a fix, Ichor asks the owner (stuck) or lets a slow step go on. */
export function fallbackAsk(questId: string, wakeN: number) {
  const q = get("quest", questId) as Kept | undefined
  if (!q || !q.help || q.help.n !== wakeN || q.help.state !== "looking") return
  const p = get("project", q.project)
  const note = get("message", wakeNoteId(q.id, wakeN))
  if (!p || p.archived || (note && !matchesWake(note, q, wakeN))) return
  const blocked = q.help.blocked?.n === wakeN ? q.help.blocked : undefined
  if (technicalRecovery(q, undefined, false, true)) return
  const hCase = activeCaseOf(q)
  const cause = hCase ? "answer" : inferStuckCause(q)
  const key = hCase ? caseReasonKey(hCase) : reasonKey(q, cause)
  const attempts = q.help.reasons.reduce((max, r) => sameReason(r.key, key, cause) ? Math.max(max, r.tries) : max, 0)
  if (hCase) {
    if (q.help.pending) return
    if (!isCaseStillActive(q, hCase) || (hCase.what === "twice" && hasTwiceStepMovedOn(q, hCase))) {
      dropQuestCase(q, "The step moved on")
      return
    }
    const line = cutWord(
      hCase.what === "twice"
        ? `Quest ${q.n}: the God could not find out why the agent stopped (${stepSubject(q, hCase)}), so it goes on.`
        : blocked && !note?.missed
          ? `Quest ${q.n}: the God could not look at ${stepSubject(q, hCase)} yet. It goes on and is looked at again later.`
          : `Quest ${q.n}: the God could not find out why ${stepSubject(q, hCase)} takes so long, so it goes on.`,
      FIX_LINE_MAX,
    )
    logRepeatCause({ project: q.project, n: q.n, source: "fallback-ask", key, attempts, total: q.help.total, missed: note?.missed, outcome: "continue" })
    saveFixChat(p, q, wakeN, line, false)
    save("quest", { ...q, ...lookAgain(q, hCase, slowTiming.missedLookMs), help: clearedCaseHelp(q.help) })
    closeWakeNote(wakeNoteId(q.id, wakeN), q.id, "dropped", "God gave no usable answer")
    return
  }
  if (q.state !== "stuck") return
  const blockedQuestion = blocked ? blockedFallbackQuestion(q, blocked.why) : undefined
  const title = cutWord(hide(q.title), 70)
  const question = blockedQuestion
    ?? cutWord(hide(`Quest ${q.n} "${title}" is stuck: ${plainCause[cause]}. ${RETRY_CHOICE}`), QUESTION_MAX)
  if (reviewStuckRepair(q, question) || get("quest", q.id) !== q) return
  logRepeatCause({ project: q.project, n: q.n, source: "fallback-ask", cause, key, attempts, total: q.help.total, missed: note?.missed, outcome: "ask" })
  // Save the chat message first so push.ts sees it and emits exactly one notification.
  saveFixChat(p, q, wakeN, question, true)
  if (get("quest", q.id) !== q) return
  const nextHelp: QuestHelp = {
    ...q.help,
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
  closeWakeNote(wakeNoteId(q.id, wakeN), q.id, "dropped", "Asked the owner")
}

function resumeAfterWait(q: Kept) {
  const p = get("project", q.project)
  if (!p || q.state !== "stuck" || !q.help || q.help.state !== "waiting") return
  if (p.archived || get("quest", q.id) !== q || repairBlocked(q)) return
  if (q.workerStart || q.backWanted || q.help.blocked || q.help.mustAsk) return
  if (q.help.until !== undefined && Date.now() < q.help.until) return
  if (reconnectWait(q) && !matchesReconnect(q, diagnoseRepair(q)?.key)) return
  const then = q.help.then
  if (then?.model && (!then.tier || !allow(p, then.tier, then.model)
    || (then.tier === "judge" && !isFlash(then.model)))) return
  const nextHelp: QuestHelp = {
    ...q.help,
    blocked: undefined,
    after: undefined,
    afterId: undefined,
    forIchor: undefined,
    until: undefined,
    then: undefined,
    question: undefined,
  }
  reopenQuest(p, q, {
    dependencyResume: true,
    keepReplanned: true,
    parkStuck: true,
    repairText: then?.text,
    model: then?.model && then.tier ? { tier: then.tier, model: then.model } : undefined,
    help: nextHelp,
  })
}

/** One small, restart-safe step for a stuck quest, called from `tick()`. */
export function stuckTick(q: Quest): void {
  if (!stuckHelp.on || automationPaused || manualOnly) return
  let cur = get("quest", q.id) as Kept | undefined
  // What is live and broken waits for the owner, not for the God.
  if (!cur || cur.project !== q.project || cur.state !== "stuck" || cur.broke) return
  const p = get("project", cur.project)
  if (!p || p.archived) return

  let help = cur.help
  if (!help) {
    help = onQuestStuck(cur, inferStuckCause(cur))
    cur = save("quest", { ...cur, help }) as Kept
    if (get("quest", cur.id) !== cur) return
  }

  if (rootRepairTick(p, cur)) return

  if (help.state === "looking") {
    const wake = help.n
    const id = wakeNoteId(cur.id, wake)
    const note = get("message", id)
    if ((!note || cur.left) && !repairBlocked(cur) && technicalRecovery(cur)) return
    if (!note) {
      // A crash can leave the investigation saved without its wake note.
      if (help.tried?.some(t => t.n === wake && t.do === "investigate")) {
        openInvestigation(cur)
        return
      }
      const d = diagnoseRepair(cur)
      if (d && repairExhausted(cur, d) && !repairBlocked(cur)) {
        escalateStuckRepair(cur, d)
        return
      }
      const retry = d && inferStuckCause(cur) === "error" && reconnect(cur, help, Date.now(), d.key)
      if (d && retry && !repairBlocked(cur)) {
        const token = `reconnect:${cur.id}:${help.n}`
        if (reserveRepair(cur, d, token)) {
          if (get("quest", cur.id) !== cur) {
            finishRepair(cur, d, token, "cancelled")
            return
          }
          try {
            save("quest", { ...cur, help: retry })
          } catch (error) {
            finishRepair(cur, d, token, "uncertain")
            throw error
          }
          finishRepair(cur, d, token, "sent")
          return
        }
      }
      openInvestigation(cur)
      return
    }
    if (note.note === "done" || (note.missed ?? 0) >= 3) {
      fallbackAsk(cur.id, help.n)
    }
    return
  }

  if (help.state === "waiting") {
    if (help.after !== undefined || help.afterId !== undefined || help.forIchor) {
      const other = resolveWaitDependency(cur, storeWaitLookup)
      if (help.forIchor) {
        if (other && other.state === "delivered") {
          resumeAfterWait(cur)
        } else if (!other || other.state === "stopped") {
          const reason = other ? `urgent quest ${other.n} was stopped` : "the urgent quest could not be verified"
          const question = cutWord(`Quest ${cur.n}: ${reason}. Try quest ${cur.n} again? Yes or no.`, 160)
          saveFixChat(p, cur, help.n + 1, question, true)
          save("quest", {
            ...cur,
            help: { ...help, state: "asked", question, blocked: undefined, after: undefined, afterId: undefined, forIchor: undefined, until: undefined, then: undefined },
          })
        }
        return
      }
      const ready = checkPrerequisites(cur, other)
      if (ready && (!other || other.state === "delivered" || other.state === "stopped")) {
        resumeAfterWait(ready)
      }
      return
    }
    if (help.until !== undefined) {
      if (Date.now() >= help.until) resumeAfterWait(cur)
      return
    }
    resumeAfterWait(cur)
    return
  }

  if (!help.question || repairBlocked(cur)) return
  // Only reconstruct Ichor's own former capacity question. A server becoming
  // available is not an owner decision and never grants an approval.
  const asked = help.question, quest = cur
  const capacity = [wakeReason.room, wakeReason.measuring].some(why => asked === blockedFallbackQuestion(quest, why))
  if (!capacity) {
    if (!technicalRecovery(cur, help.question)) reviewStuckRepair(cur, help.question)
    return
  }
  const chat = get("message", fixChatId(cur.id, help.n))
  if (!chat?.asks || chat.text !== help.question || chat.project !== cur.project || chat.quest !== cur.id ||
    chat.from !== "god" || chat.to || help.case || help.pending || help.mustAsk ||
    all("message").some(m => m.project === quest.project && m.from === "you" && (m.projectAnswerTo === chat.id || m.re?.message === chat.id))) return
  if (onQuestStuck(cur, inferStuckCause(cur)).mustAsk) return
  if (technicalRecovery(cur, help.question, true)) return
  save("quest", { ...cur, help: { ...help, n: nextWakeN(cur), state: "looking", question: undefined } })
  save("message", { ...chat, asks: false })
}

export function ensureCaseWakeNote(p: Project, q: Quest, help: QuestHelp, hCase: QuestHelpCase) {
  const id = wakeNoteId(q.id, help.n)
  if (get("message", id)) return
  save("message", {
    id,
    project: q.project,
    from: "you",
    text: slowWakeSummaryText(q, hCase, !!help.mustAsk, `$HOME/ichor/stuck/${id}`),
    at: Math.max(Date.now(), freshAt(p)),
    note: "open",
    missed: 0,
    wake: { quest: q.id, n: help.n },
  })
}
