/**
 * Server-side Quota gateway client, owner-only HTTP routes, cache and persistence.
 * Credentials and session cookies never leave the server; responses and disk cache hold only cleaned data.
 */
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { session, tooMany } from "./auth.ts"
import {
  PROVIDER_ORDER,
  type QuotaAccount,
  type QuotaData,
  type QuotaProvider,
  type QuotaView,
} from "./quota-math.ts"
import { isMember } from "./member.ts"
import { memberQuota } from "./quota-member.ts"
import {
  buildAntigravityQuotaState,
  buildAntigravityRequests,
  buildClaudeRequests,
  buildCodexRequests,
  buildXaiRequests,
  cleanGoogleVerifyUrl,
  cleanText,
  detectGoogleValidationUrl,
  isPlainObject,
  mergeAntigravityGroups,
  mergeXaiBilling,
  normalizeAuthFiles,
  parseAntigravityGroups,
  parseAntigravityTier,
  parseClaudeQuota,
  parseCodexQuota,
  parseJsonSafe,
  parseXaiBillingConfig,
  parseXaiPaidFallback,
  parseZaiQuota,
  type ApiCallRequest,
  type RawQuotaAccount,
} from "./quota-parse.ts"
import { home } from "./store.ts"

const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024
const MAX_BODY_BYTES = 16_384
const DEFAULT_STALE_MS = 60_000
const LOGIN_PATH = `${home}/quota-login.json`
const LAST_PATH = `${home}/quota-last.json`
const PROVIDER_SET = new Set<string>(PROVIDER_ORDER)

type SavedLogin = { user: string; password: string }

class GatewayError extends Error {
  readonly kind: "timeout" | "auth_refused" | "rate_limited" | "unreachable" | "too_large"
  readonly status?: number
  constructor(
    kind: "timeout" | "auth_refused" | "rate_limited" | "unreachable" | "too_large",
    message: string,
    status?: number,
  ) {
    super(message)
    this.kind = kind
    this.status = status
  }
}

class UpstreamError extends Error {
  readonly status: number
  readonly verifyUrl?: string
  constructor(status: number, verifyUrl?: string) {
    super(`upstream ${status}`)
    this.status = status
    this.verifyUrl = verifyUrl
  }
}

function gatewayBase(): URL {
  const raw = (process.env.QUOTA_URL ?? "https://quota.mariogk.com").trim()
  const u = new URL(raw)
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("QUOTA_URL must be http or https.")
  }
  return u
}

function timeoutMs(defaultMs: number): number {
  const override = Number(process.env.QUOTA_TIMEOUT_MS ?? 0)
  return Number.isFinite(override) && override > 0 ? Math.min(defaultMs, override) : defaultMs
}

function staleMs(): number {
  const override = Number(process.env.QUOTA_STALE_MS ?? 0)
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_STALE_MS
}

// --- Atomic 0600 file helpers ---

function writePrivateAtomic(path: string, data: string) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

function removeIfExists(path: string) {
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {}
}

function readSavedLogin(): SavedLogin | undefined {
  try {
    if (!existsSync(LOGIN_PATH)) return undefined
    const parsed = JSON.parse(readFileSync(LOGIN_PATH, "utf8")) as unknown
    if (!isPlainObject(parsed)) return undefined
    if (typeof parsed.user !== "string" || typeof parsed.password !== "string") return undefined
    if (!parsed.user || !parsed.password) return undefined
    return { user: parsed.user, password: parsed.password }
  } catch {
    return undefined
  }
}

function sanitizeStoredAccount(raw: unknown): QuotaAccount | undefined {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.key !== "string" || !/^[0-9a-f]{16,64}$/.test(raw.key)) return undefined
  if (typeof raw.provider !== "string" || !PROVIDER_SET.has(raw.provider)) return undefined
  if (typeof raw.name !== "string" || !raw.name) return undefined
  const planTier = raw.planTier === "flagship" || raw.planTier === "premium" || raw.planTier === "standard"
    ? raw.planTier
    : undefined
  const verifyUrl = cleanGoogleVerifyUrl(raw.verifyUrl)
  const out: QuotaAccount = {
    key: raw.key,
    provider: raw.provider as QuotaProvider,
    name: cleanText(raw.name, 160) ?? "Account",
    disabled: raw.disabled === true,
    status: typeof raw.status === "string" && raw.status ? raw.status.slice(0, 40) : (raw.disabled === true ? "disabled" : "active"),
  }
  if (typeof raw.plan === "string" && raw.plan) out.plan = cleanText(raw.plan, 80)
  if (planTier) out.planTier = planTier
  if (typeof raw.statusMessage === "string" && raw.statusMessage) {
    const clean = cleanText(raw.statusMessage, 200)
    if (clean) out.statusMessage = clean
  }
  if (raw.needsSignIn === true) out.needsSignIn = true
  if (typeof raw.at === "number" && Number.isFinite(raw.at)) out.at = raw.at
  if (typeof raw.why === "string" && raw.why) out.why = cleanText(raw.why, 200)
  if (verifyUrl) out.verifyUrl = verifyUrl
  if (typeof raw.lastRefreshMs === "number" && Number.isFinite(raw.lastRefreshMs)) out.lastRefreshMs = raw.lastRefreshMs
  if (typeof raw.tokenExpiresMs === "number" && Number.isFinite(raw.tokenExpiresMs)) out.tokenExpiresMs = raw.tokenExpiresMs
  if (isPlainObject(raw.data) && raw.data.provider === out.provider) {
    out.data = raw.data as unknown as QuotaData
  }
  return out
}

