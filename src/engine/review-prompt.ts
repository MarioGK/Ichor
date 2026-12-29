/** The same rules, proof and context for the Angel and for each Seraph. */
import { ichorReviewProof } from "../ichor-review-proof.ts"
import { ICHOR_TSC_ID, needsIchorTypecheck } from "../ichor-typecheck.ts"
import { known, knows } from "../leaders.ts"
import { isFlash } from "../model-sets.ts"
import { formatProofsList } from "../proof-evidence.ts"
import * as prompts from "../prompts.ts"
import { formatProofs } from "../proving.ts"
import type { Project } from "../types.ts"
import { campaignSiblings } from "./cut.ts"
import { branchOf, type Kept, tasksOf } from "./kept.ts"
import { multiRepoJudgeContext } from "./quest-repos.ts"
import { car, riding } from "./turn.ts"

/** The exact version that was tested. */
export function reviewBase(p: Project, q: Kept): string {
  if (needsIchorTypecheck(p)) return q.tested!.commit
  return `origin/${q.tested?.commit !== q.commit && q.tested?.ref ? q.tested.ref : branchOf(q)}`
}

export async function reviewProofs(p: Project, q: Kept, flash: boolean): Promise<string | undefined> {
  const all = await Promise.all((q.proofs ?? []).map(pr =>
    needsIchorTypecheck(p) && pr.id === ICHOR_TSC_ID
      ? ichorReviewProof(pr, q.findings)
      : flash && pr.state === "ok"
      ? formatProofsList([pr], 360, undefined, true)
      : pr.state === "ok" && pr.now?.last && !pr.before && !pr.what.before
      ? formatProofsList([pr], Math.max(240, (pr.what.run?.length ?? 0) + 135))
      : formatProofs([pr], 600)))
  return all.join("\n") || undefined
}

export function reviewPrompt(p: Project, q: Kept, x: { model: string; files: string; proofs?: string; scope?: string; quick?: boolean; seraph?: boolean }): string {
  if (q.small) return prompts.look(p, q, { model: x.model, files: x.files, proofs: x.proofs, scope: x.scope })
  const flash = isFlash(x.model)
  return prompts.judge(p, q, {
    ...x, godNote: q.godNote?.step === "judge" ? q.godNote.text : undefined,
    multiRepo: multiRepoJudgeContext(p, q, tasksOf(q), x.seraph), tasks: flash ? [] : tasksOf(q),
    ...(!flash && { known: known(p, q, { noLeaderNotes: true }), knows: knows(q) }),
    siblings: campaignSiblings(q), with: q.tested?.ref ? q.tested.with.filter(n => n !== q.n) : undefined,
    passed: q.passed, early: !!q.clash, cars: riding(q).map(car), righted: q.testsRighted,
  })
}
