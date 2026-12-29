/** A missing verdict and checking a timed-out writer are engine work. Never turn
 * the question into instructions, an owner answer or permission to skip a check. */
import { checkRepairQuestion, checkRepairAllowed, verifiedCheckRepair } from "./check-repair.ts"
import { clearReposTransient } from "../engine/quest-repos.ts"
import { missingMainRetry } from "./missing-main.ts"
import { nextHour } from "../clock.ts"
import { buildOnBlockers } from "../engine/builds-on.ts"
import { hasLiveAgent, tasksOf, type Kept, type KeptTask } from "../engine/kept.ts"
import { leftProblems, leftRepair } from "../engine/orders.ts"
import { writeQuest } from "../engine/record.ts"
import { isFlash } from "../model-sets.ts"
import { reopenQuest } from "../quests.ts"
import { inferStuckCause } from "../status.ts"
import { all, get, save } from "../store.ts"
import type { QuestHelp } from "../types.ts"
import { logRepeatCause } from "./repeat-cause.ts"
import { bumpReasons, caseReasonKey, reasonKey, sameReason, twiceResetMark } from "./reasons.ts"
import { clearedCaseHelp, closeWakeNote, fixChatId, matchesWake, REASON_MAX_TRIES, slowHelp, stuckHelp, TOTAL_MAX_TRIES, wakeNoteId } from "./shared.ts"

// Limit automatic handling to a single question about the recorded failure.
// An unfamiliar choice (including a model change) stays with the owner.
const workerWords = new Set(`can has is did are could you we confirm confirmed whether if task the original previous earlier
  helium worker on terminated terminal finished stopped and any all its edits changes unsaved or queued follow ups
  preserved safe saved parked before resuming retrying only with be s was work`.split(/\s+/))
const flashWords = new Set(`should can could we i quest remain stay on hold until the flash review failure is diagnosed and
  fixed or retry later s fix verified then mandatory angel with existing work preserved wait for verdict now again
  to be this a deepseek`.split(/\s+/))

// Validate context too. Old chat cards can include a factual status line or
// a clipped status after the question. Unknown text stays in the Inbox.
const contextWords = new Set(`quest s angel failed three more times including the latest retry bringing total to six no specific
  cause was reported flash has five without returning a an verdict twice in review eight of nine tasks are saved task timed out
  pushed branch and its worker still busy four during confirmed helium quota with marked`.split(/\s+/))