function readLastView(connected: boolean): QuotaView {
  const empty: QuotaView = { connected, reading: false, accounts: [] }
  try {
    if (!existsSync(LAST_PATH)) return empty
    const parsed = JSON.parse(readFileSync(LAST_PATH, "utf8")) as unknown
    if (!isPlainObject(parsed)) return empty
    const accounts = Array.isArray(parsed.accounts)
      ? parsed.accounts.map(sanitizeStoredAccount).filter((a): a is QuotaAccount => a !== undefined)
      : []
    const view: QuotaView = { connected, reading: false, accounts }
    if (typeof parsed.tried === "number" && Number.isFinite(parsed.tried)) view.tried = parsed.tried
    if (typeof parsed.at === "number" && Number.isFinite(parsed.at)) view.at = parsed.at
    if (typeof parsed.why === "string" && parsed.why) view.why = cleanText(parsed.why, 200)
    return view
  } catch {
    return empty
  }
}

// --- In-memory state. The reading by itself is in quota-live.ts ---

let savedLogin: SavedLogin | undefined = readSavedLogin()
let sessionCookie: string | undefined
let loginRejected = false
let generation = 0
let inFlight: Promise<void> | undefined
let reloginPromise: Promise<string> | undefined
let rawAccountsByKey = new Map<string, RawQuotaAccount>()
let view: QuotaView = readLastView(!!savedLogin)

/** Set by quota-live.ts: told on each change, and whether it reads by itself, so that a page that opens causes no reading. */
export const live = { on: false, changed: () => {} }
/** Reads now, or waits for the reading that runs already. */
export const readQuota = () => startRead({})
export const quotaNow = () => cloneView()

function cloneView(): QuotaView {
  const copy: QuotaView = {
    connected: !!savedLogin && !loginRejected,
    reading: view.reading,
    accounts: structuredClone(view.accounts),
  }
  if (view.tried !== undefined) copy.tried = view.tried
  if (view.at !== undefined) copy.at = view.at
  if (view.why !== undefined) copy.why = view.why
  return copy
}

function persistView() {
  const toSave: QuotaView = {
    connected: !!savedLogin && !loginRejected,
    reading: false,
    accounts: view.accounts,
  }
  if (view.tried !== undefined) toSave.tried = view.tried
  if (view.at !== undefined) toSave.at = view.at
  if (view.why !== undefined) toSave.why = view.why
  try {
    writePrivateAtomic(LAST_PATH, JSON.stringify(toSave))
  } catch {}
}

/** Returns the last read QuotaView (or undefined when no numbers have been read yet) for other server modules. */
export function lastQuota(): QuotaView | undefined {
  if (view.at === undefined && !view.accounts.some(a => a.data !== undefined)) return undefined
  return cloneView()
}

// --- Gateway HTTP client (no cross-host redirects, 4 MB cap, original timeouts) ---

async function readBoundedText(res: Response, limit: number): Promise<string> {
  const cl = Number(res.headers.get("content-length") ?? 0)
  if (Number.isFinite(cl) && cl > limit) {
    try { await res.body?.cancel() } catch {}
    throw new GatewayError("too_large", "Quota answer was too large.")
  }
  if (!res.body) return ""
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > limit) {
        try { await reader.cancel() } catch {}
        throw new GatewayError("too_large", "Quota answer was too large.")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

function extractSessionCookie(res: Response): string | undefined {
  const cookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : [])
  for (const line of cookies) {
    const pair = line.split(";")[0]?.trim() ?? ""
    if (pair.startsWith("quota_session=")) {
      const val = pair.slice("quota_session=".length).trim()
      if (val && !/[\r\n]/.test(val)) return `quota_session=${val}`
    }
  }
  return undefined
}

