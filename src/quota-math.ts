/**
 * Quota types, pacing math, formatting, "Use Next" selection and reset timeline math.
 * Pure TypeScript without imports, shared by the server and the browser page.
 */

export type QuotaProvider = "claude" | "codex" | "antigravity" | "xai" | "zai"
export type QuotaPlanTier = "standard" | "premium" | "flagship"
export type QuotaTone = "ok" | "warn" | "crit" | "muted"
export type QuotaMode = "weekly" | "session"
export type QuotaPaceStatus = "exhausted" | "over" | "under" | "on_pace" | "early"
export type QuotaPaceTone = "crit" | "warn" | "under" | "ok" | "muted"

export type QuotaZaiDetail = {
  modelCode: string
  usage: number
}

export type QuotaWindow = {
  id: string
  label: string
  shortLabel?: string
  usedPercent: number | null
  remainingPercent: number | null
  resetAtMs: number | null
  periodHours: number | null
  windowSeconds: number | null
  used?: number | null
  limit?: number | null
  remaining?: number | null
  unitLabel?: string | null
  details?: QuotaZaiDetail[]
}

export type QuotaDollarWindow = {
  key: string
  limitDollars: number | null
  usedDollars: number | null
  remainingDollars: number | null
  usedPercent: number | null
  remainingPercent: number | null
  resetAtMs: number | null
}

export type QuotaExtraUsage = {
  isEnabled: boolean | null
  monthlyLimit: number | null
  usedCredits: number | null
  utilization: number | null
  currency: string
  disabledReason: string | null
  userDisabled: boolean | null
  spendLimitReached: boolean | null
}

export type QuotaResetGrant = {
  id: string
  label: string
  resetsLeft: number
  resetsTotal: number
  endsAtMs: number | null
}

export type QuotaResetCredit = {
  id: string
  status: string
  grantedAt: string
  grantedAtMs: number | null
  expiresAt: string
  expiresAtMs: number
}

export type QuotaAntigravityBucket = {
  id: string
  label: string
  window: string | null
  remainingFraction: number
  remainingPercent: number
  usedPercent: number
  resetTime: string | null
  resetAtMs: number | null
  periodHours: number | null
  windowSeconds: number | null
  description: string | null
}

export type QuotaAntigravityGroup = {
  id: string
  label: string
  description: string | null
  buckets: QuotaAntigravityBucket[]
}

export type QuotaXaiProductUsage = {
  product: string
  usagePercent: number
}

export type QuotaXaiBilling = {
  mode: "billing" | "paid-health"
  source: "cli-chat-proxy" | "api.x.ai"
  periodType: "weekly" | "monthly" | "daily" | "unknown"
  usagePercent: number | null
  periodStart?: string | null
  periodEnd?: string | null
  resetAtMs: number | null
  periodHours: number | null
  windowSeconds?: number | null
  productUsage: QuotaXaiProductUsage[]
  monthlyLimitCents?: number | null
  usedCents?: number | null
  includedUsedCents?: number | null
  onDemandCapCents?: number | null
  onDemandUsedCents?: number | null
  onDemandUsedPercent?: number | null
  prepaidBalanceCents?: number | null
  billingPeriodStart?: string | null
  billingPeriodEnd?: string | null
  monthlyUsedPercent?: number | null
}

export type QuotaData = {
  provider: QuotaProvider
  planLabel?: string | null
  planTier?: QuotaPlanTier
  planType?: string | null
  fiveHour?: QuotaWindow | null
  weekly?: QuotaWindow | null
  windows?: QuotaWindow[]
  subWindows?: QuotaWindow[]
  dollarWindows?: QuotaDollarWindow[]
  extraUsage?: QuotaExtraUsage | null
  resetGrants?: QuotaResetGrant[]
  creditBalance?: string | null
  creditsUnlimited?: boolean
  resetCreditsAvailableCount?: number | null
  resetCredits?: QuotaResetCredit[]
  subscriptionActiveUntilMs?: number | null
  groups?: QuotaAntigravityGroup[]
  billing?: QuotaXaiBilling | null
  monthlyRemaining?: number | null
  mcp?: QuotaWindow | null
  level?: string | null
  renewsAt?: string | null
  billingCycle?: string | null
}

export type QuotaAccount = {
  key: string
  provider: QuotaProvider
  name: string
  plan?: string
  planTier?: QuotaPlanTier
  disabled: boolean
  status: string
  statusMessage?: string
  needsSignIn?: boolean
  at?: number
  why?: string
  verifyUrl?: string
  lastRefreshMs?: number
  tokenExpiresMs?: number
  data?: QuotaData
}

export type QuotaView = {
  connected: boolean
  reading: boolean
  tried?: number
  at?: number
  why?: string
  accounts: QuotaAccount[]
}

export type WindowPacing = {
  usedPct: number
  remainingPct: number
  resetsAt: number
  windowSeconds: number
  remainingSec: number
  elapsedSec: number
  elapsedPct: number
  targetUsedPct: number
  targetRemainingPct: number
  paceDeltaPct: number
  paceRatio: number | null
  unit: "day" | "hour"
  unitSeconds: number
  unitLabel: "/d" | "/h"
  windowUnits: number
  elapsedUnits: number
  remainingUnits: number
  targetRatePerUnit: number
  actualRatePerUnit: number | null
  safeBudgetPerUnit: number
  projectedTotalPct: number | null
  exhaustsAtMs: number | null
  earlyBySec: number
  unusedAtResetPct: number | null
  status: QuotaPaceStatus
  statusLabel: string
  statusBadge: string
  statusTone: QuotaPaceTone
  safeBudgetText: string
  targetRateText: string
  projectionText: string
  tooltipText: string
}

