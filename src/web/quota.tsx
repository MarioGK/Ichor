/** Quota modal dialog: login, overview, Use Next, pacing, accounts, schedule and disconnect. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  accountHealthSummary,
  buildPacingAdvice,
  buildTimelineLanes,
  compactAccountName,
  computeLaneBars,
  computeProjectedExhaustionMarker,
  computeResetCreditMarkers,
  computeTimelineColumns,
  computeTimelineSpan,
  computeUseNextByProvider,
  computeWindowPacing,
  formatClock,
  formatCountdown,
  formatCount,
  formatFullDateTime,
  formatMonthDay,
  formatRateExact,
  formatShortDateTime,
  formatUsdCents,
  HOUR_MS,
  lowestRemainingForQuota,
  PROVIDER_META,
  PROVIDER_ORDER,
  quotaTone,
  selectAccountPacingWindow,
  type QuotaAccount,
  type QuotaMode,
  type QuotaProvider,
  type QuotaView,
  type QuotaWindow,
  type TimelineLane,
  type WindowPacing,
} from "../quota-math.ts"
import { useLive } from "./live.ts"
import { QuotaGaugeIcon, type QuotaDialogProps } from "./quota-entry.tsx"
import { Icon, Sure } from "./ui.tsx"
import "./quota.css"

const AUTO_REFRESH_MS = 5 * 60 * 1000
const READING_POLL_MS = 1000
const CLOCK_TICK_MS = 30 * 1000

function finiteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v)
}

function unknownOrPct(v: unknown): string {
  return finiteNum(v) ? `${Math.round(v)}%` : "not known"
}

export function formatAgePhrase(atMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - atMs)
  if (diff < 45_000) return "just now"
  if (diff < 3_600_000) {
    const mins = Math.max(1, Math.round(diff / 60_000))
    return `${mins} min ago`
  }
  if (diff < 86_400_000) {
    const hrs = Math.max(1, Math.round(diff / 3_600_000))
    return `${hrs} ${hrs === 1 ? "hour" : "hours"} ago`
  }
  const days = Math.max(1, Math.round(diff / 86_400_000))
  return `${days} ${days === 1 ? "day" : "days"} ago`
}

export function formatStaleAge(atMs: number, nowMs: number): string {
  return `These are from ${formatClock(atMs)}, ${formatAgePhrase(atMs, nowMs)}.`
}

export function latestReadAt(view: QuotaView | null): number | undefined {
  if (!view) return undefined
  let maxAt = finiteNum(view.at) ? view.at : undefined
  for (const a of view.accounts) {
    if (finiteNum(a.at) && (maxAt === undefined || a.at > maxAt)) maxAt = a.at
  }
  return maxAt
}

function providerLabel(p: QuotaProvider): string {
  return PROVIDER_META[p]?.label ?? p
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function dayHeading(dayMs: number, nowMs: number): string {
  const today = startOfLocalDay(nowMs)
  const tomorrow = today + 86_400_000
  const yesterday = today - 86_400_000
  const d = new Date(dayMs)
  const wk = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] ?? ""
  const md = formatMonthDay(dayMs)
  if (dayMs === today) return `Today · ${wk} ${md}`
  if (dayMs === tomorrow) return `Tomorrow · ${wk} ${md}`
  if (dayMs === yesterday) return `Yesterday · ${wk} ${md}`
  return `${wk} ${md}`
}

function RefreshIcon({ spinning }: { spinning?: boolean }) {
  return <svg className={spinning ? "icon quota-spin" : "icon"} width={16} height={16} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M20 12a8 8 0 1 1-2.2-5.5 M20 4v5h-5" />
  </svg>
}

function ChevronIcon({ open }: { open: boolean }) {
  return <svg className="icon quota-chev" width={16} height={16} viewBox="0 0 24 24" aria-hidden="true">
    <path d={open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} />
  </svg>
}

function statusInfo(acct: QuotaAccount, isRefreshing: boolean, isRecommended: boolean): { label: string; tone: string } {
  if (acct.disabled) return { label: "Disabled", tone: "muted" }
  if (isRefreshing) return { label: "Reading", tone: "muted" }
  if (acct.why) return { label: acct.verifyUrl ? "Verify" : "Not readable", tone: "crit" }
  if (acct.needsSignIn) return { label: "Sign in", tone: "crit" }
  const minRem = lowestRemainingForQuota(acct.data)
  if (minRem === 0) return { label: "Limit hit", tone: "crit" }
  const t = quotaTone(minRem)
  if (t === "crit") return { label: "Critical", tone: "crit" }
  if (t === "warn") return { label: "Low", tone: "warn" }
  if (minRem === null) {
    return acct.data?.billing?.mode === "paid-health"
      ? { label: "Ready", tone: "ok" }
      : { label: "Not known", tone: "muted" }
  }
  if (isRecommended) return { label: "Use next", tone: "ok" }
  return { label: "Ready", tone: "ok" }
}

function headlineInfo(acct: QuotaAccount, mode: QuotaMode, isRefreshing: boolean): { value: string; sub: string; tone: string } {
  if (isRefreshing && !acct.data) return { value: "…", sub: "reading", tone: "muted" }
  const d = acct.data
  if (!d) {
    return acct.why
      ? { value: "not known", sub: acct.verifyUrl ? "verify account" : "could not read", tone: "crit" }
      : { value: "not known", sub: "no reading", tone: "muted" }
  }
  const isSession = mode === "session"
  let win = isSession ? d.fiveHour : d.weekly
  let sub = isSession ? "5h left" : "7d left"
  if (!win) {
    if (isSession && d.weekly) {
      win = d.weekly
      sub = acct.provider === "claude" ? "5h idle · 7d" : "7d left"
    } else if (!isSession && d.fiveHour) {
      win = d.fiveHour
      sub = "5h left"
    }
  }
  if (!win || !finiteNum(win.remainingPercent)) {
    if (d.billing?.mode === "paid-health") return { value: "OK", sub: "API active", tone: "ok" }
    return { value: "not known", sub: "no meter", tone: "muted" }
  }
  const rem = Math.round(win.remainingPercent)
  const tone = quotaTone(rem)
  if (rem === 0) sub = isSession && d.fiveHour ? "5h limit hit" : "limit hit"
  return { value: `${rem}%`, sub, tone }
}

function AccountMeter({
  title,
  win,
  emptyText,
  nowMs,
  active,
}: {
  title: string
  win: QuotaWindow | null | undefined
  emptyText: string
  nowMs: number
  active: boolean
}) {
  if (!win || !finiteNum(win.remainingPercent)) {
    return <div className="quota-meter" data-active={active || undefined}>
      <div className="quota-meter-head">
        <span className="quota-meter-label">{title}</span>
        <span className="quota-meter-val" data-tone="muted">{emptyText}</span>
      </div>
      <div className="quota-bar" aria-label={`${title}: ${emptyText}`}>
        <div className="quota-bar-track"><div className="quota-bar-fill" data-tone="muted" style={{ width: "0%" }} /></div>
      </div>
    </div>
  }

  const rem = Math.round(win.remainingPercent)
  const tone = quotaTone(rem)
  const pacing = computeWindowPacing(win, nowMs)
  const resetCountdown = win.resetAtMs ? formatCountdown(win.resetAtMs, nowMs) : ""
  const resetTime = win.resetAtMs ? (win.periodHours === 5 ? formatClock(win.resetAtMs) : formatMonthDay(win.resetAtMs)) : ""

  return <div className="quota-meter" data-active={active || undefined}>
    <div className="quota-meter-head">
      <span className="quota-meter-label">{title}</span>
      <span className="quota-meter-val" data-tone={tone}>{rem}% left</span>
      {resetCountdown && <span className="quota-meter-reset">
        <span>{resetCountdown}</span>
        <span className="quota-meter-clock">{resetTime}</span>
      </span>}
    </div>
    <div
      className="quota-bar"
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={rem}
      aria-label={`${win.label || title}: ${rem}% left${pacing ? `, ${pacing.statusLabel}, ${pacing.safeBudgetText}` : ""}`}
      title={pacing?.tooltipText}
    >
      <div className="quota-bar-track">
        <div
          className="quota-bar-fill"
          data-tone={tone}
          style={{ width: `${rem <= 0 ? 0 : Math.max(3, rem)}%` }}
        />
      </div>
      {pacing && <span
        className="quota-pace-tick"
        data-pace={pacing.status}
        style={{ left: `${pacing.targetRemainingPct.toFixed(2)}%` }}
        aria-hidden="true"
      />}
    </div>
  </div>
}

function AccountMetaPills({ acct }: { acct: QuotaAccount }) {
  const d = acct.data
  const pills: { key: string; text: string; tone?: string }[] = []

  if (d) {
    if (acct.provider === "claude") {
      for (const sw of d.subWindows ?? []) {
        if (sw.id === "seven-day-fable") continue
        if (!finiteNum(sw.remainingPercent)) continue
        const r = Math.round(sw.remainingPercent)
        pills.push({ key: `sw-${sw.id}`, text: `${sw.shortLabel || sw.label} ${r}%`, tone: quotaTone(r) })
      }
      if (d.extraUsage?.isEnabled === true) {
        const spent = finiteNum(d.extraUsage.usedCredits) ? formatUsdCents(d.extraUsage.usedCredits) : "not known"
        const limit = finiteNum(d.extraUsage.monthlyLimit) ? formatUsdCents(d.extraUsage.monthlyLimit) : "not known"
        pills.push({
          key: "extra",
          text: d.extraUsage.spendLimitReached ? `Extra ${spent}/${limit} (limit hit)` : `Extra ${spent}/${limit}`,
          tone: d.extraUsage.spendLimitReached ? "crit" : undefined,
        })
      }
      if (Array.isArray(d.resetGrants) && d.resetGrants.length > 0) {
        const left = d.resetGrants.reduce((s, g) => s + g.resetsLeft, 0)
        pills.push({ key: "grants", text: `${left} reset ${left === 1 ? "grant" : "grants"}`, tone: "credit" })
      }
    } else if (acct.provider === "codex") {
      if ((d.resetCreditsAvailableCount ?? 0) > 0) {
        const soonest = (d.resetCredits ?? []).slice().sort((a, b) => a.expiresAtMs - b.expiresAtMs)[0]
        const n = d.resetCreditsAvailableCount!
        pills.push({
          key: "reset-credits",
          text: `${n} reset ${n === 1 ? "credit" : "credits"}${soonest ? ` · exp ${formatMonthDay(soonest.expiresAtMs)}` : ""}`,
          tone: "credit",
        })
      }
      if (d.creditsUnlimited) {
        pills.push({ key: "credits", text: "Credits unlimited", tone: "ok" })
      } else if (d.creditBalance !== null && d.creditBalance !== undefined && Number(d.creditBalance) > 0) {
        pills.push({ key: "credits", text: `Credits $${d.creditBalance}` })
      }
      for (const sw of (d.subWindows ?? []).slice(0, 2)) {
        if (!finiteNum(sw.remainingPercent)) continue
        const r = Math.round(sw.remainingPercent)
        pills.push({ key: `sw-${sw.id}`, text: `${sw.shortLabel || sw.label} ${r}%`, tone: quotaTone(r) })
      }
      if (finiteNum(d.subscriptionActiveUntilMs)) {
        pills.push({ key: "renew", text: `Renews ${formatMonthDay(d.subscriptionActiveUntilMs)}` })
      }
    } else if (acct.provider === "antigravity") {
      for (const g of d.groups ?? []) {
        const tight = g.buckets.reduce<number | null>((min, b) => (min === null || b.remainingPercent < min ? b.remainingPercent : min), null)
        if (tight !== null) {
          pills.push({ key: `ag-${g.id}`, text: `${g.label} ${Math.round(tight)}%`, tone: quotaTone(tight) })
        }
      }
    } else if (acct.provider === "xai") {
      const b = d.billing
      if (b?.mode === "paid-health") {
        pills.push({ key: "paid", text: "API active", tone: "ok" })
      } else if (b) {
        if (finiteNum(b.monthlyLimitCents) && finiteNum(b.includedUsedCents)) {
          const leftCents = Math.max(0, b.monthlyLimitCents - b.includedUsedCents)
          const pct = b.monthlyLimitCents > 0 ? Math.round((leftCents / b.monthlyLimitCents) * 100) : null
          pills.push({
            key: "monthly",
            text: `Monthly ${formatUsdCents(leftCents)}/${formatUsdCents(b.monthlyLimitCents)}`,
            tone: quotaTone(pct),
          })
        }
        if (finiteNum(b.prepaidBalanceCents) && b.prepaidBalanceCents > 0) {
          pills.push({ key: "prepaid", text: `Prepaid ${formatUsdCents(b.prepaidBalanceCents)}` })
        }
        if (finiteNum(b.onDemandCapCents) && b.onDemandCapCents > 0) {
          const odUsed = finiteNum(b.onDemandUsedCents) ? b.onDemandUsedCents : 0
          pills.push({ key: "ondemand", text: `On-demand ${formatUsdCents(odUsed)}/${formatUsdCents(b.onDemandCapCents)}` })
        }
        for (const p of (b.productUsage ?? []).slice(0, 2)) {
          pills.push({ key: `prod-${p.product}`, text: `${p.product} ${Math.round(p.usagePercent)}% used` })
        }
      }
    } else if (acct.provider === "zai") {
      const mcp = d.mcp
      if (mcp && finiteNum(mcp.remainingPercent)) {
        const r = Math.round(mcp.remainingPercent)
        const count = finiteNum(mcp.remaining) && finiteNum(mcp.limit)
          ? ` (${formatCount(mcp.remaining)}/${formatCount(mcp.limit)})`
          : ""
        pills.push({ key: "mcp", text: `MCP ${r}%${count}`, tone: quotaTone(r) })
      }
      if (d.renewsAt) {
        pills.push({ key: "renew", text: `Renews ${d.renewsAt}` })
      }
    }
  }

  if (acct.statusMessage) {
    pills.push({ key: "status-msg", text: acct.statusMessage })
  }

  if (!pills.length) return null
  return <div className="quota-pills">
    {pills.map(p => <span key={p.key} className="quota-pill" data-tone={p.tone}>{p.text}</span>)}
  </div>
}

function AccountDetails({
  acct,
  nowMs,
  isRefreshing,
  onRefreshOne,
}: {
  acct: QuotaAccount
  nowMs: number
  isRefreshing: boolean
  onRefreshOne?: (key: string) => void
}) {
  const d = acct.data
  const windowRows: { k: string; v: string }[] = []

  if (d) {
    if (acct.provider === "claude" || acct.provider === "codex" || acct.provider === "zai") {
      for (const w of d.windows ?? []) {
        if (w.id === "seven-day-fable") continue
        let val = finiteNum(w.remainingPercent) ? `${Math.round(w.remainingPercent)}% left` : "not known"
        if (w.resetAtMs) val += ` · resets ${formatFullDateTime(w.resetAtMs)} (${formatCountdown(w.resetAtMs, nowMs)})`
        if (acct.provider === "zai" && finiteNum(w.used) && finiteNum(w.limit)) {
          val += ` · ${formatCount(w.used)}/${formatCount(w.limit)}${w.unitLabel ? ` ${w.unitLabel}` : ""}`
        }
        windowRows.push({ k: w.label, v: val })
      }
      for (const dw of d.dollarWindows ?? []) {
        const pct = finiteNum(dw.remainingPercent) ? `${Math.round(dw.remainingPercent)}% left` : "not known"
        const amt = finiteNum(dw.remainingDollars) && finiteNum(dw.limitDollars)
          ? ` · $${dw.remainingDollars.toFixed(2)}/$${dw.limitDollars.toFixed(2)}`
          : ""
        windowRows.push({ k: dw.key, v: `${pct}${amt}` })
      }
      if (acct.provider === "zai" && !d.weekly) {
        windowRows.push({ k: "Weekly limit", v: "Not reported by Z.AI" })
      }
      if (acct.provider === "zai" && d.mcp) {
        const mcp = d.mcp
        let mcpVal = finiteNum(mcp.remainingPercent) ? `${Math.round(mcp.remainingPercent)}% left` : "not known"
        if (finiteNum(mcp.used) && finiteNum(mcp.limit)) {
          mcpVal += ` · ${formatCount(mcp.used)}/${formatCount(mcp.limit)} calls`
        }
        if (mcp.resetAtMs) mcpVal += ` · resets ${formatFullDateTime(mcp.resetAtMs)}`
        windowRows.push({ k: "MCP tools", v: mcpVal })
        for (const entry of mcp.details ?? []) {
          windowRows.push({ k: entry.modelCode, v: `${formatCount(entry.usage)} calls` })
        }
      }
      if (acct.provider === "zai" && d.renewsAt) {
        windowRows.push({ k: "Plan renews", v: `${d.renewsAt}${d.billingCycle ? ` · ${d.billingCycle}` : ""}` })
      }
      if (acct.provider === "claude" && d.extraUsage) {
        const ex = d.extraUsage
        if (ex.isEnabled === true) {
          const used = finiteNum(ex.usedCredits) ? formatUsdCents(ex.usedCredits) : "not known"
          const lim = finiteNum(ex.monthlyLimit) ? formatUsdCents(ex.monthlyLimit) : "not known"
          windowRows.push({ k: "Extra usage", v: `${used} of ${lim}${ex.spendLimitReached ? " (spend limit reached)" : ""}` })
        } else if (ex.isEnabled === false) {
          windowRows.push({ k: "Extra usage", v: ex.disabledReason ? `Disabled (${ex.disabledReason})` : "Disabled" })
        }
      }
      if (acct.provider === "claude" && Array.isArray(d.resetGrants) && d.resetGrants.length > 0) {
        for (const g of d.resetGrants) {
          windowRows.push({
            k: g.label,
            v: `${g.resetsLeft}/${g.resetsTotal} left${g.endsAtMs ? ` · ends ${formatFullDateTime(g.endsAtMs)}` : ""}`,
          })
        }
      }
      if (acct.provider === "codex" && Array.isArray(d.resetCredits) && d.resetCredits.length > 0) {
        d.resetCredits.forEach((cr, i) => {
          windowRows.push({
            k: `Reset credit #${i + 1}`,
            v: `expires ${formatFullDateTime(cr.expiresAtMs)} (${formatCountdown(cr.expiresAtMs, nowMs)})`,
          })
        })
      }
    } else if (acct.provider === "antigravity") {
      for (const grp of d.groups ?? []) {
        for (const b of grp.buckets ?? []) {
          let val = finiteNum(b.remainingPercent) ? `${Math.round(b.remainingPercent)}% left` : "not known"
          if (b.resetAtMs) val += ` · resets ${formatFullDateTime(b.resetAtMs)} (${formatCountdown(b.resetAtMs, nowMs)})`
          windowRows.push({ k: `${grp.label} · ${b.label}`, v: val })
        }
      }
    } else if (acct.provider === "xai" && d.billing) {
      const b = d.billing
      if (b.periodType !== "unknown") {
        const startMs = b.periodStart ? Date.parse(b.periodStart) : NaN
        const startStr = Number.isFinite(startMs) ? `${formatShortDateTime(startMs)} to ` : ""
        windowRows.push({
          k: `Period (${b.periodType})`,
          v: `${startStr}${b.resetAtMs ? formatFullDateTime(b.resetAtMs) : "not known"}`,
        })
      }
      if (b.billingPeriodEnd) {
        const endMs = Date.parse(b.billingPeriodEnd)
        if (Number.isFinite(endMs)) windowRows.push({ k: "Billing cycle end", v: formatFullDateTime(endMs) })
      }
      for (const p of b.productUsage ?? []) {
        windowRows.push({ k: p.product, v: `${Math.round(p.usagePercent)}% used` })
      }
    }
  }

  const pacingRows: { k: string; v: string }[] = []
  if (d) {
    const candidates: { label: string; win: QuotaWindow | null | undefined }[] = [
      { label: "7-day pace", win: d.weekly },
      { label: "5-hour pace", win: d.fiveHour },
    ]
    for (const c of candidates) {
      if (!c.win) continue
      const p = computeWindowPacing(c.win, nowMs)
      if (!p) continue
      const actualText = p.actualRatePerUnit !== null
        ? `${formatRateExact(p.actualRatePerUnit, p.unitLabel)} actual`
        : "early window"
      const safeText = p.remainingUnits >= 1
        ? `${formatRateExact(p.safeBudgetPerUnit, p.unitLabel)} safe`
        : p.safeBudgetText
      pacingRows.push({
        k: `${c.label} (${p.statusLabel})`,
        v: `Target ${Math.round(p.elapsedPct)}% · Actual ${Math.round(p.usedPct)}% · ${actualText} · ${safeText}${p.projectionText ? ` · ${p.projectionText}` : ""}`,
      })
    }
  }

  const metaRows: { k: string; v: string }[] = [
    { k: "Account", v: acct.name },
    { k: "Status", v: `${acct.status}${acct.needsSignIn ? " (sign-in required)" : ""}` },
  ]
  if (acct.statusMessage) metaRows.push({ k: "Note", v: acct.statusMessage })
  if (finiteNum(acct.lastRefreshMs)) {
    metaRows.push({ k: "Last token refresh", v: formatFullDateTime(acct.lastRefreshMs) })
  }
  if (finiteNum(acct.tokenExpiresMs)) {
    metaRows.push({
      k: "Token expiry",
      v: `${formatFullDateTime(acct.tokenExpiresMs)} (${formatCountdown(acct.tokenExpiresMs, nowMs)})`,
    })
  }
  if (finiteNum(d?.subscriptionActiveUntilMs)) {
    metaRows.push({ k: "Subscription until", v: formatFullDateTime(d!.subscriptionActiveUntilMs) })
  }
  if (finiteNum(acct.at)) {
    metaRows.push({ k: "Last read", v: `${formatFullDateTime(acct.at)} (${formatAgePhrase(acct.at, nowMs)})` })
  }

  return <div className="quota-detail">
    {acct.why && <div className="quota-detail-err" role="alert">
      <b>Could not read this account: {acct.why}</b>
      {finiteNum(acct.at) && <span>{formatStaleAge(acct.at, nowMs)}</span>}
      {acct.verifyUrl && <a className="quota-verify-link" href={acct.verifyUrl} target="_blank" rel="noopener noreferrer">
        Verify Google account<Icon name="out" size={13} />
      </a>}
    </div>}

    {windowRows.length > 0 && <div className="quota-detail-block">
      <h4>All windows</h4>
      <dl className="quota-kv-list">
        {windowRows.map((r, idx) => <div key={`${r.k}-${idx}`} className="quota-kv">
          <dt>{r.k}</dt><dd>{r.v}</dd>
        </div>)}
      </dl>
    </div>}

    {pacingRows.length > 0 && <div className="quota-detail-block">
      <h4>Pace analysis</h4>
      <dl className="quota-kv-list">
        {pacingRows.map((r, idx) => <div key={`${r.k}-${idx}`} className="quota-kv">
          <dt>{r.k}</dt><dd>{r.v}</dd>
        </div>)}
      </dl>
    </div>}

    <div className="quota-detail-block">
      <h4>Account details</h4>
      <dl className="quota-kv-list">
        {metaRows.map((r, idx) => <div key={`${r.k}-${idx}`} className="quota-kv">
          <dt>{r.k}</dt><dd>{r.v}</dd>
        </div>)}
      </dl>
    </div>

    <div className="quota-detail-actions">
      <button
        type="button"
        className="quota-btn-one"
        disabled={isRefreshing || !onRefreshOne}
        onClick={() => onRefreshOne?.(acct.key)}
      >
        <RefreshIcon spinning={isRefreshing} />
        {isRefreshing ? "Reading account…" : "Refresh this account"}
      </button>
    </div>
  </div>
}

type DayEvent = {
  id: string
  atMs: number
  kind: "reset" | "exhaust" | "credit"
  provider: QuotaProvider
  accountName: string
  groupName: string | null
  periodLabel: string
  state: "past" | "live" | "next"
  remaining: number | null
  summary: string
  detail: string
  tone: string
}

function ScheduleSection({
  accounts,
  mode,
  offset,
  nowMs,
  reading,
  expandedLanes,
  onSetMode,
  onSetOffset,
  onToggleLane,
}: {
  accounts: readonly QuotaAccount[]
  mode: QuotaMode
  offset: number
  nowMs: number
  reading: boolean
  expandedLanes?: ReadonlySet<string>
  onSetMode?: (m: QuotaMode) => void
  onSetOffset?: (n: number) => void
  onToggleLane?: (id: string) => void
}) {
  const span = computeTimelineSpan(mode, offset, nowMs)
  const cols = computeTimelineColumns(mode, span, nowMs)
  const lanes = buildTimelineLanes(accounts, mode, span.days)
  const nowPercent = nowMs >= span.startMs && nowMs < span.endMs
    ? ((nowMs - span.startMs) / (span.endMs - span.startMs)) * 100
    : null

  const colTemplate = cols.map(c => `minmax(0, ${c.durationMs / HOUR_MS}fr)`).join(" ")
  const rangeText = `${formatMonthDay(span.startMs)} to ${formatMonthDay(span.endMs - 1)} · ${mode === "weekly" ? "14 days" : "3 days"}${offset === 0 ? " · current" : ""}`

  // Precompute lane bars, pacing, run-out and credit markers once for both desktop chart and phone day-list.
  const enriched = useMemo(() => lanes.map(lane => {
    const isSliver = mode === "weekly" && (lane.periodHours ?? 0) < 24
    const periodLabel = mode === "session"
      ? "5h"
      : ((lane.periodHours ?? 0) < 24 ? `${Math.round(lane.periodHours ?? 0)}h` : `${Math.round((lane.periodHours ?? 0) / 24)}d`)
    const bars = isSliver ? [] : computeLaneBars(lane, span.startMs, span.endMs, nowMs, mode)
    const credits = computeResetCreditMarkers(lane, span.startMs, span.endMs, nowMs)
    const exhaust = isSliver ? null : computeProjectedExhaustionMarker(lane, span.startMs, span.endMs, nowMs)
    const pacing = computeWindowPacing({
      remainingPercent: lane.remaining,
      usedPercent: lane.usedPercent,
      resetAtMs: lane.anchorMs,
      windowSeconds: lane.windowSeconds || (lane.periodHours ? lane.periodHours * 3600 : null),
    }, nowMs)
    return { lane, isSliver, periodLabel, bars, credits, exhaust, pacing }
  }), [lanes, mode, span.startMs, span.endMs, nowMs])

  // Phone day-by-day list grouped by local calendar day.
  const { dayGroups, rollingOnly } = useMemo(() => {
    const byDay = new Map<number, DayEvent[]>()
    const push = (ev: DayEvent) => {
      const dayKey = startOfLocalDay(ev.atMs)
      let arr = byDay.get(dayKey)
      if (!arr) byDay.set(dayKey, arr = [])
      arr.push(ev)
    }
    const rolling: { lane: TimelineLane; pacing: WindowPacing | null }[] = []

    for (const item of enriched) {
      const { lane, isSliver, periodLabel, bars, credits, exhaust, pacing } = item
      if (isSliver) {
        rolling.push({ lane, pacing })
        continue
      }
      for (const bar of bars) {
        if (bar.endMs >= span.startMs && bar.endMs < span.endMs) {
          const stateWord = bar.state === "live" ? "Current window resets" : (bar.state === "past" ? "Window reset" : "Upcoming reset")
          const pctPart = bar.remaining !== null
            ? `${bar.remaining}% left (${100 - bar.remaining}% used)`
            : (bar.state === "past" ? "Elapsed window" : "Upcoming window")
          const pacePart = bar.state === "live" && pacing
            ? ` · ${pacing.statusLabel} · ${pacing.safeBudgetText}${pacing.projectionText ? ` · ${pacing.projectionText}` : ""}`
            : ""
          push({
            id: `bar-${lane.id}-${bar.endMs}`,
            atMs: bar.endMs,
            kind: "reset",
            provider: lane.provider,
            accountName: lane.accountName,
            groupName: lane.groupName,
            periodLabel,
            state: bar.state,
            remaining: bar.remaining,
            summary: `${stateWord} at ${formatClock(bar.endMs)}${bar.endMs > nowMs ? ` (${formatCountdown(bar.endMs, nowMs)})` : ""}`,
            detail: `${pctPart}${pacePart}`,
            tone: bar.state === "live" ? quotaTone(bar.remaining) : "muted",
          })
        }
      }
      if (exhaust) {
        push({
          id: `ex-${lane.id}-${exhaust.exhaustsAtMs}`,
          atMs: exhaust.exhaustsAtMs,
          kind: "exhaust",
          provider: lane.provider,
          accountName: lane.accountName,
          groupName: lane.groupName,
          periodLabel,
          state: "live",
          remaining: lane.remaining,
          summary: `Forecast run-out at ${formatClock(exhaust.exhaustsAtMs)} (${exhaust.earlyLabel} early)`,
          detail: `Window resets ${formatShortDateTime(exhaust.resetsAtMs)}`,
          tone: "crit",
        })
      }
      for (const cr of credits) {
        push({
          id: `cr-${lane.id}-${cr.id || cr.expiresAtMs}`,
          atMs: cr.expiresAtMs,
          kind: "credit",
          provider: lane.provider,
          accountName: lane.accountName,
          groupName: lane.groupName,
          periodLabel: "Credit",
          state: "next",
          remaining: null,
          summary: `Reset credit expires at ${formatClock(cr.expiresAtMs)} (${formatCountdown(cr.expiresAtMs, nowMs)})`,
          detail: cr.grantedAtMs ? `Granted ${formatShortDateTime(cr.grantedAtMs)}` : "Codex manual reset credit",
          tone: "warn",
        })
      }
    }

    const sortedDays = [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([dayMs, events]) => ({
        dayMs,
        label: dayHeading(dayMs, nowMs),
        isToday: dayMs === startOfLocalDay(nowMs),
        events: events.sort((a, b) => a.atMs - b.atMs),
      }))
    return { dayGroups: sortedDays, rollingOnly: rolling }
  }, [enriched, span.startMs, span.endMs, nowMs])

  return <section className="quota-schedule" aria-label="Reset schedule">
    <div className="quota-sched-head">
      <div className="quota-sched-title">
        <h3>Reset schedule</h3>
        <span className="quota-sched-range">{rangeText}</span>
      </div>
      <div className="quota-sched-controls">
        <div className="quota-seg" role="group" aria-label="Schedule range">
          <button type="button" className="quota-seg-btn" aria-pressed={mode === "weekly"} onClick={() => onSetMode?.("weekly")}>14 days</button>
          <button type="button" className="quota-seg-btn" aria-pressed={mode === "session"} onClick={() => onSetMode?.("session")}>3 days</button>
        </div>
        <div className="quota-nav" role="group" aria-label="Move schedule">
          <button type="button" className="quota-nav-btn" onClick={() => onSetOffset?.(offset - 1)}>Earlier</button>
          <button type="button" className="quota-nav-btn" disabled={offset === 0} onClick={() => onSetOffset?.(0)}>Today</button>
          <button type="button" className="quota-nav-btn" onClick={() => onSetOffset?.(offset + 1)}>Later</button>
        </div>
      </div>
    </div>

    {lanes.length === 0 ? <p className="quota-empty" role="status">
      {reading
        ? "Reading quota windows…"
        : mode === "session"
          ? "No active accounts currently report a running 5-hour session window."
          : "No accounts currently report a scheduled quota reset window."}
    </p> : <>
      {/* Desktop timeline chart */}
      <div className="quota-timeline" style={{ ["--quota-cols" as string]: colTemplate }}>
        <div className="quota-tl-axis">
          <div className="quota-tl-axis-label">Account</div>
          <div className="quota-tl-axis-track">
            <div className="quota-tl-axis-cells">
              {cols.map((col, idx) => <div
                key={idx}
                className="quota-tl-cell"
                data-today={col.isToday || undefined}
                data-weekend={col.isWeekend || undefined}
                data-daystart={col.isDayStart || undefined}
              >
                <span className="quota-tl-wk">{col.isDayStart ? col.weekday : ""}</span>
                <span className="quota-tl-dt">{col.label}</span>
              </div>)}
            </div>
            {nowPercent !== null && <span className="quota-tl-now-tag" style={{ left: `${nowPercent.toFixed(3)}%` }}>Now</span>}
          </div>
        </div>

        {enriched.map((item, idx) => {
          const { lane, isSliver, periodLabel, bars, credits, exhaust, pacing } = item
          const prev = idx > 0 ? enriched[idx - 1]!.lane.provider : null
          const showDivider = lane.provider !== prev
          const laneOpen = expandedLanes?.has(lane.id) ?? false
          const tone = quotaTone(lane.remaining)

          return <div key={lane.id} className="quota-tl-group-item">
            {showDivider && <div className="quota-tl-divider" data-provider={lane.provider}>
              <div className="quota-tl-provider">
                <span className="quota-pdot" data-provider={lane.provider} aria-hidden="true" />
                <span>{providerLabel(lane.provider)}</span>
              </div>
              <div className="quota-tl-div-track">
                {nowPercent !== null && <span className="quota-tl-now-line" style={{ left: `${nowPercent.toFixed(3)}%` }} />}
              </div>
            </div>}

            <div className="quota-tl-lane" data-provider={lane.provider}>
              <button
                type="button"
                className="quota-tl-head"
                aria-expanded={laneOpen}
                onClick={() => onToggleLane?.(lane.id)}
              >
                <span className="quota-tl-name-row">
                  <span className="quota-tl-name" title={lane.accountName}>{compactAccountName(lane.accountName, false)}</span>
                  <span className="quota-tl-period">{periodLabel}</span>
                </span>
                {lane.groupName && <span className="quota-tl-sub">{lane.groupName}</span>}
                <span className="quota-tl-facts">
                  <span data-tone={tone}>{lane.remaining !== null ? `${lane.remaining}% left` : "not known"}</span>
                  {pacing && <span> · {pacing.statusLabel}</span>}
                  {exhaust && <span data-tone="crit"> · runs out {mode === "session" ? formatClock(exhaust.exhaustsAtMs) : formatMonthDay(exhaust.exhaustsAtMs)}</span>}
                  {credits.length > 0 && <span data-tone="warn"> · {credits.length} credit {credits.length === 1 ? "expiry" : "expiries"}</span>}
                </span>
              </button>

              <div className="quota-tl-track">
                <div className="quota-tl-grid" aria-hidden="true">
                  {cols.map((col, ci) => <span key={ci} data-today={col.isToday || undefined} data-weekend={col.isWeekend || undefined} data-daystart={col.isDayStart || undefined} />)}
                </div>
                {nowPercent !== null && <span className="quota-tl-now-line" style={{ left: `${nowPercent.toFixed(3)}%` }} aria-hidden="true" />}

                {isSliver ? <div className="quota-tl-sliver">
                  <span>5h rolling timer only ({lane.remaining !== null ? `${lane.remaining}% left` : "not known"})</span>
                  <button type="button" className="quota-inline-btn" onClick={() => onSetMode?.("session")}>Show 5 hours</button>
                </div> : <>
                  {bars.map((bar, bi) => {
                    const endText = mode === "session" ? formatClock(bar.endMs) : formatShortDateTime(bar.endMs)
                    const labelText = bar.remaining !== null ? `${bar.remaining}% left · resets ${endText}` : endText
                    const showLabel = bar.widthPercent > (mode === "session" ? 7 : 11)
                    return <div
                      key={bi}
                      className="quota-tl-bar"
                      data-state={bar.state}
                      data-tone={bar.state === "live" ? tone : undefined}
                      style={{ left: `${bar.leftPercent.toFixed(3)}%`, width: `${bar.widthPercent.toFixed(3)}%` }}
                    >
                      {bar.usedFillPercent !== null && bar.usedFillPercent > 0 && <span className="quota-tl-used" style={{ width: `${bar.usedFillPercent.toFixed(2)}%` }} />}
                      {showLabel && <span className="quota-tl-bar-label">{labelText}</span>}
                    </div>
                  })}
                  {credits.map((m, mi) => <span
                    key={`cr-${mi}`}
                    className="quota-tl-credit"
                    style={{ left: `${m.leftPercent.toFixed(3)}%` }}
                    role="img"
                    aria-label={`Reset credit expires ${formatShortDateTime(m.expiresAtMs)}`}
                  >
                    <span className="quota-tl-credit-tag">Credit {formatMonthDay(m.expiresAtMs)}</span>
                  </span>)}
                  {exhaust && <span
                    className="quota-tl-exhaust"
                    data-align-left={exhaust.leftPercent > 75 || undefined}
                    style={{ left: `${exhaust.leftPercent.toFixed(3)}%` }}
                    role="img"
                    aria-label={`Forecast run-out ${formatShortDateTime(exhaust.exhaustsAtMs)}, ${exhaust.earlyLabel} early`}
                  >
                    <span className="quota-tl-exhaust-tag">
                      Runs out {mode === "session" ? formatClock(exhaust.exhaustsAtMs) : formatMonthDay(exhaust.exhaustsAtMs)}
                    </span>
                  </span>}
                </>}
              </div>
            </div>

            {laneOpen && <div className="quota-tl-detail">
              <p>
                <b>{lane.accountName}</b>{lane.groupName ? ` · ${lane.groupName}` : ""} ·{" "}
                {lane.remaining !== null ? `${lane.remaining}% left (${100 - lane.remaining}% used)` : "not known"} · resets {formatFullDateTime(lane.anchorMs)} ({formatCountdown(lane.anchorMs, nowMs)})
              </p>
              {pacing && <p>
                Pace: {pacing.statusLabel} · {pacing.safeBudgetText} ({pacing.targetRateText}){pacing.projectionText ? ` · ${pacing.projectionText}` : ""}
              </p>}
              {exhaust && <p data-tone="crit">
                Forecast 100% run-out: {formatFullDateTime(exhaust.exhaustsAtMs)} ({exhaust.earlyLabel} before reset)
              </p>}
              {credits.map((c, ci) => <p key={ci} data-tone="warn">
                Reset credit expires {formatFullDateTime(c.expiresAtMs)} ({formatCountdown(c.expiresAtMs, nowMs)})
                {c.grantedAtMs ? ` · granted ${formatShortDateTime(c.grantedAtMs)}` : ""}
              </p>)}
            </div>}
          </div>
        })}

        <div className="quota-tl-legend">
          <span><i className="quota-sw quota-sw-live" />Current window (used shaded)</span>
          <span><i className="quota-sw quota-sw-next" />Upcoming</span>
          <span><i className="quota-sw quota-sw-past" />Elapsed</span>
          <span><i className="quota-sw quota-sw-exhaust" />Forecast run-out</span>
          <span><i className="quota-sw quota-sw-credit" />Reset credit expiry</span>
          <span><i className="quota-sw quota-sw-now" />Now</span>
        </div>
      </div>

      {/* Phone day-by-day list (readable without hover, zero sideways scroll) */}
      <div className="quota-day-list" aria-label="Schedule by day">
        {dayGroups.length === 0 && rollingOnly.length === 0 && <p className="quota-empty">No resets fall inside this date range.</p>}
        {(() => {
          const todayStart = startOfLocalDay(nowMs)
          const showSplit = offset === 0 && dayGroups.some(g => g.dayMs >= todayStart) && dayGroups.some(g => g.dayMs < todayStart)
          const primaryGroups = showSplit ? dayGroups.filter(g => g.dayMs >= todayStart) : dayGroups
          const earlierGroups = showSplit ? dayGroups.filter(g => g.dayMs < todayStart) : []
          const earlierCount = earlierGroups.reduce((n, g) => n + g.events.length, 0)
          const renderGroup = (group: typeof dayGroups[number]) => <div key={group.dayMs} className="quota-day-group" data-today={group.isToday || undefined}>
            <h4 className="quota-day-head">{group.label}</h4>
            <ul className="quota-day-events">
              {group.events.map(ev => <li key={ev.id} className="quota-day-event" data-kind={ev.kind} data-provider={ev.provider}>
                <div className="quota-day-top">
                  <span className="quota-pdot" data-provider={ev.provider} aria-hidden="true" />
                  <span className="quota-day-provider">{providerLabel(ev.provider)}</span>
                  <b className="quota-day-acct">{compactAccountName(ev.accountName, false)}</b>
                  <span className="quota-tl-period">{ev.periodLabel}</span>
                </div>
                {ev.groupName && <span className="quota-day-sub">{ev.groupName}</span>}
                <span className="quota-day-summary" data-tone={ev.tone}>{ev.summary}</span>
                <span className="quota-day-detail">{ev.detail}</span>
              </li>)}
            </ul>
          </div>
          return <>
            {primaryGroups.map(renderGroup)}
            {earlierGroups.length > 0 && <details className="quota-past-days">
              <summary>Earlier in this range ({earlierCount})</summary>
              <div className="quota-past-days-body">{earlierGroups.map(renderGroup)}</div>
            </details>}
          </>
        })()}
        {rollingOnly.length > 0 && <div className="quota-day-group">
          <h4 className="quota-day-head">5-hour rolling timers</h4>
          <ul className="quota-day-events">
            {rollingOnly.map(({ lane }) => <li key={lane.id} className="quota-day-event" data-provider={lane.provider}>
              <div className="quota-day-top">
                <span className="quota-pdot" data-provider={lane.provider} aria-hidden="true" />
                <span className="quota-day-provider">{providerLabel(lane.provider)}</span>
                <b className="quota-day-acct">{compactAccountName(lane.accountName, false)}</b>
                <span className="quota-tl-period">5h</span>
              </div>
              <span className="quota-day-detail">
                {lane.remaining !== null ? `${lane.remaining}% left` : "not known"} · resets {formatCountdown(lane.anchorMs, nowMs)} ({formatClock(lane.anchorMs)})
              </span>
              <button type="button" className="quota-inline-btn" onClick={() => onSetMode?.("session")}>Show 3-day schedule</button>
            </li>)}
          </ul>
        </div>}
      </div>
    </>}
  </section>
}

