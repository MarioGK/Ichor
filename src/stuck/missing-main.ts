/** Old bare proof checkouts lacked origin/main. Recheck only that failure on its original, single-quest join. */
import type { Kept, KeptTask } from "../engine/kept.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { collectQuestProofs } from "../proof-comparison.ts"
import { readJoin } from "../together.ts"

export function missingMainRetry(q: Kept, tasks: KeptTask[], branch: string) {
  const commit = q.commit
  if (!commit || branch !== "main" || q.mainProofRetry?.commit === commit || q.moved || q.clash || q.ride || q.turn || q.small
    || q.trying?.commits !== `${q.n} ${commit}` || q.left?.findings.length !== 1) return
  const j = readJoin(q.trying.join)
  if (!j || j.head !== commit || j.in.length !== 1 || j.in[0] !== q.n || j.there.length || j.ref || j.newer
    || !sameGitObjectFormat(commit, j.main, j.tree)) return
  const bad = q.proofs?.filter(pr => pr.state === "bad") ?? []
  const pr = bad[0], run = pr?.what.run
  if (bad.length !== 1 || !run?.includes("origin/main") || !pr?.what.before || pr.now?.commit !== commit
    || pr.now.tree !== j.tree || pr.now.error || pr.now.late || ![1, 128].includes(pr.now.code ?? -1)) return
  if (pr.before?.commit !== j.main || pr.before.requested !== j.main || pr.before.from !== commit
    || pr.before.late || pr.before.error || pr.before.code === null) return
  const open = q.findings?.filter(f => f.open && f.weight === "must") ?? []
  const f = open[0]
  if (open.length !== 1 || f?.n !== q.left.findings[0] || !f?.text.startsWith(`$ ${run}\n`)) return
  const log = f.text.split("\nNew log:\n")[1]
  if (!log || !/^fatal: (?:bad revision|ambiguous argument) 'origin\/main(?:\.{2,3}HEAD)?'/m.test(log)) return
  if (!collectQuestProofs(tasks, q.proofs, q.scope).runWants.some(w => w.before && w.run === run)) return
  return { commit, run }
}
