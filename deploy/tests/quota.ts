/**
 * Quota end-to-end and parity tests (picked up automatically by `bun run check`).
 *
 * Parity fixtures in `deploy/fixtures/quota.json` were produced once by running the original
 * `quota-core.js` under TZ=UTC with:
 *   TZ=UTC bun -e 'const C = require("/home/mariogk/Projects/HomeLab/projects/cliproxy-quota-ui/quota-assets/quota-core.js"); ...'
 * (using the fixed timestamp Date.UTC(2026, 4, 10, 12, 0, 0) and buildFakeRawData(nowMs, 78)).
 */
process.env.TZ = "UTC"

import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  accountHealthSummary,
  buildPacingAdvice,
  buildTimelineLanes,
  computeLaneBars,
  computeProjectedExhaustionMarker,
  computeResetCreditMarkers,
  computeTimelineColumns,
  computeTimelineSpan,
  computeUseNextByProvider,
  computeWindowPacing,
  formatClock,
  formatCountdown,
  formatDurationBrief,
  formatFullDateTime,
  formatMonthDay,
  formatRateCompact,
  formatRateExact,
  formatShortDateTime,
  formatUsdCents,
  lowestRemainingForQuota,
  quotaTone,
  selectAccountPacingWindow,
  type QuotaAccount,
  type QuotaProvider,
  type QuotaView,
} from "../../src/quota-math.ts"
import {
  buildAntigravityQuotaState,
  cleanGoogleVerifyUrl,
  mergeXaiBilling,
  normalizeAuthFiles,
  parseAntigravityGroups,
  parseAntigravityTier,
  parseClaudeQuota,
  parseCodexQuota,
  parseXaiBillingConfig,
  parseXaiPaidFallback,
  parseZaiQuota,
} from "../../src/quota-parse.ts"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, FAKE_SECRETS, startFakeQuota } from "../quota-fake.ts"
import { freePort } from "../side.ts"

const root = join(import.meta.dir, "..", "..")
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const eq = (a: unknown, b: unknown, what: string) => {
  const ja = JSON.stringify(a)
  const jb = JSON.stringify(b)
  if (ja !== jb) throw new Error(`${what}\n  got:  ${ja}\n  want: ${jb}`)
}

// =========================================================================
// Part (a): Parity against original quota-core.js fixtures
// =========================================================================

const fixture = JSON.parse(readFileSync(join(root, "deploy/fixtures/quota.json"), "utf8")) as any
const nowMs: number = fixture.nowMs
const raw = fixture.raw

const norm = normalizeAuthFiles(raw.authFiles, raw.credentials)
need(norm.length === 7, `Expected 7 normalized accounts (including GLM), got ${norm.length}`)
need(norm.some(a => a.provider === "zai" && a.displayName === "GLM Coding Plan"), "GLM account missing from normalizeAuthFiles.")
const coraRaw = norm.find(a => a.displayName === "cora@example.com")!
need(coraRaw.statusMessage === "Token refreshed via (hidden) ok", `status_message was not sanitized via hide(): ${coraRaw.statusMessage}`)
for (const a of norm) {
  need(/^[0-9a-f]{24}$/.test(a.key), `Account key is not an opaque 24-hex hash: ${a.key}`)
  need(!a.key.includes(a.authIndex ?? "___"), "Account key leaked authIndex.")
}

// Parse all 5 providers and verify parity (while confirming sensitive fields are omitted)
const pClaude1 = parseClaudeQuota(raw.claude1Usage, raw.claude1Profile)
const pClaude2 = parseClaudeQuota(raw.claude2Usage, raw.claude2Profile)
const pCodex = parseCodexQuota(raw.codexUsage, raw.codexSubs, raw.codexResetCredits, coraRaw, nowMs)
const pAg = buildAntigravityQuotaState(parseAntigravityGroups(raw.agQuotaSummary), parseAntigravityTier(raw.agLoadCodeAssist))
const pXai = mergeXaiBilling(
  parseXaiBillingConfig(raw.xaiBillingCredits),
  parseXaiBillingConfig(raw.xaiBillingMonthly),
  raw.xaiUser,
  raw.xaiSettings,
)!
const pXaiPaid = parseXaiPaidFallback(raw.xaiMe)
const pZai = parseZaiQuota(raw.zaiQuota)

eq(pClaude1, fixture.parsed.claude1, "Claude1 parity mismatch")
need(!pClaude1.windows?.some(w => w.id === "seven-day-fable"), "Fable 7d window must not be shown.")
eq(pClaude2, fixture.parsed.claude2, "Claude2 parity mismatch")
eq(pCodex, fixture.parsed.codex, "Codex parity mismatch")