function isTimeoutError(e: unknown): boolean {
  if (!(e instanceof Error)) return false
  return e.name === "TimeoutError" || e.name === "AbortError" || /timed? ?out|abort/i.test(e.message)
}

async function rawGatewayRequest(
  path: string,
  opts: { method?: "GET" | "POST"; body?: unknown; cookie?: string; timeout: number },
): Promise<{ status: number; text: string; json: unknown; res: Response }> {
  const base = gatewayBase()
  const target = new URL(path, `${base.origin}/`)
  if (target.origin !== base.origin) {
    throw new GatewayError("unreachable", "Quota does not answer.")
  }
  const headers: Record<string, string> = { Accept: "application/json" }
  if (opts.cookie) headers.Cookie = opts.cookie
  if (opts.body !== undefined) headers["Content-Type"] = "application/json"

  let res: Response
  try {
    res = await fetch(target.href, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs(opts.timeout)),
    })
  } catch (e) {
    if (isTimeoutError(e)) throw new GatewayError("timeout", "Quota did not answer in time.")
    throw new GatewayError("unreachable", "Quota does not answer.")
  }

  // Never follow redirects to another host (or unexpected redirects).
  if (res.status >= 300 && res.status < 400) {
    try { await res.body?.cancel() } catch {}
    const loc = res.headers.get("location") ?? ""
    try {
      const dest = new URL(loc, target)
      if (dest.origin === base.origin && dest.pathname === "/login") {
        return { status: 401, text: "", json: null, res }
      }
    } catch {}
    throw new GatewayError("unreachable", "Quota does not answer.")
  }

  const text = await readBoundedText(res, MAX_UPSTREAM_BYTES)
  return { status: res.status, text, json: parseJsonSafe(text), res }
}

async function loginToGateway(user: string, password: string): Promise<string> {
  const out = await rawGatewayRequest("/login", {
    method: "POST",
    body: { username: user, password },
    timeout: 12_000,
  })
  if (out.status === 401) {
    throw new GatewayError("auth_refused", "Wrong username or password.", 401)
  }
  if (out.status === 429) {
    throw new GatewayError("rate_limited", "Too many sign-in tries. Wait a few minutes and try again.", 429)
  }
  if (out.status < 200 || out.status >= 300) {
    throw new GatewayError("unreachable", "Quota does not answer.", 502)
  }
  const cookie = extractSessionCookie(out.res)
  if (!cookie) {
    throw new GatewayError("unreachable", "Quota does not answer.", 502)
  }
  return cookie
}

/** Signs in once with saved credentials, coalescing concurrent 401s so we never burn the 10-try limit. */
async function ensureSession(failedCookie?: string): Promise<string> {
  if (!savedLogin || loginRejected) {
    throw new GatewayError("auth_refused", "The saved Quota login was refused. Sign in again.", 401)
  }
  if (sessionCookie && sessionCookie !== failedCookie) return sessionCookie
  if (!reloginPromise) {
    const creds = savedLogin
    const gen = generation
    reloginPromise = (async () => {
      try {
        const cookie = await loginToGateway(creds.user, creds.password)
        if (gen === generation) sessionCookie = cookie
        return cookie
      } catch (e) {
        if (e instanceof GatewayError && (e.kind === "auth_refused" || e.kind === "rate_limited")) {
          if (gen === generation) {
            loginRejected = true
            sessionCookie = undefined
          }
          throw new GatewayError("auth_refused", "The saved Quota login was refused. Sign in again.", e.status)
        }
        throw e
      } finally {
        reloginPromise = undefined
      }
    })()
  }
  return reloginPromise
}

async function gatewayFetch(
  path: string,
  opts: { method?: "GET" | "POST"; body?: unknown; timeout: number },
): Promise<{ status: number; text: string; json: unknown }> {
  const cookie = await ensureSession()
  const first = await rawGatewayRequest(path, { ...opts, cookie })
  if (first.status !== 401) return first
  // Gateway session expired: sign in again once and retry once.
  const fresh = await ensureSession(cookie)
  const second = await rawGatewayRequest(path, { ...opts, cookie: fresh })
  if (second.status === 401) {
    loginRejected = true
    sessionCookie = undefined
    throw new GatewayError("auth_refused", "The saved Quota login was refused. Sign in again.", 401)
  }
  return second
}

// --- Provider probing ---

