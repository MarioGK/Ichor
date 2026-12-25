/**
 * Fast SSR checks for the Quota menu entry and dialog (picked up by `bun run check`).
 * Checks:
 * - Entry stands between Servers and Settings for the owner and is absent for a guest
 * - States: not connected, wrong login (keeps username), reading (keeps old numbers),
 *   all well (all 5 providers), one account failing (with Google verify link),
 *   all old with age & reason, offline, no accounts, 30 accounts with long names
 * - Numbers and words match src/quota-math.ts
 * - Unknown / absent numbers show "not known", never "0%"
 * - Expanded details show windows, pace analysis, token times, and omit left-out IDs
 * - Schedule renders weekly (14d) and session (3d) with forecast run-out & credit expiry
 * - quota.css uses only quota- classes and style.css CSS variables (no hex colours)
 */
process.env.TZ = "UTC"

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  accountHealthSummary,
  buildPacingAdvice,
  computeUseNextByProvider,
  computeWindowPacing,
  formatClock,
  type QuotaAccount,
  type QuotaProvider,
  type QuotaView,
} from "../../src/quota-math.ts"
import {
  buildAntigravityQuotaState,
  mergeXaiBilling,
  normalizeAuthFiles,
  parseAntigravityGroups,
  parseAntigravityTier,
  parseClaudeQuota,
  parseCodexQuota,
  parseXaiBillingConfig,
  parseZaiQuota,
} from "../../src/quota-parse.ts"
import { formatAgePhrase, formatStaleAge, latestReadAt, QuotaContent } from "../../src/web/quota.tsx"
import { Rail } from "../../src/web/game/menu.tsx"
import { buildFakeRawData, FAKE_SECRETS } from "../quota-fake.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const ROOT = join(import.meta.dir, "..", "..")
const NOW = Date.UTC(2026, 4, 10, 12, 0, 0) // 2026-05-10 12:00:00 UTC

// --- Build realistic 5-provider accounts from deploy/quota-fake.ts ---

function buildAllWellAccounts(nowMs = NOW): QuotaAccount[] {
  const raw = buildFakeRawData(nowMs, 78)
  const norm = normalizeAuthFiles(raw.authFiles, raw.credentials)
  const dataByEmail: Record<string, ReturnType<typeof parseClaudeQuota>> = {
    "ann@example.com": parseClaudeQuota(raw.claude1Usage, raw.claude1Profile),
    "ben@example.com": parseClaudeQuota(raw.claude2Usage, raw.claude2Profile),
    "cora@example.com": parseCodexQuota(
      raw.codexUsage,
      raw.codexSubs,
      raw.codexResetCredits,
      norm.find(a => a.displayName === "cora@example.com")!,
      nowMs,
    ),
    "dan@example.com": buildAntigravityQuotaState(
      parseAntigravityGroups(raw.agQuotaSummary),
      parseAntigravityTier(raw.agLoadCodeAssist),
    ),
    "eva@example.com": mergeXaiBilling(
      parseXaiBillingConfig(raw.xaiBillingCredits),
      parseXaiBillingConfig(raw.xaiBillingMonthly),
      raw.xaiUser,
      raw.xaiSettings,
    )!,
    "GLM Coding Plan": parseZaiQuota(raw.zaiQuota),
  }

  return norm.map(a => {
    const data = a.disabled ? undefined : dataByEmail[a.displayName]
    return {
      key: a.key,
      provider: a.provider,
      name: a.displayName,
      plan: data?.planLabel ?? undefined,
      planTier: data?.planTier,
      disabled: a.disabled,
      status: a.status,
      statusMessage: a.statusMessage ?? undefined,
      at: data ? nowMs - 120_000 : undefined,
      lastRefreshMs: a.lastRefreshMs ?? undefined,
      tokenExpiresMs: a.tokenExpiresMs ?? undefined,
      data,
    }
  })
}

