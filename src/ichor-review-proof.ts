import { canResumeReview, FLASH_BRANCH } from "./angel-review.ts"
import { matchesReviewGroup } from "./engine/review-checkpoint.ts"
import type { Kept } from "./engine/kept.ts"
import { ICHOR_TSC_ID, sameGitObjectFormat, validIchorTypecheck } from "./ichor-typecheck.ts"
import { isFlash } from "./model-sets.ts"
import { read } from "./media.ts"
import { readRunBody } from "./proof-evidence.ts"
import { clean } from "./quest-text.ts"
import { reviewCommits } from "./seraphim.ts"
import { get } from "./store.ts"
import type { Finding, Proof, Run } from "./types.ts"

// A batch can differ from the quest branch. A replacement receipt for the
// same checkout must also go to a fresh Angel.
export function candidate(q: Kept) {
  const t = q.tested
  if (q.short || !t || !Array.isArray(t.with) || !t.with.includes(q.n) ||
      !q.commit || q.commit !== q.provedCommit ||
      !sameGitObjectFormat(q.commit, t.commit, t.tree) ||
      !validIchorTypecheck(q.proofs, t.commit, t.tree) || (q.reviewCheckpoint && !matchesReviewGroup(q))) return
  const receipt = q.proofs!.find(p => p.id === ICHOR_TSC_ID)!.now!.key
  const commits = reviewCommits(q)
  return JSON.stringify([q.id, q.round, !!q.small, q.commit, t.commit, t.tree, t.ref, t.base, t.with, receipt, q.reviewTask, q.reviewCheckpoint?.local, ...(commits ? [commits] : [])])
}

export function currentReview(q: Kept, expected: Run | undefined = q.judge) {
  const run = q.judge
  const server = run ? get("server", run.server) : undefined
  return !!run && !run.ended && isFlash(run.model) && canResumeReview(run, server) &&
    run.branch === `ichor/q${q.n}${FLASH_BRANCH}${q.starts}` && "reviewedThread" in run && run.reviewedThread === run.thread &&
    "candidate" in run && typeof run.candidate === "string" && run.candidate === candidate(q) &&
    !!expected && "candidate" in expected && expected.candidate === run.candidate
}

/** Keep the observed commit and compiler output outside Flash's compact command summary. */
export async function ichorReviewProof(proof: Proof, findings?: readonly Finding[]) {
  const run = proof.now!
  const command = proof.what.run!
  const output = clean(await readRunBody(run, read), 1_500)
  // testFailed stores proofText, including its command header, even after a finding closes.
  const earlier = (findings ?? []).filter(f => f.text.split("\n", 1)[0] === `$ ${command}`)
    .slice(-3).reverse().map(f => clean(f.text, 1_500)).join("\n")
  return [
    `[${proof.id}] $ ${command} — commit ${run.commit}, tree ${run.tree}, exit ${run.code}`,
    `Current TypeScript diagnostics: ${output || "none"}`,
    ...(earlier ? [`Earlier TypeScript failures (previous candidates only):\n${earlier}`] : []),
  ].join("\n")
}
