/**
 * Server-only normalizer, provider request builders, and parsers for all five Quota providers.
 * Never leaks auth_index, credential file names, project ids, xAI user/team ids, or raw tokens into cleaned data.
 */
import { createHash } from "node:crypto"
import {
  PROVIDER_META,
  PROVIDER_ORDER,
  type QuotaAntigravityBucket,
  type QuotaAntigravityGroup,
  type QuotaData,
  type QuotaDollarWindow,
  type QuotaExtraUsage,
  type QuotaPlanTier,
  type QuotaProvider,
  type QuotaResetCredit,
  type QuotaResetGrant,
  type QuotaWindow,
  type QuotaXaiBilling,
  type QuotaXaiProductUsage,
  type QuotaZaiDetail,
} from "./quota-math.ts"
import { hide } from "./secret.ts"

// Exact upstream probe URLs and headers matching CLIProxyAPI v8.1.2 management UI.
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"
export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile"
export const CLAUDE_HEADERS = Object.freeze({
  "User-Agent": "claude-cli/2.1.280 (external, cli)",
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "anthropic-beta": "oauth-2025-04-20",
})

const CLAUDE_WINDOW_DEFS = Object.freeze([
  { key: "five_hour", id: "five-hour", label: "5-hour session", shortLabel: "5h", periodHours: 5 },
  { key: "seven_day", id: "seven-day", label: "Weekly (all models)", shortLabel: "7d", periodHours: 168 },
  { key: "seven_day_opus", id: "seven-day-opus", label: "Opus 7d", shortLabel: "Opus 7d", periodHours: 168 },
  { key: "seven_day_sonnet", id: "seven-day-sonnet", label: "Sonnet 7d", shortLabel: "Sonnet 7d", periodHours: 168 },
  { key: "seven_day_oauth_apps", id: "seven-day-oauth-apps", label: "OAuth apps 7d", shortLabel: "OAuth 7d", periodHours: 168 },
  { key: "seven_day_cowork", id: "seven-day-cowork", label: "Cowork 7d", shortLabel: "Cowork 7d", periodHours: 168 },
  // Fable 7d stays in the catalog so iguana_necktie is recognized. The percent is not shown.
  { key: "iguana_necktie", id: "seven-day-fable", label: "Fable 7d", shortLabel: "Fable 7d", periodHours: 168 },
])

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
export const CODEX_SUBSCRIPTIONS_URL = "https://chatgpt.com/backend-api/subscriptions"
export const CODEX_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
export const CODEX_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)",
})

export const ANTIGRAVITY_LOAD_CODE_ASSIST_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
export const ANTIGRAVITY_QUOTA_URLS = Object.freeze([
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
])
export const ANTIGRAVITY_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "User-Agent": "antigravity/hub/2.23.0 darwin/arm64",
})

export const XAI_BILLING_CREDITS_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits"
export const XAI_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing"
export const XAI_USER_URL = "https://cli-chat-proxy.grok.com/v1/user?include=subscription"
export const XAI_SETTINGS_URL = "https://cli-chat-proxy.grok.com/v1/settings"
export const XAI_ME_URL = "https://api.x.ai/v1/me"
const XAI_CLIENT_VERSION = "1.0.70"
export const XAI_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "x-xai-token-auth": "xai-grok-cli",
  "x-grok-client-version": XAI_CLIENT_VERSION,
  accept: "*/*",
  "user-agent": `grok-pager/${XAI_CLIENT_VERSION} grok-shell/${XAI_CLIENT_VERSION} (macos; aarch64)`,
})
export const XAI_API_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  accept: "application/json",
})

export type ApiCallRequest = {
  authIndex: string
  method: "GET" | "POST"
  url: string
  header: Record<string, string>
  data?: string | null
}

/** Internal account metadata held only on the server; never serialized directly to responses or disk. */
export type RawQuotaAccount = {
  key: string
  provider: QuotaProvider
  authIndex: string | null
  displayName: string
  disabled: boolean
  unavailable: boolean
  status: string
  statusMessage: string | null
  requiresSignIn: boolean
  lastRefreshMs: number | null
  tokenExpiresMs: number | null
  raw: Record<string, unknown> | null
}

// --- Primitive Helpers ---

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function asTrimmedString(v: unknown): string | null {
  if (typeof v === "string") {
    const s = v.trim()
    return s || null
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v)
  return null
}

export function asNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string") {
    const s = v.trim()
    if (!s) return null
    const n = Number(s)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function asFraction(v: unknown): number | null {
  const n = asNumber(v)
  if (n !== null) return n
  if (typeof v === "string") {
    const s = v.trim()
    if (s.endsWith("%")) {
      const p = Number(s.slice(0, -1))
      return Number.isFinite(p) ? p / 100 : null
    }
  }
  return null
}

export function asBool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v
  if (typeof v === "number") return v !== 0
  if (typeof v === "string") {
    const s = v.trim().toLowerCase()
    if (["true", "1", "yes", "y", "on"].includes(s)) return true
    if (["false", "0", "no", "n", "off"].includes(s)) return false
  }
  return null
}

function clampPercent(v: number): number {
  return Math.min(100, Math.max(0, v))
}

export function parseJsonSafe(raw: unknown): unknown {
  if (raw == null) return null
  if (typeof raw === "object") return raw
  if (typeof raw !== "string") return null
  const s = raw.trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

function decodeBase64Url(input: unknown): string | null {
  const s = String(input || "").trim()
  if (!s) return null
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")
    return Buffer.from(padded, "base64").toString("utf8")
  } catch {
    return null
  }
}

export function decodeJwtOrObject(val: unknown): Record<string, unknown> | null {
  if (!val) return null
  if (isPlainObject(val)) return val
  if (typeof val !== "string") return null
  const trimmed = val.trim()
  if (!trimmed) return null
  const direct = parseJsonSafe(trimmed)
  if (isPlainObject(direct)) return direct
  const parts = trimmed.split(".")
  if (parts.length < 2) return null
  const decoded = decodeBase64Url(parts[1])
  if (!decoded) return null
  const parsed = parseJsonSafe(decoded)
  return isPlainObject(parsed) ? parsed : null
}

export function parseIsoTimestampMs(v: unknown): number | null {
  if (typeof v !== "string") return null
  const s = v.trim()
  if (!s) return null
  const normalized = s.replace(/(\.\d{6})\d+/, "$1")
  const ms = new Date(normalized).getTime()
  return Number.isFinite(ms) ? ms : null
}

export function parseEpochMs(v: unknown): number | null {
  const n = asNumber(v)
  if (n === null || n <= 0) return null
  return n < 1e11 ? n * 1000 : n
}

export function parseTimestampMs(candidates: readonly unknown[]): number | null {
  for (const c of candidates) {
    const iso = parseIsoTimestampMs(c)
    if (iso !== null) return iso
    const epoch = parseEpochMs(c)
    if (epoch !== null) return epoch
  }
  return null
}

function parseResetAfterMs(seconds: unknown, nowMs: number): number | null {
  const n = asNumber(seconds)
  if (n === null || n <= 0) return null
  return nowMs + n * 1000
}

function parseCentsValue(v: unknown): number | null {
  if (isPlainObject(v) && "val" in v) return asNumber(v.val)
  return asNumber(v)
}

function slugify(text: unknown, fallback: string): string {
  const slug = String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || fallback
}

export function cleanText(s: string | null | undefined, max = 200): string | undefined {
  if (!s) return undefined
  const out = hide(s).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim()
  return out || undefined
}

export function opaqueAccountKey(provider: QuotaProvider, rawId: string): string {
  return createHash("sha256").update(`ichor-quota:${provider}:${rawId}`).digest("hex").slice(0, 24)
}

// --- Auth File Normalization ---

export function normalizeProvider(file: Record<string, unknown> | null | undefined): QuotaProvider | null {
  const raw = String(file?.provider || file?.type || "").trim().toLowerCase()
  if (raw === "anthropic" || raw === "claude") return "claude"
  if (raw === "openai" || raw === "codex") return "codex"
  if (raw === "antigravity") return "antigravity"
  if (raw === "xai" || raw === "grok") return "xai"
  return null
}

