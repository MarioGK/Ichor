/**
 * Reusable make-believe Quota gateway for tests (Task 1 and Task 2).
 * Uses made-up accounts only and plants recognisable fake secrets in raw upstream fields so leaks are caught.
 */
import type { Server } from "bun"
import { join } from "node:path"

export const FAKE_QUOTA_USER = "owner-quota"
export const FAKE_QUOTA_PASS = "FakeQuotaPass!9421"

export const FAKE_SECRETS = {
  authIndexClaude1: "ai-secret-claude-1-9f8e7d",
  authIndexClaude2: "ai-secret-claude-2-4c3b2a",
  authIndexCodex: "ai-secret-codex-1-7a6b5c",
  authIndexAg: "ai-secret-ag-1-3d2e1f",
  authIndexXai: "ai-secret-xai-1-8e9f0a",
  authIndexDisabled: "ai-secret-disabled-1-5b4a3c",
  credFileClaude1: "cred-secret-claude-ann-9911.json",
  credFileClaude2: "cred-secret-claude-ben-9922.json",
  credFileCodex: "cred-secret-codex-cora-9933.json",
  credFileAg: "cred-secret-ag-dan-9944.json",
  credFileXai: "cred-secret-xai-eva-9955.json",
  credFileDisabled: "cred-secret-disabled-fay-9966.json",
  accessToken: "FakeUpstreamAccessToken9876543210AbCd",
  refreshToken: "FakeUpstreamRefreshToken1234567890XyZ",
  statusSecret: "FakeStatusMsgSecret555666777888AbCd",
  agProjectId: "proj-secret-antigravity-884422",
  xaiUserId: "xai-user-secret-773311",
  xaiTeamId: "xai-team-secret-662200",
  upstreamErrorBody: "RAW_UPSTREAM_ERR_SECRET_DO_NOT_LEAK_4411",
  sessionCookieVal: "fake_quota_session_secret_cookie_330099",
  password: FAKE_QUOTA_PASS,
} as const

export type FakeGatewayMode =
  | "ok"
  | "refuse_login"
  | "rate_limit_login"
  | "error_500"
  | "hang"
  | "redirect_other_host"

export type SingleAccountFailure = {
  authIndex?: string
  provider?: "zai"
  status: number
  verifyUrl?: string
}

export type FakeQuotaHandle = {
  url: string
  port: number
  server: Server<undefined>
  counts: { login: number; authFiles: number; credentials: number; apiCall: number; zai: number; disabledUsage: number; agSummary: number }
  setMode(mode: FakeGatewayMode): void
  setFailAccount(fail: SingleAccountFailure | null): void
  setDelayMs(ms: number): void
  /** Which page may show this one in a frame, as `frame-ancestors`; nobody without it. */
  setFrame(from: string | null): void
  setClaude1SevenDayUsed(pct: number): void
  expireSession(): void
  resetCounts(): void
  stop(): void
}

