import { hide } from "./secret.ts"
import type { Finding, Happened, Proof, Prove, Task } from "./types.ts"

export type ProofScope = {
  tasks: number[]
  retired: string[]
  planned?: string[]
  history: Proof[]
}

export const unchangedScope = (): ProofScope => ({ tasks: [], retired: [], planned: [], history: [] })

type Part = Pick<Task, "n" | "state" | "role" | "prove" | "proofs">

export function proveKey(what: Prove, n?: number): string {
  if (what.run) return `run:${what.run}|${what.exit ?? 0}`
  if (what.picture) return `pic:${n ?? 0}:${what.picture}`
  return `page:${what.page ?? ""}`
}

export function required(scope: ProofScope | undefined, n: number | undefined, wants: readonly Prove[]): Prove[] {
  if (!scope || n === undefined || !scope.tasks.includes(n)) return [...wants]
  return wants.filter(w => !scope.retired.includes(proveKey(w, n)))
}

const COMMAND = /^(?:[A-Z_][A-Z0-9_]*=[\w./-]* )*(?:(?:bun|npm|pnpm|yarn)(?: run)? (?:check|test|ci|verify|phone)|bun (?:(?:run|test) [\w./:-]+|(?:[\w.-]+\/)+[\w.-]+)|(?:npm|pnpm|yarn) run [\w.:-]+|make(?: (?:check|test|ci))?|just (?:check|test|ci)|cargo test|go test \.\/\.\.\.|dotnet test|pytest)(?: (?:--?[\w.=:/-]+|'[^'`]*'|"[^"`$]*"))*$/

export function planCommand(entry: string): string | undefined {
  const said = entry.trim().replace(/^-\s+/, "").replace(/(?:\s+passes)?(?<![./])\.?$/, "")
  const cmd = said.replace(/^`([^`]+)`(?:\s+\[[^\]]*\])?$/, "$1").replace(/^\$\s+/, "").trim()
  return COMMAND.test(cmd) ? cmd : undefined
}

const planCommands = (tests: readonly string[]) => [...new Set(tests.flatMap(t => planCommand(t) ?? []))]
const evidence = (said: readonly Proof[]) => {
  const out = new Map<string, Proof>()
  for (const p of said) {
    const key = `${proveKey(p.what, p.n)} ${p.now?.key ?? ""}`
    if (!out.has(key)) out.set(key, p)
  }
  return [...out.values()]
}

const nameOf = (w: Prove) => w.run ?? w.picture ?? w.page ?? ""
const exact = (s: string) => planCommand(s) ?? s.trim().replace(/^-\s+/, "").replace(/^`([^`]+)`(?:\s+\[[^\]]*\])?\.?$/, "$1").replace(/^\$\s+/, "").trim()
const declared = (t: Part): Prove[] => [...(t.prove ?? []), ...(t.proofs ?? []).map(p => p.what)]
const namesOf = (tasks: readonly Part[]) => new Set(tasks.flatMap(t => declared(t).map(nameOf)))

export const finishedChecks = (tasks: readonly Part[]) => [...namesOf(tasks.filter(t => t.state === "done"))].join("\n")

export const KEEP_RULE = `"keep" lists, word for word, the command, picture or page of each check of a finished task that still proves what stays here. Every other check of a finished task is no longer required. [] when none stays. An entry of "tests" that is a command alone, such as "bun deploy/name.ts", is run as a proof.`

export function keepProblem(tasks: readonly Part[], keep: unknown): string | undefined {
  const known = namesOf(tasks.filter(t => t.state === "done"))
  if (!known.size) return
  if (!Array.isArray(keep)) return `The smaller plan needs "keep": the checks of finished tasks that stay, or [] when none does`
  const unknown = keep.find(k => typeof k !== "string" || !known.has(exact(k)))
  if (unknown !== undefined) return `"keep" names a check that no finished task declared: ${String(unknown).slice(0, 200)}`
}

export function cutScope(x: { tasks: readonly Part[]; keep: readonly string[]; tests: readonly string[]; had?: readonly Proof[]; before?: ProofScope }): ProofScope {
  const done = x.tasks.filter(t => t.state === "done")
  const retained = new Set([...x.keep, ...x.tests].map(exact))
  const retired = new Set<string>()
  const named = new Set(x.tasks.flatMap(t => declared(t).filter(w => retained.has(nameOf(w))).map(w => proveKey(w, t.n))))
  for (const key of x.before?.retired ?? []) if (!named.has(key)) retired.add(key)
  for (const t of done) for (const w of declared(t)) if (!retained.has(nameOf(w))) retired.add(proveKey(w, t.n))
  const planned = planCommands(x.tests)
  for (const run of x.before?.planned ?? []) if (!retained.has(run)) retired.add(proveKey({ run }))
  for (const run of planned) retired.delete(proveKey({ run }))
  const said = [...(x.had ?? []), ...x.tasks.flatMap(t => t.proofs ?? [])]
  const history = evidence([...(x.before?.history ?? []), ...said.filter(p => retired.has(proveKey(p.what, p.n)) && (p.now || p.before || p.shot || p.status !== undefined))])
  return { tasks: [...new Set([...(x.before?.tasks ?? []), ...done.map(t => t.n)])], retired: [...retired], planned, history }
}

type Older = { rest?: { movedFindings?: number[] }; plan?: { tests?: string[] }; events?: Happened[]; proofs?: Proof[] }

export function olderScope(q: Older, tasks: readonly Part[]): ProofScope | undefined {
  if (!q.rest?.movedFindings) return
  const events = q.events ?? []
  const cuts = events.flatMap((e, i) => e.what === "step" && e.step === "cut" && e.why?.startsWith("Deferred ") ? [i] : [])
  if (cuts.length && !cuts.some(i => events.slice(i + 1).find(e => e.what !== "on")?.what === "planned")) return
  const last = events.findLastIndex(e => e.what === "planned")
  if (last < 0) return
  const earlier = new Set(events.slice(0, last).flatMap(e => e.what === "done" && e.n !== undefined ? [e.n] : []))
  const known = namesOf(tasks.filter(t => t.state === "done"))
  const planned = planCommands(q.plan?.tests ?? [])
  const listed = [...planned, ...(q.plan?.tests ?? []).map(exact).filter(s => known.has(s))]
  if (!listed.length) return
  const covered = tasks.filter(t => earlier.has(t.n) || t.role === "repair")
  const planTasks = tasks.filter(t => !covered.includes(t))
  const retained = new Set([...listed, ...planTasks.flatMap(t => declared(t).map(nameOf))])
  const retired = new Set(tasks.filter(t => earlier.has(t.n)).flatMap(t => declared(t).filter(w => w.run && !retained.has(w.run)).map(w => proveKey(w))))
  if (!retired.size && planned.every(run => known.has(run))) return
  const history = [...(q.proofs ?? []), ...covered.flatMap(t => t.proofs ?? [])].filter(p => retired.has(proveKey(p.what, p.n)) && (p.now || p.before))
  return { tasks: covered.map(t => t.n), retired: [...retired], planned, history: evidence(history) }
}

export function scopeChange(q: { proofs?: Proof[]; findings?: Finding[] }, scope: ProofScope, tasks: readonly Part[]) {
  const gone = (p: Proof) => scope.retired.includes(proveKey(p.what, p.n))
  const active = new Set([...(scope.planned ?? []), ...tasks.flatMap(t => required(scope, t.n, declared(t)).flatMap(w => w.run ? [w.run] : []))])
  const superseded = scope.retired.flatMap(k => k.startsWith("run:") ? [k.slice(4, k.lastIndexOf("|"))] : []).filter(run => !active.has(run))
  const heads = new Set(superseded.map(run => `$ ${hide(run).replace(/\r?\n/g, " ")}`))
  return {
    scope,
    proofs: q.proofs?.filter(p => !gone(p)),
    findings: q.findings?.map(f => f.open && heads.has(f.text.split("\n", 1)[0]!) ? { ...f, open: false } : f),
    provedCommit: undefined,
    tested: undefined,
    trying: undefined,
  }
}