type ApiCallResult = { statusCode: number; body: unknown; bodyText: string }

async function mgmtApiCall(payload: ApiCallRequest, timeout = 18_000): Promise<ApiCallResult> {
  const res = await gatewayFetch("/v0/management/api-call", {
    method: "POST",
    body: payload,
    timeout,
  })
  if (res.status < 200 || res.status >= 300) {
    throw new UpstreamError(res.status)
  }
  const env = isPlainObject(res.json) ? res.json : {}
  const statusCode = Number(env.status_code ?? 0)
  const bodyText = typeof env.body === "string"
    ? env.body
    : (env.body == null ? "" : JSON.stringify(env.body))
  const body = parseJsonSafe(env.body) ?? env.body
  return { statusCode, body, bodyText }
}

async function fetchAuthFiles(): Promise<RawQuotaAccount[]> {
  const primary = await gatewayFetch("/v0/management/auth-files", { timeout: 12_000 })
  if (primary.status < 200 || primary.status >= 300 || !isPlainObject(primary.json)) {
    throw new GatewayError("unreachable", "Quota does not answer.", primary.status)
  }
  let enrichment: unknown = null
  try {
    const v8 = await gatewayFetch("/v8/management/credentials", { timeout: 8_000 })
    if (v8.status >= 200 && v8.status < 300) enrichment = v8.json
  } catch (e) {
    if (e instanceof GatewayError && e.kind === "auth_refused") throw e
    // Optional v8 metadata enrichment; v0 auth-files alone is sufficient.
  }
  return normalizeAuthFiles(primary.json, enrichment)
}

async function probeClaude(account: RawQuotaAccount): Promise<QuotaData> {
  const reqs = buildClaudeRequests(account)
  const [usageRes, profileRes] = await Promise.allSettled([
    mgmtApiCall(reqs.usage, 18_000),
    mgmtApiCall(reqs.profile, 12_000),
  ])
  if (usageRes.status === "rejected") throw usageRes.reason
  if (profileRes.status === "rejected" && profileRes.reason instanceof GatewayError && profileRes.reason.kind === "auth_refused") {
    throw profileRes.reason
  }
  const u = usageRes.value
  if (u.statusCode < 200 || u.statusCode >= 300) {
    throw new UpstreamError(u.statusCode)
  }
  const profileBody =
    profileRes.status === "fulfilled" &&
    profileRes.value.statusCode >= 200 &&
    profileRes.value.statusCode < 300
      ? (profileRes.value.body ?? profileRes.value.bodyText)
      : null
  return parseClaudeQuota(u.body ?? u.bodyText, profileBody)
}

async function probeCodex(account: RawQuotaAccount): Promise<QuotaData> {
  const reqs = buildCodexRequests(account)
  const [usageRes, subsRes, creditsRes] = await Promise.allSettled([
    mgmtApiCall(reqs.usage, 18_000),
    reqs.subscriptions ? mgmtApiCall(reqs.subscriptions, 10_000) : Promise.resolve(null),
    mgmtApiCall(reqs.resetCredits, 10_000),
  ])
  if (usageRes.status === "rejected") throw usageRes.reason
  for (const r of [subsRes, creditsRes]) {
    if (r.status === "rejected" && r.reason instanceof GatewayError && r.reason.kind === "auth_refused") {
      throw r.reason
    }
  }
  const u = usageRes.value
  if (u.statusCode < 200 || u.statusCode >= 300) {
    throw new UpstreamError(u.statusCode)
  }
  const subsBody =
    subsRes.status === "fulfilled" && subsRes.value &&
    subsRes.value.statusCode >= 200 && subsRes.value.statusCode < 300
      ? (subsRes.value.body ?? subsRes.value.bodyText)
      : null
  const creditsBody =
    creditsRes.status === "fulfilled" && creditsRes.value &&
    creditsRes.value.statusCode >= 200 && creditsRes.value.statusCode < 300
      ? (creditsRes.value.body ?? creditsRes.value.bodyText)
      : null
  return parseCodexQuota(u.body ?? u.bodyText, subsBody, creditsBody, account, Date.now())
}

