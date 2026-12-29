/**
 * Pure proof comparison selection: resolves duplicate proof declarations across tasks and repairs,
 * preserves original main-branch comparisons vs repair-only bases, resolves Ichor filtered trial
 * scenario files from the candidate commit without copying product code, and plans proveAll batches.
 * No store, server, or filesystem imports.
 */
import { hasVerifiedBefore } from "./before-proof-reuse.ts"
import { proveKey, required, type ProofScope } from "./proof-scope.ts"
import {
  cleanTrialDeployPath,
  isTrialRunnerPath,
  isTrialScenarioFile,
  mergeTrialManifestFiles,
  resolveTrialHelperDeps,
} from "./proof-trial-helpers.ts"
import type { Proof, ProofRun, Prove, Task } from "./types.ts"

export { proveKey }

/** The old code that a test must fail on: the main branch without this quest, and for a repair the quest as it was before the repair. */
export const OLD_MAIN = "main"

/** A command that checks the whole project. It says the same for every part, so it runs once for the quest, just before the Angel. */
export const checksAll = (run: string) =>
  /(?:^|&&|;)\s*(?:(?:bun|npm|pnpm|yarn)(?: run)? (?:check|test|ci|verify|phone)|bun (?:run )?(?:\.\/)?deploy\/(?:check|tests|phone)\.ts|make(?: check| test| ci)?|cargo test|go test \.\/\.\.\.|dotnet test|pytest|just (?:check|test|ci))\s*$/.test(run.trim())

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/
const SCENARIO_LINE = /^\s*await scenario\("([^"]+)"/
const TRIAL_ENTRY_PATH = /^(?:\.\/)?deploy\/trial\.ts$/

function splitShellWords(cmd: string): string[] | undefined {
  const words: string[] = []
  let cur = ""
  let hasWord = false
  let quote: "'" | '"' | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue }
      if (ch === "\\" && i + 1 < cmd.length && '"\\$`\n'.includes(cmd[i + 1]!)) {
        cur += cmd[++i]!
        continue
      }
      if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) return undefined
      cur += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (hasWord) { words.push(cur); cur = ""; hasWord = false }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; hasWord = true; continue }
    if (ch === "\\") {
      if (i + 1 >= cmd.length) return undefined
      cur += cmd[++i]!
      hasWord = true
      continue
    }
    if (";|&<>`".includes(ch) || (ch === "$" && cmd[i + 1] === "(")) return undefined
    cur += ch
    hasWord = true
  }
  if (quote !== null) return undefined
  if (hasWord) words.push(cur)
  return words
}

/** Extracts the scenario filter from Ichor's filtered trial command, or undefined for any other command. */
export function parseTrialFilter(cmd: string | undefined): string | undefined {
  if (!cmd?.trim()) return undefined
  const words = splitShellWords(cmd.trim())
  if (!words?.length) return undefined
  let i = 0
  while (i < words.length && ENV_ASSIGN.test(words[i]!)) i++
  if (words[i] === "env") {
    i++
    while (i < words.length && ENV_ASSIGN.test(words[i]!)) i++
  }
  const exe = words[i]
  if (!exe) return undefined
  const base = exe.slice(exe.lastIndexOf("/") + 1)
  if (base !== "bun" && base !== "bun.exe" && base !== "bun.native") return undefined
  i++
  if (words[i] === "run") {
    i++
    if (words[i] !== "trial" && !TRIAL_ENTRY_PATH.test(words[i] ?? "")) return undefined
    i++
  } else if (TRIAL_ENTRY_PATH.test(words[i] ?? "")) {
    i++
  } else {
    return undefined
  }
  if (words[i] === "--") i++
  const rest = words.slice(i)
  if (!rest.length) return undefined
  const filter = rest.join(" ")
  return filter.trim() ? filter : undefined
}

/** Extracts a scenario name from an `await scenario("...")` source line. */
export function readScenarioName(line: string): string | undefined {
  return SCENARIO_LINE.exec(line)?.[1]
}

export function isTrialScenarioPath(path: string): boolean {
  return path === "deploy/trial.ts" || isTrialScenarioFile(path)
}