/** Display name as the app shows it, never falling back to a credential file name. */
function extractDisplayName(file: Record<string, unknown>, provider: QuotaProvider): string {
  const email = asTrimmedString(file.email)
  if (email) return cleanText(email, 160) ?? `${PROVIDER_META[provider].label} account`
  const account = asTrimmedString(file.account)
  if (account) return cleanText(account, 160) ?? `${PROVIDER_META[provider].label} account`
  const label = asTrimmedString(file.label)
  if (label && label.toLowerCase() !== String(file.provider || "").toLowerCase()) {
    return cleanText(label, 160) ?? `${PROVIDER_META[provider].label} account`
  }
  if (label) return cleanText(label, 160) ?? `${PROVIDER_META[provider].label} account`
  return `${PROVIDER_META[provider].label} account`
}

export function extractCodexAccountId(file: Record<string, unknown> | null | undefined): string | null {
  if (!file) return null
  const meta = isPlainObject(file.metadata) ? file.metadata : null
  const attrs = isPlainObject(file.attributes) ? file.attributes : null
  const directCandidates = [
    file.chatgpt_account_id,
    file.chatgptAccountId,
    meta?.chatgpt_account_id,
    meta?.chatgptAccountId,
    attrs?.chatgpt_account_id,
    attrs?.chatgptAccountId,
  ]
  for (const c of directCandidates) {
    const s = asTrimmedString(c)
    if (s) return s
  }
  const tokenCandidates = [file.id_token, meta?.id_token, attrs?.id_token]
  for (const tok of tokenCandidates) {
    const obj = decodeJwtOrObject(tok)
    if (!obj) continue
    const nested = isPlainObject(obj["https://api.openai.com/auth"])
      ? (obj["https://api.openai.com/auth"] as Record<string, unknown>)
      : null
    const found = asTrimmedString(
      obj.chatgpt_account_id ??
      obj.chatgptAccountId ??
      nested?.chatgpt_account_id ??
      nested?.chatgptAccountId,
    )
    if (found) return found
  }
  return null
}

function extractCodexPlanFallback(file: Record<string, unknown> | null | undefined): string | null {
  if (!file) return null
  const meta = isPlainObject(file.metadata) ? file.metadata : null
  const attrs = isPlainObject(file.attributes) ? file.attributes : null
  const idObj = decodeJwtOrObject(file.id_token)
  const metaIdObj = decodeJwtOrObject(meta?.id_token)
  const idAuth = isPlainObject(idObj?.["https://api.openai.com/auth"])
    ? (idObj!["https://api.openai.com/auth"] as Record<string, unknown>)
    : null
  const candidates = [
    file.plan_type,
    file.planType,
    idObj?.plan_type,
    idObj?.planType,
    idAuth?.chatgpt_plan_type,
    meta?.plan_type,
    meta?.planType,
    metaIdObj?.plan_type,
    metaIdObj?.planType,
    attrs?.plan_type,
    attrs?.planType,
  ]
  for (const c of candidates) {
    const s = asTrimmedString(c)
    if (s) return s.toLowerCase()
  }
  return null
}

function extractCodexSubscriptionUntilFallback(file: Record<string, unknown> | null | undefined): number | null {
  if (!file) return null
  const meta = isPlainObject(file.metadata) ? file.metadata : null
  const attrs = isPlainObject(file.attributes) ? file.attributes : null
  const idObj = decodeJwtOrObject(file.id_token)
  const idAuth = isPlainObject(idObj?.["https://api.openai.com/auth"])
    ? (idObj!["https://api.openai.com/auth"] as Record<string, unknown>)
    : idObj
  const sub = isPlainObject(file.subscription) ? file.subscription : null
  const candidates = [
    file.chatgpt_subscription_active_until,
    file.chatgptSubscriptionActiveUntil,
    file.subscription_active_until,
    file.subscriptionActiveUntil,
    sub?.active_until,
    sub?.activeUntil,
    idAuth?.chatgpt_subscription_active_until,
    idAuth?.chatgptSubscriptionActiveUntil,
    meta?.chatgpt_subscription_active_until,
    meta?.subscription_active_until,
    attrs?.chatgpt_subscription_active_until,
  ]
  return parseTimestampMs(candidates)
}

export function extractAntigravityProjectId(file: Record<string, unknown> | null | undefined): string | null {
  if (!file) return null
  const meta = isPlainObject(file.metadata) ? file.metadata : null
  const attrs = isPlainObject(file.attributes) ? file.attributes : null
  return asTrimmedString(
    file.project_id ??
    file.projectId ??
    meta?.project_id ??
    meta?.projectId ??
    attrs?.project_id ??
    attrs?.projectId ??
    attrs?.gemini_virtual_project,
  )
}

export function extractXaiUserId(file: Record<string, unknown> | null | undefined): string | null {
  if (!file) return null
  const meta = isPlainObject(file.metadata) ? file.metadata : null
  const attrs = isPlainObject(file.attributes) ? file.attributes : null
  const oauthCand = file.oauth ?? meta?.oauth ?? attrs?.oauth
  const oauth = isPlainObject(oauthCand) ? oauthCand : null
  const userCand = file.user ?? meta?.user ?? attrs?.user
  const user = isPlainObject(userCand) ? userCand : null
  const candidates = [
    file.sub, file.subject, file.user_id, file.userId,
    meta?.sub, meta?.subject, meta?.user_id, meta?.userId,
    attrs?.sub, attrs?.subject, attrs?.user_id, attrs?.userId,
    oauth?.sub, oauth?.subject,
    user?.sub, user?.id,
  ]
  for (const c of candidates) {
    const s = asTrimmedString(c)
    if (s) return s
  }
  return null
}

export function isXaiPaidApiCredential(file: Record<string, unknown> | null | undefined): boolean {
  if (!file) return false
  const roots = [file, file.metadata, file.attributes, file.oauth, file.raw, file.credential].filter(isPlainObject)
  const usingApi = roots.some(o => asBool(o.using_api ?? o.usingApi) === true)
  const hasPaidPrefix = roots.some(o => String(o.prefix || "").trim().toLowerCase() === "paid")
  if (usingApi && hasPaidPrefix) return true
  for (const o of roots) {
    for (const k of ["access_token", "accessToken", "id_token", "idToken", "token"]) {
      const claims = decodeJwtOrObject(o[k])
      if (!claims) continue
      for (const [ck, cv] of Object.entries(claims)) {
        const low = ck.toLowerCase()
        if (low === "tier" || low.endsWith("/tier") || low.endsWith(":tier")) {
          const n = Number(cv)
          if (Number.isFinite(n) && n >= 1) return true
        }
      }
    }
  }
  return false
}

export function zaiAccount(): RawQuotaAccount {
  return {
    key: opaqueAccountKey("zai", "coding-plan"),
    provider: "zai",
    authIndex: null,
    displayName: "GLM Coding Plan",
    disabled: false,
    unavailable: false,
    status: "active",
    statusMessage: null,
    requiresSignIn: false,
    lastRefreshMs: null,
    tokenExpiresMs: null,
    raw: null,
  }
}