export type QuotaContentProps = {
  view: QuotaView | null
  loadingInitial?: boolean
  retrying?: boolean
  offline?: boolean
  netError?: string
  nowMs: number
  activeView: "overview" | "schedule"
  mode: QuotaMode
  providerFilter: "all" | QuotaProvider
  showDisabled: boolean
  timelineOffset: number
  expandedKeys: ReadonlySet<string>
  expandedLanes?: ReadonlySet<string>
  refreshingKey: string | null
  loginBusy?: boolean
  loginError?: string
  loginUser?: string
  onLoginUserChange?: (v: string) => void
  onLogin?: (user: string, password: string) => void
  onRetry?: () => void
  onRefreshAll?: () => void
  onRefreshOne?: (key: string) => void
  onForget?: () => void
  onSetActiveView?: (v: "overview" | "schedule") => void
  onSetMode?: (m: QuotaMode) => void
  onSetProviderFilter?: (p: "all" | QuotaProvider) => void
  onSetShowDisabled?: (v: boolean) => void
  onSetTimelineOffset?: (n: number) => void
  onToggleExpand?: (key: string) => void
  onToggleLane?: (id: string) => void
  onClose: () => void
  titleId?: string
  firstInputRef?: React.RefObject<HTMLInputElement | null>
}

/** Pure presentational body of the Quota dialog (also rendered in SSR tests). */
export function QuotaContent(props: QuotaContentProps) {
  const {
    view, loadingInitial, retrying, offline, netError, nowMs,
    activeView, mode, providerFilter, showDisabled, timelineOffset,
    expandedKeys, expandedLanes, refreshingKey,
    loginBusy, loginError, loginUser = "",
    onLoginUserChange, onLogin, onRetry, onRefreshAll, onRefreshOne, onForget,
    onSetActiveView, onSetMode, onSetProviderFilter, onSetShowDisabled, onSetTimelineOffset,
    onToggleExpand, onToggleLane, onClose, titleId, firstInputRef,
  } = props

  const [password, setPassword] = useState("")
  const [showPass, setShowPass] = useState(false)

  const hasView = view !== null
  const connected = view?.connected === true
  const reading = view?.reading === true
  const ichorUnreachable = Boolean(offline || netError || (!loadingInitial && !hasView))
  const accounts = view?.accounts ?? []
  const bestAt = latestReadAt(view)

  const visibleAccounts = useMemo(
    () => (showDisabled ? accounts : accounts.filter(a => !a.disabled)),
    [accounts, showDisabled],
  )
  const availableProviders = useMemo(
    () => PROVIDER_ORDER.filter(p => visibleAccounts.some(a => a.provider === p)),
    [visibleAccounts],
  )
  const effectiveFilter: "all" | QuotaProvider =
    providerFilter === "all" || availableProviders.includes(providerFilter) ? providerFilter : "all"
  const filteredAccounts = useMemo(
    () => (effectiveFilter === "all" ? visibleAccounts : visibleAccounts.filter(a => a.provider === effectiveFilter)),
    [visibleAccounts, effectiveFilter],
  )

  const stats = useMemo(() => accountHealthSummary(accounts), [accounts])
  const useNextMap = useMemo(() => computeUseNextByProvider(visibleAccounts, mode, nowMs), [visibleAccounts, mode, nowMs])
  const advice = useMemo(() => buildPacingAdvice(filteredAccounts, mode, nowMs), [filteredAccounts, mode, nowMs])

  const nextReset = useMemo(() => {
    let soonest: { name: string; winLabel: string; atMs: number } | null = null
    for (const acct of filteredAccounts) {
      if (acct.disabled || !acct.data) continue
      for (const w of [acct.data.fiveHour, acct.data.weekly]) {
        if (!w || !finiteNum(w.resetAtMs) || w.resetAtMs <= nowMs) continue
        if (!soonest || w.resetAtMs < soonest.atMs) {
          soonest = { name: compactAccountName(acct.name, true), winLabel: w.periodHours === 5 ? "5h" : "7d", atMs: w.resetAtMs }
        }
      }
    }
    return soonest
  }, [filteredAccounts, nowMs])

  const groupedAccounts = useMemo(() => {
    const out: { provider: QuotaProvider; accounts: QuotaAccount[] }[] = []
    for (const p of PROVIDER_ORDER) {
      const list = filteredAccounts.filter(a => a.provider === p)
      if (list.length > 0) out.push({ provider: p, accounts: list })
    }
    return out
  }, [filteredAccounts])

  const ageLabel = loadingInitial && !hasView
    ? "Reading…"
    : !hasView
      ? (retrying ? "Trying again…" : "Ichor not reachable")
      : !connected
        ? "Not connected"
        : reading && bestAt !== undefined
          ? `Reading… · Read ${formatAgePhrase(bestAt, nowMs)}`
          : reading
            ? "Reading…"
            : bestAt !== undefined
              ? `Read ${formatAgePhrase(bestAt, nowMs)}`
              : ichorUnreachable
                ? "Ichor not reachable"
                : "Not read yet"

  const bannerReasons: string[] = []
  if (offline) bannerReasons.push("No connection to Ichor right now.")
  if (netError && !bannerReasons.includes(netError)) bannerReasons.push(netError)
  if (view?.why && !bannerReasons.includes(view.why)) bannerReasons.push(view.why)
  const unreachableHeading = !netError || offline || /connection|restarting|reachable/i.test(netError)
    ? "Ichor is not reachable"
    : "Could not read Quota"

  const useNextPicks = availableProviders
    .map(p => ({ provider: p, pick: useNextMap.get(p) }))
    .filter((x): x is { provider: QuotaProvider; pick: NonNullable<ReturnType<typeof useNextMap.get>> } => !!x.pick)

  const handleLoginSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (loginBusy) return
    onLogin?.(loginUser.trim(), password)
  }

  return <div className="quota-shell">
    <header className="quota-head">
      <div className="quota-head-title">
        <QuotaGaugeIcon size={18} />
        <div className="quota-head-text">
          <h2 id={titleId}>Quota</h2>
          <small className="quota-age" aria-live="polite">{ageLabel}</small>
        </div>
      </div>
      <div className="quota-head-actions">
        {connected && <button
          type="button"
          className="quota-refresh-btn"
          disabled={reading || offline}
          onClick={() => onRefreshAll?.()}
          aria-label="Refresh quotas"
        >
          <RefreshIcon spinning={reading} />
          <span>{reading ? "Reading…" : "Refresh"}</span>
        </button>}
        <button type="button" className="quiet quota-close-btn" onClick={onClose} aria-label="Close Quota">
          <Icon name="close" size={16} />
          <span>Close</span>
        </button>
      </div>
    </header>

    <div className="quota-body">
      {hasView && bannerReasons.length > 0 && <div className="quota-banner" role="alert">
        <div className="quota-banner-text">
          <p>{bannerReasons.join(" ")}</p>
          {bestAt !== undefined
            ? <small>{formatStaleAge(bestAt, nowMs)}</small>
            : connected ? <small>No saved numbers yet.</small> : null}
        </div>
        {(offline || !!netError) && onRetry && <button
          type="button"
          className="quota-retry-btn"
          disabled={retrying}
          onClick={() => onRetry()}
        >
          <RefreshIcon spinning={retrying} />
          <span>{retrying ? "Trying again…" : "Try again"}</span>
        </button>}
      </div>}

      {loadingInitial && !hasView ? <div className="quota-loading" role="status">
        <p>Reading Quota…</p>
      </div> : !hasView ? <section className="quota-unreachable" role="alert" aria-label={unreachableHeading}>
        <h3>{unreachableHeading}</h3>
        <p className="quota-unreachable-why">{bannerReasons.join(" ") || "No connection to Ichor right now."}</p>
        <p className="quota-unreachable-note">
          No saved numbers on this page yet. Quota will read again when Ichor is back.
        </p>
        <div className="quota-unreachable-actions">
          <button
            type="button"
            className="go quota-retry-btn"
            disabled={retrying}
            onClick={() => onRetry?.()}
          >
            <RefreshIcon spinning={retrying} />
            <span>{retrying ? "Trying again…" : "Try again"}</span>
          </button>
        </div>
      </section> : !connected ? <section className="quota-login" aria-label="Connect Quota">
        <p className="quota-login-lead">
          Sign in to your Quota gateway to see live account limits, pacing and reset schedules here.
        </p>
        <form className="quota-login-form" onSubmit={handleLoginSubmit}>
          <label className="quota-field">
            <span>Username</span>
            <input
              ref={firstInputRef}
              className="quota-input"
              type="text"
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              value={loginUser}
              onChange={e => onLoginUserChange?.(e.target.value)}
            />
          </label>
          <label className="quota-field">
            <span>Password</span>
            <div className="quota-pass-wrap">
              <input
                className="quota-input"
                type={showPass ? "text" : "password"}
                name="password"
                autoComplete="current-password"
                spellCheck={false}
                required
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="quiet quota-pass-toggle"
                onClick={() => setShowPass(s => !s)}
                aria-pressed={showPass}
              >
                {showPass ? "Hide" : "Show"}
              </button>
            </div>
          </label>
          {loginError && <p className="quota-login-error" role="alert">{loginError}</p>}
          <button type="submit" className="go quota-connect-btn" disabled={loginBusy || offline}>
            {loginBusy ? "Connecting…" : "Connect"}
          </button>
        </form>
        <p className="quota-login-note">Ichor keeps this login on its server and never shows it again.</p>
      </section> : <>
        {/* Health summary: active, low, critical, not readable */}
        <div className="quota-summary" aria-label="Account summary">
          <span className="quota-stat" data-tone="ok"><i className="quota-dot" aria-hidden="true" />{stats.active} active</span>
          <span className="quota-stat" data-tone={stats.warning > 0 ? "warn" : "muted"}><i className="quota-dot" aria-hidden="true" />{stats.warning} low</span>
          <span className="quota-stat" data-tone={stats.critical > 0 ? "crit" : "muted"}><i className="quota-dot" aria-hidden="true" />{stats.critical} critical</span>
          <span className="quota-stat" data-tone={stats.errors > 0 ? "crit" : "muted"}><i className="quota-dot" aria-hidden="true" />{stats.errors} not readable</span>
          {stats.loading > 0 && <span className="quota-stat" data-tone="muted">{stats.loading} waiting</span>}
        </div>

        {/* First what helps most: Use Next & Suggested shifts on Overview (visible above the fold on 360px!) */}
        {activeView === "overview" && (useNextPicks.length > 0 || advice.shifts.length > 0) && <section className="quota-focus" aria-label="What to use next">
          {useNextPicks.length > 0 && <div className="quota-next">
            <div className="quota-next-head">
              <span className="quota-next-title">Use next</span>
              <span className="quota-next-mode">{mode === "session" ? "5 hours" : "7 days"}</span>
            </div>
            <div className="quota-next-grid">
              {useNextPicks.map(({ provider, pick }) => {
                const tone = quotaTone(pick.remaining)
                const shortName = compactAccountName(pick.account.name, true)
                const budget = pick.pacing ? pick.pacing.safeBudgetText : ""
                const selected = effectiveFilter === provider
                return <button
                  key={provider}
                  type="button"
                  className="quota-next-chip"
                  data-provider={provider}
                  aria-pressed={selected}
                  onClick={() => onSetProviderFilter?.(selected ? "all" : provider)}
                >
                  <span className="quota-next-top">
                    <span className="quota-pdot" data-provider={provider} aria-hidden="true" />
                    <span className="quota-next-prov">{providerLabel(provider)}</span>
                    <b className="quota-next-pct" data-tone={tone}>{pick.remaining}% left</b>
                  </span>
                  <span className="quota-next-sub">
                    <span className="quota-next-acct" title={pick.account.name}>{shortName}</span>
                    {budget && <span className="quota-next-budget">{budget}</span>}
                  </span>
                </button>
              })}
            </div>
          </div>}

          {advice.shifts.length > 0 && <div className="quota-shifts" aria-label="Suggested shifts">
            <span className="quota-shifts-tag">Shift suggested</span>
            <ul className="quota-shifts-list">
              {advice.shifts.slice(0, 3).map((sh, i) => <li key={`${sh.from.key}-${sh.to.key}-${i}`} className="quota-shift-item">
                <span className="quota-pdot" data-provider={sh.from.provider} aria-hidden="true" />
                <b>{compactAccountName(sh.from.displayName, true)}</b>
                <span className="quota-shift-arrow" aria-hidden="true">→</span>
                <b>{compactAccountName(sh.to.displayName, true)}</b>
                <span className="quota-shift-delta">{sh.deltaText}</span>
              </li>)}
            </ul>
          </div>}
        </section>}

        {/* Controls: Overview/Schedule, 7 days/5 hours, provider filter, Disabled switch */}
        <div className="quota-controls">
          <div className="quota-controls-row">
            <div className="quota-seg" role="group" aria-label="Quota view">
              <button type="button" className="quota-seg-btn" aria-pressed={activeView === "overview"} onClick={() => onSetActiveView?.("overview")}>Overview</button>
              <button type="button" className="quota-seg-btn" aria-pressed={activeView === "schedule"} onClick={() => onSetActiveView?.("schedule")}>Schedule</button>
            </div>
            <div className="quota-seg" role="group" aria-label="Window length">
              <button type="button" className="quota-seg-btn" aria-pressed={mode === "weekly"} onClick={() => onSetMode?.("weekly")}>7 days</button>
              <button type="button" className="quota-seg-btn" aria-pressed={mode === "session"} onClick={() => onSetMode?.("session")}>5 hours</button>
            </div>
            <label className="switch quota-disabled-toggle">
              <input
                type="checkbox"
                checked={showDisabled}
                onChange={e => onSetShowDisabled?.(e.target.checked)}
              />
              <span>{stats.disabled > 0 ? `Disabled (${stats.disabled})` : "Disabled"}</span>
            </label>
          </div>

          {visibleAccounts.length > 0 && <div className="quota-filters" role="group" aria-label="Filter by provider">
            <button
              type="button"
              className="quota-filter"
              aria-pressed={effectiveFilter === "all"}
              onClick={() => onSetProviderFilter?.("all")}
            >
              <span>All</span>
              <span className="quota-filter-count">{visibleAccounts.length}</span>
            </button>
            {availableProviders.map(p => {
              const count = visibleAccounts.filter(a => a.provider === p).length
              return <button
                key={p}
                type="button"
                className="quota-filter"
                data-provider={p}
                aria-pressed={effectiveFilter === p}
                onClick={() => onSetProviderFilter?.(p)}
              >
                <span className="quota-pdot" data-provider={p} aria-hidden="true" />
                <span>{providerLabel(p)}</span>
                <span className="quota-filter-count">{count}</span>
              </button>
            })}
          </div>}
        </div>

        {activeView === "overview" ? <>
          {groupedAccounts.length === 0 ? <div className="quota-empty-card" role="status">
            <h3>{accounts.length === 0 ? "No accounts yet" : "No matching accounts"}</h3>
            <p>
              {accounts.length === 0
                ? (reading ? "Reading accounts from Quota…" : "No accounts were returned by Quota yet.")
                : stats.disabled > 0 && !showDisabled
                  ? "Turn on Disabled to see disabled accounts."
                  : "Switch the provider filter back to All."}
            </p>
          </div> : <div className="quota-groups">
            {groupedAccounts.map(({ provider, accounts: groupList }) => {
              const recKey = useNextMap.get(provider)?.account.key
              const activeCount = groupList.filter(a => !a.disabled).length
              return <section key={provider} className="quota-group" data-provider={provider} aria-label={providerLabel(provider)}>
                <header className="quota-group-head">
                  <span className="quota-group-title">
                    <span className="quota-pdot" data-provider={provider} aria-hidden="true" />
                    <h3>{providerLabel(provider)}</h3>
                    <span className="quota-group-count">{groupList.length}</span>
                  </span>
                  <span className="quota-col-head">Left</span>
                  <span className="quota-col-head" data-active={mode === "session" || undefined}>5 hours</span>
                  <span className="quota-col-head" data-active={mode === "weekly" || undefined}>7 days</span>
                  <span className="quota-col-head">Pace</span>
                  <span className="quota-col-head quota-col-right">Details</span>
                </header>

                <div className="quota-group-rows">
                  {groupList.map(acct => {
                    const isExpanded = expandedKeys.has(acct.key)
                    const isRefreshing = refreshingKey === acct.key || (reading && !acct.data && !acct.disabled)
                    const isRec = recKey === acct.key && activeCount > 1
                    const st = statusInfo(acct, isRefreshing, isRec)
                    const hl = headlineInfo(acct, mode, isRefreshing)
                    const plan = acct.plan ?? acct.data?.planLabel
                    const planTier = acct.planTier ?? acct.data?.planTier ?? "standard"
                    const d = acct.data
                    const sel = selectAccountPacingWindow(d, mode)
                    const pacing = sel.win ? computeWindowPacing(sel.win, nowMs) : null
                    const fiveEmpty = acct.provider === "claude" && d && !d.fiveHour
                      ? "Idle (ready)"
                      : acct.provider === "xai"
                        ? "Weekly only"
                        : "not known"
                    const weekEmpty = d?.billing?.mode === "paid-health" ? "API active" : "not known"

                    return <div
                      key={acct.key}
                      className="quota-acct"
                      data-disabled={acct.disabled || undefined}
                      data-error={!!acct.why || undefined}
                      data-rec={isRec || undefined}
                    >
                      <div className="quota-acct-row">
                        <div className="quota-acct-id">
                          <div className="quota-acct-name-line">
                            <span className="quota-acct-name" title={acct.name}>{compactAccountName(acct.name, false)}</span>
                            {plan && <span className="quota-plan" data-tier={planTier}>{plan}</span>}
                            <span className="quota-status" data-tone={st.tone}>{st.label}</span>
                          </div>
                          {acct.why && <div className="quota-acct-err" role="alert">
                            <span>{acct.why}</span>
                            {finiteNum(acct.at) && <span className="quota-acct-stale">{formatStaleAge(acct.at, nowMs)}</span>}
                            {acct.verifyUrl && <a className="quota-verify-link" href={acct.verifyUrl} target="_blank" rel="noopener noreferrer">
                              Verify Google account<Icon name="out" size={12} />
                            </a>}
                          </div>}
                          <AccountMetaPills acct={acct} />
                        </div>

                        <div className="quota-hl">
                          <b className="quota-hl-val" data-tone={hl.tone}>{hl.value}</b>
                          <span className="quota-hl-sub">{hl.sub}</span>
                        </div>

                        <div className="quota-meters">
                          <AccountMeter title="5h" win={d?.fiveHour} emptyText={fiveEmpty} nowMs={nowMs} active={mode === "session"} />
                          <AccountMeter title="7d" win={d?.weekly} emptyText={weekEmpty} nowMs={nowMs} active={mode === "weekly"} />
                        </div>

                        <div className="quota-pace">
                          {acct.disabled ? <span className="quota-pace-muted">Disabled</span>
                            : acct.why && !d ? <span className="quota-pace-muted">{acct.verifyUrl ? "Needs verification" : "Could not read"}</span>
                            : pacing ? <>
                              <span className="quota-pace-badge" data-pace={pacing.status}>{pacing.statusLabel}</span>
                              <span className="quota-pace-budget">{pacing.safeBudgetText}</span>
                              {pacing.projectionText && <span className="quota-pace-proj">{pacing.projectionText}</span>}
                            </> : <span className="quota-pace-muted">
                              {mode === "session"
                                ? (acct.provider === "xai" ? "Weekly only" : "Session idle")
                                : (d?.billing?.mode === "paid-health" ? "API active" : "not known")}
                            </span>}
                        </div>

                        <div className="quota-acct-btns">
                          <button
                            type="button"
                            className="quota-expand-btn"
                            aria-expanded={isExpanded}
                            aria-label={`${isExpanded ? "Hide" : "Show"} details for ${acct.name}`}
                            onClick={() => onToggleExpand?.(acct.key)}
                          >
                            <span>Details</span>
                            <ChevronIcon open={isExpanded} />
                          </button>
                        </div>
                      </div>

                      {isExpanded && <AccountDetails
                        acct={acct}
                        nowMs={nowMs}
                        isRefreshing={isRefreshing}
                        onRefreshOne={onRefreshOne}
                      />}
                    </div>
                  })}
                </div>
              </section>
            })}
          </div>}

          {nextReset && <div className="quota-teaser">
            <span className="quota-teaser-text">
              Next reset: <b>{nextReset.name}</b> ({nextReset.winLabel}) {formatCountdown(nextReset.atMs, nowMs)} · {formatShortDateTime(nextReset.atMs)}
            </span>
            <button type="button" className="quota-teaser-btn" onClick={() => onSetActiveView?.("schedule")}>
              Open schedule
            </button>
          </div>}
        </> : <ScheduleSection
          accounts={filteredAccounts}
          mode={mode}
          offset={timelineOffset}
          nowMs={nowMs}
          reading={reading}
          expandedLanes={expandedLanes}
          onSetMode={onSetMode}
          onSetOffset={onSetTimelineOffset}
          onToggleLane={onToggleLane}
        />}

        <footer className="quota-foot">
          <Sure className="quiet quota-disconnect" ask="Disconnect Quota?" onYes={() => onForget?.()}>
            Disconnect
          </Sure>
        </footer>
      </>}
    </div>
  </div>
}