const { projectId: _dropProj, ...expectedAg } = fixture.parsed.antigravity
eq(pAg, expectedAg, "Antigravity parity mismatch")
need(!("projectId" in pAg), "Antigravity QuotaData must omit projectId.")
need(pAg.groups?.length === 1 && pAg.groups[0]!.label === "Gemini 2.5 Pro", "Antigravity must keep only Gemini groups.")

const { userEmail: _dropEmail, ...expectedXai } = fixture.parsed.xai
eq(pXai, expectedXai, "xAI billing parity mismatch")
need(!("userEmail" in pXai), "xAI QuotaData must omit userEmail.")

const { userId: _dropUid, teamId: _dropTid, ...expectedXaiPaidBilling } = fixture.parsed.xaiPaid.billing
eq(pXaiPaid, { ...fixture.parsed.xaiPaid, billing: expectedXaiPaidBilling }, "xAI paid fallback parity mismatch")
need(!("userId" in (pXaiPaid.billing ?? {})) && !("teamId" in (pXaiPaid.billing ?? {})), "xAI paid fallback must omit userId and teamId.")

eq(pZai, fixture.parsed.zai, "Z.AI / GLM parity mismatch")

// Google verifyUrl allowlist check
need(cleanGoogleVerifyUrl("https://accounts.google.com/v3/signin?flow=1") === "https://accounts.google.com/v3/signin?flow=1", "Valid Google verifyUrl rejected.")
need(cleanGoogleVerifyUrl("https://evil.example/phish") === undefined, "Non-Google verifyUrl was accepted.")
need(cleanGoogleVerifyUrl("http://accounts.google.com/insecure") === undefined, "HTTP Google verifyUrl was accepted.")
need(cleanGoogleVerifyUrl("https://user:pass@accounts.google.com/x") === undefined, "Credentialed Google verifyUrl was accepted.")

// Formatting & tone parity
eq([null, 0, 14.9, 15, 40, 40.1, 100].map(v => quotaTone(v)), fixture.formats.tones, "quotaTone parity mismatch")
eq(formatMonthDay(nowMs), fixture.formats.monthDay, "formatMonthDay parity mismatch")
eq(formatClock(nowMs + 90 * 60_000), fixture.formats.clock, "formatClock parity mismatch")
eq(formatShortDateTime(nowMs), fixture.formats.shortDateTime, "formatShortDateTime parity mismatch")
eq(formatFullDateTime(nowMs), fixture.formats.fullDateTime, "formatFullDateTime parity mismatch")
eq([nowMs - 1000, nowMs + 45 * 60_000, nowMs + 150 * 60_000, nowMs + 50 * 3_600_000].map(t => formatCountdown(t, nowMs)), fixture.formats.countdowns, "formatCountdown parity mismatch")
eq([null, 0, 1250, 15000, 15050].map(c => formatUsdCents(c)), fixture.formats.usdCents, "formatUsdCents parity mismatch")
eq([0, 4.34, 14.28, 100].map(r => formatRateCompact(r, "/d")), fixture.formats.rateCompact, "formatRateCompact parity mismatch")
eq([0, 4.34, 14.28, 100.4].map(r => formatRateExact(r, "/d")), fixture.formats.rateExact, "formatRateExact parity mismatch")
eq(
  [
    formatDurationBrief(1800, "hour"),
    formatDurationBrief(7200, "hour"),
    formatDurationBrief(129600, "day"),
    formatDurationBrief(7200, "day"),
  ],
  fixture.formats.durationBrief,
  "formatDurationBrief parity mismatch",
)

// Build QuotaAccount[] for math parity
const dataByName: Record<string, typeof pClaude1> = {
  "ann@example.com": pClaude1,
  "ben@example.com": pClaude2,
  "cora@example.com": pCodex,
  "dan@example.com": pAg,
  "eva@example.com": pXai,
  "GLM Coding Plan": pZai,
}
const accounts: QuotaAccount[] = norm.map(a => {
  const data = dataByName[a.displayName]
  return {
    key: a.key,
    provider: a.provider,
    name: a.displayName,
    plan: data?.planLabel ?? undefined,
    planTier: data?.planTier,
    disabled: a.disabled,
    status: a.status,
    ...(a.statusMessage ? { statusMessage: a.statusMessage } : {}),
    ...(data ? { at: nowMs, data } : {}),
  }
})
const activeAccounts = accounts.filter(a => !a.disabled)