async function probeAntigravity(account: RawQuotaAccount): Promise<QuotaData> {
  const initialReqs = buildAntigravityRequests(account)
  const tierPromise = mgmtApiCall(initialReqs.loadCodeAssist, 12_000)
    .then(res => (res.statusCode >= 200 && res.statusCode < 300 ? parseAntigravityTier(res.body ?? res.bodyText) : null))
    .catch(e => {
      if (e instanceof GatewayError && e.kind === "auth_refused") throw e
      return null
    })

  let projectId = initialReqs.projectId
  let tierInfo = null
  if (!projectId) {
    tierInfo = await tierPromise
    projectId = tierInfo?.cloudaicompanionProject ?? null
  }
  if (!projectId) {
    throw new UpstreamError(0)
  }

  const reqs = buildAntigravityRequests(account, projectId)
  const groupsMap = new Map<string, ReturnType<typeof parseAntigravityGroups>[number]>()
  let anySuccess = false
  let lastErrStatus = 0
  let validationUrl: string | undefined

  for (const qReq of reqs.quotaUrls) {
    try {
      const res = await mgmtApiCall(qReq, 15_000)
      if (res.statusCode < 200 || res.statusCode >= 300) {
        if (res.statusCode === 403 && !validationUrl) {
          validationUrl = detectGoogleValidationUrl(res.statusCode, res.body ?? res.bodyText) ?? undefined
        }
        lastErrStatus = res.statusCode
        continue
      }
      anySuccess = true
      const parsed = parseAntigravityGroups(res.body ?? res.bodyText)
      if (parsed.length === 0) continue
      mergeAntigravityGroups(groupsMap, parsed)
      const hasGemini = [...groupsMap.values()].some(g =>
        g.buckets.some(b => String(b.id || "").toLowerCase().startsWith("gemini-")),
      )
      if (hasGemini) break
    } catch (e) {
      if (e instanceof GatewayError && e.kind === "auth_refused") throw e
      if (e instanceof UpstreamError) lastErrStatus = e.status
    }
  }

  if (!tierInfo) tierInfo = await tierPromise

  if (groupsMap.size === 0 && validationUrl) {
    throw new UpstreamError(403, validationUrl)
  }
  if (anySuccess) {
    return buildAntigravityQuotaState([...groupsMap.values()], tierInfo)
  }
  throw new UpstreamError(lastErrStatus)
}

async function probeXai(account: RawQuotaAccount): Promise<QuotaData> {
  const reqs = buildXaiRequests(account)
  if (reqs.isPaidApi) {
    const meRes = await mgmtApiCall(reqs.me, 12_000)
    if (meRes.statusCode < 200 || meRes.statusCode >= 300) {
      throw new UpstreamError(meRes.statusCode)
    }
    return parseXaiPaidFallback(meRes.body ?? meRes.bodyText)
  }

  const [creditsRes, billingRes, userRes, settingsRes] = await Promise.allSettled([
    mgmtApiCall(reqs.billingCredits, 15_000),
    mgmtApiCall(reqs.billing, 15_000),
    mgmtApiCall(reqs.user, 10_000),
    mgmtApiCall(reqs.settings, 10_000),
  ])
  for (const r of [creditsRes, billingRes, userRes, settingsRes]) {
    if (r.status === "rejected" && r.reason instanceof GatewayError && r.reason.kind === "auth_refused") {
      throw r.reason
    }
  }

  const okCredits = creditsRes.status === "fulfilled" && creditsRes.value.statusCode >= 200 && creditsRes.value.statusCode < 300
    ? parseXaiBillingConfig(creditsRes.value.body ?? creditsRes.value.bodyText)
    : null
  const okBilling = billingRes.status === "fulfilled" && billingRes.value.statusCode >= 200 && billingRes.value.statusCode < 300
    ? parseXaiBillingConfig(billingRes.value.body ?? billingRes.value.bodyText)
    : null
  const userBody = userRes.status === "fulfilled" && userRes.value.statusCode >= 200 && userRes.value.statusCode < 300
    ? (userRes.value.body ?? userRes.value.bodyText)
    : null
  const settingsBody = settingsRes.status === "fulfilled" && settingsRes.value.statusCode >= 200 && settingsRes.value.statusCode < 300
    ? (settingsRes.value.body ?? settingsRes.value.bodyText)
    : null

  const merged = mergeXaiBilling(okCredits, okBilling, userBody, settingsBody)
  if (merged) return merged

  try {
    const meRes = await mgmtApiCall(reqs.me, 12_000)
    if (meRes.statusCode >= 200 && meRes.statusCode < 300) {
      return parseXaiPaidFallback(meRes.body ?? meRes.bodyText)
    }
  } catch (e) {
    if (e instanceof GatewayError && e.kind === "auth_refused") throw e
  }

  const primaryFail = creditsRes.status === "fulfilled" && creditsRes.value.statusCode >= 400
    ? creditsRes.value
    : (billingRes.status === "fulfilled" && billingRes.value.statusCode >= 400 ? billingRes.value : null)
  throw new UpstreamError(primaryFail?.statusCode ?? 0)
}

