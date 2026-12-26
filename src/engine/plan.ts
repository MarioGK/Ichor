/** Reads what the Leader planned, and says what is wrong with it. */
import { cleanPath, touches } from "../leaders.ts"
import { modelList } from "../catalog.ts"
import { allow, allowedFor } from "../models.ts"
import { readProve } from "../proving.ts"
import { hide } from "../secret.ts"
import * as t3 from "../t3.ts"
import type { Project, Quest } from "../types.ts"
import { validateSigilChoice } from "../web/game/sigil/catalogue.ts"
import { rulesOf } from "../taught.ts"
import { choose } from "../teach.ts"
import { FINDING_MAX, FINDINGS_MAX, PLAN_TOTAL_MAX, PLAN_TASKS_MAX, type KeptTask, clean, list, texts } from "./kept.ts"
import { plainLine } from "./say.ts"

export function readSigil(x: unknown): NonNullable<NonNullable<Quest["plan"]>["sigil"]> | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const rec = x as { subject?: unknown; act?: unknown; ground?: unknown }
  const subject = clean(rec.subject, 60)
  const act = clean(rec.act, 60)
  const ground = clean(rec.ground, 60)
  if (!subject || !act || !ground) return undefined
  const v = validateSigilChoice({ subject, act, ground })
  return v.ok ? { subject: v.subject, act: v.act, ground: v.ground } : undefined
}
export const suggestions = (x: unknown) => list(x, 8).map(s => ({ title: clean(s?.title, 120), goal: clean(s?.goal, 2_000) })).filter(s => s.title && s.goal)

// --- One step of a quest ---

export type Plan = { campaign?: unknown; split?: unknown; summary?: unknown; gets?: unknown; sigil?: unknown; field?: unknown; hard?: unknown; tasks?: unknown; tests?: unknown; judge?: unknown; risks?: unknown; assumed?: unknown; ask?: unknown; tavern?: unknown; helped?: unknown; waits?: unknown; rest?: unknown; movedFindings?: unknown; restWait?: unknown; keep?: unknown }

export const fmtNum = (n: number) => n.toLocaleString("en-US")
export const measuredLen = (x: unknown) => {
  if (typeof x !== "string") return 0
  const t = x.trim()
  return Math.max(t.length, hide(t).trim().length)
}