eq(accountHealthSummary(accounts), fixture.health, "accountHealthSummary parity mismatch")
for (const [name, data] of Object.entries(dataByName)) {
  eq(lowestRemainingForQuota(data), fixture.lowestRemaining[name], `lowestRemainingForQuota mismatch for ${name}`)
  for (const mode of ["weekly", "session"] as const) {
    const sel = selectAccountPacingWindow(data, mode)
    const got = sel.win ? computeWindowPacing(sel.win, nowMs) : null
    eq(got, fixture.pacing[mode][name], `computeWindowPacing (${mode}) mismatch for ${name}`)
  }
}

const stripKey = <T extends { key: string }>(item: T) => { const { key: _k, ...rest } = item; return rest }
for (const mode of ["weekly", "session"] as const) {
  const adv = buildPacingAdvice(accounts, mode, nowMs)
  const cleaned = {
    ...adv,
    useMore: adv.useMore.map(stripKey),
    useLess: adv.useLess.map(stripKey),
    exhausted: adv.exhausted.map(stripKey),
    onPace: adv.onPace.map(stripKey),
    early: adv.early.map(stripKey),
    shifts: adv.shifts.map(s => ({ ...s, from: stripKey(s.from), to: stripKey(s.to) })),
  }
  eq(cleaned, fixture.advice[mode], `buildPacingAdvice (${mode}) parity mismatch`)

  const useNextMap = computeUseNextByProvider(activeAccounts, mode, nowMs)
  const gotUseNext = Object.fromEntries(
    [...useNextMap.entries()].map(([p, pick]) => [
      p,
      { displayName: pick.account.name, provider: pick.provider, remaining: pick.remaining, pacing: pick.pacing, score: pick.score },
    ]),
  )
  eq(gotUseNext, fixture.useNext[mode], `computeUseNextByProvider (${mode}) parity mismatch`)

  const span = computeTimelineSpan(mode, 0, nowMs)
  const cols = computeTimelineColumns(mode, span, nowMs)
  const lanes = buildTimelineLanes(activeAccounts, mode, span.days).map(lane => ({
    provider: lane.provider,
    accountName: lane.accountName,
    groupName: lane.groupName,
    anchorMs: lane.anchorMs,
    periodHours: lane.periodHours,
    windowSeconds: lane.windowSeconds,
    remaining: lane.remaining,
    usedPercent: lane.usedPercent,
    limits: lane.limits,
    resetCredits: lane.resetCredits,
    bars: computeLaneBars(lane, span.startMs, span.endMs, nowMs, mode),
    resetCreditMarkers: computeResetCreditMarkers(lane, span.startMs, span.endMs, nowMs),
    exhaustionMarker: computeProjectedExhaustionMarker(lane, span.startMs, span.endMs, nowMs),
  }))
  eq({ span, columns: cols, lanes }, fixture.schedule[mode], `Schedule timeline (${mode}) parity mismatch`)
}

// =========================================================================
// Parts (b)-(e): Real Ichor server + make-believe gateway + guest + restart + leak checks
// =========================================================================

const home = mkdtempSync("/tmp/ichor-quota-test-")
const port = freePort()
const url = `http://127.0.0.1:${port}`
const fake = startFakeQuota()

// Minimal fake TerraScale OAuth server for guest sign-in (same pattern as deploy/smoke.ts)
let asked = new URLSearchParams()
const fakeTs = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    const path = new URL(r.url).pathname
    if (path === "/oauth/userinfo") {
      return Response.json({ sub: "guest-q1", email: "guest@example.com", email_verified: true, name: "Guest" })
    }
    const form = new URLSearchParams(await r.text())
    if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
      return new Response(null, { status: 400 })
    }
    const claims = { iss: tsUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-q1", nonce: asked.get("nonce") }
    return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
  },
})
const tsUrl = `http://127.0.0.1:${fakeTs.port}`

const capturedResponses: string[] = []
const capturedLogs: string[] = []

async function fetchText(path: string, init: RequestInit = {}) {
  const res = await fetch(url + path, { redirect: "manual", ...init })
  const text = await res.text()
  capturedResponses.push(text)
  return { res, text, json: () => JSON.parse(text) as any }
}

const cookieOf = (r: Response, name: string) =>
  r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""

