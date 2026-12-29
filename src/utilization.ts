import { isStrong } from "./adaptive-route.ts"
import { isFlash } from "./model-list.ts"
import { familyOf } from "./model-words.ts"

export type ModelBucket = "flash" | "helium" | "strong" | "other"

export type BenchmarkCohortRow = {
  model: string | null
  role: string
  work: string
  workspace?: number
  attempts: number
  done: number
  failed: number
  lost: number
  running?: number
  stopped?: number
  unknown?: number
  retries: number
  limitFailures: number
  resolved: number
  completionPct: number | null
  timedDone: number
  p50Ms: number | null
  p95Ms: number | null
}

export type BenchmarkReportLike = {
  version?: number
  coverage?: {
    workspaces?: number
    quests?: number
    noAgentHistory?: number
    cappedAgentHistories?: number
    cappedEvents?: number
    cappedGodHistories?: number
    excessTaskStarts?: number
    spanningTaskRecords?: number
    limitWaits?: number
  }
  quota?: {
    ageMs?: number | null
    providers?: readonly { provider: string; now: number | null; week: number | null }[]
  }
  all?: {
    attempts: number
    done: number
    failed: number
    lost: number
    resolved: number
    retries: number
    limitFailures: number
    completionPct: number | null
    p50Ms: number | null
    p95Ms: number | null
  }
  models?: readonly {
    model: string | null
    attempts: number
    done: number
    failed: number
    lost: number
    resolved: number
    retries: number
    limitFailures: number
    completionPct: number | null
    p50Ms: number | null
    p95Ms: number | null
  }[]
  cohorts?: readonly BenchmarkCohortRow[]
  workspaces?: readonly BenchmarkCohortRow[]
}

export type BucketCounts = {
  attempts: number
  resolved: number
  done: number
  failed: number
  lost: number
  retries: number
  limitFailures: number
  completionPct: number | null
}

export type RoleUtilization = {
  role: string
  workspace?: number
  totalAttempts: number
  flashAttempts: number
  flashShare: number | null
  heliumAttempts: number
  heliumShare: number | null
  lightAttempts: number
  lightShare: number | null
  strongAttempts: number
  strongShare: number | null
  otherAttempts: number
  otherShare: number | null
  buckets: Record<ModelBucket, BucketCounts>
}

export type UtilizationSummary = {
  totalAttempts: number
  flashAttempts: number
  flashShare: number | null
  heliumAttempts: number
  heliumShare: number | null
  lightAttempts: number
  lightShare: number | null
  strongAttempts: number
  strongShare: number | null
  byRole: RoleUtilization[]
  byWorkspaceRole: RoleUtilization[]
  models: {
    model: string | null
    bucket: ModelBucket
    attempts: number
    resolved: number
    completionPct: number | null
    p50Ms: number | null
    p95Ms: number | null
    retries: number
  }[]
  limits: string[]
}

export function classifyModel(model: string | null | undefined): ModelBucket {
  if (!model) return "other"
  if (isFlash(model)) return "flash"
  if (familyOf(model) === "gemini-helium") return "helium"
  if (isStrong(model)) return "strong"
  return "other"
}

function share(part: number, total: number): number | null {
  return total > 0 ? Math.round((part / total) * 10_000) / 10_000 : null
}

function pct(done: number, resolved: number): number | null {
  return resolved >= 10 ? Math.round((done / resolved) * 10_000) / 100 : null
}

function emptyBucket(): BucketCounts {
  return { attempts: 0, resolved: 0, done: 0, failed: 0, lost: 0, retries: 0, limitFailures: 0, completionPct: null }
}