const baseProps = {
  nowMs: NOW,
  activeView: "overview" as const,
  mode: "weekly" as const,
  providerFilter: "all" as const,
  showDisabled: false,
  timelineOffset: 0,
  expandedKeys: new Set<string>(),
  expandedLanes: new Set<string>(),
  refreshingKey: null,
  onClose: () => {},
}

// 1. Rail: Quota stands between Servers and Settings for owner, and is missing for a guest.
{
  const ownerHtml = renderToStaticMarkup(createElement(Rail, { route: { name: "home", at: "home", id: "", view: "", quest: "", matched: true } }))
  const iServers = ownerHtml.indexOf(">Servers<")
  const iQuota = ownerHtml.indexOf(">Quota<")
  const iSettings = ownerHtml.indexOf(">Settings<")
  need(iServers > 0, "Owner Rail missing Servers entry.")
  need(iQuota > iServers, "Owner Rail Quota entry must appear after Servers.")
  need(iSettings > iQuota, "Owner Rail Quota entry must appear before Settings.")
  need(ownerHtml.includes('aria-haspopup="dialog"'), "Quota entry must be a button opening a dialog.")

  // Guest check in an isolated Bun subprocess mocking live.ts with role="guest".
  const guestCheck = Bun.spawnSync([
    process.execPath,
    "-e",
    `
      import { mock } from "bun:test";
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      mock.module(${JSON.stringify(join(ROOT, "src/web/live.ts"))}, () => ({
        useLive: () => ({
          server: [], project: [], message: [], quest: [], task: [], leader: [], tavern: [], user: [],
          room: [{ id: "r1", name: "Guest Room", owner: "owner", members: ["g1"], gods: [], at: 1 }],
          media: [], routine: [], habit: [], schedule: [], settings: [],
          state: "open", seen: true, wrong: "", note: "", speech: false, here: {}, update: false,
          first: {}, version: "test", hellos: 1,
          me: { id: "g1", name: "Guest", email: "guest@example.com", role: "guest", at: 1, seen: 1 },
        }),
        order: () => false,
        holds: new Set(),
        useAllTasks: () => [],
        clearNotice: () => {}, clearWrong: () => {},
        useProjectLogoId: () => undefined,
        useRole: () => "guest",
      }));
      const { Rail } = await import(${JSON.stringify(join(ROOT, "src/web/game/menu.tsx"))});
      const html = renderToStaticMarkup(createElement(Rail, { route: { name: "home", at: "home", id: "", view: "", quest: "", matched: true } }));
      if (html.includes("Quota")) { console.error("Guest Rail rendered Quota!"); process.exit(1); }
      if (!html.includes("Settings")) { console.error("Guest Rail missing Settings!"); process.exit(1); }
      if (html.includes("Servers")) { console.error("Guest Rail rendered Servers!"); process.exit(1); }
    `,
  ], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  need(guestCheck.exitCode === 0, `Guest Rail check failed: ${guestCheck.stderr.toString()}`)
}

// 2. Not connected yet + wrong login preserves username.
{
  const html = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: { connected: false, reading: false, accounts: [] },
    loginUser: "mario",
    loginError: "Wrong username or password.",
  }))
  need(html.includes('autoComplete="username"') || html.includes('autocomplete="username"'), "Missing username autocomplete.")
  need(html.includes('autoComplete="current-password"') || html.includes('autocomplete="current-password"'), "Missing current-password autocomplete.")
  need(html.includes('value="mario"'), "Wrong login did not keep the username.")
  need(html.includes("Wrong username or password."), "Wrong login did not show error message.")
  need(html.includes(">Connect<"), "Missing Connect button.")
  need(html.includes("Ichor keeps this login on its server and never shows it again."), "Missing server-storage privacy note.")
  need(!html.includes("Disconnect"), "Not-connected view must not show Disconnect.")
}

