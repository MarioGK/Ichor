/**
 * Isolated headless-Chromium browser regression for the Decisions group in the Search palette.
 *
 * Uses a local Bun server following `deploy/fake-live.ts` (no real Ichor server, no external deps)
 * so it can script `{ order: "search", ask, text, project }` -> `{ found: { ask, hits } }`,
 * hold delayed replies to prove stale invalidation, and push role/project revocations live.
 *
 * Capture modes:
 * - `ICHOR_DECISION_MODE=before` (or `--before`): captures old-palette screenshots at 360, 390, and
 *   1440 px without asserting the new Decisions group.
 * - Default (`after`): captures 360, 390, 1440, restricted, revoked, and keyboard screenshots and
 *   asserts topic search, metadata, unknown history, reason fallback, invalid actor handling,
 *   exact destinations (`task` > `quest` > `chat` + source chat), scope isolation, stale reply
 *   invalidation after revocation/reconnect, restricted (guest) denial, draft retention,
 *   keyboard/touch operation, touch targets >= 44 px, keyboard-safe `--sr-vh`, and zero overflow.
 */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isPage } from "../../src/address.ts"
import { formatServerTime } from "../../src/quest-timeline.ts"
import { god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { freePort } from "../side.ts"

type Doc = Record<string, unknown> & { id: string }
type Docs = Record<string, Doc[]>
type SearchOrder = { order: "search"; ask: number; text: string; project?: string }
type HeldReply = { ws: Bun.ServerWebSocket<unknown>; ask: number; send: (hits: Record<string, unknown>[]) => void }

const MODE = process.argv.includes("--before") || process.env.ICHOR_DECISION_MODE === "before" ? "before" : "after"
const SHOT_DIR = process.env.ICHOR_DECISION_SHOT_DIR || join(tmpdir(), "ichor-decision-journal-shots")
mkdirSync(SHOT_DIR, { recursive: true })

const TS_VERIFIED = Date.parse("2026-12-20T14:30:00Z")
const TS_GLOBAL = Date.parse("2026-12-21T09:15:00Z")
const TS_AUTO = Date.parse("2026-12-22T18:45:00Z")

const OWNER_USER = { id: "u-owner", name: "Olive", email: "olive@example.invalid", role: "owner", at: 1, feast: 1 }
const GUEST_USER = { id: "u-guest", name: "Guest Reader", email: "guest@example.invalid", role: "guest", at: 1, feast: 1 }

function makeBaseDocs(me: Doc = OWNER_USER): Docs {
  const alpha = god("alpha", { name: "Alpha Ship", projectOwner: true })
  const beta = god("beta", { name: "Beta Core" })
  const archived = god("old", { name: "Archived Lab", archived: TS_VERIFIED })

  const q1 = quest(1, "alpha", "working", {
    title: "Rollout readiness checklist",
    goal: "Prepare staged rollout checks for Alpha Ship.",
    at: TS_VERIFIED - 3600_000,
    events: [{ at: TS_VERIFIED - 3600_000, what: "posted" }],
  })
  const q2 = quest(2, "beta", "delivered", {
    title: "Beta canary rollout",
    goal: "Roll out canary metrics for Beta Core.",
    at: TS_GLOBAL - 3600_000,
    ended: TS_GLOBAL,
    events: [{ at: TS_GLOBAL - 3600_000, what: "posted" }],
  })
  const qOld = quest(9, "old", "delivered", {
    title: "Archived rollout experiment",
    goal: "Old archived rollout.",
    at: TS_VERIFIED - 7200_000,
    ended: TS_VERIFIED,
    events: [{ at: TS_VERIFIED - 7200_000, what: "posted" }],
  })

  const t1 = part(1, 1, "done", {
    title: "Verify staging smoke suite",
    brief: "Run staging smoke suite before rollout.",
  })

  const mSrc = {
    id: "m-src-1",
    project: "alpha",
    from: "you",
    by: OWNER_USER.id,
    text: "All staging smoke checks passed for the Alpha rollout.",
    at: TS_VERIFIED - 120_000,
  }
  const mOnly = {
    id: "m-only-1",
    project: "alpha",
    from: "god",
    text: "Recorded chat-only rollout approval note.",
    at: TS_VERIFIED - 60_000,
  }

  return {
    user: [me],
    project: [alpha, beta, archived],
    quest: [q1, q2, qOld],
    task: [t1],
    leader: [leader("l-alpha", "alpha", { name: "Atlas" })],
    message: [mSrc, mOnly],
    tavern: [],
    server: [],
    room: [],
    media: [],
    routine: [],
    habit: [],
    schedule: [],
    todo: [],
    settings: [],
  }
}

function decisionHitsForQuery(text: string, project?: string): Record<string, unknown>[] {
  const q = text.trim().toLowerCase()
  const alphaHits: Record<string, unknown>[] = [
    {
      kind: "decision",
      id: "dec-task-1",
      project: "alpha",
      quest: "q1",
      n: 1,
      title: "Alpha rollout release gate",
      text: "Release approved after staging smoke suite passed.",
      marks: [[6, 13]],
      at: TS_VERIFIED,
      decision: {
        action: "push",
        actor: { name: "Ada Lovelace", role: "project" },
        reason: "All smoke checks passed on staging.",
        task: "t1-1",
        message: "m-src-1",
        timeKnown: true,
      },
    },
    {
      kind: "decision",
      id: "dec-quest-1",
      project: "alpha",
      quest: "q1",
      n: 1,
      title: "Pause rollout window",
      text: "Stopped rollout during upstream outage.",
      marks: [[8, 15]],
      at: TS_GLOBAL,
      decision: {
        action: "stop",
        actor: { name: "Grace Hopper", role: "global" },
        reason: "Blocked by upstream API outage.",
        message: "m-src-1",
        timeKnown: true,
      },
    },
    {
      kind: "decision",
      id: "dec-unknown-1",
      project: "alpha",
      title: "Legacy rollout approval",
      text: "Legacy rollout approval recovered from conversation.",
      marks: [[7, 14]],
      at: 0,
      decision: {
        action: "go",
        message: "m-only-1",
        timeKnown: false,
      },
    },
    {
      kind: "decision",
      id: "dec-auto-1",
      project: "alpha",
      quest: "q1",
      n: 1,
      title: "Automatic rollout publish with an intentionally long decision topic name for narrow phone wrapping",
      text: "Published automatically after Angel passed.",
      marks: [[10, 17]],
      at: TS_AUTO,
      decision: {
        action: "push",
        automatic: true,
        reason: "Automatically published after green Angel verification across all 48 integration suites and zero regressions.",
        timeKnown: true,
      },
    },
    {
      kind: "decision",
      id: "dec-invalid-actor",
      project: "alpha",
      quest: "q1",
      n: 1,
      title: "Unverified actor rollout record",
      text: "Actor name must never expose an email address.",
      marks: [[17, 24]],
      at: TS_VERIFIED,
      decision: {
        action: "pause",
        actor: { name: "ops@example.com", role: "member" },
        reason: "Held pending confirmation.",
        timeKnown: true,
      },
    },
    {
      kind: "decision",
      id: "dec-missing-target",
      project: "alpha",
      quest: "q-gone",
      n: 99,
      title: "Missing target rollout record",
      text: "Original target quest and task are gone.",
      marks: [[15, 22]],
      at: TS_VERIFIED,
      decision: {
        action: "later",
        actor: { name: "Ada Lovelace", role: "project" },
        reason: "Deferred until next cycle.",
        task: "t-gone",
        timeKnown: true,
      },
    },
  ]

  const betaHits: Record<string, unknown>[] = [
    {
      kind: "decision",
      id: "dec-beta-1",
      project: "beta",
      quest: "q2",
      n: 2,
      title: "Beta canary rollout approval",
      text: "Beta rollout enabled for canary traffic.",
      marks: [[12, 19]],
      at: TS_GLOBAL,
      decision: {
        action: "push",
        actor: { name: "Grace Hopper", role: "global" },
        reason: "Canary error rate stayed at zero.",
        timeKnown: true,
      },
    },
  ]

  if (q.includes("rollout")) {
    if (project === "alpha") return alphaHits
    if (project === "beta") return betaHits
    return [...alphaHits, ...betaHits]
  }
  return []
}

async function startDecisionServer(initialDocs: Docs) {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../src/web/index.html")],
    splitting: true,
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const assets = new Map(built.outputs.map(o => [o.path.replace(/^\.?\/?/, "/"), o as Blob]))
  const all: Docs = structuredClone(initialDocs)
  const open = new Set<Bun.ServerWebSocket<unknown>>()
  const searchOrders: SearchOrder[] = []
  let currentMe: Doc = all.user![0]!
  let holdQuery: string | undefined
  const heldReplies: HeldReply[] = []
  let customResponder: ((o: SearchOrder) => Record<string, unknown>[] | undefined) | undefined
  let mark = 1

  const helloPayload = () => JSON.stringify({
    hello: `h-${mark++}`,
    me: currentMe,
    docs: all,
    mark: `m-${mark}`,
    store: { kind: "file", ok: true },
    home: { state: "off", pending: 0 },
    speech: false,
  })

  const port = await freePort()
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch(req, s) {
      const path = new URL(req.url).pathname
      if (path === "/live") return s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })
      const f = assets.get(isPage(path) ? "/index.html" : path)
      return f ? new Response(f) : new Response("not here", { status: 404 })
    },
    websocket: {
      open(ws) {
        open.add(ws)
        ws.send(helloPayload())
      },
      message(ws, raw) {
        if (String(raw) === "?") return void ws.send(JSON.stringify({ mark: `m-${mark}` }))
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>
        } catch {
          return
        }
        if (msg.order === "search" && typeof msg.ask === "number" && typeof msg.text === "string") {
          const ord: SearchOrder = {
            order: "search",
            ask: msg.ask,
            text: msg.text,
            ...(typeof msg.project === "string" ? { project: msg.project } : {}),
          }
          searchOrders.push(ord)
          if (holdQuery && ord.text.includes(holdQuery)) {
            heldReplies.push({
              ws,
              ask: ord.ask,
              send: hits => {
                if (open.has(ws)) ws.send(JSON.stringify({ found: { ask: ord.ask, hits } }))
              },
            })
            return
          }
          const custom = customResponder?.(ord)
          const hits = custom ?? decisionHitsForQuery(ord.text, ord.project)
          ws.send(JSON.stringify({ found: { ask: ord.ask, hits } }))
        }
      },
      close(ws) {
        open.delete(ws)
      },
    },
  })

  return {
    url: `http://127.0.0.1:${port}`,
    searchOrders,
    heldReplies,
    setHoldQuery(q?: string) {
      holdQuery = q
    },
    setCustomResponder(fn?: (o: SearchOrder) => Record<string, unknown>[] | undefined) {
      customResponder = fn
    },
    setMe(me: Doc) {
      currentMe = me
      all.user = [me]
      const payload = helloPayload()
      for (const ws of open) ws.send(payload)
    },
    drop(kind: string, id: string) {
      const list = all[kind] ?? []
      const idx = list.findIndex(d => d.id === id)
      if (idx >= 0) list.splice(idx, 1)
      for (const ws of open) ws.send(JSON.stringify({ kind, gone: id }))
    },
    sendRaw(payload: unknown) {
      const str = JSON.stringify(payload)
      for (const ws of open) ws.send(str)
    },
    reconnect() {
      const payload = helloPayload()
      for (const ws of open) ws.send(payload)
    },
    resetDocs(docs: Docs) {
      for (const key of Object.keys(all)) delete all[key]
      for (const [k, v] of Object.entries(structuredClone(docs))) all[k] = v
      currentMe = all.user![0]!
      const payload = helloPayload()
      for (const ws of open) ws.send(payload)
    },
    close() {
      server.stop(true)
    },
  }
}