async function probeZai(): Promise<QuotaData> {
  const res = await gatewayFetch("/v0/zai/quota", { timeout: 20_000 })
  if (res.status < 200 || res.status >= 300) {
    throw new UpstreamError(res.status)
  }
  return parseZaiQuota(res.json)
}

async function probeAccount(account: RawQuotaAccount): Promise<QuotaData> {
  if (account.provider === "claude") return probeClaude(account)
  if (account.provider === "codex") return probeCodex(account)
  if (account.provider === "antigravity") return probeAntigravity(account)
  if (account.provider === "xai") return probeXai(account)
  if (account.provider === "zai") return probeZai()
  throw new UpstreamError(0)
}

function plainAccountError(err: unknown): { why: string; needsSignIn?: boolean; verifyUrl?: string } {
  if (err instanceof UpstreamError) {
    const verifyUrl = cleanGoogleVerifyUrl(err.verifyUrl)
    if (err.status === 401 || err.status === 403) {
      return { why: "This account has to sign in again.", needsSignIn: true, ...(verifyUrl ? { verifyUrl } : {}) }
    }
    if (err.status === 429) {
      return { why: "Asked too often, try later." }
    }
    return { why: "Could not be read." }
  }
  if (err instanceof GatewayError && err.kind === "timeout") {
    return { why: "Could not be read." }
  }
  return { why: "Could not be read." }
}

function buildCleanAccount(
  raw: RawQuotaAccount,
  prev: QuotaAccount | undefined,
  outcome:
    | { kind: "skipped" }
    | { kind: "ok"; data: QuotaData; at: number }
    | { kind: "err"; why: string; needsSignIn?: boolean; verifyUrl?: string },
): QuotaAccount {
  const acct: QuotaAccount = {
    key: raw.key,
    provider: raw.provider,
    name: raw.displayName,
    disabled: raw.disabled,
    status: raw.status,
  }
  if (raw.statusMessage) acct.statusMessage = raw.statusMessage
  if (raw.lastRefreshMs !== null) acct.lastRefreshMs = raw.lastRefreshMs
  if (raw.tokenExpiresMs !== null) acct.tokenExpiresMs = raw.tokenExpiresMs

  if (outcome.kind === "ok") {
    if (outcome.data.planLabel) acct.plan = outcome.data.planLabel
    else if (prev?.plan) acct.plan = prev.plan
    if (outcome.data.planTier) acct.planTier = outcome.data.planTier
    else if (prev?.planTier) acct.planTier = prev.planTier
    if (raw.requiresSignIn) acct.needsSignIn = true
    acct.at = outcome.at
    acct.data = outcome.data
  } else if (outcome.kind === "err") {
    // Keep last good numbers and their timestamp when a single account fails.
    if (prev?.plan) acct.plan = prev.plan
    if (prev?.planTier) acct.planTier = prev.planTier
    if (prev?.at !== undefined) acct.at = prev.at
    if (prev?.data !== undefined) acct.data = prev.data
    acct.why = outcome.why
    if (raw.requiresSignIn || outcome.needsSignIn) acct.needsSignIn = true
    if (outcome.verifyUrl) acct.verifyUrl = outcome.verifyUrl
  } else {
    // Not probed (e.g. disabled account when disabled flag was false): keep cached numbers.
    if (prev?.plan) acct.plan = prev.plan
    if (prev?.planTier) acct.planTier = prev.planTier
    if (prev?.at !== undefined) acct.at = prev.at
    if (prev?.data !== undefined) acct.data = prev.data
    if (prev?.why) acct.why = prev.why
    if (prev?.verifyUrl) acct.verifyUrl = prev.verifyUrl
    if (raw.requiresSignIn || prev?.needsSignIn) acct.needsSignIn = true
  }

  return acct
}

async function runLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next++
      if (idx >= items.length) return
      out[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return out
}

// --- Reading orchestration (single-flight) ---

type ReadOpts = { key?: string; disabled?: boolean }