function aggregateRoles(rows: readonly BenchmarkCohortRow[], includeWorkspace: boolean): RoleUtilization[] {
  const groups = new Map<string, { role: string; workspace?: number; buckets: Record<ModelBucket, BucketCounts> }>()
  for (const r of rows) {
    const key = includeWorkspace ? `${r.workspace ?? 0}\0${r.role}` : r.role
    let g = groups.get(key)
    if (!g) {
      g = {
        role: r.role,
        ...(includeWorkspace && r.workspace !== undefined ? { workspace: r.workspace } : {}),
        buckets: {
          flash: emptyBucket(),
          helium: emptyBucket(),
          strong: emptyBucket(),
          other: emptyBucket(),
        },
      }
      groups.set(key, g)
    }
    const b = g.buckets[classifyModel(r.model)]
    b.attempts += r.attempts
    b.resolved += r.resolved
    b.done += r.done
    b.failed += r.failed
    b.lost += r.lost
    b.retries += r.retries
    b.limitFailures += r.limitFailures
  }

  return [...groups.values()]
    .map(g => {
      for (const b of Object.values(g.buckets)) b.completionPct = pct(b.done, b.resolved)
      const flashAttempts = g.buckets.flash.attempts
      const heliumAttempts = g.buckets.helium.attempts
      const strongAttempts = g.buckets.strong.attempts
      const otherAttempts = g.buckets.other.attempts
      const lightAttempts = flashAttempts + heliumAttempts
      const totalAttempts = lightAttempts + strongAttempts + otherAttempts
      return {
        role: g.role,
        ...(g.workspace !== undefined ? { workspace: g.workspace } : {}),
        totalAttempts,
        flashAttempts,
        flashShare: share(flashAttempts, totalAttempts),
        heliumAttempts,
        heliumShare: share(heliumAttempts, totalAttempts),
        lightAttempts,
        lightShare: share(lightAttempts, totalAttempts),
        strongAttempts,
        strongShare: share(strongAttempts, totalAttempts),
        otherAttempts,
        otherShare: share(otherAttempts, totalAttempts),
        buckets: g.buckets,
      }
    })
    .sort((a, b) => (a.workspace ?? 0) - (b.workspace ?? 0) || b.totalAttempts - a.totalAttempts || a.role.localeCompare(b.role))
}

export function summarizeBenchmarkUtilization(report: BenchmarkReportLike): UtilizationSummary {
  const cohorts = Array.isArray(report.cohorts) ? report.cohorts : []
  const workspaces = Array.isArray(report.workspaces) ? report.workspaces : []
  const byRole = aggregateRoles(cohorts, false)
  const byWorkspaceRole = aggregateRoles(workspaces, true)

  const flashAttempts = byRole.reduce((n, r) => n + r.flashAttempts, 0)
  const heliumAttempts = byRole.reduce((n, r) => n + r.heliumAttempts, 0)
  const strongAttempts = byRole.reduce((n, r) => n + r.strongAttempts, 0)
  const lightAttempts = flashAttempts + heliumAttempts
  const totalAttempts = byRole.reduce((n, r) => n + r.totalAttempts, 0)

  const models = (Array.isArray(report.models) ? report.models : [])
    .map(m => ({
      model: m.model,
      bucket: classifyModel(m.model),
      attempts: m.attempts,
      resolved: m.resolved,
      completionPct: m.completionPct,
      p50Ms: m.p50Ms,
      p95Ms: m.p95Ms,
      retries: m.retries,
    }))
    .sort((a, b) => b.attempts - a.attempts || (a.model ?? "").localeCompare(b.model ?? ""))

  const limits: string[] = [
    "Completion measures finished agent turns among done/failed/lost; it does not prove Angel approval or deployment.",
    "Only OpenCode Go Flash routes count as Flash; direct non-Go DeepSeek routes stay in other.",
  ]
  const c = report.coverage
  if (c) {
    if ((c.cappedEvents ?? 0) > 0) limits.push(`${c.cappedEvents} quest(s) hit the 400-event history cap; older starts may be truncated.`)
    if ((c.cappedGodHistories ?? 0) > 0) limits.push(`${c.cappedGodHistories} workspace(s) hit the 40-turn God history cap.`)
    if ((c.excessTaskStarts ?? 0) > 0) limits.push(`${c.excessTaskStarts} extra begun event(s) had no separate retained agent record.`)
    if ((c.spanningTaskRecords ?? 0) > 0) limits.push(`${c.spanningTaskRecords} reused task record(s) spanned multiple starts and are marked unknown.`)
    if ((c.limitWaits ?? 0) > 0) limits.push(`${c.limitWaits} project-level limit wait event(s) are recorded without per-model attribution.`)
  }
  if (!report.quota?.providers?.length) {
    limits.push("No fresh (<60s) provider quota snapshot was attached to this report.")
  }

  return {
    totalAttempts,
    flashAttempts,
    flashShare: share(flashAttempts, totalAttempts),
    heliumAttempts,
    heliumShare: share(heliumAttempts, totalAttempts),
    lightAttempts,
    lightShare: share(lightAttempts, totalAttempts),
    strongAttempts,
    strongShare: share(strongAttempts, totalAttempts),
    byRole,
    byWorkspaceRole,
    models,
    limits,
  }
}