export function normalizeAuthFiles(payload: unknown, credentialsEnrichment?: unknown): RawQuotaAccount[] {
  const rawFiles = isPlainObject(payload) && Array.isArray(payload.files) ? payload.files : []
  const enrichMap = new Map<string, Record<string, unknown>>()
  if (isPlainObject(credentialsEnrichment) && Array.isArray(credentialsEnrichment.files)) {
    for (const item of credentialsEnrichment.files) {
      if (!isPlainObject(item)) continue
      const key = asTrimmedString(item.auth_index ?? item.authIndex) || asTrimmedString(item.name)
      if (key) enrichMap.set(key, item)
    }
  }

  const accounts: RawQuotaAccount[] = []
  for (const raw of rawFiles) {
    if (!isPlainObject(raw)) continue
    const provider = normalizeProvider(raw)
    if (!provider) continue
    if (asBool(raw.runtime_only ?? raw.runtimeOnly) === true) continue

    const authIndex = asTrimmedString(raw.auth_index ?? raw.authIndex)
    const rawName = asTrimmedString(raw.name) || authIndex || "credential"
    const extra = (authIndex ? enrichMap.get(authIndex) : undefined) ?? enrichMap.get(rawName) ?? null
    const merged: Record<string, unknown> = extra ? { ...raw, ...extra } : raw

    const disabled = merged.disabled === true || String(merged.status || "").toLowerCase() === "disabled"
    const unavailable = merged.unavailable === true
    const displayName = extractDisplayName(merged, provider)
    const rawMsg = asTrimmedString(merged.status_message ?? merged.statusMessage)

    accounts.push({
      key: opaqueAccountKey(provider, authIndex || rawName),
      provider,
      authIndex,
      displayName,
      disabled,
      unavailable,
      status: cleanText(asTrimmedString(merged.status), 40) ?? (disabled ? "disabled" : "active"),
      statusMessage: cleanText(rawMsg, 200) ?? null,
      requiresSignIn: merged.requires_sign_in === true,
      lastRefreshMs: parseTimestampMs([merged.last_refresh, merged.lastRefresh, merged.updated_at]),
      tokenExpiresMs: parseTimestampMs([merged.access_token_expires_at, merged.accessTokenExpiresAt]),
      raw: merged,
    })
  }

  accounts.sort((a, b) => {
    const pi = PROVIDER_ORDER.indexOf(a.provider) - PROVIDER_ORDER.indexOf(b.provider)
    if (pi !== 0) return pi
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1
    return a.displayName.localeCompare(b.displayName)
  })

  if (!accounts.some(a => a.provider === "zai")) {
    accounts.push(zaiAccount())
  }

  return accounts
}

// --- Provider Request Builders ---

export function buildClaudeRequests(account: Pick<RawQuotaAccount, "authIndex">) {
  if (!account.authIndex) throw new Error("Missing authIndex for Claude credential")
  return {
    usage: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: CLAUDE_USAGE_URL,
      header: { ...CLAUDE_HEADERS, Accept: "application/json" },
    },
    profile: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: CLAUDE_PROFILE_URL,
      header: { ...CLAUDE_HEADERS },
    },
  }
}

export function buildCodexRequests(account: Pick<RawQuotaAccount, "authIndex" | "raw">) {
  if (!account.authIndex) throw new Error("Missing authIndex for Codex credential")
  const chatgptAccountId = extractCodexAccountId(account.raw)
  const header: Record<string, string> = { ...CODEX_HEADERS }
  if (chatgptAccountId) header["Chatgpt-Account-Id"] = chatgptAccountId
  return {
    chatgptAccountId,
    usage: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: CODEX_USAGE_URL,
      header,
    },
    subscriptions: chatgptAccountId
      ? {
          authIndex: account.authIndex,
          method: "GET" as const,
          url: `${CODEX_SUBSCRIPTIONS_URL}?account_id=${encodeURIComponent(chatgptAccountId)}`,
          header,
        }
      : null,
    resetCredits: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: CODEX_RESET_CREDITS_URL,
      header: {
        ...header,
        Accept: "application/json",
        "OpenAI-Beta": "codex-1",
        Originator: "Codex Desktop",
      },
    },
  }
}

export function buildAntigravityRequests(
  account: Pick<RawQuotaAccount, "authIndex" | "raw">,
  projectIdOverride?: string | null,
) {
  if (!account.authIndex) throw new Error("Missing authIndex for Antigravity credential")
  const projectId = asTrimmedString(projectIdOverride) || extractAntigravityProjectId(account.raw)
  return {
    projectId,
    loadCodeAssist: {
      authIndex: account.authIndex,
      method: "POST" as const,
      url: ANTIGRAVITY_LOAD_CODE_ASSIST_URL,
      header: { ...ANTIGRAVITY_HEADERS },
      data: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    },
    quotaUrls: ANTIGRAVITY_QUOTA_URLS.map(url => ({
      authIndex: account.authIndex!,
      method: "POST" as const,
      url,
      header: { ...ANTIGRAVITY_HEADERS },
      data: projectId ? JSON.stringify({ project: projectId }) : null,
    })),
  }
}

export function buildXaiRequests(account: Pick<RawQuotaAccount, "authIndex" | "raw">) {
  if (!account.authIndex) throw new Error("Missing authIndex for xAI credential")
  const userId = extractXaiUserId(account.raw)
  const cliHeader: Record<string, string> = { ...XAI_HEADERS }
  if (userId) cliHeader["x-userid"] = userId
  return {
    isPaidApi: isXaiPaidApiCredential(account.raw),
    billingCredits: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: XAI_BILLING_CREDITS_URL,
      header: cliHeader,
    },
    billing: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: XAI_BILLING_URL,
      header: cliHeader,
    },
    user: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: XAI_USER_URL,
      header: { ...XAI_HEADERS },
    },
    settings: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: XAI_SETTINGS_URL,
      header: { ...XAI_HEADERS },
    },
    me: {
      authIndex: account.authIndex,
      method: "GET" as const,
      url: XAI_ME_URL,
      header: { ...XAI_API_HEADERS },
    },
  }
}

// --- Provider Response Parsers ---

export function parseClaudePlan(profileRaw: unknown): { id: string; label: string; tier: QuotaPlanTier } | null {
  const profile = parseJsonSafe(profileRaw)
  if (!isPlainObject(profile)) return null
  const org = isPlainObject(profile.organization) ? profile.organization : null
  const acct = isPlainObject(profile.account) ? profile.account : null
  const orgType = String(org?.organization_type || "").trim().toLowerCase()
  const subStatus = String(org?.subscription_status || "").trim().toLowerCase()
  if (orgType === "claude_team" && subStatus === "active") {
    return { id: "plan_team", label: "Team", tier: "standard" }
  }
  const rateTier = String(org?.rate_limit_tier ?? org?.rateLimitTier ?? "").trim().toLowerCase()
  if (rateTier.endsWith("claude_max_20x")) {
    return { id: "plan_max20", label: "Max 20x", tier: "flagship" }
  }
  if (rateTier.endsWith("claude_max_5x")) {
    return { id: "plan_max5", label: "Max 5x", tier: "premium" }
  }
  const hasMax = asBool(acct?.has_claude_max)
  if (hasMax === true) return { id: "plan_max", label: "Max", tier: "premium" }
  const hasPro = asBool(acct?.has_claude_pro)
  if (hasPro === true) return { id: "plan_pro", label: "Pro", tier: "standard" }
  if (hasMax === false && hasPro === false) return { id: "plan_free", label: "Free", tier: "standard" }
  return null
}