// 3. Reading state: initial loading AND connected reading keeps old numbers visible.
{
  const initialHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: null,
    loadingInitial: true,
  }))
  need(initialHtml.includes("Reading Quota…"), "Initial reading state missing status text.")

  const accounts = buildAllWellAccounts(NOW)
  const readingHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: { connected: true, reading: true, at: NOW - 120_000, accounts },
  }))
  need(readingHtml.includes("Reading…"), "Reading state missing Reading indicator.")
  need(readingHtml.includes("Read 2 min ago"), "Reading state should keep previous read age.")
  need(readingHtml.includes("ann@example.com") && readingHtml.includes("ben@example.com"), "Reading state must keep old numbers visible.")
}

// 4. All well: all 5 providers, numbers & words match quota-math.ts, expanded details, no secrets.
{
  const accounts = buildAllWellAccounts(NOW)
  const view: QuotaView = { connected: true, reading: false, at: NOW - 120_000, accounts }
  const stats = accountHealthSummary(accounts)
  const visible = accounts.filter(a => !a.disabled)
  const useNext = computeUseNextByProvider(visible, "weekly", NOW)
  const advice = buildPacingAdvice(visible, "weekly", NOW)
  const ann = accounts.find(a => a.name === "ann@example.com")!
  const annPace = computeWindowPacing(ann.data!.weekly!, NOW)!

  const expanded = new Set<string>(visible.map(a => a.key))
  const html = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view,
    expandedKeys: expanded,
  }))

  // Summary matches accountHealthSummary
  need(html.includes(`${stats.active} active`), `Expected "${stats.active} active"`)
  need(html.includes(`${stats.warning} low`), `Expected "${stats.warning} low"`)
  need(html.includes(`${stats.critical} critical`), `Expected "${stats.critical} critical"`)
  need(html.includes(`${stats.errors} not readable`), `Expected "${stats.errors} not readable"`)
  need(html.includes("Read 2 min ago"), "Expected 'Read 2 min ago'.")

  // Use Next matches computeUseNextByProvider
  for (const [prov, pick] of useNext.entries()) {
    need(html.includes(`${pick.remaining}% left`), `Missing Use Next remaining ${pick.remaining}% left for ${prov}.`)
    if (pick.pacing) {
      need(html.includes(pick.pacing.safeBudgetText), `Missing Use Next safe budget ${pick.pacing.safeBudgetText} for ${prov}.`)
    }
  }

  // Suggested shift matches buildPacingAdvice
  need(advice.shifts.length > 0, "Expected at least one pacing shift in fixture.")
  need(html.includes("Shift suggested") && html.includes(advice.shifts[0]!.deltaText), "Missing suggested shift delta text.")

  // Pacing words & numbers match computeWindowPacing
  need(html.includes(annPace.statusLabel), `Missing pace status label "${annPace.statusLabel}".`)
  need(html.includes(annPace.safeBudgetText), `Missing pace safe budget "${annPace.safeBudgetText}".`)
  need(html.includes(annPace.projectionText), `Missing pace forecast "${annPace.projectionText}".`)

  // Extra limits, credits, reset credits, MCP allowance, renewal
  need(html.includes("Extra $12.50/$50.00"), "Missing Claude extra usage pill.")
  need(html.includes("2 reset grants"), "Missing Claude reset grants pill.")
  need(html.includes("2 reset credits"), "Missing Codex reset credits pill.")
  need(html.includes("Credits $18.50"), "Missing Codex credit balance pill.")
  need(html.includes("MCP 82%"), "Missing GLM MCP allowance pill.")
  need(html.includes("Renews 2026-06-01"), "Missing GLM renewal date.")
  need(html.includes("Monthly $1080/$1500"), "Missing xAI monthly allowance pill.")
  need(html.includes("Prepaid $100"), "Missing xAI prepaid balance pill.")
  need(html.includes("Gemini 2.5 Pro"), "Missing Antigravity Gemini group.")
  need(!html.includes("Claude 3P"), "Third-party Antigravity group must not appear.")

  // Expanded details: all windows, pace analysis, token times, single-account refresh, Disconnect
  need(html.includes("All windows") && html.includes("Pace analysis"), "Expanded details missing sections.")
  need(html.includes("Last token refresh") && html.includes("Token expiry"), "Expanded details missing token times.")
  need(html.includes("Refresh this account"), "Expanded details missing single-account refresh button.")
  need(html.includes("Disconnect"), "Missing Disconnect control.")

  // No technical IDs or fake secrets
  for (const [k, secret] of Object.entries(FAKE_SECRETS)) {
    need(!html.includes(secret), `Rendered HTML leaked fake secret ${k}!`)
  }
  need(!html.includes("Credential file") && !html.includes("Auth index") && !html.includes("Project ID"), "Left-out technical identifier labels must not appear.")

  // Schedule view (weekly 14d & session 3d)
  const schedWeeklyHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view,
    activeView: "schedule",
    mode: "weekly",
    expandedLanes: new Set([ann.key]),
  }))
  need(schedWeeklyHtml.includes("14 days") && schedWeeklyHtml.includes("Earlier") && schedWeeklyHtml.includes("Today") && schedWeeklyHtml.includes("Later"), "Weekly schedule missing range/nav controls.")
  need(schedWeeklyHtml.includes("quota-day-list") && schedWeeklyHtml.includes("quota-timeline"), "Schedule missing desktop timeline or mobile day-list.")
  need(schedWeeklyHtml.includes("Runs out") || schedWeeklyHtml.includes("Forecast run-out"), "Weekly schedule missing forecast run-out for over-paced ann.")
  need(schedWeeklyHtml.includes("Reset credit expires"), "Weekly schedule missing Codex reset credit expiry.")

  const schedSessionHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view,
    activeView: "schedule",
    mode: "session",
  }))
  need(schedSessionHtml.includes("3 days"), "Session schedule missing 3 days label.")
}

