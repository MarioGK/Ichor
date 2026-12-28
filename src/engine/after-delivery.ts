import { afterLanding, finishAfter } from "../after.ts"
import { checkKey, coveredChecks } from "../merged-checks.ts"
import { checksAll } from "../proving.ts"
import { hide } from "../secret.ts"
import type { Joined } from "../together.ts"
import type { Project, Proof, Prove } from "../types.ts"
import { tellChat } from "../waits.ts"
import { hash } from "./kept.ts"

export function deliveryChecks(p: Project, commit: string, proofs: Proof[], joined?: Joined) {
  const checks = proofs.filter(pr => pr.state === "waits" && checksAll(pr.what.run ?? "")).map(pr => pr.what)
  const key = (what: Prove) => checkKey(what, joined)
  // Resolve the known-check fallback before removing coverage. An empty remainder must not bring it back.
  const after = afterLanding(p, commit, checks, Date.now(), key)
  if (!after || !joined) return after
  const covered = coveredChecks(joined.tree, proofs, joined)
  const done = (item: { commit: string; run: Prove }) => item.commit === commit && covered.has(key(item.run))
  const pending = after.pending?.filter(item => !done(item))
  const remaining = { ...after, pending: pending?.length ? pending : undefined }
  return remaining.state === "waits" && !remaining.attempt && !remaining.interrupted && done(remaining) ? finishAfter(remaining, "ok") : remaining
}

/** Match only the full Ichor suite, including its direct and install-first forms. */
export function ichorSuite(what: Prove) {
  const run = "bun run check"
  return checkKey(what, { checks: [run], checkScript: "bun deploy/check.ts" }) === checkKey({ run })
}

export function reportFailure(p: Project, text: string, incomplete = false) {
  const a = p.after!
  // Use the check identity, not its output. Replaying a result after a restart
  // must neither duplicate the notice nor reopen a repair that someone closed.
  const id = `check-${p.id}-${a.commit}-${hash(checkKey(a.run))}`
  const verdict = incomplete ? "A check did not finish after release." : "A check failed after release."
  const report = `${verdict} No repair has started. Ask for a fix if you want one.\nCommit ${a.commit}, expected exit ${a.run.exit ?? 0}\n${hide(text)}`
  tellChat(id, p.id, report, { ownerOnly: true })
  return id
}
