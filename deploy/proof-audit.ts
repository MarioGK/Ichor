#!/usr/bin/env bun
/**
 * Read-only proof diagnostic for an explicitly selected quest and proof ID:
 *   bun deploy/proof-audit.ts <quest> <proofId> [--project <name|id>] [--json]
 *
 * Enumerates every matching active task declaration (including repairs), stored quest/task proof
 * results, retired historical quest/task proofs (labelled separately and kept out of active
 * execution), comparison provenance, cache key matches, effective selection via collectQuestProofs
 * and planProveAll, and separately labelled sanitized old/new logs. Never writes to store or
 * media, never exposes private logs to guests, and never prints raw secrets.
 */
import { formatAuditReport } from "./proof-audit-format.ts"
import { loadReadOnlySnapshot, type AuditSnapshot } from "./proof-audit-store.ts"
import { collectQuestProofs, OLD_MAIN, planProveAll, proveKey } from "../src/proof-comparison.ts"
import {
  hasBeforeProvenance,
  inconclusiveBeforeReason,
  isInconclusiveRun,
  verdict,
} from "../src/proof-evidence.ts"
import { proofLine } from "../src/proven.ts"
import { hide } from "../src/secret.ts"
import type { Project, Proof, ProofCache, ProofRun, Prove, Quest, Task } from "../src/types.ts"

export { formatAuditReport } from "./proof-audit-format.ts"

export type AuditedRun = {
  key: string
  requested?: string
  commit: string
  tree: string
  from?: string
  files?: { path: string; blob?: string }[]
  code: number | null
  late?: boolean
  error?: string
  ms: number
  at: number
  server: string
  reused?: boolean
  cache?: ProofCache
  cacheFrom?: string
  out?: string
  last: string
  inconclusive: boolean
  inconclusiveWhy?: string
  legacyBefore?: boolean
}

export type AuditedLog = {
  mediaId?: string
  missing?: boolean
  text: string
}

export type AuditedDeclaration = {
  taskId: string
  taskN: number
  role: string
  taskState: string
  taskTitle: string
  taskBase?: string
  taskCommit?: string
  source: "prove" | "proofs" | "retiredProofs"
  retired?: true
  proofId?: string
  state?: Proof["state"]
  why?: string
  what: Prove
  now?: AuditedRun
  before?: AuditedRun
  logs?: { old?: AuditedLog; new?: AuditedLog }
}

export type AuditedStoredProof = {
  id: string
  n?: number
  retired?: true
  state: Proof["state"]
  why?: string
  what: Prove
  verdictNow?: { state: "ok" | "bad"; why?: string }
  now?: AuditedRun
  before?: AuditedRun
  logs: { old?: AuditedLog; new?: AuditedLog }
}

export type CacheMatch = {
  key: string
  where: string
  retired?: true
  side: "now" | "before"
  commit: string
  requested?: string
  code: number | null
  late?: boolean
  reused?: boolean
  cache?: ProofCache
  inconclusive: boolean
  legacyBefore?: boolean
}

export type ProofAuditReport = {
  guest?: false
  quest: {
    id: string
    n: number
    project: string
    projectName: string
    title: string
    state: Quest["state"]
    round: number
    base?: string
    commit?: string
    onto?: string
  }
  proofId: string
  targetKey?: string
  retiredTargetKeys?: string[]
  effective?: {
    id: string
    n?: number
    base?: string
    resolvedBase?: string
    after?: boolean
    what: Prove
    batch?: {
      want: Prove
      resolvedBase?: string
      inFirst: boolean
      inNews: boolean
    }
  }
  declarations: AuditedDeclaration[]
  duplicateCount: number
  duplicateTasks: number[]
  storedQuestProofs: AuditedStoredProof[]
  retiredDeclarations: AuditedDeclaration[]
  retiredTasks: number[]
  retiredQuestProofs: AuditedStoredProof[]
  cacheMatches: CacheMatch[]
}

export type GuestAuditReport = {
  guest: true
  quest: { id: string; n: number; state: Quest["state"] }
  proofId: string
  summary: string
}

type WithRetired = { retiredProofs?: readonly Proof[] }

const retiredOf = (doc: unknown): readonly Proof[] => {
  const list = (doc as WithRetired | undefined)?.retiredProofs
  return Array.isArray(list) ? list : []
}

