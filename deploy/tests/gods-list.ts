/**
 * Checks for Urgent Gods first, plain status lines, steady order, Alt+1..9 and guest privacy:
 * 1. Pure unit tests for spaceLine() in src/status.ts (all urgent, working, delivered, fallback, guest, archived cases)
 * 2. Pure unit tests for orderProjects(), orderRooms(), reconcileOrder() in src/web/order.ts (groups, ties, guest, archived)
 * 3. Live headless Chromium checks (skipped cleanly if Chromium is not installed):
 *    - Desktop order, plain lines, gold only for urgent, quiet 1..9 badges & aria-keyshortcuts, AA contrast
 *    - Urgent God rises when mouse is away; held steady under mouse hover, pointer/finger down, keyboard focus, and Alt
 *    - Alt+1 opens the God showing 1 before and after order changes and while held
 *    - Phone (390px, touch): 1..9 hidden, >= 44px targets, zero overflow, steady while #menu stays open, fresh on reopen & foreground
 *    - Guest session: Rooms only, zero urgent wording or gold, ordered by work then recent
 *    - Captures 4 screenshots (phone & desktop, dark & light)
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { basename, join, resolve } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { isStateLine, spaceLine } from "../../src/status.ts"
import type { Message, Project, Quest, Room } from "../../src/types.ts"
import { orderProjects, orderRooms, reconcileOrder, type OrderState } from "../../src/web/order.ts"
import { findChromium } from "../logo-shots.ts"
import { project as sampleProject } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const M = 60_000
const H = 3_600_000
const T0 = Date.parse("2026-06-15T12:00:00Z")

const mkProject = (id: string, name: string, over: Partial<Project> = {}): Project => ({
  ...sampleProject,
  id,
  name,
  live: undefined,
  god: undefined,
  halls: undefined,
  archived: undefined,
  ...over,
})

const mkRoom = (id: string, name: string, gods: string[], over: Partial<Room> = {}): Room => ({
  id,
  name,
  owner: "owner",
  members: ["owner", "guest"],
  gods,
  at: T0 - 10 * H,
  ...over,
})

const mkQuest = (id: string, project: string, state: Quest["state"], over: Partial<Quest> = {}): Quest => ({
  id,
  n: 1,
  project,
  title: "Make the font larger",
  goal: "Make text easier to read.",
  state,
  round: 1,
  at: T0 - 30 * M,
  ...over,
})

const mkMsg = (id: string, project: string, at: number, over: Partial<Message> = {}): Message => ({
  id,
  project,
  from: "you",
  by: "owner",
  text: "Hello there",
  at,
  ...over,
})

// --- 1. Pure unit tests for spaceLine() and isStateLine() ---
;(() => {
  // Asking
  const qAsk = mkQuest("q1", "p1", "asking", { title: "Make the font larger" })
  const slAsk = spaceLine({ quests: [qAsk], now: T0 })
  eq(slAsk?.text, "Waits for your Go: Make the font larger", "asking text")
  eq(slAsk?.ask, true, "asking ask flag")

  // push? without live vs with live
  const qPush = mkQuest("q2", "p1", "push?", { title: "Clean print styles" })
  eq(spaceLine({ quests: [qPush], live: false, now: T0 })?.text, "Waits for your OK to add it to the project: Clean print styles", "push? no-live")
  eq(spaceLine({ quests: [qPush], live: true, now: T0 })?.text, "Waits for your OK to put it live: Clean print styles", "push? live")
  eq(spaceLine({ quests: [qPush], live: id => id === "p1", now: T0 })?.text, "Waits for your OK to put it live: Clean print styles", "push? room callback")

  // Stuck
  const qStuck = mkQuest("q3", "p1", "stuck", { title: "Fix login redirect" })
  eq(spaceLine({ quests: [qStuck], now: T0 })?.text, "Stuck, needs you: Fix login redirect", "stuck text")
  eq(spaceLine({ quests: [qStuck], now: T0 })?.ask, true, "stuck ask")

  // Model choice (wants)
  const qWants = mkQuest("q4", "p1", "working", {
    title: "Rewrite the search bar",
    wants: { tier: "party", model: "a/b", models: [{ model: "a/c" }] },
  })
  eq(spaceLine({ quests: [qWants], now: T0 })?.text, "Waits for your choice of a model: Rewrite the search bar", "wants text")
  eq(spaceLine({ quests: [qWants], now: T0 })?.ask, true, "wants ask")

  // Multiple urgent: chooses the one that has waited longest (by event time, not just q.at) + "and N more"
  const qAskEarlyWait = mkQuest("q5", "p1", "asking", {
    n: 5,
    title: "Waited longest",
    at: T0 - 20 * M,
    events: [{ at: T0 - 15 * M, what: "planned" }],
  })
  const qStuckLaterWait = mkQuest("q6", "p1", "stuck", {
    n: 6,
    title: "Posted earlier but stuck later",
    at: T0 - 40 * M,
    events: [{ at: T0 - 5 * M, what: "stuck", cause: "rounds" }],
  })
  const qPushLatest = mkQuest("q7", "p1", "push?", {
    n: 7,
    title: "Passed just now",
    at: T0 - 50 * M,
    events: [{ at: T0 - 2 * M, what: "passed" }],
  })
  const multi = spaceLine({ quests: [qPushLatest, qStuckLaterWait, qAskEarlyWait], now: T0 })
  eq(multi?.text, "Waits for your Go: Waited longest, and 2 more", "multi urgent chooses longest waiting and adds N more")
  eq(multi?.ask, true, "multi urgent ask")

  // Urgent beats work running
  const qBusy1 = mkQuest("q8", "p1", "working", { title: "Build sidebar" })
  eq(spaceLine({ quests: [qBusy1, qAsk], now: T0 })?.text, "Waits for your Go: Make the font larger", "urgent beats working")

  // Work running: 1 quest vs multiple quests vs God reading vs waiting-only
  const slOne = spaceLine({ quests: [qBusy1], now: T0 })
  eq(slOne?.text, "1 running: Build sidebar", "1 busy quest")
  eq(slOne?.ask, false, "1 busy quest not ask")
  const qBusy2 = mkQuest("q9", "p1", "planning", { title: "Plan layout" })
  const qBusy3 = mkQuest("q10", "p1", "judging", { title: "Check layout" })
  eq(spaceLine({ quests: [qBusy1, qBusy2], now: T0 })?.text, "2 running", "2 busy quests")
  eq(spaceLine({ quests: [qBusy1, qBusy2, qBusy3], now: T0 })?.text, "3 running", "3 busy quests")
  eq(spaceLine({ quests: [], reading: true, now: T0 })?.text, "The God is reading", "God reading")
  const qWaitBehind = mkQuest("qw1", "p1", "working", { title: "Behind another", behind: [1] })
  const qWaitPaused = mkQuest("qw2", "p1", "paused", { title: "Paused work" })
  eq(spaceLine({ quests: [qWaitBehind], now: T0 })?.text, "1 waiting", "1 waiting quest behind another")
  eq(spaceLine({ quests: [qWaitBehind, qWaitPaused], now: T0 })?.text, "2 waiting", "2 waiting quests")

  // Delivered within 24h: just now, min ago, h ago; ignores state lines; hidden when someone wrote since
  const qDelNow = mkQuest("qd1", "p1", "delivered", { title: "Polish header", ended: T0 - 20_000 })
  const slDelNow = spaceLine({ quests: [qDelNow], now: T0 })
  eq(slDelNow?.text, "Delivered just now: Polish header", "delivered just now")
  eq(slDelNow?.fresh, true, "delivered marks fresh")

  const qDelMin = mkQuest("qd2", "p1", "delivered", { title: "Polish header", ended: T0 - 12 * M })
  eq(spaceLine({ quests: [qDelMin], now: T0 })?.text, "Delivered 12 min ago: Polish header", "delivered 12 min ago")

  const qDelHour = mkQuest("qd3", "p1", "delivered", { title: "Polish header", ended: T0 - 3 * H - 20 * M })
  eq(spaceLine({ quests: [qDelHour], now: T0 })?.text, "Delivered 3 h ago: Polish header", "delivered 3 h ago")

  // Past 24h -> undefined
  const qDelOld = mkQuest("qd4", "p1", "delivered", { title: "Old work", ended: T0 - 24 * H })
  eq(spaceLine({ quests: [qDelOld], now: T0 }), undefined, "delivered 24h ago returns undefined")

  // Missing q.ended -> undefined (no invented time)
  const qDelNoEnd = mkQuest("qd5", "p1", "delivered", { title: "No end time", ended: undefined })
  eq(spaceLine({ quests: [qDelNoEnd], now: T0 }), undefined, "delivered without ended returns undefined")

  // Somebody wrote since -> undefined; state lines do NOT count as writing
  eq(spaceLine({ quests: [qDelMin], lastWroteAt: T0 - 5 * M, now: T0 }), undefined, "message written since hides delivered")
  eq(spaceLine({ quests: [qDelMin], lastWroteAt: T0 - 15 * M, now: T0 })?.text, "Delivered 12 min ago: Polish header", "message before delivery keeps delivered")
  eq(isStateLine(mkMsg("done-qd2-0-0-abc", "p1", T0 - 11 * M, { from: "god", quest: "qd2" })), true, "done- is state line")
  eq(isStateLine(mkMsg("asking-q1-0-0-abc", "p1", T0 - 11 * M, { from: "god", quest: "q1" })), true, "asking- is state line")
  eq(isStateLine(mkMsg("reply-m1-123", "p1", T0 - 11 * M, { from: "god" })), false, "normal god reply is not state line")
  eq(isStateLine(mkMsg("m1", "p1", T0 - 11 * M, { from: "you" })), false, "user message is not state line")

  // Long title cut at word boundary (no mid-word cut)
  const qLong = mkQuest("qlong", "p1", "asking", {
    title: "Reorganize every single setting and preference screen for compact mobile viewports without clipping",
  })
  const slLong = spaceLine({ quests: [qLong], now: T0 })!
  need(slLong.text.endsWith("…"), `long title should end with ellipsis: ${slLong.text}`)
  need(slLong.text.length <= 96, `long line should stay compact (${slLong.text.length}): ${slLong.text}`)
  need(!slLong.text.includes("prefe…") && !slLong.text.includes("viewp…"), `must cut at word boundary: ${slLong.text}`)

  // Guest privacy: never mentions asking/push?/stuck/wants, still sees work and recent delivery
  eq(spaceLine({ quests: [qAsk, qPush, qStuck], guest: true, now: T0 }), undefined, "guest sees nothing for urgent-only quests")
  eq(spaceLine({ quests: [qWants], guest: true, now: T0 })?.text, "1 running: Rewrite the search bar", "guest sees working quest without model choice")
  eq(spaceLine({ quests: [qAsk, qBusy1, qBusy2], guest: true, now: T0 })?.text, "2 running", "guest sees working quests ignoring asking")
  eq(spaceLine({ quests: [qAsk, qDelMin], guest: true, now: T0 })?.text, "Delivered 12 min ago: Polish header", "guest sees recent delivery ignoring asking")

  // Archived workspace or quest ignored
  eq(spaceLine({ quests: [qAsk], archived: true, now: T0 }), undefined, "archived workspace returns undefined")
  eq(spaceLine({ quests: [qAsk], archivedProjects: new Set(["p1"]), now: T0 }), undefined, "archived project quest ignored")
})()

// --- 2. Pure unit tests for orderProjects(), orderRooms(), reconcileOrder() ---
{
  const pUrgentOld = mkProject("p-uo", "Zeta")
  const pUrgentNew = mkProject("p-un", "Alpha")
  const pWorkQuest = mkProject("p-wq", "WorkQuest")
  const pWorkRead = mkProject("p-wr", "WorkRead", { god: { server: "s", thread: "t", link: "", model: "m", started: T0 - 1000 } })
  const pIdleNew = mkProject("p-in", "Recent")
  const pTieB = mkProject("p-b", "Same")
  const pTieA = mkProject("p-a", "Same")
  const pTieNameA = mkProject("p-na", "Apple")
  const pArchived = mkProject("p-arch", "ArchivedUrgent", { archived: T0 - 1000 })

  const state: OrderState = {
    me: { id: "owner", name: "Owner", email: "o@e.com", role: "owner", at: T0 - H },
    project: [pTieB, pTieA, pIdleNew, pWorkQuest, pWorkRead, pUrgentOld, pUrgentNew, pTieNameA, pArchived],
    room: [
      mkRoom("r-ask", "RoomAsk", ["p-un"]),
      mkRoom("r-work", "RoomWork", ["p-wq"]),
      mkRoom("r-arch-proj", "RoomArchProj", ["p-arch"]),
      mkRoom("r-new", "RoomNew", ["p-in"]),
      mkRoom("r-archived", "RoomGone", ["p-un"], { archived: T0 - 1000 }),
    ],
    quest: [
      mkQuest("qu1", "p-uo", "stuck"),
      mkQuest("qu2", "p-un", "asking"),
      mkQuest("qw1", "p-wq", "working"),
      mkQuest("qa1", "p-arch", "asking"),
      mkQuest("qr-ask", "p-un", "asking", { room: "r-ask" }),
      mkQuest("qr-work", "p-wq", "working", { room: "r-work" }),
      mkQuest("qr-arch", "p-arch", "asking", { room: "r-arch-proj" }),
    ],
    message: [
      mkMsg("m1", "p-uo", T0 - 10 * M),
      mkMsg("m2", "p-un", T0 - 2 * M),
      mkMsg("m3", "p-wq", T0 - 5 * M),
      mkMsg("m4", "p-wr", T0 - 1 * M),
      mkMsg("m5", "p-in", T0 - 1 * M),
      mkMsg("m6", "p-b", T0 - 20 * M),
      mkMsg("m7", "p-a", T0 - 20 * M),
      mkMsg("m8", "p-na", T0 - 20 * M),
      mkMsg("mr1", "p-un", T0 - 30 * M, { room: "r-ask" }),
      mkMsg("mr2", "p-wq", T0 - 25 * M, { room: "r-work" }),
      mkMsg("mr3", "p-in", T0 - 1 * M, { room: "r-new" }),
      mkMsg("mr4", "p-arch", T0 - 50 * M, { room: "r-arch-proj" }),
    ],
  }

  // Owner Gods order:
  // Urgent: p-un (2m ago) > p-uo (10m ago)
  // Working: p-wr (reading, 1m ago) > p-wq (working quest, 5m ago)
  // Idle: p-in (1m ago) > tie at 20m ago by name: p-na ("Apple") > p-a ("Same", id "p-a") > p-b ("Same", id "p-b")
  // Excluded: p-arch
  eq(
    orderProjects(state).map(p => p.id).join(","),
    "p-un,p-uo,p-wr,p-wq,p-in,p-na,p-a,p-b",
    "owner orderProjects groups + newest + name/id ties",
  )

  // Owner Rooms order: r-ask (urgent) > r-work (working) > r-new (1m ago) > r-arch-proj (50m ago, archived project quest ignored)
  eq(
    orderRooms(state).map(r => r.id).join(","),
    "r-ask,r-work,r-new,r-arch-proj",
    "owner orderRooms groups + archived project ignored",
  )

  // Guest: no Gods, Rooms order ignores urgent (r-work > r-new > r-ask > r-arch-proj)
  const guestState: OrderState = { ...state, me: { id: "guest", name: "Guest", email: "g@e.com", role: "guest", at: T0 - H } }
  eq(orderProjects(guestState).length, 0, "guest sees no Gods")
  eq(
    orderRooms(guestState).map(r => r.id).join(","),
    "r-work,r-new,r-ask,r-arch-proj",
    "guest orderRooms puts work then recent, never urgent",
  )

  // reconcileOrder: keeps held order, drops removed, appends new at end
  eq(
    reconcileOrder(["a", "b", "c"], ["c", "d", "a"]).join(","),
    "a,c,d",
    "reconcileOrder preserves held order, drops gone, appends new at end",
  )
  eq(
    reconcileOrder([], ["x", "y"]).join(","),
    "x,y",
    "reconcileOrder with empty held takes fresh",
  )
}

// --- 3. Live headless Chromium checks ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in gods-list.ts.")
  process.exit(0)
}

const REPO = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync("/tmp/ichor-gods-list-")
const procs: Bun.Subprocess[] = []

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once("error", rej)
    s.listen(0, "127.0.0.1", () => {
      const a = s.address()
      const p = typeof a === "object" && a ? a.port : 0
      s.close(() => res(p))
    })
  })
}

async function cleanup() {
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(200)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  const homeDir = join(tmp, "ichor")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(homeDir, "ichor.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  const put = (kind: string, doc: { id: string } & Record<string, unknown>) =>
    db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

  const now = Date.now()
  const ago = (min: number) => now - min * 60_000

  // 4 active workspaces + 1 archived workspace
  put("project", {
    ...sampleProject,
    id: "lantern",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    live: "https://lantern.example.invalid/health",
    archived: undefined,
  })
  put("project", {
    ...sampleProject,
    id: "bramble",
    name: "Bramble",
    url: "https://example.invalid/bramble.git",
    live: undefined,
    archived: undefined,
  })
  put("project", {
    ...sampleProject,
    id: "cinder",
    name: "Cinder Notes",
    url: "https://example.invalid/cinder.git",
    live: undefined,
    archived: undefined,
  })
  put("project", {
    ...sampleProject,
    id: "quill",
    name: "Quill Accounting",
    url: "https://example.invalid/quill.git",
    live: "https://quill.example.invalid/health",
    archived: undefined,
  })
  put("project", {
    ...sampleProject,
    id: "archived-ws",
    name: "Archived Vault",
    url: "https://example.invalid/vault.git",
    archived: ago(500),
  })

  put("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: ago(1000) })
  put("user", { id: "guest-1", name: "Maya", email: "maya@example.com", role: "guest", at: ago(900) })

  // 3 rooms
  put("room", { id: "room-design", name: "Design Review", owner: "owner", members: ["owner", "guest-1"], gods: ["lantern"], at: ago(500) })
  put("room", { id: "room-build", name: "Build Floor", owner: "owner", members: ["owner", "guest-1"], gods: ["bramble"], at: ago(500) })
  put("room", { id: "room-ops", name: "Ops Room", owner: "owner", members: ["owner", "guest-1"], gods: ["cinder"], at: ago(500) })

  // Lantern: 2 urgent quests (asking waited longer than stuck) -> "Waits for your Go: Make the font larger, and 1 more"
  put("quest", {
    id: "q-lantern-ask",
    project: "lantern",
    n: 1,
    title: "Make the font larger",
    goal: "Increase base reading size.",
    state: "asking",
    round: 1,
    at: ago(45),
    events: [{ at: ago(40), what: "planned" }],
    plan: { summary: "Bump body size.", tests: [], risks: [], assumed: [] },
  })
  put("quest", {
    id: "q-lantern-stuck",
    project: "lantern",
    n: 2,
    title: "Fix mobile header wrap",
    goal: "Prevent header clipping.",
    state: "stuck",
    round: 2,
    at: ago(60),
    events: [{ at: ago(15), what: "stuck", cause: "rounds" }],
  })

  // Bramble: 2 working quests -> "2 quests are under way"
  put("quest", { id: "q-bramble-1", project: "bramble", n: 1, title: "Sync offline notes", goal: "g", state: "working", round: 1, at: ago(30) })
  put("quest", { id: "q-bramble-2", project: "bramble", n: 2, title: "Add export button", goal: "g", state: "judging", round: 1, at: ago(20) })

  // Cinder Notes: delivered 12 min ago + state line after it (doesn't count as writing) + paused asking quest to toggle live
  put("quest", { id: "q-cinder-done", project: "cinder", n: 1, title: "Export plain text", goal: "g", state: "delivered", round: 1, at: ago(40), ended: ago(12) })
  put("quest", {
    id: "q-cinder-ask",
    project: "cinder",
    n: 2,
    title: "Sort tags by use",
    goal: "Sort tags.",
    state: "paused",
    before: "asking",
    round: 1,
    at: ago(35),
    plan: { summary: "Sort tags.", tests: [], risks: [], assumed: [] },
  })

  // Quill: no open quests initially + paused push? quest to toggle live
  put("quest", {
    id: "q-quill-push",
    project: "quill",
    n: 1,
    title: "Print monthly ledger",
    goal: "Ledger view.",
    state: "paused",
    before: "push?",
    round: 1,
    at: ago(30),
  })

  // Archived workspace urgent quest (must not appear)
  put("quest", { id: "q-arch", project: "archived-ws", n: 1, title: "Hidden archived quest", goal: "g", state: "asking", round: 1, at: ago(10) })

  // Room quests: Design Review has asking (urgent for owner, hidden from guest); Build Floor has 1 working
  put("quest", { id: "q-room-ask", project: "lantern", room: "room-design", n: 10, title: "Review homepage colors", goal: "g", state: "asking", round: 1, at: ago(25) })
  put("quest", { id: "q-room-work", project: "bramble", room: "room-build", n: 11, title: "Ship footer links", goal: "g", state: "working", round: 1, at: ago(20) })

  // Messages:
  // Cinder Notes has newest non-state message at 20m ago (before delivery 12m ago), plus a done- state line at 11m ago (so lastAt = 11m ago, newer than Lantern's 25m ago!)
  put("message", { id: "m-lantern", project: "lantern", from: "you", by: "owner", text: "Let us inspect Lantern", at: ago(25) })
  put("message", { id: "m-bramble", project: "bramble", from: "god", text: "Working on Bramble now", at: ago(18) })
  put("message", { id: "m-cinder-old", project: "cinder", from: "you", by: "owner", text: "Please add export", at: ago(20) })
  put("message", { id: "done-q-cinder-done-0-0-abc", project: "cinder", from: "god", quest: "q-cinder-done", text: "Delivered Export plain text.", at: ago(11) })
  put("message", { id: "m-quill", project: "quill", from: "you", by: "owner", text: "Keep ledger numbers crisp", at: ago(50) })

  // Room messages: Ops Room is newest (5m), Build Floor (15m), Design Review (30m)
  put("message", { id: "mr-design", project: "lantern", room: "room-design", from: "you", by: "owner", text: "Look at the palette", at: ago(30) })
  put("message", { id: "mr-build", project: "bramble", room: "room-build", from: "you", by: "owner", text: "Footer looks clean", at: ago(15) })
  put("message", { id: "mr-ops", project: "cinder", room: "room-ops", from: "you", by: "guest-1", text: "Everything is green", at: ago(5) })

  put("server", { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 50 } })
  put("settings", { id: "main", rent: { ...rentDefaults } })
  db.close()

  // Seed a real guest session in auth.db so we can verify guest UI live in Chromium too.
  const guestToken = "guest-session-token-for-gods-list-test-1234567890"
  const guestHash = createHash("sha256").update(guestToken).digest("hex")
  const authDb = new Database(join(homeDir, "auth.db"), { create: true })
  authDb.run("PRAGMA journal_mode = WAL")
  authDb.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  authDb.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [guestHash, "guest-1", "maya@example.com", "ts", now + 3_600_000])
  authDb.close()

  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: homeDir,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: url,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
    },
  })
  procs.push(app)
  for (let i = 0; i < 300; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(app.exitCode === null, "Ichor exited before ready.")
    await Bun.sleep(25)
  }
  const key = readFileSync(join(homeDir, "key"), "utf8").trim()
  const apiQuest = async (id: string, what: "pause" | "resume") => {
    const r = await fetch(`${url}/api/quest/${id}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ what }),
    })
    need(r.ok, `POST /api/quest/${id} (${what}) failed: ${r.status} ${await r.text()}`)
  }

  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check",
    "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); while (!(await reader.read()).done) {} return }
      }
      clearTimeout(timer); rej(new Error(`Chrome exited: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")
  await cdp("Network.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 10_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(35)
    }
    const cur = await evalPage(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",")`); throw new Error(`Timed out waiting for: ${label} (current gods: ${cur})`)
  }
  let touchEnabled = false
  const setViewport = async (width: number, height: number, mobile: boolean, theme: "dark" | "light" = "dark") => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
    if (mobile !== touchEnabled) {
      await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
      touchEnabled = mobile
    }
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "no-preference" }],
    })
  }
  const readRail = () => evalPage<{
    gods: { name: string; line: string; ask: boolean; key: string | null; keyVisible: boolean; shortcut: string | null; h: number }[]
    rooms: { name: string; line: string; ask: boolean; key: string | null }[]
  }>(`(() => {
    const parse = ul => ul ? [...ul.querySelectorAll(".mn-row")].map(b => {
      const k = b.querySelector(".row-key");
      return {
        name: b.querySelector(".mn-row-name")?.textContent ?? "",
        line: b.querySelector(".mn-row-line")?.textContent ?? "",
        ask: b.querySelector(".mn-row-line")?.hasAttribute("data-ask") ?? false,
        key: k?.textContent ?? null,
        keyVisible: k ? getComputedStyle(k).display !== "none" : false,
        shortcut: b.getAttribute("aria-keyshortcuts"),
        h: Math.round(b.getBoundingClientRect().height),
      };
    }) : [];
    return {
      gods: parse(document.querySelector('.mn-list[data-list="gods"]')),
      rooms: parse(document.querySelector('.mn-list[data-list="rooms"]')),
    };
  })()`)

  const shotsDir = process.env.ICHOR_SHOTS_DIR || join(tmp, "shots")
  mkdirSync(shotsDir, { recursive: true })
  const snap = async (filename: string) => {
    await Bun.sleep(100)
    const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    const buf = Buffer.from(data, "base64")
    need(buf.length > 1000, `screenshot ${filename} too small (${buf.length})`)
    writeFileSync(join(shotsDir, filename), buf)
  }

  // Open owner session at desktop 1440x900 dark
  await setViewport(1440, 900, false, "dark")
  await cdp("Page.navigate", { url: `${url}/open/${encodeURIComponent(key)}` })
  await waitFor(`document.querySelectorAll(".mn-scroll .mn-row").length === 7`, "rail rows rendered")

  // --- Test 3A: Initial desktop order, plain lines, gold only on urgent, 1..9 badges & AA contrast ---
  {
    const r = await readRail()
    eq(r.gods.map(x => x.name).join(","), "Lantern,Bramble,Cinder Notes,Quill Accounting", "initial desktop Gods order")
    eq(r.rooms.map(x => x.name).join(","), "Design Review,Build Floor,Ops Room", "initial desktop Rooms order")

    need(r.gods[0]!.line.startsWith("Waits for your Go: Make the font larger") && r.gods[0]!.line.includes("and 2 more"),
      `Lantern line wrong (includes its room asking quest too): ${r.gods[0]!.line}`)
    eq(r.gods[0]!.ask, true, "Lantern is gold")
    eq(r.gods[1]!.line, "3 running", "Bramble working line (2 workspace + 1 room)")
    eq(r.gods[1]!.ask, false, "Bramble is not gold")
    eq(r.gods[2]!.line, "1 waiting", "Cinder waiting line (paused quest)")
    eq(r.gods[2]!.ask, false, "Cinder is not gold")
    eq(r.gods[3]!.line, "1 waiting", "Quill waiting line (paused quest)")
    eq(r.gods[3]!.ask, false, "Quill is not gold")

    eq(r.rooms[0]!.line, "Waits for your Go: Review homepage colors", "Design Review urgent line")
    eq(r.rooms[0]!.ask, true, "Design Review is gold")
    eq(r.rooms[1]!.line, "1 running: Ship footer links", "Build Floor working line")
    eq(r.rooms[1]!.ask, false, "Build Floor is not gold")
    eq(r.rooms[2]!.line, "Maya: Everything is green", "Ops Room falls back to last snippet")
    eq(r.rooms[2]!.ask, false, "Ops Room is not gold")

    // Desktop mouse shows 1..4 on Gods with aria-keyshortcuts, none on Rooms
    eq(r.gods.map(x => x.key).join(","), "1,2,3,4", "desktop Gods show 1..4")
    need(r.gods.every(x => x.keyVisible), "desktop Gods keys must be visible on hover+fine pointer")
    eq(r.gods.map(x => x.shortcut).join(","), "Alt+1,Alt+2,Alt+3,Alt+4", "Gods aria-keyshortcuts")
    need(r.rooms.every(x => x.key === null), "Rooms show no shortcut number")

    // WCAG AA contrast on rail rows & shortcut keys in dark and light
    for (const theme of ["dark", "light"] as const) {
      await setViewport(1440, 900, false, theme)
      await Bun.sleep(80)
      const fails = await evalPage<{ text: string; ratio: number }[]>(`(() => {
        const rootBg = ${JSON.stringify(theme)} === "light" ? [1,1,1,1] : [0,0,0,1];
        let ctx = null;
        function parse(s) {
          if (!s || s === "transparent" || s === "none") return [0,0,0,0];
          const m = s.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
          if (m) { const ch = v => v.endsWith("%") ? parseFloat(v)/100 : parseFloat(v); return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1]; }
          if (!ctx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; ctx = c.getContext("2d", { willReadFrequently: true }); }
          ctx.clearRect(0,0,1,1); ctx.fillStyle = s; ctx.fillRect(0,0,1,1);
          const d = ctx.getImageData(0,0,1,1).data; return [d[0]/255, d[1]/255, d[2]/255, d[3]/255];
        }
        function over(fg, bg) {
          const a = Math.max(0, Math.min(1, fg[3])), o = a + bg[3]*(1-a);
          if (o <= 0) return [0,0,0,0];
          return [(fg[0]*a + bg[0]*bg[3]*(1-a))/o, (fg[1]*a + bg[1]*bg[3]*(1-a))/o, (fg[2]*a + bg[2]*bg[3]*(1-a))/o, o];
        }
        const lin = c => { const v = Math.max(0, Math.min(1, c)); return v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
        const lum = rgb => 0.2126*lin(rgb[0]) + 0.7152*lin(rgb[1]) + 0.0722*lin(rgb[2]);
        const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
        function effBg(el) {
          const chain = []; for (let c = el; c && c.nodeType === 1; c = c.parentElement) chain.push(c);
          chain.reverse(); let bg = rootBg;
          for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] > 0) bg = over(c, bg); }
          return bg;
        }
        const out = [];
        for (const el of document.querySelectorAll(".mn-row .mn-row-name, .mn-row .mn-row-line, .mn-row .mn-row-time, .mn-row .row-key")) {
          const txt = (el.textContent || "").trim();
          if (!txt || getComputedStyle(el).display === "none") continue;
          const bg = effBg(el), fg = over(parse(getComputedStyle(el).color), bg), cr = ratio(fg, bg);
          if (cr < 4.5) out.push({ text: txt.slice(0, 32), ratio: Number(cr.toFixed(2)) });
        }
        return out;
      })()`)
      need(fails.length === 0, `rail contrast < 4.5:1 (${theme}): ${JSON.stringify(fails)}`)
      await snap(`gods-desktop-${theme}.png`)
    }
    await setViewport(1440, 900, false, "dark")
  }

  // --- Test 3B: Phone screenshots (390px dark & light) + 360px touch check, 1..9 hidden, >= 44px targets, no overflow ---
  {
    for (const width of [360, 390]) {
      for (const theme of ["dark", "light"] as const) {
        await setViewport(width, 844, true, theme)
        await evalPage(`location.hash = "#menu"`)
        await waitFor(`document.querySelector(".app[data-view=menu]")`, `phone menu view (${width}px ${theme})`)
        await Bun.sleep(100)
        const r = await readRail()
        need(r.gods.every(x => !x.keyVisible), `phone touch must hide 1..9 shortcut badges (${width}px ${theme})`)
        need(r.gods.every(x => x.h >= 44), `phone row targets must be >= 44px (${width}px ${theme}): ${JSON.stringify(r.gods.map(x => x.h))}`)
        const overflow = await evalPage<number>(`Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".mn-scroll").scrollWidth - document.querySelector(".mn-scroll").clientWidth)`)
        need(overflow <= 0, `phone menu horizontal overflow (${width}px ${theme}): ${overflow}`)
        if (width === 390) await snap(`gods-phone-${theme}.png`)
      }
    }
  }

  // --- Test 3C: Desktop live urgent rise when mouse is away + Alt+1 opens the God that shows 1 ---
  {
    await setViewport(1440, 900, false, "dark")
    await evalPage(`location.hash = "#w/bramble/chat"`)
    await waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Bramble"`, "open Bramble")
    // Move mouse far away from rail
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 })
    await Bun.sleep(60)

    // Alt+1 opens Lantern (currently showing 1)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "1", code: "Digit1", modifiers: 1, windowsVirtualKeyCode: 49 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", modifiers: 0, windowsVirtualKeyCode: 49 })
    await waitFor(`location.hash === "#w/lantern"`, "Alt+1 opened Lantern")

    // Make Cinder Notes urgent (its newest message is 11m ago vs Lantern's 25m ago -> rises to #1!)
    await apiQuest("q-cinder-ask", "resume")
    await waitFor(`document.querySelector('.mn-list[data-list="gods"] .mn-row-name')?.textContent === "Cinder Notes"`, "Cinder Notes rose to #1")
    const afterRise = await readRail()
    eq(afterRise.gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "Cinder Notes rose above Lantern")
    eq(afterRise.gods[0]!.line, "Waits for your Go: Sort tags by use", "Cinder Notes urgent line")
    eq(afterRise.gods[0]!.key, "1", "Cinder Notes now shows 1")

    // Alt+1 now opens Cinder Notes!
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "1", code: "Digit1", modifiers: 1, windowsVirtualKeyCode: 49 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", modifiers: 0, windowsVirtualKeyCode: 49 })
    await waitFor(`location.hash === "#w/cinder"`, "Alt+1 opened Cinder Notes after reorder")
  }

  // --- Test 3D: Desktop steady under mouse hover, pointer down, keyboard focus, and Alt held ---
  {
    const railCenter = await evalPage<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(".mn-scroll").getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 80) };
    })()`)

    // 1) Mouse over the list holds order; text & gold still update in place; moving mouse away lets Quill rise.
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: railCenter.x, y: railCenter.y })
    await Bun.sleep(60)
    await apiQuest("q-quill-push", "resume")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.textContent?.startsWith("Waits for your OK to put it live:")`, "Quill text updated in place while hovered")
    const whileHover = await readRail()
    eq(whileHover.gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "order must NOT move while mouse hovers over list")
    eq(whileHover.gods[3]!.ask, true, "Quill turns gold in place while hovered")

    // Move mouse away -> Quill rises into urgent group (above Bramble, after Lantern since Quill msg is 50m ago)
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 })
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Quill Accounting,Bramble"`, "Quill rose after mouse left")

    // Pause Quill back so it returns to #4
    await apiQuest("q-quill-push", "pause")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Bramble,Quill Accounting"`, "Quill returned to #4 after pause")

    // 2) Finger/pointer down holds order; releasing lets it rise.
    await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 })
    await evalPage(`document.querySelector(".mn-scroll").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }))`)
    await Bun.sleep(40)
    await apiQuest("q-quill-push", "resume")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.hasAttribute("data-ask")`, "Quill gold while pointer down")
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "order must NOT move while finger is down")
    await evalPage(`window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }))`)
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Quill Accounting,Bramble"`, "Quill rose after pointer up")

    // Pause Quill back
    await apiQuest("q-quill-push", "pause")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Bramble,Quill Accounting"`, "Quill back to #4 before keyboard test")

    // 3) Keyboard focus inside list holds order; leaving focus lets it rise.
    await evalPage(`document.querySelector('.mn-list[data-list="gods"] .mn-row').focus()`)
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
    await waitFor(`document.activeElement?.matches?.(".mn-scroll .mn-row:focus-visible")`, "keyboard focus visible inside rail")
    await apiQuest("q-quill-push", "resume")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.hasAttribute("data-ask")`, "Quill gold while keyboard focused")
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "order must NOT move while keyboard focus is inside")
    await evalPage(`document.activeElement?.blur()`)
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Quill Accounting,Bramble"`, "Quill rose after blur")

    // 4) Holding Alt keeps order steady, and pressing 1 opens the God that shows 1.
    await apiQuest("q-quill-push", "pause")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Bramble,Quill Accounting"`, "Quill back to #4 before Alt test")
    await evalPage(`location.hash = "#w/bramble"`)
    await waitFor(`location.hash === "#w/bramble"`, "on Bramble before Alt hold")
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltLeft", modifiers: 1, windowsVirtualKeyCode: 18 })
    await apiQuest("q-quill-push", "resume")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.hasAttribute("data-ask")`, "Quill gold while Alt held")
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "order must NOT move while Alt is held")
    await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "1", code: "Digit1", modifiers: 1, windowsVirtualKeyCode: 49 })
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "1", code: "Digit1", modifiers: 1, windowsVirtualKeyCode: 49 })
    await waitFor(`location.hash === "#w/cinder"`, "Alt+1 while Alt held opened Cinder Notes")
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltLeft", modifiers: 0, windowsVirtualKeyCode: 18 })
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Quill Accounting,Bramble"`, "Quill rose after Alt released")
  }

  // --- Test 3E: Phone menu stays steady while open, refreshes on reopen and on returning to foreground ---
  {
    await apiQuest("q-quill-push", "pause")
    await setViewport(390, 844, true, "dark")
    await evalPage(`location.hash = "#w/lantern/chat"`)
    await waitFor(`document.querySelector(".app[data-view=chat]")`, "phone chat view")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".app[data-view=menu]")`, "phone menu opened")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Bramble,Quill Accounting"`, "phone menu initial order")

    // While #menu is open, Quill becomes urgent -> updates in place, order does NOT change!
    await apiQuest("q-quill-push", "resume")
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.hasAttribute("data-ask")`, "Quill gold on phone menu")
    await Bun.sleep(150)
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Bramble,Quill Accounting", "phone menu must stay steady while open")

    // Leave #menu and reopen it -> order is now refreshed with Quill in urgent group!
    await evalPage(`location.hash = "#w/lantern/chat"`)
    await waitFor(`document.querySelector(".app[data-view=chat]")`, "left phone menu")
    await evalPage(`location.hash = "#menu"`)
    await waitFor(`document.querySelector(".app[data-view=menu]")`, "reopened phone menu")
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Quill Accounting,Bramble", "phone menu refreshed on reopen")

    // Pause Quill while menu stays open -> stays in place until app returns to foreground!
    await apiQuest("q-quill-push", "pause")
    await waitFor(`![...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(b => b.querySelector(".mn-row-name")?.textContent === "Quill Accounting")?.querySelector(".mn-row-line")?.hasAttribute("data-ask")`, "Quill no longer gold on phone menu")
    await Bun.sleep(150)
    eq((await readRail()).gods.map(x => x.name).join(","), "Cinder Notes,Lantern,Quill Accounting,Bramble", "phone menu stays steady on pause while open")

    // App returns to foreground (visibilitychange with hidden=false) -> order refreshes!
    await evalPage(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`)
    await waitFor(`[...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row-name')].map(e => e.textContent).join(",") === "Cinder Notes,Lantern,Bramble,Quill Accounting"`, "phone menu refreshed on foreground")
  }

  // --- Test 3F: Guest session sees Rooms only, no urgent lines, no gold, ordered work -> recent ---
  {
    const { targetId: guestTarget } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
    const { sessionId: guestSession } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId: guestTarget, flatten: true })
    const gcdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, guestSession)
    await gcdp("Page.enable")
    await gcdp("Runtime.enable")
    await gcdp("Network.enable")
    await gcdp("Network.setCookie", { name: "ichor", value: guestToken, url })
    await gcdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await gcdp("Page.navigate", { url })
    const gEval = async <T = any>(expression: string): Promise<T> => {
      const r = await gcdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result?.value as T
    }
    const gEnd = Date.now() + 10_000
    while (Date.now() < gEnd) {
      if (await gEval<boolean>(`document.querySelectorAll(".mn-scroll .mn-row").length === 3`)) break
      await Bun.sleep(35)
    }
    const guestRail = await gEval<{
      hasGods: boolean
      anyAsk: boolean
      rooms: { name: string; line: string }[]
    }>(`(() => ({
      hasGods: [...document.querySelectorAll(".mn-scroll .mn-sec-head h2")].some(h => h.textContent === "Gods"),
      anyAsk: document.querySelectorAll('.mn-scroll [data-ask], .mn-scroll .mn-badge[data-tone="you"]').length > 0,
      rooms: [...document.querySelectorAll(".mn-scroll .mn-row")].map(b => ({
        name: b.querySelector(".mn-row-name")?.textContent ?? "",
        line: b.querySelector(".mn-row-line")?.textContent ?? "",
      })),
    }))()`)
    eq(guestRail.hasGods, false, "guest sees no Gods section")
    eq(guestRail.anyAsk, false, "guest sees zero gold data-ask")
    eq(guestRail.rooms.map(r => r.name).join(","), "Build Floor,Ops Room,Design Review", "guest Rooms order is work -> recent (Design Review urgent does NOT rise)")
    eq(guestRail.rooms[0]!.line, "1 running: Ship footer links", "guest sees working room line")
    eq(guestRail.rooms[2]!.line, "Owner: Look at the palette", "guest sees snippet instead of owner-waiting line in Design Review")
  }

  ws.close()
  console.log("All gods-list checks passed (spaceLine, orderProjects/Rooms, steady hover/touch/focus/Alt, phone freeze/reopen/foreground, Alt+1..9, guest privacy, AA contrast, 4 screenshots).")
} finally {
  await cleanup()
}