function statusOnly(text: string) {
  return !/[^a-z0-9’'.,:\s]/.test(text) && !text.match(/[a-z]+/g)?.some(word => !contextWords.has(word))
}

function technicalQuestion(text: string, worker: KeptTask | undefined) {
  const parts = text.toLowerCase().split("?")
  if (parts.length !== 2 || /\b(?:approv\w*|authoriz\w*|release|deploy|pay|spend|delete|discard|access|password|token|key|secret|permission)\b/i.test(text)) return false
  const tail = parts[1]!.trim()
  if (tail && (!worker || !/^(?:its last recorded|quest \d+ already covers the)…$/.test(tail))) return false
  const prefix = parts[0]!.trim().split(/[.!]\s+/)
  const question = prefix.pop()!
  if (!prefix.every(statusOnly) || /[^a-z0-9’',.\s-]/.test(question)) return false
  const clean = (worker ? question.replace(worker.run!.server.toLowerCase(), "") : question).replace(/\bq\d+\b/g, "")
  const words = worker ? workerWords : flashWords
  if (clean.match(/\p{L}+/gu)?.some(word => !words.has(word))) return false
  if (!worker) return /\b(?:flash|angel)\b/.test(question) && /\b(?:retry|wait|hold)\b/.test(question)
  const task = /\btask\s+(\d+)/.exec(question)
  return (!task || Number(task[1]) === worker.n) && /\bworker\b/.test(question)
    && /\b(?:stopped|terminated|terminal|finished)\b/.test(question)
    && /\b(?:preserved|saved|safe|parked)\b/.test(question)
    && /^(?:can|has|is|did|are|could)\b/.test(question)
}

// Legacy cards can paraphrase the saved retry question after a lost review.
// Require both versions to request the same review of this checked revision.
function proofReset(q: Kept) {
  const c = q.help?.case, e = q.events?.at(-1)
  return q.why === "The Angel needs current TypeScript proof and a fresh review." &&
    !q.provedCommit && !q.tested && c?.what === "twice" && c.step === "judge" &&
    e?.what === "lost" && e.who === "judge" && e.cause === "answer" && e.at === c.since &&
    /^The Angel gave no verdict with proof\b/.test(e.why ?? "")
}

function resumeReview(q: Kept, text: string) {
  if (!q.commit || (q.provedCommit !== q.commit && !proofReset(q)) || text.split("?").length !== 2 || !text.endsWith("?")) return false
  const request = `Should Q${q.n} resume Flash review`
  const [facts, rest, extra] = text.split(request)
  if (rest === undefined || extra !== undefined) return false
  if (facts) {
    const rev = /\bat ([a-f0-9]{8,64})\.\s*$/.exec(facts)?.[1]
    if (!rev || !q.commit.startsWith(rev) || !facts.startsWith(`Quest ${q.n}: `)) return false
    const context = facts.slice(facts.indexOf(":") + 1).replace(rev, "")
    if (!/^(?:[.,\s]|(?:the|first|second|angel|returned|a|late|valid|finding|that|ichor|missed|failed|during|git|fetch|i|confirmed|audio|regression|at)\b)+$/i.test(context)) return false
  }
  return /^(?: with (?:that|the recovered) finding(?: that repair tasks resend old audio)?,?)? (?:once|after) Beta(?:[’']s workspace preparation)? recovers\?$/.test(rest)
}

export function technicalRecovery(q: Kept, text?: string, capacity = false, afterMiss = false): boolean {
  const p = get("project", q.project), h = q.help
  if (!p || p.archived || get("quest", q.id) !== q || !h || h.state === "waiting" || (text !== undefined && !text)
    || (h.state === "asked" && (!text || h.question !== text)) || h.mustAsk || h.total >= TOTAL_MAX_TRIES
    || h.pending || (!afterMiss && h.blocked) || h.after !== undefined || h.afterId || h.forIchor || h.until || h.then
    || q.undo || q.broke || q.pushed || q.landing || q.short || q.workerStart || q.wants
    || q.questions?.some(x => x.state === "open" || (x.state === "answered" && !x.sent) || (x.correction && !x.correction.sent))) return false

  const c = h.case
  if (c ? !slowHelp.on || q.state !== "judging" || c.what !== "twice" || c.step !== "judge" || q.judge
    || !(c.causes?.every(cause => cause === "answer") || (c.causes?.[0] === "server" && c.causes[1] === "answer")) : !stuckHelp.on || q.state !== "stuck") return false
  const tasks = tasksOf(q) as KeptTask[]
  if (hasLiveAgent(q, tasks) || buildOnBlockers(q).length || tasks.some(t => t.workerStart || (t.check && !t.check.ended))) return false
  const unfinished = tasks.filter(t => t.state !== "done")
  const worker = unfinished[0]
  const cause = c ? "answer" : inferStuckCause(q)
  const proof = !c && cause === "rounds" && !unfinished.length && tasks.length > 0 &&
    !!q.left && leftRepair(q).tested && leftProblems(q).length > 0
  if ((q.left || q.passed) && !proof) return false
  if (proof && !checkRepairAllowed(q, tasks)) return false
  const checked = proof && verifiedCheckRepair(q)
  if (proof) {
    if (!checked && (q.passed || q.left?.tested && q.proofs?.length)) return false
    if (text !== undefined && !capacity && (!checked || !checkRepairQuestion(q, text))) return false
  } else if (worker) {
    if (c || cause !== "plans" || unfinished.length !== 1 || worker.state !== "stuck" || worker.why !== "Not done in time."
      || !worker.run?.ended || !worker.run.branch || worker.parked || worker.commit || worker.check) return false
  } else {
    const run = c ? c.run : q.judge
    if (cause !== "answer" || !run?.ended || !isFlash(run.model) || !q.commit
      || (!/^The Angel gave no verdict with proof\b/.test(q.why ?? "") && !proofReset(q))
      || (q.flashFailures?.commit === q.commit && q.flashFailures.stop)) return false
  }
  const resume = !!c && !!text && resumeReview(q, text)
  if (!proof && text !== undefined && !capacity && !resume && !technicalQuestion(text, worker)) return false
  const key = c ? caseReasonKey(c) : reasonKey(q, cause, tasks)
  const tries = h.reasons.reduce((max, r) => sameReason(r.key, key, cause) ? Math.max(max, r.tries) : max, 0)
  if (tries >= REASON_MAX_TRIES) {
    logRepeatCause({ project: q.project, n: q.n, source: "technical-recovery", cause, key, attempts: tries, total: h.total, outcome: "capped" })
    return false
  }

  const id = wakeNoteId(q.id, h.n), wake = get("message", id)
  if (text === undefined && wake) {
    if (p.reading?.includes(id)) return false
    const abandoned = wake.note !== "open" || (wake.missed ?? 0) >= 3
    if (!abandoned && !checked) return false
  }
  if (wake && !matchesWake(wake, q, h.n)) return false
  const chat = get("message", fixChatId(q.id, h.n))
  if (chat && (text === undefined || proof && (chat.answers || chat.options || chat.suggestion || chat.multi || chat.question))) return false
  if (proof && chat && !capacity && !checkRepairQuestion(q, chat.text)) return false
  if (!proof && chat && !capacity && !(resume && resumeReview(q, chat.text)) && (!text || !chat.text.endsWith(text) || !technicalQuestion(chat.text, worker))) return false
  if (chat && (chat.project !== p.id || chat.quest !== q.id || chat.from !== "god" || !chat.asks || chat.to
    || all("message").some(m => m.project === p.id && m.from === "you" && (m.projectAnswerTo === chat.id || m.re?.message === chat.id)))) return false

  const retry = proof && !q.passed && missingMainRetry(q, tasks, p.branch)
  const reason = retry ? "Run the proof again with the original main revision." : proof ? "Repair the failing command and run the checks again." : worker ? "Check the original worker and preserve its edits before retrying." : "Retry the mandatory Flash review with the checked work."
  const help: QuestHelp = {
    ...clearedCaseHelp(h)!, reasons: bumpReasons(h.reasons, key, cause), total: h.total + 1,
    tried: [...h.tried ?? [], { n: h.n, do: "repair", key, at: Date.now(), text: reason }].slice(-12),
  }
  if (retry) {
    // Keep the failed evidence and saved join. The normal proof gate must pass before the Angel can start.
    writeQuest(q, { state: "judging", mainProofRetry: retry, help, why: undefined, left: undefined, judge: undefined,
      provedCommit: undefined, tested: undefined, ended: undefined, clock: nextHour(q.clock) }, { what: "resumed", why: reason })
  } else if (worker || proof) {
    // Normal retry keeps the exact thread and branch. Dispatch verifies the
    // original writer and saves its work before allowing a replacement.
    // The repaired revision needs fresh proof and a new Angel pass.
    const source = checked ? writeQuest(q, {
      passed: undefined, provedCommit: undefined, tested: undefined, trying: undefined, reviewCheckpoint: undefined,
      repos: clearReposTransient(q.repos, ["passed", "provedCommit", "tested"]),
    }) : q
    if (get("quest", q.id) !== source) return true
    reopenQuest(p, source, { parkStuck: true, keepReplanned: true, help })
  } else {
    writeQuest(q, {
      state: "judging", help, judge: undefined, why: undefined,
      ...(c ? { twiceReset: { ...q.twiceReset, judge: twiceResetMark(q, "judge", undefined, c.since) } }
        : { clock: nextHour(q.clock), ended: undefined, stepFails: undefined }),
    }, { what: "resumed", why: reason })
  }
  logRepeatCause({ project: q.project, n: q.n, source: "technical-recovery", cause, key, attempts: tries + 1, total: help.total, outcome: "retry" })
  if (chat) save("message", { ...chat, asks: false })
  closeWakeNote(id, q.id, "answer", reason)
  return true
}
