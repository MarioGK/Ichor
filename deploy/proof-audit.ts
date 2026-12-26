#!/usr/bin/env bun
/**
 * Read-only proof diagnostic for an explicitly selected quest and proof ID:
 *   bun deploy/proof-audit.ts <quest> <proofId> [--project <name|id>] [--json]
 *
 * Enumerates every matching task declaration (including repairs), stored quest/task proof
 * results, comparison provenance, cache key matches, effective selection via collectQuestProofs
 * and planProveAll, and separately labelled sanitized old/new logs. Never writes to store or
 * media, never exposes private logs to guests, and never prints raw secrets.
 */
import { loadReadOnlySnapshot, type AuditSnapshot } from "./proof-audit-store.ts"
import { collectQuestProofs, OLD_MAIN, planProveAll, proveKey } from "../src/proof-comparison.ts"
import {
  formatCacheSource,
  formatRunStatus,
  hasBeforeProvenance,
  inconclusiveBeforeReason,
  isInconclusiveRun,
  verdict,
} from "../src/proof-evidence.ts"
import { proofLine } from "../src/proven.ts"
import { hide } from "../src/secret.ts"
import type { Project, Proof, ProofCache, ProofRun, Prove, Quest, Task } from "../src/types.ts"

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
  source: "prove" | "proofs"
  proofId?: string
  state?: Proof["state"]
  why?: string
  what: Prove
  now?: AuditedRun
  before?: AuditedRun
}

export type AuditedStoredProof = {
  id: string
  n?: number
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
  cacheMatches: CacheMatch[]
}