function spawnIchor() {
  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      ICHOR_HOME: home,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ICHOR_TEST: "1",
      QUOTA_URL: fake.url,
      QUOTA_TIMEOUT_MS: "350",
      TS_URL: tsUrl,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
  })
  const drain = async (stream: ReadableStream<Uint8Array> | null) => {
    if (!stream) return
    const reader = stream.getReader()
    const dec = new TextDecoder()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) capturedLogs.push(dec.decode(value, { stream: true }))
      }
    } catch {}
  }
  void drain(proc.stdout)
  void drain(proc.stderr)
  return proc
}

let app = spawnIchor()

async function waitUp() {
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(i < 600 && app.exitCode === null, "Ichor subprocess did not start.")
    await Bun.sleep(20)
  }
}

function openWs(cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
      for (const end = Date.now() + 2_500; Date.now() < end; await Bun.sleep(10)) {
        for (const m of told) {
          const hit = find(m, told)
          if (hit) return hit as NonNullable<T>
        }
      }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}

let code = 0
try {
  await waitUp()

  const key = readFileSync(`${home}/key`, "utf8").trim()
  const ownerCookie = cookieOf(await fetch(`${url}/open/${key}`, { redirect: "manual" }), "ichor")
  need(ownerCookie, "Owner sign-in failed.")

  const ownerHeaders = { cookie: ownerCookie, origin: url, "content-type": "application/json" }
  const bearerHeaders = { authorization: `Bearer ${key}`, origin: url, "content-type": "application/json" }

  // --- Somebody who may sign in, but whose only God is archived, has a real session and belongs to nothing that is open ---
  const ownerWs = openWs(ownerCookie)
  const ownerHello = await ownerWs.until("Owner WS hello did not arrive.", m => m.docs && m)
  need(!JSON.stringify(ownerHello).toLowerCase().includes("quota"), "Owner WS hello should not contain quota data.")
  ownerWs.order("project", { name: "Lounge", url: "https://example.invalid/lounge.git" })
  const lounge = await ownerWs.until("A God was not created.", m => m.kind === "project" && m.doc)
  ownerWs.order("people.add", { project: lounge.id, email: "guest@example.com" })
  await ownerWs.until("Nobody was let in.", m => m.kind === "project" && m.doc?.expected?.length === 1)
  ownerWs.order("project", { id: lounge.id, archived: true })
  await ownerWs.until("The God was not archived.", m => m.kind === "project" && m.doc?.archived)

  const invStart = await fetch(`${url}/auth/login`, { redirect: "manual" })
  const loginCookie = cookieOf(invStart, "ichor-login")
  asked = new URL(invStart.headers.get("location") ?? url).searchParams
  const cb = await fetch(`${url}/auth/callback?code=1&state=${asked.get("state")}`, {
    redirect: "manual",
    headers: { cookie: loginCookie },
  })
  const guestCookie = cookieOf(cb, "ichor")
  need(cb.status === 303 && guestCookie, "Guest sign-in failed.")

  // --- Part (c): Access control (no session 401, bearer key refused, guest 403, bad origin 403, guest WS clean) ---
  const routes: [string, "GET" | "POST", object?][] = [
    ["/quota", "GET"],
    ["/quota/refresh", "POST", {}],
    ["/quota/login", "POST", { user: "a", password: "b" }],
    ["/quota/forget", "POST", {}],
  ]
  for (const [path, method, body] of routes) {
    // No session -> 401
    const noSess = await fetchText(path, {
      method,
      headers: { origin: url, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    need(noSess.res.status === 401, `No session on ${method} ${path} gave ${noSess.res.status}, want 401`)

    // Bearer key of /api -> 401 (must NOT open /quota)
    const withBearer = await fetchText(path, {
      method,
      headers: bearerHeaders,
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    need(withBearer.res.status === 401, `Bearer key on ${method} ${path} gave ${withBearer.res.status}, want 401`)

    // Somebody without an open God -> 403 with exact plain message
    const asGuest = await fetchText(path, {
      method,
      headers: { cookie: guestCookie, origin: url, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    need(asGuest.res.status === 403 && asGuest.json().wrong === "Only the owner can do that.", `Guest on ${method} ${path} gave ${asGuest.res.status}: ${asGuest.text}`)

    // POST with wrong/missing origin -> 403
    if (method === "POST") {
      const badOrigin = await fetchText(path, {
        method,
        headers: { cookie: ownerCookie, origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      need(badOrigin.res.status === 403, `Bad origin on POST ${path} gave ${badOrigin.res.status}, want 403`)
    }
  }

  // Invalid fields checked
  const badField = await fetchText("/quota/refresh", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ key: "not-a-valid-hex-key!" }),
  })
  need(badField.res.status === 400 && typeof badField.json().wrong === "string", `Expected 400 for invalid key, got ${badField.res.status}`)

  const badLoginField = await fetchText("/quota/login", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ user: "ok", password: "ok", url: "https://evil.example" }),
  })
  need(badLoginField.res.status === 400, `Expected 400 for extra url field on login, got ${badLoginField.res.status}`)

  // Guest WS: hello has nothing of quota, and made-up orders such as "quota" are refused
  const guestWs = openWs(guestCookie)
  const guestHello = await guestWs.until("Guest WS hello did not arrive.", m => m.docs && m)
  need(!JSON.stringify(guestHello).toLowerCase().includes("quota"), "Guest WS hello contained quota info.")
  guestWs.order("quota", {})
  const refusedOrder = await guestWs.until("Made-up quota WS order was not refused.", m => m.wrong && m)
  need(refusedOrder.wrong === "Ichor does not know that.", `Unexpected refusal for quota order: ${JSON.stringify(refusedOrder)}`)

  // --- Part (b) & (d): Initial disconnected state, wrong login, rate limit, unreachable, redirect ---
  const initView = await fetchText("/quota", { headers: { cookie: ownerCookie } })
  need(initView.res.status === 200 && initView.res.headers.get("cache-control")?.includes("no-store"), "GET /quota missing 200 or no-store.")
  const iv = initView.json() as QuotaView
  need(iv.connected === false && iv.reading === false && iv.accounts.length === 0, `Unexpected initial QuotaView: ${initView.text}`)

  // Wrong credentials
  const wrongCred = await fetchText("/quota/login", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ user: FAKE_QUOTA_USER, password: "wrong-password-123" }),
  })
  need(wrongCred.res.status === 401 && /wrong/i.test(wrongCred.json().wrong), `Wrong login gave ${wrongCred.res.status}: ${wrongCred.text}`)
  need(!existsSync(`${home}/quota-login.json`), "Failed login must not write quota-login.json.")

  // Rate limited login (429 from gateway)
  fake.setMode("rate_limit_login")
  const limitedLogin = await fetchText("/quota/login", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }),
  })
  need(limitedLogin.res.status === 429 && /too many/i.test(limitedLogin.json().wrong), `Rate limited login gave ${limitedLogin.res.status}: ${limitedLogin.text}`)

  // Gateway unreachable / redirect to other host
  fake.setMode("redirect_other_host")
  const redirLogin = await fetchText("/quota/login", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }),
  })
  need(redirLogin.res.status === 502 && /not answer/i.test(redirLogin.json().wrong), `Redirect login gave ${redirLogin.res.status}: ${redirLogin.text}`)
  fake.setMode("ok")

  // --- Owner connects with valid credentials ---
  const connectedRes = await fetchText("/quota/login", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }),
  })
  need(connectedRes.res.status === 200, `Valid login failed: ${connectedRes.res.status} ${connectedRes.text}`)
  const cv = connectedRes.json() as QuotaView
  need(cv.connected === true && cv.reading === false && typeof cv.at === "number" && !cv.why, `Bad connected view: ${connectedRes.text}`)
  need(cv.accounts.length === 7, `Expected 7 accounts, got ${cv.accounts.length}`)

  const ann = cv.accounts.find(a => a.name === "ann@example.com")!
  const ben = cv.accounts.find(a => a.name === "ben@example.com")!
  const cora = cv.accounts.find(a => a.name === "cora@example.com")!
  const dan = cv.accounts.find(a => a.name === "dan@example.com")!
  const eva = cv.accounts.find(a => a.name === "eva@example.com")!
  const fay = cv.accounts.find(a => a.name === "fay@example.com")!
  const glm = cv.accounts.find(a => a.provider === "zai")!

  need(ann?.data?.weekly?.remainingPercent === 22 && ann.plan === "Max 20x", `Bad ann data: ${JSON.stringify(ann)}`)
  need(!ann.data?.windows?.some(w => w.id === "seven-day-fable"), "Fable 7d leaked into live response.")
  need(ben?.data?.weekly?.remainingPercent === 80 && ben.plan === "Pro", `Bad ben data: ${JSON.stringify(ben)}`)
  need(cora?.data?.resetCredits?.length === 2 && cora.statusMessage === "Token refreshed via (hidden) ok", `Bad cora data: ${JSON.stringify(cora)}`)
  need(dan?.data?.groups?.length === 1 && dan.plan === "Ultra", `Bad dan data: ${JSON.stringify(dan)}`)
  need(eva?.data?.weekly?.remainingPercent === 65 && eva.plan === "SuperGrok Heavy", `Bad eva data: ${JSON.stringify(eva)}`)
  need(fay?.disabled === true && fay.data === undefined, `Disabled account should not be probed by default: ${JSON.stringify(fay)}`)
  need(glm?.name === "GLM Coding Plan" && glm.data?.mcp?.remainingPercent === 82 && glm.data?.renewsAt === "2026-06-01", `Bad GLM data: ${JSON.stringify(glm)}`)

  // Verify 0600 permissions on both files
  const loginStat = statSync(`${home}/quota-login.json`)
  const lastStat = statSync(`${home}/quota-last.json`)
  need((loginStat.mode & 0o777) === 0o600, `quota-login.json mode is ${(loginStat.mode & 0o777).toString(8)}, want 600`)
  need((lastStat.mode & 0o777) === 0o600, `quota-last.json mode is ${(lastStat.mode & 0o777).toString(8)}, want 600`)

  // --- Refresh ONE account (only ann@example.com changes) ---
  fake.resetCounts()
  fake.setClaude1SevenDayUsed(50)
  const oneRes = await fetchText("/quota/refresh", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ key: ann.key }),
  })
  need(oneRes.res.status === 200, `Single refresh failed: ${oneRes.res.status}`)
  const oneView = oneRes.json() as QuotaView
  const annUpdated = oneView.accounts.find(a => a.key === ann.key)!
  need(annUpdated.data?.weekly?.remainingPercent === 50, `Single refresh did not update ann: ${JSON.stringify(annUpdated)}`)
  need(fake.counts.authFiles === 0 && fake.counts.apiCall === 2, `Single refresh probed too much: ${JSON.stringify(fake.counts)}`)

  // --- Refresh including disabled accounts ---
  const withDisRes = await fetchText("/quota/refresh", {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({ disabled: true }),
  })
  const withDisView = withDisRes.json() as QuotaView
  const fayProbed = withDisView.accounts.find(a => a.key === fay.key)!
  need(fayProbed.data?.weekly?.remainingPercent === 80, `disabled:true refresh did not probe disabled account: ${JSON.stringify(fayProbed)}`)

  // --- Concurrent refresh requests coalesce into one reading ---
  fake.resetCounts()
  fake.setDelayMs(80)
  const [concA, concB] = await Promise.all([
    fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" }),
    fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" }),
  ])
  fake.setDelayMs(0)
  need(concA.res.status === 200 && concB.res.status === 200 && fake.counts.authFiles === 1, `Concurrent refreshes did not coalesce: authFiles=${fake.counts.authFiles}`)

  // --- Expired session cookie re-logs in ONCE automatically ---
  fake.resetCounts()
  fake.expireSession()
  const reauthRes = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  need(reauthRes.res.status === 200 && reauthRes.json().connected === true && fake.counts.login === 1, `Expected 1 automatic re-login, counts=${JSON.stringify(fake.counts)}`)

  // --- Part (d): Single account failing keeps old numbers with old `at` + plain reason ---
  const reauthView = reauthRes.json() as QuotaView
  const danBeforeFail = reauthView.accounts.find(a => a.key === dan.key)!
  const goodCompleteAt = reauthView.at!
  await Bun.sleep(15)

  // 403 with Google verifyUrl on Antigravity
  fake.setFailAccount({ authIndex: FAKE_SECRETS.authIndexAg, status: 403, verifyUrl: "https://accounts.google.com/verify-test" })
  const agFailRes = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const agFailView = agFailRes.json() as QuotaView
  const danFailed = agFailView.accounts.find(a => a.key === dan.key)!
  need(
    danFailed.why === "This account has to sign in again." &&
    danFailed.needsSignIn === true &&
    danFailed.verifyUrl === "https://accounts.google.com/verify-test" &&
    danFailed.data?.groups?.length === 1 &&
    danFailed.at === danBeforeFail.at,
    `Bad Antigravity 403 handling: ${JSON.stringify(danFailed)}`,
  )
  need(agFailView.at === goodCompleteAt, "Partial failure must not overwrite QuotaView.at (last complete good reading).")
  const refreshedOthers = agFailView.accounts.filter(a => !a.disabled && a.key !== dan.key)
  need(
    refreshedOthers.length === 5 && refreshedOthers.every(a => !a.why && typeof a.at === "number" && a.at > goodCompleteAt),
    `Other accounts must advance their own at timestamp on partial failure: ${JSON.stringify(refreshedOthers.map(a => ({ name: a.name, at: a.at, why: a.why })))}`,
  )

  // 429 on ann (capture ann's timestamp right before failing ann)
  const annBeforeFail = agFailView.accounts.find(a => a.key === ann.key)!
  fake.setFailAccount({ authIndex: FAKE_SECRETS.authIndexClaude1, status: 429 })
  const ann429Res = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ key: ann.key }) })
  const ann429 = (ann429Res.json() as QuotaView).accounts.find(a => a.key === ann.key)!
  need(ann429.why === "Asked too often, try later." && ann429.data?.weekly?.remainingPercent === 50 && ann429.at === annBeforeFail.at, `Bad 429 handling: ${JSON.stringify(ann429)}`)

  // 500 on ann
  fake.setFailAccount({ authIndex: FAKE_SECRETS.authIndexClaude1, status: 500 })
  const ann500Res = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ key: ann.key }) })
  const ann500 = (ann500Res.json() as QuotaView).accounts.find(a => a.key === ann.key)!
  need(ann500.why === "Could not be read." && ann500.data?.weekly?.remainingPercent === 50 && ann500.at === annBeforeFail.at, `Bad 500 single-account handling: ${JSON.stringify(ann500)}`)
  fake.setFailAccount(null)

  // Restore clean complete reading before gateway failure tests
  const cleanRes = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const cleanView = cleanRes.json() as QuotaView
  need(!cleanView.why && typeof cleanView.at === "number" && cleanView.accounts.every(a => a.disabled || !a.why), "Clean refresh failed.")
  const savedGoodAt = cleanView.at!

  // --- Gateway returning 500 keeps all previous numbers & old `at` + plain reason ---
  fake.setMode("error_500")
  const gw500Res = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const gw500 = gw500Res.json() as QuotaView
  need(gw500.at === savedGoodAt && gw500.why === "Quota does not answer." && gw500.accounts.length === 7, `Bad gateway 500 view: ${gw500Res.text}`)
  need(gw500.accounts.find(a => a.key === ann.key)?.data?.weekly?.remainingPercent === 50, "Gateway 500 lost previous numbers.")

  // --- Gateway hanging times out quickly (via QUOTA_TIMEOUT_MS) and keeps old numbers + plain reason ---
  fake.setMode("hang")
  const tHang = Date.now()
  const hangRes = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const hangElapsed = Date.now() - tHang
  const hangView = hangRes.json() as QuotaView
  need(hangElapsed < 3_000, `Hanging gateway took too long: ${hangElapsed} ms`)
  need(hangView.at === savedGoodAt && /in time/i.test(hangView.why ?? "") && hangView.accounts.length === 7, `Bad hanging view: ${hangRes.text}`)

  // --- Saved login refused stops retrying so we never burn the 10-failure rate limit ---
  fake.resetCounts()
  fake.expireSession()
  fake.setMode("refuse_login")
  const refused1 = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const r1 = refused1.json() as QuotaView
  need(r1.connected === false && /refused/i.test(r1.why ?? "") && r1.at === savedGoodAt && r1.accounts.length === 7, `Bad refused login view: ${refused1.text}`)
  const loginsAfterRefusal = fake.counts.login
  need(loginsAfterRefusal === 1, `Expected exactly 1 login attempt before stopping, got ${loginsAfterRefusal}`)
  // Subsequent GET and POST /quota/refresh must NOT hit /login again!
  await fetchText("/quota", { headers: { cookie: ownerCookie } })
  await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  need(fake.counts.login === loginsAfterRefusal, `Ichor kept retrying refused login! counts.login=${fake.counts.login}`)

  // --- Restart Ichor with gateway DOWN: old numbers and old `at` survive from quota-last.json ---
  ownerWs.close()
  guestWs.close()
  app.kill()
  await app.exited

  fake.setMode("error_500")
  app = spawnIchor()
  await waitUp()

  const afterRestart = await fetchText("/quota", { headers: { cookie: ownerCookie } })
  const ar = afterRestart.json() as QuotaView
  need(ar.connected === true && ar.at === savedGoodAt && ar.accounts.length === 7, `Restart lost old numbers or timestamp: ${afterRestart.text}`)
  need(ar.accounts.find(a => a.key === ann.key)?.data?.weekly?.remainingPercent === 50, "Restart lost cached account data.")

  // Refresh while gateway is 500 after restart keeps old `at` and adds plain reason
  const afterRestartRef = await fetchText("/quota/refresh", { method: "POST", headers: ownerHeaders, body: "{}" })
  const arr = afterRestartRef.json() as QuotaView
  need(arr.at === savedGoodAt && arr.why === "Quota does not answer." && arr.accounts.length === 7, `Restart refresh lost cached numbers: ${afterRestartRef.text}`)

  // Check GET /quota triggers background read (reading: true) when data is > 60s old
  app.kill()
  await app.exited
  const staleAt = Date.now() - 120_000
  const staleDoc = JSON.parse(readFileSync(`${home}/quota-last.json`, "utf8")) as QuotaView
  staleDoc.at = staleAt
  staleDoc.tried = staleAt
  writeFileSync(`${home}/quota-last.json`, JSON.stringify(staleDoc), { mode: 0o600 })

  fake.setMode("ok")
  fake.setDelayMs(80)
  app = spawnIchor()
  await waitUp()

  const staleGet = await fetchText("/quota", { headers: { cookie: ownerCookie } })
  const sg = staleGet.json() as QuotaView
  need(sg.connected === true && sg.reading === true && sg.at === staleAt, `Stale GET /quota did not return immediately with reading:true: ${staleGet.text}`)
  fake.setDelayMs(0)
  let refreshedView: QuotaView | undefined
  for (let i = 0; i < 60; i++) {
    await Bun.sleep(25)
    const poll = (await fetchText("/quota", { headers: { cookie: ownerCookie } })).json() as QuotaView
    if (!poll.reading) { refreshedView = poll; break }
  }
  need(refreshedView && !refreshedView.why && (refreshedView.at ?? 0) > staleAt, `Background read after stale GET /quota did not finish: ${JSON.stringify(refreshedView)}`)

  // Verify lastQuota() reads persisted data cleanly in an isolated process
  const lastQuotaCheck = Bun.spawnSync(
    [process.execPath, "-e", 'const { lastQuota } = await import("./src/quota.ts"); const q = lastQuota(); if (!q || q.accounts.length !== 7 || !q.at) process.exit(2);'],
    { cwd: root, env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1" } },
  )
  need(lastQuotaCheck.exitCode === 0, `lastQuota() check failed with exit ${lastQuotaCheck.exitCode}: ${lastQuotaCheck.stderr.toString()}`)

  // Snapshot quota-last.json BEFORE forget for secret scan
  const lastJsonDisk = readFileSync(`${home}/quota-last.json`, "utf8")
  need((statSync(`${home}/quota-last.json`).mode & 0o777) === 0o600, "quota-last.json mode changed from 0600.")

  // --- Forget deletes login and last numbers ---
  const forgotRes = await fetchText("/quota/forget", { method: "POST", headers: ownerHeaders, body: "{}" })
  const fv = forgotRes.json() as QuotaView
  need(forgotRes.res.status === 200 && fv.connected === false && fv.reading === false && fv.accounts.length === 0 && fv.at === undefined, `Bad forget view: ${forgotRes.text}`)
  need(!existsSync(`${home}/quota-login.json`), "quota-login.json was not deleted on forget.")
  need(!existsSync(`${home}/quota-last.json`), "quota-last.json was not deleted on forget.")

  // Verify no quota secrets leaked into ichor.db, quota-last.json, HTTP responses, WS messages, or server logs
  app.kill()
  await app.exited
  await Bun.sleep(50)

  const dbCheck = new Database(`${home}/ichor.db`, { readonly: true })
  const dbDump = JSON.stringify(dbCheck.query("SELECT kind, id, json FROM docs").all())
  dbCheck.close()

  const allResponses = capturedResponses.join("\n")
  const allLogs = capturedLogs.join("\n")
  const allWs = JSON.stringify(ownerWs.told) + "\n" + JSON.stringify(guestWs.told)
  const secretList = [...Object.values(FAKE_SECRETS), FAKE_QUOTA_USER]

  for (const s of secretList) {
    need(!allResponses.includes(s), `Planted secret leaked in HTTP response: ${s}`)
    need(!allLogs.includes(s), `Planted secret leaked in server logs: ${s}`)
    need(!lastJsonDisk.includes(s), `Planted secret leaked in quota-last.json: ${s}`)
    need(!dbDump.includes(s), `Planted secret leaked in ichor.db: ${s}`)
    need(!allWs.includes(s), `Planted secret leaked over WebSocket: ${s}`)
  }

  console.log("Quota tests passed: parity (all 5 providers), owner flow, guest/no-session/bearer refusals, failure/hang/restart preservation, 0600 permissions, zero secret leaks.")
} catch (e) {
  code = 1
  console.error(e)
} finally {
  app.kill()
  await app.exited
  fake.stop()
  fakeTs.stop()
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