export type TrialCandidate = {
  /** Blob hash in the candidate commit for scanned deploy/ paths (deploy/trial.ts, deploy/trials/*.ts, and helpers). */
  blobs: ReadonlyMap<string, string>
  /** Scenario names declared in each scanned trial path. */
  scenarios: ReadonlyMap<string, readonly string[]>
  /** Source text of matched candidate scenario files and their referenced compatible deploy/ helpers. */
  sources?: ReadonlyMap<string, string>
}

/**
 * Resolves the `before` checkout files for a proof command.
 * For Ichor's filtered trial command, resolves all matching scenario files under `deploy/trials/`
 * (and `deploy/trial.ts` only if it declares a matching scenario) plus their required compatible
 * `deploy/` test helpers from the candidate commit, excluding runner files, unrelated helpers,
 * and production files.
 * For unrelated projects and non-trial commands, preserves explicit `declaredFiles` unchanged.
 */
export function resolveBeforeFiles(
  cmd: string,
  declaredFiles: readonly string[],
  candidate?: TrialCandidate,
): string[] {
  const filter = parseTrialFilter(cmd)
  if (!filter || !candidate) return [...declaredFiles]
  const hasTrials = candidate.scenarios.size > 0
    || [...candidate.blobs.keys()].some(p => isTrialScenarioFile(p))
  if (!hasTrials) return [...declaredFiles]

  const matched: string[] = []
  for (const [path, names] of candidate.scenarios) {
    if (!isTrialScenarioPath(path)) continue
    if (names.some(name => name.includes(filter))) matched.push(path)
  }

  const extras: string[] = []
  for (const raw of declaredFiles) {
    const p = cleanTrialDeployPath(raw)
    if (!p) continue
    if (isTrialRunnerPath(p)) {
      if (p === "deploy/trial.ts" && !matched.length && candidate.blobs.has(p)) extras.push(p)
      continue
    }
    if (isTrialScenarioFile(p)) {
      if (candidate.blobs.has(p) && !candidate.scenarios.has(p)) extras.push(p)
      continue
    }
    extras.push(p)
  }

  const deps = resolveTrialHelperDeps(
    [...matched, ...extras.filter(p => !isTrialRunnerPath(p))],
    candidate.blobs,
    candidate.scenarios,
    candidate.sources,
  )

  return [...new Set([...matched, ...extras, ...deps])].sort()
}