const PREFS_KEY = "ichor_quota_ui_v1"
const RETRY_UNREACHABLE_MS = 3000

/** Last connected Quota view seen on this page, so reopening while Ichor is unreachable keeps old numbers & age. */
let lastSeenView: QuotaView | null = null

function rememberView(v: QuotaView | null) {
  lastSeenView = v && v.connected ? { ...v, reading: false } : null
}

type UiPrefs = {
  activeView: "overview" | "schedule"
  mode: QuotaMode
  providerFilter: "all" | QuotaProvider
  showDisabled: boolean
}

function loadPrefs(): UiPrefs {
  const fallback: UiPrefs = { activeView: "overview", mode: "weekly", providerFilter: "all", showDisabled: false }
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return fallback
    const p = JSON.parse(raw) as Partial<UiPrefs>
    return {
      activeView: p.activeView === "schedule" ? "schedule" : "overview",
      mode: p.mode === "session" ? "session" : "weekly",
      providerFilter: p.providerFilter === "all" || (typeof p.providerFilter === "string" && (PROVIDER_ORDER as readonly string[]).includes(p.providerFilter))
        ? p.providerFilter as "all" | QuotaProvider
        : "all",
      showDisabled: p.showDisabled === true,
    }
  } catch {
    return fallback
  }
}

