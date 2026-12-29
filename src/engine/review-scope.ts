/** What an Angel leaves for the next one: the commit it reviewed and what it saw there. It never replaces a verdict. */
import { verifiedChecks } from "../angel-blockers.ts"
import type { wishesOf } from "../prompts.ts"
import type { Quest } from "../types.ts"
import { flashObservation } from "./flash-verdict.ts"
import { clean, hash, type Kept } from "./kept.ts"

type Wishes = ReturnType<typeof wishesOf>
export type Reviewed = { commit: string; round: number; seen: { wish: string; saw: string; proofs: string[]; checks?: string[] }[]; /** Areas that a check has finished. */ areas?: string[] }

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SEEN_MAX = 20

/** Keeps only what was observed to work. The wish is kept by its words, so a changed wish is looked at again. */
export function reviewed(q: Kept, wishes: Wishes, asked: Quest["asked"]): Reviewed | undefined {
  if (!q.commit || !COMMIT.test(q.commit)) return
  const seen: Reviewed["seen"] = [], checked = verifiedChecks(q)
  for (const w of wishes) {
    const rows = asked?.filter(a => a.of === w.n) ?? []
    const saw = clean(rows[0]?.saw, 400)
    if (rows.length !== 1 || !rows[0]!.there || !flashObservation(saw)) continue
    const cited = rows[0]!.proofs ?? []
    const proofs = [...new Set(cited.filter(id => checked.has(id)))]
    if (cited.length && (!proofs.length || cited.some(id => !checked.has(id) && q.proofs?.some(p => p.id === id)))) continue
    seen.push({ wish: hash(w.text), saw, proofs, checks: proofs.map(id => checked.get(id)!) })
    if (seen.length === SEEN_MAX) break
  }
  return { commit: q.commit, round: q.round, seen }
}

/** Every wish was either seen to work or is a named blocker, so only the repair is left to look at. Late, it is asked for its answer sooner. */
export function narrowReview(q: Kept, wishes: Wishes, multiRepo = false): boolean {
  const last = q.reviewed
  if (!last || multiRepo || !q.commit || last.commit === q.commit || !COMMIT.test(last.commit) || !COMMIT.test(q.commit)) return false
  const known = verifiedObservations(q, wishes)
  const blocked = new Set(q.findings?.filter(f => f.open && f.weight === "must").flatMap(f => f.wishes ?? []))
  return !!wishes.length && wishes.every(w => blocked.has(w.n) || known.has(w.n))
}

/** Planning, scope and timing all use the same evidence. A single surviving ID cannot stand for several checks. */
export function verifiedObservations(q: Kept, wishes: Wishes) {
  const known = new Map<number, Reviewed["seen"][number]>()
  if (!q.reviewed || !COMMIT.test(q.reviewed.commit)) return known
  const passing = verifiedChecks(q)
  for (const w of wishes) {
    const key = hash(w.text)
    const s = q.reviewed.seen.find(x => x.wish === key && flashObservation(x.saw) &&
      x.proofs.every((id, i) => passing.has(id) && x.checks?.[i] === passing.get(id)))
    if (s) known.set(w.n, s)
  }
  return known
}

/** Points the next Angel at what changed since. With several repositories one commit says too little, so all is reviewed. */
export function reviewScope(q: Kept, wishes: Wishes, multiRepo = false): string | undefined {
  const last = q.reviewed
  if (!last || multiRepo || !COMMIT.test(last.commit) || !q.commit || !COMMIT.test(q.commit)) return
  const observed = verifiedObservations(q, wishes)
  const known: string[] = [], full: number[] = []
  for (const w of wishes) {
    const s = observed.get(w.n)
    if (!s) { full.push(w.n); continue }
    const ids = s.proofs
    known.push(`- Wish ${w.n}: ${s.saw}${ids.length ? ` [${ids.join(", ")}]` : ""}`)
  }
  return [
    last.commit === q.commit ? `Another Angel already checked a part of this same commit.` : `An earlier Angel reviewed commit ${last.commit}. Review git diff ${last.commit}..${q.commit} and every path it can affect. If git merge-base --is-ancestor ${last.commit} ${q.commit} fails, ignore this section and review the whole change.`,
    ...(known.length ? [`Observed at that commit. ${last.commit === q.commit ? "Reuse it" : "Where the diff leaves the path unchanged, reuse it"} and repeat the fact in "saw". Otherwise check it again:`, ...known] : []),
    ...(full.length ? [`Check in full: ${full.length === 1 ? "wish" : "wishes"} ${full.join(", ")}.`] : []),
  ].join("\n")
}