async function setInput(page: Page, selector: string, value: string) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(selector)});
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value").set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`)
}

async function openSearchPalette(page: Page) {
  await page.press("k", { ctrl: true })
  await page.waitFor(`Boolean(document.querySelector(".sr-input"))`, { label: "search palette open" })
}

async function checkNoOverflow(page: Page, label: string) {
  const info = await page.eval<{ inner: number; docScroll: number; panelScroll: number; panelClient: number }>(`(() => {
    const panel = document.querySelector(".sr-panel");
    return {
      inner: window.innerWidth,
      docScroll: document.documentElement.scrollWidth,
      panelScroll: panel ? panel.scrollWidth : 0,
      panelClient: panel ? panel.clientWidth : 0,
    };
  })()`)
  assert.ok(info.docScroll <= info.inner + 1, `${label}: horizontal document overflow (${info.docScroll} > ${info.inner})`)
  assert.ok(info.panelScroll <= info.panelClient + 1, `${label}: horizontal panel overflow (${info.panelScroll} > ${info.panelClient})`)
}

async function checkTouchTargets(page: Page, label: string) {
  const bad = await page.eval<{ text: string; h: number }[]>(`(() => {
    const items = [...document.querySelectorAll(".sr-dec-btn, .sr-hit[data-decision='true'], .sr-scope-btn")];
    return items.map(el => {
      const r = el.getBoundingClientRect();
      return { text: (el.textContent || "").trim().slice(0, 40), h: Math.round(r.height) };
    }).filter(x => x.h > 0 && x.h < 44);
  })()`)
  assert.deepEqual(bad, [], `${label}: touch targets smaller than 44px: ${JSON.stringify(bad)}`)
}

