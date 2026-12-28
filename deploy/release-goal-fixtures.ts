/**
 * Unit, SSR, static safety, and headless Chromium verification for ReleaseGoal:
 *   src/web/game/release-goal.tsx, src/web/game/release-goal.css
 *
 * Covers:
 * - Pure helpers (readGoalView, formatting, verdict metadata)
 * - SSR markup for idle, denied, loading, error, attach, empty catalog, waiting,
 *   scheduled, all 6 verdicts, refused selection preservation, and long labels
 * - Guest isolation on QuestPageView
 * - Chromium tests via deploy/page-kit.ts (requires Chromium):
 *   - Authorized attachment & duplicate-submit guard
 *   - Selection preservation after POST refusal
 *   - Stale-response discarding on identity/session switch
 *   - Immediate cleanup on 401/403/404 and canRead loss
 *   - Due-time revalidation without looping
 *   - Reproducible fixture states at 360x640, 390x844, and 1440x900
 *     (no horizontal overflow, >=44px targets, >=16px input text, no "Judge")
 *
 * Pass `--pairs` on the review host for pre-feature/quest pairs in ~/ichor/shots.
 * Pass `--shots DIR` to save screenshots of the fixture gallery.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { isPage } from "../src/address.ts"
import type { GoalView } from "../src/release-metrics.ts"
import { QuestPageView, synthQuestAgents } from "../src/web/game/quest.tsx"
import type { GoalVerdict, ReleaseGoalViewState } from "../src/web/game/release-goal.tsx"
import { fakeLive, god, part, quest } from "./fake-live.ts"
import { findChromium, serveModule, withPage } from "./page-kit.ts"
import { byKey, leaders, NOW, project, tasks as sampleTasks } from "./made-up.ts"

const REPO = resolve(import.meta.dir, "..")
// Check the quest page before loading modules absent from the pre-feature checkout.
const questPage = await Bun.file(resolve(REPO, "src/web/game/quest.tsx")).text()
assert.ok(/<ReleaseGoal\b/.test(questPage), "The quest page must render the release goal")

const { approvedMetrics } = await import("../src/release-metrics.ts")
const {
  formatGoalDate,
  formatMetricValue,
  formatSampleCount,
  formatWindowRange,
  readGoalView,
  ReleaseGoalView,
  verdictMeta,
} = await import("../src/web/game/release-goal.tsx")

const BASE_FROM = Date.UTC(2026, 11, 14)
const BASE_TO = Date.UTC(2026, 11, 21)
const OUT_FROM = Date.UTC(2026, 11, 21)
const OUT_TO = Date.UTC(2026, 11, 28)
const DUE_AT = OUT_TO

const SAMPLE_OPTIONS = approvedMetrics.map(({ id, label, unit }) => ({ id, label, unit }))
const WAITING = { metric: "working-ms", verdict: "waiting" } satisfies GoalView
const SCHEDULED = {
  metric: "working-ms", verdict: "scheduled", deliveredAt: BASE_TO, dueAt: DUE_AT,
  baseline: { from: BASE_FROM, to: BASE_TO, value: 180, n: 420 },
} satisfies GoalView

function resultGoal(verdict: GoalVerdict): GoalView {
  const missing = verdict === "missing"
  return {
    ...SCHEDULED,
    verdict,
    baseline: { ...SCHEDULED.baseline, value: missing ? null : 180, n: missing ? 0 : 420 },
    outcome: {
      from: OUT_FROM, to: OUT_TO,
      value: missing ? null : verdict === "worse" ? 220 : verdict === "inconclusive" ? 179 : 140,
      n: missing ? 0 : verdict === "low-sample" ? 6 : 465,
    },
  }
}

function renderView(state: ReleaseGoalViewState, connected = true): string {
  return renderToStaticMarkup(
    createElement(ReleaseGoalView, {
      state,
      connected,
      onSelectMetric: () => {},
      onAttach: () => {},
      onRetry: () => {},
    }),
  )
}

const ALL_VERDICTS: readonly GoalVerdict[] = [
  "improved",
  "worse",
  "missing",
  "low-sample",
  "inconclusive",
  "unavailable",
]

const CAUSAL_PHRASES = /\b(?:caused by|because of this release|proves? (?:that )?this release|directly caused)\b/i

// 1. PURE HELPERS
{
  const mapped = readGoalView(resultGoal("improved"), SAMPLE_OPTIONS)
  assert.equal(mapped.metric, "working-ms")
  assert.equal(mapped.label, "Shorter working time for comparable delivered quests")
  assert.equal(mapped.baseline?.n, 420)
  assert.equal(mapped.outcome?.n, 465)
  assert.equal(approvedMetrics[0]!.minimum, 7)
  const unknown = readGoalView({ ...resultGoal("improved"), metric: "unknown" }, SAMPLE_OPTIONS)
  assert.equal(unknown.verdict, "unavailable")
  assert.equal(unknown.baseline, undefined)
  assert.equal(unknown.outcome, undefined)
  assert.equal(mapped.baseline?.unit, "ms")
  assert.equal(mapped.outcome?.unit, "ms")
  assert.equal(mapped.verdict, "improved")

  assert.equal(formatMetricValue(4.8, "%"), "4.8%")
  assert.equal(formatMetricValue(180, "ms"), "180 ms")
  assert.equal(formatMetricValue(1.25, "s"), "1.25 s")
  assert.equal(formatMetricValue(null, "%"), "No value")
  assert.equal(formatSampleCount(0), "0 samples")
  assert.equal(formatSampleCount(1), "1 sample")
  assert.equal(formatSampleCount(42), "42 samples")
  assert.equal(formatGoalDate(DUE_AT), "28 Dec 2026 UTC")
  assert.equal(formatWindowRange(BASE_FROM, BASE_TO), "14 Dec – 21 Dec 2026 UTC")
  assert.match(
    formatWindowRange(Date.UTC(2026, 11, 28), Date.UTC(2027, 0, 4)),
    /2026 – 4 Jan 2027 UTC$/,
  )

  for (const verdict of ALL_VERDICTS) {
    const meta = verdictMeta(verdict)
    assert.notEqual(meta.tone, "you", `Verdict ${verdict} must never use gold (tone="you")`)
    assert.doesNotMatch(`${meta.label} ${meta.summary}`, /\bjudge\b/i, `Verdict ${verdict} must not say Judge`)
    assert.doesNotMatch(meta.summary, CAUSAL_PHRASES, `Verdict ${verdict} must avoid causal claims`)
  }
}

// 2. SSR CHECKS FOR EVERY STATE & VERDICT
{
  const base: ReleaseGoalViewState = {
    status: "ready",
    options: SAMPLE_OPTIONS,
    goal: null,
    canAttach: true,
    draftMetric: "",
    submitting: false,
  }

  assert.equal(renderView({ ...base, status: "idle" }), "")
  assert.equal(renderView({ ...base, status: "denied" }), "")
  assert.equal(renderView({ ...base, canAttach: false, goal: null }), "")

  const loadingHtml = renderView({ ...base, status: "loading", canAttach: false, goal: null })
  assert.match(loadingHtml, /role="status"/)
  assert.match(loadingHtml, /data-state="loading"/)

  const errHtml = renderView({ ...base, status: "error", canAttach: false, goal: null, loadError: "Temporary error." })
  assert.match(errHtml, /role="alert"/)
  assert.match(errHtml, /Retry/)

  const attachHtml = renderView(base)
  assert.match(attachHtml, /Shorter working time for comparable delivered quests/)
  assert.doesNotMatch(attachHtml, /Abandoned uploads/)
  assert.match(attachHtml, /Attach goal/)
  assert.doesNotMatch(attachHtml, /data-tone="you"/)
  assert.doesNotMatch(attachHtml, /\bjudge\b/i)

  const refusedHtml = renderView({
    ...base,
    draftMetric: "working-ms",
    submitError: "Metric is no longer approved.",
  })
  assert.match(refusedHtml, /Metric is no longer approved\./)
  assert.match(refusedHtml, /<input(?=[^>]*value="working-ms")(?=[^>]*checked="")/)

  const emptyCatalogHtml = renderView({ ...base, options: [] })
  assert.match(emptyCatalogHtml, /No approved metrics are available/)
  assert.doesNotMatch(emptyCatalogHtml, /<input/)

  const waitingHtml = renderView({
    ...base,
    goal: readGoalView(WAITING, SAMPLE_OPTIONS),
  })
  assert.match(waitingHtml, /Waiting for delivery/)
  assert.match(waitingHtml, /data-state="waiting"/)

  const scheduledHtml = renderView({
    ...base,
    goal: readGoalView(SCHEDULED, SAMPLE_OPTIONS),
  })
  assert.match(scheduledHtml, /28 Dec 2026 UTC/)
  assert.match(scheduledHtml, /Before delivery/)
  assert.match(scheduledHtml, /180 ms/)
  assert.match(scheduledHtml, /420 samples/)

  for (const verdict of ALL_VERDICTS) {
    const html = renderView({
      ...base,
      goal: readGoalView(resultGoal(verdict), SAMPLE_OPTIONS),
    })
    if (verdict === "low-sample") assert.match(html, /At least 7 samples/)
    if (verdict === "improved") assert.match(html, /140 ms/)
    if (verdict === "missing") assert.match(html, /No value/)
    assert.match(html, new RegExp(`data-verdict="${verdict}"`))
    assert.doesNotMatch(html, /data-tone="you"/, `Verdict ${verdict} rendered gold tone`)
    assert.doesNotMatch(html, /\bjudge\b/i, `Verdict ${verdict} leaked Judge wording`)
    assert.doesNotMatch(html, CAUSAL_PHRASES, `Verdict ${verdict} made causal claim`)
    assert.match(html, /14 Dec – 21 Dec 2026 UTC/)
    assert.match(html, /21 Dec – 28 Dec 2026 UTC/)
  }

  const longLabelHtml = renderView({
    ...base,
    goal: {
      ...readGoalView(resultGoal("inconclusive"), SAMPLE_OPTIONS),
      label: "Checkout_abandonment_rate_after_payment_verification_retry_flow_with_very_long_unbroken_identifier",
    },
  })
  assert.match(longLabelHtml, /Checkout_abandonment_rate_after_payment_verification_retry_flow/)

  // Guest QuestPageView isolation
  const deliveredQuest = byKey.delivered!
  const qTasks = sampleTasks.filter(t => t.quest === deliveredQuest.id)
  const guestHtml = renderToStaticMarkup(
    createElement(QuestPageView, {
      q: deliveredQuest,
      tasks: qTasks,
      project,
      leaders,
      users: [],
      media: [],
      guest: true,
      backTo: "#/",
      backLabel: "Back",
      backShort: "Back",
      now: NOW,
      tell: () => true,
      agents: synthQuestAgents(deliveredQuest, qTasks),
    }),
  )
  assert.doesNotMatch(guestHtml, /data-release-goal/)
}

// 3. STATIC SAFETY CHECKS
{
  const css = await Bun.file(resolve(REPO, "src/web/game/release-goal.css")).text()
  const tsx = await Bun.file(resolve(REPO, "src/web/game/release-goal.tsx")).text()
  assert.doesNotMatch(css, /prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light/)
  assert.match(css, /var\(--tap\)/)
  assert.match(css, /var\(--size-4\)/)
  assert.match(css, /overflow-wrap:\s*anywhere/)
  assert.match(tsx, /credentials:\s*"same-origin"/)
  assert.match(tsx, /cache:\s*"no-store"/)
  assert.doesNotMatch(tsx, /\b(?:localStorage|sessionStorage|indexedDB)\b/)
  assert.doesNotMatch(tsx, /tone="you"/)
}

// 4. CHROMIUM INTERACTIVE & VISUAL FIXTURE TESTS
const viewports = [
  { name: "360", width: 360, height: 640, mobile: true },
  { name: "390", width: 390, height: 844, mobile: true },
  { name: "1440", width: 1440, height: 900, mobile: false },
] as const

// The proof worker discards its private HOME. Run the same command on the
// review host to retain the pairs for image inspection.
async function pairs() {
  assert.ok(findChromium(), "Release goal pairs require Chromium")
  const base = mkdtempSync(join(tmpdir(), "ichor-rg-before-"))
  try {
    // Main already contains the goal. Compare with the parent of its first UI commit.
    const before = "74faacdf8308b1c03686316194f190e054335062ba927426882f1909a5c43a39"
    mkdirSync(join(homedir(), "ichor", "shots"), { recursive: true })
    const after = (await Bun.$`git rev-parse HEAD`.cwd(REPO).text()).trim()
    await Bun.$`git archive ${before} src deploy/fake-live.ts deploy/side.ts package.json tsconfig.json | tar -x -C ${base}`.cwd(REPO)
    symlinkSync(join(REPO, "node_modules"), join(base, "node_modules"), "dir")
    assert.doesNotMatch(await Bun.file(join(base, "src/web/game/quest.tsx")).text(), /<ReleaseGoal\b/)
    const old: typeof fakeLive = (await import(join(base, "deploy/fake-live.ts"))).fakeLive
    const workspace = "lantern"
    const docs = {
      project: [god(workspace)],
      quest: [
        quest(1, workspace, "working", { title: "Show weekly totals", at: DUE_AT - 3600000, events: [] }),
        quest(2, workspace, "delivered", { title: "Save report drafts", built: "Reports keep unsent changes.",
          at: BASE_TO - 3600000, ended: BASE_TO, events: [{ at: BASE_TO, what: "delivered" }] }),
      ],
      task: [part(1, 1, "running"), part(2, 1, "done")],
    }
    const replies = {
      "/release-goal/q1": { options: SAMPLE_OPTIONS, canAttach: true, goal: null },
      "/release-goal/q2": { options: SAMPLE_OPTIONS, canAttach: false, goal: resultGoal("improved") },
    }
    // The fetch stub below would otherwise hide a goal endpoint routed as a workspace page.
    for (const path of Object.keys(replies)) {
      assert.equal(isPage(path), false, `${path} must bypass the app shell`)
    }
    for (const [stage, revision, serve] of [["before", before, old], ["after", after, fakeLive]] as const) {
      const app = await serve(structuredClone(docs))
      try {
        await withPage(async page => {
          await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
            const replies = ${JSON.stringify(replies)}, request = window.fetch.bind(window)
            Date.now = () => ${DUE_AT}
            window.fetch = (url, opts) => Object.hasOwn(replies, url) && opts?.method === "GET"
              ? Promise.resolve(Response.json(replies[url])) : request(url, opts)
          })()` })
          for (const vp of viewports) {
            await page.setViewport({ ...vp, scale: vp.mobile ? 2 : 1, touch: vp.mobile })
            for (const [n, scene, expected] of [[1, "attach", "[data-state=attach] input[name=metric]"], [2, "result", "[data-verdict=improved]"]] as const) {
              await page.goto(`${app.url}/${workspace}/${n}`)
              const root = `main[data-quest=q${n}]`
              const target = stage === "before" ? (n === 1 ? ".gq-col-pulse > .gq-fold" : ".gq-victory-shell > .gq-fold") : expected
              const selector = JSON.stringify(`${root} ${target}`)
              await page.waitFor(`document.querySelector(${selector})?.offsetHeight > 0`, { label: `${stage} ${scene} ${vp.width}` })
              if (n === 1) {
                await page.eval("document.fonts.ready.then(() => document.querySelector('.gq-scroll').scrollTop = 0)")
                const entry = join(homedir(), "ichor", "shots", `release-goal-entry-${vp.width}-${stage}.png`)
                await page.shot(entry)
                console.log(revision, entry)
              }
              const layout = await page.eval<{ width: number; overflow: number; visible: boolean; goals: number; text: string }>(`(async () => {
                const el = document.querySelector(${selector}), scroll = el.closest(".gq-scroll")
                await document.fonts.ready
                el.scrollIntoView({block:"center", behavior:"instant"})
                await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
                const box = el.getBoundingClientRect(), goals = document.querySelectorAll("[data-release-goal]")
                return { width: innerWidth, overflow: scroll.scrollWidth - scroll.clientWidth,
                  visible: el.contains(document.elementFromPoint(box.left + box.width/2, box.top + box.height/2)),
                  goals: goals.length, text: goals[0]?.innerText || "" }
              })()`)
              assert.equal(layout.width, vp.width)
              assert.ok(layout.visible && layout.overflow <= 1, JSON.stringify(layout))
              assert.equal(layout.goals, stage === "before" ? 0 : 1)
              if (stage === "after") assert.match(layout.text, n === 1 ? /Attach goal/i : /180 ms[\s\S]*140 ms/)
              const file = join(homedir(), "ichor", "shots", `release-goal-${scene}-${vp.width}-${stage}.png`)
              await page.shot(file)
              console.log(revision, file, JSON.stringify(layout))
            }
          }
        })
      } finally {
        app.close()
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

async function gallery() {
  const shotsArgIdx = process.argv.indexOf("--shots")
  const shotsDir = shotsArgIdx >= 0 ? process.argv[shotsArgIdx + 1] : undefined
  if (shotsDir) mkdirSync(shotsDir, { recursive: true })

  assert.ok(findChromium(), "Chromium required for release goal fixtures")

  const work = mkdtempSync(join(tmpdir(), "ichor-rg-ui-"))
  try {
    const entry = join(work, "harness.tsx")
    const tokensPath = resolve(REPO, "src/web/design/tokens.css")
    const kitCssPath = resolve(REPO, "src/web/game/kit.css")
    const componentPath = resolve(REPO, "src/web/game/release-goal.tsx")

    writeFileSync(
      entry,
      `
import { useState } from "react"
import { createRoot } from "react-dom/client"
import tokensCss from ${JSON.stringify(tokensPath)} with { type: "text" }
import kitCss from ${JSON.stringify(kitCssPath)} with { type: "text" }
import { ReleaseGoal, ReleaseGoalView, readGoalView, type ReleaseGoalViewState } from ${JSON.stringify(componentPath)}

const styleEl = document.createElement("style")
styleEl.textContent = tokensCss + "\\n" + kitCss + "\\nbody { margin: 0; background: var(--ground); color: var(--text); font-family: var(--font-body); } .rg-harness { padding: var(--space-3); display: grid; gap: var(--space-3); max-width: 760px; margin: 0 auto; }"
document.head.appendChild(styleEl)

const OPTIONS = ${JSON.stringify(SAMPLE_OPTIONS)}
const DUE_AT = ${DUE_AT}

const fixtures: { id: string; title: string; state: ReleaseGoalViewState }[] = [
  {
    id: "attach",
    title: "Attach",
    state: { status: "ready", options: OPTIONS, goal: null, canAttach: true, draftMetric: "", submitting: false },
  },
  {
    id: "empty-catalog",
    title: "Empty catalog",
    state: { status: "ready", options: [], goal: null, canAttach: true, draftMetric: "", submitting: false },
  },
  {
    id: "refused",
    title: "Refused (selection kept)",
    state: { status: "ready", options: OPTIONS, goal: null, canAttach: true, draftMetric: "working-ms", submitting: false, submitError: "Metric is no longer approved." },
  },
  {
    id: "waiting",
    title: "Waiting for delivery",
    state: {
      status: "ready", options: OPTIONS, canAttach: true, draftMetric: "", submitting: false,
      goal: readGoalView(${JSON.stringify(WAITING)}, OPTIONS),
    },
  },
  {
    id: "scheduled",
    title: "Scheduled",
    state: {
      status: "ready", options: OPTIONS, canAttach: true, draftMetric: "", submitting: false,
      goal: readGoalView(${JSON.stringify(SCHEDULED)}, OPTIONS),
    },
  },
  ...${JSON.stringify(ALL_VERDICTS.map(resultGoal))}.map(goal => ({
    id: goal.verdict,
    title: goal.verdict,
    state: {
      status: "ready" as const,
      options: OPTIONS,
      canAttach: true,
      draftMetric: "",
      submitting: false,
      goal: readGoalView(goal, OPTIONS),
    },
  })),
  {
    id: "long-label",
    title: "Long label",
    state: {
      status: "ready", options: OPTIONS, canAttach: true, draftMetric: "", submitting: false,
      goal: {
        ...readGoalView(${JSON.stringify(resultGoal("inconclusive"))}, OPTIONS),
        label: "Checkout_abandonment_rate_after_payment_verification_retry_flow_with_very_long_unbroken_identifier",
      },
    },
  },
]

const mode = new URLSearchParams(location.search).get("mode") || "live"

function App() {
  const [liveProps, setLiveProps] = useState({
    questId: "q-1",
    workspaceId: "p-1",
    userId: "u-a",
    role: "owner",
    reconnectKey: 1,
    canRead: true,
    questState: "working",
    deliveredAt: undefined as number | undefined,
    connected: true,
    now: DUE_AT - 1,
  })
  ;(window as unknown as { __setRGProps: typeof setLiveProps }).__setRGProps = setLiveProps

  if (mode === "fixtures") {
    return (
      <main className="rg-harness">
        {fixtures.map(fx => (
          <div key={fx.id} data-fixture={fx.id}>
            <ReleaseGoalView
              state={fx.state}
              connected={true}
              onSelectMetric={() => {}}
              onAttach={() => {}}
              onRetry={() => {}}
            />
          </div>
        ))}
      </main>
    )
  }

  return (
    <main className="rg-harness">
      <ReleaseGoal {...liveProps} />
    </main>
  )
}

createRoot(document.getElementById("app")!).render(<App />)
`,
    )

    type Scenario = "attach" | "refuse" | "stale" | "revoke-403" | "revoke-401" | "revoke-404" | "due"
    let scenario: Scenario = "attach"
    let getCount = 0
    let postCount = 0
    let lastPostedMetric = ""
    const slowGet = Promise.withResolvers<void>()

    const server = await serveModule({
      entry,
      title: "ReleaseGoal UI test",
      async fetch(req, url) {
        if (!url.pathname.startsWith("/release-goal/")) return undefined
        if (req.method === "GET") {
          getCount += 1
          const n = getCount
          if (scenario === "revoke-403") return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: { "content-type": "application/json" } })
          if (scenario === "revoke-401") return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "content-type": "application/json" } })
          if (scenario === "revoke-404") return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "content-type": "application/json" } })

          if (scenario === "stale" && n === 1) {
            await slowGet.promise
            return Response.json({
              options: SAMPLE_OPTIONS,
              canAttach: false,
              goal: resultGoal("worse"),
            })
          }
          if (scenario === "stale" && n >= 2) {
            return Response.json({
              options: SAMPLE_OPTIONS,
              canAttach: false,
              goal: resultGoal("improved"),
            })
          }

          if (scenario === "due") {
            if (n === 1) {
              return Response.json({
                options: SAMPLE_OPTIONS,
                canAttach: false,
                goal: SCHEDULED,
              })
            }
            return Response.json({
              options: SAMPLE_OPTIONS,
              canAttach: false,
              goal: resultGoal("improved"),
            })
          }

          return Response.json({
            options: SAMPLE_OPTIONS,
            canAttach: true,
            goal: null,
          })
        }

        if (req.method === "POST") {
          postCount += 1
          const body = await req.json() as { metric?: string }
          lastPostedMetric = String(body.metric ?? "")
          if (scenario === "refuse") {
            return new Response(JSON.stringify({ error: "Metric is no longer approved." }), {
              status: 422,
              headers: { "content-type": "application/json" },
            })
          }
          await Bun.sleep(150)
          return Response.json({
            options: SAMPLE_OPTIONS,
            canAttach: false,
            goal: { ...WAITING, metric: lastPostedMetric },
          })
        }
        return undefined
      },
    })

    try {
      await withPage({ viewport: "desktop" }, async page => {
        // A. Authorized attachment & duplicate-submit guard
        scenario = "attach"
        getCount = 0
        postCount = 0
        await page.goto(`${server.url}/?mode=live`)
        await page.waitFor(`!!document.querySelector('input[name="metric"]')`, { timeout: 5_000, label: "attach checkbox visible" })
        await page.eval(`(() => {
          const sel = document.querySelector('input[name="metric"]')
          sel.click()
        })()`)
        await page.eval(`(() => {
          const btn = document.querySelector('.rg-form button[type="submit"]')
          btn.click()
          btn.click()
        })()`)
        await page.waitFor(`document.querySelector('[data-release-goal]')?.getAttribute('data-state') === 'waiting'`, { timeout: 5_000, label: "attached waiting state" })
        assert.equal(postCount, 1, "Rapid double-submit must send only one POST")
        assert.equal(lastPostedMetric, "working-ms")

        // B. Selection preservation after POST refusal
        scenario = "refuse"
        getCount = 0
        postCount = 0
        await page.goto(`${server.url}/?mode=live`)
        await page.waitFor(`!!document.querySelector('input[name="metric"]')`, { timeout: 5_000, label: "refuse checkbox visible" })
        await page.eval(`(() => {
          const sel = document.querySelector('input[name="metric"]')
          sel.click()
        })()`)
        await page.eval(`document.querySelector('.rg-form button[type="submit"]').click()`)
        await page.waitFor(`document.body.textContent.includes('Metric is no longer approved.')`, { timeout: 5_000, label: "refusal error shown" })
        const keptValue = await page.eval<string>(`document.querySelector('input[name="metric"]:checked').value`)
        assert.equal(keptValue, "working-ms", "Unsaved selection must survive POST refusal")

        // C. Stale-response discarding across identity switch
        scenario = "stale"
        getCount = 0
        await page.goto(`${server.url}/?mode=live`)
        await page.waitFor(`!!document.querySelector('[data-release-goal][data-state="loading"]')`, { timeout: 5_000, label: "slow GET #1 started" })
        await Bun.sleep(50)
        await page.eval(`window.__setRGProps(p => ({ ...p, userId: "u-b", reconnectKey: 2 }))`)
        await page.waitFor(`document.body.textContent.includes('140 ms')`, { timeout: 5_000, label: "user B goal shown" })
        slowGet.resolve()
        await Bun.sleep(150)
        const bodyAfterStale = await page.eval<string>(`document.body.textContent || ''`)
        assert.ok(!bodyAfterStale.includes("220 ms"), "Stale response from user A must be discarded")
        assert.ok(bodyAfterStale.includes("140 ms"), "Current user B goal must remain visible")

        // D. Access revocation cleanup on 403, 401, 404, and !canRead
        for (const code of ["revoke-403", "revoke-401", "revoke-404"] as const) {
          scenario = code
          await page.goto(`${server.url}/?mode=live`)
          await Bun.sleep(150)
          const cardCount = await page.eval<number>(`document.querySelectorAll('[data-release-goal]').length`)
          assert.equal(cardCount, 0, `${code} must clear and hide private data`)
        }

        scenario = "attach"
        await page.goto(`${server.url}/?mode=live`)
        await page.waitFor(`!!document.querySelector('[data-release-goal]')`, { timeout: 5_000, label: "attach visible before canRead loss" })
        await page.eval(`window.__setRGProps(p => ({ ...p, canRead: false }))`)
        await page.waitFor(`document.querySelectorAll('[data-release-goal]').length === 0`, { timeout: 5_000, label: "cleared on !canRead" })

        // E. Due-time revalidation without looping
        scenario = "due"
        getCount = 0
        await page.goto(`${server.url}/?mode=live`)
        await page.waitFor(`document.querySelector('[data-release-goal]')?.getAttribute('data-state') === 'scheduled'`, { timeout: 5_000, label: "scheduled shown" })
        assert.equal(getCount, 1, "No revalidation before the due time")
        await page.eval(`window.__setRGProps(p => ({ ...p, now: ${DUE_AT} }))`)
        await page.waitFor(`document.querySelector('[data-release-goal]')?.getAttribute('data-verdict') === 'improved'`, { timeout: 5_000, label: "revalidated to improved at due time" })
        await Bun.sleep(200)
        assert.equal(getCount, 2, "Due-time revalidation should fire once, not loop")

        // F. Fixture sweep at 360x640, 390x844, and 1440x900
        for (const vp of viewports) {
          await page.setViewport({ width: vp.width, height: vp.height, scale: vp.mobile ? 2 : 1, mobile: vp.mobile, touch: vp.mobile })
          await page.goto(`${server.url}/?mode=fixtures`)
          await page.waitFor(`document.querySelectorAll('[data-fixture]').length === 12`, { timeout: 5_000, label: `all fixtures at ${vp.name}` })

          const metrics = await page.eval<{
            overflow: boolean
            smallTargets: string[]
            smallInputFont: number[]
            hasJudge: boolean
            hasGoldStatus: boolean
          }>(`(() => {
            const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
            const smallTargets = []
            for (const el of document.querySelectorAll('[data-release-goal] button, [data-release-goal] input')) {
              const r = el.getBoundingClientRect()
              if (r.height > 0 && r.height < 43.5) smallTargets.push(el.tagName + ':' + Math.round(r.height))
            }
            const smallInputFont = []
            for (const sel of document.querySelectorAll('[data-release-goal] input')) {
              const px = parseFloat(getComputedStyle(sel).fontSize)
              if (px < 16) smallInputFont.push(px)
            }
            const hasJudge = /\\bjudge\\b/i.test(document.body.textContent || '')
            const hasGoldStatus = !!document.querySelector('[data-release-goal][data-tone="you"], [data-release-goal] [data-tone="you"]')
            return { overflow, smallTargets, smallInputFont, hasJudge, hasGoldStatus }
          })()`)

          assert.equal(metrics.overflow, false, `Horizontal overflow at ${vp.name}px`)
          assert.deepEqual(metrics.smallTargets, [], `Tap targets < 44px at ${vp.name}px: ${metrics.smallTargets.join(", ")}`)
          assert.deepEqual(metrics.smallInputFont, [], `Input font < 16px at ${vp.name}px: ${metrics.smallInputFont.join(", ")}`)
          assert.equal(metrics.hasJudge, false, `Visible Judge wording at ${vp.name}px`)
          assert.equal(metrics.hasGoldStatus, false, `Gold status/verdict tone at ${vp.name}px`)

          if (shotsDir) {
            await page.shot(join(shotsDir, `release-goal-${vp.name}.png`), { fullPage: true })
          }
        }
      })
    } finally {
      await server.close()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  console.log(`release-goal-ui: all unit, SSR, static, and Chromium checks passed${shotsDir ? ` (shots in ${shotsDir})` : ""}.`)
}

if (process.argv.includes("--pairs")) await pairs()
else await gallery()