// 5. One account failing (with Google verify link and stale cached age) + unknown numbers NEVER shown as 0.
{
  const accounts = buildAllWellAccounts(NOW)
  const danIdx = accounts.findIndex(a => a.name === "dan@example.com")
  const verifyUrl = "https://accounts.google.com/v3/signin?flow=quota"
  const twoDaysAgo = NOW - 2 * 86_400_000
  const justNow = NOW - 5_000
  const partialAccounts = accounts.map((a, idx) => {
    if (idx === danIdx) {
      return {
        ...a,
        why: "This account has to sign in again.",
        needsSignIn: true,
        verifyUrl,
        at: twoDaysAgo,
      }
    }
    return a.disabled ? a : { ...a, at: justNow }
  })
  const partialView: QuotaView = {
    connected: true,
    reading: false,
    at: twoDaysAgo,
    tried: justNow,
    accounts: partialAccounts,
  }
  need(latestReadAt(partialView) === justNow, `latestReadAt must return newest account reading (${justNow}), got ${latestReadAt(partialView)}`)
  const partialHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: partialView,
    expandedKeys: new Set([partialAccounts[danIdx]!.key]),
  }))
  need(partialHtml.includes("Read just now"), "Header must show 'Read just now' when other accounts refreshed and only one failed.")
  need(!partialHtml.includes("Read 2 days ago"), "Header must not show stale 2-day age when other accounts refreshed just now.")
  need(partialHtml.includes("This account has to sign in again."), "Failing account missing reason.")
  need(partialHtml.includes(verifyUrl) && partialHtml.includes("Verify Google account"), "Failing Antigravity account missing Google verification link.")
  need(partialHtml.includes(formatStaleAge(twoDaysAgo, NOW)), "Failing account missing its own 2-day stale age phrase.")
  need(partialHtml.includes("1 not readable"), "Health summary missing 1 not readable.")

  // When every account failed and none moved forward, header keeps the old age.
  const allOldView: QuotaView = {
    connected: true,
    reading: false,
    at: twoDaysAgo,
    tried: justNow,
    accounts: accounts.filter(a => !a.disabled).map(a => ({ ...a, at: twoDaysAgo, why: "Could not be read." })),
  }
  need(latestReadAt(allOldView) === twoDaysAgo, "latestReadAt must keep old age when no account refreshed.")
  const allOldHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: allOldView,
  }))
  need(allOldHtml.includes("Read 2 days ago"), "Header must keep 'Read 2 days ago' when every account failed.")

  const unknownAcct: QuotaAccount = {
    key: "1234567890abcdef12345678",
    provider: "claude",
    name: "mystery@example.com",
    disabled: false,
    status: "active",
    at: NOW - 60_000,
    data: {
      provider: "claude",
      fiveHour: {
        id: "five-hour",
        label: "5-hour session",
        usedPercent: null,
        remainingPercent: null,
        resetAtMs: null,
        periodHours: 5,
        windowSeconds: 18000,
      },
      weekly: {
        id: "seven-day",
        label: "7-day limit",
        usedPercent: null,
        remainingPercent: null,
        resetAtMs: null,
        periodHours: 168,
        windowSeconds: 604800,
      },
      windows: [
        {
          id: "seven-day",
          label: "7-day limit",
          usedPercent: null,
          remainingPercent: null,
          resetAtMs: null,
          periodHours: 168,
          windowSeconds: 604800,
        },
      ],
    },
  }
  const html = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: { connected: true, reading: false, at: NOW - 120_000, accounts: [{ ...partialAccounts[danIdx]!, data: undefined }, unknownAcct] },
    expandedKeys: new Set([partialAccounts[danIdx]!.key, unknownAcct.key]),
  }))
  need(html.includes("not known"), "Unknown number must be shown as 'not known'.")
  need(!html.includes(">0%<") && !html.includes("0% left"), "Unknown/absent number must NEVER be shown as 0%.")
}

