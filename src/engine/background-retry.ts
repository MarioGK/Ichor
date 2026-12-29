import { run } from "../servers.ts"
import { get } from "../store.ts"
import { answer, type ThreadShown } from "../t3.ts"
import type { Project, Server } from "../types.ts"
import { commandTerminal } from "../worker-terminal-probe.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { readableWorker } from "./worker-terminal.ts"

let probe: string | undefined

/** The missing push already cost a normal try. Only an independently attributed
 * command notification may account for a later completed turn. */
export function commandRetry(p: Project, q: Kept, t: KeptTask, s: Server, d: ThreadShown) {
  const r = t.run, th = d.thread, msg = d.messages?.at(-1), claim = t.providerRecovery
  if (!r?.ended || !r.branch || r.server !== s.id || s.rented || !s.load?.online || !readableWorker(s, p) ||
      r.thread !== th.threadId || r.branch !== th.branch || r.repo || r.asked || r.toolAsking || (r.seenCount ?? 0) !== 0 ||
      t.tries !== 1 || t.tried?.length !== 1 || (t.role !== "repair" && t.role !== "builder") || t.retryRun || t.parked ||
      t.together || t.repo || t.workerStart || t.failedRepair || t.repairEvidence || t.retainedRental || t.commit || t.sleepCopy ||
      !claim || claim.stop || claim.attempts !== 0 || claim.branch !== r.branch || claim.server !== r.server ||
      claim.thread !== r.thread || claim.started !== r.started || (claim.runId && claim.runId !== th.latestRunId) ||
      th.runCount !== 2 || th.status !== "completed" || th.activeRunId !== null || th.pendingRequestCount !== 0 ||
      !th.worktreePath || !th.projectId || !th.createdAt || !th.latestRunId || msg?.role !== "assistant" ||
      msg.runId !== th.latestRunId || !msg.text || answer<{ done?: unknown }>(msg.text)?.done !== true) return
  const why = `The branch ${r.branch} was not pushed.`
  const failure = q.events?.findLast(e => e.n === t.n && e.what === "again")
  if (t.why !== why || t.tried[0] !== why || failure?.cause !== "fault" || failure.server !== r.server ||
      failure.model !== r.model || failure.why !== why || failure.at < r.ended) return
  const eligible = () => {
    const now = get("quest", q.id) as Kept | undefined, host = get("server", s.id)
    return !!now && now.project === p.id && eligibleBuilder(now, t) && !now.voiceHold && !now.voiceLaunch &&
      !now.help?.mustAsk && !now.help?.pending && !now.planHold && !now.questions?.some(x => x.state === "open") &&
      !(now.behind?.length && !now.anyway) && !now.workerStart && !now.retainedCheckouts &&
      now.events?.findLast(e => e.n === t.n && e.what === "again") === failure &&
      !!host?.load?.online && !host.rented && readableWorker(host, p) && host.agent?.joined === s.agent?.joined
  }
  if (!eligible()) return
  const env = { ID: p.id, THREAD: r.thread, BRANCH: r.branch, VERIFY_WORK: th.worktreePath, PROJECT: th.projectId,
    START: String(r.started), END: String(r.ended), FAULT: String(failure.at), CREATED: th.createdAt, UPDATED: th.updatedAt,
    RUN_ID: th.latestRunId, REPLY: new Bun.CryptoHasher("sha256").update(msg.text).digest("hex") }
  return async () => {
    if (!eligible()) return
    const result = await run(s, probe ??= commandTerminal(answer), env, "", 30_000).catch(() => undefined)
    return result?.ok && !result.lost && eligible() ? /^@terminal ([a-f0-9]{16})$/.exec(result.out.trim())?.[1] : undefined
  }
}
