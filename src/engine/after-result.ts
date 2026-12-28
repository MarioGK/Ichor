import type { After } from "../after.ts"
import { finishAfter } from "../after.ts"
import { checkKey } from "../merged-checks.ts"
import { proofText } from "../proving.ts"
import { hide } from "../secret.ts"
import { confirmWrite, get, manualOnly, save } from "../store.ts"
import type { Project, Proof } from "../types.ts"
import { reportFailure } from "./after-delivery.ts"

/** Re-read the tail after every wait. A later release may append to the same head. */
export function currentAfter(id: string, head: After) {
  const p = get("project", id), a = p?.after
  if (manualOnly || !p || p.archived || a?.state !== "waits" || a.at !== head.at || a.commit !== head.commit
    || checkKey(a.run) !== checkKey(head.run) || a.run.minutes !== head.run.minutes
    || a.attempt?.id !== head.attempt?.id || a.attempt?.server !== head.attempt?.server
    || a.attempt?.started !== head.attempt?.started || a.attempt?.limitSec !== head.attempt?.limitSec
    || a.attempt?.retry !== head.attempt?.retry || a.interrupted?.at !== head.interrupted?.at
    || a.interrupted?.started !== head.interrupted?.started) return
  return { ...p, after: a }
}

export async function completeAfter(p: Project, head: After, verdict: "ok" | "bad", text?: string, incomplete = false) {
  const now = currentAfter(p.id, head)
  if (!now) return
  if (text !== undefined) await confirmWrite("message", reportFailure(now, text, incomplete))
  const latest = currentAfter(p.id, head)
  if (latest) save("project", { ...latest, after: finishAfter(latest.after, verdict) })
}

export function interruptedAfter(p: Project, head: After, suite: boolean, code: number | null, text: string) {
  const now = currentAfter(p.id, head)
  if (!now || !head.attempt) return
  if (suite && !head.attempt.retry && !head.interrupted) {
    save("project", { ...now, after: { ...now.after, attempt: undefined, yielding: undefined, on: undefined,
      interrupted: { at: Date.now(), server: head.attempt.server, code } } })
  } else return completeAfter(p, head, "bad", text, true)
}

export async function acceptAfter(p: Project, head: After, suite: boolean, pr: Proof) {
  const run = pr.now
  if (!currentAfter(p.id, head) || !head.attempt || (pr.state !== "ok" && pr.state !== "bad")
    || pr.what.run !== hide(head.run.run ?? "") || (pr.what.exit ?? 0) !== (head.run.exit ?? 0)
    || (run && (run.commit !== head.commit || run.server !== head.attempt.server))
    || (pr.state === "ok" && (!run || run.error || run.late || run.code !== (head.run.exit ?? 0)))) return false
  if (pr.state === "ok") await completeAfter(p, head, "ok")
  else if (suite && run && !run.error && (run.late || run.code === null || [130, 137, 143].includes(run.code))) {
    await interruptedAfter(p, head, suite, run.code, head.interrupted ? await proofText(pr, 6_000) : "")
  } else await completeAfter(p, head, "bad", await proofText(pr, 6_000))
  return true
}