export type PacingItem = {
  key: string
  provider: QuotaProvider
  providerLabel: string
  providerAccent: string
  displayName: string
  shortName: string
  planLabel: string | null
  windowLabel: string
  pacing: WindowPacing
}

export type PacingShift = {
  from: PacingItem
  to: PacingItem
  sameProvider: boolean
  unit: "day" | "hour"
  unitLabel: "/d" | "/h"
  fromBudgetPerUnit: number
  toBudgetPerUnit: number
  budgetDeltaPerUnit: number
  deltaText: string
  fromCue: string
  toCue: string
  summaryText: string
}

export type PacingAdvice = {
  mode: QuotaMode
  unit: "day" | "hour"
  unitLabel: "/d" | "/h"
  useMore: PacingItem[]
  useLess: PacingItem[]
  exhausted: PacingItem[]
  onPace: PacingItem[]
  early: PacingItem[]
  shifts: PacingShift[]
  totalEvaluated: number
}

export type UseNextPick = {
  account: QuotaAccount
  provider: QuotaProvider
  remaining: number
  pacing: WindowPacing | null
  score: number
}

export type AccountHealthSummary = {
  active: number
  healthy: number
  warning: number
  critical: number
  errors: number
  loading: number
  disabled: number
}

export type TimelineSpan = {
  startMs: number
  endMs: number
  days: number
}

export type TimelineColumn = {
  at: number
  durationMs: number
  isDayStart: boolean
  isToday: boolean
  isWeekend: boolean
  weekday: string
  label: string
}

export type TimelineLane = {
  id: string
  provider: QuotaProvider
  accountName: string
  groupName: string | null
  anchorMs: number
  periodHours: number | null
  windowSeconds: number | null
  remaining: number | null
  usedPercent: number | null
  limits: { label: string; remaining: number }[]
  resetCredits: QuotaResetCredit[]
}

export type TimelineBar = {
  startMs: number
  endMs: number
  leftPercent: number
  widthPercent: number
  state: "past" | "live" | "next"
  remaining: number | null
  usedFillPercent: number | null
}

export type ResetCreditMarker = QuotaResetCredit & {
  leftPercent: number
}

export type ProjectedExhaustionMarker = {
  exhaustsAtMs: number
  resetsAtMs: number
  earlyBySec: number
  earlyLabel: string
  leftPercent: number
  unit: "day" | "hour"
  pacing: WindowPacing
}

export const HOUR_MS = 3_600_000
export const MINUTE_MS = 60_000
export const DAY_MS = 24 * HOUR_MS
export const SESSION_PERIOD_HOURS = 5
export const SPAN_DAYS: Record<QuotaMode, number> = { weekly: 14, session: 3 }
export const PROVIDER_ORDER: readonly QuotaProvider[] = ["claude", "codex", "antigravity", "xai", "zai"]

export const PROVIDER_META: Record<QuotaProvider, { id: QuotaProvider; label: string; accent: string }> = {
  claude: { id: "claude", label: "Claude", accent: "#c26a40" },
  codex: { id: "codex", label: "Codex", accent: "#6366f1" },
  antigravity: { id: "antigravity", label: "Antigravity", accent: "#14b8a6" },
  xai: { id: "xai", label: "xAI", accent: "#9ca3af" },
  zai: { id: "zai", label: "GLM", accent: "#a78bfa" },
}

export const PACE_STATUS_META: Record<QuotaPaceStatus, { label: string; badge: string; tone: QuotaPaceTone }> = {
  exhausted: { label: "Limit hit", badge: "LIMIT HIT", tone: "crit" },
  over: { label: "Use less", badge: "USE LESS", tone: "warn" },
  under: { label: "Use more", badge: "USE MORE", tone: "under" },
  on_pace: { label: "On pace", badge: "ON PACE", tone: "ok" },
  early: { label: "Just reset", badge: "JUST RESET", tone: "muted" },
}

const PACE_EARLY_ELAPSED_PCT = 5
const PACE_EARLY_USED_PCT = 15
const PACE_DELTA_THRESHOLD = 10
const PACE_UNDER_MIN_REMAINING = 15
const PACE_EARLY_EXHAUST_FRACTION = 0.1

function clampPercent(v: number): number {
  return Math.min(100, Math.max(0, v))
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string") {
    const s = v.trim()
    if (!s) return null
    const n = Number(s)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function parseTimestampQuick(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v
  if (typeof v === "string") {
    const s = v.trim()
    if (!s) return null
    const normalized = s.replace(/(\.\d{6})\d+/, "$1")
    const ms = new Date(normalized).getTime()
    if (Number.isFinite(ms)) return ms
    const n = Number(s)
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n
  }
  return null
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

// --- Formatting ---

export function quotaTone(remainingPercent: number | null | undefined): QuotaTone {
  if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent)) return "muted"
  if (remainingPercent > 40) return "ok"
  if (remainingPercent >= 15) return "warn"
  return "crit"
}

export function formatMonthDay(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
}

export function formatClock(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatShortDateTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "--"
  return `${formatMonthDay(ms)} ${formatClock(ms)}`
}

export function formatFullDateTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "--"
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatCountdown(targetMs: number | null | undefined, nowMs: number): string {
  if (typeof targetMs !== "number" || !Number.isFinite(targetMs)) return ""
  const diff = targetMs - nowMs
  if (diff <= 0) return "now"
  const totalMins = Math.max(1, Math.ceil(diff / MINUTE_MS))
  const days = Math.floor(totalMins / 1440)
  const hours = Math.floor((totalMins % 1440) / 60)
  const mins = totalMins % 60
  if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`
  if (hours > 0) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`
  return `in ${mins}m`
}