export type SlotServerSnapshot = {
  id: string
  online: boolean
  rented?: boolean
  godsOnly?: boolean
  ill?: boolean
  freeSlots: number
  busySlots: number
  models: readonly string[]
}

export type FleetSlotSnapshot = {
  fallback: "auto" | "ask" | "rule"
  partyOrder: "auto" | "configured"
  allowedParty: readonly string[]
  allowedLeader: readonly string[]
  allowedJudge: readonly string[]
  servers: readonly SlotServerSnapshot[]
  waiting?: {
    scouts?: number
    planning?: number
    routineBuilders?: number
    demandingBuilders?: number
    seraphChecks?: number
  }
}

export type IdleSlotReport = {
  ownedWorkers: number
  totalFreeWorkerSlots: number
  totalBusyWorkerSlots: number
  workerUtilization: number | null
  stages: {
    scouts: { flashIdleSlots: number; heliumOnlyIdleSlots: number; sharedLightIdleSlots: number; totalLightIdleSlots: number }
    planning: { strongIdleSlots: number }
    building: { flashIdleSlots: number; heliumOnlyIdleSlots: number; sharedLightIdleSlots: number; strongIdleSlots: number }
    review: { leadFlashIdleSlots: number; seraphSpareFlashSlots: number }
  }
  idleGaps: { stage: "scouts" | "planning" | "building" | "review"; waiting: number; idleEligibleSlots: number; note: string }[]
}

const hasAny = (serverModels: readonly string[], allowed: readonly string[], pred: (m: string) => boolean) => {
  const listed = new Set(serverModels)
  return allowed.some(m => pred(m) && listed.has(m))
}

