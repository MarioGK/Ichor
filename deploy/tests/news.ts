/**
 * Tests for "Since you left" card on All Gods (Quest 56):
 * 1. Pure checks (no browser):
 *    - pickNewsQuests: none, one, thirty, newest-first order, reports & archived workspaces excluded, boundary & undefined mark
 *    - newestNewsAt, newsTryUrl (empty look, safe URL in look, project.live /health stripping, unsafe link rejected), angelWords
 *    - Static checks: no Live today in world.tsx, no delivery pushToast in effects.tsx, no AwaySummary/While you were away in chat.tsx,
 *      news.tsx does not import fight.tsx, fight.tsx re-exports liveTryTarget
 * 2. Server checks (no browser, real startIchor + WebSocket + FakeTs):
 *    - First-time baseline on `feast` (prior feast before early return, highest prior feast across owner docs, brand-new owner fallback to `at`,
 *      second owner id signing in later never moves an existing news mark)
 *    - `news` order: clamps to Date.now(), monotonic (never goes back), keeps other marks
 *    - `look` order: keeps `news` key while still dropping stale `w:`/`r:` and unknown keys
 *    - Member access to `news` and "Since you left" is tested in deploy/tests/news-members.ts
 *    - Sign-in (`/open/<key>`) keeps `news` mark
 * 3. Browser checks (real production bundle, throwaway ICHOR_HOME, Chromium):
 *    - None (no card), One (1 row), Long sentences (three 90-char sentences with Try it at 360x640 & 390x844), Thirty (5 rows then Show all 30 -> Show fewer, Got it reachable when expanded)
 *    - Try it link only where q.look is non-empty and safe URL exists, target=_blank rel=noreferrer, never inside <button>
 *    - Row tap opens quest page; no Good / Not right buttons; no Live today; no delivery toast; no While you were away in chat
 *    - Offline: Got it keeps card and shows disconnected message; reconnect makes Got it work again
 *    - Two devices (`owner` + `ts-owner`): Got it on one clears the other without reload, stays gone after reload,
 *      returns with only the newly live quest when another goes live
 *    - Layout & touch: 0 sideways scroll, >=44px tap targets, >=4.5:1 contrast at 360/390/1440 dark & light,
 *      5 rows at 390x844 still show what follows, long unbroken names/words don't overflow
 *    - Optional `--shots FOLDER`: saves proof sheets (news-order-sheet.png, news-phone-sheet.png, news-desktop-1440.png, news-two-devices.png)
 *      plus per-viewport order captures (`{before|after}-{pending|cleared}-{360|390|1440}.png`)
 *    - Optional `--capture=before|after`: defaults to `after` (asserts Needs you before news while pending).
 *      `before` records the old pending layout without asserting the new pending order.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { NEWS_KEY } from "../../src/reply.ts"
import type { Project, Quest, User } from "../../src/types.ts"
import { liveTryTarget as fightLiveTryTarget } from "../../src/web/game/fight.tsx"
import { angelWords, newestNewsAt, newsTryUrl, pickNewsQuests } from "../../src/web/game/news.tsx"
import { project as baseProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type HeadlessBrowser, type IchorApp, type SeedDoc } from "../page.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const REPO = resolve(import.meta.dir, "../..")

let shotsDir: string | undefined
let captureMode: "before" | "after" = "after"
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]
  if (arg === "--shots" && process.argv[i + 1]) {
    shotsDir = process.argv[++i]
  } else if (arg?.startsWith("--shots=")) {
    shotsDir = arg.slice("--shots=".length)
  } else if (arg === "--capture" && process.argv[i + 1]) {
    const val = process.argv[++i]
    if (val !== "before" && val !== "after") throw new Error(`Invalid --capture value: ${val} (expected before or after)`)
    captureMode = val
  } else if (arg?.startsWith("--capture=")) {
    const val = arg.slice("--capture=".length)
    if (val !== "before" && val !== "after") throw new Error(`Invalid --capture value: ${val} (expected before or after)`)
    captureMode = val
  }
}
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

// ============================================================================
// 1. PURE UNIT & STATIC CHECKS (no server, no browser)
// ============================================================================

{
  eq(NEWS_KEY, "news", "NEWS_KEY")
  eq(typeof fightLiveTryTarget, "function", "fight.tsx re-exports liveTryTarget")

  const pActive: Project = { ...baseProject, id: "p-active", name: "Lantern", live: "https://lantern.example/health", archived: undefined }
  const pNoLive: Project = { ...baseProject, id: "p-nolive", name: "Forge", live: undefined, archived: undefined }
  const pArchived: Project = { ...baseProject, id: "p-arch", name: "Old Site", archived: 1_000 }
  const projects = [pActive, pNoLive, pArchived]

  const makeQ = (over: Partial<Quest> & { id: string; n: number }): Quest => ({
    project: "p-active",
    title: `Quest ${over.n}`,
    goal: `Goal ${over.n}`,
    state: "delivered",
    round: 1,
    at: 10_000 + over.n * 100,
    ended: 20_000 + over.n * 100,
    ...over,
  })

  // None: undefined mark -> empty
  eq(pickNewsQuests([makeQ({ id: "q1", n: 1 })], projects, undefined).length, 0, "undefined mark shows no card")
  // None: all <= mark
  eq(pickNewsQuests([makeQ({ id: "q1", n: 1, ended: 20_100 })], projects, 20_100).length, 0, "equal to mark excluded")
  eq(pickNewsQuests([makeQ({ id: "q1", n: 1, ended: 20_050 })], projects, 20_100).length, 0, "older than mark excluded")

  // One quest, plus excluded kinds: report, archived workspace, non-delivered states
  const mixed: Quest[] = [
    makeQ({ id: "q-keep", n: 10, ended: 30_000 }),
    makeQ({ id: "q-report", n: 11, ended: 31_000, report: { short: "Answer", text: "Full answer", suggests: [] } }),
    makeQ({ id: "q-arch", n: 12, project: "p-arch", ended: 32_000 }),
    makeQ({ id: "q-asking", n: 13, state: "asking", ended: 33_000 }),
    makeQ({ id: "q-push", n: 14, state: "push?", ended: 34_000 }),
    makeQ({ id: "q-stuck", n: 15, state: "stuck", ended: 35_000 }),
    makeQ({ id: "q-work", n: 16, state: "working", ended: 36_000 }),
    makeQ({ id: "q-old", n: 17, ended: 25_000 }),
    makeQ({ id: "q-missing-proj", n: 18, project: "p-ghost", ended: 37_000 }),
  ]
  const onePicked = pickNewsQuests(mixed, projects, 25_000)
  eq(onePicked.length, 1, "one quest picked, reports/archived/non-delivered/old excluded")
  eq(onePicked[0]!.id, "q-keep", "picked exact quest")
  eq(newestNewsAt(onePicked), 30_000, "newestNewsAt for one")

  // Uses `at` when `ended` is missing
  const noEnded = pickNewsQuests([makeQ({ id: "q-at", n: 19, ended: undefined, at: 26_000 })], projects, 25_000)
  eq(noEnded.length, 1, "uses q.at when q.ended is missing")
  eq(newestNewsAt(noEnded), 26_000, "newestNewsAt falls back to q.at")

  // Thirty quests sorted newest first
  const thirty = Array.from({ length: 30 }, (_, i) =>
    makeQ({ id: `q-30-${i + 1}`, n: i + 1, project: i % 2 === 0 ? "p-active" : "p-nolive", ended: 40_000 + i * 1_000 }),
  )
  const thirtyPicked = pickNewsQuests(thirty, projects, 39_500)
  eq(thirtyPicked.length, 30, "all thirty quests picked")
  eq(thirtyPicked[0]!.id, "q-30-30", "newest quest is first")
  eq(thirtyPicked[29]!.id, "q-30-1", "oldest quest is last")
  eq(newestNewsAt(thirtyPicked), 69_000, "newestNewsAt returns newest of thirty")

  // newsTryUrl rules
  eq(newsTryUrl(makeQ({ id: "t1", n: 1, look: undefined }), pActive), undefined, "empty look hides Try it even if project.live is set")
  eq(newsTryUrl(makeQ({ id: "t2", n: 2, look: "   " }), pActive), undefined, "whitespace look hides Try it")
  eq(newsTryUrl(makeQ({ id: "t3", n: 3, look: "Open All Gods" }), pActive), "https://lantern.example", "non-empty look uses project.live stripped of /health")
  eq(newsTryUrl(makeQ({ id: "t4", n: 4, look: "Try https://beta.example/app now" }), pNoLive), "https://beta.example/app", "URL inside q.look is used")
  eq(newsTryUrl(makeQ({ id: "t5", n: 5, look: "Run tests locally" }), pNoLive), undefined, "look without URL and no project.live hides Try it")
  eq(newsTryUrl(makeQ({ id: "t6", n: 6, look: "javascript:alert(1)" }), pNoLive), undefined, "unsafe scheme rejected")

  // angelWords
  eq(angelWords("Checked by the Judge while Judging"), "Checked by the Angel while With the Angel", "angelWords replaces Judge/Judging")

  // Static checks on code removals & light-bundle separation
  const worldSrc = readFileSync(join(REPO, "src/web/game/world.tsx"), "utf8")
  const effectsSrc = readFileSync(join(REPO, "src/web/effects.tsx"), "utf8")
  const chatSrc = readFileSync(join(REPO, "src/web/game/chat.tsx"), "utf8")
  const newsSrc = readFileSync(join(REPO, "src/web/game/news.tsx"), "utf8")
  need(!/Live today|live today/.test(worldSrc), "world.tsx must have no 'Live today'")
  need(!effectsSrc.includes("pushToast"), "effects.tsx must send no delivery toast")
  need(!chatSrc.includes("While you were away") && !chatSrc.includes("AwaySummary") && !chatSrc.includes("buildAwayStats"), "chat.tsx must have no 'While you were away'")
  need(!/from\s+["']\.\/fight\.tsx["']/.test(newsSrc), "news.tsx must not import fight.tsx")
  console.log("Pure & static checks passed.")
}

// ============================================================================
// 2. SERVER CHECKS (no browser: feast baseline, news order, look order, sign-in)
// ============================================================================

async function openWs(baseUrl: string, cookieVal: string): Promise<{
  ws: WebSocket
  send: (msg: object) => void
  nextMsg: (pred: (m: any) => boolean, ms?: number) => Promise<any>
  close: () => void
}> {
  const wsUrl = baseUrl.replace(/^http/, "ws") + "/live"
  const queue: any[] = []
  const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = []

  const ws = new WebSocket(wsUrl, {
    headers: { cookie: `ichor=${cookieVal}`, origin: baseUrl },
  } as any)

  ws.onmessage = ev => {
    const data = JSON.parse(String(ev.data))
    const idx = waiters.findIndex(w => w.pred(data))
    if (idx >= 0) {
      const w = waiters.splice(idx, 1)[0]!
      w.resolve(data)
    } else {
      queue.push(data)
    }
  }

  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("WS open timeout")), 5_000)
    ws.onopen = () => { clearTimeout(t); res() }
    ws.onerror = () => { clearTimeout(t); rej(new Error("WS error")) }
  })

  const nextMsg = (pred: (m: any) => boolean, ms = 5_000) => {
    const qIdx = queue.findIndex(pred)
    if (qIdx >= 0) return Promise.resolve(queue.splice(qIdx, 1)[0]!)
    return new Promise<any>((res, rej) => {
      const t = setTimeout(() => rej(new Error("Timed out waiting for WS message")), ms)
      waiters.push({ pred, resolve: m => { clearTimeout(t); res(m) } })
    })
  }

  await nextMsg(m => "hello" in m)
  return {
    ws,
    send: msg => ws.send(JSON.stringify(msg)),
    nextMsg,
    close: () => { try { ws.close() } catch {} },
  }
}

function readUserDoc(app: IchorApp, id: string): User | undefined {
  return app.ts.get<User>("user", id)
}

async function waitDb(pred: () => boolean, label: string, ms = 5_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for DB condition: ${label}`)
}

{
  const now = Date.now()
  const T_OLD = now - 600_000
  const T_MID = now - 300_000
  const T_NEW = now - 60_000
  const OWNER_TOK = "srv-owner-tok-1234567890"
  const OWNER2_TOK = "srv-owner2-tok-1234567890"

  // 2A. First-time baseline when existing owner docs have prior `feast` (and early-return check)
  const ichor1 = await startIchor({
    ownerEmail: "owner@example.com",
    docs: [
      { kind: "user", doc: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: T_OLD, feast: T_OLD, looked: { "w:p1": T_OLD, "w:stale-proj": T_OLD, "r:stale-room": T_OLD, "junk": T_OLD } } },
      { kind: "user", doc: { id: "ts-owner", name: "Mario", email: "owner@example.com", role: "owner", at: T_OLD, feast: T_MID } },
      { kind: "project", doc: { ...baseProject, id: "p1", name: "Lantern", url: "https://example.invalid/p1.git", archived: undefined } },
      { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
    ],
    sessions: [
      { token: OWNER_TOK, user: "owner", email: "owner@example.com", via: "ts" },
      { token: OWNER2_TOK, user: "ts-owner", email: "owner@example.com", via: "ts" },
    ],
  })

  try {
    const ownerWs = await openWs(ichor1.url, OWNER_TOK)
    const owner2Ws = await openWs(ichor1.url, OWNER2_TOK)

    // Send feast with at === T_OLD (would early-return without first-time seeding!).
    // Highest prior feast across owner docs is T_MID (on ts-owner), so news must seed to T_MID.
    ownerWs.send({ order: "feast", at: T_OLD })
    await waitDb(() => readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY] === T_MID, "first-time feast seeds news to highest prior owner feast before early return")

    // Second owner id sends feast with a higher `at`: must NOT move the existing news mark!
    owner2Ws.send({ order: "feast", at: T_NEW })
    await waitDb(() => readUserDoc(ichor1, "ts-owner")?.feast === T_NEW, "owner2 feast updated")
    eq(readUserDoc(ichor1, "ts-owner")?.looked?.[NEWS_KEY], undefined, "second owner feast never writes a new news mark when one already exists")
    eq(readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY], T_MID, "existing news mark unchanged by second owner feast")

    // `news` order: goes up, keeps other marks, never goes back, clamped to Date.now()
    ownerWs.send({ order: "news", at: T_NEW })
    await waitDb(() => readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY] === T_NEW, "news moves mark up to T_NEW")
    eq(readUserDoc(ichor1, "owner")?.looked?.["w:p1"], T_OLD, "news keeps other marks")

    // Attempting to lower the mark must be ignored (same owner and second owner)
    ownerWs.send({ order: "news", at: T_OLD })
    owner2Ws.send({ order: "news", at: T_OLD })
    await Bun.sleep(150)
    eq(readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY], T_NEW, "news mark never goes back on same owner")
    eq(readUserDoc(ichor1, "ts-owner")?.looked?.[NEWS_KEY], undefined, "news mark never regresses on second owner")

    // `look` order keeps `news` key and drops stale keys
    ownerWs.send({ order: "look", project: "p1", at: T_NEW })
    await waitDb(() => readUserDoc(ichor1, "owner")?.looked?.["w:p1"] === T_NEW, "look updated w:p1")
    const afterLook = readUserDoc(ichor1, "owner")?.looked ?? {}
    eq(afterLook[NEWS_KEY], T_NEW, "look keeps news key")
    eq(afterLook["w:stale-proj"], undefined, "look drops stale workspace key")
    eq(afterLook["r:stale-room"], undefined, "look drops stale room key")
    eq(afterLook["junk"], undefined, "look drops unknown key")

    // Clamped to now
    const farFuture = Date.now() + 86_400_000
    const beforeClamp = Date.now()
    ownerWs.send({ order: "news", at: farFuture })
    await waitDb(() => (readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY] ?? 0) >= beforeClamp, "news clamped to now")
    const clamped = readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY] ?? 0
    need(clamped <= Date.now() + 5_000 && clamped < farFuture, `news mark must be clamped to now, got ${clamped}`)

    // Sign-in via key link (`keep()`) preserves `looked.news`
    const openResp = await fetch(`${ichor1.url}/open/${encodeURIComponent(ichor1.key)}`, { redirect: "manual" })
    eq(openResp.status, 303, "/open/<key> succeeds")
    eq(readUserDoc(ichor1, "owner")?.looked?.[NEWS_KEY], clamped, "sign-in keeps news mark")

    ownerWs.close()
    owner2Ws.close()
  } finally {
    await ichor1.close()
  }

  // 2B. First-time baseline for brand-new owner with NO prior feast -> uses `at`
  const ichor2 = await startIchor({
    ownerEmail: "owner@example.com",
    docs: [
      { kind: "user", doc: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: T_OLD } },
      { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
    ],
    sessions: [{ token: OWNER_TOK, user: "owner", email: "owner@example.com", via: "ts" }],
  })
  try {
    const ws = await openWs(ichor2.url, OWNER_TOK)
    ws.send({ order: "feast", at: T_MID })
    await waitDb(() => readUserDoc(ichor2, "owner")?.looked?.[NEWS_KEY] === T_MID, "brand-new owner feast seeds news to at")
    ws.close()
  } finally {
    await ichor2.close()
  }

  console.log("Server checks passed (first-time baseline, monotonic/clamped news, look preservation, sign-in).")
}

// ============================================================================
// 3. BROWSER CHECKS (real bundle, throwaway ICHOR_HOME, two devices, 360/390/1440 dark & light)
// ============================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  const newsCss = readFileSync(join(REPO, "src/web/game/news.css"), "utf8")
  const phoneStart = newsCss.search(/@media\s*\(\s*max-width\s*:\s*759px\s*\)\s*\{/)
  need(phoneStart >= 0, "src/web/game/news.css must have @media (max-width: 759px) phone block")
  const openBrace = newsCss.indexOf("{", phoneStart)
  let depth = 0
  let phoneEnd = -1
  for (let i = openBrace; i < newsCss.length; i++) {
    if (newsCss[i] === "{") depth++
    else if (newsCss[i] === "}") {
      depth--
      if (depth === 0) { phoneEnd = i; break }
    }
  }
  need(phoneEnd > openBrace, "src/web/game/news.css phone block must be closed")
  const phoneBlock = newsCss.slice(openBrace + 1, phoneEnd)
  const getsRule = /\.nw-row-gets\s*\{([^}]*)\}/.exec(phoneBlock)
  need(getsRule && /-webkit-line-clamp\s*:\s*4(?:\s*;|\s*$)/.test(getsRule[1]!), "src/web/game/news.css phone block .nw-row-gets must set -webkit-line-clamp: 4")
  console.log("Chromium not installed; verified phone .nw-row-gets -webkit-line-clamp: 4 and skipped browser checks in deploy/tests/news.ts.")
  process.exit(0)
}

/** Composes labeled tiles onto a single dark sheet PNG via a blank Chromium page (no external image deps). */
async function composeSheet(
  browser: HeadlessBrowser,
  outPath: string,
  opts: {
    cols: number
    gap?: number
    pad?: number
    title?: string
    tiles: { label: string; buf: Buffer; width: number; height: number }[]
  },
) {
  const gap = opts.gap ?? 14
  const pad = opts.pad ?? 16
  const headH = opts.title ? 34 : 0
  const labelH = 22
  const rows = Math.ceil(opts.tiles.length / opts.cols)

  const colW = Array.from({ length: opts.cols }, () => 0)
  const rowH = Array.from({ length: rows }, () => 0)
  opts.tiles.forEach((t, i) => {
    const c = i % opts.cols
    const r = Math.floor(i / opts.cols)
    colW[c] = Math.max(colW[c]!, t.width)
    rowH[r] = Math.max(rowH[r]!, t.height + labelH)
  })

  const totalW = pad * 2 + colW.reduce((a, b) => a + b, 0) + gap * Math.max(0, opts.cols - 1)
  const totalH = pad * 2 + headH + rowH.reduce((a, b) => a + b, 0) + gap * Math.max(0, rows - 1)

  const page = await browser.newPage({ width: Math.min(totalW, 2400), height: Math.min(totalH, 2400), mobile: false, theme: "dark", isolated: true })
  try {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { background: #090a0d; color: #eceef3; font: 600 13px/1.3 system-ui, -apple-system, sans-serif; width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; overflow: hidden; }
      .sh-title { height: ${headH}px; font-size: 16px; font-weight: 700; color: #eceef3; display: flex; align-items: center; }
      .sh-grid { display: grid; grid-template-columns: ${colW.map(w => `${w}px`).join(" ")}; gap: ${gap}px; align-items: start; }
      .sh-tile { display: grid; gap: 4px; }
      .sh-label { height: ${labelH - 4}px; font-size: 12px; font-weight: 650; color: #aab3c5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .sh-tile img { display: block; border: 1px solid #2a2e39; border-radius: 3px; }
    </style></head><body>
      ${opts.title ? `<div class="sh-title">${opts.title}</div>` : ""}
      <div class="sh-grid">
        ${opts.tiles.map(t => `<div class="sh-tile"><div class="sh-label">${t.label}</div><img src="data:image/png;base64,${t.buf.toString("base64")}" width="${t.width}" height="${t.height}"></div>`).join("")}
      </div>
    </body></html>`
    await page.cdp("Emulation.setDeviceMetricsOverride", { width: totalW, height: totalH, deviceScaleFactor: 1, mobile: false })
    await page.cdp("Page.setDocumentContent", { frameId: (await page.cdp("Page.getFrameTree")).frameTree.frame.id, html })
    await page.waitFor(`[...document.images].every(img => img.complete && img.naturalWidth > 0)`, "sheet images decoded")
    await page.screenshot(outPath)
  } finally {
    await page.close()
  }
}

async function auditNewsPage(page: BrowserPage, label: string, width: number, height: number, mobile: boolean, theme: "dark" | "light") {
  await page.setViewport({ width, height, mobile, theme })
  await Bun.sleep(80)
  const res = await page.eval<{
    overflow: string[]
    smallTargets: string[]
    clippedGets: string[]
    badContrast: string[]
    linkInsideButton: number
    hasGoodNotRight: boolean
    hasLiveToday: boolean
  }>(`(() => {
    const overflow = [];
    for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector("main"), document.querySelector(".wd-page"), document.querySelector(".nw-card")]) {
      if (!el || getComputedStyle(el).display === "none") continue;
      if (el.scrollWidth > el.clientWidth + 1) overflow.push((el.className || el.tagName) + ":" + el.scrollWidth + ">" + el.clientWidth);
    }
    const smallTargets = [];
    for (const el of document.querySelectorAll(".nw-got, .nw-row-main, .nw-try, .nw-more")) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 43.5) smallTargets.push((el.textContent || el.className).trim().slice(0, 28) + ":" + Math.round(r.height) + "px");
    }
    const clippedGets = [];
    for (const el of document.querySelectorAll(".nw-row-gets")) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) {
        clippedGets.push((el.textContent || "").trim().slice(0, 44) + ":" + el.scrollHeight + ">" + el.clientHeight);
      }
    }
    const linkInsideButton = document.querySelectorAll("button a, a button").length;

    // Contrast check on .nw-card text (>= 4.5:1)
    const rootBg = [0, 0, 0, 1];
    let ctx = null;
    const parse = s => {
      if (!s || s === "transparent" || s === "none") return [0, 0, 0, 0];
      const m = s.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
      if (m) { const ch = v => v.endsWith("%") ? parseFloat(v)/100 : parseFloat(v); return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1]; }
      if (!ctx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; ctx = c.getContext("2d", { willReadFrequently: true }); }
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = s; ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0]/255, d[1]/255, d[2]/255, d[3]/255];
    };
    const over = (fg, bg) => {
      const a = Math.max(0, Math.min(1, fg[3])), o = a + bg[3]*(1-a);
      if (o <= 0) return [0,0,0,0];
      return [(fg[0]*a + bg[0]*bg[3]*(1-a))/o, (fg[1]*a + bg[1]*bg[3]*(1-a))/o, (fg[2]*a + bg[2]*bg[3]*(1-a))/o, o];
    };
    const lin = c => { const v = Math.max(0, Math.min(1, c)); return v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
    const lum = rgb => 0.2126*lin(rgb[0]) + 0.7152*lin(rgb[1]) + 0.0722*lin(rgb[2]);
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
    const effBg = el => {
      const chain = []; for (let c = el; c && c.nodeType === 1; c = c.parentElement) chain.push(c);
      chain.reverse(); let bg = rootBg;
      for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] > 0) bg = over(c, bg); }
      return bg;
    };
    const badContrast = [];
    const card = document.querySelector(".nw-card");
    if (card) {
      const w = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const txt = (n.nodeValue || "").trim();
        if (!txt) continue;
        const el = n.parentElement;
        if (!el || getComputedStyle(el).display === "none") continue;
        const bg = effBg(el), fg = over(parse(getComputedStyle(el).color), bg), cr = ratio(fg, bg);
        if (cr < 4.5) badContrast.push(txt.slice(0, 24) + ":" + cr.toFixed(2));
      }
    }
    const cardBtns = [...document.querySelectorAll(".nw-card button, .nw-card a")].map(b => (b.textContent || "").trim());
    const hasGoodNotRight = cardBtns.some(t => t === "Good" || t === "Not right");
    const hasLiveToday = (document.querySelector(".wd-page")?.textContent || "").includes("Live today");
    return { overflow, smallTargets, clippedGets, badContrast, linkInsideButton, hasGoodNotRight, hasLiveToday };
  })()`)

  need(res.overflow.length === 0, `[${label}] Sideways overflow: ${res.overflow.join(", ")}`)
  need(res.smallTargets.length === 0, `[${label}] Tap targets < 44px: ${res.smallTargets.join(", ")}`)
  need(res.clippedGets.length === 0, `[${label}] News sentence cut off: ${res.clippedGets.join(", ")}`)
  need(res.badContrast.length === 0, `[${label}] Contrast < 4.5:1: ${res.badContrast.join(", ")}`)
  eq(res.linkInsideButton, 0, `[${label}] Link must not sit inside a button`)
  eq(res.hasGoodNotRight, false, `[${label}] Must have no Good or Not right buttons`)
  eq(res.hasLiveToday, false, `[${label}] All Gods must not show Live today`)
}

{
  const now = Date.now()
  const ago = (m: number) => now - m * 60_000
  const OWNER_TS_TOK = "news-browser-ts-owner-token-1234567890"
  const BASE_MARK = ago(200)

  const baseProjects: SeedDoc[] = [
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "lantern",
        name: "Lantern",
        url: "https://example.invalid/lantern.git",
        live: "https://lantern.example/health",
        archived: undefined,
      },
    },
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "forge",
        name: "Forge Billing Platform With Very Long Workspace Name",
        url: "https://example.invalid/forge.git",
        live: undefined,
        archived: undefined,
      },
    },
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "archived-ws",
        name: "Archived Site",
        url: "https://example.invalid/arch.git",
        archived: ago(1000),
      },
    },
  ]

  const baseUsers = (mark: number): SeedDoc[] => [
    {
      kind: "user",
      doc: {
        id: "owner",
        name: "Owner",
        email: "owner@example.com",
        role: "owner",
        at: ago(5000),
        seen: ago(300),
        feast: ago(300),
        looked: { [NEWS_KEY]: mark },
      },
    },
    {
      kind: "user",
      doc: {
        id: "ts-owner",
        name: "Mario",
        email: "owner@example.com",
        role: "owner",
        at: ago(4900),
        seen: ago(300),
        feast: ago(300),
      },
    },
  ]

  // Quest needing owner (must appear in Needs you, NEVER in Since you left)
  const askingQuest: SeedDoc = {
    kind: "quest",
    doc: {
      id: "q-asking-need",
      n: 99,
      project: "lantern",
      title: "Approve annual invoice layout",
      goal: "Approve the updated invoice layout before building.",
      state: "asking",
      round: 1,
      at: ago(25),
      why: "Read the plan and press Go.",
    },
  }

  // Excluded delivered quests (report & archived workspace)
  const excludedQuests: SeedDoc[] = [
    {
      kind: "quest",
      doc: {
        id: "q-report-only",
        n: 98,
        project: "lantern",
        title: "Explain current invoice latency",
        goal: "Investigate and report.",
        state: "delivered",
        round: 1,
        at: ago(22),
        ended: ago(15),
        report: { short: "Answered in chat.", text: "Detailed report.", suggests: [] },
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-archived-live",
        n: 97,
        project: "archived-ws",
        title: "Archived workspace quest",
        goal: "Should not appear.",
        state: "delivered",
        round: 1,
        at: ago(20),
        ended: ago(12),
      },
    },
  ]

  const chatMsgs: SeedDoc[] = [
    { kind: "message", doc: { id: "m-chat-1", project: "lantern", from: "you", by: "owner", text: "Ship faster offline drafts.", at: ago(180) } },
    { kind: "message", doc: { id: "m-chat-2", project: "lantern", from: "god", text: "Offline draft recovery is now live.", at: ago(30) } },
  ]

  const commonDocs: SeedDoc[] = [
    ...baseProjects,
    askingQuest,
    ...excludedQuests,
    ...chatMsgs,
    { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 50 } } },
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
  ]

  const browser = await startBrowser({ chromeBin })
  const orderSheetTiles: { label: string; buf: Buffer; width: number; height: number }[] = []
  const phoneSheetTiles: { label: string; buf: Buffer; width: number; height: number }[] = []
  let desktop1440Buf: Buffer | undefined
  const twoDeviceTiles: { label: string; buf: Buffer; width: number; height: number }[] = []

  const captureBuf = async (page: BrowserPage): Promise<Buffer> => {
    const { data } = await page.cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    return Buffer.from(data, "base64")
  }

  try {
    // ---- 3A. NONE (0 new quests) ----
    {
      const ichorNone = await startIchor({
        ownerEmail: "owner@example.com",
        docs: [
          ...commonDocs,
          ...baseUsers(ago(10)),
          {
            kind: "quest",
            doc: {
              id: "q-old-1",
              n: 1,
              project: "lantern",
              title: "Older delivered quest",
              goal: "Already seen before mark.",
              built: "Already seen before mark.",
              state: "delivered",
              round: 1,
              at: ago(500),
              ended: ago(400),
            },
          },
        ],
      })
      try {
        const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark", isolated: true })
        await page.goto(`${ichorNone.url}/open/${encodeURIComponent(ichorNone.key)}`)
        await page.waitFor(`document.querySelector("[data-world]")`, "All Gods rendered (none)")
        await Bun.sleep(150)
        eq(await page.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), false, "none: no Since you left card")
        eq(await page.eval<number>(`document.querySelectorAll(".gk-toast").length`), 0, "none: no delivery toast")
        for (const [w, h, theme] of [[360, 800, "dark"], [360, 800, "light"], [390, 844, "dark"], [390, 844, "light"]] as const) {
          await auditNewsPage(page, `none-${w}-${theme}`, w, h, true, theme)
          if (shotsDir) phoneSheetTiles.push({ label: `None · ${w}px ${theme}`, buf: await captureBuf(page), width: w, height: h })
        }
        await page.close()
      } finally {
        await ichorNone.close()
      }
    }

    // ---- 3B. ONE (1 new quest + pending decision -> cleared decision in same session) ----
    {
      const ichorOne = await startIchor({
        ownerEmail: "owner@example.com",
        docs: [
          ...commonDocs,
          ...baseUsers(BASE_MARK),
          {
            kind: "quest",
            doc: {
              id: "q-one-live",
              n: 41,
              project: "lantern",
              title: "Faster offline draft recovery on iPhone Safari",
              goal: "Keep unsent drafts safe across Safari reloads.",
              built: "Unsent drafts now stay safe across Safari reloads and send on reconnect.",
              look: "Open Lantern chat on phone to try it.",
              state: "delivered",
              round: 1,
              at: ago(90),
              ended: ago(20),
            },
          },
        ],
      })
      try {
        const readOrderState = async (p: BrowserPage) =>
          p.eval<{
            hasNeeds: boolean
            hasNews: boolean
            hasDir: boolean
            newsIsFirst: boolean
            needsBeforeNews: boolean
            newsBeforeDir: boolean
            visualNeedsBeforeNews: boolean
            visualNewsBeforeDir: boolean
            needsTop: number | null
            needsBottom: number | null
            newsTop: number | null
            newsBottom: number | null
            dirTop: number | null
            actionVisible: boolean
            actionUnclipped: boolean
            actionHeight: number
            rows: number
            ids: string[]
            count: string
            tryHref: string | null
            tryTarget: string | null
            tryRel: string | null
            hasSigil: boolean
            toasts: number
          }>(`(() => {
            const scroller = document.querySelector(".wd-page");
            if (scroller) scroller.scrollTop = 0;
            const body = document.querySelector(".wd-body");
            const needs = document.querySelector('[aria-label="Needs you across all Gods"]');
            const card = document.querySelector("[data-news]");
            const dir = document.querySelector('[aria-label="Gods directory"]');
            const nr = needs ? needs.getBoundingClientRect() : null;
            const cr = card ? card.getBoundingClientRect() : null;
            const dr = dir ? dir.getBoundingClientRect() : null;
            const act = needs ? needs.querySelector(".wd-need-act .gk-btn") : null;
            const ar = act ? act.getBoundingClientRect() : null;
            const link = card ? card.querySelector(".nw-try") : null;
            const rowEls = card ? [...card.querySelectorAll(".nw-row")] : [];
            const pageW = window.innerWidth;
            return {
              hasNeeds: Boolean(needs),
              hasNews: Boolean(card),
              hasDir: Boolean(dir),
              newsIsFirst: Boolean(card && body && body.firstElementChild === card),
              needsBeforeNews: Boolean(needs && card && (needs.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)),
              newsBeforeDir: Boolean(card && dir && (card.compareDocumentPosition(dir) & Node.DOCUMENT_POSITION_FOLLOWING)),
              visualNeedsBeforeNews: Boolean(nr && cr && nr.top < cr.top && nr.bottom <= cr.top + 1),
              visualNewsBeforeDir: Boolean(cr && dr && cr.top < dr.top && cr.bottom <= dr.top + 1),
              needsTop: nr ? Math.round(nr.top) : null,
              needsBottom: nr ? Math.round(nr.bottom) : null,
              newsTop: cr ? Math.round(cr.top) : null,
              newsBottom: cr ? Math.round(cr.bottom) : null,
              dirTop: dr ? Math.round(dr.top) : null,
              actionVisible: Boolean(ar && ar.width > 0 && ar.height > 0),
              actionUnclipped: Boolean(ar && ar.height >= 43.5 && ar.left >= -1 && ar.right <= pageW + 1),
              actionHeight: ar ? Math.round(ar.height) : 0,
              rows: rowEls.length,
              ids: rowEls.map(r => r.getAttribute("data-news-quest") || ""),
              count: card?.querySelector(".nw-count")?.textContent?.trim() || "",
              tryHref: link?.getAttribute("href") ?? null,
              tryTarget: link?.getAttribute("target") ?? null,
              tryRel: link?.getAttribute("rel") ?? null,
              hasSigil: Boolean(card && card.querySelectorAll(".nw-row .gk-sigil").length === 1),
              toasts: document.querySelectorAll(".gk-toast").length,
            };
          })()`)

        const assertUnreadIntact = (st: Awaited<ReturnType<typeof readOrderState>>, stage: string) => {
          eq(st.hasNews, true, `${stage}: Since you left card is visible`)
          eq(st.hasDir, true, `${stage}: Gods directory is visible`)
          eq(st.rows, 1, `${stage}: exactly 1 unread row`)
          eq(JSON.stringify(st.ids), JSON.stringify(["q-one-live"]), `${stage}: same unread quest IDs`)
          eq(st.count, "1", `${stage}: unread count badge is 1`)
          eq(st.tryHref, "https://lantern.example", `${stage}: Try it points to clean project.live`)
          eq(st.tryTarget, "_blank", `${stage}: Try it opens in new tab`)
          eq(st.tryRel, "noreferrer", `${stage}: Try it has rel=noreferrer`)
          eq(st.hasSigil, true, `${stage}: row renders quest SigilFrame`)
          eq(st.toasts, 0, `${stage}: no delivery toast`)
        }

        const assertPendingOrder = (st: Awaited<ReturnType<typeof readOrderState>>, stage: string) => {
          eq(st.hasNeeds, true, `${stage}: Needs you section is visible while decision is pending`)
          eq(st.actionVisible, true, `${stage}: pending decision action button is visible`)
          eq(st.actionUnclipped, true, `${stage}: pending decision action button is >=44px and unclipped (got ${st.actionHeight}px)`)
          if (captureMode === "before") {
            console.log(`[capture=before] ${stage}: needsBeforeNews=${st.needsBeforeNews}, visualNeedsBeforeNews=${st.visualNeedsBeforeNews}, needsTop=${st.needsTop}, newsTop=${st.newsTop}, dirTop=${st.dirTop}`)
            return
          }
          eq(st.needsBeforeNews, true, `${stage}: Needs you must precede Since you left in DOM`)
          eq(st.newsBeforeDir, true, `${stage}: Since you left must precede Gods directory in DOM`)
          eq(st.visualNeedsBeforeNews, true, `${stage}: Needs you (${st.needsTop}..${st.needsBottom}) must render above Since you left (${st.newsTop}..${st.newsBottom})`)
          eq(st.visualNewsBeforeDir, true, `${stage}: Since you left (${st.newsTop}..${st.newsBottom}) must render above Gods directory (${st.dirTop})`)
        }

        const assertClearedOrder = (st: Awaited<ReturnType<typeof readOrderState>>, stage: string) => {
          eq(st.hasNeeds, false, `${stage}: Needs you section is absent after clearing decision`)
          eq(st.newsIsFirst, true, `${stage}: Since you left must be first section in .wd-body after clearing`)
          eq(st.newsBeforeDir, true, `${stage}: Since you left must precede Gods directory in DOM after clearing`)
          eq(st.visualNewsBeforeDir, true, `${stage}: Since you left (${st.newsTop}..${st.newsBottom}) must render above Gods directory (${st.dirTop}) after clearing`)
        }

        const orderViewports = [
          [360, 800, true],
          [390, 844, true],
          [1440, 900, false],
        ] as const

        const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark", isolated: true })
        await page.goto(`${ichorOne.url}/open/${encodeURIComponent(ichorOne.key)}`)
        await page.waitFor(`document.querySelector("[data-news]")`, "All Gods shows Since you left (one)")
        await Bun.sleep(150)

        const markBefore = readUserDoc(ichorOne, "owner")?.looked?.[NEWS_KEY]
        eq(markBefore, BASE_MARK, "one: initial stored looked.news matches BASE_MARK")

        // Pending decision + unread release across 360, 390, 1440
        for (const [w, h, mobile] of orderViewports) {
          await page.setViewport({ width: w, height: h, mobile, theme: "dark" })
          await Bun.sleep(100)
          const st = await readOrderState(page)
          assertUnreadIntact(st, `one-pending-${w}`)
          assertPendingOrder(st, `one-pending-${w}`)
          if (shotsDir) {
            const buf = await captureBuf(page)
            writeFileSync(join(shotsDir, `${captureMode}-pending-${w}.png`), buf)
            orderSheetTiles.push({ label: `${captureMode} · pending · ${w}px`, buf, width: w, height: h })
          }
        }

        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await Bun.sleep(80)
        for (const [w, h, theme] of [[360, 800, "dark"], [360, 800, "light"], [390, 844, "dark"], [390, 844, "light"]] as const) {
          await auditNewsPage(page, `one-${w}-${theme}`, w, h, true, theme)
          if (shotsDir) phoneSheetTiles.push({ label: `One · ${w}px ${theme}`, buf: await captureBuf(page), width: w, height: h })
        }

        // Clear q-asking-need via isolated fixture update (stopped, no work started) in the SAME browser session
        ichorOne.seed([
          {
            kind: "quest",
            doc: {
              ...askingQuest.doc,
              state: "stopped",
              ended: ago(10),
            },
          },
        ])
        await ichorOne.restart()
        await page.waitFor(
          `!document.body.innerText.includes("No connection") && !document.querySelector('[aria-label="Needs you across all Gods"]') && Boolean(document.querySelector("[data-news]"))`,
          "one: Needs you cleared in same session while Since you left remains visible",
        )
        await page.eval(`document.querySelector('[aria-label="Dismiss error"]')?.click()`)
        await Bun.sleep(150)

        eq(readUserDoc(ichorOne, "owner")?.looked?.[NEWS_KEY], markBefore, "one: clearing decision must not change stored looked.news")
        eq(readUserDoc(ichorOne, "ts-owner")?.looked?.[NEWS_KEY], undefined, "one: clearing decision must not write looked.news for ts-owner")

        for (const [w, h, mobile] of orderViewports) {
          await page.setViewport({ width: w, height: h, mobile, theme: "dark" })
          await Bun.sleep(100)
          const st = await readOrderState(page)
          assertUnreadIntact(st, `one-cleared-${w}`)
          assertClearedOrder(st, `one-cleared-${w}`)
          if (shotsDir) {
            const buf = await captureBuf(page)
            writeFileSync(join(shotsDir, `${captureMode}-cleared-${w}.png`), buf)
            orderSheetTiles.push({ label: `${captureMode} · cleared · ${w}px`, buf, width: w, height: h })
          }
        }

        // Reload persists cleared order, same unread IDs/count, and unchanged stored looked.news
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await page.reload()
        await page.waitFor(`document.querySelector("[data-news]")`, "one: reloaded All Gods shows Since you left")
        await Bun.sleep(150)
        const afterReload = await readOrderState(page)
        assertUnreadIntact(afterReload, "one-reloaded-390")
        assertClearedOrder(afterReload, "one-reloaded-390")
        eq(readUserDoc(ichorOne, "owner")?.looked?.[NEWS_KEY], markBefore, "one: stored looked.news stays unchanged after reload")

        // Tapping row opens the quest page
        await page.eval(`document.querySelector(".nw-row-main").click()`)
        await page.waitFor(`location.pathname === "/lantern/41"`, "tapping news row opens quest page")

        // Also check chat has NO "While you were away"
        await page.eval(`location.hash = "#w/lantern/chat"`)
        await page.waitFor(`document.querySelector(".gchat-head")`, "opened lantern chat")
        await Bun.sleep(100)
        const hasAway = await page.eval<boolean>(`Boolean(document.querySelector(".gchat-away")) || document.body.innerText.includes("While you were away")`)
        eq(hasAway, false, "chat must not show While you were away")

        await page.close()
      } finally {
        await ichorOne.close()
      }
    }

    // ---- LONG SENTENCES (three 90-char sentences with Try it at 360x640 & 390x844) ----
    {
      const longQuests = [
        {
          id: "q-long-1",
          n: 51,
          title: "Reading lists on phone",
          goal: "Open saved reading lists quickly on a weak connection.",
          built: "Your saved reading lists now open straight away on the phone, even with a weak connection.",
          at: ago(90),
          ended: ago(10),
        },
        {
          id: "q-long-2",
          n: 52,
          title: "Instant shared comments",
          goal: "Show new workspace comments immediately.",
          built: "Everyone who shares a workspace now sees new comments right away without loading it again.",
          at: ago(80),
          ended: ago(20),
        },
        {
          id: "q-long-3",
          n: 53,
          title: "Immediate photo attachments",
          goal: "Show attached photos right under the message.",
          built: "Photographs you attach on the phone now appear immediately underneath your latest message.",
          at: ago(70),
          ended: ago(30),
        },
      ] as const
      for (const q of longQuests) eq(q.built.length, 90, `${q.id}: built must be 90 chars`)

      const longDocs: SeedDoc[] = longQuests.map(q => ({
        kind: "quest",
        doc: {
          id: q.id,
          n: q.n,
          project: "lantern",
          title: q.title,
          goal: q.goal,
          built: q.built,
          look: "Open Lantern to try it.",
          state: "delivered",
          round: 1,
          at: q.at,
          ended: q.ended,
        },
      }))

      const ichorLong = await startIchor({
        ownerEmail: "owner@example.com",
        docs: [...commonDocs, ...baseUsers(BASE_MARK), ...longDocs],
      })
      try {
        const page = await browser.newPage({ width: 360, height: 640, mobile: true, theme: "dark", isolated: true })
        await page.goto(`${ichorLong.url}/open/${encodeURIComponent(ichorLong.key)}`)
        await page.waitFor(`document.querySelectorAll("[data-news] .nw-row").length === 3`, "All Gods shows Since you left (long sentences)")
        await Bun.sleep(150)

        for (const [w, h] of [[360, 640], [390, 844]] as const) {
          await auditNewsPage(page, `long-${w}x${h}-dark`, w, h, true, "dark")
          const rows = await page.eval<{ id: string; text: string; hasTry: boolean }[]>(`(() =>
            [...document.querySelectorAll("[data-news] .nw-row")].map(r => ({
              id: r.getAttribute("data-news-quest") || "",
              text: (r.querySelector(".nw-row-gets")?.textContent || "").trim(),
              hasTry: Boolean(r.querySelector(".nw-try")),
            }))
          )()`)
          eq(rows.length, longQuests.length, `long-${w}x${h}: shows all 3 rows`)
          for (let i = 0; i < longQuests.length; i++) {
            const row = rows[i]!
            const exp = longQuests[i]!
            eq(row.id, exp.id, `long-${w}x${h}: row ${i + 1} quest id`)
            eq(row.text, exp.built, `long-${w}x${h}: row ${i + 1} shows full 90-char sentence`)
            eq(row.hasTry, true, `long-${w}x${h}: row ${i + 1} has Try it`)
          }
          if (shotsDir) phoneSheetTiles.push({ label: `Long sentences · ${w}x${h} dark`, buf: await captureBuf(page), width: w, height: h })
        }

        await page.close()
      } finally {
        await ichorLong.close()
      }
    }

    // ---- 3C. THIRTY + TWO DEVICES + OFFLINE + NEW ARRIVAL ----
    {
      const thirtyQuests: SeedDoc[] = Array.from({ length: 30 }, (_, idx) => {
        const n = idx + 1
        const isLantern = n % 2 === 1
        const isTop = n === 30
        const hasSafeUrlInLook = n === 28
        const hasUnsafeLook = n === 26
        const hasNoLook = n % 3 === 0 && !isTop
        return {
          kind: "quest",
          doc: {
            id: `q-many-${String(n).padStart(2, "0")}`,
            n: 100 + n,
            project: isLantern ? "lantern" : "forge",
            title: isTop
              ? "LongWordWithoutAnySpacesSupercalifragilisticexpialidociousCheck stays tidy"
              : `Ship update #${100 + n} for ${isLantern ? "Lantern" : "Forge"}`,
            goal: `Deliver improvement #${100 + n}.`,
            built: isTop
              ? "LongWordWithoutAnySpacesSupercalifragilisticexpialidociousCheck now wraps cleanly without sideways scroll."
              : `Update #${100 + n} is live and faster on every screen.`,
            look: hasNoLook
              ? ""
              : hasSafeUrlInLook
                ? "Try https://forge.example/billing directly"
                : hasUnsafeLook
                  ? "javascript:alert(1)"
                  : isLantern
                    ? "Open Lantern to try the improvement."
                    : "Run bun run check locally",
            state: "delivered",
            round: 1,
            at: ago(190 - n),
            ended: ago(160 - n * 4),
          },
        }
      })

      const ichorMany = await startIchor({
        ownerEmail: "owner@example.com",
        docs: [...commonDocs, ...baseUsers(BASE_MARK), ...thirtyQuests],
        sessions: [{ token: OWNER_TS_TOK, user: "ts-owner", email: "owner@example.com", via: "ts" }],
      })

      try {
        const dev1 = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark", isolated: true })
        const dev2 = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })

        await dev1.goto(`${ichorMany.url}/open/${encodeURIComponent(ichorMany.key)}`)
        await dev1.waitFor(`document.querySelector("[data-news]")`, "dev1 All Gods rendered (thirty)")

        await dev2.setCookie({ name: "ichor", value: OWNER_TS_TOK, url: ichorMany.url })
        await dev2.goto(ichorMany.url)
        await dev2.waitFor(`document.querySelector("[data-news]")`, "dev2 All Gods rendered (thirty)")
        await Bun.sleep(150)

        // Verify 5 rows collapsed, Show all 30 button, Try it only where valid, and what follows visible at 390x844
        const thirtyCheck = await dev1.eval<{
          rows: number
          count: string
          moreText: string
          tryRows: string[]
          nextVisible: boolean
          toasts: number
        }>(`(() => {
          const card = document.querySelector("[data-news]");
          const rows = [...card.querySelectorAll(".nw-row")];
          const tryRows = rows.filter(r => r.querySelector(".nw-try")).map(r => r.getAttribute("data-news-quest") || "");
          const nextEl = card.nextElementSibling;
          const nr = nextEl ? nextEl.getBoundingClientRect() : null;
          const tab = document.querySelector(".tabbar");
          const maxBottom = tab ? tab.getBoundingClientRect().top : window.innerHeight;
          return {
            rows: rows.length,
            count: card.querySelector(".nw-count")?.textContent?.trim() || "",
            moreText: card.querySelector(".nw-more")?.textContent?.trim() || "",
            tryRows,
            nextVisible: Boolean(nr && nr.top < maxBottom - 20),
            toasts: document.querySelectorAll(".gk-toast").length,
          };
        })()`)
        eq(thirtyCheck.rows, 5, "thirty: collapsed shows 5 rows")
        eq(thirtyCheck.count, "30", "thirty: count badge is 30")
        eq(thirtyCheck.moreText, "Show all 30", "thirty: toggle says Show all 30")
        // Top 5 quests: n=30 (forge, no live, no URL -> no Try it), n=29 (lantern + look -> Try it),
        // n=28 (forge, URL in look -> Try it), n=27 (lantern with live, empty look -> no Try it),
        // n=26 (forge, unsafe javascript: look -> no Try it).
        need(thirtyCheck.tryRows.includes("q-many-29"), "q-many-29 (lantern + look) must show Try it")
        need(thirtyCheck.tryRows.includes("q-many-28"), "q-many-28 (URL in look) must show Try it")
        need(!thirtyCheck.tryRows.includes("q-many-30"), "q-many-30 (forge, no live, no URL) must not show Try it")
        need(!thirtyCheck.tryRows.includes("q-many-27"), "q-many-27 (lantern with live, empty look) must not show Try it")
        need(!thirtyCheck.tryRows.includes("q-many-26"), "q-many-26 (forge, unsafe javascript: look) must not show Try it")
        eq(thirtyCheck.nextVisible, true, "at 390x844 with 5 rows, beginning of what follows must be visible without scrolling")
        eq(thirtyCheck.toasts, 0, "thirty: no delivery toast")

        // Audit 360 & 390 dark & light + capture tiles for phone sheet
        for (const [w, h, theme] of [[360, 800, "dark"], [360, 800, "light"], [390, 844, "dark"], [390, 844, "light"]] as const) {
          await auditNewsPage(dev1, `thirty-${w}-${theme}`, w, h, true, theme)
          if (shotsDir) phoneSheetTiles.push({ label: `Thirty (5 of 30) · ${w}px ${theme}`, buf: await captureBuf(dev1), width: w, height: h })
        }

        // Audit 1440 dark & light on dev2 + capture 1440 shot
        await auditNewsPage(dev2, "thirty-1440-light", 1440, 900, false, "light")
        await auditNewsPage(dev2, "thirty-1440-dark", 1440, 900, false, "dark")
        if (shotsDir) desktop1440Buf = await captureBuf(dev2)

        // Expand all 30 in place on dev1, verify Got it stays reachable when scrolled down, then fold back
        await dev1.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await Bun.sleep(60)
        await dev1.eval(`document.querySelector(".nw-more").click()`)
        await dev1.waitFor(`document.querySelectorAll(".nw-row").length === 30`, "expanded to all 30 rows")
        eq(await dev1.eval<string>(`document.querySelector(".nw-more")?.textContent?.trim() || ""`), "Show fewer", "expanded button says Show fewer")

        // Scroll partway through the 30 rows and verify Got it is still visible on screen (sticky header)
        const gotReachable = await dev1.eval<boolean>(`(() => {
          const page = document.querySelector(".wd-page");
          page.scrollTop = 420;
          const r = document.querySelector(".nw-got").getBoundingClientRect();
          return r.top >= 0 && r.bottom <= window.innerHeight && r.height >= 43.5;
        })()`)
        eq(gotReachable, true, "Got it stays visible and reachable while scrolling 30 open rows")

        await dev1.eval(`(() => { const p = document.querySelector(".wd-page"); p.scrollTop = 0; document.querySelector(".nw-more").click(); })()`)
        await dev1.waitFor(`document.querySelectorAll(".nw-row").length === 5`, "folded back to 5 rows")

        // Reduced motion: nothing moves (transitions disabled)
        await dev1.cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }],
        })
        await Bun.sleep(40)
        const noMotion = await dev1.eval<string>(`getComputedStyle(document.querySelector(".nw-row-main")).transitionDuration`)
        need(noMotion === "0s", `reduced motion must disable transition, got ${noMotion}`)
        await dev1.cdp("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "no-preference" }],
        })

        // Offline check: stop Ichor -> dev1 offline -> restart Ichor -> tap Got it while offline -> card stays & notice shown -> reconnect!
        await ichorMany.stop()
        await dev1.waitFor(`document.body.innerText.includes("No connection")`, "dev1 sees No connection")
        await dev1.setOffline(true)
        await ichorMany.restart()
        await dev2.waitFor(`!document.body.innerText.includes("No connection")`, "dev2 reconnected after restart")

        await dev1.eval(`document.querySelector(".nw-got").click()`)
        await dev1.waitFor(`document.body.innerText.includes("Nothing was sent")`, "offline Got it reports Nothing was sent")
        eq(await dev1.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), true, "offline Got it keeps card visible")

        // Reconnect dev1, dismiss the offline error banner so the Before screenshot is unobstructed
        await dev1.setOffline(false)
        await dev1.eval(`window.dispatchEvent(new Event("online"))`)
        await dev1.waitFor(`!document.body.innerText.includes("No connection")`, "dev1 reconnected")
        await dev1.eval(`document.querySelector('[aria-label="Dismiss error"]')?.click()`)
        await dev1.waitFor(`!document.querySelector(".gt-notice-dismiss")`, "offline notice dismissed")
        await Bun.sleep(100)

        if (shotsDir) {
          twoDeviceTiles.push({ label: "Device 1 (Phone · owner) — Before Got it", buf: await captureBuf(dev1), width: 390, height: 844 })
          twoDeviceTiles.push({ label: "Device 2 (Desktop · ts-owner) — Before Got it", buf: await captureBuf(dev2), width: 720, height: 450 })
        }

        // Tap "Got it" on dev1 (`owner`) -> clears BOTH dev1 AND dev2 (`ts-owner`) WITHOUT reload!
        await dev1.eval(`document.querySelector(".nw-got").click()`)
        await dev1.waitFor(`!document.querySelector("[data-news]")`, "Got it cleared card on dev1")
        await dev2.waitFor(`!document.querySelector("[data-news]")`, "Got it on dev1 cleared card on dev2 without reload")
        await Bun.sleep(120)

        if (shotsDir) {
          twoDeviceTiles.push({ label: "Device 1 (Phone · owner) — After Got it", buf: await captureBuf(dev1), width: 390, height: 844 })
          twoDeviceTiles.push({ label: "Device 2 (Desktop · ts-owner) — After Got it", buf: await captureBuf(dev2), width: 720, height: 450 })
        }

        // Stays gone after reload on BOTH devices
        await dev1.reload()
        await dev2.reload()
        await dev1.waitFor(`document.querySelector("[data-world]")`, "dev1 reloaded")
        await dev2.waitFor(`document.querySelector("[data-world]")`, "dev2 reloaded")
        await Bun.sleep(150)
        eq(await dev1.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), false, "card stays gone on dev1 after reload")
        eq(await dev2.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), false, "card stays gone on dev2 after reload")

        // Brand-new quest goes live -> card comes back on BOTH devices with ONLY that 1 quest (and NO delivery toast!)
        const freshAt = Date.now()
        ichorMany.seed([
          {
            kind: "quest",
            doc: {
              id: "q-brand-new",
              n: 201,
              project: "lantern",
              title: "Brand new live delivery after Got it",
              goal: "Show up alone after Got it.",
              built: "Only this brand new delivery appears in Since you left.",
              look: "Open Lantern to see it.",
              state: "delivered",
              round: 1,
              at: freshAt - 10_000,
              ended: freshAt,
            },
          },
        ])
        await ichorMany.restart()
        await dev1.waitFor(`document.querySelector('[data-news-quest="q-brand-new"]')`, "dev1 received brand-new quest in Since you left")
        await dev2.waitFor(`document.querySelector('[data-news-quest="q-brand-new"]')`, "dev2 received brand-new quest in Since you left")
        eq(await dev1.eval<number>(`document.querySelectorAll(".nw-row").length`), 1, "dev1 shows ONLY the 1 new quest")
        eq(await dev2.eval<number>(`document.querySelectorAll(".nw-row").length`), 1, "dev2 shows ONLY the 1 new quest")
        eq(await dev1.eval<number>(`document.querySelectorAll(".gk-toast").length`), 0, "no delivery toast after new delivery")

        await dev1.close()
        await dev2.close()
      } finally {
        await ichorMany.close()
      }
    }

    // Write the proof sheets when --shots was passed
    if (shotsDir) {
      if (orderSheetTiles.length > 0) {
        await composeSheet(browser, join(shotsDir, "news-order-sheet.png"), {
          cols: 3,
          title: `All Gods order (${captureMode}) — pending decision and cleared decision at 360px, 390px and 1440px`,
          tiles: orderSheetTiles,
        })
      }
      await composeSheet(browser, join(shotsDir, "news-phone-sheet.png"), {
        cols: 4,
        title: "Since you left — None, One, Long sentences, Thirty at 360px and 390px",
        tiles: phoneSheetTiles,
      })
      if (desktop1440Buf) {
        writeFileSync(join(shotsDir, "news-desktop-1440.png"), desktop1440Buf)
      }
      await composeSheet(browser, join(shotsDir, "news-two-devices.png"), {
        cols: 2,
        title: "Since you left — Two devices (owner + ts-owner) before and after Got it",
        tiles: twoDeviceTiles,
      })
      console.log(`Wrote proof sheets and ${captureMode} order captures to ${shotsDir}`)
    }
  } finally {
    await browser.close()
  }
}

console.log("news.ts passed (pure, server, and Chromium two-device checks).")
