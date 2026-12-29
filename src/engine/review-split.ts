/** Divides one full review between Angels and puts their answers together again. Decides only, waits for nothing. */
import type { LaneAnswer } from "../review-lanes.ts"
import type { wishesOf } from "../prompts.ts"
import { flashObservation } from "./flash-verdict.ts"
import { clean, FINDINGS_MAX, list, texts } from "./kept.ts"

type Wishes = ReturnType<typeof wishesOf>
export type Share = { wishes: number[]; repo?: string }
/** The Angel of the quest and at most two beside it. */
export const REVIEWERS_MOST = 3

/** The first share is for the Angel of the quest. One share means that nothing is divided. */
export function shares(wishes: Wishes, known: ReadonlySet<number>, repos: string[] = [], most = REVIEWERS_MOST): Share[] {
  const all = wishes.map(w => w.n)
  if (repos.length > 1) {
    const out: Share[] = Array.from({ length: Math.min(most, repos.length) }, () => ({ wishes: all }))
    // More repositories than Angels: the first one reads the rest too.
    for (const [i, repo] of repos.entries()) if (i && i < out.length) out[i]!.repo = repo
    return out
  }
  // The goal often repeats the first words. The same sentence is looked at once.
  const same = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase()
  const groups = [...Map.groupBy(wishes.filter(w => !known.has(w.n)), w => same(w.text)).values()].map(g => g.map(w => w.n))
  const count = Math.min(most, groups.length)
  if (count < 2) return [{ wishes: all }]
  const out: Share[] = Array.from({ length: count }, () => ({ wishes: [] }))
  groups.forEach((g, i) => out[i % count]!.wishes.push(...g))
  // What was seen before is still for the one who signs for the whole.
  out[0]!.wishes = [...out[0]!.wishes, ...all.filter(n => known.has(n))].sort((a, b) => a - b)
  for (const s of out) s.wishes.sort((a, b) => a - b)
  return out
}

const names = (ns: number[]) => `${ns.length === 1 ? "wish" : "wishes"} ${ns.join(", ")}`

/** `others` are the shares that really started. The rest stays with the Angel of the quest. */
export function leadText(all: number[], others: Share[]): string | undefined {
  if (!others.length) return
  const repos = others.flatMap(o => o.repo ?? [])
  if (repos.length) return `Other independent Angels read ${repos.join(", ")} at the same time. Read every other repository yourself, and how the repositories work together. Ichor passes the quest only when all of you do.`
  const gone = new Set(others.flatMap(o => o.wishes)), mine = all.filter(n => !gone.has(n))
  return `Other independent Angels check ${names([...gone].sort((a, b) => a - b))} at the same time. You check ${names(mine)}, every previous blocker, and that the parts work together. This replaces "per wish" below: give "asked" only for ${names(mine)}. Ichor passes the quest only when all of you do.`
}
export function shareText(s: Share): string {
  const what = s.repo ? `the repository ${s.repo}: read only its diff and check what each wish needs from it. If a wish needs nothing from it, give "there":true and say so` : names(s.wishes)
  return `You are one of several independent Angels of this review. Check only ${what}. This replaces "per wish" below: give "asked" only for ${names(s.wishes)}, each with what you saw. Another Angel checks the rest and answers previous blockers. Report every blocker that you see, wherever it is. Do not ask questions: what you cannot decide, leave out. "shots" stays [].`
}

/** What is kept of an answer. Too much to keep is no answer. */
export function laneAnswer(a: Record<string, unknown>): LaneAnswer | undefined {
  const evidence = texts(typeof a.evidence === "string" ? [a.evidence] : a.evidence, 20, 500)
  const out = { passed: a.passed === true, evidence, asked: list(a.asked, FINDINGS_MAX) as unknown[], findings: [...list(a.findings, FINDINGS_MAX), ...list(a.problems, FINDINGS_MAX)] as unknown[] }
  return typeof a.passed === "boolean" && JSON.stringify(out).length <= 60_000 ? out : undefined
}

type Row = { of?: unknown; there?: unknown; saw?: unknown; live?: unknown; proof?: unknown }
const rowsOf = (raw: unknown) => list(raw, FINDINGS_MAX) as Row[]

/** A pass counts only when each wish of the share was seen. */
export function covers(s: Share, a: LaneAnswer): boolean {
  return s.wishes.length > 0 && s.wishes.every(n => {
    const rows = rowsOf(a.asked).filter(r => r?.of === n)
    return rows.length === 1 && (rows[0]!.there === true || rows[0]!.live === true) && flashObservation(clean(rows[0]!.saw, 1_000))
  })
}

/** One answer from all. A wish that several looked at is there only when each of them saw it. */
export function together<T extends { passed?: unknown; evidence?: unknown; asked?: unknown; findings?: unknown }>(lead: T, others: LaneAnswer[]): T {
  if (!others.length) return lead
  const rows = new Map<unknown, Row>()
  for (const raw of [lead.asked, ...others.map(o => o.asked)]) for (const r of rowsOf(raw)) {
    if (!r || typeof r !== "object") continue
    const key = r.of ?? r, had = rows.get(key)
    if (!had) { rows.set(key, r); continue }
    const bad = [had, r].find(x => x.there !== true && x.live !== true) ?? [had, r].find(x => x.there !== true)
    rows.set(key, bad ?? { ...had, saw: `${clean(had.saw, 490)} ${clean(r.saw, 490)}`.trim(), proof: [...new Set([...list(had.proof, 20), ...list(r.proof, 20)])] })
  }
  return {
    ...lead,
    passed: lead.passed === true && others.every(o => o.passed),
    evidence: [...texts(typeof lead.evidence === "string" ? [lead.evidence] : lead.evidence, 20, 500), ...others.flatMap(o => o.evidence)].slice(0, 20),
    asked: [...rows.values()],
    findings: [...list(lead.findings, FINDINGS_MAX), ...others.flatMap(o => o.findings)].slice(0, FINDINGS_MAX),
  }
}