export function buildFakeRawData(nowMs = Date.now(), claude1SevenDayUsed = 78) {
  const iso = (offsetHours: number) => new Date(nowMs + offsetHours * 3_600_000).toISOString()
  const epochMs = (offsetHours: number) => Math.round(nowMs + offsetHours * 3_600_000)

  const authFiles = {
    files: [
      {
        provider: "anthropic",
        auth_index: FAKE_SECRETS.authIndexClaude1,
        name: FAKE_SECRETS.credFileClaude1,
        email: "ann@example.com",
        status: "active",
        access_token: FAKE_SECRETS.accessToken,
        refresh_token: FAKE_SECRETS.refreshToken,
        last_refresh: iso(-2),
        access_token_expires_at: iso(10),
      },
      {
        provider: "claude",
        auth_index: FAKE_SECRETS.authIndexClaude2,
        name: FAKE_SECRETS.credFileClaude2,
        email: "ben@example.com",
        status: "active",
        access_token: FAKE_SECRETS.accessToken,
        last_refresh: iso(-1),
        access_token_expires_at: iso(12),
      },
      {
        provider: "codex",
        auth_index: FAKE_SECRETS.authIndexCodex,
        name: FAKE_SECRETS.credFileCodex,
        email: "cora@example.com",
        status: "active",
        status_message: `Token refreshed via ${FAKE_SECRETS.statusSecret} ok`,
        chatgpt_account_id: "acct-cora-001",
        access_token: FAKE_SECRETS.accessToken,
        last_refresh: iso(-3),
        access_token_expires_at: iso(8),
      },
      {
        provider: "antigravity",
        auth_index: FAKE_SECRETS.authIndexAg,
        name: FAKE_SECRETS.credFileAg,
        email: "dan@example.com",
        status: "active",
        project_id: FAKE_SECRETS.agProjectId,
        access_token: FAKE_SECRETS.accessToken,
        last_refresh: iso(-4),
        access_token_expires_at: iso(6),
      },
      {
        provider: "xai",
        auth_index: FAKE_SECRETS.authIndexXai,
        name: FAKE_SECRETS.credFileXai,
        email: "eva@example.com",
        status: "active",
        user_id: FAKE_SECRETS.xaiUserId,
        access_token: FAKE_SECRETS.accessToken,
        last_refresh: iso(-5),
        access_token_expires_at: iso(20),
      },
      {
        provider: "claude",
        auth_index: FAKE_SECRETS.authIndexDisabled,
        name: FAKE_SECRETS.credFileDisabled,
        email: "fay@example.com",
        disabled: true,
        status: "disabled",
        access_token: FAKE_SECRETS.accessToken,
      },
    ],
  }

  const credentials = {
    files: [
      {
        auth_index: FAKE_SECRETS.authIndexCodex,
        requires_sign_in: false,
        renewal_state: "ok",
      },
    ],
  }

  const claude1Usage = {
    five_hour: { utilization: 62, resets_at: iso(2.5) },
    seven_day: { utilization: claude1SevenDayUsed, resets_at: iso(84) },
    seven_day_sonnet: { utilization: 40, resets_at: iso(84) },
    iguana_necktie: { utilization: 95, resets_at: iso(84) },
    extra_usage: {
      is_enabled: true,
      monthly_limit: 5000,
      used_credits: 1250,
      utilization: 25,
      currency: "USD",
      disabled_reason: null,
      user_disabled: false,
      spend_limit_reached: false,
    },
    cedar_ember: {
      eligible: true,
      grants: [
        { id: "grant-1", label: "Bonus reset", resets_left: 2, resets_total: 3, ends_at: iso(120) },
      ],
    },
  }
  const claude1Profile = {
    organization: { organization_type: "personal", rate_limit_tier: "default_claude_max_20x" },
    account: { has_claude_max: true, has_claude_pro: true },
  }

  const claude2Usage = {
    five_hour: { utilization: 10, resets_at: iso(3.5) },
    seven_day: { utilization: 20, resets_at: iso(72) },
  }
  const claude2Profile = {
    organization: { organization_type: "personal", rate_limit_tier: "default_pro" },
    account: { has_claude_max: false, has_claude_pro: true },
  }

  const codexUsage = {
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 30, limit_window_seconds: 18000, reset_at: Math.floor(epochMs(3) / 1000) },
      secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_at: Math.floor(epochMs(96) / 1000) },
    },
    code_review_rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 15, limit_window_seconds: 18000, reset_at: Math.floor(epochMs(4) / 1000) },
    },
    credits: { balance: "18.50", unlimited: false },
  }
  const codexSubs = { active_until: iso(240) }
  const codexResetCredits = {
    available_count: 2,
    applicable_available_count: 2,
    credits: [
      {
        id: "rc-1",
        reset_type: "codex_rate_limits",
        status: "available",
        granted_at: iso(-48),
        expires_at: iso(100),
      },
      {
        id: "rc-2",
        reset_type: "codex_rate_limits",
        status: "available",
        granted_at: iso(-24),
        expires_at: iso(150),
      },
    ],
  }

  const agLoadCodeAssist = {
    paidTier: { id: "g1-ultra-tier", name: "Ultra" },
    cloudaicompanionProject: FAKE_SECRETS.agProjectId,
  }
  const agQuotaSummary = {
    groups: [
      {
        displayName: "Gemini 2.5 Pro",
        description: "Gemini family quota",
        buckets: [
          {
            bucketId: "gemini-2.5-pro-5h",
            displayName: "5h window",
            window: "5h",
            remainingFraction: 0.72,
            resetTime: iso(2),
          },
          {
            bucketId: "gemini-2.5-pro-weekly",
            displayName: "Weekly window",
            window: "weekly",
            remainingFraction: 0.64,
            resetTime: iso(110),
          },
        ],
      },
      {
        displayName: "Claude 3P Group",
        description: "Third-party models (must be excluded)",
        buckets: [
          {
            bucketId: "3p-claude-sonnet",
            displayName: "Weekly",
            window: "weekly",
            remainingFraction: 0.1,
            resetTime: iso(40),
          },
        ],
      },
    ],
  }

  const xaiBillingCredits = {
    config: {
      currentPeriod: { type: "weekly", start: iso(-72), end: iso(96) },
      creditUsagePercent: 35,
      productUsage: [{ product: "Grok CLI", usagePercent: 35 }],
    },
  }
  const xaiBillingMonthly = {
    config: {
      monthlyLimit: { val: 150000 },
      used: { val: 42000 },
      prepaidBalance: { val: 10000 },
      onDemandCap: { val: 50000 },
      onDemandUsed: { val: 0 },
      billingPeriodStart: iso(-240),
      billingPeriodEnd: iso(480),
    },
  }
  const xaiUser = {
    email: "eva@example.com",
    subscriptionTier: "SUPERGROK_HEAVY",
  }
  const xaiSettings = {
    subscription_tier_display: "SuperGrok Heavy",
  }
  const xaiMe = {
    user_id: FAKE_SECRETS.xaiUserId,
    team_id: FAKE_SECRETS.xaiTeamId,
  }

  const zaiQuota = {
    ok: true,
    quota: {
      level: "pro",
      limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 28, nextResetTime: epochMs(3) },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 52, nextResetTime: epochMs(80) },
        {
          type: "TIME_LIMIT",
          unit: 5,
          usage: 1000,
          currentValue: 180,
          remaining: 820,
          percentage: 18,
          nextResetTime: epochMs(360),
          usageDetails: [{ modelCode: "web-search", usage: 180 }],
        },
      ],
    },
    plan: {
      name: "GLM Coding Pro",
      status: "VALID",
      renewsAt: "2026-06-01",
      cycle: "monthly",
    },
  }

  return {
    authFiles,
    credentials,
    claude1Usage,
    claude1Profile,
    claude2Usage,
    claude2Profile,
    codexUsage,
    codexSubs,
    codexResetCredits,
    agLoadCodeAssist,
    agQuotaSummary,
    xaiBillingCredits,
    xaiBillingMonthly,
    xaiUser,
    xaiSettings,
    xaiMe,
    zaiQuota,
  }
}