export function measureIdleSlots(snapshot: FleetSlotSnapshot): IdleSlotReport {
  const auto = snapshot.fallback === "auto" && snapshot.partyOrder !== "configured"
  const eligible = snapshot.servers.filter(s => s.online && !s.ill && !s.rented)
  const workers = eligible.filter(s => !s.godsOnly)

  let totalFreeWorkerSlots = 0
  let totalBusyWorkerSlots = 0
  let flashIdleSlots = 0
  let heliumOnlyIdleSlots = 0
  let sharedLightIdleSlots = 0
  let strongBuildIdleSlots = 0
  let planningStrongIdleSlots = 0
  let leadFlashIdleSlots = 0
  let seraphSpareFlashSlots = 0

  for (const s of workers) {
    const free = Math.max(0, Math.floor(s.freeSlots))
    const busy = Math.max(0, Math.floor(s.busySlots))
    totalFreeWorkerSlots += free
    totalBusyWorkerSlots += busy
    if (free === 0) continue

    const hasFlash = auto && hasAny(s.models, snapshot.allowedParty, isFlash)
    const hasHelium = auto && hasAny(s.models, snapshot.allowedParty, m => familyOf(m) === "gemini-helium")
    if (hasFlash) {
      flashIdleSlots += free
      if (hasHelium) sharedLightIdleSlots += free
    } else if (hasHelium) {
      heliumOnlyIdleSlots += free
    }
    if (hasAny(s.models, snapshot.allowedParty, isStrong)) strongBuildIdleSlots += free
    if (hasAny(s.models, snapshot.allowedLeader, isStrong)) planningStrongIdleSlots += free
  }

  for (const s of eligible) {
    const free = Math.max(0, Math.floor(s.freeSlots))
    if (free === 0) continue
    if (hasAny(s.models, snapshot.allowedJudge, isFlash)) {
      leadFlashIdleSlots += free
      if (auto && free >= 2) seraphSpareFlashSlots += free - 1
    }
  }

  const totalLightIdleSlots = flashIdleSlots + heliumOnlyIdleSlots
  const totalWorkerSlots = totalFreeWorkerSlots + totalBusyWorkerSlots
  const w = snapshot.waiting ?? {}
  const idleGaps: IdleSlotReport["idleGaps"] = []

  if ((w.scouts ?? 0) > 0 && totalLightIdleSlots > 0) {
    idleGaps.push({
      stage: "scouts",
      waiting: w.scouts!,
      idleEligibleSlots: totalLightIdleSlots,
      note: `${w.scouts} waiting scout(s) with ${totalLightIdleSlots} idle light slot(s) (${flashIdleSlots} Flash, ${heliumOnlyIdleSlots} Helium-only).`,
    })
  }
  if ((w.planning ?? 0) > 0 && planningStrongIdleSlots > 0) {
    idleGaps.push({
      stage: "planning",
      waiting: w.planning!,
      idleEligibleSlots: planningStrongIdleSlots,
      note: `${w.planning} waiting planning turn(s) with ${planningStrongIdleSlots} idle strong-Leader slot(s).`,
    })
  }
  if ((w.routineBuilders ?? 0) > 0 && totalLightIdleSlots > 0) {
    idleGaps.push({
      stage: "building",
      waiting: w.routineBuilders!,
      idleEligibleSlots: totalLightIdleSlots,
      note: `${w.routineBuilders} waiting routine builder(s) with ${totalLightIdleSlots} idle light slot(s) (${flashIdleSlots} Flash, ${heliumOnlyIdleSlots} Helium-only).`,
    })
  }
  if ((w.demandingBuilders ?? 0) > 0 && strongBuildIdleSlots > 0) {
    idleGaps.push({
      stage: "building",
      waiting: w.demandingBuilders!,
      idleEligibleSlots: strongBuildIdleSlots,
      note: `${w.demandingBuilders} waiting demanding builder(s) with ${strongBuildIdleSlots} idle strong-model slot(s).`,
    })
  }
  if ((w.seraphChecks ?? 0) > 0 && seraphSpareFlashSlots > 0) {
    idleGaps.push({
      stage: "review",
      waiting: w.seraphChecks!,
      idleEligibleSlots: seraphSpareFlashSlots,
      note: `${w.seraphChecks} waiting Seraph check(s) with ${seraphSpareFlashSlots} idle spare Flash review slot(s).`,
    })
  }

  return {
    ownedWorkers: workers.length,
    totalFreeWorkerSlots,
    totalBusyWorkerSlots,
    workerUtilization: share(totalBusyWorkerSlots, totalWorkerSlots),
    stages: {
      scouts: { flashIdleSlots, heliumOnlyIdleSlots, sharedLightIdleSlots, totalLightIdleSlots },
      planning: { strongIdleSlots: planningStrongIdleSlots },
      building: { flashIdleSlots, heliumOnlyIdleSlots, sharedLightIdleSlots, strongIdleSlots: strongBuildIdleSlots },
      review: { leadFlashIdleSlots, seraphSpareFlashSlots },
    },
    idleGaps,
  }
}