function sanitizeManifestFiles(files: readonly string[] | undefined, isTrial: boolean): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of files ?? []) {
    const path = isTrial ? cleanTrialDeployPath(raw) : raw.trim()
    if (!path) continue
    if (seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

function normalizeProveDecl(entry: Prove): Prove {
  if (!entry.run) return { ...entry }
  const isTrial = !!parseTrialFilter(entry.run)
  if (!isTrial || !entry.files?.length) return { ...entry }
  const files = mergeTrialManifestFiles([], sanitizeManifestFiles(entry.files, true))
  const { files: _old, ...rest } = entry
  return files.length ? { ...rest, files } : rest
}

/**
 * Merges two matching `Prove` declarations (same command + expected exit) without dropping `before: true`
 * or silently unioning product files. Preserves compatible trial helpers across repeated declarations
 * while keeping explicit manifest corrections and rejecting obsolete runner downgrades.
 */
export function mergeProveDecl(prev: Prove, next: Prove): Prove {
  const a = normalizeProveDecl(prev)
  const b = normalizeProveDecl(next)
  if (!a.run) {
    return { ...a, ...(b.why && !a.why ? { why: b.why } : {}) }
  }
  const isTrial = !!parseTrialFilter(a.run)
  const before = !!(a.before || b.before)
  const minutes = a.minutes !== undefined && b.minutes !== undefined
    ? Math.max(a.minutes, b.minutes)
    : (b.minutes ?? a.minutes)
  const why = a.why || b.why
  const exit = a.exit ?? b.exit

  const aFiles = sanitizeManifestFiles(a.files, isTrial)
  const bFiles = sanitizeManifestFiles(b.files, isTrial)
  const files = isTrial
    ? mergeTrialManifestFiles(aFiles, bFiles)
    : (bFiles.length ? bFiles : aFiles)

  const out: Prove = { run: a.run }
  if (exit !== undefined && exit !== 0) out.exit = exit
  if (minutes !== undefined) out.minutes = minutes
  if (before) {
    out.before = true
    if (files.length) out.files = files
  }
  if (why) out.why = why
  return out
}

/** Combines planned and agent-added proofs, merging matching entries instead of dropping later revisions. */
export function mergeProve(planned?: readonly Prove[], added?: readonly Prove[]): Prove[] {
  const out: Prove[] = []
  const at = new Map<string, number>()
  for (const list of [planned ?? [], added ?? []]) {
    for (const raw of list) {
      const entry = normalizeProveDecl(raw)
      const k = proveKey(entry)
      const idx = at.get(k)
      if (idx !== undefined) {
        out[idx] = mergeProveDecl(out[idx]!, entry)
        continue
      }
      if (out.length >= 12) continue
      at.set(k, out.length)
      out.push(entry)
    }
  }
  return out
}

export type QuestProofPlan = {
  /** All quest proof entries in stable ID order (commands, pictures, pages). */
  entries: {
    id: string
    n?: number
    what: Prove
    before?: ProofRun
    shot?: string
    status?: number
    why?: string
    base?: string
    /** It runs when the quest is live. */
    after?: boolean
  }[]
  /** Indices into `entries` that are command runs to execute at the quest commit. */
  runIndexes: number[]
  /** Wants to pass to `prove()` (matching `runIndexes`), and the old code that a test with `before` must fail on. */
  runWants: Prove[]
  runBases: (string | undefined)[]
  /** Stable IDs matching `runIndexes`. */
  runIds: string[]
}

type ResolvedEntry = QuestProofPlan["entries"][number] & {
  hasOriginal: boolean
  firstRepairBase?: string
}

/** Reserved for the independent compiler receipt; it never identifies a planned proof. */
const RESERVED_PROOF_IDS = new Set(["ichor-tsc"])

/** Collects the required quest-level proof entries from done tasks with stable P1, P2 IDs across rounds. */
export function collectQuestProofs(tasks: readonly Task[], existing?: readonly Proof[], scope?: ProofScope): QuestProofPlan {
  const idByKey = new Map<string, string>()
  let maxId = 0
  // A superseded check keeps its ID where no active one has it. Two entries never share one: the later result would hide the other.
  const claimed = new Set<string>()
  for (const p of [...(existing ?? []), ...(scope?.history ?? [])]) {
    const m = /^P(\d+)$/.exec(p.id)
    if (m) maxId = Math.max(maxId, Number(m[1]))
    if (RESERVED_PROOF_IDS.has(p.id)) {
      claimed.add(p.id)
      continue
    }
    const k = proveKey(p.what, p.n)
    if (idByKey.has(k) || claimed.has(p.id)) continue
    idByKey.set(k, p.id)
    claimed.add(p.id)
  }
  const idFor = (what: Prove, n?: number) => {
    const k = proveKey(what, n)
    const old = idByKey.get(k)
    if (old && !RESERVED_PROOF_IDS.has(old)) return old
    let next: string
    do {
      next = `P${++maxId}`
    } while (claimed.has(next) || RESERVED_PROOF_IDS.has(next))
    idByKey.set(k, next)
    claimed.add(next)
    return next
  }

  const byKey = new Map<string, ResolvedEntry>()
  const done = [...tasks].filter(t => t.state === "done").sort((a, b) => a.n - b.n)

  const absorb = (
    t: Task,
    rawWhat: Prove,
    meta?: { before?: ProofRun; shot?: string; status?: number; why?: string },
  ) => {
    if (!required(scope, t.n, [rawWhat]).length) return
    const what = normalizeProveDecl(rawWhat)
    const k = proveKey(what, t.n)
    const isOriginal = t.role !== "repair"
    const repairBase = t.role === "repair" && t.base ? t.base : undefined
    const cur = byKey.get(k)
    if (!cur) {
      byKey.set(k, {
        id: idFor(what, t.n),
        n: t.n,
        what,
        hasOriginal: isOriginal,
        ...(repairBase && { firstRepairBase: repairBase }),
        base: isOriginal ? OLD_MAIN : (repairBase ?? OLD_MAIN),
        ...(meta?.before && { before: meta.before }),
        ...(meta?.shot && { shot: meta.shot }),
        ...(meta?.status !== undefined && { status: meta.status }),
        ...(meta?.why && !what.run && { why: meta.why }),
      })
      return
    }

    const prevWhat = cur.what
    const prevBase = cur.base
    cur.what = mergeProveDecl(cur.what, what)

    if (isOriginal) {
      if (!cur.hasOriginal) {
        cur.hasOriginal = true
        cur.n = t.n
      }
      cur.base = OLD_MAIN
    } else if (!cur.hasOriginal) {
      cur.firstRepairBase ??= repairBase
      cur.base = cur.firstRepairBase ?? OLD_MAIN
    }

    const changedComparison = cur.base !== prevBase
      || !!cur.what.before !== !!prevWhat.before
      || JSON.stringify(cur.what.files ?? []) !== JSON.stringify(prevWhat.files ?? [])
    if (changedComparison) cur.before = undefined

    if (cur.what.run) {
      if (meta?.before && !changedComparison && (isOriginal || !cur.hasOriginal)) cur.before = meta.before
    } else {
      if (meta?.shot) cur.shot = meta.shot
      if (meta?.status !== undefined) cur.status = meta.status
      if (meta?.why) cur.why = meta.why
    }
  }

  for (const t of done) {
    if (!t.proofs?.length) {
      for (const what of t.prove ?? []) absorb(t, what)
      continue
    }
    // When a task already has stored `t.proofs`, keep `t.proofs` authoritative instead of
    // resurrecting replaced non-`before` entries from `t.prove`, while still merging matching
    // planned declarations and preserving planned `before: true` comparisons.
    const proofKeys = new Set(t.proofs.map(pr => proveKey(normalizeProveDecl(pr.what), t.n)))
    for (const what of t.prove ?? []) {
      const k = proveKey(normalizeProveDecl(what), t.n)
      if (proofKeys.has(k) || what.before) absorb(t, what)
    }
    for (const pr of t.proofs) {
      absorb(t, pr.what, {
        before: pr.before,
        shot: pr.shot,
        status: pr.status,
        why: pr.why,
      })
    }
  }

  for (const run of scope?.planned ?? []) {
    if ([...byKey.values()].some(e => e.what.run === run)) continue
    byKey.set(proveKey({ run }), { id: idFor({ run }), what: { run }, base: OLD_MAIN, hasOriginal: true })
  }

  const numOf = (id: string) => Number(/^P(\d+)$/.exec(id)?.[1] ?? 0)
  const entries: QuestProofPlan["entries"] = [...byKey.values()]
    .sort((a, b) => numOf(a.id) - numOf(b.id))
    .map(({ hasOriginal: _o, firstRepairBase: _r, ...entry }) => entry)

  const runIndexes: number[] = []
  const runWants: Prove[] = []
  const runBases: (string | undefined)[] = []
  const runIds: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (!e.what.run?.trim()) continue
    runIndexes.push(i)
    runWants.push(e.what)
    runBases.push(e.base)
    runIds.push(e.id)
  }
  return { entries, runIndexes, runWants, runBases, runIds }
}

/**
 * Before going live only one thing counts for the whole: that it starts. With such a test in the repository, the whole check of the
 * parts runs afterwards. `only` leaves out the tests of the parts too, when the Angel has seen them pass already.
 */
export function startFirst(plan: QuestProofPlan, starts: string | undefined, only = false, older = false): QuestProofPlan {
  if (!starts && !older) return plan
  const keep = plan.runIndexes.map((_, i) => i).filter(i => !only && !checksAll(plan.runWants[i]!.run ?? ""))
  const what: Prove = { run: starts ?? "", minutes: 3, why: "It starts." }, first = starts ? [{ id: "P0", what }] : []
  const entries = [...first, ...plan.entries.filter(e => e.id !== "P0").map(e => checksAll(e.what.run ?? "") ? { ...e, after: true } : e)]
  const at = (i: number) => entries.findIndex(e => e.id === plan.runIds[i])
  return {
    entries,
    runIndexes: [...first.map(() => 0), ...keep.map(at)],
    runWants: [...first.map(() => what), ...keep.map(i => plan.runWants[i]!)],
    runBases: [...first.map(() => undefined), ...keep.map(i => plan.runBases[i])],
    runIds: [...first.map(() => "P0"), ...keep.map(i => plan.runIds[i]!)],
  }
}

/** Merges `prove()` output (or live updates) back into the full quest proof list, preserving fresh `before` results over older task data. */
export function mergeQuestProofs(plan: QuestProofPlan, ran?: readonly Proof[], had?: readonly Proof[]): Proof[] {
  const byRunIdx = new Map<number, Proof>()
  if (ran) {
    for (let r = 0; r < plan.runIndexes.length; r++) {
      if (ran[r]) byRunIdx.set(plan.runIndexes[r]!, ran[r]!)
    }
  }
  return plan.entries.map((e, i): Proof => {
    const got = byRunIdx.get(i)
    if (got) {
      let what = e.what
      if (got.what.before) {
        const { files: _old, ...rest } = e.what
        what = got.what.files?.length ? { ...rest, files: got.what.files } : rest
      }
      const carriedBefore = !got.what.before && e.what.before
        ? (had?.find(p => p.id === e.id)?.before ?? e.before)
        : undefined
      const before = got.before ?? carriedBefore
      const merged: Proof = {
        ...got,
        id: e.id,
        ...(e.n !== undefined && { n: e.n }),
        what,
      }
      if (before) merged.before = before
      else delete merged.before
      return merged
    }
    if (e.after) return { id: e.id, ...(e.n !== undefined && { n: e.n }), what: e.what, state: "waits", why: "It runs as soon as this is live." }
    // Not asked for this time: what it said the last time stands.
    const prev = had?.find(p => p.id === e.id)
    if (prev && e.what.run && !plan.runIds.includes(e.id)) return prev
    return {
      id: e.id,
      ...(e.n !== undefined && { n: e.n }),
      what: e.what,
      state: e.what.run ? "runs" : "none",
      ...(e.shot && { shot: e.shot }),
      ...(e.status !== undefined && { status: e.status }),
      ...(e.why && { why: e.why }),
    }
  })
}

export type ProveAllQuest = {
  comparisonMain?: string
  id: string
  tasks: readonly Task[]
  scope?: ProofScope
  proofs?: readonly Proof[]
}

export type ProveAllOpts<T extends Proof = never> = {
  /** Unique merge base of each pending task and the main used for this join. */
  forks?: ReadonlyMap<string, string>
  /** Task commits already reachable from the main used for this join. */
  included?: ReadonlySet<string>
  /** Mandatory checks also block when the same failure occurs on main. */
  mandatory?: { plan: (started: QuestProofPlan, priorProofs?: readonly Proof[]) => QuestProofPlan; key: (what: Prove) => string | undefined; timed?: (what: Prove) => boolean }
  merged?: {
    plan: (collected: QuestProofPlan, priorProofs?: readonly Proof[]) => QuestProofPlan
    key: (what: Prove) => string
    covered: ReadonlyMap<string, T>
  }
  main?: string
  starts?: string
  older?: boolean
  landing?: boolean
}

export type ProveAllPlan<T extends Proof = never> = {
  plans: { id: string; plan: QuestProofPlan; where: (number | T)[]; had?: readonly Proof[] }[]
  wants: Prove[]
  bases: (string | undefined)[]
  first: number[]
  news: number[]
}

function comparisonBatchKey(w: Prove, resolvedBase: string | undefined): string {
  return JSON.stringify([
    proveKey(w),
    w.before ? resolvedBase ?? "" : "",
    w.before ? w.files ?? [] : [],
    w.minutes ?? "",
  ])
}

/**
 * Plans the deduplicated `prove()` batch for `proveAll`.
 * Keeps `before: true` intact outside landing so `prove()` only reuses cached runs with an exact
 * comparison identity (resolved base tree + candidate file blobs + command + time limit).
 */
export function planProveAll<T extends Proof = never>(quests: readonly ProveAllQuest[], opts: ProveAllOpts<T> = {}): ProveAllPlan<T> {
  const wants: Prove[] = []
  const bases: (string | undefined)[] = []
  const first = new Set<number>()
  const news = new Set<number>()
  const at = new Map<string, number>()

  const plans = quests.map(q => {
    const collected = collectQuestProofs(q.tasks, q.proofs, q.scope)
    const started = opts.merged?.plan(collected, q.proofs) ?? startFirst(collected, opts.starts, !!opts.landing, !!opts.older)
    const plan = opts.merged ? started : opts.mandatory?.plan(started, q.proofs) ?? started
    // Folded originals disappear from the progress list. On a resumed
    // release their regenerated IDs must not renumber unchanged checks.
    if (opts.landing && opts.mandatory?.timed && q.proofs) {
      const taken = new Set([...plan.entries, ...q.scope?.history ?? []].map(e => e.id))
      for (const [i, at] of plan.runIndexes.entries()) {
        const e = plan.entries[at]!
        if (!opts.mandatory.timed(e.what)) continue
        const prior = q.proofs.filter(pr => pr.n === e.n && comparisonBatchKey(pr.what, undefined) === comparisonBatchKey(e.what, undefined))
        if (prior.length !== 1 || !/^P[1-9]\d*$/.test(prior[0]!.id) || taken.has(prior[0]!.id)) continue
        e.id = plan.runIds[i] = prior[0]!.id
        taken.add(e.id)
      }
    }
    const failed = new Set((q.proofs ?? []).filter(pr => pr.state === "bad").map(pr => pr.id))
    const where = plan.runWants.map((full, i) => {
      const { before: _b, files: _f, ...nowOnly } = full
      const rawBase = plan.runBases[i]
      // Main cannot demonstrate the old behavior once it contains this task.
      const owner = full.before && rawBase === OLD_MAIN && opts.included?.size
        ? q.tasks.find(t => t.n === plan.entries[plan.runIndexes[i]!]!.n) : undefined
      const prior = owner?.commit && opts.included?.has(owner.commit) ? owner.base : undefined
      // A pending follow-up keeps current main even if a sibling already shipped.
      const pending = owner?.base && owner.commit && owner.commit !== owner.base && !opts.included?.has(owner.commit)
        && q.tasks.some(t => t.commit && opts.included?.has(t.commit))
      // A missing quest-wide base need not block a separately verified follow-up.
      const verified = owner?.commit && owner.base && opts.forks?.get(owner.commit) === owner.base
      const comparison = pending && (q.comparisonMain !== "" || verified) ? opts.main : q.comparisonMain ?? prior ?? opts.main
      const resolvedBase = rawBase === OLD_MAIN ? comparison : rawBase
      const entryN = plan.entries[plan.runIndexes[i]!]?.n
      const reuseBefore = !!opts.landing && full.before && (!opts.merged || hasVerifiedBefore(q.proofs, full, resolvedBase, entryN))
      const w: Prove = reuseBefore ? nowOnly : full
      const mandatory = opts.mandatory?.key(w)
      const command = !w.before ? mandatory ?? opts.merged?.key(w) : undefined
      const hit = command && opts.merged?.covered.get(command)
      if (hit) return hit
      const key = command ?? comparisonBatchKey(w, resolvedBase)
      let k = at.get(key)
      if (k === undefined) {
        k = wants.push(w) - 1
        bases.push(w.before ? resolvedBase : undefined)
        at.set(key, k)
      }
      if (failed.has(plan.runIds[i]!)) first.add(k)
      if (full.before || mandatory) news.add(k)
      return k
    })
    return { id: q.id, plan, where, had: q.proofs }
  })

  return { plans, wants, bases, first: [...first], news: [...news] }
}