function cleanProve(w: Prove): Prove {
  const out: Prove = {}
  if (w.run !== undefined) out.run = hide(w.run)
  if (w.exit !== undefined) out.exit = w.exit
  if (w.minutes !== undefined) out.minutes = w.minutes
  if (w.before !== undefined) out.before = w.before
  if (w.files !== undefined) out.files = w.files.map(f => hide(f))
  if (w.picture !== undefined) out.picture = hide(w.picture)
  if (w.page !== undefined) out.page = hide(w.page)
  if (w.why !== undefined) out.why = hide(w.why)
  return out
}

function auditRun(run: ProofRun, side: "now" | "before", expectedExit = 0, minutes = 5): AuditedRun {
  const inconclusive = isInconclusiveRun(run, expectedExit)
  const inconclusiveWhy = side === "before" ? inconclusiveBeforeReason(run, minutes, expectedExit) : undefined
  const legacyBefore = side === "before" ? !hasBeforeProvenance(run) : undefined
  return {
    key: run.key,
    ...(run.requested !== undefined && { requested: hide(run.requested) }),
    commit: hide(run.commit),
    tree: run.tree,
    ...(run.from !== undefined && { from: hide(run.from) }),
    ...(run.files !== undefined && { files: run.files.map(f => ({ path: hide(f.path), ...(f.blob ? { blob: f.blob } : {}) })) }),
    code: run.code,
    ...(run.late !== undefined && { late: run.late }),
    ...(run.error !== undefined && { error: hide(run.error) }),
    ms: run.ms,
    at: run.at,
    server: hide(run.server),
    ...(run.reused !== undefined && { reused: run.reused }),
    ...(run.cache !== undefined && { cache: run.cache }),
    ...(run.cacheFrom !== undefined && { cacheFrom: hide(run.cacheFrom) }),
    ...(run.out !== undefined && { out: run.out }),
    last: hide(run.last),
    inconclusive,
    ...(inconclusiveWhy && { inconclusiveWhy: hide(inconclusiveWhy) }),
    ...(legacyBefore !== undefined && { legacyBefore }),
  }
}

async function readAuditedLog(
  run: ProofRun | undefined,
  readMediaBytes: AuditSnapshot["readMediaBytes"],
  maxChars = 4_000,
): Promise<AuditedLog | undefined> {
  if (!run) return undefined
  if (run.out) {
    const bytes = await readMediaBytes(run.out).catch(() => undefined)
    if (!bytes) {
      const fallback = hide(run.last || run.error || "").trim()
      return { mediaId: run.out, missing: true, text: fallback }
    }
    const full = new TextDecoder("utf-8", { fatal: false }).decode(bytes)
    const sep = full.indexOf("\n\n")
    const body = hide(sep >= 0 ? full.slice(sep + 2) : full).trimEnd()
    return {
      mediaId: run.out,
      text: body.length <= maxChars ? body : `${body.slice(0, maxChars)}\n... (${body.length - maxChars} chars omitted)`,
    }
  }
  const fallback = hide(run.last || run.error || "").trim()
  return { text: fallback }
}