function savePrefs(prefs: UiPrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {}
}

/** Live modal dialog mounted into document.body via createPortal. */
export function QuotaDialog({ onClose }: QuotaDialogProps) {
  const live = useLive()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const firstInputRef = useRef<HTMLInputElement>(null)
  const [vvHeight, setVvHeight] = useState<number | undefined>()

  const [view, setView] = useState<QuotaView | null>(() => lastSeenView)
  const [loadingInitial, setLoadingInitial] = useState(() => lastSeenView === null)
  const [retrying, setRetrying] = useState(false)
  const [netError, setNetError] = useState("")
  const [retryableError, setRetryableError] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const [prefs, setPrefs] = useState<UiPrefs>(loadPrefs)
  const [timelineOffset, setTimelineOffset] = useState(0)
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [expandedLanes, setExpandedLanes] = useState<Set<string>>(() => new Set())
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null)

  const [loginUser, setLoginUser] = useState("")
  const [loginBusy, setLoginBusy] = useState(false)
  const [loginError, setLoginError] = useState("")

  const mountedRef = useRef(true)
  const fetchInFlightRef = useRef(false)
  const reqSeqRef = useRef(0)
  const initialHellosRef = useRef(live.hellos)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const updatePrefs = useCallback((patch: Partial<UiPrefs>) => {
    setPrefs(prev => {
      const next = { ...prev, ...patch }
      savePrefs(next)
      return next
    })
  }, [])

  // Open the native modal dialog immediately on mount.
  useEffect(() => {
    const d = dialogRef.current
    if (d && !d.open) {
      try { d.showModal() } catch {}
    }
    return () => {
      if (d?.open) d.close()
    }
  }, [])

  // Track visual viewport height so the phone login form stays reachable when the keyboard opens.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => setVvHeight(Math.round(vv.height))
    sync()
    vv.addEventListener("resize", sync)
    return () => vv.removeEventListener("resize", sync)
  }, [])

  // Fetch current Quota view from Ichor.
  const fetchQuota = useCallback(async (manual = false) => {
    if (fetchInFlightRef.current) return
    fetchInFlightRef.current = true
    const seq = ++reqSeqRef.current
    if (manual) setRetrying(true)
    try {
      const res = await fetch("/quota", { cache: "no-store", credentials: "same-origin" })
      const body = await res.json().catch(() => null) as (QuotaView & { wrong?: string }) | null
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          rememberView(null)
          setView(null)
          setNetError(body?.wrong || "Could not read Quota from Ichor.")
          setRetryableError(false)
        } else if (res.status === 429) {
          setNetError(body?.wrong || "That was too much at once. Wait a moment.")
          setRetryableError(false)
        } else {
          setNetError(body?.wrong || (res.status === 503 ? "Ichor is restarting." : "Ichor is not reachable right now."))
          setRetryableError(true)
        }
        setLoadingInitial(false)
        return
      }
      if (!body || typeof body.connected !== "boolean") {
        setNetError("Ichor is not reachable right now.")
        setRetryableError(true)
        setLoadingInitial(false)
        return
      }
      rememberView(body)
      setView(body)
      setNetError("")
      setRetryableError(false)
      setNowMs(Date.now())
      setLoadingInitial(false)
    } catch {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setNetError("No connection to Ichor right now.")
      setRetryableError(true)
      setLoadingInitial(false)
    } finally {
      fetchInFlightRef.current = false
      if (mountedRef.current && manual) setRetrying(false)
    }
  }, [])

  const refreshQuota = useCallback(async (opts?: { key?: string; disabled?: boolean }) => {
    const seq = ++reqSeqRef.current
    if (opts?.key) setRefreshingKey(opts.key)
    else setView(prev => (prev ? { ...prev, reading: true } : prev))
    try {
      const payload: { key?: string; disabled?: boolean } = {}
      if (opts?.key) payload.key = opts.key
      else if (opts?.disabled !== undefined) payload.disabled = opts.disabled
      const res = await fetch("/quota/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
        credentials: "same-origin",
      })
      const body = await res.json().catch(() => null) as (QuotaView & { wrong?: string }) | null
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          rememberView(null)
          setView(null)
          setNetError(body?.wrong || "Could not refresh Quota.")
          setRetryableError(false)
        } else {
          setNetError(body?.wrong || (res.status === 503 ? "Ichor is restarting." : "Could not refresh Quota."))
          setRetryableError(res.status >= 500)
          setView(prev => (prev ? { ...prev, reading: false } : prev))
        }
        return
      }
      if (!body || typeof body.connected !== "boolean") {
        setNetError("Ichor is not reachable right now.")
        setRetryableError(true)
        setView(prev => (prev ? { ...prev, reading: false } : prev))
        return
      }
      rememberView(body)
      setView(body)
      setNetError("")
      setRetryableError(false)
      setNowMs(Date.now())
    } catch {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setNetError("No connection to Ichor right now.")
      setRetryableError(true)
      setView(prev => (prev ? { ...prev, reading: false } : prev))
    } finally {
      if (mountedRef.current && opts?.key) setRefreshingKey(null)
    }
  }, [])

  // Initial load on opening.
  useEffect(() => {
    void fetchQuota()
  }, [fetchQuota])

  // Read again automatically when the live socket reconnects to Ichor.
  useEffect(() => {
    if (live.state === "open" && live.hellos > initialHellosRef.current) {
      initialHellosRef.current = live.hellos
      void fetchQuota()
    }
  }, [live.state, live.hellos, fetchQuota])

  // Read again automatically when browser comes back online or tab becomes visible while unreachable.
  useEffect(() => {
    if (!retryableError && live.state !== "closed") return
    const onWake = () => {
      if (!document.hidden && navigator.onLine !== false) void fetchQuota()
    }
    window.addEventListener("online", onWake)
    document.addEventListener("visibilitychange", onWake)
    return () => {
      window.removeEventListener("online", onWake)
      document.removeEventListener("visibilitychange", onWake)
    }
  }, [retryableError, live.state, fetchQuota])

  // Gentle automatic retry while Ichor is unreachable (e.g., brief deploy restart without WS flap).
  useEffect(() => {
    if (!retryableError) return
    const t = setInterval(() => {
      if (!document.hidden && navigator.onLine !== false) void fetchQuota()
    }, RETRY_UNREACHABLE_MS)
    return () => clearInterval(t)
  }, [retryableError, fetchQuota])

  // Poll while the server reports `reading: true` (e.g. GET /quota kicked off a background read).
  useEffect(() => {
    if (!view?.reading) return
    const t = setInterval(() => { void fetchQuota() }, READING_POLL_MS)
    return () => clearInterval(t)
  }, [view?.reading, fetchQuota])

  // Auto-refresh every 5 minutes while open and visible.
  useEffect(() => {
    if (!view?.connected) return
    const t = setInterval(() => {
      if (!document.hidden && !view.reading) {
        void refreshQuota({ disabled: prefs.showDisabled })
      }
    }, AUTO_REFRESH_MS)
    return () => clearInterval(t)
  }, [view?.connected, view?.reading, prefs.showDisabled, refreshQuota])

  // Keep relative ages and countdowns fresh while open.
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(t)
  }, [])

  // Focus username field when entering not-connected state.
  useEffect(() => {
    if (!loadingInitial && view && !view.connected) {
      firstInputRef.current?.focus()
    }
  }, [loadingInitial, view?.connected])

  const handleLogin = useCallback(async (user: string, password: string) => {
    if (!user || !password) {
      setLoginError("Enter username and password.")
      return
    }
    const seq = ++reqSeqRef.current
    setLoginBusy(true)
    setLoginError("")
    try {
      const res = await fetch("/quota/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user, password }),
        cache: "no-store",
        credentials: "same-origin",
      })
      const body = await res.json().catch(() => null) as (QuotaView & { wrong?: string }) | null
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      if (!res.ok) {
        setLoginError(body?.wrong || "Could not sign in.")
        return
      }
      if (body && typeof body.connected === "boolean") {
        rememberView(body)
        setView(body)
        setNetError("")
        setRetryableError(false)
        setLoginError("")
        setNowMs(Date.now())
      }
    } catch {
      if (!mountedRef.current) return
      setLoginError("No connection to Ichor right now.")
    } finally {
      if (mountedRef.current) setLoginBusy(false)
    }
  }, [])

  const handleForget = useCallback(async () => {
    const seq = ++reqSeqRef.current
    try {
      const res = await fetch("/quota/forget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        cache: "no-store",
        credentials: "same-origin",
      })
      const body = await res.json().catch(() => null) as (QuotaView & { wrong?: string }) | null
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      if (!res.ok) {
        setNetError(body?.wrong || "Could not disconnect Quota.")
        return
      }
      rememberView(null)
      setView(body ?? { connected: false, reading: false, accounts: [] })
      setNetError("")
      setRetryableError(false)
      setLoginError("")
      setExpandedKeys(new Set())
    } catch {
      if (!mountedRef.current) return
      setNetError("No connection to Ichor right now.")
    }
  }, [])

  const handleShowDisabled = useCallback((checked: boolean) => {
    updatePrefs({ showDisabled: checked })
    if (checked && view?.connected) {
      const hasUnreadDisabled = view.accounts.some(a => a.disabled && !a.data && !a.why)
      if (hasUnreadDisabled || view.accounts.some(a => a.disabled)) {
        void refreshQuota({ disabled: true })
      }
    }
  }, [updatePrefs, view, refreshQuota])

  const handleSetMode = useCallback((m: QuotaMode) => {
    updatePrefs({ mode: m })
    setTimelineOffset(0)
  }, [updatePrefs])

  const handleToggleExpand = useCallback((key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const handleToggleLane = useCallback((id: string) => {
    setExpandedLanes(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const onDialogKeyDown = useCallback((e: React.KeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== "Tab") return
    const d = dialogRef.current
    if (!d) return
    const focusables = [...d.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )].filter(el => el.offsetParent !== null || el === document.activeElement)
    if (!focusables.length) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    if (e.shiftKey) {
      if (document.activeElement === first || !d.contains(document.activeElement)) {
        e.preventDefault()
        last.focus()
      }
    } else if (document.activeElement === last || !d.contains(document.activeElement)) {
      e.preventDefault()
      first.focus()
    }
  }, [])

  if (typeof document === "undefined") return null

  return createPortal(
    <dialog
      ref={dialogRef}
      className="quota-dialog"
      aria-labelledby={titleId}
      style={vvHeight ? { ["--quota-vh" as string]: `${vvHeight}px` } : undefined}
      onCancel={e => { e.preventDefault(); onClose() }}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      onKeyDown={onDialogKeyDown}
    >
      <QuotaContent
        view={view}
        loadingInitial={loadingInitial}
        retrying={retrying}
        offline={live.state === "closed"}
        netError={netError}
        nowMs={nowMs}
        activeView={prefs.activeView}
        mode={prefs.mode}
        providerFilter={prefs.providerFilter}
        showDisabled={prefs.showDisabled}
        timelineOffset={timelineOffset}
        expandedKeys={expandedKeys}
        expandedLanes={expandedLanes}
        refreshingKey={refreshingKey}
        loginBusy={loginBusy}
        loginError={loginError}
        loginUser={loginUser}
        onLoginUserChange={setLoginUser}
        onLogin={handleLogin}
        onRetry={() => void fetchQuota(true)}
        onRefreshAll={() => void refreshQuota({ disabled: prefs.showDisabled })}
        onRefreshOne={key => void refreshQuota({ key })}
        onForget={() => void handleForget()}
        onSetActiveView={v => updatePrefs({ activeView: v })}
        onSetMode={handleSetMode}
        onSetProviderFilter={p => updatePrefs({ providerFilter: p })}
        onSetShowDisabled={handleShowDisabled}
        onSetTimelineOffset={setTimelineOffset}
        onToggleExpand={handleToggleExpand}
        onToggleLane={handleToggleLane}
        onClose={onClose}
        titleId={titleId}
        firstInputRef={firstInputRef}
      />
    </dialog>,
    document.body,
  )
}