export function formatUsdCents(cents: number | null | undefined): string {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "--"
  const dollars = cents / 100
  return "$" + (Math.abs(dollars) >= 100 && Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2))
}

export function formatRateCompact(rate: number | null | undefined, unitLabel = ""): string {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "--"
  const abs = Math.abs(rate)
  const num = abs >= 10 || abs === 0 ? String(Math.round(rate)) : rate.toFixed(1).replace(/\.0$/, "")
  return `${num}%${unitLabel}`
}

export function formatRateExact(rate: number | null | undefined, unitLabel = ""): string {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "--"
  const num = Math.abs(rate) >= 100 ? String(Math.round(rate)) : rate.toFixed(1).replace(/\.0$/, "")
  return `${num}%${unitLabel}`
}

export function formatDurationBrief(seconds: number | null | undefined, unit: "day" | "hour" = "hour"): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "0m"
  if (unit === "day") {
    if (seconds >= 86400) return `${(seconds / 86400).toFixed(1).replace(/\.0$/, "")}d`
    if (seconds >= 3600) return `${Math.max(1, Math.round(seconds / 3600))}h`
    return `${Math.max(1, Math.round(seconds / 60))}m`
  }
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1).replace(/\.0$/, "")}h`
  return `${Math.max(1, Math.round(seconds / 60))}m`
}

export function formatCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "--"
  return Math.round(value).toLocaleString("en-US")
}

export function compactAccountName(name: string, stripDomain = false): string {
  const raw = String(name || "Unnamed")
  const uuidMatch = raw.match(/^([a-z0-9]+)-([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-([0-9a-f]{12})$/i)
  if (uuidMatch) return `${uuidMatch[1]}-${uuidMatch[2]!.slice(0, 4)}...${uuidMatch[3]!.slice(-4)}`
  if (stripDomain && raw.includes("@")) return raw.split("@")[0]!
  if (raw.length > 34 && !raw.includes("@")) return `${raw.slice(0, 14)}...${raw.slice(-6)}`
  return raw
}

// --- Health & lowest remaining ---

export function lowestRemainingForQuota(data: QuotaData | null | undefined): number | null {
  if (!data) return null
  const values: number[] = []
  if (typeof data.fiveHour?.remainingPercent === "number") values.push(data.fiveHour.remainingPercent)
  if (typeof data.weekly?.remainingPercent === "number") values.push(data.weekly.remainingPercent)
  if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      for (const b of g.buckets ?? []) {
        if (typeof b.remainingPercent === "number") values.push(b.remainingPercent)
      }
    }
  }
  if (!values.length) return null
  return Math.min(...values)
}

export function accountHealthSummary(accounts: readonly QuotaAccount[]): AccountHealthSummary {
  let active = 0
  let healthy = 0
  let warning = 0
  let critical = 0
  let errors = 0
  let loading = 0
  let disabled = 0

  for (const acct of accounts) {
    if (acct.disabled) {
      disabled += 1
      continue
    }
    active += 1
    if (acct.why) {
      errors += 1
      continue
    }
    if (!acct.data) {
      loading += 1
      continue
    }
    const minRemaining = lowestRemainingForQuota(acct.data)
    const tone = quotaTone(minRemaining)
    if (tone === "crit") critical += 1
    else if (tone === "warn") warning += 1
    else healthy += 1
  }

  return { active, healthy, warning, critical, errors, loading, disabled }
}

// --- Pacing & Usage Guidance ---

export type PacingWindowInput = {
  windowSeconds?: number | null
  periodHours?: number | null
  resetAtMs?: number | null
  resetsAt?: number | string | null
  resetTime?: string | null
  resets_at?: string | null
  usedPct?: number | null
  usedPercent?: number | null
  remainingPct?: number | null
  remainingPercent?: number | null
}

export function computeWindowPacing(win: PacingWindowInput | null | undefined, nowMs = Date.now()): WindowPacing | null {
  if (!win || typeof win !== "object" || Array.isArray(win)) return null
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now()

  const rawSecs = asFiniteNumber(win.windowSeconds)
  const rawHours = asFiniteNumber(win.periodHours)
  const windowSeconds = rawSecs !== null && rawSecs > 0
    ? rawSecs
    : (rawHours !== null && rawHours > 0 ? rawHours * 3600 : null)
  if (windowSeconds === null || windowSeconds <= 0) return null

  const resetsAt = typeof win.resetAtMs === "number" && Number.isFinite(win.resetAtMs)
    ? win.resetAtMs
    : (typeof win.resetsAt === "number" && Number.isFinite(win.resetsAt)
        ? win.resetsAt
        : parseTimestampQuick(win.resetsAt) ?? parseTimestampQuick(win.resetAtMs) ?? parseTimestampQuick(win.resetTime) ?? parseTimestampQuick(win.resets_at))
  if (resetsAt === null) return null

  const rawUsed = asFiniteNumber(win.usedPct ?? win.usedPercent)
  const rawRem = asFiniteNumber(win.remainingPct ?? win.remainingPercent)
  if (rawUsed === null && rawRem === null) return null

  const usedPct = rawUsed !== null ? clampPercent(rawUsed) : clampPercent(100 - rawRem!)
  const remainingPct = rawRem !== null ? clampPercent(rawRem) : clampPercent(100 - usedPct)

  const remainingSec = Math.max(0, (resetsAt - now) / 1000)
  const elapsedSec = Math.min(windowSeconds, Math.max(0, windowSeconds - remainingSec))
  const elapsedPct = (elapsedSec / windowSeconds) * 100
  const targetRemainingPct = clampPercent(100 - elapsedPct)
  const paceDeltaPct = usedPct - elapsedPct
  const paceRatio = elapsedPct >= PACE_EARLY_ELAPSED_PCT ? usedPct / elapsedPct : null

  const unit: "day" | "hour" = windowSeconds >= 86400 ? "day" : "hour"
  const unitSeconds = unit === "day" ? 86400 : 3600
  const unitLabel: "/d" | "/h" = unit === "day" ? "/d" : "/h"
  const unitMs = unitSeconds * 1000

  const windowUnits = windowSeconds / unitSeconds
  const elapsedUnits = elapsedSec / unitSeconds
  const remainingUnits = remainingSec / unitSeconds

  const targetRatePerUnit = 100 / windowUnits
  const actualRatePerUnit = elapsedUnits > 0 && elapsedPct >= PACE_EARLY_ELAPSED_PCT ? usedPct / elapsedUnits : null
  const safeBudgetPerUnit = remainingUnits > 0 ? remainingPct / remainingUnits : 0

  let projectedTotalPct: number | null = null
  let exhaustsAtMs: number | null = null
  let earlyBySec = 0
  let unusedAtResetPct: number | null = null

  if (remainingPct <= 0) {
    projectedTotalPct = actualRatePerUnit !== null ? actualRatePerUnit * windowUnits : 100
    earlyBySec = remainingSec
    unusedAtResetPct = 0
  } else if (actualRatePerUnit !== null) {
    projectedTotalPct = actualRatePerUnit * windowUnits
    if (actualRatePerUnit > 0 && projectedTotalPct > 100) {
      exhaustsAtMs = now + (remainingPct / actualRatePerUnit) * unitMs
      earlyBySec = Math.max(0, (resetsAt - exhaustsAtMs) / 1000)
      unusedAtResetPct = 0
    } else {
      unusedAtResetPct = Math.max(0, Math.round(100 - projectedTotalPct))
    }
  }

  let status: QuotaPaceStatus = "on_pace"
  if (remainingPct <= 0) {
    status = "exhausted"
  } else if (elapsedPct < PACE_EARLY_ELAPSED_PCT && usedPct < PACE_EARLY_USED_PCT) {
    status = "early"
  } else if (
    paceDeltaPct >= PACE_DELTA_THRESHOLD ||
    (exhaustsAtMs !== null && earlyBySec > windowSeconds * PACE_EARLY_EXHAUST_FRACTION)
  ) {
    status = "over"
  } else if (paceDeltaPct <= -PACE_DELTA_THRESHOLD && remainingPct >= PACE_UNDER_MIN_REMAINING) {
    status = "under"
  }

  const meta = PACE_STATUS_META[status]

  let safeBudgetText = ""
  if (remainingPct <= 0) {
    safeBudgetText = `0%${unitLabel} left`
  } else if (remainingSec <= 0) {
    safeBudgetText = "Resets now"
  } else if (remainingUnits < 1) {
    safeBudgetText = `${Math.round(remainingPct)}% for last ${formatDurationBrief(remainingSec, unit)}`
  } else {
    safeBudgetText = `${formatRateCompact(safeBudgetPerUnit, unitLabel)} left`
  }

  const targetRateText = `${formatRateCompact(targetRatePerUnit, unitLabel)} target`

  let projectionText = ""
  if (status === "exhausted") {
    projectionText = remainingSec > 0 ? `Resets ${formatCountdown(resetsAt, now)}` : "Resetting now"
  } else if (status === "early") {
    projectionText = "Early window"
  } else if (status === "over" && exhaustsAtMs !== null && earlyBySec >= 60) {
    projectionText = `Hits 100% ${formatDurationBrief(earlyBySec, unit)} early`
  } else if (status === "over") {
    projectionText = `+${Math.round(paceDeltaPct)}% ahead of pace`
  } else if (status === "on_pace" && (exhaustsAtMs !== null || (unusedAtResetPct !== null && unusedAtResetPct < 5))) {
    projectionText = "On track for reset"
  } else if (unusedAtResetPct !== null) {
    projectionText = `~${unusedAtResetPct}% unused at reset`
  }

  const roundedDelta = Math.round(paceDeltaPct)
  const signedDelta = `${roundedDelta > 0 ? "+" : ""}${roundedDelta}%`
  const tooltipLines = [
    `Target now ${Math.round(elapsedPct)}% used (${Math.round(targetRemainingPct)}% left) · Actual ${Math.round(usedPct)}% used (${Math.round(remainingPct)}% left) · ${signedDelta} (${meta.label})`,
    `Safe budget: ${remainingUnits >= 1 ? `${formatRateExact(safeBudgetPerUnit, unitLabel)} left` : safeBudgetText} vs ${formatRateExact(targetRatePerUnit, unitLabel)} target${projectionText ? ` · ${projectionText}` : ""}`,
  ]

  return {
    usedPct,
    remainingPct,
    resetsAt,
    windowSeconds,
    remainingSec,
    elapsedSec,
    elapsedPct,
    targetUsedPct: elapsedPct,
    targetRemainingPct,
    paceDeltaPct,
    paceRatio,
    unit,
    unitSeconds,
    unitLabel,
    windowUnits,
    elapsedUnits,
    remainingUnits,
    targetRatePerUnit,
    actualRatePerUnit,
    safeBudgetPerUnit,
    projectedTotalPct,
    exhaustsAtMs,
    earlyBySec,
    unusedAtResetPct,
    status,
    statusLabel: meta.label,
    statusBadge: meta.badge,
    statusTone: meta.tone,
    safeBudgetText,
    targetRateText,
    projectionText,
    tooltipText: tooltipLines.join("\n"),
  }
}

export function selectAccountPacingWindow(
  data: QuotaData | null | undefined,
  viewMode: QuotaMode,
): { win: QuotaWindow | null; modeMatched: boolean } {
  if (!data || typeof data !== "object") return { win: null, modeMatched: false }
  const mode: QuotaMode = viewMode === "session" ? "session" : "weekly"
  if (mode === "session") {
    if (data.fiveHour && typeof data.fiveHour.resetAtMs === "number") {
      return { win: data.fiveHour, modeMatched: true }
    }
    return { win: null, modeMatched: false }
  }
  if (data.weekly && typeof data.weekly.resetAtMs === "number") {
    return { win: data.weekly, modeMatched: true }
  }
  return { win: null, modeMatched: false }
}

function buildShortNameMap(accounts: readonly QuotaAccount[]): Map<string, string> {
  const localCounts = new Map<string, number>()
  for (const acct of accounts) {
    const name = String(acct.name || "")
    const local = name.includes("@") ? name.split("@")[0]! : name
    const key = `${acct.provider}::${local.toLowerCase()}`
    localCounts.set(key, (localCounts.get(key) ?? 0) + 1)
  }
  const result = new Map<string, string>()
  for (const acct of accounts) {
    const name = String(acct.name || "")
    const local = name.includes("@") ? name.split("@")[0]! : name
    const key = `${acct.provider}::${local.toLowerCase()}`
    result.set(acct.key || name, (localCounts.get(key) ?? 0) > 1 ? name : local)
  }
  return result
}

export function buildPacingAdvice(
  accounts: readonly QuotaAccount[],
  viewMode: QuotaMode = "weekly",
  nowMs = Date.now(),
): PacingAdvice {
  const mode: QuotaMode = viewMode === "session" ? "session" : "weekly"
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now()
  const unit: "day" | "hour" = mode === "session" ? "hour" : "day"
  const unitLabel: "/d" | "/h" = unit === "hour" ? "/h" : "/d"

  const shortNames = buildShortNameMap(accounts)
  const useMore: PacingItem[] = []
  const useLess: PacingItem[] = []
  const exhausted: PacingItem[] = []
  const onPace: PacingItem[] = []
  const early: PacingItem[] = []

  for (const acct of accounts) {
    if (!acct || acct.disabled || acct.why || !acct.data) continue
    const data = acct.data
    const sel = selectAccountPacingWindow(data, mode)
    if (!sel.win) continue
    const pacing = computeWindowPacing(sel.win, now)
    if (!pacing || pacing.remainingSec <= 0) continue

    const provider = acct.provider
    const pMeta = PROVIDER_META[provider]
    const displayName = acct.name || acct.key || "Account"
    const item: PacingItem = {
      key: acct.key || `${provider}::${displayName}`,
      provider,
      providerLabel: pMeta.label,
      providerAccent: pMeta.accent,
      displayName,
      shortName: shortNames.get(acct.key || displayName) ?? displayName,
      planLabel: acct.plan ?? data.planLabel ?? null,
      windowLabel: sel.win.label || (mode === "session" ? "5h" : "7d"),
      pacing,
    }

    if (pacing.status === "under") useMore.push(item)
    else if (pacing.status === "over") useLess.push(item)
    else if (pacing.status === "exhausted") exhausted.push(item)
    else if (pacing.status === "early") early.push(item)
    else onPace.push(item)
  }

  useMore.sort((a, b) => {
    const wasteDiff = (b.pacing.unusedAtResetPct ?? 0) - (a.pacing.unusedAtResetPct ?? 0)
    if (wasteDiff !== 0) return wasteDiff
    const spareDiff =
      (b.pacing.safeBudgetPerUnit - b.pacing.targetRatePerUnit) -
      (a.pacing.safeBudgetPerUnit - a.pacing.targetRatePerUnit)
    if (Math.abs(spareDiff) > 0.05) return spareDiff
    return a.pacing.paceDeltaPct - b.pacing.paceDeltaPct
  })

  useLess.sort((a, b) => {
    const aHasEx = a.pacing.exhaustsAtMs !== null ? 1 : 0
    const bHasEx = b.pacing.exhaustsAtMs !== null ? 1 : 0
    if (aHasEx !== bHasEx) return bHasEx - aHasEx
    if (aHasEx && bHasEx && a.pacing.exhaustsAtMs !== b.pacing.exhaustsAtMs) {
      return a.pacing.exhaustsAtMs! - b.pacing.exhaustsAtMs!
    }
    if (Math.abs(b.pacing.earlyBySec - a.pacing.earlyBySec) > 60) {
      return b.pacing.earlyBySec - a.pacing.earlyBySec
    }
    return b.pacing.paceDeltaPct - a.pacing.paceDeltaPct
  })

  exhausted.sort((a, b) => b.pacing.remainingSec - a.pacing.remainingSec)

  const shifts: PacingShift[] = []
  const fromPool = exhausted.concat(useLess)
  const toPool = useMore.slice()

  if (fromPool.length > 0 && toPool.length > 0) {
    const matchedFrom = new Set<string>()
    const matchedTo = new Set<string>()

    const makeShift = (src: PacingItem, dst: PacingItem): PacingShift => {
      const sameProvider = src.provider === dst.provider
      const shiftUnit = dst.pacing.unit
      const shiftUnitLabel = dst.pacing.unitLabel
      const fromBudget = src.pacing.unit === shiftUnit ? src.pacing.safeBudgetPerUnit : 0
      const toBudget = dst.pacing.safeBudgetPerUnit
      const budgetDeltaPerUnit = Math.max(0, toBudget - fromBudget)
      const deltaText = dst.pacing.remainingUnits < 1
        ? `${Math.round(dst.pacing.remainingPct)}% spare left`
        : `+${formatRateCompact(budgetDeltaPerUnit, shiftUnitLabel)} headroom`
      const fromCue = src.pacing.status === "exhausted" ? "Limit hit" : src.pacing.projectionText
      const toCue = dst.pacing.projectionText
      return {
        from: src,
        to: dst,
        sameProvider,
        unit: shiftUnit,
        unitLabel: shiftUnitLabel,
        fromBudgetPerUnit: fromBudget,
        toBudgetPerUnit: toBudget,
        budgetDeltaPerUnit,
        deltaText,
        fromCue,
        toCue,
        summaryText: `${src.shortName} -> ${dst.shortName} (${deltaText})`,
      }
    }

    // Pass 1: same-provider shift pairs first
    for (const src of fromPool) {
      if (matchedFrom.has(src.key)) continue
      const dst = toPool.find(t => !matchedTo.has(t.key) && t.provider === src.provider)
      if (dst) {
        shifts.push(makeShift(src, dst))
        matchedFrom.add(src.key)
        matchedTo.add(dst.key)
      }
    }

    // Pass 2: cross-provider fallback with unused under-paced targets
    for (const src of fromPool) {
      if (matchedFrom.has(src.key)) continue
      const dst = toPool.find(t => !matchedTo.has(t.key))
      if (dst) {
        shifts.push(makeShift(src, dst))
        matchedFrom.add(src.key)
        matchedTo.add(dst.key)
      }
    }

    // Pass 3: if more over-paced accounts than under-paced accounts, pair remaining with top spare target
    for (const src of fromPool) {
      if (matchedFrom.has(src.key)) continue
      const dst = toPool.find(t => t.provider === src.provider) ?? toPool[0]
      if (dst) {
        shifts.push(makeShift(src, dst))
        matchedFrom.add(src.key)
      }
    }
  }

  return {
    mode,
    unit,
    unitLabel,
    useMore,
    useLess,
    exhausted,
    onPace,
    early,
    shifts,
    totalEvaluated: useMore.length + useLess.length + exhausted.length + onPace.length + early.length,
  }
}

export function computeUseNextByProvider(
  accounts: readonly QuotaAccount[],
  mode: QuotaMode = "weekly",
  nowMs = Date.now(),
): Map<QuotaProvider, UseNextPick> {
  const picks = new Map<QuotaProvider, UseNextPick>()
  for (const provider of PROVIDER_ORDER) {
    const candidates = accounts.filter(a => !a.disabled && a.provider === provider)
    if (candidates.length === 0) continue

    let best: UseNextPick | null = null
    for (const acct of candidates) {
      if (acct.why || !acct.data) continue
      const d = acct.data
      const activeWin = mode === "session" ? (d.fiveHour ?? d.weekly ?? null) : (d.weekly ?? d.fiveHour ?? null)
      const fiveRem = typeof d.fiveHour?.remainingPercent === "number" ? d.fiveHour.remainingPercent : 100
      const weekRem = typeof d.weekly?.remainingPercent === "number" ? d.weekly.remainingPercent : 100
      const headlineRem = typeof activeWin?.remainingPercent === "number"
        ? Math.round(activeWin.remainingPercent)
        : lowestRemainingForQuota(d)
      if (headlineRem === null) continue

      const pacing = activeWin ? computeWindowPacing(activeWin, nowMs) : null
      const usable = fiveRem > 0 && weekRem > 0 ? 1 : 0
      const score =
        usable * 10000 +
        Math.min(fiveRem, weekRem) * 10 +
        (pacing ? pacing.safeBudgetPerUnit * 4 : 0) +
        (pacing && pacing.status === "under" ? 200 : 0)

      if (!best || score > best.score) {
        best = { account: acct, provider, remaining: headlineRem, pacing, score }
      }
    }

    if (best) picks.set(provider, best)
  }
  return picks
}

// --- Timeline Calendar Math ---

function startOfLocalDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function startOfLocalWeekSunday(ms: number): number {
  const d = new Date(startOfLocalDay(ms))
  d.setDate(d.getDate() - d.getDay())
  return d.getTime()
}

export function computeTimelineSpan(mode: QuotaMode, offset: number, nowMs: number): TimelineSpan {
  const days = SPAN_DAYS[mode] ?? 14
  const base = new Date(mode === "weekly" ? startOfLocalWeekSunday(nowMs) : startOfLocalDay(nowMs))
  base.setDate(base.getDate() + offset * (mode === "weekly" ? 7 : 1))
  base.setHours(0, 0, 0, 0)
  const startMs = base.getTime()
  const end = new Date(startMs)
  end.setDate(end.getDate() + days)
  end.setHours(0, 0, 0, 0)
  return { startMs, endMs: end.getTime(), days }
}

export function computeTimelineColumns(mode: QuotaMode, span: TimelineSpan, nowMs: number): TimelineColumn[] {
  const slotsPerDay = mode === "session" ? 4 : 1
  const slotAt = (idx: number) => {
    const d = new Date(span.startMs)
    d.setDate(d.getDate() + Math.floor(idx / slotsPerDay))
    d.setHours((idx % slotsPerDay) * (24 / slotsPerDay), 0, 0, 0)
    return d.getTime()
  }
  const todayStart = startOfLocalDay(nowMs)
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
  const total = span.days * slotsPerDay
  const cols: TimelineColumn[] = []
  for (let i = 0; i < total; i += 1) {
    const at = slotAt(i)
    const nextAt = slotAt(i + 1)
    const d = new Date(at)
    const isDayStart = mode !== "session" || i % 4 === 0
    const dayStart = startOfLocalDay(at)
    cols.push({
      at,
      durationMs: nextAt - at,
      isDayStart,
      isToday: dayStart === todayStart,
      isWeekend: d.getDay() === 0 || d.getDay() === 6,
      weekday: weekdays[d.getDay()]!,
      label: isDayStart ? formatMonthDay(at) : `${pad2(d.getHours())}:00`,
    })
  }
  return cols
}

export function projectWindowInstances(
  anchorMs: number,
  periodMs: number,
  spanStartMs: number,
  spanEndMs: number,
): { startMs: number; endMs: number }[] {
  if (!Number.isFinite(anchorMs) || !(periodMs > 0) || !(spanEndMs > spanStartMs)) return []
  if (Math.ceil((spanEndMs - spanStartMs) / periodMs) + 2 > 1000) return []
  let end = anchorMs + Math.ceil((spanStartMs - anchorMs) / periodMs) * periodMs
  const out: { startMs: number; endMs: number }[] = []
  while (end - periodMs < spanEndMs) {
    out.push({ startMs: end - periodMs, endMs: end })
    end += periodMs
  }
  return out
}

export function computeUsedFillPercent(
  winStartMs: number,
  winEndMs: number,
  spanStartMs: number,
  spanEndMs: number,
  remainingPercent: number | null,
): number | null {
  if (remainingPercent === null || typeof remainingPercent !== "number") return null
  const totalDur = winEndMs - winStartMs
  const visStart = Math.max(winStartMs, spanStartMs)
  const visEnd = Math.min(winEndMs, spanEndMs)
  if (totalDur <= 0 || visEnd <= visStart) return null
  const usedEdgeMs = winStartMs + ((100 - remainingPercent) / 100) * totalDur
  if (usedEdgeMs <= visStart) return 0
  const pct = ((Math.min(usedEdgeMs, visEnd) - visStart) / (visEnd - visStart)) * 100
  return clampPercent(pct)
}

export function computeLaneBars(
  lane: TimelineLane,
  spanStartMs: number,
  spanEndMs: number,
  nowMs: number,
  mode: QuotaMode,
): TimelineBar[] {
  const periodHours = lane.periodHours
  if (lane.anchorMs === null || !periodHours || (mode === "session" && periodHours !== SESSION_PERIOD_HOURS)) {
    return []
  }
  const spanDur = spanEndMs - spanStartMs
  if (spanDur <= 0) return []
  const pctOf = (ms: number) => ((ms - spanStartMs) / spanDur) * 100

  let instances = projectWindowInstances(lane.anchorMs, periodHours * HOUR_MS, spanStartMs, spanEndMs)
  if (mode === "weekly" && periodHours < 24 && instances.length > 4) {
    const liveIdx = instances.findIndex(inst => inst.endMs > nowMs && inst.startMs <= nowMs)
    const center = liveIdx >= 0 ? liveIdx : instances.findIndex(inst => inst.endMs >= lane.anchorMs)
    if (center >= 0) {
      instances = instances.slice(Math.max(0, center - 1), Math.min(instances.length, center + 3))
    }
  }

  const bars: TimelineBar[] = []
  for (const inst of instances) {
    const left = Math.max(0, pctOf(inst.startMs))
    const right = Math.min(100, pctOf(inst.endMs))
    if (right <= 0 || left >= 100 || right <= left) continue
    const state: "past" | "live" | "next" = inst.endMs <= nowMs ? "past" : (inst.startMs <= nowMs ? "live" : "next")
    const remaining = state === "live" && inst.endMs === lane.anchorMs ? lane.remaining : null
    bars.push({
      startMs: inst.startMs,
      endMs: inst.endMs,
      leftPercent: left,
      widthPercent: right - left,
      state,
      remaining,
      usedFillPercent: computeUsedFillPercent(inst.startMs, inst.endMs, spanStartMs, spanEndMs, remaining),
    })
  }
  return bars
}

export function computeResetCreditMarkers(
  lane: TimelineLane,
  spanStartMs: number,
  spanEndMs: number,
  nowMs: number,
): ResetCreditMarker[] {
  const spanDur = spanEndMs - spanStartMs
  if (spanDur <= 0 || !Array.isArray(lane.resetCredits)) return []
  return lane.resetCredits
    .filter(c => typeof c.expiresAtMs === "number" && c.expiresAtMs > nowMs && c.expiresAtMs >= spanStartMs && c.expiresAtMs < spanEndMs)
    .map(c => ({ ...c, leftPercent: ((c.expiresAtMs - spanStartMs) / spanDur) * 100 }))
}

type WindowLike = {
  id: string
  label: string
  shortLabel?: string
  resetAtMs: number | null
  periodHours: number | null
  windowSeconds: number | null
  remainingPercent: number | null
  usedPercent: number | null
}

function pickPreferredWindow<T extends WindowLike>(windows: readonly T[], maxPeriodHours?: number): T | null {
  const valid = windows.filter(w => typeof w.resetAtMs === "number" && Number.isFinite(w.resetAtMs))
  if (!valid.length) return null
  const periodOf = (w: T) => (typeof w.periodHours === "number" && w.periodHours > 0 ? w.periodHours : 0)
  const filtered = maxPeriodHours === undefined ? valid : valid.filter(w => periodOf(w) <= maxPeriodHours)
  const pool = filtered.length > 0 ? filtered : valid
  return pool.reduce((best, cur) => {
    const diff = periodOf(cur) - periodOf(best)
    if (diff === 0) return cur.resetAtMs! < best.resetAtMs! ? cur : best
    return diff > 0 ? cur : best
  })
}

export function buildTimelineLanes(
  accounts: readonly QuotaAccount[],
  mode: QuotaMode,
  spanDays = SPAN_DAYS[mode],
): TimelineLane[] {
  const maxPeriodHours = mode === "session" ? SESSION_PERIOD_HOURS : spanDays * 24
  const lanes: TimelineLane[] = []

  for (const acct of accounts) {
    if (acct.why || !acct.data) continue
    const data = acct.data

    if (acct.provider === "claude" || acct.provider === "codex" || acct.provider === "zai") {
      const wins = (data.windows ?? []).filter(w => typeof w.resetAtMs === "number" && w.id !== "seven-day-fable")
      const targetId = maxPeriodHours <= SESSION_PERIOD_HOURS
        ? "five-hour"
        : (acct.provider === "codex" ? "weekly" : "seven-day")
      const chosen =
        wins.find(w => w.id === targetId && typeof w.periodHours === "number" && w.periodHours > 0 && w.periodHours <= maxPeriodHours) ??
        pickPreferredWindow(wins, maxPeriodHours)
      if (!chosen || chosen.resetAtMs === null || (mode === "session" && chosen.periodHours !== SESSION_PERIOD_HOURS)) continue

      const limits = wins
        .filter(w => typeof w.remainingPercent === "number")
        .slice(0, 3)
        .map(w => ({ label: w.shortLabel || w.label, remaining: Math.round(w.remainingPercent!) }))

      lanes.push({
        id: acct.key,
        provider: acct.provider,
        accountName: acct.name,
        groupName: null,
        anchorMs: chosen.resetAtMs,
        periodHours: chosen.periodHours,
        windowSeconds: chosen.windowSeconds || (chosen.periodHours ? Math.round(chosen.periodHours * 3600) : null),
        remaining: typeof chosen.remainingPercent === "number" ? Math.round(chosen.remainingPercent) : null,
        usedPercent: typeof chosen.usedPercent === "number"
          ? chosen.usedPercent
          : (typeof chosen.remainingPercent === "number" ? clampPercent(100 - chosen.remainingPercent) : null),
        limits,
        resetCredits: acct.provider === "codex" ? (data.resetCredits ?? []) : [],
      })
    } else if (acct.provider === "antigravity") {
      for (const grp of data.groups ?? []) {
        const buckets = (grp.buckets ?? []).filter(b => typeof b.resetAtMs === "number")
        const chosen = pickPreferredWindow(buckets, maxPeriodHours)
        if (!chosen || chosen.resetAtMs === null || (mode === "session" && chosen.periodHours !== SESSION_PERIOD_HOURS)) continue
        lanes.push({
          id: `${acct.key}::${grp.id}`,
          provider: "antigravity",
          accountName: acct.name,
          groupName: grp.label,
          anchorMs: chosen.resetAtMs,
          periodHours: chosen.periodHours,
          windowSeconds: chosen.windowSeconds || (chosen.periodHours ? Math.round(chosen.periodHours * 3600) : null),
          remaining: typeof chosen.remainingPercent === "number" ? Math.round(chosen.remainingPercent) : null,
          usedPercent: typeof chosen.usedPercent === "number"
            ? chosen.usedPercent
            : (typeof chosen.remainingPercent === "number" ? clampPercent(100 - chosen.remainingPercent) : null),
          limits: [],
          resetCredits: [],
        })
      }
    } else if (acct.provider === "xai") {
      const b = data.billing
      if (!b || b.periodType !== "weekly" || typeof b.resetAtMs !== "number") continue
      const periodHours = b.periodHours || 168
      if (mode === "session" && periodHours !== SESSION_PERIOD_HOURS) continue
      const remaining = typeof b.usagePercent === "number" ? Math.round(clampPercent(100 - b.usagePercent)) : null
      lanes.push({
        id: acct.key,
        provider: "xai",
        accountName: acct.name,
        groupName: null,
        anchorMs: b.resetAtMs,
        periodHours,
        windowSeconds: b.windowSeconds || Math.round(periodHours * 3600),
        remaining,
        usedPercent: typeof b.usagePercent === "number" ? clampPercent(b.usagePercent) : null,
        limits: remaining !== null ? [{ label: "7d", remaining }] : [],
        resetCredits: [],
      })
    }
  }

  return lanes
}

export function computeProjectedExhaustionMarker(
  lane: TimelineLane | null | undefined,
  spanStartMs: number,
  spanEndMs: number,
  nowMs: number,
): ProjectedExhaustionMarker | null {
  const spanDur = spanEndMs - spanStartMs
  if (!lane || spanDur <= 0 || typeof lane.anchorMs !== "number") return null
  const windowSeconds = lane.windowSeconds || (lane.periodHours ? Math.round(lane.periodHours * 3600) : null)
  if (!windowSeconds || typeof lane.remaining !== "number") return null

  const pacing = computeWindowPacing({
    remainingPercent: lane.remaining,
    usedPercent: typeof lane.usedPercent === "number" ? lane.usedPercent : clampPercent(100 - lane.remaining),
    resetAtMs: lane.anchorMs,
    windowSeconds,
  }, nowMs)

  if (!pacing || pacing.status !== "over" || pacing.exhaustsAtMs === null) return null
  if (pacing.exhaustsAtMs <= nowMs || pacing.exhaustsAtMs >= lane.anchorMs) return null
  if (pacing.exhaustsAtMs < spanStartMs || pacing.exhaustsAtMs >= spanEndMs) return null

  return {
    exhaustsAtMs: pacing.exhaustsAtMs,
    resetsAtMs: lane.anchorMs,
    earlyBySec: pacing.earlyBySec,
    earlyLabel: formatDurationBrief(pacing.earlyBySec, pacing.unit),
    leftPercent: ((pacing.exhaustsAtMs - spanStartMs) / spanDur) * 100,
    unit: pacing.unit,
    pacing,
  }
}