export type GuestAuditReport = {
  guest: true
  quest: { id: string; n: number; state: Quest["state"] }
  proofId: string
  summary: string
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

  const plan = collectQuestProofs(tasks, quest.proofs)
  const batch = planProveAll([{ id: quest.id, tasks, proofs: quest.proofs }], { main: quest.base })
  const planEntry = plan.entries.find(e => e.id === proofId)
  const storedById = (quest.proofs ?? []).find(p => p.id === proofId)
  const targetWhat = planEntry?.what ?? storedById?.what
  const targetN = planEntry?.n ?? storedById?.n
  const targetKey = targetWhat ? proveKey(targetWhat, targetN) : undefined
  const targetRun = targetWhat?.run ? hide(targetWhat.run) : undefined

  const matchesWhat = (w: Prove, n?: number): boolean => {
    if (targetKey && proveKey(w, n) === targetKey) return true
    if (targetRun && w.run && hide(w.run) === targetRun) return true
    return false
  }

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

  const declarations: AuditedDeclaration[] = []
  const keysToTrace = new Set<string>()
  const noteKey = (r?: ProofRun) => { if (r?.key) keysToTrace.add(r.key) }

  for (const t of tasks) {
    for (const w of t.prove ?? []) {
      if (!matchesWhat(w, t.n)) continue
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
      const matched = targetKey ? matchesWhat(pr.what, pr.n ?? t.n) : pr.id === proofId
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
  }

  const maxLogChars = opts.maxLogChars ?? 4_000
  const matchingStored = (quest.proofs ?? []).filter(pr => pr.id === proofId || matchesWhat(pr.what, pr.n))
  const storedQuestProofs: AuditedStoredProof[] = await Promise.all(matchingStored.map(async pr => {
    noteKey(pr.now)
    noteKey(pr.before)
    const [oldLog, newLog] = await Promise.all([
      readAuditedLog(pr.before, snapshot.readMediaBytes, maxLogChars),
      readAuditedLog(pr.now, snapshot.readMediaBytes, maxLogChars),
    ])
    const v = pr.now ? verdict(pr.what, pr.now, pr.before) : undefined
    return {
      id: pr.id,
      ...(pr.n !== undefined && { n: pr.n }),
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
  }))

  const cacheMatches: CacheMatch[] = []
  if (keysToTrace.size) {
    const projectQuests = [...snapshot.quests.values()].filter(q => q.project === quest.project)
    const projectQuestIds = new Set(projectQuests.map(q => q.id))
    const check = (where: string, pr: Proof) => {
      for (const side of ["now", "before"] as const) {
        const run = pr[side]
        if (!run || !keysToTrace.has(run.key)) continue
        cacheMatches.push({
          key: run.key,
          where,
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
    }
    for (const t of allTasks) {
      if (!projectQuestIds.has(t.quest)) continue
      for (const pr of t.proofs ?? []) check(`task:${t.id}:${pr.id}`, pr)
    }
  }

  const duplicateTasks = [...new Set(declarations.map(d => d.taskN))].sort((a, b) => a - b)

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
    ...(effective && { effective }),
    declarations,
    duplicateCount: declarations.length,
    duplicateTasks,
    storedQuestProofs,
    cacheMatches,
  }
}

function fmtRunLines(label: string, r: AuditedRun): string[] {
  const status = formatRunStatus(r)
  const cache = formatCacheSource(r) ?? "legacy/unknown"
  const flags = [
    r.inconclusive ? "INCONCLUSIVE" : "",
    r.legacyBefore ? "LEGACY_NO_PROVENANCE" : "",
  ].filter(Boolean).join(", ")
  const lines = [
    `  ${label}: ${status} in ${(r.ms / 1000).toFixed(1)}s on ${r.server}${flags ? ` [${flags}]` : ""}`,
    `    key: ${r.key}`,
    `    requested: ${r.requested ?? "(unrecorded)"} | actual: ${r.commit} | tree: ${r.tree}`,
    `    cache: ${cache} | reused: ${r.reused === undefined ? "(unrecorded)" : String(r.reused)}${r.out ? ` | media: ${r.out}` : ""}`,
  ]
  if (r.from) lines.push(`    copied from: ${r.from}`)
  if (r.files !== undefined) {
    const manifest = r.files.length
      ? r.files.map(f => (f.blob ? `${f.path}@${f.blob.slice(0, 12)}` : `${f.path}@(missing)`)).join(", ")
      : "(none)"
    lines.push(`    files: ${manifest}`)
  }
  if (r.error) lines.push(`    error: ${r.error}`)
  if (r.inconclusiveWhy) lines.push(`    inconclusive why: ${r.inconclusiveWhy}`)
  if (r.last) lines.push(`    last: ${r.last}`)
  return lines
}

/** Formats a proof audit report as sanitized plain text. */
export function formatAuditReport(report: ProofAuditReport | GuestAuditReport): string {
  if (report.guest) {
    return hide(`Quest Q${report.quest.n} (${report.quest.state}) ${report.proofId}: ${report.summary}`)
  }
  const lines: string[] = [
    `Quest Q${report.quest.n} (${report.quest.id}) in ${report.quest.projectName}: ${report.quest.title}`,
    `State: ${report.quest.state} | Round: ${report.quest.round} | Base: ${report.quest.base ?? "(none)"} | Commit: ${report.quest.commit ?? "(none)"}`,
    `Proof ID: ${report.proofId}${report.targetKey ? ` | Key: ${report.targetKey}` : ""}`,
  ]

  lines.push("")
  lines.push("Effective selection:")
  if (!report.effective) {
    lines.push("  (no matching proof entry in collectQuestProofs)")
  } else {
    const e = report.effective
    lines.push(`  ${e.id} (owner task: ${e.n !== undefined ? `T${e.n}` : "none"}, base: ${e.base ?? "(none)"}${e.resolvedBase ? ` -> ${e.resolvedBase}` : ""}${e.after ? ", runs after live" : ""})`)
    if (e.what.run) lines.push(`  command: $ ${e.what.run}`)
    lines.push(`  before: ${Boolean(e.what.before)} | files: ${e.what.files?.length ? e.what.files.join(", ") : "(none)"}`)
    if (e.batch) {
      lines.push(`  planProveAll: before=${Boolean(e.batch.want.before)}, resolvedBase=${e.batch.resolvedBase ?? "(none)"}, first=${e.batch.inFirst}, news=${e.batch.inNews}`)
    }
  }

  lines.push("")
  lines.push(`Matching task declarations (${report.duplicateCount} across ${report.duplicateTasks.length} ${report.duplicateTasks.length === 1 ? "task" : "tasks"}${report.duplicateTasks.length ? `: ${report.duplicateTasks.map(n => `T${n}`).join(", ")}` : ""}):`)
  if (!report.declarations.length) {
    lines.push("  (none)")
  } else {
    for (const d of report.declarations) {
      lines.push(`  - T${d.taskN} [${d.role}, ${d.taskState}] (${d.taskId}) via ${d.source}${d.proofId ? `:${d.proofId}` : ""} | taskBase: ${d.taskBase ?? "(none)"}`)
      if (d.what.run) lines.push(`    cmd: $ ${d.what.run}`)
      lines.push(`    before: ${Boolean(d.what.before)} | files: ${d.what.files?.length ? d.what.files.join(", ") : "(none)"}${d.state ? ` | state: ${d.state}` : ""}`)
      if (d.why) lines.push(`    why: ${d.why}`)
      if (d.now) lines.push(...fmtRunLines("now", d.now))
      if (d.before) lines.push(...fmtRunLines("before", d.before))
    }
  }

  lines.push("")
  lines.push(`Stored quest proof results (${report.storedQuestProofs.length}):`)
  if (!report.storedQuestProofs.length) {
    lines.push("  (none)")
  } else {
    for (const sp of report.storedQuestProofs) {
      lines.push(`  ${sp.id} (task: ${sp.n !== undefined ? `T${sp.n}` : "none"}, state: ${sp.state})`)
      if (sp.what.run) lines.push(`  command: $ ${sp.what.run}`)
      lines.push(`  before: ${Boolean(sp.what.before)} | files: ${sp.what.files?.length ? sp.what.files.join(", ") : "(none)"}`)
      if (sp.why) lines.push(`  stored why: ${sp.why}`)
      if (sp.verdictNow) lines.push(`  current verdict: ${sp.verdictNow.state}${sp.verdictNow.why ? ` — ${sp.verdictNow.why}` : ""}`)
      if (sp.now) lines.push(...fmtRunLines("Now", sp.now))
      if (sp.before) lines.push(...fmtRunLines("Before", sp.before))
      if (sp.logs.old) {
        lines.push(`  Old log${sp.logs.old.mediaId ? ` (${sp.logs.old.mediaId}${sp.logs.old.missing ? ", missing" : ""})` : ""}:`)
        lines.push(sp.logs.old.text ? sp.logs.old.text.split("\n").map(l => `    ${l}`).join("\n") : "    (no output)")
      }
      if (sp.logs.new) {
        lines.push(`  New log${sp.logs.new.mediaId ? ` (${sp.logs.new.mediaId}${sp.logs.new.missing ? ", missing" : ""})` : ""}:`)
        lines.push(sp.logs.new.text ? sp.logs.new.text.split("\n").map(l => `    ${l}`).join("\n") : "    (no output)")
      }
    }
  }

  lines.push("")
  lines.push(`Cache key matches in project (${report.cacheMatches.length}):`)
  if (!report.cacheMatches.length) {
    lines.push("  (none)")
  } else {
    for (const m of report.cacheMatches) {
      const tags = [
        m.reused ? `reused:${m.cache ?? "store"}` : (m.cache ?? "legacy"),
        m.inconclusive ? "INCONCLUSIVE" : "",
        m.legacyBefore ? "LEGACY_NO_PROVENANCE" : "",
      ].filter(Boolean).join(", ")
      lines.push(`  - ${m.key.slice(0, 12)}… ${m.where} (${m.side}) commit=${m.commit.slice(0, 8)} code=${m.late ? "timeout" : String(m.code)} [${tags}]`)
    }
  }

  return hide(lines.join("\n"))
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