/** Served only by the fake gateway. Read the external app's rendered rows in its own document. */
const quotaProbe = `<script>
addEventListener("message", event => {
  if (event.source !== parent || !event.data?.inspectQuota) return
  const action = event.data.inspectQuota
  const toggle = document.querySelector("#show-disabled-toggle")
  if (action === "enable" && toggle && !toggle.checked) toggle.click()
  const row = email => document.querySelector('.acct-email[title="' + email + '"]')?.closest(".account-row")
  const fay = row("fay@example.com"), dan = row("dan@example.com"), ann = row("ann@example.com")
  if (action === "failure" && ann?.getAttribute("aria-expanded") === "false") ann.click()
  if (action === "failure") row("ann@example.com")?.scrollIntoView()
  if (action === "disabled") fay?.scrollIntoView()
  if (action === "gemini") dan?.scrollIntoView()
  const meters = account => account && account.getClientRects().length
    ? [...account.querySelectorAll(".meter-pct")].map(m => m.getClientRects().length ? m.innerText : "") : []
  const refresh = document.querySelector("#refresh-all-btn")
  parent.postMessage({ quotaSnapshot: {
    ready: !!toggle && !!refresh && !refresh.disabled && !!dan,
    enabled: toggle?.checked, hasFay: !!fay, disabled: meters(fay), gemini: meters(dan),
    chips: [...(dan?.querySelectorAll(".acct-meta-line .sub-pill, [class*='chip']") ?? [])].map(c => c.textContent),
    error: row("ann@example.com")?.querySelector(".headline-value")?.innerText,
    hint: row("ann@example.com")?.parentElement.querySelector(".detail-error-box span")?.innerText
  } }, event.origin)
})
</script>`