function startRead(opts: ReadOpts): Promise<void> {
  if (inFlight) return inFlight
  if (!savedLogin || loginRejected) return Promise.resolve()

  const gen = generation
  view.reading = true
  live.changed()

  const task = (async () => {
    const attemptAt = Date.now()
    try {
      if (opts.key) {
        let target = rawAccountsByKey.get(opts.key)
        if (!target) {
          const fresh = await fetchAuthFiles()
          if (gen !== generation) return
          rawAccountsByKey = new Map(fresh.map(a => [a.key, a]))
          target = rawAccountsByKey.get(opts.key)
        }
        if (!target) {
          if (gen === generation) view.tried = attemptAt
          return
        }
        const prevMap = new Map(view.accounts.map(a => [a.key, a]))
        const prev = prevMap.get(target.key)
        let updated: QuotaAccount
        try {
          const data = await probeAccount(target)
          if (gen !== generation) return
          updated = buildCleanAccount(target, prev, { kind: "ok", data, at: Date.now() })
        } catch (err) {
          if (gen !== generation) return
          if (err instanceof GatewayError && err.kind === "auth_refused") throw err
          updated = buildCleanAccount(target, prev, { kind: "err", ...plainAccountError(err) })
        }
        if (gen !== generation) return
        const exists = view.accounts.some(a => a.key === updated.key)
        view.accounts = exists
          ? view.accounts.map(a => (a.key === updated.key ? updated : a))
          : [...view.accounts, updated]
        view.tried = attemptAt
        view.why = undefined
        if (!updated.why && view.accounts.every(a => a.disabled || (!a.why && a.data !== undefined))) {
          view.at = updated.at ?? Date.now()
        }
        persistView()
        return
      }

      // Full reading
      const rawList = await fetchAuthFiles()
      if (gen !== generation) return
      rawAccountsByKey = new Map(rawList.map(a => [a.key, a]))

      const prevByKey = new Map(view.accounts.map(a => [a.key, a]))
      const includeDisabled = opts.disabled === true
      const targets = rawList.filter(a => includeDisabled || !a.disabled)
      const targetKeys = new Set(targets.map(a => a.key))

      let authRefused: GatewayError | undefined
      const probed = new Map<string, QuotaAccount>()
      let anyFailed = false

      await runLimited(targets, 6, async raw => {
        if (authRefused || gen !== generation) return
        const prev = prevByKey.get(raw.key)
        try {
          const data = await probeAccount(raw)
          if (gen !== generation) return
          probed.set(raw.key, buildCleanAccount(raw, prev, { kind: "ok", data, at: Date.now() }))
        } catch (err) {
          if (gen !== generation) return
          if (err instanceof GatewayError && err.kind === "auth_refused") {
            authRefused = err
            return
          }
          anyFailed = true
          probed.set(raw.key, buildCleanAccount(raw, prev, { kind: "err", ...plainAccountError(err) }))
        }
      })

      if (gen !== generation) return
      if (authRefused) throw authRefused

      const nextAccounts: QuotaAccount[] = rawList.map(raw => {
        if (targetKeys.has(raw.key)) {
          return probed.get(raw.key) ?? buildCleanAccount(raw, prevByKey.get(raw.key), { kind: "err", why: "Could not be read." })
        }
        return buildCleanAccount(raw, prevByKey.get(raw.key), { kind: "skipped" })
      })

      view.accounts = nextAccounts
      view.tried = attemptAt
      view.why = undefined
      if (!anyFailed) {
        view.at = Date.now()
      }
      persistView()
    } catch (err) {
      if (gen !== generation) return
      // Whole gateway failed or saved login was refused: keep all previous accounts and `at`.
      view.tried = attemptAt
      if (err instanceof GatewayError) {
        view.why = err.message
        if (err.kind === "auth_refused") {
          view.connected = false
        }
      } else {
        view.why = "Quota does not answer."
      }
    } finally {
      if (gen === generation) {
        view.reading = false
        inFlight = undefined
        live.changed()
      }
    }
  })()

  inFlight = task
  return task
}

// --- HTTP routes under /quota* ---

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })
const wrong = (status: number, why: string) => json({ wrong: why }, status)

class BadBody extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function readJsonBody(r: Request, allowEmpty = false): Promise<Record<string, unknown>> {
  const cl = Number(r.headers.get("content-length") ?? 0)
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) throw new BadBody(413, "That is too much.")
  const reader = r.body?.getReader()
  let text = ""
  if (reader) {
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > MAX_BODY_BYTES) {
          try { await reader.cancel() } catch {}
          throw new BadBody(413, "That is too much.")
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const buf = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
      buf.set(c, off)
      off += c.byteLength
    }
    text = new TextDecoder().decode(buf)
  }
  if (!text.trim()) {
    if (allowEmpty) return {}
    throw new BadBody(400, "Send JSON.")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new BadBody(400, "Send JSON.")
  }
  if (!isPlainObject(parsed)) throw new BadBody(400, "Send a JSON object.")
  return parsed
}

