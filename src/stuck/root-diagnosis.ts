/** Stable causes from engine records. A model's proposed action, free-form
 * question or repository output alone never authorizes posting a quest. */
import { failedParts } from "../engine/findings.ts"
import type { Kept } from "../engine/kept.ts"
import { isInconclusiveRun, verdict } from "../proof-evidence.ts"
import type { RepairDiagnosis } from "../repair-policy.ts"
import { looksSecret } from "../secret.ts"
import { logRepeatCause } from "./repeat-cause.ts"
import { ichorWorkspace } from "../suggest.ts"
import type { Project, Task } from "../types.ts"

export type Defect = RepairDiagnosis & { target: Project; command?: string; at: number }

const protectedText = /model|provider|quota|credential|password|secret|token|access|permission|auth|billing|spend|delet|deploy|release|approval|migrat|\(hidden\)/i
const digest = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex")

// These complete messages come from t3.ts before dispatch. A server name or
// the size of an oversized prompt changes between reports of the same defect.
function dispatch(why: string) {
  const overflow = /^The message has (\d+) characters, and an agent takes at most 120000\.$/.exec(why)
  if (overflow && Number(overflow[1]) > 120000) return {
    key: "dispatch:message-size", cause: "Handle oversized agent messages",
    evidence: "Dispatch refused a message over 120000 characters. Reproduce with 120001 characters and preserve all instructions and evidence.",
  }
  if (/^The server [\w.-]+ does not list its agents\.$/.test(why)) return {
    key: "dispatch:agent-list", cause: "Recover when a worker cannot list agents",
    evidence: "Repeated agent discovery failed before dispatch. Reproduce with an unavailable thread list and prevent duplicate launches.",
  }
  const error = /^(?:TypeError: )?([A-Za-z_$][\w$]*(?:\.[\w$]+){1,5}) is not a function$/.exec(why)
  if (error && !protectedText.test(why) && !looksSecret(why)) return {
    key: "dispatch:call:" + digest(error[1]!), cause: "Repair an invalid engine function call",
    evidence: `The engine repeatedly reported a missing function at ${error[1]}. Reproduce the failing call before changing it.`,
  }
}

// Accept only a single concrete, repeated failing check with independent run
// evidence on the affected commit. Never copy arbitrary log lines into a goal.
function recurringCheck(q: Kept) {
  const bad = q.proofs?.filter(pr => pr.state !== "ok")
  const proof = bad?.[0], run = proof?.now, command = proof?.what.run
  if (bad?.length !== 1 || !proof || proof.state !== "bad" || !run || !q.commit || !/^[0-9a-f]{40,64}$/.test(q.commit) || run.commit !== q.commit
    || run.code === 0 || isInconclusiveRun(run) || proof.what.exit || !command || !q.testRounds
    || !/^(?:bun (?:run check|test|deploy\/tests\/[\w-]+\.ts)|npm test|pnpm test|cargo test|go test \.\/\.\.\.|pytest)$/.test(command)
    || protectedText.test(command.replace("deploy/tests/", "") + " " + run.last) || looksSecret(run.last)) return
  const signature = [...failedParts(run.last)].sort()
  if (!signature.length || !/^(?:FAIL\b|Failed: |\(fail\)|✗|×|\w*error:)/im.test(run.last)) return
  // Each run's elapsed time and commit can give the same failing assertion
  // a new finding number. Compare the tested command and failure signatures.
  const matching = q.findings?.filter(f => {
    if (f.weight !== "must" || !f.text.startsWith("$ " + command + "\nNow: ")
      || protectedText.test(f.text.slice(command.length + 2)) || looksSecret(f.text)) return false
    const parts = failedParts(f.text)
    return parts.size === signature.length && signature.every(part => parts.has(part))
  })
  const finding = matching?.find(f => f.open && q.left?.findings?.includes(f.n) && f.rounds.includes(q.round))
  if (!finding || !matching?.some(f => f.rounds.some(n => n > 0 && n < q.round))) return
  return {
    key: "check:" + digest(JSON.stringify([command, signature])), command,
    cause: `Repair recurring failure in ${command}`,
    evidence: `The same check failed in multiple rounds. Reproduce finding ${finding.n} on the saved quest branch at ${q.commit}. Run ${command} on the repair as well.`,
  }
}

export function diagnoseDefect(p: Project, q: Kept, task?: Task): Defect | undefined {
  const e = q.events?.findLast(x => ["stuck", "resumed", "pushing", "delivered", "stopped"].includes(x.what))
  if (e?.what !== "stuck" || !q.why || e.why !== q.why.slice(0, 300).trim()) return
  const action = "Keep saved work and repeat the failed step with its original checks after independent verification."
  if (e.cause === "rounds" && !task) {
    const check = recurringCheck(q)
    if (!check) return
    const result = { ...check, key: "root:" + check.key, target: p, at: e.at, action }
    logRepeatCause({ project: q.project, n: q.n, source: "root-diagnosis", cause: "rounds", key: result.key, outcome: "repair" })
    return result
  }
  if (e.cause !== "error" || q.left || q.proofs?.some(pr => pr.state !== "ok")) return
  const why = task?.why ?? q.why
  if (task) {
    const errors = /^Task (\d+) failed after (\d+) errors: (.+)$/.exec(q.why)
    if (!errors || Number(errors[1]) !== task.n || Number(errors[2]) < 2 || errors[3] !== why || task.tried?.at(-1) !== why) return
  }
  const fault = dispatch(why)
  const target = fault && ichorWorkspace()
  if (!fault || !target) return
  const result = { ...fault, key: "root:" + fault.key, target, at: e.at, action }
  logRepeatCause({ project: q.project, n: q.n, source: "root-diagnosis", cause: "error", key: result.key, outcome: "repair" })
  return result
}

/** A delivered review, bypassed release or unrelated passing command is not
 * proof. The tested join can differ from the Angel's quest branch commit. */
export function verifiedRepair(r: Kept, d: Defect) {
  if (r.state !== "delivered" || !r.pushed || !r.commit || !r.passed || r.provedCommit !== r.passed
    || r.reviewOnly || r.report || r.broke || r.undo || r.backWanted || !r.ended || r.ended < d.at
    || !r.events?.some(e => e.what === "passed") || r.events.findLast(e => e.what === "delivered") === undefined
    || r.proofs?.some(pr => pr.state === "bad" || pr.state === "waits" || pr.state === "runs")) return false
  const passed = r.proofs?.filter(pr => pr.state === "ok" && pr.what.run && pr.now && pr.now.code === 0
    && pr.now.commit === (r.tested?.commit ?? r.passed) && verdict(pr.what, pr.now, pr.before).state === "ok")
  return !!passed?.some(pr => pr.what.before && pr.before && pr.before.commit !== pr.now?.commit)
    && (!d.command || passed.some(pr => pr.what.run === d.command))
}