// Measure the actual PNGs inside Chromium so the proof has no image-tool dependency.
async function captureDecision(page: Page, width: number) {
  const file = join(SHOT_DIR, "after-" + width + ".png")
  await page.eval("document.fonts.ready.then(() => true)")
  await page.shot(file)
  if (process.env.ICHOR_DECISION_PAIR !== "1") return
  const before = readFileSync(join(SHOT_DIR, "before-" + width + ".png")).toString("base64")
  const after = readFileSync(file).toString("base64")
  const metrics = await page.eval<{ changed: number; fields: { name: string; clipped: boolean; contrast: number }[] }>(`(async () => {
    const row = document.querySelector(".sr-hit[data-decision=true]")
    const body = document.querySelector(".sr-body").getBoundingClientRect()
    const scale = devicePixelRatio
    async function pixels(data) {
      const image = new Image()
      image.src = "data:image/png;base64," + data
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext("2d")
      ctx.drawImage(image, 0, 0)
      return ctx
    }
    const old = await pixels("${before}"), current = await pixels("${after}")
    const crop = (ctx, r) => ctx.getImageData(Math.floor(r.left * scale), Math.floor(r.top * scale),
      Math.ceil(r.width * scale), Math.ceil(r.height * scale)).data
    const rect = row.getBoundingClientRect()
    const a = crop(old, rect), b = crop(current, rect)
    let changed = 0
    for (let i = 0; i < b.length; i += 4) {
      if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 24) changed++
    }
    const linear = v => v <= 10 ? v / 3294.6 : ((v / 255 + .055) / 1.055) ** 2.4
    const fields = ["topic", "actor", "time", "reason", "btn"].map(name => {
      const el = row.querySelector(".sr-dec-" + name)
      const r = el.getBoundingClientRect()
      const clipped = r.left < body.left - 1 || r.right > body.right + 1 || r.top < body.top - 1 ||
        r.bottom > body.bottom + 1 || el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ||
        !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      const data = crop(current, r)
      let min = 1, max = 0
      for (let i = 0; i < data.length; i += 4) {
        const y = .2126 * linear(data[i]) + .7152 * linear(data[i+1]) + .0722 * linear(data[i+2])
        min = Math.min(min, y)
        max = Math.max(max, y)
      }
      return { name, clipped, contrast: +((max + .05) / (min + .05)).toFixed(2) }
    })
    return { changed, fields }
  })()`)
  console.log(width, "first decision, changed pixels and measured luminance ratios", JSON.stringify(metrics))
  assert.ok(metrics.changed > 0, "No pixel change in the decision row at " + width)
  for (const field of metrics.fields) {
    assert.ok(!field.clipped, field.name + " clipped or covered at " + width)
    assert.ok(field.contrast >= 4.5, field.name + " lacks visible contrast at " + width)
  }
}

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_REQUIRE_CHROME === "1") {
    throw new Error("decision-journal-page: Chromium is required but not installed")
  }
  console.log("decision-journal-page: skipped (Chromium not found).")
  process.exit(0)
}