export function parseClaudeQuota(usageRaw: unknown, profileRaw?: unknown): QuotaData {
  const usage = parseJsonSafe(usageRaw)
  if (!isPlainObject(usage)) {
    throw new Error("Empty or invalid Claude quota payload")
  }

  const dollarWindows: QuotaDollarWindow[] = []
  for (const [key, val] of Object.entries(usage)) {
    if (["five_hour", "seven_day", "extra_usage"].includes(key) || !isPlainObject(val)) continue
    if (["limit_dollars", "used_dollars", "remaining_dollars", "utilization", "resets_at"].every(k => k in val)) {
      const usedPercent = asNumber(val.utilization)
      dollarWindows.push({
        key,
        limitDollars: asNumber(val.limit_dollars),
        usedDollars: asNumber(val.used_dollars),
        remainingDollars: asNumber(val.remaining_dollars),
        usedPercent,
        remainingPercent: usedPercent === null ? null : clampPercent(100 - usedPercent),
        resetAtMs: parseTimestampMs([val.resets_at]),
      })
    }
  }

  const windows: QuotaWindow[] = []
  for (const def of CLAUDE_WINDOW_DEFS) {
    const entry = usage[def.key]
    if (!isPlainObject(entry) || !("utilization" in entry)) continue
    const hasDollarFields =
      asNumber(entry.limit_dollars) !== null ||
      asNumber(entry.used_dollars) !== null ||
      asNumber(entry.remaining_dollars) !== null
    if (def.key === "iguana_necktie") {
      // Fable 7d percent is intentionally never shown.
      if (!hasDollarFields) continue
      if (!dollarWindows.some(dw => dw.key === "iguana_necktie")) {
        const usedPercent = asNumber(entry.utilization)
        windows.push({
          id: "cloud-session-credits",
          label: "Cloud session credits",
          shortLabel: "Cloud",
          usedPercent,
          remainingPercent: usedPercent === null ? null : clampPercent(100 - usedPercent),
          resetAtMs: parseTimestampMs([entry.resets_at]),
          periodHours: null,
          windowSeconds: null,
        })
      }
      continue
    }
    const usedPercent = asNumber(entry.utilization)
    windows.push({
      id: def.id,
      label: def.label,
      shortLabel: def.shortLabel,
      usedPercent,
      remainingPercent: usedPercent === null ? null : clampPercent(100 - usedPercent),
      resetAtMs: parseTimestampMs([entry.resets_at]),
      periodHours: def.periodHours,
      windowSeconds: def.periodHours ? def.periodHours * 3600 : null,
    })
  }

  const extraRaw = isPlainObject(usage.extra_usage) ? usage.extra_usage : null
  const extraUsage: QuotaExtraUsage | null = extraRaw
    ? {
        isEnabled: asBool(extraRaw.is_enabled),
        monthlyLimit: asNumber(extraRaw.monthly_limit),
        usedCredits: asNumber(extraRaw.used_credits),
        utilization: asNumber(extraRaw.utilization),
        currency: asTrimmedString(extraRaw.currency) || "USD",
        disabledReason: cleanText(asTrimmedString(extraRaw.disabled_reason), 200) ?? null,
        userDisabled: asBool(extraRaw.user_disabled),
        spendLimitReached: asBool(extraRaw.spend_limit_reached),
      }
    : null

  const cedarRaw = isPlainObject(usage.cedar_ember) ? usage.cedar_ember : null
  const resetGrants: QuotaResetGrant[] = cedarRaw && cedarRaw.eligible === true && Array.isArray(cedarRaw.grants)
    ? cedarRaw.grants
        .filter((g): g is Record<string, unknown> => isPlainObject(g) && (asNumber(g.resets_left) ?? 0) > 0)
        .map(g => ({
          id: asTrimmedString(g.id) || "",
          label: cleanText(asTrimmedString(g.label), 120) || "Reset grant",
          resetsLeft: asNumber(g.resets_left) || 0,
          resetsTotal: asNumber(g.resets_total) || 0,
          endsAtMs: parseTimestampMs([g.ends_at]),
        }))
    : []

  const hasRecognizedShape =
    "five_hour" in usage ||
    "seven_day" in usage ||
    "extra_usage" in usage ||
    "limits" in usage ||
    windows.length > 0 ||
    dollarWindows.length > 0
  if (!hasRecognizedShape) {
    throw new Error("Claude quota payload contained no recognized windows")
  }

  const plan = parseClaudePlan(profileRaw)
  const fiveHour = windows.find(w => w.id === "five-hour") ?? null
  const weekly = windows.find(w => w.id === "seven-day") ?? null
  const subWindows = windows.filter(w => w.id !== "five-hour" && w.id !== "seven-day")

  return {
    provider: "claude",
    planLabel: plan?.label ?? null,
    planTier: plan?.tier ?? "standard",
    fiveHour,
    weekly,
    windows,
    subWindows,
    dollarWindows,
    extraUsage,
    resetGrants,
  }
}

export function formatCodexPlan(planType: unknown): { label: string; tier: QuotaPlanTier } | null {
  const p = String(planType || "").trim().toLowerCase()
  if (!p) return null
  if (["promax", "pro-max", "pro_max"].includes(p)) return { label: "Pro Max", tier: "flagship" }
  if (p === "pro") return { label: "Pro", tier: "premium" }
  if (["prolite", "pro-lite", "pro_lite"].includes(p)) return { label: "Pro Lite", tier: "premium" }
  if (p === "self_serve_business_prolite") return { label: "Business", tier: "premium" }
  if (p === "plus") return { label: "Plus", tier: "standard" }
  if (p === "team") return { label: "Team", tier: "standard" }
  if (p === "free") return { label: "Free", tier: "standard" }
  return { label: String(planType), tier: "standard" }
}

export function parseCodexResetCredits(raw: unknown): {
  availableCount: number | null
  applicableAvailableCount: number | null
  credits: QuotaResetCredit[]
  invalidPayload: boolean
} {
  const obj = parseJsonSafe(raw)
  if (!isPlainObject(obj)) {
    return { availableCount: null, applicableAvailableCount: null, credits: [], invalidPayload: true }
  }
  const hasFields =
    "credits" in obj ||
    "available_count" in obj ||
    "availableCount" in obj ||
    "applicable_available_count" in obj ||
    "applicableAvailableCount" in obj
  const credits: QuotaResetCredit[] = []
  if (Array.isArray(obj.credits)) {
    for (const item of obj.credits) {
      if (!isPlainObject(item)) continue
      const resetType = asTrimmedString(item.reset_type ?? item.resetType)
      const status = asTrimmedString(item.status)
      if (resetType !== "codex_rate_limits" || status !== "available") continue
      const expiresAt = asTrimmedString(item.expires_at ?? item.expiresAt)
      const expiresAtMs = parseTimestampMs([expiresAt])
      if (expiresAt === null || expiresAtMs === null) continue
      const grantedAt = asTrimmedString(item.granted_at ?? item.grantedAt)
      credits.push({
        id: asTrimmedString(item.id) || "",
        status,
        grantedAt: grantedAt || "",
        grantedAtMs: parseTimestampMs([grantedAt]),
        expiresAt,
        expiresAtMs,
      })
    }
  }
  return {
    availableCount: asNumber(obj.available_count ?? obj.availableCount),
    applicableAvailableCount: asNumber(obj.applicable_available_count ?? obj.applicableAvailableCount),
    credits,
    invalidPayload: !hasFields,
  }
}

export function parseCodexSubscriptionUntil(subsRaw: unknown): number | null {
  const obj = parseJsonSafe(subsRaw)
  if (!isPlainObject(obj)) return null
  const entitlement = isPlainObject(obj.entitlement) ? obj.entitlement : null
  return parseTimestampMs([
    obj.active_until,
    obj.activeUntil,
    entitlement?.expires_at,
    entitlement?.renews_at,
  ])
}