export function startFakeQuota(opts?: {
  port?: number
  user?: string
  password?: string
  nowMs?: () => number
  /** The folder of the real page (HomeLab, `projects/cliproxy-quota-ui`), to look at it with made-up numbers. */
  dir?: string
}): FakeQuotaHandle {
  const expectedUser = opts?.user ?? FAKE_QUOTA_USER
  const expectedPass = opts?.password ?? FAKE_QUOTA_PASS
  const nowFn = opts?.nowMs ?? (() => Date.now())

  let mode: FakeGatewayMode = "ok"
  let failAccount: SingleAccountFailure | null = null
  let delayMs = 0
  let frame: string | null = null
  let claude1SevenDayUsed = 78
  let activeSession = `${FAKE_SECRETS.sessionCookieVal}_v1`
  let sessionVersion = 1
  const counts = { login: 0, authFiles: 0, credentials: 0, apiCall: 0, zai: 0, disabledUsage: 0, agSummary: 0 }

  const isAuthed = (r: Request) => {
    const cookie = r.headers.get("cookie") ?? ""
    return cookie.split(";").some(p => p.trim() === `quota_session=${activeSession}`)
  }

  /** A page may not look into a frame of another one, so this one says what it shows when it is asked, and signs in when it is told. */
  const HELP = `<script>addEventListener("message", e => { const f = document.querySelector("form[action='/login']"); if (e.data?.user && f) { f.username.value = e.data.user; f.password.value = e.data.password; f.querySelector("button").click() } else if (e.data === "what") e.source.postMessage({ quota: location.pathname }, "*") })</script>`
  const html = async (name: "login" | "quota", status = 200) => new Response((
    opts?.dir ? (await Bun.file(join(opts.dir, `${name}.html`)).text()).replace("__ERROR_BLOCK__", "")
      : name === "quota" ? `<!doctype html><title>Quota</title><meta name="viewport" content="width=device-width"><h1>Quota Overview</h1><div style="height:3000px">ann@example.com</div>`
      : `<!doctype html><title>Sign in</title><meta name="viewport" content="width=device-width"><form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>`) + HELP + (opts?.dir && name === "quota" ? quotaProbe : ""),
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", ...(frame ? { "content-security-policy": `frame-ancestors 'self' ${frame}` } : { "x-frame-options": "DENY" }) } })
  const hang = () => new Promise<Response>(() => {})

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts?.port ?? 0,
    async fetch(r): Promise<Response> {
      const path = new URL(r.url).pathname

      if (path === "/healthz") {
        if (mode === "hang") return hang()
        return Response.json({ ok: true })
      }

      if (mode === "hang") return hang()
      if (mode === "redirect_other_host") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } })
      }

      if (path === "/login" && r.method === "POST") {
        counts.login += 1
        if (mode === "rate_limit_login") {
          return Response.json({ error: "too many attempts" }, { status: 429 })
        }
        if (mode === "error_500") {
          return Response.json({ error: FAKE_SECRETS.upstreamErrorBody }, { status: 500 })
        }
        const form = r.headers.get("content-type")?.includes("form")
        const body = form ? Object.fromEntries(new URLSearchParams(await r.text())) : await r.json().catch(() => null) as { username?: unknown; password?: unknown } | null
        if (mode === "refuse_login" || body?.username !== expectedUser || body?.password !== expectedPass) {
          return form ? html("login", 401) : Response.json({ error: "invalid credentials" }, { status: 401 })
        }
        sessionVersion += 1
        activeSession = `${FAKE_SECRETS.sessionCookieVal}_v${sessionVersion}`
        const headers = { "set-cookie": `quota_session=${activeSession}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` }
        return form ? new Response(null, { status: 303, headers: { "x-frame-options": "DENY", ...headers, location: "/" } }) : Response.json({ ok: true }, { headers })
      }
      if (path === "/login") return isAuthed(r) ? new Response(null, { status: 303, headers: { "x-frame-options": "DENY", location: "/" } }) : html("login")
      if (path === "/") return isAuthed(r) ? html("quota") : new Response(null, { status: 303, headers: { "x-frame-options": "DENY", location: "/login" } })
      if (opts?.dir && path.startsWith("/quota-assets/")) return new Response(Bun.file(join(opts.dir, "quota-assets", path.slice(14).replace(/[^\w.-]/g, ""))))

      if (!isAuthed(r)) {
        return Response.json({ error: "authentication required" }, { status: 401 })
      }
      if (mode === "error_500") {
        return Response.json({ error: FAKE_SECRETS.upstreamErrorBody }, { status: 500 })
      }

      const raw = buildFakeRawData(nowFn(), claude1SevenDayUsed)

      if (path === "/v0/management/auth-files" && r.method === "GET") {
        counts.authFiles += 1
        if (delayMs > 0) await Bun.sleep(delayMs)
        return Response.json(raw.authFiles)
      }
      if (path === "/v8/management/credentials" && r.method === "GET") {
        counts.credentials += 1
        return Response.json(raw.credentials)
      }
      if (path === "/v0/zai/quota" && r.method === "GET") {
        counts.zai += 1
        if (failAccount?.provider === "zai") {
          return Response.json({ error: FAKE_SECRETS.upstreamErrorBody }, { status: failAccount.status })
        }
        return Response.json(raw.zaiQuota)
      }
      if (path === "/v0/management/api-call" && r.method === "POST") {
        counts.apiCall += 1
        const payload = await r.json().catch(() => null) as { authIndex?: string; auth_index?: string; url?: string } | null
        const ai = payload?.authIndex ?? payload?.auth_index ?? ""
        const u = payload?.url ?? ""

        if (ai === FAKE_SECRETS.authIndexDisabled && u.includes("/oauth/usage")) counts.disabledUsage++
        if (ai === FAKE_SECRETS.authIndexAg && u.includes("retrieveUserQuotaSummary")) counts.agSummary++

        if (failAccount?.authIndex && failAccount.authIndex === ai) {
          const errBody = failAccount.verifyUrl
            ? {
                error: {
                  message: FAKE_SECRETS.upstreamErrorBody,
                  details: [{ metadata: { validation_url: failAccount.verifyUrl } }],
                },
              }
            : { error: { message: FAKE_SECRETS.upstreamErrorBody } }
          return Response.json({ status_code: failAccount.status, body: JSON.stringify(errBody) })
        }

        const wrap = (obj: unknown) => Response.json({ status_code: 200, body: JSON.stringify(obj) })

        if (ai === FAKE_SECRETS.authIndexClaude1) {
          if (u.includes("/oauth/usage")) return wrap(raw.claude1Usage)
          if (u.includes("/oauth/profile")) return wrap(raw.claude1Profile)
        }
        if (ai === FAKE_SECRETS.authIndexClaude2) {
          if (u.includes("/oauth/usage")) return wrap(raw.claude2Usage)
          if (u.includes("/oauth/profile")) return wrap(raw.claude2Profile)
        }
        if (ai === FAKE_SECRETS.authIndexDisabled) {
          if (u.includes("/oauth/usage")) return wrap(raw.claude2Usage)
          if (u.includes("/oauth/profile")) return wrap(raw.claude2Profile)
        }
        if (ai === FAKE_SECRETS.authIndexCodex) {
          if (u.includes("/wham/usage")) return wrap(raw.codexUsage)
          if (u.includes("/subscriptions")) return wrap(raw.codexSubs)
          if (u.includes("/rate-limit-reset-credits")) return wrap(raw.codexResetCredits)
        }
        if (ai === FAKE_SECRETS.authIndexAg) {
          if (u.includes("loadCodeAssist")) return wrap(raw.agLoadCodeAssist)
          if (u.includes("retrieveUserQuotaSummary")) return wrap(raw.agQuotaSummary)
        }
        if (ai === FAKE_SECRETS.authIndexXai) {
          if (u.includes("format=credits")) return wrap(raw.xaiBillingCredits)
          if (u.endsWith("/v1/billing")) return wrap(raw.xaiBillingMonthly)
          if (u.includes("/v1/user")) return wrap(raw.xaiUser)
          if (u.includes("/v1/settings")) return wrap(raw.xaiSettings)
          if (u.includes("/v1/me")) return wrap(raw.xaiMe)
        }
        return Response.json({ status_code: 404, body: JSON.stringify({ error: FAKE_SECRETS.upstreamErrorBody }) })
      }

      return Response.json({ error: "not found" }, { status: 404 })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port!,
    server,
    counts,
    setMode(m) { mode = m },
    setFailAccount(f) { failAccount = f },
    setDelayMs(ms) { delayMs = ms },
    setFrame(from) { frame = from },
    setClaude1SevenDayUsed(pct) { claude1SevenDayUsed = pct },
    expireSession() { activeSession = `${FAKE_SECRETS.sessionCookieVal}_expired_${++sessionVersion}` },
    resetCounts() { counts.login = 0; counts.authFiles = 0; counts.credentials = 0; counts.apiCall = 0; counts.zai = 0; counts.disabledUsage = 0; counts.agSummary = 0 },
    stop() { server.stop(true) },
  }
}

if (import.meta.main) {
  const port = Number(process.env.FAKE_QUOTA_PORT ?? 8399)
  const fake = startFakeQuota({ port })
  console.log(`Fake Quota gateway listening on ${fake.url} (user=${FAKE_QUOTA_USER})`)
}