const srv = await startDecisionServer(makeBaseDocs(OWNER_USER))
const pageErrors: string[] = []

try {
  await withPage({ viewport: { width: 390, height: 844, scale: 2, mobile: true, touch: true }, theme: "dark", chromeBin }, async page => {
    await page.cdp("Page.enable")
    await page.cdp("Runtime.enable")
    // Record JS exceptions & console errors.
    await page.goto(`${srv.url}/alpha-ship/chat`)
    await page.eval(`(() => {
      window.__errors = [];
      window.addEventListener("error", e => window.__errors.push(String(e.message || e.error)));
      window.addEventListener("unhandledrejection", e => window.__errors.push(String(e.reason)));
    })()`)

    await page.waitFor(`Boolean(document.querySelector(".chatpane") || document.querySelector(".sr-trigger") || document.querySelector("textarea[aria-label='Message']"))`, {
      label: "alpha chat loaded",
    })

    if (MODE === "before") {
      // Old-palette capture mode: never assert the new Decisions group.
      for (const vp of [
        { width: 360, height: 800, scale: 2, mobile: true, touch: true, name: "before-360.png" },
        { width: 390, height: 844, scale: 2, mobile: true, touch: true, name: "before-390.png" },
        { width: 1440, height: 900, scale: 1, mobile: false, touch: false, name: "before-1440.png" },
      ]) {
        await page.setViewport(vp)
        await openSearchPalette(page)
        await setInput(page, ".sr-input", "rollout")
        await page.waitFor(`document.querySelector(".sr-results")?.textContent.includes("Rollout readiness checklist")`,
          { label: "old search results visible" })
        await page.eval("document.fonts.ready.then(() => true)")
        assert.equal(await page.eval(`!!document.querySelector(".sr-hit[data-decision=true]")`), false)
        await page.shot(join(SHOT_DIR, vp.name))
        await page.press("Escape")
        await page.waitFor(`!document.querySelector(".sr-panel")`, { label: "search closed" })
      }
      console.log(`decision-journal-page: captured old-palette shots in ${SHOT_DIR}`)
      return
    }

    // 1. Seed a chat composer draft and focus it to prove draft retention and focus restoration across Search.
    const draftSel = `textarea[aria-label="Message"]`
    const hasComposer = await page.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(draftSel)}))`)
    if (hasComposer) {
      await setInput(page, draftSel, "Keep this rollout draft intact")
      await page.eval(`document.querySelector(${JSON.stringify(draftSel)})?.focus()`)
    }

    // 2. Open Search via Ctrl+K, verify empty-state hint mentions decision topics.
    await openSearchPalette(page)
    const emptyHint = await page.eval<string>(`document.querySelector(".sr-quick")?.textContent || ""`)
    assert.match(emptyHint, /decision topic/i, `Empty search hint should mention decision topics, got: ${emptyHint}`)

    // 3. Search "rollout" in Alpha Ship scope.
    await setInput(page, ".sr-input", "rollout")
    await page.waitFor(`Boolean(document.querySelector(".sr-group-head[data-kind='decision']"))`, {
      label: "Decisions group rendered",
    })

    // Group order: Decisions appears before Quests.
    const groupOrder = await page.eval<string[]>(`[...document.querySelectorAll(".sr-group-head")].map(el => el.getAttribute("data-kind") || "")`)
    const decIdx = groupOrder.indexOf("decision")
    const questIdx = groupOrder.indexOf("quest")
    assert.ok(decIdx >= 0, "Decisions group header must exist")
    if (questIdx >= 0) assert.ok(decIdx < questIdx, `Decisions should appear before Quests (${groupOrder.join(", ")})`)

    // Verify metadata, unknown history, reason fallback, automatic action, invalid actor protection, and scope isolation.
    const bodyText = await page.eval<string>(`document.querySelector(".sr-results")?.textContent || ""`)
    assert.ok(bodyText.includes("Alpha rollout release gate"), "Verified decision topic missing")
    assert.ok(bodyText.includes("Approved release"), "Action label missing")
    assert.ok(bodyText.includes("Ada Lovelace"), "Verified Project Owner actor missing")
    assert.ok(bodyText.includes("Project Owner"), "Project Owner role label missing")
    assert.ok(bodyText.includes(formatServerTime(TS_VERIFIED)), `Expected UTC time ${formatServerTime(TS_VERIFIED)}`)
    assert.ok(bodyText.includes("All smoke checks passed on staging."), "Recorded reason missing")

    assert.ok(bodyText.includes("Pause rollout window"), "Global owner decision topic missing")
    assert.ok(bodyText.includes("Grace Hopper"), "Verified Global owner actor missing")
    assert.ok(bodyText.includes("Global owner"), "Global owner role label missing")
    assert.ok(bodyText.includes("Blocked by upstream API outage."), "Global owner decision reason missing")

    assert.ok(bodyText.includes("Author unknown"), "Unknown author fallback missing")
    assert.ok(bodyText.includes("Time unavailable"), "Unavailable time fallback missing")
    assert.ok(bodyText.includes("No reason recorded."), "Missing reason fallback missing")

    assert.ok(bodyText.includes("Automatic"), "Automatic actor label missing")
    assert.ok(bodyText.includes("System"), "Automatic system role missing")

    assert.ok(!bodyText.includes("ops@example.com"), "Invalid actor email must never be displayed")
    assert.ok(bodyText.includes("Target is no longer available."), "Missing-target fallback missing")
    assert.ok(!bodyText.includes("Beta canary rollout approval"), "Cross-project Beta decision leaked into Alpha scope")

    // Verify chat-only decision has Open conversation and NO duplicate Source chat button.
    const chatOnlyButtons = await page.eval<string[]>(`(() => {
      const row = [...document.querySelectorAll(".sr-hit[data-decision='true']")].find(r => (r.textContent || "").includes("Legacy rollout approval"));
      return row ? [...row.querySelectorAll(".sr-dec-btn")].map(b => (b.textContent || "").trim()) : [];
    })()`)
    assert.deepEqual(chatOnlyButtons, ["Open conversation"], `Chat-only decision buttons mismatch: ${JSON.stringify(chatOnlyButtons)}`)

    // 4. Visual checks + screenshots + touch targets + overflow at 390, 360, 1440 px.
    await checkNoOverflow(page, "after-390")
    await checkTouchTargets(page, "after-390")
    await captureDecision(page, 390)

    await page.setViewport({ width: 360, height: 800, scale: 2, mobile: true, touch: true })
    await Bun.sleep(100)
    await checkNoOverflow(page, "after-360")
    await checkTouchTargets(page, "after-360")
    await captureDecision(page, 360)

    // Open phone keyboard simulation (`--sr-vh` tracks visualViewport) at 390px.
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
    await Bun.sleep(80)
    await page.eval(`(() => {
      const panel = document.querySelector(".sr-panel");
      if (panel) panel.style.setProperty("--sr-vh", "420px");
    })()`)
    await Bun.sleep(80)
    const kbHeight = await page.eval<number>(`document.querySelector(".sr-panel")?.getBoundingClientRect().height || 0`)
    assert.ok(kbHeight > 0 && kbHeight <= 425, `Search panel should fit open keyboard height (~420px), got ${kbHeight}`)
    await page.shot(join(SHOT_DIR, "after-keyboard-390.png"))
    await page.eval(`document.querySelector(".sr-panel")?.style.removeProperty("--sr-vh")`)

    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false, touch: false })
    await Bun.sleep(100)
    await checkNoOverflow(page, "after-1440")
    await captureDecision(page, 1440)

    // 5. Scope widening reveals Beta decision; switching back hides it.
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll(".sr-scope-btn")].find(b => (b.textContent || "").trim() === "All Gods");
      if (!btn) throw new Error("All Gods scope button missing");
      btn.click();
    })()`)
    await page.waitFor(`(document.querySelector(".sr-results")?.textContent || "").includes("Beta canary rollout approval")`, {
      label: "All Gods shows Beta decision",
    })
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll(".sr-scope-btn")].find(b => (b.textContent || "").trim() === "Alpha Ship");
      if (!btn) throw new Error("Alpha Ship scope button missing");
      btn.click();
    })()`)
    await page.waitFor(`!(document.querySelector(".sr-results")?.textContent || "").includes("Beta canary rollout approval")`, {
      label: "Alpha scope hides Beta decision",
    })

    // 6. Verify Escape closes Search, restores focus, and preserves composer draft.
    await page.press("Escape")
    await page.waitFor(`!document.querySelector(".sr-panel")`, { label: "search closed with Escape" })
    if (hasComposer) {
      const kept = await page.eval<string>(`document.querySelector(${JSON.stringify(draftSel)})?.value || ""`)
      assert.equal(kept, "Keep this rollout draft intact", "Chat composer draft must be preserved after closing Search")
      await page.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(draftSel)})`, {
        label: "focus restored to chat composer after Escape",
      })
    }

    // 7. Exact destination jump: task primary button -> /alpha-ship/1/task/t1-1.
    await openSearchPalette(page)
    await setInput(page, ".sr-input", "rollout")
    await page.waitFor(`Boolean(document.querySelector(".sr-dec-btn"))`, { label: "decision buttons ready" })
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll(".sr-dec-btn")].find(b => (b.textContent || "").trim() === "Open task #1");
      if (!btn) throw new Error("Open task #1 button missing");
      btn.click();
    })()`)
    await page.waitFor(`location.pathname.includes("/alpha-ship/1/task/t1-1")`, {
      label: "navigated to task destination",
    })

    // 8. Source chat jump -> /alpha-ship/chat/m-src-1.
    await openSearchPalette(page)
    await setInput(page, ".sr-input", "rollout")
    await page.waitFor(`Boolean(document.querySelector(".sr-dec-btn"))`, { label: "decision buttons ready for source chat" })
    await page.eval(`(() => {
      const row = [...document.querySelectorAll(".sr-hit[data-decision='true']")].find(r => (r.textContent || "").includes("Alpha rollout release gate"));
      const btn = row && [...row.querySelectorAll(".sr-dec-btn")].find(b => (b.textContent || "").trim() === "Source chat");
      if (!btn) throw new Error("Source chat button missing");
      btn.click();
    })()`)
    await page.waitFor(`location.pathname.includes("/alpha-ship/chat/m-src-1")`, {
      label: "navigated to source chat destination",
    })

    // 9. Keyboard navigation (Enter opens active decision row).
    await openSearchPalette(page)
    await setInput(page, ".sr-input", "rollout")
    await page.waitFor(`Boolean(document.querySelector(".sr-hit[data-decision='true']"))`, { label: "decision row ready for keyboard" })
    await page.press("Enter")
    await page.waitFor(`!document.querySelector(".sr-panel") && location.pathname.includes("/alpha-ship/1/task/t1-1")`, {
      label: "Enter opened active decision primary target",
    })

    // 10. Touch tap on mobile 390px opens decision primary button.
    await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
    await openSearchPalette(page)
    await setInput(page, ".sr-input", "rollout")
    await page.waitFor(`Boolean(document.querySelector(".sr-dec-btn"))`, { label: "decision buttons ready for touch" })
    const btnPt = await page.eval<{ x: number; y: number } | null>(`(() => {
      const row = [...document.querySelectorAll(".sr-hit[data-decision='true']")].find(r => (r.textContent || "").includes("Legacy rollout approval"));
      const btn = row && [...row.querySelectorAll(".sr-dec-btn")].find(b => (b.textContent || "").trim() === "Open conversation");
      if (!btn) return null;
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    assert.ok(btnPt, "Open conversation button must be present for touch test")
    await page.tap(btnPt)
    await page.waitFor(`location.pathname.includes("/alpha-ship/chat/m-only-1")`, {
      label: "touch tap navigated to chat-only decision destination",
    })

    // 11. Stale reply invalidation after permission revocation (project dropped & role switched to guest).
    srv.setHoldQuery("stale-secret")
    await openSearchPalette(page)
    await setInput(page, ".sr-input", "stale-secret")
    await page.waitFor(`Boolean(document.querySelector(".sr-input"))`, { label: "search open for stale test" })
    // Wait for debounced search order to arrive at server.
    const started = Date.now()
    while (srv.heldReplies.length === 0 && Date.now() - started < 5000) await Bun.sleep(40)
    assert.ok(srv.heldReplies.length > 0, "Server should have received held stale-secret search order")

    // Revoke access by switching user to guest while the reply is in flight.
    srv.setMe(GUEST_USER)
    await Bun.sleep(150)

    // Now flush the held stale reply containing a decision hit.
    for (const h of srv.heldReplies) {
      h.send([
        {
          kind: "decision",
          id: "dec-stale-secret",
          project: "alpha",
          quest: "q1",
          n: 1,
          title: "REVOKED SECRET DECISION",
          text: "Must never appear after revocation.",
          marks: [],
          at: TS_VERIFIED,
          decision: { action: "push", actor: { name: "Ada Lovelace", role: "project" }, reason: "Secret", timeKnown: true },
        },
      ])
    }
    await Bun.sleep(250)
    const afterRevokeText = await page.eval<string>(`document.querySelector(".sr-panel")?.textContent || ""`)
    assert.ok(!afterRevokeText.includes("REVOKED SECRET DECISION"), "Stale decision hit leaked after revocation!")
    await page.shot(join(SHOT_DIR, "after-revoked-390.png"))

    // 12. Restricted (guest) session denies decision hits even on direct fresh response.
    srv.setHoldQuery(undefined)
    srv.setCustomResponder(() => [
      {
        kind: "decision",
        id: "dec-guest-leak",
        project: "alpha",
        quest: "q1",
        n: 1,
        title: "GUEST FORBIDDEN DECISION",
        text: "Guests must never see decision journal rows.",
        marks: [],
        at: TS_VERIFIED,
        decision: { action: "push", actor: { name: "Ada Lovelace", role: "project" }, reason: "Hidden", timeKnown: true },
      },
    ])
    await setInput(page, ".sr-input", "guest-check")
    await Bun.sleep(300)
    const guestText = await page.eval<string>(`document.querySelector(".sr-panel")?.textContent || ""`)
    assert.ok(!guestText.includes("GUEST FORBIDDEN DECISION"), "Guest session rendered a decision hit!")
    assert.equal(await page.eval<number>(`document.querySelectorAll(".sr-hit[data-decision='true']").length`), 0, "Guest must see zero decision rows")
    await page.shot(join(SHOT_DIR, "after-restricted-390.png"))

    // Check for unexpected uncaught runtime errors.
    const runtimeErrs = await page.eval<string[]>(`window.__errors || []`)
    pageErrors.push(...runtimeErrs)
  })

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(" | ")}`)
  console.log(`decision-journal-page: PASS (mode=${MODE}, shots=${SHOT_DIR})`)
} finally {
  srv.close()
}