export function parseCodexQuota(
  usageRaw: unknown,
  subsRaw?: unknown,
  resetCreditsRaw?: unknown,
  account?: Pick<RawQuotaAccount, "raw"> | null,
  nowMs?: number,
): QuotaData {
  const now = typeof nowMs === "number" ? nowMs : Date.now()
  const usage = parseJsonSafe(usageRaw)
  if (!isPlainObject(usage)) {
    throw new Error("Empty or invalid Codex usage payload")
  }

  const windowSecs = (w: unknown) => (isPlainObject(w) ? asNumber(w.limit_window_seconds ?? w.limitWindowSeconds) : null)
  const isMonthlySecs = (s: number | null) => s !== null && s >= 2419200 && s <= 2678400

  function splitRateLimitWindows(rl: unknown): {
    fiveHourWindow: Record<string, unknown> | null
    weeklyWindow: Record<string, unknown> | null
  } {
    if (!isPlainObject(rl)) return { fiveHourWindow: null, weeklyWindow: null }
    const p = rl.primary_window ?? rl.primaryWindow ?? null
    const s = rl.secondary_window ?? rl.secondaryWindow ?? null
    let fiveHourWindow: Record<string, unknown> | null = null
    let weeklyWindow: Record<string, unknown> | null = null
    for (const w of [p, s]) {
      if (!isPlainObject(w)) continue
      const secs = windowSecs(w)
      if (secs === 18000 && !fiveHourWindow) fiveHourWindow = w
      else if ((secs === 604800 || isMonthlySecs(secs)) && !weeklyWindow) weeklyWindow = w
    }
    if (!fiveHourWindow && isPlainObject(p) && p !== weeklyWindow) fiveHourWindow = p
    if (!weeklyWindow && isPlainObject(s) && s !== fiveHourWindow) weeklyWindow = s
    return { fiveHourWindow, weeklyWindow }
  }

  const windows: QuotaWindow[] = []
  function pushWindow(
    id: string,
    label: string,
    shortLabel: string,
    w: Record<string, unknown> | null,
    limitReached: unknown,
    allowed: unknown,
  ) {
    if (!isPlainObject(w)) return
    const resetAtMs =
      parseTimestampMs([w.reset_at, w.resetAt]) ??
      parseResetAfterMs(w.reset_after_seconds ?? w.resetAfterSeconds, now)
    const rawUsed = asNumber(w.used_percent ?? w.usedPercent)
    const usedPercent = rawUsed !== null
      ? rawUsed
      : ((limitReached === true || allowed === false) && resetAtMs !== null ? 100 : null)
    const secs = windowSecs(w)
    const fallbackSecs =
      id === "five-hour" || id.endsWith("-five-hour") || id.includes("-five-hour-")
        ? 18000
        : (id === "weekly" || id.endsWith("-weekly") || id.includes("-weekly-")
            ? 604800
            : (id === "monthly" || id.endsWith("-monthly") || id.includes("-monthly-") ? 2592000 : null))
    const windowSeconds = secs !== null && secs > 0 ? Math.round(secs) : fallbackSecs
    const periodHours = windowSeconds !== null ? windowSeconds / 3600 : null
    windows.push({
      id,
      label,
      shortLabel,
      usedPercent,
      remainingPercent: usedPercent === null ? null : clampPercent(100 - usedPercent),
      resetAtMs,
      periodHours,
      windowSeconds,
    })
  }

  const mainRL = usage.rate_limit ?? usage.rateLimit ?? null
  const mainSplit = splitRateLimitWindows(mainRL)
  const mainObj = isPlainObject(mainRL) ? mainRL : null
  const mainReached = mainObj?.limit_reached ?? mainObj?.limitReached
  const mainAllowed = mainObj?.allowed
  pushWindow("five-hour", "5-hour session", "5h", mainSplit.fiveHourWindow, mainReached, mainAllowed)
  if (mainSplit.weeklyWindow) {
    const monthly = isMonthlySecs(windowSecs(mainSplit.weeklyWindow))
    pushWindow(
      monthly ? "monthly" : "weekly",
      monthly ? "Monthly limit" : "Weekly limit",
      monthly ? "30d" : "7d",
      mainSplit.weeklyWindow,
      mainReached,
      mainAllowed,
    )
  }

  const reviewRL = usage.code_review_rate_limit ?? usage.codeReviewRateLimit ?? null
  if (isPlainObject(reviewRL)) {
    const revSplit = splitRateLimitWindows(reviewRL)
    const revReached = reviewRL.limit_reached ?? reviewRL.limitReached
    const revAllowed = reviewRL.allowed
    pushWindow("code-review-five-hour", "Code review 5h", "Review 5h", revSplit.fiveHourWindow, revReached, revAllowed)
    if (revSplit.weeklyWindow) {
      const monthly = isMonthlySecs(windowSecs(revSplit.weeklyWindow))
      pushWindow(
        monthly ? "code-review-monthly" : "code-review-weekly",
        monthly ? "Code review 30d" : "Code review 7d",
        monthly ? "Review 30d" : "Review 7d",
        revSplit.weeklyWindow,
        revReached,
        revAllowed,
      )
    }
  }

  const additional = usage.additional_rate_limits ?? usage.additionalRateLimits ?? []
  if (Array.isArray(additional)) {
    additional.forEach((entry, idx) => {
      if (!isPlainObject(entry)) return
      const rl = entry.rate_limit ?? entry.rateLimit ?? null
      if (!isPlainObject(rl)) return
      const name = asTrimmedString(entry.limit_name ?? entry.limitName) ||
        asTrimmedString(entry.metered_feature ?? entry.meteredFeature) ||
        `Additional ${idx + 1}`
      const slug = slugify(name, `additional-${idx + 1}`)
      const split = splitRateLimitWindows(rl)
      const reached = rl.limit_reached ?? rl.limitReached
      const allowed = rl.allowed
      pushWindow(`${slug}-five-hour-${idx}`, `${name} 5h`, `${name} 5h`, split.fiveHourWindow, reached, allowed)
      if (split.weeklyWindow) {
        const monthly = isMonthlySecs(windowSecs(split.weeklyWindow))
        pushWindow(
          `${slug}${monthly ? "-monthly-" : "-weekly-"}${idx}`,
          `${name}${monthly ? " 30d" : " 7d"}`,
          `${name}${monthly ? " 30d" : " 7d"}`,
          split.weeklyWindow,
          reached,
          allowed,
        )
      }
    })
  }

  const creditsObj = isPlainObject(usage.credits) ? usage.credits : null
  const rawBal = creditsObj?.balance
  const balStr = typeof rawBal === "number" ? String(rawBal) : (typeof rawBal === "string" ? rawBal.trim() : null)
  const creditBalance = balStr && /^\d+(?:\.\d+)?$/.test(balStr) && Number.isFinite(Number(balStr)) ? balStr : null
  const creditsUnlimited = creditsObj?.unlimited === true

  const usageCredits = parseCodexResetCredits(usage.rate_limit_reset_credits ?? usage.rateLimitResetCredits ?? null)
  const detailCredits = resetCreditsRaw != null
    ? parseCodexResetCredits(resetCreditsRaw)
    : { availableCount: null, applicableAvailableCount: null, credits: [] as QuotaResetCredit[], invalidPayload: false }

  const resetCredits = detailCredits.credits
  const availableCount = detailCredits.availableCount ??
    (resetCredits.length > 0 ? resetCredits.length : null) ??
    usageCredits.availableCount

  const planType = asTrimmedString(usage.plan_type ?? usage.planType) || extractCodexPlanFallback(account?.raw)
  const plan = formatCodexPlan(planType)
  const subscriptionActiveUntilMs =
    parseCodexSubscriptionUntil(subsRaw) ??
    extractCodexSubscriptionUntilFallback(account?.raw)

  const fiveHour = windows.find(w => w.id === "five-hour") ?? null
  const weekly = windows.find(w => w.id === "weekly" || w.id === "monthly") ?? null
  const subWindows = windows.filter(w => w !== fiveHour && w !== weekly)

  return {
    provider: "codex",
    planType,
    planLabel: plan?.label ?? null,
    planTier: plan?.tier ?? "standard",
    subscriptionActiveUntilMs,
    creditBalance,
    creditsUnlimited,
    resetCreditsAvailableCount: availableCount,
    resetCredits,
    fiveHour,
    weekly,
    windows,
    subWindows,
  }
}

export type AntigravityTierInfo = {
  planLabel: string | null
  planTier: QuotaPlanTier
  tierId: string | null
  tierName: string | null
  cloudaicompanionProject: string | null
}

export function parseAntigravityTier(loadCodeAssistRaw: unknown): AntigravityTierInfo | null {
  const obj = parseJsonSafe(loadCodeAssistRaw)
  if (!isPlainObject(obj)) return null
  const curCand = obj.currentTier ?? obj.current_tier
  const paidCand = obj.paidTier ?? obj.paid_tier
  const cur = isPlainObject(curCand) ? curCand : null
  const paid = isPlainObject(paidCand) ? paidCand : null
  const chosen = paid?.id ? paid : cur
  const tierId = asTrimmedString(chosen?.id)
  const tierName = asTrimmedString(chosen?.name)
  const projectFromAssist = asTrimmedString(obj.cloudaicompanionProject ?? obj.cloudaicompanion_project)
  const map: Record<string, { label: string; tier: QuotaPlanTier }> = {
    "free-tier": { label: "Free", tier: "standard" },
    "g1-pro-tier": { label: "Pro", tier: "standard" },
    "g1-ultra-lite-tier": { label: "Ultra Lite", tier: "premium" },
    "g1-ultra-tier": { label: "Ultra", tier: "flagship" },
  }
  const mapped = tierId && map[tierId] ? map[tierId] : null
  return {
    planLabel: mapped?.label || tierName || tierId || null,
    planTier: mapped?.tier || "standard",
    tierId,
    tierName,
    cloudaicompanionProject: projectFromAssist,
  }
}

function antigravityWindowHours(windowName: string | null): number | null {
  switch (String(windowName || "").trim().toLowerCase()) {
    case "5h":
    case "five-hour":
    case "five_hour":
      return 5
    case "daily":
    case "day":
    case "24h":
    case "1d":
      return 24
    case "weekly":
    case "week":
    case "7d":
      return 168
    default:
      return null
  }
}

function antigravityWindowOrder(windowName: string | null): number {
  const w = String(windowName || "").trim().toLowerCase()
  if (w === "5h" || w === "five-hour" || w === "five_hour") return 0
  if (w === "daily" || w === "day" || w === "24h" || w === "1d") return 1
  if (w === "weekly" || w === "week" || w === "7d") return 2
  return 99
}

