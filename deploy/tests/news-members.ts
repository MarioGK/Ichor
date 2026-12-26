/**
 * Tests for members getting their own "Since you left" card on All Gods (Quest 67, Task 1):
 * 1. Server checks (no browser, real startIchor + WebSocket + SQLite):
 *    - `feast` from a member seeds their news mark from their earlier feast, independent of the owner's newer mark
 *    - `feast` with `at: 0` from a fresh member without feast seeds about now
 *    - `news` from a member moves their mark even when older than the owner's mark, ignores lower values,
 *      clamps future values to now, and preserves other marks
 *    - The owner's document is unchanged and the member's stored role stays `"guest"`
 *    - Somebody in no God (`nobody`) is refused on `/live` and refused on `news` with "Only the owner can do that."
 * 2. Browser checks (360x640 with touch, signed in by `ichor` cookie, Chromium; skipped cleanly if missing):
 *    - Member sees exactly the two new quests from their two Gods, newest first, each with "Try it"; nothing of `secret`
 *    - "Got it" is at least 44 px high; tapping it clears the card, reload keeps it gone, and the owner's mark did not move
 *    - Fresh member without prior feast sees All Gods without a card
 */
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { NEWS_KEY } from "../../src/reply.ts"
import type { Project, User } from "../../src/types.ts"
import { project as baseProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "../page.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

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

function readUserDoc(homeDir: string, id: string): User | undefined {
  const db = new Database(join(homeDir, "ichor.db"), { readonly: true })
  try {
    const row = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'user' AND id = ?").get(id)
    return row ? (JSON.parse(row.json) as User) : undefined
  } finally {
    db.close()
  }
}

function readProjectDoc(homeDir: string, id: string): Project | undefined {
  const db = new Database(join(homeDir, "ichor.db"), { readonly: true })
  try {
    const row = db.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'project' AND id = ?").get(id)
    return row ? (JSON.parse(row.json) as Project) : undefined
  } finally {
    db.close()
  }
}

async function waitDb(pred: () => boolean, label: string, ms = 5_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for DB condition: ${label}`)
}

// ============================================================================
// 1. SERVER CHECKS (no browser)
// ============================================================================

{
  const now = Date.now()
  const M = 60_000
  const T_OLD = now - 500 * M
  const T_CHAT = now - 120 * M
  const T_MEM_FEAST = now - 100 * M
  const T_MEM_LOWER = now - 80 * M
  const T_MEM_MOVE = now - 50 * M
  const T_OWNER = now - 1 * M

  const OWNER_TOK = "news-mem-srv-owner-tok-1234567890"
  const MEM_TOK = "news-mem-srv-mem-tok-1234567890"
  const FRESH_TOK = "news-mem-srv-fresh-tok-1234567890"
  const NOBODY_TOK = "news-mem-srv-nobody-tok-1234567890"

  const ichor = await startIchor({
    ownerEmail: "owner@example.com",
    docs: [
      {
        kind: "user",
        doc: {
          id: "owner",
          name: "Owner",
          email: "owner@example.com",
          role: "owner",
          at: T_OLD,
          feast: T_OWNER,
          looked: { [NEWS_KEY]: T_OWNER, "w:lantern": T_CHAT },
        },
      },
      {
        kind: "user",
        doc: {
          id: "mem",
          name: "Maya",
          email: "mem@example.com",
          role: "guest",
          at: T_OLD,
          feast: T_MEM_FEAST,
          looked: { "w:lantern": T_CHAT },
        },
      },
      {
        kind: "user",
        doc: {
          id: "fresh",
          name: "Sam",
          email: "fresh@example.com",
          role: "guest",
          at: T_OLD,
        },
      },
      {
        kind: "user",
        doc: {
          id: "nobody",
          name: "Nobody",
          email: "nobody@example.com",
          role: "guest",
          at: T_OLD,
        },
      },
      {
        kind: "project",
        doc: {
          ...baseProject,
          id: "lantern",
          name: "Lantern",
          url: "https://example.invalid/lantern.git",
          live: "https://lantern.example/health",
          archived: undefined,
          members: ["mem", "fresh"],
        },
      },
      {
        kind: "project",
        doc: {
          ...baseProject,
          id: "forge",
          name: "Forge",
          url: "https://example.invalid/forge.git",
          live: "https://forge.example/health",
          archived: undefined,
          members: ["mem", "fresh"],
        },
      },
      {
        kind: "project",
        doc: {
          ...baseProject,
          id: "secret",
          name: "Secret",
          url: "https://example.invalid/secret.git",
          live: "https://secret.example/health",
          archived: undefined,
          members: [],
        },
      },
      { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
    ],
    sessions: [
      { token: OWNER_TOK, user: "owner", email: "owner@example.com", via: "ts" },
      { token: MEM_TOK, user: "mem", email: "mem@example.com", via: "ts" },
      { token: FRESH_TOK, user: "fresh", email: "fresh@example.com", via: "ts" },
      { token: NOBODY_TOK, user: "nobody", email: "nobody@example.com", via: "ts" },
    ],
  })

  try {
    const ownerBefore = JSON.stringify(readUserDoc(ichor.homeDir, "owner"))

    // `nobody` in no God cannot even open /live
    const nobodyLive = await fetch(`${ichor.url}/live`, {
      headers: { cookie: `ichor=${NOBODY_TOK}`, origin: ichor.url },
    })
    eq(nobodyLive.status, 403, "nobody in no God is refused on /live")

    const ownerWs = await openWs(ichor.url, OWNER_TOK)
    const memWs = await openWs(ichor.url, MEM_TOK)
    const freshWs = await openWs(ichor.url, FRESH_TOK)

    // `feast` from mem seeds mem's mark to their earlier feast (before early return), despite owner's newer mark
    memWs.send({ order: "feast", at: T_MEM_FEAST })
    await waitDb(
      () => readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY] === T_MEM_FEAST,
      "feast from mem seeds mem's mark to their earlier feast",
    )
    eq(readUserDoc(ichor.homeDir, "mem")?.looked?.["w:lantern"], T_CHAT, "feast keeps mem's other marks")
    eq(readUserDoc(ichor.homeDir, "mem")?.role, "guest", "feast keeps mem's stored role as guest")

    // `feast` with at 0 from fresh (no prior feast) seeds about now
    const beforeFresh = Date.now()
    freshWs.send({ order: "feast", at: 0 })
    await waitDb(
      () => typeof readUserDoc(ichor.homeDir, "fresh")?.looked?.[NEWS_KEY] === "number",
      "feast with at 0 from fresh seeds mark",
    )
    const afterFresh = Date.now()
    const freshMark = readUserDoc(ichor.homeDir, "fresh")?.looked?.[NEWS_KEY] ?? 0
    need(
      freshMark >= beforeFresh - 1_000 && freshMark <= afterFresh + 1_000,
      `fresh mark must seed about now (${beforeFresh}..${afterFresh}), got ${freshMark}`,
    )
    eq(readUserDoc(ichor.homeDir, "fresh")?.role, "guest", "fresh stored role stays guest")

    // `news` from mem with a time older than owner's mark but newer than mem's own moves mem's mark
    memWs.send({ order: "news", at: T_MEM_MOVE })
    await waitDb(
      () => readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY] === T_MEM_MOVE,
      "news from mem moves mem's mark even when older than owner's mark",
    )
    eq(readUserDoc(ichor.homeDir, "mem")?.looked?.["w:lantern"], T_CHAT, "news keeps mem's other marks")

    // Lower `news` from mem is ignored
    memWs.send({ order: "news", at: T_MEM_LOWER })
    await Bun.sleep(150)
    eq(readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY], T_MEM_MOVE, "lower news mark from mem is ignored")

    // Future `news` from mem is clamped to now and keeps other marks
    const farFuture = Date.now() + 86_400_000
    const beforeClamp = Date.now()
    memWs.send({ order: "news", at: farFuture })
    await waitDb(
      () => (readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY] ?? 0) >= beforeClamp,
      "future news mark from mem is clamped to now",
    )
    const clamped = readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY] ?? 0
    need(clamped <= Date.now() + 5_000 && clamped < farFuture, `mem news mark must be clamped to now, got ${clamped}`)
    eq(readUserDoc(ichor.homeDir, "mem")?.looked?.["w:lantern"], T_CHAT, "clamped news keeps mem's other marks")

    // Owner's document is completely unchanged, and mem's stored role stays guest
    eq(JSON.stringify(readUserDoc(ichor.homeDir, "owner")), ownerBefore, "owner document is unchanged by member feast/news")
    eq(readUserDoc(ichor.homeDir, "mem")?.role, "guest", "mem stored role stays guest")

    // `news` from `nobody` in no God (taken out while socket is open) is refused with "Only the owner can do that."
    ownerWs.send({ order: "people.add", project: "lantern", email: "nobody@example.com" })
    await waitDb(
      () => !!readProjectDoc(ichor.homeDir, "lantern")?.members?.includes("nobody"),
      "nobody temporarily added to lantern",
    )
    const nobodyWs = await openWs(ichor.url, NOBODY_TOK)
    ownerWs.send({ order: "people.remove", project: "lantern", user: "nobody" })
    await nobodyWs.nextMsg(m => m.role === "guest")

    nobodyWs.send({ order: "news", at: Date.now() })
    const refused = await nobodyWs.nextMsg(m => "wrong" in m)
    eq(refused.wrong, "Only the owner can do that.", "news from nobody in no God is refused")
    eq(readUserDoc(ichor.homeDir, "nobody")?.looked?.[NEWS_KEY], undefined, "nobody gets no news mark")
    eq(JSON.stringify(readUserDoc(ichor.homeDir, "owner")), ownerBefore, "owner document still unchanged")

    nobodyWs.close()
    freshWs.close()
    memWs.close()
    ownerWs.close()
  } finally {
    await ichor.close()
  }

  console.log("Server checks passed (member feast/news seeding, isolation, clamping, nobody refusal).")
}

// ============================================================================
// 2. BROWSER CHECKS (360x640 with touch, signed in by `ichor` cookie)
// ============================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in deploy/tests/news-members.ts.")
  process.exit(0)
}

{
  const now = Date.now()
  const ago = (m: number) => now - m * 60_000
  const MEM_MARK = ago(100)
  const OWNER_MARK = ago(50)
  const T_FORGE_NEW = ago(10)
  const T_LANTERN_NEW = ago(20)

  const MEM_TOK = "news-mem-browser-mem-tok-1234567890"
  const FRESH_TOK = "news-mem-browser-fresh-tok-1234567890"

  const docs: SeedDoc[] = [
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "lantern",
        name: "Lantern",
        url: "https://example.invalid/lantern.git",
        live: "https://lantern.example/health",
        archived: undefined,
        members: ["mem", "fresh"],
      },
    },
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "forge",
        name: "Forge",
        url: "https://example.invalid/forge.git",
        live: "https://forge.example/health",
        archived: undefined,
        members: ["mem", "fresh"],
      },
    },
    {
      kind: "project",
      doc: {
        ...baseProject,
        id: "secret",
        name: "Secret",
        url: "https://example.invalid/secret.git",
        live: "https://secret.example/health",
        archived: undefined,
        members: [],
      },
    },
    {
      kind: "user",
      doc: {
        id: "owner",
        name: "Owner",
        email: "owner@example.com",
        role: "owner",
        at: ago(5000),
        seen: OWNER_MARK,
        feast: OWNER_MARK,
        looked: { [NEWS_KEY]: OWNER_MARK },
      },
    },
    {
      kind: "user",
      doc: {
        id: "mem",
        name: "Maya",
        email: "mem@example.com",
        role: "guest",
        at: ago(4000),
        seen: MEM_MARK,
        feast: MEM_MARK,
        looked: { [NEWS_KEY]: MEM_MARK },
      },
    },
    {
      kind: "user",
      doc: {
        id: "fresh",
        name: "Sam",
        email: "fresh@example.com",
        role: "guest",
        at: ago(5),
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-forge-new",
        n: 12,
        project: "forge",
        title: "Faster invoice export",
        goal: "Export invoices faster.",
        built: "Invoice export finishes in one second.",
        look: "Open Forge invoices to try it.",
        state: "delivered",
        round: 1,
        at: ago(30),
        ended: T_FORGE_NEW,
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-lantern-new",
        n: 11,
        project: "lantern",
        title: "Saved reading filters",
        goal: "Keep reading filters saved.",
        built: "Saved reading filters stay across visits.",
        look: "Open Lantern to try it.",
        state: "delivered",
        round: 1,
        at: ago(40),
        ended: T_LANTERN_NEW,
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-secret-new",
        n: 13,
        project: "secret",
        title: "Secret vault rotation",
        goal: "Rotate secret keys.",
        built: "Secret vault keys rotate on schedule.",
        look: "Open Secret vault to try it.",
        state: "delivered",
        round: 1,
        at: ago(25),
        ended: ago(5),
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-forge-old",
        n: 5,
        project: "forge",
        title: "Earlier forge layout",
        goal: "Tighten earlier layout.",
        built: "Earlier layout fits narrow screens.",
        look: "Open Forge to try it.",
        state: "delivered",
        round: 1,
        at: ago(240),
        ended: ago(200),
      },
    },
    {
      kind: "server",
      doc: {
        id: "local",
        ssh: null,
        on: true,
        load: { at: ago(0), online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 50 },
      },
    },
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
  ]

  const ichor = await startIchor({
    ownerEmail: "owner@example.com",
    docs,
    sessions: [
      { token: MEM_TOK, user: "mem", email: "mem@example.com", via: "ts" },
      { token: FRESH_TOK, user: "fresh", email: "fresh@example.com", via: "ts" },
    ],
  })

  const browser = await startBrowser({ chromeBin })
  try {
    // 2A. Member `mem` sees the two new quests of forge & lantern (newest first, each with Try it), nothing of secret
    const memPage = await browser.newPage({ width: 360, height: 640, mobile: true, theme: "dark", isolated: true })
    await memPage.setCookie({ name: "ichor", value: MEM_TOK, url: ichor.url })
    await memPage.goto(ichor.url)
    await memPage.waitFor(`document.querySelector("[data-world]")`, "mem All Gods rendered")
    await memPage.waitFor(`document.querySelector("[data-news]")`, "mem sees Since you left card")
    await Bun.sleep(100)

    const info = await memPage.eval<{
      ids: string[]
      tryHrefs: (string | null)[]
      count: string
      hasSecret: boolean
      gotRect: { x: number; y: number; width: number; height: number } | null
      overflow: boolean
    }>(`(() => {
      const card = document.querySelector("[data-news]");
      const rows = [...card.querySelectorAll(".nw-row")];
      const got = card.querySelector(".nw-got");
      const r = got ? got.getBoundingClientRect() : null;
      return {
        ids: rows.map(row => row.getAttribute("data-news-quest") || ""),
        tryHrefs: rows.map(row => row.querySelector(".nw-try")?.getAttribute("href") ?? null),
        count: card.querySelector(".nw-count")?.textContent?.trim() || "",
        hasSecret: (document.body.innerText || "").toLowerCase().includes("secret"),
        gotRect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    })()`)

    eq(info.ids.join(","), "q-forge-new,q-lantern-new", "mem sees exactly the two new quests newest first")
    eq(info.count, "2", "count badge shows 2")
    eq(info.tryHrefs[0], "https://forge.example", "first row has Try it for Forge")
    eq(info.tryHrefs[1], "https://lantern.example", "second row has Try it for Lantern")
    eq(info.hasSecret, false, "nothing of secret appears for mem")
    eq(info.overflow, false, "no sideways overflow at 360x640")
    const gotRect = info.gotRect
    need(gotRect, "Got it button must exist")
    need(gotRect.height >= 44, `Got it must be at least 44px high, got ${gotRect.height}`)

    // Tap Got it -> card disappears, stays gone after reload, owner's mark did not move
    await memPage.touchTap(gotRect.x + gotRect.width / 2, gotRect.y + gotRect.height / 2)
    await memPage.waitFor(`!document.querySelector("[data-news]")`, "tapping Got it clears card for mem")
    await waitDb(
      () => readUserDoc(ichor.homeDir, "mem")?.looked?.[NEWS_KEY] === T_FORGE_NEW,
      "mem news mark saved after Got it",
    )

    await memPage.reload()
    await memPage.waitFor(`document.querySelector("[data-world]")`, "mem All Gods reloaded")
    await Bun.sleep(150)
    eq(await memPage.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), false, "card stays gone for mem after reload")
    eq(readUserDoc(ichor.homeDir, "owner")?.looked?.[NEWS_KEY], OWNER_MARK, "owner mark did not move after mem tapped Got it")
    eq(readUserDoc(ichor.homeDir, "mem")?.role, "guest", "mem stored role stays guest")
    await memPage.close()

    // 2B. Fresh member `fresh` sees All Gods without a card
    const freshPage = await browser.newPage({ width: 360, height: 640, mobile: true, theme: "dark", isolated: true })
    await freshPage.setCookie({ name: "ichor", value: FRESH_TOK, url: ichor.url })
    await freshPage.goto(ichor.url)
    await freshPage.waitFor(`document.querySelector("[data-world]")`, "fresh All Gods rendered")
    await waitDb(
      () => typeof readUserDoc(ichor.homeDir, "fresh")?.looked?.[NEWS_KEY] === "number",
      "fresh news mark seeded on first visit",
    )
    await Bun.sleep(150)
    eq(await freshPage.eval<boolean>(`Boolean(document.querySelector("[data-news]"))`), false, "fresh sees All Gods without a card")
    eq(readUserDoc(ichor.homeDir, "owner")?.looked?.[NEWS_KEY], OWNER_MARK, "owner mark unchanged after fresh visit")
    await freshPage.close()
  } finally {
    await browser.close()
    await ichor.close()
  }
}

console.log("news-members.ts passed (server and Chromium member checks).")
