/**
 * Which checks of finished parts are still required. A smaller cut moves work to another quest, and the checks of that work go
 * with it: 26 December 2026, quest 38 ran a comparison that its plan had left out, again and again. What was declared and what it
 * said stays where it is; only what is required changes. Pure.
 */
import { hide } from "./secret.ts"
import type { Finding, Happened, Proof, Prove, Task } from "./types.ts"

export type ProofScope = {
  /** Parts that were finished before the cut. Only what they declare can be superseded; later parts and repairs stay whole. */
  tasks: number[]
  /** proveKey() of each check that is no longer required of them. */
  retired: string[]
  /** What the superseded checks had said, as evidence. Never run and never enforced. */
  history: Proof[]
}

type Part = Pick<Task, "n" | "state" | "role" | "prove" | "proofs">

export function proveKey(what: Prove, n?: number): string {
  if (what.run) return `run:${what.run}|${what.exit ?? 0}`
  if (what.picture) return `pic:${n ?? 0}:${what.picture}`
  return `page:${what.page ?? ""}`
}

/** What is still required of what part `n` declares. */
export function required(scope: ProofScope | undefined, n: number | undefined, wants: readonly Prove[]): Prove[] {
  if (!scope || n === undefined || !scope.tasks.includes(n)) return [...wants]
  return wants.filter(w => !scope.retired.includes(proveKey(w, n)))
}

const nameOf = (w: Prove) => w.run ?? w.picture ?? w.page ?? ""
/** An entry that is one declaration and nothing else, with or without the marks of Markdown. Words around it make it prose. */
const exact = (s: string) => s.trim().replace(/^-\s+/, "").replace(/^`([^`]+)`(?:\s+\[[^\]]*\])?\.?$/, "$1").replace(/^\$\s+/, "").trim()
const declared = (t: Part): Prove[] => [...(t.prove ?? []), ...(t.proofs ?? []).map(p => p.what)]
const namesOf = (tasks: readonly Part[]) => new Set(tasks.flatMap(t => declared(t).map(nameOf)))

/** The checks of the finished parts, one line each, as the Leader names them in "keep". */
export const finishedChecks = (tasks: readonly Part[]) => [...namesOf(tasks.filter(t => t.state === "done"))].join("\n")

export const KEEP_RULE = `"keep" lists, word for word, the command, picture or page of each check of a finished task that still proves what stays here. Every other check of a finished task is no longer required. [] when none stays.`

/** Why the Leader's "keep" cannot be taken, or nothing. */
export function keepProblem(tasks: readonly Part[], keep: unknown): string | undefined {
  const known = namesOf(tasks.filter(t => t.state === "done"))
  if (!known.size) return
  if (!Array.isArray(keep)) return `The smaller plan needs "keep": the checks of finished tasks that stay, or [] when none does`
  const unknown = keep.find(k => typeof k !== "string" || !known.has(exact(k)))
  if (unknown !== undefined) return `"keep" names a check that no finished task declared: ${String(unknown).slice(0, 200)}`
}

/** The scope of a cut that is accepted now. `tasks`: all parts as they are before unfinished ones are removed. */
export function cutScope(x: { tasks: readonly Part[]; keep: readonly string[]; tests: readonly string[]; had?: readonly Proof[]; before?: ProofScope }): ProofScope {
  const done = x.tasks.filter(t => t.state === "done")
  const retained = new Set([...x.keep, ...x.tests].map(exact))
  const retired = new Set<string>()
  // A check that an earlier cut retired comes back only when this one names it.
  const named = new Set(x.tasks.flatMap(t => declared(t).filter(w => retained.has(nameOf(w))).map(w => proveKey(w, t.n))))
  for (const key of x.before?.retired ?? []) if (!named.has(key)) retired.add(key)
  for (const t of done) for (const w of declared(t)) if (!retained.has(nameOf(w))) retired.add(proveKey(w, t.n))
  const said = [...(x.before?.history ?? []), ...(x.had ?? []), ...x.tasks.flatMap(t => t.proofs ?? [])]
  const history = new Map(said.filter(p => retired.has(proveKey(p.what, p.n)) && (p.now || p.before || p.shot || p.status !== undefined))
    .map(p => [`${proveKey(p.what, p.n)} ${p.now?.key ?? ""}`, p]))
  return { tasks: [...new Set([...(x.before?.tasks ?? []), ...done.map(t => t.n)])], retired: [...retired], history: [...history.values()] }
}

type Older = { rest?: object; plan?: { tests?: string[] }; events?: Happened[]; proofs?: Proof[] }

/**
 * The scope of a cut that was accepted before scopes were kept. Only a cut records "movedFindings"; the last plan is the one in
 * force, and its tests name what stays. Only commands are superseded, and nothing when the plan names none of them exactly.
 */
export function olderScope(q: Older, tasks: readonly Part[]): ProofScope | undefined {
  if (!q.rest || !("movedFindings" in q.rest) || !q.rest.movedFindings) return
  const events = q.events ?? [], planned = events.findLastIndex(e => e.what === "planned")
  if (planned < 0) return
  const earlier = new Set(events.slice(0, planned).flatMap(e => e.what === "done" && e.n !== undefined ? [e.n] : []))
  const known = namesOf(tasks.filter(t => t.state === "done"))
  const listed = (q.plan?.tests ?? []).map(exact).filter(s => known.has(s))
  if (!listed.length) return
  // A repair made after the cut may name a superseded command only because that one still ran and failed.
  const covered = tasks.filter(t => earlier.has(t.n) || t.role === "repair")
  const planTasks = tasks.filter(t => !covered.includes(t))
  const retained = new Set([...listed, ...planTasks.flatMap(t => declared(t).map(nameOf))])
  const retired = new Set(tasks.filter(t => earlier.has(t.n)).flatMap(t => declared(t).filter(w => w.run && !retained.has(w.run)).map(w => proveKey(w))))
  if (!retired.size) return
  const history = [...(q.proofs ?? []), ...covered.flatMap(t => t.proofs ?? [])].filter(p => retired.has(proveKey(p.what, p.n)) && (p.now || p.before))
  return { tasks: covered.map(t => t.n), retired: [...retired], history: [...new Map(history.map(p => [`${proveKey(p.what)} ${p.now?.key ?? ""}`, p])).values()] }
}

/**
 * What changes on the quest with a new scope: what a superseded check said is no longer a proof of this quest, its open finding
 * asks for no repair, and what passed before has to pass again.
 */
export function scopeChange(q: { proofs?: Proof[]; findings?: Finding[] }, scope: ProofScope, tasks: readonly Part[]) {
  const gone = (p: Proof) => scope.retired.includes(proveKey(p.what, p.n))
  const active = new Set(tasks.flatMap(t => required(scope, t.n, declared(t)).flatMap(w => w.run ? [w.run] : [])))
  const heads = new Set(tasks.flatMap(t => declared(t).flatMap(w =>
    w.run && !active.has(w.run) && scope.retired.includes(proveKey(w, t.n)) ? [`$ ${hide(w.run).replace(/\r?\n/g, " ")}`] : [])))
  return {
    scope,
    proofs: q.proofs?.filter(p => !gone(p)),
    findings: q.findings?.map(f => f.open && heads.has(f.text.split("\n", 1)[0]!) ? { ...f, open: false } : f),
    provedCommit: undefined,
    tested: undefined,
    trying: undefined,
  }
}