export function cleanGoogleVerifyUrl(candidate: unknown): string | undefined {
  const s = asTrimmedString(candidate)
  if (!s) return undefined
  try {
    const parsed = new URL(s)
    if (parsed.protocol === "https:" && parsed.host === "accounts.google.com" && !parsed.username && !parsed.password) {
      return parsed.href
    }
  } catch {}
  return undefined
}

export function detectGoogleValidationUrl(statusCode: number, bodyRaw: unknown): string | null {
  if (statusCode !== 403) return null
  const body = parseJsonSafe(bodyRaw)
  if (!isPlainObject(body) || !isPlainObject(body.error)) return null
  const details = Array.isArray(body.error.details) ? body.error.details : []
  for (const d of details) {
    if (!isPlainObject(d)) continue
    const meta = isPlainObject(d.metadata) ? d.metadata : null
    const clean = cleanGoogleVerifyUrl(meta?.validation_url ?? meta?.validationUrl)
    if (clean) return clean
  }
  return null
}

export function isAntigravityGeminiGroup(grp: { label?: string | null; buckets?: readonly { id?: string | null }[] } | null | undefined): boolean {
  if (!grp) return false
  const buckets = Array.isArray(grp.buckets) ? grp.buckets : []
  const hasGeminiBucket = buckets.some(b => String(b?.id || "").trim().toLowerCase().startsWith("gemini-"))
  if (hasGeminiBucket) return true
  const hasThirdPartyBucket = buckets.some(b => /^(3p|claude|gpt|openai|anthropic)[-_]/i.test(String(b?.id || "").trim()))
  if (hasThirdPartyBucket) return false
  const label = String(grp.label || "").trim().toLowerCase()
  if (!label || /\b(claude|gpt|3p)\b/.test(label)) return false
  return /\bgemini\b/.test(label)
}

export function parseAntigravityGroups(summaryRaw: unknown): QuotaAntigravityGroup[] {
  let obj = parseJsonSafe(summaryRaw)
  if (!isPlainObject(obj)) return []
  if (!("groups" in obj) && obj.body) {
    obj = parseJsonSafe(obj.body)
  }
  if (!isPlainObject(obj) || !Array.isArray(obj.groups)) return []

  const groups: QuotaAntigravityGroup[] = []
  obj.groups.forEach((grp, gIdx) => {
    if (!isPlainObject(grp)) return
    const label = asTrimmedString(grp.displayName ?? grp.display_name) || `Quota Group ${gIdx + 1}`
    const id = slugify(label, `quota-group-${gIdx + 1}`)
    const buckets: QuotaAntigravityBucket[] = []
    if (Array.isArray(grp.buckets)) {
      grp.buckets.forEach((b, bIdx) => {
        if (!isPlainObject(b)) return
        const frac = asFraction(b.remainingFraction ?? b.remaining_fraction)
        if (frac === null) return
        const window = asTrimmedString(b.window) || null
        const bucketId = asTrimmedString(b.bucketId ?? b.bucket_id) || `${id}-${window || "bucket"}-${bIdx + 1}`
        const bLabel = asTrimmedString(b.displayName ?? b.display_name) || asTrimmedString(b.description) || window || bucketId
        const resetTime = asTrimmedString(b.resetTime ?? b.reset_time) || null
        const clamped = Math.min(1, Math.max(0, frac))
        const remainingPercent = Math.round(clamped * 100)
        const periodHours = antigravityWindowHours(window)
        buckets.push({
          id: bucketId,
          label: bLabel,
          window,
          remainingFraction: clamped,
          remainingPercent,
          usedPercent: clampPercent(100 - remainingPercent),
          resetTime,
          resetAtMs: parseTimestampMs([resetTime]),
          periodHours,
          windowSeconds: periodHours !== null ? Math.round(periodHours * 3600) : null,
          description: asTrimmedString(b.description),
        })
      })
    }
    buckets.sort((a, b) => {
      const diff = antigravityWindowOrder(a.window) - antigravityWindowOrder(b.window)
      return diff !== 0 ? diff : a.label.localeCompare(b.label)
    })
    if (buckets.length === 0) return
    const parsedGroup: QuotaAntigravityGroup = {
      id,
      label,
      description: asTrimmedString(grp.description),
      buckets,
    }
    if (isAntigravityGeminiGroup(parsedGroup)) groups.push(parsedGroup)
  })
  return groups
}

export function mergeAntigravityGroups(
  existingMap: Map<string, QuotaAntigravityGroup>,
  newGroups: readonly QuotaAntigravityGroup[],
): Map<string, QuotaAntigravityGroup> {
  for (const grp of newGroups) {
    const current = existingMap.get(grp.id)
    if (!current) {
      existingMap.set(grp.id, {
        id: grp.id,
        label: grp.label,
        description: grp.description,
        buckets: grp.buckets.slice(),
      })
      continue
    }
    const seen = new Set(current.buckets.map(b => b.id))
    for (const b of grp.buckets) {
      if (!seen.has(b.id)) {
        current.buckets.push(b)
        seen.add(b.id)
      }
    }
    current.buckets.sort((a, b) => {
      const diff = antigravityWindowOrder(a.window) - antigravityWindowOrder(b.window)
      return diff !== 0 ? diff : a.label.localeCompare(b.label)
    })
  }
  return existingMap
}

/** Never includes projectId in returned QuotaData. */
export function buildAntigravityQuotaState(
  groups: readonly QuotaAntigravityGroup[],
  tierInfo?: AntigravityTierInfo | null,
): QuotaData {
  const geminiGroups: QuotaAntigravityGroup[] = groups.filter(isAntigravityGeminiGroup)
  type TaggedBucket = QuotaAntigravityBucket & { groupLabel: string }
  const allBuckets: TaggedBucket[] = geminiGroups.flatMap(g => g.buckets.map(b => ({ ...b, groupLabel: g.label })))
  const fiveHourBuckets = allBuckets.filter(b => b.periodHours === 5)
  const weeklyBuckets = allBuckets.filter(b => b.periodHours === 168)

  function pickTightest(list: readonly TaggedBucket[]): TaggedBucket | null {
    if (!list.length) return null
    return list.reduce((best, cur) => {
      if (cur.remainingPercent !== best.remainingPercent) {
        return cur.remainingPercent < best.remainingPercent ? cur : best
      }
      if (cur.resetAtMs !== null && (best.resetAtMs === null || cur.resetAtMs < best.resetAtMs)) {
        return cur
      }
      return best
    })
  }

  const worst5h = pickTightest(fiveHourBuckets)
  const worst7d = pickTightest(weeklyBuckets)
  const fallbackWorst = !worst5h && !worst7d ? pickTightest(allBuckets) : null
  const weeklySource = worst7d || fallbackWorst
  const weeklyHours = weeklySource ? (weeklySource.periodHours || 168) : null

  return {
    provider: "antigravity",
    planLabel: tierInfo?.planLabel ?? null,
    planTier: tierInfo?.planTier ?? "standard",
    groups: geminiGroups,
    fiveHour: worst5h
      ? {
          id: worst5h.id,
          label: `${worst5h.groupLabel} · ${worst5h.label}`,
          remainingPercent: worst5h.remainingPercent,
          usedPercent: clampPercent(100 - worst5h.remainingPercent),
          resetAtMs: worst5h.resetAtMs,
          periodHours: 5,
          windowSeconds: 18000,
        }
      : null,
    weekly: weeklySource && weeklyHours !== null
      ? {
          id: weeklySource.id,
          label: `${weeklySource.groupLabel} · ${weeklySource.label}`,
          remainingPercent: weeklySource.remainingPercent,
          usedPercent: clampPercent(100 - weeklySource.remainingPercent),
          resetAtMs: weeklySource.resetAtMs,
          periodHours: weeklyHours,
          windowSeconds: weeklySource.windowSeconds || Math.round(weeklyHours * 3600),
        }
      : null,
  }
}

function parseXaiPeriodType(currentPeriod: unknown): "weekly" | "monthly" | "daily" | "unknown" {
  if (!isPlainObject(currentPeriod)) return "unknown"
  const raw = String(currentPeriod.type ?? currentPeriod.periodType ?? currentPeriod.period_type ?? "").trim().toLowerCase()
  if (raw.includes("week")) return "weekly"
  if (raw.includes("month")) return "monthly"
  if (raw.includes("day") || raw.includes("daily")) return "daily"
  return "unknown"
}

