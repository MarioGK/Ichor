/**
 * Isolated headless-Chromium fixture for Quest Watch, local deadline, late dependency warning
 * (QuestEta.blockerN), and ETA revision (QuestEta.revision) on the quest page.
 *
 * Covers:
 * - Pure local-time conversion, revision formatting, deadline warning, and reply parsing
 * - Owner Watch/Unwatch, local deadline set/edit/clear/round-trip, invalid input & failure honesty
 * - Reconnect refresh (hellos increment) preserving active deadline draft
 * - Stale-reply protection on quest switch
 * - Member watching another requester's quest (no deadline UI)
 * - Guest isolation (no Watch, no deadline, no EtaLine, zero quest.watch orders)
 * - Unknown ETA, long names, completed quest unwatch, unchanged next actions/history controls
 * - serveModule harness for EtaLine revision cases & QuestDeadlineRow blockerN warning
 * - --capture=paired (or --capture=before / --capture=after) screenshots at 360, 390, and 1440 px
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { isPage } from "../../src/address.ts"
import { god, leader, part, quest, type Docs } from "../fake-live.ts"
import { findChromium, serveModule, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"

const mode = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (mode && !["before", "after", "paired"].includes(mode)) {
  throw new Error("Use --capture=before, --capture=after or --capture=paired")
}

const capture = mode === "paired" ? "after" : mode
const SHOT_DIR = join(process.env.SHOTS || join(homedir(), "ichor", "shots"), "quest-watch")
const VIEWPORTS = [
  { name: "360", width: 360, height: 800, scale: 2, mobile: true, touch: true },
  { name: "390", width: 390, height: 844, scale: 3, mobile: true, touch: true },
  { name: "1440", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
] as const

const REPO = resolve(import.meta.dir, "../..")

// ---------------------------------------------------------------------------
// 1. Pure helper unit checks (also run without Chromium)
// ---------------------------------------------------------------------------
async function checkPureHelpers() {
  // The baseline has no ETA helpers. Check the rendered Watch control before loading them.
  const { deadlineWarning, epochToLocalInput, formatEtaRevision, localInputToEpoch, parseWatchReply } =
    await import("../../src/web/eta-time.ts")

  // Round-trip local timestamp with zero UTC date shift
  const localSample = new Date(2026, 11, 28, 23, 45, 0, 0)
  const localStr = epochToLocalInput(localSample.getTime())
  assert.equal(localStr, "2026-12-28T23:45")
  assert.equal(localInputToEpoch(localStr), localSample.getTime())

  // Reject impossible calendar dates and malformed strings
  assert.equal(localInputToEpoch(""), null)
  assert.equal(localInputToEpoch("2026-02-30T10:00"), null)
  assert.equal(localInputToEpoch("2026-13-01T10:00"), null)
  assert.equal(localInputToEpoch("2026-12-28 10:00"), null)

  // Revision formatting: with reason, without reason, deduplicated against longer, negative, cross-day
  const base = new Date(2026, 11, 28, 14, 0, 0, 0).getTime()
  const plus20 = base + 20 * 60_000
  const minus15 = base - 15 * 60_000
  const nextDay = new Date(2026, 11, 29, 9, 30, 0, 0).getTime()

  const rWith = formatEtaRevision({ fromAt: base, toAt: plus20, reason: "waiting for Quest 14." })
  assert.ok(rWith)
  assert.equal(rWith.deltaMinutes, 20)
  assert.equal(rWith.reasonShown, true)
  assert.match(rWith.text, /\+20 min/)
  assert.match(rWith.text, /because waiting for Quest 14\./)

  const rNoReason = formatEtaRevision({ fromAt: base, toAt: plus20 })
  assert.ok(rNoReason)
  assert.equal(rNoReason.reasonShown, false)
  assert.doesNotMatch(rNoReason.text, /because/)

  const rDup = formatEtaRevision(
    { fromAt: base, toAt: plus20, reason: "it waits for another quest" },
    "Takes longer: it waits for another quest",
  )
  assert.ok(rDup)
  assert.equal(rDup.reasonShown, false)
  assert.doesNotMatch(rDup.text, /because/)

  const rNeg = formatEtaRevision({ fromAt: base, toAt: minus15 })
  assert.ok(rNeg)
  assert.equal(rNeg.deltaMinutes, -15)
  assert.match(rNeg.text, /−15 min/)

  const rCross = formatEtaRevision({ fromAt: base, toAt: nextDay })
  assert.ok(rCross)
  assert.match(rCross.text, /Dec 28|28/)
  assert.match(rCross.text, /Dec 29|29/)

  // Deadline warnings
  const now = base
  const overdue = deadlineWarning(now - 10 * 60_000, { known: false, middle: 0, low: 0, high: 0, text: "Too early", blockerN: 14 }, now)
  assert.ok(overdue)
  assert.equal(overdue.kind, "overdue")
  assert.equal(overdue.blockerN, 14)
  assert.equal(overdue.minutes, 10)

  const late = deadlineWarning(
    now + 30 * 60_000,
    { known: true, middle: 50 * 60_000, low: 40 * 60_000, high: 60 * 60_000, text: "~50 min", blockerN: 14 },
    now,
  )
  assert.ok(late)
  assert.equal(late.kind, "late")
  assert.equal(late.blockerN, 14)
  assert.equal(late.minutes, 20)

  const risk = deadlineWarning(
    now + 55 * 60_000,
    { known: true, middle: 40 * 60_000, low: 30 * 60_000, high: 70 * 60_000, text: "~40 min" },
    now,
  )
  assert.ok(risk)
  assert.equal(risk.kind, "risk")
  assert.equal(risk.blockerN, undefined)

  const onTime = deadlineWarning(
    now + 90 * 60_000,
    { known: true, middle: 40 * 60_000, low: 30 * 60_000, high: 60 * 60_000, text: "~40 min" },
    now,
  )
  assert.equal(onTime, null)

  // Reply validation
  assert.deepEqual(parseWatchReply({ ok: true, watch: { watching: true, deadlineAt: null } }),
    { ok: true, state: { watching: true, deadlineAt: null } })
  assert.deepEqual(
    parseWatchReply({ ok: true, output: JSON.stringify({ watching: true, deadlineAt: 12345 }) }),
    { ok: true, state: { watching: true, deadlineAt: 12345 } },
  )
  assert.equal(parseWatchReply({ ok: true, output: JSON.stringify({ watching: "yes", deadlineAt: null }) }).ok, false)
  assert.equal(parseWatchReply({ ok: true }).ok, false)
  assert.equal(parseWatchReply({ ok: false, why: "Denied" }).ok, false)
  return epochToLocalInput
}

const chromeBin = findChromium() ?? Bun.which("google-chrome") ?? Bun.which("chromium") ?? undefined
if (!chromeBin) {
  await checkPureHelpers()
  if (capture || process.env.ICHOR_REQUIRE_CHROME === "1") {
    throw new Error("quest-watch-page requires Chromium")
  }
  console.log("Pure quest-watch helper checks passed; Chromium unavailable, browser checks skipped.")
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 2. Stateful mock WS live server supporting quest.watch acknowledgements and live deadline revisions
// ---------------------------------------------------------------------------
type WatchRecord = { watching: boolean; deadlineAt: number | null }
type WatchOverride = { delayMs?: number; fail?: string; result?: WatchRecord }

let builtWeb: Map<string, Blob> | undefined

async function startMockLive(docs: Docs, me: Docs["user"][number], initialWatch: Record<string, WatchRecord> = {}, root = REPO) {
  if (!builtWeb) {
    const b = await Bun.build({
      entrypoints: [join(root, "src/web/index.html")],
      splitting: true,
      minify: true,
      publicPath: "/",
      define: { "process.env.NODE_ENV": '"production"' },
    })
    builtWeb = new Map(b.outputs.map(o => [o.path.replace(/^\.?\/?/, "/"), o as Blob]))
  }

  const all: Docs = { user: [me], ...docs }
  const watchMap = new Map<string, WatchRecord>(Object.entries(initialWatch))
  const open = new Set<Bun.ServerWebSocket<unknown>>()
  const watchOrders: Record<string, unknown>[] = []
  const overrides = new Map<string, WatchOverride>()
  let nextFail: string | undefined
  let hellosSent = 0
  const port = await freePort()

  const keyFor = (questId: string) => `${String(me.id)}:${questId}`
  const readWatch = (questId: string): WatchRecord => watchMap.get(keyFor(questId)) ?? { watching: false, deadlineAt: null }
  const hello = () => JSON.stringify({
    hello: "one", // The server version stays fixed across reconnects. A change triggers a page reload.
    me,
    docs: all,
    mark: "m1",
    store: { kind: "file", ok: true },
    home: { state: "off", pending: 0 },
    speech: false,
  })

  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch(req, s) {
      const path = new URL(req.url).pathname
      if (path === "/live") return s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })
      const f = builtWeb!.get(isPage(path) ? "/index.html" : path)
      return f ? new Response(f) : new Response("not here", { status: 404 })
    },
    websocket: {
      open(ws) {
        open.add(ws)
        hellosSent++
        ws.send(hello())
      },
      message(ws, m) {
        if (String(m) === "?") return void ws.send(JSON.stringify({ mark: "m1" }))
        try {
          const o = JSON.parse(String(m)) as Record<string, unknown>
          if (o.order === "quest.deadline") {
            watchOrders.push(o)
            const doc = all.quest?.find(q => q.id === o.id)
            if (!doc || !o.ack) return
            if (nextFail || o.expectedRev !== (doc.deadlineRev ?? 0)) {
              ws.send(JSON.stringify({ ack: o.ack, wrong: nextFail ?? "Stale deadline" }))
              nextFail = undefined
              return
            }
            doc.deadline = o.deadline
            doc.deadlineRev = Number(o.expectedRev) + 1
            const deadline = o.deadline as { at: number } | null
            watchMap.set(keyFor(doc.id), { ...readWatch(doc.id), deadlineAt: deadline?.at ?? null })
            ws.send(JSON.stringify({ kind: "quest", doc }))
            ws.send(JSON.stringify({ ack: o.ack }))
            return
          }
          if (o.order === "quest.watch") {
            watchOrders.push(o)
            const ack = typeof o.ack === "string" ? o.ack : undefined
            const qId = typeof o.id === "string" ? o.id : ""
            const ov = overrides.get(qId)
            const isRead = !("watching" in o) && !("deadlineAt" in o)
            const send = () => {
              if (!ack) return
              if (ov?.fail) {
                ws.send(JSON.stringify({ ack, wrong: ov.fail }))
                return
              }
              if (!isRead && nextFail) {
                const msg = nextFail
                nextFail = undefined
                ws.send(JSON.stringify({ ack, wrong: msg }))
                return
              }
              const cur = ov?.result ?? readWatch(qId)
              const next: WatchRecord = {
                watching: typeof o.watching === "boolean" ? o.watching : cur.watching,
                deadlineAt: "deadlineAt" in o
                  ? (o.deadlineAt === null ? null : Number(o.deadlineAt))
                  : cur.deadlineAt,
              }
              if (!ov?.result) watchMap.set(keyFor(qId), next)
              ws.send(JSON.stringify({ ack, watch: next }))
            }
            if (ov?.delayMs) setTimeout(send, ov.delayMs)
            else send()
          }
        } catch {}
      },
      close(ws) {
        open.delete(ws)
      },
    },
  })

  return {
    url: `http://127.0.0.1:${port}`,
    watchOrders,
    setWatch: (questId: string, rec: WatchRecord) => { watchMap.set(keyFor(questId), rec) },
    getWatch: readWatch,
    setNextFail: (msg?: string) => { nextFail = msg },
    setOverride: (questId: string, ov?: WatchOverride) => {
      if (ov) overrides.set(questId, ov)
      else overrides.delete(questId)
    },
    cut: () => { for (const ws of open) ws.close() },
    getHellosSent: () => hellosSent,
    close: () => server.stop(true),
  }
}

async function checkLayout(page: Page, label: string, requireTouch44: boolean) {
  const report = await page.eval<{
    overflow: number
    scrollW: number
    clientW: number
    smallInputs: string[]
    smallTaps: string[]
  }>(`(() => {
    const doc = document.documentElement
    const scrollEl = document.querySelector(".gq-scroll") || doc
    const overflow = Math.max(doc.scrollWidth - doc.clientWidth, scrollEl.scrollWidth - scrollEl.clientWidth)
    const smallInputs = [...document.querySelectorAll(".gq-deadline-input")]
      .filter(el => el.getClientRects().length > 0 && parseFloat(getComputedStyle(el).fontSize) < 16)
      .map(el => el.className + ":" + getComputedStyle(el).fontSize)
    const smallTaps = ${requireTouch44 ? "true" : "false"}
      ? [...document.querySelectorAll(".gq-watch-btn, .gq-deadline-trigger, .gq-deadline-foot .gk-btn")]
          .filter(el => {
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.height > 0 && r.height < 43.5
          })
          .map(el => el.textContent?.trim() + ":" + el.getBoundingClientRect().height.toFixed(1))
      : []
    return { overflow, scrollW: scrollEl.scrollWidth, clientW: scrollEl.clientWidth, smallInputs, smallTaps }
  })()`)
  assert.ok(report.overflow <= 1, `${label}: horizontal overflow ${report.overflow}px (${report.scrollW} > ${report.clientW})`)
  assert.deepEqual(report.smallInputs, [], `${label}: deadline input below 16px`)
  assert.deepEqual(report.smallTaps, [], `${label}: tap target below 44px`)
}

async function waitQuest(page: Page, questId: string) {
  await page.waitFor(`!!document.querySelector('[data-quest="${questId}"] h1:is(.gq-title, .jf-v-title)')`, {
    label: `quest ${questId} rendered`,
  })
}

async function navigateHash(page: Page, hash: string) {
  await page.eval(`location.hash = ${JSON.stringify(hash)}`)
}

async function clickSelector(page: Page, selector: string, label: string) {
  await page.waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, { label })
  const ok = await page.eval<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return false
    el.click()
    return true
  })()`)
  assert.ok(ok, `Could not click ${label}`)
}

async function setInputValue(page: Page, selector: string, value: string) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) throw new Error("Missing input " + ${JSON.stringify(selector)})
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
  })()`)
}

// ---------------------------------------------------------------------------
// 3. Browser fixture data
// ---------------------------------------------------------------------------
const NOW = new Date(2026, 11, 28, 12, 0, 0, 0).getTime()
const min = (m: number) => NOW + m * 60_000
const LONG_PROJECT_NAME = "Observatory-Platform-Long-Workspace-Name-For-Wrapping-Checks"
const LONG_TITLE = "Track-interdependent-release-schedule-with-very-long-quest-title-for-narrow-phone-wrapping"

function makeDocs(extraQuestFields: Record<string, unknown> = {}): Docs {
  return {
    project: [
      god("atlas", { name: LONG_PROJECT_NAME, live: "https://atlas.example.invalid" }),
      god("archive", { name: "Archived workspace", archived: min(-5) }),
      god("fresh", { name: "Fresh Workspace" }),
    ],
    leader: [leader("sable", "atlas", { name: "Sable" })],
    quest: [
      quest(125, "archive", "working", { title: "Archived quest history" }),
      quest(14, "atlas", "working", {
        id: "q14",
        title: "Blocker infrastructure upgrade",
        hero: "sable",
        at: min(-90),
        ...extraQuestFields,
      }),
      quest(121, "atlas", "working", {
        id: "q121",
        title: LONG_TITLE,
        goal: "Show watch, deadline, and ETA revision controls cleanly.",
        hero: "sable",
        at: min(-60),
        behind: [14],
        events: [
          { at: min(-60), what: "posted", by: "owner-1" },
          { at: min(-40), what: "working" },
        ],
        ...extraQuestFields,
      }),
      quest(122, "atlas", "working", {
        id: "q122",
        title: "Secondary quest for switch test",
        hero: "sable",
        at: min(-30),
        ...extraQuestFields,
      }),
      quest(123, "fresh", "working", {
        id: "q123",
        title: "Unknown ETA quest in empty workspace",
        hero: "sable",
        at: min(-10),
        ...extraQuestFields,
      }),
      quest(124, "atlas", "delivered", {
        id: "q124",
        title: "Completed quest still unwatchable",
        hero: "sable",
        at: min(-120),
        ended: min(-15),
        commit: "abc1234",
        built: "Delivered the watch toggle cleanly.",
        ...extraQuestFields,
      }),
      // Historical delivered quests so atlas has known ETA history
      quest(1, "atlas", "delivered", { id: "q1", title: "History 1", at: min(-600), ended: min(-560) }),
      quest(2, "atlas", "delivered", { id: "q2", title: "History 2", at: min(-520), ended: min(-480) }),
      quest(3, "atlas", "delivered", { id: "q3", title: "History 3", at: min(-440), ended: min(-400) }),
    ],
    task: [
      part(14, 1, "running", { title: "Upgrade cluster" }),
      part(121, 1, "running", { title: "Build watch UI" }),
      part(122, 1, "running", { title: "Other running task" }),
      part(123, 1, "running", { title: "Fresh workspace task" }),
      part(124, 1, "done", { title: "Shipped watch toggle" }),
      part(1, 1, "done", { at: min(-600), ended: min(-560) }),
      part(2, 1, "done", { at: min(-520), ended: min(-480) }),
      part(3, 1, "done", { at: min(-440), ended: min(-400) }),
    ],
  }
}

async function runOwnerSuite(capture: string | undefined, root = REPO) {
  const owner = { id: "owner-1", name: "Olive Owner", email: "o@example.invalid", role: "owner", at: 1, feast: 1 }
  const live = await startMockLive(makeDocs(), owner, {
    "owner-1:q121": { watching: false, deadlineAt: null },
    "owner-1:q122": { watching: false, deadlineAt: null },
    "owner-1:q124": { watching: true, deadlineAt: min(-5) },
  }, root)
  try {
    await withPage({ chromeBin }, async page => {
      if (capture) mkdirSync(SHOT_DIR, { recursive: true })
      await page.setViewport(VIEWPORTS[1])
      live.setOverride("q125", { fail: "There is no such quest." })
      await page.goto(`${live.url}/#w/archive/quest/q125`)
      await waitQuest(page, "q125")
      await page.waitFor(`!!document.querySelector('.gq-archived button')`, { label: "archived workspace recovery" })
      if (capture === "before" && mode === "paired") {
        await page.waitFor(`document.querySelector('.gq-watch-notice')?.textContent?.includes('There is no such quest.')`)
      }
      for (const vp of VIEWPORTS) {
        await page.setViewport(vp)
        if (capture !== "before") await checkLayout(page, `owner-archived-${vp.name}`, vp.touch)
        if (capture) await page.shot(join(SHOT_DIR, `${capture}-archived-${vp.name}.png`))
      }
      if (capture !== "before") {
        assert.equal(live.watchOrders.length, 0, "Archived quests must send no watch or deadline orders")
        assert.equal(await page.eval<boolean>(`!!document.querySelector('.gq-watch-btn, .gq-watch-notice, .gq-deadline-trigger')`), false)
      }

      await page.setViewport(VIEWPORTS[1])
      await navigateHash(page, "#w/atlas/quest/q121")
      await waitQuest(page, "q121")

      if (capture === "before") {
        for (const vp of VIEWPORTS) {
          await page.setViewport(vp)
          await page.shot(join(SHOT_DIR, `before-active-${vp.name}.png`))
        }
        await navigateHash(page, "#w/atlas/quest/q124")
        await waitQuest(page, "q124")
        for (const vp of VIEWPORTS) {
          await page.setViewport(vp)
          await page.shot(join(SHOT_DIR, `before-delivered-${vp.name}.png`))
        }
        return
      }

      assert.ok(await page.eval<boolean>(`!!document.querySelector('[data-quest="q121"] .gq-watch-btn')`),
        "The owner must be able to watch this quest")
      const epochToLocalInput = await checkPureHelpers()

      // Initial read fires and renders Watch off + No deadline set
      await page.waitFor(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed') === 'false'`, {
        label: "initial Watch button off",
      })
      assert.ok(!live.watchOrders.some(o => o.id === "q125"), "No delayed watch read for archived history")
      assert.ok(live.watchOrders.some(o => o.id === "q121" && !("watching" in o) && !("deadlineAt" in o)))

      // Check existing history/details control still present
      const hasStepsDetails = await page.eval<boolean>(`!!document.querySelector('[data-quest="q121"] summary')`)
      assert.ok(hasStepsDetails, "Existing quest details summaries must remain present")

      // Toggle watch ON (independent save: no deadlineAt)
      const beforeToggle = live.watchOrders.length
      await clickSelector(page, ".gq-watch-btn", "Watch toggle")
      await page.waitFor(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed') === 'true'`, {
        label: "Watch flipped to Unwatch",
      })
      const toggleOrder = live.watchOrders.slice(beforeToggle).find(o => "watching" in o)
      assert.ok(toggleOrder)
      assert.equal(toggleOrder.watching, true)
      assert.equal("deadlineAt" in toggleOrder, false)

      // Failed watch save keeps previous state honestly
      live.setNextFail("Watch service unavailable")
      await clickSelector(page, ".gq-watch-btn", "Unwatch toggle (failing)")
      await page.waitFor(`document.querySelector('.gq-watch-notice[data-tone="bad"]')?.textContent?.includes('Watch service unavailable')`, {
        label: "honest watch error shown",
      })
      const stillWatching = await page.eval<string>(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed')`)
      assert.equal(stillWatching, "true", "Failed save must not fake unwatch state")

      assert.equal(await page.eval<number>(`document.querySelectorAll('.gq-deadline').length`), 1)
      // Deadline editor: invalid input rejected locally without sending
      await clickSelector(page, ".gq-deadline-trigger", "Set deadline button")
      await page.waitFor(`!!document.querySelector('.gq-deadline-input')`, { label: "deadline input visible" })
      const beforeInvalid = live.watchOrders.length
      await setInputValue(page, ".gq-deadline-input", "not a date")
      await clickSelector(page, '.gq-deadline-foot button:first-child', "Save invalid deadline")
      await page.waitFor(`document.querySelector('.gq-deadline-field [role="alert"]') && document.querySelector('.gq-deadline-foot button:first-child')?.disabled`, {
        label: "invalid deadline validation error",
      })
      assert.equal(live.watchOrders.length, beforeInvalid, "Invalid deadline must not send an order")

      // Valid local deadline save & round-trip without UTC shift
      const localTarget = new Date(new Date().getFullYear() + 1, 11, 28, 23, 30, 0, 0)
      const localInput = epochToLocalInput(localTarget.getTime())
      await setInputValue(page, ".gq-deadline-input", localInput)
      await clickSelector(page, '.gq-deadline-foot button:first-child', "Save deadline")
      await page.waitFor(`document.querySelector('.gq-deadline[data-deadline]')?.dataset.deadline === '${localTarget.getTime()}' && !document.querySelector('.gq-deadline-input')`, {
        label: "saved deadline displayed",
      })
      const deadlineOrder = live.watchOrders.slice(beforeInvalid).find(o => o.order === "quest.deadline")
      assert.ok(deadlineOrder)
      assert.equal(deadlineOrder.expectedRev, 0)
      assert.deepEqual(deadlineOrder.deadline, { at: localTarget.getTime(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone })
      assert.equal("watching" in deadlineOrder, false)

      // Edit again and assert exact local value round-trip
      await clickSelector(page, ".gq-deadline-trigger", "Edit deadline button")
      await page.waitFor(`!!document.querySelector('[data-deadline-current]')`)
      assert.equal(await page.eval<string>(`document.querySelector('.gq-deadline-input')?.value ?? ''`), localInput)
      const roundTripVal = await page.eval<string>(`document.querySelector('[data-deadline-current]')?.textContent ?? ''`)
      assert.ok(roundTripVal.includes(localInput.replace("T", " ")), "Local deadline must round-trip without UTC shift")

      // Failed deadline save keeps editor open and preserves user draft
      const unsavedDraft = localInput.slice(0, 4) + "-12-29T08:15"
      await setInputValue(page, ".gq-deadline-input", unsavedDraft)
      live.setNextFail("Deadline save refused")
      await clickSelector(page, '.gq-deadline-foot button:first-child', "Save deadline (failing)")
      await page.waitFor(`document.querySelector('[data-deadline-error]')?.textContent?.includes('Deadline save refused')`, {
        label: "honest deadline error shown",
      })
      assert.equal(await page.eval<string>(`document.querySelector('.gq-deadline-input')?.value ?? ''`), unsavedDraft)
      assert.equal(live.getWatch("q121").deadlineAt, localTarget.getTime(), "Failed save must keep previous deadline")

      // Reconnect refreshes watch state while preserving active deadline draft
      live.setWatch("q121", { watching: false, deadlineAt: localTarget.getTime() })
      const hellosBefore = live.getHellosSent()
      live.cut()
      await page.waitFor(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed') === 'false'`, {
        label: "watch refreshed after reconnect",
        timeout: 12_000,
      })
      assert.ok(live.getHellosSent() > hellosBefore)
      assert.equal(
        await page.eval<string>(`document.querySelector('.gq-deadline-input')?.value ?? ''`),
        unsavedDraft,
        "Reconnect must preserve unsaved deadline draft",
      )

      // Cancel editor so we screenshot the clean saved state with late/active controls
      await clickSelector(page, '.gq-deadline-foot button:last-child', "Cancel deadline editor")
      await page.waitFor(`!document.querySelector('.gq-deadline-input')`, { label: "deadline editor closed" })

      // Check 360, 390, 1440 layout and keyboard focus + capture after screenshots
      for (const vp of VIEWPORTS) {
        await page.setViewport(vp)
        await checkLayout(page, `owner-active-${vp.name}`, vp.touch)
        if (capture === "after") {
          await page.shot(join(SHOT_DIR, `after-active-${vp.name}.png`))
        }
      }

      // Keyboard focus check on Watch button
      await page.eval(`document.querySelector('.gq-watch-btn')?.focus()`)
      assert.equal(await page.eval<boolean>(`document.activeElement?.classList?.contains('gq-watch-btn') ?? false`), true)

      // Stale reply ignore on quest switch (q121 slow read vs q122 fast read)
      const beforeStale = live.watchOrders.length
      live.setOverride("q121", { delayMs: 600, result: { watching: true, deadlineAt: null } })
      live.setOverride("q122", { result: { watching: false, deadlineAt: null } })
      live.cut()
      const staleDeadline = Date.now() + 10_000
      while (Date.now() < staleDeadline) {
        if (live.watchOrders.slice(beforeStale).some(o => o.id === "q121")) break
        await Bun.sleep(40)
      }
      assert.ok(live.watchOrders.slice(beforeStale).some(o => o.id === "q121"), "Expected reconnect read for q121")
      await navigateHash(page, "#w/atlas/quest/q122")
      await waitQuest(page, "q122")
      await page.waitFor(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed') === 'false'`, {
        label: "q122 watch state loaded as false",
      })
      await Bun.sleep(900)
      assert.equal(
        await page.eval<string>(`document.querySelector('.gq-watch-btn')?.getAttribute('aria-pressed')`),
        "false",
        "Late reply from q121 must never overwrite q122 watch state",
      )
      live.setOverride("q121", undefined)
      live.setOverride("q122", undefined)

      // Unknown ETA workspace still renders Watch & deadline cleanly
      await navigateHash(page, "#w/fresh/quest/q123")
      await waitQuest(page, "q123")
      await page.waitFor(`!!document.querySelector('.gq-watch-btn') && !!document.querySelector('.gq-deadline')`, {
        label: "watch and deadline present on unknown-ETA quest",
      })
      await page.setViewport(VIEWPORTS[0])
      await checkLayout(page, "unknown-eta-360", true)

      // Completed (delivered) quest keeps easy unwatch control
      await navigateHash(page, "#w/atlas/quest/q124")
      await waitQuest(page, "q124")
      await page.waitFor(`document.querySelector('.gq-live-nav .gq-watch-btn')?.getAttribute('aria-pressed') === 'true'`, {
        label: "delivered quest shows Unwatch",
      })
      for (const vp of VIEWPORTS) {
        await page.setViewport(vp)
        await checkLayout(page, `owner-delivered-${vp.name}`, vp.touch)
        if (capture === "after") {
          await page.shot(join(SHOT_DIR, `after-delivered-${vp.name}.png`))
        }
      }
      await clickSelector(page, ".gq-live-nav .gq-watch-btn", "Unwatch delivered quest")
      await page.waitFor(`document.querySelector('.gq-live-nav .gq-watch-btn')?.getAttribute('aria-pressed') === 'false'`, {
        label: "delivered quest unwatched",
      })
    })
  } finally {
    live.close()
  }
}

async function runMemberSuite() {
  const member = { id: "member-1", name: "Mina Member", email: "m@example.invalid", role: "member", at: 1, feast: 1 }
  const live = await startMockLive(
    makeDocs({ by: "other-requester", may: ["say", "pause"] }),
    member,
    { "member-1:q121": { watching: false, deadlineAt: null } },
  )
  try {
    await withPage({ chromeBin }, async page => {
      await page.setViewport(VIEWPORTS[1])
      await page.goto(`${live.url}/#w/atlas/quest/q121`)
      await waitQuest(page, "q121")
      await page.waitFor(`!!document.querySelector('.gq-watch-btn')`, { label: "member sees Watch toggle" })
      assert.equal(await page.eval<boolean>(`!!document.querySelector('.gq-deadline')`), false, "member must not see deadline UI")
      await clickSelector(page, ".gq-watch-btn", "member watch toggle")
      // Tap feedback briefly scales the button even after the watch reply arrives.
      await page.waitFor(`document.querySelector('.gq-watch-btn[aria-pressed="true"]')?.getAnimations().length === 0`, {
        label: "member can watch another requester's quest and tap feedback has finished",
      })
      await checkLayout(page, "member-390", true)
    })
  } finally {
    live.close()
  }
}

async function runGuestSuite() {
  const guest = { id: "guest-1", name: "Guest Viewer", email: "g@example.invalid", role: "guest", at: 1, feast: 1 }
  const live = await startMockLive(makeDocs(), guest)
  try {
    await withPage({ chromeBin }, async page => {
      await page.setViewport(VIEWPORTS[1])
      await page.goto(`${live.url}/#w/atlas/quest/q121`)
      await page.waitFor('document.querySelector(".gt-subtitle")?.textContent === "No God yet"', {
        label: "guest denied access to the workspace quest",
      })
      await Bun.sleep(250)
      const leaks = await page.eval<{ quest: boolean; watch: boolean; deadline: boolean; eta: boolean }>(`({
        quest: !!document.querySelector('.gq-page, [data-quest="q121"]'),
        watch: !!document.querySelector('.gq-watch-btn'),
        deadline: !!document.querySelector('.gq-deadline'),
        eta: !!document.querySelector('.eta-line'),
      })`)
      assert.deepEqual(leaks, { quest: false, watch: false, deadline: false, eta: false }, "guest must not see the quest, Watch, deadline or ETA")
      assert.equal(live.watchOrders.length, 0, "guest must send zero quest.watch orders")
    })
  } finally {
    live.close()
  }
}

async function runHarnessSuite() {
  if (capture === "before") return
  const dir = mkdtempSync(join(tmpdir(), "ichor-watch-harness-"))
  const entry = join(dir, "entry.tsx")
  const tokensUrl = resolve(REPO, "src/web/design/tokens.css")
  const kitCssUrl = resolve(REPO, "src/web/game/kit.css")
  const nowPath = resolve(REPO, "src/web/now.tsx")
  const watchPath = resolve(REPO, "src/web/game/quest/watch.tsx")

  writeFileSync(entry, `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import ${JSON.stringify(tokensUrl)}
import ${JSON.stringify(kitCssUrl)}
import { EtaLine } from ${JSON.stringify(nowPath)}
import { QuestDeadlineRow } from ${JSON.stringify(watchPath)}

document.body.style.margin = "0"
document.body.style.background = "var(--ground)"
document.body.style.color = "var(--text)"

const now = new Date(2026, 11, 28, 12, 0, 0, 0).getTime()
const base = now + 45 * 60_000
const noop = () => {}
const watch = {
  canWatch: true,
  canDeadline: true,
  watching: true,
  deadlineAt: now + 25 * 60_000,
  loaded: true,
  loading: false,
  savingWatch: false,
  savingDeadline: false,
  editingDeadline: false,
  deadlineDraft: "",
  toggleWatch: noop,
  openDeadlineEditor: noop,
  cancelDeadlineEditor: noop,
  setDeadlineDraft: noop,
  saveDeadline: noop,
  clearDeadline: noop,
}
const allQuests = [{ id: "q14", n: 14, project: "atlas", title: "Blocker quest", goal: "g", state: "working", round: 1, at: now - 3600_000, files: [], events: [] }]

createRoot(document.getElementById("app")!).render(
  createElement(
    "div",
    { style: { display: "grid", gap: "var(--space-4)", padding: "var(--space-4)", maxWidth: 680 } },
    createElement("section", { id: "rev-reason" }, createElement(EtaLine, {
      large: true,
      eta: {
        known: true, middle: 45 * 60_000, low: 35 * 60_000, high: 65 * 60_000,
        text: "Live in ~45 min (35–65 min)",
        stepText: "Build takes ~25 min",
        longer: "Takes longer: a model reached its limit",
        revision: { fromAt: base - 20 * 60_000, toAt: base, reason: "waiting for Quest 14" },
      },
    })),
    createElement("section", { id: "rev-plain" }, createElement(EtaLine, {
      large: true,
      eta: {
        known: true, middle: 30 * 60_000, low: 20 * 60_000, high: 40 * 60_000,
        text: "Live in ~30 min",
        revision: { fromAt: base, toAt: base - 15 * 60_000 },
      },
    })),
    createElement("section", { id: "rev-dedupe" }, createElement(EtaLine, {
      large: true,
      eta: {
        known: true, middle: 50 * 60_000, low: 40 * 60_000, high: 70 * 60_000,
        text: "Live in ~50 min",
        longer: "Takes longer: it waits for another quest",
        revision: { fromAt: base - 10 * 60_000, toAt: base, reason: "it waits for another quest" },
      },
    })),
    createElement("section", { id: "deadline-blocker" }, createElement(QuestDeadlineRow, {
      watch,
      allQuests,
      projectId: "atlas",
      now,
      questEta: {
        known: true, middle: 50 * 60_000, low: 40 * 60_000, high: 70 * 60_000,
        text: "Live in ~50 min",
        blockerN: 14,
      },
    })),
  ),
)
`)

  const srv = await serveModule({ entry, title: "ETA Revision & BlockerN Harness" })
  try {
    await withPage({ chromeBin }, async page => {
      await page.setViewport(VIEWPORTS[1])
      await page.goto(srv.url)
      await page.waitFor(`!!document.querySelector('#deadline-blocker .gq-deadline-warn')`, { label: "harness rendered" })

      const revReason = await page.eval<string>(`document.querySelector('#rev-reason .eta-line-revision')?.textContent ?? ''`)
      assert.match(revReason, /\+20 min/)
      assert.match(revReason, /because waiting for Quest 14\./)

      const revPlain = await page.eval<string>(`document.querySelector('#rev-plain .eta-line-revision')?.textContent ?? ''`)
      assert.match(revPlain, /−15 min/)
      assert.doesNotMatch(revPlain, /because/)

      const revDedupe = await page.eval<string>(`document.querySelector('#rev-dedupe .eta-line-revision')?.textContent ?? ''`)
      assert.doesNotMatch(revDedupe, /because/)

      const ariaAndNesting = await page.eval<{ ariaLive: number; nestedDiv: number }>(`({
        ariaLive: document.querySelectorAll('.eta-line[aria-live]').length,
        nestedDiv: document.querySelectorAll('.eta-line div').length,
      })`)
      assert.deepEqual(ariaAndNesting, { ariaLive: 0, nestedDiv: 0 })

      const blockerHref = await page.eval<string>(`document.querySelector('#deadline-blocker .gq-deadline-blocker')?.getAttribute('href') ?? ''`)
      assert.equal(blockerHref, "#w/atlas/quest/q14")
      const blockerWarn = await page.eval<string>(`document.querySelector('#deadline-blocker .gq-deadline-warn')?.textContent ?? ''`)
      assert.match(blockerWarn, /Quest 14/)

      for (const vp of VIEWPORTS) {
        await page.setViewport(vp)
        await checkLayout(page, `harness-${vp.name}`, vp.touch)
        if (capture === "after") {
          mkdirSync(SHOT_DIR, { recursive: true })
          await page.shot(join(SHOT_DIR, `after-harness-${vp.name}.png`))
        }
      }
    })
  } finally {
    srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// Use the actual pre-repair page with the same fixture and output directory.
if (mode === "paired") {
  const before = "8c38e7bb1b4f5a3fb7c32ada8797e447da2c87e463900012de7678ad8cdbf643"
  const dir = mkdtempSync(join(tmpdir(), "ichor-watch-before-"))
  try {
    const archive = execFileSync("git", ["archive", before, "src", "tsconfig.json", "package.json"],
      { cwd: REPO, maxBuffer: 100 * 1024 * 1024 })
    execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive })
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "dir")
    await runOwnerSuite("before", dir)
    console.log(`Captured before ${before} at 360, 390 and 1440 px in ${SHOT_DIR}`)
  } finally {
    builtWeb = undefined
    rmSync(dir, { recursive: true, force: true })
  }
}
await runOwnerSuite(capture)
if (capture !== "before") {
  await runMemberSuite()
  await runGuestSuite()
  await runHarnessSuite()
  if (capture) console.log(`Captured after at 360, 390 and 1440 px in ${SHOT_DIR}`)
}
console.log(capture === "before" ? "Captured before screenshots." : "quest-watch-page: all checks passed.")