// 6. All old with age & reason + offline state + Ichor unreachable on open (with & without cached numbers).
{
  const accounts = buildAllWellAccounts(NOW)
  const oldAt = NOW - 3 * 3_600_000
  const staleHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    offline: true,
    netError: "No connection to Ichor right now.",
    onRetry: () => {},
    view: {
      connected: true,
      reading: false,
      at: oldAt,
      tried: NOW - 5_000,
      why: "Quota does not answer.",
      accounts: accounts.map(a => (a.at !== undefined ? { ...a, at: oldAt } : a)),
    },
  }))
  need(staleHtml.includes("Quota does not answer."), "Stale state missing gateway error reason.")
  need(staleHtml.includes("No connection to Ichor right now."), "Offline state missing Ichor disconnection message.")
  need(
    staleHtml.indexOf("No connection to Ichor right now.") === staleHtml.lastIndexOf("No connection to Ichor right now."),
    "Offline + netError must not duplicate 'No connection to Ichor right now.'.",
  )
  need(staleHtml.includes("Try again"), "Offline/unreachable cached view missing Try again button.")
  need(!staleHtml.includes("Sign in to your Quota gateway"), "Offline cached view must not show login form.")
  const expectedAge = `These are from ${formatClock(oldAt)}, 3 hours ago.`
  need(staleHtml.includes(expectedAge), `Expected stale age "${expectedAge}" in banner.`)
  need(formatAgePhrase(NOW - 10_000, NOW) === "just now", "formatAgePhrase just now mismatch")
  need(formatAgePhrase(NOW - 120_000, NOW) === "2 min ago", "formatAgePhrase minutes mismatch")
  need(formatAgePhrase(oldAt, NOW) === "3 hours ago", "formatAgePhrase hours mismatch")
  need(formatAgePhrase(NOW - 2 * 86_400_000, NOW) === "2 days ago", "formatAgePhrase days mismatch")

  // Ichor unreachable on first open (view is null, no saved numbers yet): must NOT say Not connected or show login form.
  const unreachableEmptyHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: null,
    loadingInitial: false,
    netError: "Ichor is restarting.",
    onRetry: () => {},
  }))
  need(unreachableEmptyHtml.includes("Ichor not reachable"), "Unreachable header must say 'Ichor not reachable'.")
  need(!unreachableEmptyHtml.includes("Not connected"), "Unreachable dialog must NOT say 'Not connected'.")
  need(unreachableEmptyHtml.includes("Ichor is not reachable") && unreachableEmptyHtml.includes("Ichor is restarting."), "Unreachable dialog missing plain message.")
  need(unreachableEmptyHtml.includes("Try again"), "Unreachable dialog missing Try again button.")
  need(
    !unreachableEmptyHtml.includes("Sign in to your Quota gateway") &&
    !unreachableEmptyHtml.includes('name="password"') &&
    !unreachableEmptyHtml.includes(">Connect<"),
    "Unreachable dialog must NOT show Quota gateway login form.",
  )
}