export function parseXaiBillingConfig(rawBody: unknown): QuotaXaiBilling | null {
  const root = parseJsonSafe(rawBody)
  const cfg = isPlainObject(root) && isPlainObject(root.config)
    ? root.config
    : (isPlainObject(root) ? root : null)
  if (!cfg) return null

  const currentPeriodCand = cfg.currentPeriod ?? cfg.current_period
  const currentPeriod = isPlainObject(currentPeriodCand) ? currentPeriodCand : null
  const rawPeriodType = parseXaiPeriodType(currentPeriod)
  const creditUsagePercent = asNumber(cfg.creditUsagePercent ?? cfg.credit_usage_percent)
  const periodStart = asTrimmedString(currentPeriod?.start ?? cfg.billingPeriodStart ?? cfg.billing_period_start)
  const periodEnd = asTrimmedString(currentPeriod?.end ?? cfg.billingPeriodEnd ?? cfg.billing_period_end)

  const rawProd = cfg.productUsage ?? cfg.product_usage
  const productUsage: QuotaXaiProductUsage[] = []
  if (Array.isArray(rawProd)) {
    rawProd.forEach((item, idx) => {
      if (!isPlainObject(item)) return
      const pct = asNumber(item.usagePercent ?? item.usage_percent ?? item.percent)
      if (pct === null) return
      productUsage.push({
        product: asTrimmedString(item.product ?? item.name) || `Product ${idx + 1}`,
        usagePercent: pct,
      })
    })
  }

  const monthlyLimitCents = parseCentsValue(cfg.monthlyLimit ?? cfg.monthly_limit)
  const usedCents = parseCentsValue(cfg.used)
  const onDemandCapCents = parseCentsValue(cfg.onDemandCap ?? cfg.on_demand_cap)
  const onDemandUsedRaw = parseCentsValue(cfg.onDemandUsed ?? cfg.on_demand_used)
  const prepaidBalanceCents = parseCentsValue(cfg.prepaidBalance ?? cfg.prepaid_balance)
  const billingPeriodStart = asTrimmedString(cfg.billingPeriodStart ?? cfg.billing_period_start)
  const billingPeriodEnd = asTrimmedString(cfg.billingPeriodEnd ?? cfg.billing_period_end)

  const includedUsedCents = usedCents === null
    ? null
    : (monthlyLimitCents !== null && monthlyLimitCents > 0 ? Math.min(usedCents, monthlyLimitCents) : usedCents)
  const overflowCents = usedCents !== null && monthlyLimitCents !== null ? Math.max(0, usedCents - monthlyLimitCents) : null
  const onDemandUsedCents = onDemandUsedRaw ?? overflowCents

  const monthlyUsedPercent = monthlyLimitCents !== null && monthlyLimitCents > 0 && includedUsedCents !== null
    ? (includedUsedCents / monthlyLimitCents) * 100
    : null
  const onDemandUsedPercent = onDemandCapCents !== null && onDemandCapCents > 0 && onDemandUsedCents !== null
    ? (onDemandUsedCents / onDemandCapCents) * 100
    : null

  const hasWeeklyCredits = creditUsagePercent !== null || rawPeriodType === "weekly" || productUsage.length > 0
  const hasMonthlyBilling = monthlyLimitCents !== null || usedCents !== null || (!hasWeeklyCredits && (onDemandCapCents !== null || Boolean(billingPeriodEnd)))
  if (!hasWeeklyCredits && !hasMonthlyBilling) return null

  const periodType = hasWeeklyCredits ? (rawPeriodType === "unknown" ? "weekly" : rawPeriodType) : "monthly"
  const activeStart = hasWeeklyCredits ? periodStart : billingPeriodStart
  const activeEnd = hasWeeklyCredits ? periodEnd : billingPeriodEnd
  const startMs = parseTimestampMs([activeStart])
  const resetAtMs = parseTimestampMs([activeEnd])
  const windowSeconds = resetAtMs !== null && startMs !== null && resetAtMs > startMs
    ? Math.round((resetAtMs - startMs) / 1000)
    : (periodType === "weekly" ? 604800 : (periodType === "daily" ? 86400 : (periodType === "monthly" ? 2592000 : null)))
  const periodHours = windowSeconds !== null ? windowSeconds / 3600 : null

  return {
    mode: "billing",
    source: "cli-chat-proxy",
    periodType,
    usagePercent: hasWeeklyCredits ? creditUsagePercent : monthlyUsedPercent,
    periodStart: activeStart,
    periodEnd: activeEnd,
    resetAtMs,
    periodHours,
    windowSeconds,
    productUsage,
    monthlyLimitCents,
    usedCents,
    includedUsedCents,
    onDemandCapCents,
    onDemandUsedCents,
    onDemandUsedPercent,
    prepaidBalanceCents,
    billingPeriodStart: hasMonthlyBilling ? billingPeriodStart : null,
    billingPeriodEnd: hasMonthlyBilling ? billingPeriodEnd : null,
    monthlyUsedPercent,
  }
}