export async function route(r: Request, action: string, sameOrigin: boolean, stopping: boolean): Promise<Response> {
  const me = session(r)
  if (!me) return wrong(401, "Sign in first.")
  if (!me.owner) {
    // A member of a God sees how much is left, as Ichor read it last. They never cause a reading, and get no account.
    if (action !== "" || r.method !== "GET" || !isMember(me)) return wrong(403, "Only the owner can do that.")
        if (tooMany(`quota.get ${me.id}`, 120)) return wrong(429, "That was too much at once. Wait a moment.")
    return json(memberQuota(cloneView()))
  }
  if (r.method === "POST" && !sameOrigin) return wrong(403, "Wrong origin.")
  if (stopping) return wrong(503, "Ichor is restarting.")

  if (action === "" && (r.method === "GET" || r.method === "HEAD")) {
    if (tooMany(`quota.get ${me.id}`, 120)) return wrong(429, "That was too much at once. Wait a moment.")
    const now = Date.now()
    const lastCheck = Math.max(view.at ?? 0, view.tried ?? 0)
    if (!live.on && savedLogin && !loginRejected && !inFlight && (lastCheck === 0 || now - lastCheck >= staleMs())) {
      void startRead({})
    }
    return json(cloneView())
  }

  if (r.method !== "POST") return wrong(404, "Nothing here.")

  try {
    if (action === "refresh") {
      if (tooMany(`quota.refresh ${me.id}`, 30)) return wrong(429, "That was too much at once. Wait a moment.")
      const x = await readJsonBody(r, true)
      for (const k of Object.keys(x)) {
        if (k !== "key" && k !== "disabled") return wrong(400, "Ichor does not know that field.")
      }
      let key: string | undefined
      if (x.key !== undefined) {
        if (typeof x.key !== "string" || !/^[0-9a-f]{16,64}$/.test(x.key)) {
          return wrong(400, "That is no account key.")
        }
        key = x.key
      }
      let disabled: boolean | undefined
      if (x.disabled !== undefined) {
        if (typeof x.disabled !== "boolean") return wrong(400, "That is a yes or a no.")
        disabled = x.disabled
      }
      if (!savedLogin || loginRejected) return json(cloneView())
      await startRead({ key, disabled })
      return json(cloneView())
    }

    if (action === "login") {
      if (tooMany(`quota.login ${me.id}`, 10)) return wrong(429, "Too many sign-in tries. Wait a minute.")
      const x = await readJsonBody(r, false)
      for (const k of Object.keys(x)) {
        if (k !== "user" && k !== "password") return wrong(400, "Ichor does not know that field.")
      }
      if (typeof x.user !== "string" || typeof x.password !== "string") {
        return wrong(400, "Enter username and password.")
      }
      const user = x.user.trim()
      const password = x.password
      if (!user || user.length > 200 || /[\x00-\x1f\x7f]/.test(user)) {
        return wrong(400, "Enter a valid username.")
      }
      if (!password || password.length > 500 || /[\x00\r\n]/.test(password)) {
        return wrong(400, "Enter a valid password.")
      }

      let cookie: string
      try {
        cookie = await loginToGateway(user, password)
      } catch (err) {
        if (err instanceof GatewayError) {
          if (err.kind === "auth_refused") return wrong(401, err.message)
          if (err.kind === "rate_limited") return wrong(429, err.message)
          return wrong(502, err.message)
        }
        return wrong(502, "Quota does not answer.")
      }

      // Login verified against gateway: save 0600 atomically and start a fresh read.
      generation += 1
      inFlight = undefined
      reloginPromise = undefined
      savedLogin = { user, password }
      sessionCookie = cookie
      loginRejected = false
      view.connected = true
      view.why = undefined
      writePrivateAtomic(LOGIN_PATH, JSON.stringify({ user, password }))
      await startRead({})
      return json(cloneView())
    }

    if (action === "forget") {
      if (tooMany(`quota.forget ${me.id}`, 20)) return wrong(429, "That was too much at once. Wait a moment.")
      await readJsonBody(r, true)
      generation += 1
      inFlight = undefined
      reloginPromise = undefined
      savedLogin = undefined
      sessionCookie = undefined
      loginRejected = false
      rawAccountsByKey.clear()
      view = { connected: false, reading: false, accounts: [] }
      removeIfExists(LOGIN_PATH)
      removeIfExists(LAST_PATH)
      live.changed()
      return json(cloneView())
    }
  } catch (err) {
    if (err instanceof BadBody) return wrong(err.status, err.message)
    throw err
  }

  return wrong(404, "Nothing here.")
}
