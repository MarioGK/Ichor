/** Only the failed check supplies work. A question can rule recovery out, never supply scope or permission. */
import type { Kept, KeptTask } from "../engine/kept.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { isInconclusiveRun } from "../proof-evidence.ts"
import { repairDependenciesReady, withinRepairScope } from "../repair-policy.ts"
import { reviewDecision } from "../review-only.ts"
import { hide } from "../secret.ts"
import { repairBlocked } from "./repair.ts"

// The persisted card and the God’s two-line chat can paraphrase one another.
// Accept only a factual check report and a single choice to investigate or wait.
const facts = new Set(`a an the this that at in on and or when now still latest newly immediately
  desktop mobile browser phone tablet working delivery planning animation rapid post posted quest
  reaction test check proof release regression status frame visible readable no recorded enters
  failed failing fails was is has been found`.split(/\s+/))
const investigate = /^(?:should|can|may|could) (?:i|we|ichor) (?:(?:investigate|diagnose|fix|repair|retry|recheck|rerun)(?: and (?:fix|repair|rerun))? (?:this|the)(?: (?:failed|failing|specific|current|latest|mobile|desktop|browser|phone|rapid-post|animation|release|test|check|proof)){0,4} (?:failure|regression|test|check|proof)|proceed with (?:a|one) supervised repair)(?: under supervision)?(?:,? or (?:keep|leave) (?:it|this quest|quest (\d+)) (?:paused|on hold))?\?$/i

export function checkRepairQuestion(q: Kept, raw: string): boolean {
  if (!raw || raw.length > 600) return false
  const text = raw.toLowerCase().trim().replace(/\s+/g, " ").replace(new RegExp(`^quest ${q.n}: `), "")
  const parts = text.split(/\. /)
  const match = investigate.exec(parts.pop()!)
  if (!match || (match[1] && Number(match[1]) !== q.n)) return false
  return parts.every(sentence => /^(?:a|the|this) /.test(sentence) && /\b(?:failed|failing|fails|recorded|found)\b/.test(sentence)
    && sentence.split(/[ ,]+/).every(word => facts.has(word) || /^\d{3,4}px$/.test(word)))
}

export function checkRepairAllowed(q: Kept, tasks: KeptTask[]): boolean {
  if (q.recoveredRelease || q.backWanted || q.wait || q.planHold || q.voiceHold || q.before || q.closed || q.joined
    || q.ride || q.turn?.with?.length || q.help?.repairKey || q.help?.tried?.some(t => t.n === q.help?.n)
    || (q.flashFailures?.commit === q.commit && q.flashFailures?.stop) || reviewDecision(q, tasks)
    || Object.values(q.repos ?? {}).some(r => r.landing)
    || repairBlocked(q) || !withinRepairScope(q) || !repairDependenciesReady(q, tasks)) return false
  const active = (list = q.proofs) => list?.some(pr => pr.state === "runs" || pr.state === "waits")
  return !active() && !tasks.some(t => t.providerRecovery || t.run && !t.run.ended || active(t.proofs))
}

/** A previous pass can precede a failed release check. Correlate every remaining
 * finding with independent command output on that same, still-unpublished revision. */
export function verifiedCheckRepair(q: Kept): boolean {
  const { commit, left, proofs = [] } = q
  if (!commit || !left?.findings.length || left.tested === false || (q.passed && q.passed !== commit)) return false
  const failed = proofs.filter(pr => pr.state === "bad")
  if (failed.length !== left.findings.length || new Set(left.findings).size !== failed.length) return false
  const commands = new Set<string>()
  for (const n of left.findings) {
    const matching = q.findings?.filter(f => f.n === n)
    const f = matching?.[0]
    if (!f || matching?.length !== 1 || !f.open || f.weight !== "must" || !f.rounds.includes(q.round)) return false
    const [command, result] = f.text.split("\n", 2)
    const pr = failed.find(x => x.what.run && command === "$ " + hide(x.what.run).replace(/\r?\n/g, " "))
    const run = pr?.now
    if (!pr || !command || commands.has(command) || !run || run.commit !== commit || !sameGitObjectFormat(commit, run.tree)
      || (run.requested && sameGitObjectFormat(commit, run.requested) && run.requested !== commit)
      || run.code === (pr.what.exit ?? 0) || isInconclusiveRun(run, pr.what.exit)
      || !result?.startsWith(`Now: exit ${run.code} `) || !result.includes(`[commit ${commit.slice(0, 8)}`)) return false
    commands.add(command)
  }
  return true
}