export function mergeXaiBilling(
  creditsInfo: QuotaXaiBilling | null,
  monthlyInfo: QuotaXaiBilling | null,
  userRaw?: unknown,
  settingsRaw?: unknown,
): QuotaData | null {
  let base: QuotaXaiBilling | null = null
  if (creditsInfo && monthlyInfo) {
    const primary = creditsInfo.periodType !== "unknown" ? creditsInfo : monthlyInfo
    const startMs = parseTimestampMs([primary.periodStart])
    const resetAtMs = parseTimestampMs([primary.periodEnd])
    const mergedWindowSecs = resetAtMs !== null && startMs !== null && resetAtMs > startMs
      ? Math.round((resetAtMs - startMs) / 1000)
      : (primary.windowSeconds || (primary.periodType === "weekly" ? 604800 : (primary.periodType === "daily" ? 86400 : (primary.periodHours ? Math.round(primary.periodHours * 3600) : null))))
    base = {
      mode: "billing",
      source: "cli-chat-proxy",
      periodType: primary.periodType,
      usagePercent: primary.usagePercent,
      periodStart: primary.periodStart,
      periodEnd: primary.periodEnd,
      resetAtMs,
      periodHours: mergedWindowSecs !== null ? mergedWindowSecs / 3600 : null,
      windowSeconds: mergedWindowSecs,
      productUsage: creditsInfo.productUsage.length > 0 ? creditsInfo.productUsage : monthlyInfo.productUsage,
      monthlyLimitCents: creditsInfo.monthlyLimitCents ?? monthlyInfo.monthlyLimitCents,
      usedCents: creditsInfo.usedCents ?? monthlyInfo.usedCents,
      includedUsedCents: creditsInfo.includedUsedCents ?? monthlyInfo.includedUsedCents,
      onDemandCapCents: creditsInfo.onDemandCapCents ?? monthlyInfo.onDemandCapCents,
      onDemandUsedCents: creditsInfo.onDemandUsedCents ?? monthlyInfo.onDemandUsedCents,
      onDemandUsedPercent: creditsInfo.onDemandUsedPercent ?? monthlyInfo.onDemandUsedPercent,
      prepaidBalanceCents: creditsInfo.prepaidBalanceCents ?? monthlyInfo.prepaidBalanceCents,
      billingPeriodStart: creditsInfo.billingPeriodStart ?? monthlyInfo.billingPeriodStart,
      billingPeriodEnd: creditsInfo.billingPeriodEnd ?? monthlyInfo.billingPeriodEnd,
      monthlyUsedPercent: creditsInfo.monthlyUsedPercent ?? monthlyInfo.monthlyUsedPercent,
    }
  } else {
    base = creditsInfo || monthlyInfo
  }
  if (!base) return null

  const userObj = parseJsonSafe(userRaw)
  const settingsObj = parseJsonSafe(settingsRaw)
  const subTier = isPlainObject(userObj) ? asTrimmedString(userObj.subscriptionTier ?? userObj.subscription_tier) : null
  const displayTier = isPlainObject(settingsObj) ? asTrimmedString(settingsObj.subscription_tier_display ?? settingsObj.subscriptionTierDisplay) : null
  let planLabel = displayTier || subTier
  let planTier: QuotaPlanTier = "standard"

  if (planLabel) {
    const normalized = `${displayTier ?? ""} ${subTier ?? ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "")
    if (normalized.includes("heavy")) planTier = "flagship"
    else if (normalized.includes("supergrok") || normalized.includes("premium")) planTier = "premium"
  } else if (base.monthlyLimitCents === 150000) {
    planLabel = "SuperGrok Heavy"
    planTier = "flagship"
  } else if (base.monthlyLimitCents === 15000) {
    planLabel = "SuperGrok"
    planTier = "premium"
  }

  const usedPercent = typeof base.usagePercent === "number" ? clampPercent(base.usagePercent) : null
  const remainingPercent = usedPercent === null ? null : clampPercent(100 - usedPercent)
  const monthlyRemaining = typeof base.monthlyUsedPercent === "number"
    ? clampPercent(100 - clampPercent(base.monthlyUsedPercent))
    : null

  const weeklyPeriodHours = base.periodHours || (base.periodType === "weekly" ? 168 : (base.periodType === "daily" ? 24 : null))
  const weeklyWindowSecs = base.windowSeconds || (weeklyPeriodHours !== null ? Math.round(weeklyPeriodHours * 3600) : null)

  return {
    provider: "xai",
    planLabel: planLabel || null,
    planTier,
    billing: base,
    fiveHour: null,
    weekly: base.periodType === "weekly" || remainingPercent !== null
      ? {
          id: base.periodType === "weekly" ? "xai-weekly" : (base.periodType === "daily" ? "xai-daily" : "xai-monthly"),
          label: base.periodType === "weekly" ? "Weekly credits" : (base.periodType === "daily" ? "Daily credits" : "Monthly budget"),
          usedPercent,
          remainingPercent,
          resetAtMs: base.resetAtMs,
          periodHours: weeklyPeriodHours,
          windowSeconds: weeklyWindowSecs,
        }
      : null,
    monthlyRemaining,
  }
}

/** Paid API fallback: omits xAI user_id and team_id so account ids never leave the server. */
export function parseXaiPaidFallback(_meRaw?: unknown): QuotaData {
  return {
    provider: "xai",
    planLabel: "Paid API",
    planTier: "premium",
    billing: {
      mode: "paid-health",
      source: "api.x.ai",
      periodType: "unknown",
      usagePercent: null,
      resetAtMs: null,
      periodHours: null,
      productUsage: [],
    },
    fiveHour: null,
    weekly: null,
  }
}

// --- Z.AI GLM Coding Plan ---

function zaiWindowKind(item: Record<string, unknown>): "session" | "weekly" | "mcp" | null {
  const type = String(item.type || "").trim().toUpperCase()
  const unit = asNumber(item.unit)
  const number = asNumber(item.number)
  const details = Array.isArray(item.usageDetails) ? item.usageDetails : []
  if (type === "TIME_LIMIT") {
    if (details.length > 0 || unit === 5) return "mcp"
    if (unit === 3 || number === 5) return "session"
    return "mcp"
  }
  if (type !== "TOKENS_LIMIT" && type !== "CREDIT_LIMIT") return null
  if (unit === 6) return "weekly"
  if (unit === 3) return "session"
  if (number === 1) return "weekly"
  return null
}

function zaiUsedPercent(item: Record<string, unknown>): number | null {
  const pct = asNumber(item.percentage)
  if (pct !== null) return clampPercent(pct)
  const cap = asNumber(item.usage)
  const used = asNumber(item.currentValue)
  if (cap !== null && cap > 0 && used !== null) return clampPercent((used / cap) * 100)
  const remaining = asNumber(item.remaining)
  if (cap !== null && cap > 0 && remaining !== null) return clampPercent(((cap - remaining) / cap) * 100)
  return null
}

function zaiLimitToWindow(item: Record<string, unknown>, kind: "session" | "weekly" | "mcp"): QuotaWindow | null {
  const usedPercent = zaiUsedPercent(item)
  if (usedPercent === null) return null
  const type = String(item.type || "").trim().toUpperCase()
  const hasAbsolute = asNumber(item.currentValue) !== null && asNumber(item.usage) !== null
  const periodHours = kind === "session" ? 5 : (kind === "weekly" ? 168 : null)
  const details: QuotaZaiDetail[] = []
  if (Array.isArray(item.usageDetails)) {
    for (const entry of item.usageDetails) {
      if (!isPlainObject(entry)) continue
      const code = asTrimmedString(entry.modelCode)
      const usage = asNumber(entry.usage)
      if (code && usage !== null) details.push({ modelCode: code, usage })
    }
  }
  let unitLabel: string | null = null
  if (kind === "mcp") unitLabel = "calls"
  else if (hasAbsolute && type === "CREDIT_LIMIT") unitLabel = "credits"
  else if (hasAbsolute && type === "TOKENS_LIMIT") unitLabel = "tokens"
  const label = kind === "session"
    ? (type === "CREDIT_LIMIT" ? "5-hour credits" : "5-hour session")
    : (kind === "weekly" ? (type === "CREDIT_LIMIT" ? "Weekly credits" : "Weekly") : "MCP tools")
  return {
    id: kind === "session" ? "five-hour" : (kind === "weekly" ? "seven-day" : "mcp-month"),
    label,
    shortLabel: kind === "session" ? "5h" : (kind === "weekly" ? "7d" : "MCP"),
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    resetAtMs: parseEpochMs(item.nextResetTime),
    periodHours,
    windowSeconds: periodHours ? periodHours * 3600 : null,
    used: hasAbsolute ? asNumber(item.currentValue) : null,
    limit: hasAbsolute ? asNumber(item.usage) : null,
    remaining: asNumber(item.remaining),
    unitLabel,
    details,
  }
}

function pickZaiWindow(list: readonly QuotaWindow[]): QuotaWindow | null {
  return list.find(win => typeof win.resetAtMs === "number") ?? list[0] ?? null
}

function zaiPlan(level: unknown, plan: Record<string, unknown> | null): { label: string | null; tier: QuotaPlanTier } {
  const name = asTrimmedString(plan?.name)
  const lvl = asTrimmedString(level) || ""
  const blob = `${name || ""} ${lvl}`.toLowerCase()
  let tier: QuotaPlanTier = "standard"
  if (blob.includes("max")) tier = "flagship"
  else if (blob.includes("pro") || blob.includes("premium")) tier = "premium"
  const label = name || (lvl ? (lvl.charAt(0).toUpperCase() + lvl.slice(1).toLowerCase()) : null)
  return { label, tier }
}

export function parseZaiQuota(raw: unknown): QuotaData {
  const root = parseJsonSafe(raw)
  if (!isPlainObject(root)) throw new Error("Empty or invalid Z.AI quota payload")
  const quota = isPlainObject(root.quota) ? root.quota : root
  const limits = Array.isArray(quota.limits) ? quota.limits : []
  const sessions: QuotaWindow[] = []
  const weeklies: QuotaWindow[] = []
  const mcps: QuotaWindow[] = []
  for (const item of limits) {
    if (!isPlainObject(item)) continue
    const kind = zaiWindowKind(item)
    const win = kind ? zaiLimitToWindow(item, kind) : null
    if (!win) continue
    if (kind === "session") sessions.push(win)
    else if (kind === "weekly") weeklies.push(win)
    else mcps.push(win)
  }
  const fiveHour = pickZaiWindow(sessions)
  const weekly = pickZaiWindow(weeklies)
  const mcp = pickZaiWindow(mcps)
  if (!fiveHour && !weekly && !mcp) {
    throw new Error("Z.AI quota payload contained no recognized limits")
  }
  const plan = isPlainObject(root.plan) ? root.plan : null
  const planInfo = zaiPlan(quota.level, plan)
  return {
    provider: "zai",
    planLabel: planInfo.label,
    planTier: planInfo.tier,
    level: asTrimmedString(quota.level),
    fiveHour,
    weekly,
    mcp,
    windows: [fiveHour, weekly].filter((w): w is QuotaWindow => w !== null),
    subWindows: mcp ? [mcp] : [],
    renewsAt: asTrimmedString(plan?.renewsAt),
    billingCycle: asTrimmedString(plan?.cycle),
  }
}
