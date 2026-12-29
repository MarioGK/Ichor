import { outputLead } from "../../../output-format.ts"
import { clip, failedProof, hasEvidence, isVerified, provenCount, provenRows } from "../../../proven.ts"
import { isRecoveryReviewWait, isTechnicalHold, recoveryTaskNumber } from "../../../recovery-hold.ts"
import { hide } from "../../../secret.ts"
import { inferStuckCause, lookOnly, say, shownQuestions, type Status } from "../../../status.ts"
import type { Quest, Task } from "../../../types.ts"
import { cleanGoalText, cleanPlain, hasCodeWords } from "../glance/text.ts"
import type { QuestGlance } from "../types.ts"
import { normProse } from "./helpers.ts"
import { extraProofStatus, summarizeMissingProofs } from "./proof-text.ts"

type Input = { q: Quest; tasks: Task[]; glance?: QuestGlance; status?: Status; guest?: boolean; connected: boolean }

export const RELEASE_APPROVAL = "Release approval needed."

const RAW_LOG_RE = /[<>{}`\\]|:\/\/|^[0-9a-f]{7,64}$|\b(?:bearer|authorization|password|secret|token|api[_ -]?key|stdout|stderr|traceback|exit code|exit\s+\d+|recorded proof|tsc\b|bun|npm|vitest|pytest|cargo|dotnet)\b|\bP\d+\s+[\w./-]+\s+(?:exit\s+\d+|timed?\s+out)\b|\b\w+_KEY\b|(?:^|\s)[~/$]|\b(?:\d+\.){3}\d+|\(hidden\)/i

// Use only short prose fields. Never turn command output, raw SHAs, proof logs, question bodies or transcripts into a headline.
function cleanOutcome(raw?: string, max = 112): string {
  if (!raw) return ""
  const line = hide(outputLead(raw)).trim().split(/[\r\n]/, 1)[0]!
  if (!line || RAW_LOG_RE.test(line)) return ""
  const text = cleanPlain(line)
  return !text || hasCodeWords(text) ? "" : clip(text, max)
}

const plain = (raw?: string) => cleanOutcome(raw, 112)

/** Returns a short clean summary line without raw SHAs, proof logs, secrets, or code dumps. */
export const plainOutcome = (raw?: string, max = 240) => cleanOutcome(raw, max)

/**
 * Picks an honest, plain-language headline for a delivered VictoryHero.
 * Keeps raw SHAs, dense proof logs, and code dumps out of the headline (they stay reachable in Verification details).
 */
export function victoryHeadline({
  q,
  summary,
  glanceGets,
  live,
  guest,
}: {
  q: Pick<Quest, "title" | "customers" | "built" | "may">
  summary: string
  glanceGets?: string
  live: boolean
  guest?: boolean
}): string {
  const restricted = !!guest || q.may !== undefined
  if (!restricted) {
    const customers = cleanOutcome(q.customers, 240)
    if (customers) return customers
    const built = cleanOutcome(summary, 240)
    if (built) return built
    const gets = cleanOutcome(glanceGets, 240)
    if (gets && normProse(gets) !== normProse(q.title)) return gets
  } else {
    const publicSummary = cleanOutcome(summary, 240)
    if (publicSummary && normProse(publicSummary) !== normProse(q.title)) return publicSummary
  }
  return live ? "This quest is live." : "The changes are in the repository."
}

const stages: Partial<Record<Quest["state"], string>> = {
  posted: "Queued.", planning: "Planning.", judging: "Angel review.",
  pushing: "Updating the repository.", going: "Checking the live update.",
}

const join = (...parts: string[]) => clip(parts.filter(Boolean).join(" · "), 148)

function evidence(q: Quest, tasks: Task[], retry: boolean, incomplete: boolean) {
  const rows = provenRows(q, tasks)
  // Include independent checks alongside the evidence linked by the Angel.
  const checks = [...new Set([...(q.proofs ?? []), ...rows.flatMap(r => r.proofs)])]
  const historical = q.state === "delivered" || q.state === "stopped"
  const bad = checks.some(failedProof)
  const rawPending = checks.some(p => p.state === "waits" || p.state === "runs")
  const pending = !historical && rawPending
  const pictures = !!q.shots?.length || checks.some(p => p.shot)
  const missing = checks.some(p => !hasEvidence(p))
  const { proven: count } = provenCount(rows)
  const verifiedChecks = checks.filter(isVerified).length
  const pictureSavedCount = checks.filter(p => !isVerified(p) && hasEvidence(p)).length
  const checkDenom = checks.length - pictureSavedCount
  const missingChecks = checks.filter(p => !failedProof(p) && !hasEvidence(p))
  const extra = extraProofStatus(rows, q.proofs, historical)
  const pictureOnlyRows = rows.length > 0 && rows.every(r => r.state === "picture")
  const complete = count > 0 && count === rows.length && !bad && !rawPending && !missing && !incomplete && !retry

  let detail: string
  if (retry) {
    detail = "New checks needed."
  } else if (!incomplete && count > 0 && count < rows.length) {
    detail = `${count} of ${rows.length} verified.`
  } else if (!incomplete && count > 0 && count === rows.length) {
    detail = extra.summary
      ? `${count} of ${rows.length} verified · ${extra.summary}.`
      : `${count} of ${rows.length} verified.`
  } else if (historical && !incomplete && verifiedChecks > 0) {
    if (missingChecks.length > 0) {
      detail = `${verifiedChecks} of ${checkDenom} checks passed · ${summarizeMissingProofs(missingChecks, true)}.`
    } else if (verifiedChecks < checkDenom) {
      detail = `${verifiedChecks} of ${checkDenom} checks recorded.`
    } else {
      detail = `${verifiedChecks} ${verifiedChecks === 1 ? "check" : "checks"} recorded · Wish link incomplete.`
    }
  } else if (historical && !incomplete && !bad && pictureOnlyRows && !missing) {
    detail = "No command checks recorded."
  } else if (rows.length || checks.length || pictures) {
    detail = historical && !bad ? "Historical proof incomplete." : "Proof incomplete."
  } else {
    detail = "No checks recorded."
  }

  const proof = complete ? `${count} of ${rows.length} verified.`
    : join(bad ? "A check failed." : "", pending ? "Checks pending." : "",
      pictures ? "Pictures available." : "", detail)
  return { proof, bad, pending }
}

export function questSummary({ q, tasks, glance, status, guest, connected }: Input) {
  const restricted = guest || q.may !== undefined
  const read = (s?: string) => restricted ? "" : plain(s)
  const own = tasks.filter(t => t.quest === q.id)
  const done = own.filter(t => t.state === "done")
  const open = own.filter(t => t.state !== "done")
  const retry = open.some(t => t.tries > 1 || t.role === "repair" || !!t.tried?.length)
  const report = !!q.report || q.reviewOnly || lookOnly(own)
  const delivered = q.state === "delivered"
  const stopped = q.state === "stopped"
  const taken = q.undo?.state === "taken" || q.undo?.state === "bringing"
  const early = q.state === "posted" || q.state === "planning" || q.state === "asking"
  const finding = q.findings?.find(f => f.open && f.weight === "must")
  const required = !!finding || !!q.left?.findings.length
  const checks = evidence(q, own, retry, required || !!q.broke || early || stopped || !!open.length)
  const view = !restricted && glance?.id === q.id ? glance : undefined
  const s = (!restricted && status) || say(q, own, { guest: !!guest })
  const can = (action: NonNullable<Quest["may"]>[number]) => !guest && (!q.may || q.may.includes(action))

  // words may start with another campaign part, or with a later correction after truncation.
  const specific = (text?: string) => text && text !== q.part?.goal ? read(cleanGoalText(text.split("\n")[0])) : ""
  const wish = specific(q.wish) || specific(q.goal) || (guest ? "" : plain(q.title))
  const amendment = read(q.better?.at(-1)?.text)
  const plan = read(q.plan?.gets) || read(q.plan?.summary) || (q.plan ? read(view?.gets) : "")
  const result = read(done.at(-1)?.result)
  const outcome = report ? read(q.report?.short) || read(q.built) :
    read(q.customers) || read(q.built)
  const ready = delivered || q.state === "push?" || q.state === "pushing" || q.state === "going"
  const change = taken ? "Changes taken back." :
    delivered && report ? join("Report delivered.", outcome) :
    ready && outcome ? join(delivered ? "Delivered" : "Prepared", outcome) :
    !delivered && !stopped && !early && result ? join("Task finished", result) :
    !stopped && !delivered && plan ? join("Planned", plan) : ""
  const changed = join(amendment ? clip(change, 73) : change, amendment ? `Request updated · ${clip(amendment, change ? 52 : 100)}` : "")
  const task = open.find(t => t.state === "stuck") ?? open.find(t => t.state === "running") ?? open[0]
  const work = read(task?.plain) || read(task?.title)
  const optional = q.findings?.find(f => f.open && f.weight === "later")
  const later = q.rest?.quest ?? q.laterQuest ?? optional?.quest
  const deferred = restricted ? "" : later ? `Follow-up in quest ${later}.` :
    q.rest?.what.length ? join("Deferred", read(q.rest.what[0])) :
      optional ? join("Optional follow-up", read(optional.plain) || read(optional.text)) : ""
  const repair = required ? join("Required fix", read(finding?.plain) || read(finding?.text)) : ""
  let remaining = join(repair || (delivered || stopped ? "" : work), deferred)
  let progress = read(s.now) || stages[q.state] || "Work in progress."
  let blocker = ""
  let next = read(s.needs ? s.you : s.next)
  let proof = checks.proof

  if (taken) {
    progress = q.undo?.state === "bringing" ? "Preparing a repair." : "Taken back."
    remaining = next = ""
    proof = "Changes removed."
  } else if (stopped) {
    progress = q.joined ? `Joined into quest ${q.joined}.` : "Stopped."
    next = q.joined ? `Follow quest ${q.joined}.` : ""
    blocker = q.joined ? "" : read(q.why)
    remaining = ""
  } else if (delivered) {
    progress = report ? "Report delivered." : (status?.group === "done" && read(status.now)) || "Delivered."
    next = ""
    if (!restricted && q.undo) {
      progress = q.undo.state === "taking" ? "Taking the changes back." : "Reviewing what taking it back would affect."
      if (q.undo.state === "asks") {
        blocker = "Waiting for confirmation."
        next = "Review the risks before deciding."
      }
    } else if (!restricted && q.broke) {
      blocker = "A problem was reported after delivery."
      next = "Review the problem and decide whether to take it back."
    } else if (repair || checks.bad) {
      blocker = repair || "A check failed."
      next = "Review the outstanding issue in Proof."
    } else if (later && !restricted) next = `Follow quest ${later}.`
  } else if (q.state === "paused") {
    progress = "Paused."
    blocker = "Work is on hold."
    next = can("resume") ? "Resume when ready." : "Waiting for someone to resume."
  } else if (q.state === "stuck" && q.help?.state === "waiting" && q.help.after !== undefined &&
      !q.help.forIchor && !q.help.repairKey && !q.part && !q.small && !q.broke && q.after?.includes(q.help.after) && q.behind) {
    // The current wait takes precedence over the failure that led to recovery.
    progress = join("Waiting", own.length ? `${done.length} of ${own.length} tasks done` : "")
    const question = shownQuestions(q)[0]
    if (question) {
      blocker = question.kind === "approval" ? "Permission needed." : "A question needs an answer."
      next = restricted ? "Waiting for the owner." : "Open the question and answer it."
    } else {
      blocker = read(s.now) || "Waiting for recovery."
      const active = (n: number) => q.behind!.includes(n)
      next = restricted ? "Ichor will check again." :
        !q.behind.length ? "Check what still holds up recovery." :
        q.behindOwner?.some(active) ? "Review the decision on the earlier quest." :
        q.behindStopped?.some(active) ? "Check the stopped quest." :
        q.behindStuck?.some(active) ? "Check the blocked quest." :
          "Ichor checks again when the earlier work is done."
    }
  } else if (q.state === "stuck") {
    progress = "Stuck."
    // Recorded failures have a plain status. Keep raw diagnostics in Details, including recognizable legacy failures.
    const cause = inferStuckCause(q)
    const diagnostic = q.events?.some(e => e.what === "stuck") || cause !== "error"
    blocker = (!diagnostic && read(q.why)) || repair || (checks.bad ? "A check failed." : read(s.now)) || "Work cannot continue."
    if (!can("again")) next = "Waiting for the owner."
    else if (!restricted && s.act?.what === "again") {
      next = checks.bad && cause !== "send" && cause !== "live"
        ? "Open Proof to review the failed check, then choose Try again."
        : "Review Developer details before choosing Try again."
    } else next ||= "Review the problem before retrying."
  } else if (q.state === "asking" || q.state === "push?") {
    const release = q.state === "push?"
    progress = release ? "Waiting for a release decision." : "Plan ready."
    blocker = release ? RELEASE_APPROVAL : "Plan approval needed."
    next = !can(release ? "push" : "go") ? "Waiting for the owner." :
      release ? "Review the proof before approving release." : "Review the plan and choose Start or request changes."
    if (release && (repair || checks.bad || checks.pending)) {
      blocker = repair || (checks.bad ? "A check failed." : "Checks pending.")
      next = "Review the outstanding checks before release."
    }
  } else {
    const question = shownQuestions(q)[0]
    const waiting = s.group === "wait" && (q.state !== "posted" || !!q.why || !!status)
    if (q.state === "working") {
      progress = join(report ? "Researching" : retry ? "Retrying" : "In progress",
        own.length ? `${done.length} of ${own.length} tasks done` : "")
      if (!remaining && !report) remaining = read(view?.left.find(l => l.key !== "step-live")?.text)
      if (work) next = "Finish the current task."
    }
    if (question) {
      blocker = question.kind === "approval" ? "Permission needed." : "A question needs an answer."
      next = restricted ? "Waiting for the owner." : "Open the question and answer it."
    } else if (s.needs || waiting || q.wait || (!q.anyway && q.behind?.length) || view?.you) {
      const recoveryHold = !restricted && (isRecoveryReviewWait(q.why) || isRecoveryReviewWait(s.now))
      if (recoveryHold && s.needs) {
        const taskN = recoveryTaskNumber(q.why) ?? recoveryTaskNumber(s.now)
        blocker = read(s.now) || read(view?.you?.text) || (taskN
          ? `Task ${taskN} used all automatic recovery attempts.`
          : "Automatic recovery stopped.")
      } else {
        blocker = read(view?.you?.text) || read(view?.why) || (s.group === "wait" || s.needs ? read(s.now) : "") || read(q.why) || "Waiting to continue."
      }
      if (s.needs || q.wait?.owner || view?.you) {
        next = restricted ? "Waiting for the owner." : (s.needs && read(s.you)) || "Review the decision."
      } else next = isTechnicalHold(q.why) ? "You have nothing to do." : "Work continues when the wait ends."
    } else if (task?.state === "stuck" || repair || checks.bad) {
      blocker = task?.state === "stuck" ? read(task.why) || "A task is stuck." : repair || "A check failed."
      next = retry ? "Finish the repair and repeat the checks." : "Review the issue and repeat the checks."
    } else if (checks.pending && !open.length) {
      remaining = join("Finish the checks.", deferred)
      next = "Wait for the check results."
    }
  }
  if (blocker === progress && stages[q.state]) progress = stages[q.state]!
  if (!connected) {
    progress = join("Last known", progress)
    next = "Reconnect for the latest update."
  }
  return { wish, changed, progress, remaining, blocker, next, proof }
}