// 7. No accounts state.
{
  const emptyHtml = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: { connected: true, reading: false, at: NOW, accounts: [] },
  }))
  need(emptyHtml.includes("No accounts yet"), "Empty accounts state missing heading.")
}

// 8. Many accounts (30 accounts, including very long account names).
{
  const providers: QuotaProvider[] = ["claude", "codex", "antigravity", "xai", "zai"]
  const many: QuotaAccount[] = Array.from({ length: 30 }, (_, i) => {
    const provider = providers[i % providers.length]!
    const rem = (i * 13 + 7) % 100
    return {
      key: `${(i + 1).toString(16).padStart(24, "0")}`,
      provider,
      name: i === 0
        ? "very-long-account-name-without-spaces-for-overflow-verification-1234567890@sub.organization.example.com"
        : `account-${i + 1}@example.com`,
      plan: i % 3 === 0 ? "Max 20x" : "Pro",
      planTier: i % 3 === 0 ? "flagship" : "standard",
      disabled: false,
      status: "active",
      at: NOW - 60_000,
      data: {
        provider,
        fiveHour: {
          id: "five-hour",
          label: "5-hour session",
          usedPercent: 100 - rem,
          remainingPercent: rem,
          resetAtMs: NOW + 2 * 3_600_000,
          periodHours: 5,
          windowSeconds: 18000,
        },
        weekly: {
          id: "seven-day",
          label: "7-day limit",
          usedPercent: 100 - rem,
          remainingPercent: rem,
          resetAtMs: NOW + 72 * 3_600_000,
          periodHours: 168,
          windowSeconds: 604800,
        },
        windows: [],
      },
    }
  })
  const html30 = renderToStaticMarkup(createElement(QuotaContent, {
    ...baseProps,
    view: { connected: true, reading: false, at: NOW - 60_000, accounts: many },
  }))
  need(html30.includes("30 active"), "30-account state missing '30 active'.")
  need(html30.includes("account-30@example.com"), "30-account state missing 30th account.")
  need(html30.includes("very-long-account-name-without-spaces"), "30-account state missing long account name.")
}

// 9. CSS hygiene: all class selectors in quota.css start with .quota- and use only style.css variables (no raw hex colours).
{
  const css = readFileSync(join(ROOT, "src/web/quota.css"), "utf8")
  const rawHex = css.match(/#[0-9a-fA-F]{3,8}\b/g)
  need(!rawHex, `src/web/quota.css must use only style.css colour variables, found hex colours: ${rawHex?.join(", ")}`)
  const classMatches = [...css.matchAll(/(?:^|[\s,>+~(:])\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)].map(m => m[1]!)
  const badClass = classMatches.filter(c => !c.startsWith("quota-"))
  need(badClass.length === 0, `src/web/quota.css has non-quota- class selectors: ${badClass.join(", ")}`)
}

console.log("All Quota page SSR checks passed (owner/guest rail, login, reading, 5 providers, failing+verify, stale+offline, empty, 30 accounts, unknown!=0, CSS audit).")