/** One line for each plan field, count or total over its limit. What it lets through is never cut later. */
export function planLimits(a: Plan | undefined): string[] {
  if (!a) return []
  const lines: string[] = []
  let total = 0
  const rawTasks = Array.isArray(a.tasks) ? a.tasks : []
  if (rawTasks.length > PLAN_TASKS_MAX)
    lines.push(`tasks: ${fmtNum(rawTasks.length)} tasks, at most ${fmtNum(PLAN_TASKS_MAX)}`)
  for (let i = 0; i < rawTasks.length; i++) {
    const rec = rawTasks[i] && typeof rawTasks[i] === "object"
      ? rawTasks[i] as { n?: unknown; brief?: unknown; done_means?: unknown }
      : undefined
    const rawN = Number(rec?.n)
    const num = Number.isInteger(rawN) && rawN > 0 ? rawN : i + 1
    const brief = measuredLen(rec?.brief)
    total += brief
    if (brief > FINDING_MAX)
      lines.push(`task ${num}, brief: ${fmtNum(brief)} characters, at most ${fmtNum(FINDING_MAX)}`)
    const done = measuredLen(rec?.done_means)
    total += done
    if (done > FINDING_MAX)
      lines.push(`task ${num}, done_means: ${fmtNum(done)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  const rawTests = Array.isArray(a.tests) ? a.tests : []
  if (rawTests.length > FINDINGS_MAX)
    lines.push(`tests: ${fmtNum(rawTests.length)} entries, at most ${fmtNum(FINDINGS_MAX)}`)
  for (let i = 0; i < rawTests.length; i++) {
    const len = measuredLen(rawTests[i])
    total += len
    if (len > FINDING_MAX)
      lines.push(`test ${i + 1}: ${fmtNum(len)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  const rawAssumed = Array.isArray(a.assumed) ? a.assumed : []
  if (rawAssumed.length > FINDINGS_MAX)
    lines.push(`assumed: ${fmtNum(rawAssumed.length)} entries, at most ${fmtNum(FINDINGS_MAX)}`)
  for (let i = 0; i < rawAssumed.length; i++) {
    const len = measuredLen(rawAssumed[i])
    total += len
    if (len > FINDING_MAX)
      lines.push(`assumed ${i + 1}: ${fmtNum(len)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  if (total > PLAN_TOTAL_MAX)
    lines.push(`plan total: ${fmtNum(total)} characters, at most ${fmtNum(PLAN_TOTAL_MAX)}`)
  return lines
}

/** The tasks of a plan, numbered anew (after `after`, keeping `done` numbers valid in `after`), without waits that could never end, ordered when they share a file. */
export function readTasks(x: unknown, p?: Project, x2: { after?: number; done?: number[] } = {}) {
  const offset = x2.after ?? 0
  const done = new Set(x2.done ?? [])
  const raw = list(x, PLAN_TASKS_MAX).flatMap(t => { const title = clean(t?.title, 120), brief = clean(t?.brief, FINDING_MAX); return title && brief ? [{ t, title, brief }] : [] })
  const number = new Map(raw.map((x, i) => [Number(x.t.n), offset + i + 1]))
  const tasks = raw.map(({ t, title, brief }, i) => {
    const n = offset + i + 1
    const named = p ? allow(p, "party", t.model) : undefined
    const chosen = p ? choose(rulesOf(p), { model: named, rule: t.rule }, `${title} ${brief}`, modelList().models, allowedFor(p, "party")) : {}
    const { model, rule, stands } = chosen
    const plain = plainLine(t.plain)
    const prove = readProve(t.proof)
    return {
      n, title, ...(plain && { plain }), brief, role: (["scout", "builder", "tester"] as const).find(r => r === t.role) ?? "builder",
      ...(model && { model }), ...(rule && { rule }), ...(stands && { stands }),
      done_means: clean(t.done_means, FINDING_MAX) || "The brief is met and the checks of the repository pass.",
      ...(prove.length && { prove }),
      files: texts(t.files, 200, 200),
      after: [...new Set(list(t.after, 20).map(a => { const k = Number(a); return done.has(k) ? k : number.get(k) }))].filter((a): a is number => !!a && a !== n),
      held: undefined as { n: number; file: string }[] | undefined,
    }
  })
  const can = new Set<number>(done)
  for (let more = true; more;) {
    more = false
    for (const t of tasks) if (!can.has(t.n) && t.after.every(n => can.has(n))) { can.add(t.n); more = true }
  }
  for (const t of tasks) if (!can.has(t.n)) t.after = t.after.filter(n => can.has(n))

  // Order tasks by what they wait for, ties by number, so adding edges from earlier to later can never make a circle.
  const placed = new Set<number>(done)
  const ordered: typeof tasks = []
  while (ordered.length < tasks.length) {
    const next = tasks.filter(t => !placed.has(t.n) && t.after.every(a => placed.has(a))).sort((a, b) => a.n - b.n)[0]
    if (!next) break
    ordered.push(next)
    placed.add(next.n)
  }

  // Tasks without `files` are not ordered, since nobody can know which files they change; scouts change nothing and are left out.
  const pathsOf = new Map<number, string[]>()
  for (const t of ordered) {
    if (t.role === "scout" || !t.files.length) continue
    const cleaned = [...new Set(t.files.map(cleanPath).filter(f => f && f !== "."))]
    if (cleaned.length) pathsOf.set(t.n, cleaned)
  }
  const sharedPath = (a: number, b: number): string | undefined => {
    const pa = pathsOf.get(a), pb = pathsOf.get(b)
    if (!pa || !pb) return undefined
    for (const x of pa) for (const y of pb) if (touches(x, y)) return x.length >= y.length ? x : y
    return undefined
  }
  const ancestors = new Map<number, Set<number>>()
  for (let j = 0; j < ordered.length; j++) {
    const later = ordered[j]!
    const anc = new Set<number>()
    for (const a of later.after) {
      anc.add(a)
      const prev = ancestors.get(a)
      if (prev) for (const k of prev) anc.add(k)
    }
    if (pathsOf.has(later.n)) {
      const held: { n: number; file: string }[] = []
      for (let i = j - 1; i >= 0; i--) {
        const earlier = ordered[i]!
        if (anc.has(earlier.n)) continue
        const file = sharedPath(earlier.n, later.n)
        if (!file) continue
        later.after.push(earlier.n)
        held.push({ n: earlier.n, file })
        anc.add(earlier.n)
        const prev = ancestors.get(earlier.n)
        if (prev) for (const k of prev) anc.add(k)
      }
      if (held.length) {
        held.sort((a, b) => a.n - b.n)
        later.held = held
      }
    }
    ancestors.set(later.n, anc)
  }
  return tasks
}

export function describeTried(tasks: KeptTask[]) {
  return tasks.filter(t => t.state === "stuck").map(t => {
    const reasons = t.tried?.length ? t.tried : t.why ? [t.why] : ["failed"]
    const refs = [
      t.run?.branch ? `branch ${t.run.branch}` : "",
      t.parked ? `parked ${t3.parkedRef(t.parked)}` : "",
    ].filter(Boolean)
    const where = refs.length ? ` (${refs.join(", ")})` : ""
    return `Task ${t.n}, ${t.title}${where}: ${reasons.map((r, i) => `try ${i + 1}: ${r}`).join("; ")}`
  }).join("\n").slice(0, 1_800)
}