/** Finds one quest explicitly by ID or number (requiring `--project` if a quest number matches multiple workspaces). */
export function selectQuest(
  questRef: string,
  projectRef: string | undefined,
  snapshot: Pick<AuditSnapshot, "projects" | "quests">,
): { quest: Quest; project?: Project } {
  const ref = questRef.trim()
  if (!ref) throw new Error("Quest ID or number is required.")
  const projects = [...snapshot.projects.values()]
  const matchProject = (p: Project) =>
    !projectRef
    || p.id === projectRef
    || p.name.toLowerCase() === projectRef.trim().toLowerCase()

  const allowedProjects = projectRef ? new Set(projects.filter(matchProject).map(p => p.id)) : undefined
  if (projectRef && !allowedProjects?.size) {
    throw new Error(`Project "${hide(projectRef)}" was not found.`)
  }

  const direct = snapshot.quests.get(ref)
  if (direct && (!allowedProjects || allowedProjects.has(direct.project))) {
    return { quest: direct, project: snapshot.projects.get(direct.project) }
  }

  const numMatch = /^[Qq#]?(\d+)$/.exec(ref)
  if (!numMatch) {
    throw new Error(`Quest "${hide(ref)}" was not found.`)
  }
  const n = Number(numMatch[1])
  const hits = [...snapshot.quests.values()].filter(q => q.n === n && (!allowedProjects || allowedProjects.has(q.project)))
  if (!hits.length) {
    throw new Error(`Quest ${n} was not found${projectRef ? ` in project "${hide(projectRef)}"` : ""}.`)
  }
  if (hits.length > 1) {
    const names = hits.map(q => `${snapshot.projects.get(q.project)?.name ?? q.project} (${q.id})`).join(", ")
    throw new Error(`Quest ${n} exists in multiple projects (${names}); pass --project to select one.`)
  }
  const quest = hits[0]!
  return { quest, project: snapshot.projects.get(quest.project) }
}

export function normalizeProofId(raw: string): string {
  const m = /^[Pp]?(\d+)$/.exec(raw.trim())
  if (!m) throw new Error(`Invalid proof ID "${hide(raw)}". Expected e.g. P6.`)
  return `P${Number(m[1])}`
}

async function toAuditedStoredProof(
  pr: Proof,
  readMediaBytes: AuditSnapshot["readMediaBytes"],
  maxLogChars: number,
  retired?: true,
): Promise<AuditedStoredProof> {
  const [oldLog, newLog] = await Promise.all([
    readAuditedLog(pr.before, readMediaBytes, maxLogChars),
    readAuditedLog(pr.now, readMediaBytes, maxLogChars),
  ])
  const v = pr.now ? verdict(pr.what, pr.now, pr.before) : undefined
  return {
    id: pr.id,
    ...(pr.n !== undefined && { n: pr.n }),
    ...(retired && { retired: true as const }),
    state: pr.state,
    ...(pr.why && { why: hide(pr.why) }),
    what: cleanProve(pr.what),
    ...(v && { verdictNow: { state: v.state, ...(v.why ? { why: hide(v.why) } : {}) } }),
    ...(pr.now && { now: auditRun(pr.now, "now", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
    ...(pr.before && { before: auditRun(pr.before, "before", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
    logs: {
      ...(oldLog && { old: oldLog }),
      ...(newLog && { new: newLog }),
    },
  }
}

/** Runs the read-only proof audit for an explicitly selected quest and proof ID. */
export async function auditQuestProof(opts: {
  quest: string
  proofId: string
  project?: string
  guest?: boolean
  maxLogChars?: number
  snapshot?: AuditSnapshot
}): Promise<ProofAuditReport | GuestAuditReport> {
  const proofId = normalizeProofId(opts.proofId)
  const snapshot = opts.snapshot ?? await loadReadOnlySnapshot()
  const { quest, project } = selectQuest(opts.quest, opts.project, snapshot)
  const allTasks = [...snapshot.tasks.values()]
  const tasks = allTasks.filter(t => t.quest === quest.id).sort((a, b) => a.n - b.n)

  if (opts.guest) {
    return {
      guest: true,
      quest: { id: quest.id, n: quest.n, state: quest.state },
      proofId,
      summary: proofLine(quest, tasks, true),
    }
  }

  // Active execution selection strictly ignores retiredProofs.
  const plan = collectQuestProofs(tasks, quest.proofs)
  const batch = planProveAll([{ id: quest.id, tasks, proofs: quest.proofs }], { main: quest.base })
  const planEntry = plan.entries.find(e => e.id === proofId)
  const storedById = (quest.proofs ?? []).find(p => p.id === proofId)
  const activeWhat = planEntry?.what ?? storedById?.what
  const activeN = planEntry?.n ?? storedById?.n
  const activeKey = activeWhat ? proveKey(activeWhat, activeN) : undefined
  const activeRun = activeWhat?.run ? hide(activeWhat.run) : undefined

  const questRetired = retiredOf(quest)
  const retiredById = questRetired.filter(p => p.id === proofId)
  const retiredKeySet = new Set<string>()
  const retiredRunSet = new Set<string>()
  const addRetiredTarget = (pr: Proof) => {
    retiredKeySet.add(proveKey(pr.what, pr.n))
    if (pr.what.run) retiredRunSet.add(hide(pr.what.run))
  }
  for (const pr of retiredById) addRetiredTarget(pr)
  if (activeKey) {
    for (const pr of questRetired) {
      if (proveKey(pr.what, pr.n) === activeKey || (activeRun && pr.what.run && hide(pr.what.run) === activeRun)) {
        addRetiredTarget(pr)
      }
    }
  }

  const targetKey = activeKey ?? [...retiredKeySet][0]
  const matchesActive = (w: Prove, n?: number): boolean => {
    if (activeKey && proveKey(w, n) === activeKey) return true
    if (activeRun && w.run && hide(w.run) === activeRun) return true
    return false
  }
  const matchesRetired = (w: Prove, n?: number): boolean => {
    const k = proveKey(w, n)
    if (retiredKeySet.has(k)) return true
    if (w.run && retiredRunSet.has(hide(w.run))) return true
    return matchesActive(w, n)
  }
  const hasAnyTarget = Boolean(activeKey || retiredKeySet.size)

  let effective: ProofAuditReport["effective"]
  if (planEntry) {
    const runPos = plan.runIds.indexOf(planEntry.id)
    const wantIdx = runPos >= 0 ? batch.plans[0]?.where[runPos] : undefined
    const resolvedBase = planEntry.base === OLD_MAIN ? quest.base : planEntry.base
    effective = {
      id: planEntry.id,
      ...(planEntry.n !== undefined && { n: planEntry.n }),
      ...(planEntry.base !== undefined && { base: planEntry.base }),
      ...(resolvedBase !== undefined && { resolvedBase }),
      ...(planEntry.after && { after: true }),
      what: cleanProve(planEntry.what),
      ...(wantIdx !== undefined && batch.wants[wantIdx] && {
        batch: {
          want: cleanProve(batch.wants[wantIdx]!),
          ...(batch.bases[wantIdx] !== undefined && { resolvedBase: batch.bases[wantIdx] }),
          inFirst: batch.first.includes(wantIdx),
          inNews: batch.news.includes(wantIdx),
        },
      }),
    }
  }

  const maxLogChars = opts.maxLogChars ?? 4_000
  const declarations: AuditedDeclaration[] = []
  const retiredDeclarations: AuditedDeclaration[] = []
  const keysToTrace = new Set<string>()
  const noteKey = (r?: ProofRun) => { if (r?.key) keysToTrace.add(r.key) }

  for (const t of tasks) {
    for (const w of t.prove ?? []) {
      if (!matchesActive(w, t.n)) continue
      declarations.push({
        taskId: t.id,
        taskN: t.n,
        role: t.role ?? "builder",
        taskState: t.state,
        taskTitle: hide(t.title),
        ...(t.base && { taskBase: hide(t.base) }),
        ...(t.commit && { taskCommit: hide(t.commit) }),
        source: "prove",
        what: cleanProve(w),
      })
    }
    for (const pr of t.proofs ?? []) {
      const matched = hasAnyTarget ? matchesActive(pr.what, pr.n ?? t.n) : pr.id === proofId
      if (!matched) continue
      noteKey(pr.now)
      noteKey(pr.before)
      declarations.push({
        taskId: t.id,
        taskN: t.n,
        role: t.role ?? "builder",
        taskState: t.state,
        taskTitle: hide(t.title),
        ...(t.base && { taskBase: hide(t.base) }),
        ...(t.commit && { taskCommit: hide(t.commit) }),
        source: "proofs",
        proofId: pr.id,
        state: pr.state,
        ...(pr.why && { why: hide(pr.why) }),
        what: cleanProve(pr.what),
        ...(pr.now && { now: auditRun(pr.now, "now", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
        ...(pr.before && { before: auditRun(pr.before, "before", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
      })
    }
    for (const pr of retiredOf(t)) {
      const matched = hasAnyTarget ? matchesRetired(pr.what, pr.n ?? t.n) : pr.id === proofId
      if (!matched) continue
      noteKey(pr.now)
      noteKey(pr.before)
      const [oldLog, newLog] = await Promise.all([
        readAuditedLog(pr.before, snapshot.readMediaBytes, maxLogChars),
        readAuditedLog(pr.now, snapshot.readMediaBytes, maxLogChars),
      ])
      retiredDeclarations.push({
        taskId: t.id,
        taskN: t.n,
        role: t.role ?? "builder",
        taskState: t.state,
        taskTitle: hide(t.title),
        ...(t.base && { taskBase: hide(t.base) }),
        ...(t.commit && { taskCommit: hide(t.commit) }),
        source: "retiredProofs",
        retired: true,
        proofId: pr.id,
        state: pr.state,
        ...(pr.why && { why: hide(pr.why) }),
        what: cleanProve(pr.what),
        ...(pr.now && { now: auditRun(pr.now, "now", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
        ...(pr.before && { before: auditRun(pr.before, "before", pr.what.exit ?? 0, pr.what.minutes ?? 5) }),
        ...((oldLog || newLog) && { logs: { ...(oldLog && { old: oldLog }), ...(newLog && { new: newLog }) } }),
      })
    }
  }

  const matchingActiveStored = (quest.proofs ?? []).filter(pr => pr.id === proofId || matchesActive(pr.what, pr.n))
  const storedQuestProofs = await Promise.all(matchingActiveStored.map(pr => {
    noteKey(pr.now)
    noteKey(pr.before)
    return toAuditedStoredProof(pr, snapshot.readMediaBytes, maxLogChars)
  }))

  const matchingRetiredStored = questRetired.filter(pr => pr.id === proofId || matchesRetired(pr.what, pr.n))
  const retiredQuestProofs = await Promise.all(matchingRetiredStored.map(pr => {
    noteKey(pr.now)
    noteKey(pr.before)
    return toAuditedStoredProof(pr, snapshot.readMediaBytes, maxLogChars, true)
  }))

  const cacheMatches: CacheMatch[] = []
  if (keysToTrace.size) {
    const projectQuests = [...snapshot.quests.values()].filter(q => q.project === quest.project)
    const projectQuestIds = new Set(projectQuests.map(q => q.id))
    const check = (where: string, pr: Proof, retired?: true) => {
      for (const side of ["now", "before"] as const) {
        const run = pr[side]
        if (!run || !keysToTrace.has(run.key)) continue
        cacheMatches.push({
          key: run.key,
          where,
          ...(retired && { retired: true as const }),
          side,
          commit: hide(run.commit),
          ...(run.requested !== undefined && { requested: hide(run.requested) }),
          code: run.code,
          ...(run.late !== undefined && { late: run.late }),
          ...(run.reused !== undefined && { reused: run.reused }),
          ...(run.cache !== undefined && { cache: run.cache }),
          inconclusive: isInconclusiveRun(run, pr.what.exit ?? 0),
          ...(side === "before" && { legacyBefore: !hasBeforeProvenance(run) }),
        })
      }
    }
    for (const q of projectQuests) {
      for (const pr of q.proofs ?? []) check(`quest:${q.id}:${pr.id}`, pr)
      for (const pr of retiredOf(q)) check(`quest:${q.id}:retired:${pr.id}`, pr, true)
    }
    for (const t of allTasks) {
      if (!projectQuestIds.has(t.quest)) continue
      for (const pr of t.proofs ?? []) check(`task:${t.id}:${pr.id}`, pr)
      for (const pr of retiredOf(t)) check(`task:${t.id}:retired:${pr.id}`, pr, true)
    }
  }

  const duplicateTasks = [...new Set(declarations.map(d => d.taskN))].sort((a, b) => a - b)
  const retiredTasks = [...new Set(retiredDeclarations.map(d => d.taskN))].sort((a, b) => a - b)
  const retiredTargetKeys = [...retiredKeySet].map(k => hide(k))

  return {
    quest: {
      id: quest.id,
      n: quest.n,
      project: quest.project,
      projectName: hide(project?.name ?? quest.project),
      title: hide(quest.title),
      state: quest.state,
      round: quest.round,
      ...(quest.base && { base: hide(quest.base) }),
      ...(quest.commit && { commit: hide(quest.commit) }),
      ...(quest.onto && { onto: hide(quest.onto) }),
    },
    proofId,
    ...(targetKey && { targetKey: hide(targetKey) }),
    ...(retiredTargetKeys.length > 0 && { retiredTargetKeys }),
    ...(effective && { effective }),
    declarations,
    duplicateCount: declarations.length,
    duplicateTasks,
    storedQuestProofs,
    retiredDeclarations,
    retiredTasks,
    retiredQuestProofs,
    cacheMatches,
  }
}

export function parseAuditArgs(argv: readonly string[]): {
  quest: string
  proofId: string
  project?: string
  json: boolean
  guest: boolean
} {
  let quest = ""
  let proofId = ""
  let project: string | undefined
  let json = false
  let guest = false
  const pos: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--json") json = true
    else if (a === "--guest") guest = true
    else if (a === "--project" && i + 1 < argv.length) project = argv[++i]
    else if (a === "--quest" && i + 1 < argv.length) quest = argv[++i]!
    else if (a === "--proof" && i + 1 < argv.length) proofId = argv[++i]!
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`)
    else pos.push(a)
  }
  if (!quest && pos.length) quest = pos.shift()!
  if (!proofId && pos.length) proofId = pos.shift()!
  if (!quest || !proofId) {
    throw new Error("Usage: bun deploy/proof-audit.ts <quest> <proofId> [--project <name|id>] [--json]")
  }
  return { quest, proofId, ...(project ? { project } : {}), json, guest }
}

if (import.meta.main) {
  try {
    const args = parseAuditArgs(process.argv.slice(2))
    const report = await auditQuestProof(args)
    if (args.json) {
      console.log(hide(JSON.stringify(report, null, 2)))
    } else {
      console.log(formatAuditReport(report))
    }
    process.exit(0)
  } catch (e) {
    console.error(hide(e instanceof Error ? e.message : String(e)))
    process.exit(2)
  }
}
