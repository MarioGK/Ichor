/**
 * Checks for unread-mark rules (`src/web/seen.ts`), live store mark/older handling (`src/web/live.ts`),
 * and headless Chromium two-device browser checks for "New since your last visit".
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { lookKey } from "../../src/reply.ts"
import type { Message, User } from "../../src/types.ts"
import { project as sampleProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "../page.ts"
import {
  chatMark,
  createLookState,
  firstNew,
  flushLook,
  hideVisit,
  isOwnMessage,
  leaveVisit,
  LOOK_THROTTLE_MS,
  lookFailed,
  noteBackgroundArrival,
  noteLookKnown,
  openVisit,
  reconnectLook,
  seenInOrder,
  showVisit,
  syncVisitMark,
  VISIT_AWAY_MS,
  wantLook,
  type SeenEntry,
} from "../../src/web/seen.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

// Only an explicit submission in the mounted composer can resume following.
async function checkArrivals() {
  const { localChatSend, onLocalChatSend } = await import("../../src/web/game/chat/arrivals.ts")
  let resumes = 0
  const off = onLocalChatSend("p", () => resumes++)
  localChatSend("other")
  eq(resumes, 0, "another chat cannot move this reader")
  localChatSend("p")
  eq(resumes, 1, "a deliberate local send resumes following")
  off()
  localChatSend("p")
  eq(resumes, 1, "a closed chat ignores sends")

  const skipped = [{ key: "gap", at: 100 }, { key: "arrival", at: 200 }]
  const visible = new Set(["arrival"])
  eq(seenInOrder(skipped, visible, false), undefined, "arrival and replay cannot clear skipped entries")
  eq(seenInOrder(skipped, visible, true), 200, "deliberate return acknowledges the gap")
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ============================================================================
// 1. Purity checks on src/web/seen.ts
// ============================================================================

{
  const src = readFileSync(join(import.meta.dir, "../../src/web/seen.ts"), "utf8")
  need(!/from\s+["']react["']/.test(src), "src/web/seen.ts must not import React.")
  need(!/from\s+["'][^"']*live\.ts["']/.test(src), "src/web/seen.ts must not import live.ts.")
  need(!/\bDate\.now\s*\(|\bperformance\.now\s*\(|\bnew\s+Date\b/.test(src), "src/web/seen.ts must never read the clock itself.")
  eq(VISIT_AWAY_MS, 5 * 60_000, "VISIT_AWAY_MS")
  eq(LOOK_THROTTLE_MS, 2_000, "LOOK_THROTTLE_MS")
}

// ============================================================================
// 2. chatMark: owner with two ids, guest, first time ever
// ============================================================================

{
  const ownerKey: User = { id: "owner", name: "Owner", email: "o@x.com", role: "owner", at: 1, looked: { "w:p1": 100, "w:r1": 400 } }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "o@x.com", role: "owner", at: 2, looked: { "w:p1": 350, "w:p2": 50 } }
  const guest1: User = { id: "g1", name: "Guest 1", email: "g1@x.com", role: "guest", at: 3, looked: { "w:p1": 9999, "w:r1": 220 } }
  const guest2: User = { id: "g2", name: "Guest 2", email: "g2@x.com", role: "guest", at: 4, looked: { "w:r1": 8888 } }
  const users = [ownerKey, ownerTs, guest1, guest2]

  // Owner gets max across all owner docs, ignoring guest docs.
  eq(chatMark(ownerKey, users, lookKey("p1")), 350, "owner key sees max of both owner ids on w:p1")
  eq(chatMark(ownerTs, users, lookKey("p1")), 350, "owner ts sees max of both owner ids on w:p1")
  eq(chatMark(ownerTs, users, lookKey("r1")), 400, "owner ts picks up owner key mark on w:r1")
  eq(chatMark(ownerKey, users, lookKey("p2")), 50, "owner key picks up owner ts mark on w:p2")
  eq(chatMark(ownerKey, users, lookKey("p3")), undefined, "owner first time ever has undefined mark")

  // Owner fallback when me is not in users list yet.
  eq(chatMark(ownerTs, [ownerKey, guest1], "w:p2"), 50, "owner falls back to me.looked if absent from users")
  eq(chatMark(ownerTs, [ownerKey, guest1], "w:p1"), 350, "owner combines absent me.looked with users owner docs")

  // Guest gets only their own mark.
  eq(chatMark(guest1, users, "w:r1"), 220, "guest1 sees only own w:r1 mark")
  eq(chatMark(guest2, users, "w:r1"), 8888, "guest2 sees only own w:r1 mark")
  eq(chatMark(guest1, users, "w:r2"), undefined, "guest first time ever has undefined mark")
  eq(chatMark(guest2, users, "w:p1"), undefined, "guest ignores owner w:p1 mark")
  eq(chatMark(undefined, users, "w:p1"), undefined, "undefined me yields undefined mark")
}

// ============================================================================
// 3. isOwnMessage: matches src/push.ts for owner (2 ids + no by) and guest
// ============================================================================

{
  const ownerKey: User = { id: "owner", name: "Owner", email: "o@x.com", role: "owner", at: 1 }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "o@x.com", role: "owner", at: 2 }
  const guest1: User = { id: "g1", name: "Guest 1", email: "g1@x.com", role: "guest", at: 3 }
  const users = [ownerKey, ownerTs, guest1]

  // Owner signed in via TerraScale id:
  eq(isOwnMessage(ownerTs, { from: "you", by: "ts-owner" }, users), true, "owner own ts id")
  eq(isOwnMessage(ownerTs, { from: "you", by: "owner" }, users), true, "owner key id is own for ts-owner")
  eq(isOwnMessage(ownerTs, { from: "you", by: "owner" }, []), true, "literal 'owner' id is own even without users list")
  eq(isOwnMessage(ownerTs, { from: "you" }, users), true, "message without by is own for owner")
  eq(isOwnMessage(ownerTs, { from: "you", by: "g1" }, users), false, "guest message is not own for owner")
  eq(isOwnMessage(ownerTs, { from: "god", by: "ts-owner" }, users), false, "god message is never own")
  eq(isOwnMessage(ownerTs, { from: "god" }, users), false, "god message without by is never own")

  // Owner signed in via key link ("owner"):
  eq(isOwnMessage(ownerKey, { from: "you", by: "ts-owner" }, users), true, "ts-owner message is own for key owner")
  eq(isOwnMessage(ownerKey, { from: "you", by: "owner" }, users), true, "key owner own message")
  eq(isOwnMessage(ownerKey, { from: "you" }, users), true, "missing by is own for key owner")
  eq(isOwnMessage(ownerKey, { from: "you", by: "g1" }, users), false, "guest message is not own for key owner")

  // Guest:
  eq(isOwnMessage(guest1, { from: "you", by: "g1" }, users), true, "guest own message")
  eq(isOwnMessage(guest1, { from: "you", by: "g2" }, users), false, "other guest message is not own")
  eq(isOwnMessage(guest1, { from: "you", by: "owner" }, users), false, "owner message is not own for guest")
  eq(isOwnMessage(guest1, { from: "you", by: "ts-owner" }, users), false, "ts-owner message is not own for guest")
  eq(isOwnMessage(guest1, { from: "you" }, users), false, "message without by is not own for guest")
  eq(isOwnMessage(guest1, { from: "god", by: "g1" }, users), false, "god message is never own for guest")
  eq(isOwnMessage(undefined, { from: "you", by: "owner" }, users), false, "undefined me never owns message")
}

// ============================================================================
// 4. firstNew: first time ever, borders, own messages between new, same time twice
// ============================================================================

{
  const ownerKey: User = { id: "owner", name: "Owner", email: "", role: "owner", at: 1 }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "", role: "owner", at: 2 }
  const guest1: User = { id: "g1", name: "Guest", email: "", role: "guest", at: 3 }
  const users = [ownerKey, ownerTs, guest1]

  const stream: SeenEntry[] = [
    { key: "day-1", at: 100 }, // divider, neither message nor quest
    { key: "m1", at: 100, message: { from: "god" } },
    { key: "m2", at: 100, message: { from: "god" } }, // same time twice, equal to mark=100
    { key: "m3", at: 105, message: { from: "you", by: "owner" } }, // owner's own (other id)
    { key: "m4", at: 110, message: { from: "god" } }, // first new for owner
    { key: "m5", at: 110, message: { from: "you", by: "g1" } }, // same time twice, guest message (new for owner, own for guest)
    { key: "m6", at: 120, message: { from: "you" } }, // owner without by (between new ones)
    { key: "m7", at: 125, message: { from: "you", by: "ts-owner" } }, // owner's own (between new ones)
    { key: "q1", at: 130, quest: { id: "q1" } }, // quest card
    { key: "day-2", at: 140 }, // divider after mark, must be ignored
  ]

  // First time ever (mark undefined): nothing is new.
  const firstEver = firstNew(stream, undefined, ownerTs, users)
  eq(firstEver.firstKey, undefined, "first time ever has no firstKey")
  eq(firstEver.count, 0, "first time ever has count 0")
  eq(firstEver.entries.length, 0, "first time ever has empty entries")

  // Owner with mark 100: m1/m2 at 100 are not newer; m3/m6/m7 are own; m4, m5, q1 are new.
  const ownerRes = firstNew(stream, 100, ownerTs, users)
  eq(ownerRes.firstKey, "m4", "owner first new skips equal-time and own messages")
  eq(ownerRes.count, 3, "owner counts m4, m5, q1")
  eq(ownerRes.entries.map(e => e.key).join(","), "m4,m5,q1", "owner new entries order")

  // Guest with mark 100: m3, m4, m6, m7, q1 are new; m5 is guest's own.
  const guestRes = firstNew(stream, 100, guest1, users)
  eq(guestRes.firstKey, "m3", "guest sees owner message at 105 as first new")
  eq(guestRes.count, 5, "guest counts m3, m4, m6, m7, q1 (skips own m5)")
  eq(guestRes.entries.map(e => e.key).join(","), "m3,m4,m6,m7,q1", "guest new entries order")

  // Only own messages after mark -> nothing is new.
  const onlyOwn = firstNew(
    [
      { key: "a", at: 200, message: { from: "you", by: "owner" } },
      { key: "b", at: 210, message: { from: "you" } },
    ],
    100,
    ownerTs,
    users,
  )
  eq(onlyOwn.firstKey, undefined, "only own messages yields no firstKey")
  eq(onlyOwn.count, 0, "only own messages yields count 0")
}

// ============================================================================
// 5. Visits: open, quest page (<5m vs ==5m), background (<5m, ==5m, arrival), other device
// ============================================================================

{
  const t0 = 1_000_000
  const opened = openVisit(undefined, "w:p1", 100, t0)
  eq(opened.isNew, true, "initial open starts a new visit")
  eq(opened.visit.mark, 100, "initial open freezes mark")

  // Leaving for a quest page and returning at 4m59.999s -> same visit.
  const onQuest = leaveVisit(opened.visit, "quest", t0 + 10_000)
  need(onQuest, "leaveVisit('quest') keeps suspended visit")
  const backSoon = openVisit(onQuest, "w:p1", 500, t0 + 10_000 + VISIT_AWAY_MS - 1)
  eq(backSoon.isNew, false, "return from quest page at 4m59.999s is same visit")
  eq(backSoon.visit.mark, 100, "same visit preserves original mark")

  // Leaving for a quest page and returning at EXACTLY 5m -> new visit.
  const onQuest2 = leaveVisit(backSoon.visit, "quest", t0 + 20_000)
  const backAt5m = openVisit(onQuest2, "w:p1", 500, t0 + 20_000 + VISIT_AWAY_MS)
  eq(backAt5m.isNew, true, "return from quest page at exactly 5m is new visit")
  eq(backAt5m.visit.mark, 500, "new visit adopts latest mark")

  // Leaving for another chat (not quest page) -> returning immediately is a new visit.
  const leftOther = leaveVisit(backAt5m.visit, "other", t0 + 500_000)
  eq(leftOther, undefined, "leaveVisit('other') ends visit")
  const reopened = openVisit(leftOther, "w:p1", 600, t0 + 500_001)
  eq(reopened.isNew, true, "reopening after leaving for another page is new visit")
  eq(reopened.visit.mark, 600, "reopened visit adopts mark 600")

  // Returning from quest page to a DIFFERENT chat -> new visit.
  const onQuest3 = leaveVisit(reopened.visit, "quest", t0 + 600_000)
  const otherChat = openVisit(onQuest3, "w:r1", 70, t0 + 600_100)
  eq(otherChat.isNew, true, "opening a different chat is always a new visit")
  eq(otherChat.visit.mark, 70, "different chat takes its own mark")

  // Background: < 5m and nothing came -> same visit.
  const hidden1 = hideVisit(reopened.visit, t0 + 700_000)
  const shownSoon = showVisit(hidden1, 750, t0 + 700_000 + VISIT_AWAY_MS - 1, false)
  eq(shownSoon.isNew, false, "background < 5m with no arrival is same visit")
  eq(shownSoon.visit?.mark, 600, "same visit after short background keeps mark")

  // Background: EXACTLY 5m and nothing came -> new visit.
  const hidden2 = hideVisit(shownSoon.visit, t0 + 800_000)
  const shownAt5m = showVisit(hidden2, 750, t0 + 800_000 + VISIT_AWAY_MS, false)
  eq(shownAt5m.isNew, true, "background at exactly 5m is new visit")
  eq(shownAt5m.visit?.mark, 750, "new visit after 5m background adopts mark 750")

  // Background: short time (1s) but something came meanwhile (flag arg) -> new visit.
  const hidden3 = hideVisit(shownAt5m.visit, t0 + 900_000)
  const shownArrived = showVisit(hidden3, 800, t0 + 901_000, true)
  eq(shownArrived.isNew, true, "background with somethingCame=true is new visit")
  eq(shownArrived.visit?.mark, 800, "new visit after background arrival adopts mark 800")

  // Background: short time (1s) with noteBackgroundArrival -> new visit.
  const hidden4 = noteBackgroundArrival(hideVisit(shownArrived.visit, t0 + 950_000))
  const shownNoted = showVisit(hidden4, 900, t0 + 951_000, false)
  eq(shownNoted.isNew, true, "background with noteBackgroundArrival is new visit")
  eq(shownNoted.visit?.mark, 900, "new visit adopts mark 900")

  // Another device raising the mark vs echoing our own look.
  const echo = syncVisitMark(shownNoted.visit, 950, 950)
  eq(echo?.mark, 900, "echo of our own look keeps visit mark frozen while reading")
  const otherDevice = syncVisitMark(echo, 980, 950)
  eq(otherDevice?.mark, 980, "higher mark from another device advances visit mark")
}

// ============================================================================
// 6. seenInOrder: order gap, same time twice, reachedEnd, empty
// ============================================================================

{
  eq(seenInOrder([], new Set(), false), undefined, "empty new entries (not at end)")
  eq(seenInOrder([], new Set(), true), undefined, "empty new entries (at end)")

  const list = [
    { key: "k1", at: 100 },
    { key: "k2", at: 200 },
    { key: "k3", at: 300 },
  ]
  eq(seenInOrder(list, new Set(["k2", "k3"]), false), undefined, "later entries without first do not count")
  eq(seenInOrder(list, new Set(["k1", "k3"]), false), 100, "k3 does not count while k2 before it is unseen")
  eq(seenInOrder(list, new Set(["k1", "k2"]), false), 200, "prefix k1,k2 counts up to 200")
  eq(seenInOrder(list, new Set(["k1", "k2", "k3"]), false), 300, "all on screen counts up to 300")
  eq(seenInOrder(list, new Set(), true), 300, "reaching the end marks all even if none tracked on screen")

  // Same time twice: must NOT advance to T while another entry at T is still unseen!
  const dupes = [
    { key: "a", at: 100 },
    { key: "b1", at: 200 },
    { key: "b2", at: 200 },
    { key: "c", at: 300 },
  ]
  eq(seenInOrder(dupes, new Set(["a", "b1"]), false), 100, "same time twice: b1 without b2 stops at 100, not 200")
  eq(seenInOrder(dupes, new Set(["a", "b1", "b2"]), false), 200, "same time twice: both b1 and b2 seen advances to 200")
  eq(seenInOrder(dupes.slice(1), new Set(["b1"]), false), undefined, "same time twice at start: b1 without b2 returns undefined")
  eq(seenInOrder(dupes.slice(1), new Set(["b1", "b2"]), false), 200, "same time twice at start: both seen returns 200")
  eq(seenInOrder(dupes, new Set(["a"]), true), 300, "same time twice: reaching end marks all up to 300")
}

// ============================================================================
// 7. Sending `look`: throttle 2s, immediate on leave/hide, monotonic, reconnect
// ============================================================================

{
  let s = createLookState(500)
  // Never sends <= known or <= 0.
  eq(wantLook(s, 0, 1000).send, undefined, "never sends 0")
  eq(wantLook(s, 400, 1000).send, undefined, "never sends lower than known")
  eq(wantLook(s, 500, 1000).send, undefined, "never sends equal to known")

  // First higher value sends immediately.
  let act = wantLook(s, 600, 1000)
  eq(act.send, 600, "first higher mark sends immediately")
  eq(act.waitMs, undefined, "no waitMs when sent")
  s = act.state

  // Same value again never resends.
  act = wantLook(s, 600, 5000)
  eq(act.send, undefined, "same value already sent does not resend")

  // Higher value within 2s is throttled.
  act = wantLook(s, 700, 1500)
  eq(act.send, undefined, "throttled at 500ms")
  eq(act.waitMs, 1500, "waitMs is 1500 at t=1500")
  s = act.state

  // Even higher value at 1999ms is still throttled with 1ms left.
  act = wantLook(s, 750, 2999)
  eq(act.send, undefined, "throttled at 1999ms")
  eq(act.waitMs, 1, "waitMs is 1 at t=2999")
  s = act.state

  // At exactly 2000ms (t=3000), flush sends the highest accumulated value (750).
  act = flushLook(s, 3000)
  eq(act.send, 750, "flush at exact 2000ms border sends 750")
  s = act.state

  // Another higher value at t=3100 is throttled, then leaving/hiding flushes at once.
  act = wantLook(s, 820, 3100)
  eq(act.send, undefined, "throttled right after send")
  s = act.state
  act = flushLook(s, 3200, true)
  eq(act.send, 820, "leaving chat or hiding page sends at once")
  s = act.state
  eq(flushLook(s, 3201, true).send, undefined, "repeated immediate flush does not resend same value")

  // Server mark jumping ahead (from another device) suppresses pending send.
  act = wantLook(s, 850, 3300)
  eq(act.send, undefined, "850 is throttled")
  s = noteLookKnown(act.state, 900)
  eq(flushLook(s, 6000).send, undefined, "known 900 suppresses pending 850")

  // Offline / failed send is retried immediately on reconnect if server still behind.
  act = wantLook(s, 950, 6000)
  eq(act.send, 950, "attempts to send 950")
  s = lookFailed(act.state) // order("look") returned false
  act = reconnectLook(s, 900, 6100)
  eq(act.send, 950, "reconnect sends 950 again when server still at 900")
  s = act.state

  // Reconnect after unconfirmed in-flight send: re-sends if server missed it, skips if server got it.
  act = reconnectLook(s, 900, 6200)
  eq(act.send, 950, "reconnect re-sends unconfirmed 950 when server still reports 900")
  s = act.state
  act = reconnectLook(s, 950, 6300)
  eq(act.send, undefined, "reconnect does not re-send when server already confirms 950")
}

// ============================================================================
// 8. Live store (`src/web/live.ts`) fed by a stub WebSocket
// ============================================================================

{
  type StubWs = {
    url: string
    readyState: number
    sent: any[]
    onopen: (() => void) | null
    onmessage: ((e: { data: string }) => void) | null
    onclose: (() => void) | null
    send(data: string): void
    receive(msg: unknown): void
    close(): void
  }

  const sockets: StubWs[] = []
  const winListeners = new Map<string, Set<() => void>>()
  const docListeners = new Map<string, Set<() => void>>()
  const addMap = (m: Map<string, Set<() => void>>, ev: string, fn: () => void) => {
    let s = m.get(ev)
    if (!s) m.set(ev, s = new Set())
    s.add(fn)
  }

  class FakeWebSocket implements StubWs {
    url: string
    readyState = 1
    sent: any[] = []
    onopen: (() => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onclose: (() => void) | null = null
    constructor(url: string) {
      this.url = url
      sockets.push(this)
    }
    send(data: string) { this.sent.push(JSON.parse(data)) }
    receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }) }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
  }

  const g = globalThis as Record<string, unknown>
  const savedGlobals: Record<string, unknown> = {
    location: g.location,
    addEventListener: g.addEventListener,
    window: g.window,
    document: g.document,
    WebSocket: g.WebSocket,
    fetch: g.fetch,
  }
  const restoreGlobals = () => {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  }
  g.location = { protocol: "http:", host: "127.0.0.1:1", reload() {} }
  g.addEventListener = (ev: string, fn: () => void) => addMap(winListeners, ev, fn)
  g.window = { addEventListener: g.addEventListener }
  g.document = {
    hidden: false,
    activeElement: null,
    addEventListener: (ev: string, fn: () => void) => addMap(docListeners, ev, fn),
  }
  g.WebSocket = FakeWebSocket
  g.fetch = async () => new Response(null, { status: 200 })

  try {
  const live = await import("../../src/web/live.ts")
  eq(sockets.length, 1, "live.ts opens one stub WebSocket on import")
  const ws1 = sockets[0]!
  ws1.onopen?.()

  let liveNotifies = 0
  const unsubLive = live.onLive(() => { liveNotifies++ })
  const p1Marks: (number | undefined)[] = []
  const p2Marks: (number | undefined)[] = []
  const r1Marks: (number | undefined)[] = []
  const unsubP1 = live.onMark("w:p1", v => p1Marks.push(v))
  const unsubP2 = live.onMark("w:p2", v => p2Marks.push(v))
  const unsubR1 = live.onMark("w:r1", v => r1Marks.push(v))

  const ownerKey: User = { id: "owner", name: "Owner", email: "o@x.com", role: "owner", at: 1, looked: { "w:p1": 100 } }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "o@x.com", role: "owner", at: 2, looked: { "w:p1": 250, "w:p2": 50 } }
  const guest1: User = { id: "g1", name: "Guest", email: "g1@x.com", role: "guest", at: 3, looked: { "w:p1": 9999, "w:r1": 40 } }

  // Initial hello
  ws1.receive({
    hello: "v1",
    me: ownerTs,
    docs: { user: [ownerKey, ownerTs, guest1] },
  })
  await sleep(15)

  eq(live.currentMark("w:p1"), 250, "hello sets w:p1 mark to max of owner docs (ignoring guest)")
  eq(live.currentMark("w:p2"), 50, "hello sets w:p2 mark")
  eq(live.currentMark("w:r1"), undefined, "hello leaves unseen w:r1 mark undefined for owner")
  eq(p1Marks.join(","), "250", "w:p1 mark listener got 250 on hello")
  eq(p2Marks.join(","), "50", "w:p2 mark listener got 50 on hello")
  eq(r1Marks.length, 0, "w:r1 mark listener not called when still undefined")

  // Verify useMark() works inside React render as well.
  function MarkProbe({ chatKey }: { chatKey: string }) {
    const m = live.useMark(chatKey)
    return createElement("span", null, m === undefined ? "none" : String(m))
  }
  eq(renderToStaticMarkup(createElement(MarkProbe, { chatKey: "w:p1" })), "<span>250</span>", "useMark renders 250")
  eq(renderToStaticMarkup(createElement(MarkProbe, { chatKey: "w:r1" })), "<span>none</span>", "useMark renders none")

  // TRAP CHECK 1: user doc changes ONLY `looked` on me (higher mark) ->
  // live.user and live.me keep identity, useLive() listeners NOT called, w:p1 mark listener IS called, w:p2 is NOT.
  const snapBefore = live.liveSnapshot()
  const usersBefore = snapBefore.user
  const meBefore = snapBefore.me
  const notifiesBefore = liveNotifies

  ws1.receive({ kind: "user", doc: { ...ownerTs, looked: { "w:p1": 400, "w:p2": 50 } } })
  await sleep(15)

  eq(live.liveSnapshot(), snapBefore, "looked-only change keeps live snapshot identity")
  eq(live.liveSnapshot().user, usersBefore, "looked-only change keeps live.user identity")
  eq(live.liveSnapshot().me, meBefore, "looked-only change keeps live.me identity")
  eq(liveNotifies, notifiesBefore, "looked-only change does not notify useLive listeners")
  eq(live.currentMark("w:p1"), 400, "w:p1 mark updated to 400")
  eq(renderToStaticMarkup(createElement(MarkProbe, { chatKey: "w:p1" })), "<span>400</span>", "useMark reflects 400")
  eq(p1Marks.join(","), "250,400", "w:p1 mark listener notified with 400")
  eq(p2Marks.join(","), "50", "w:p2 mark listener NOT notified when w:p2 unchanged")

  // TRAP CHECK 2: second owner id ("owner") raises mark higher (500) -> still keeps live.user/me identity, updates w:p1!
  ws1.receive({ kind: "user", doc: { ...ownerKey, looked: { "w:p1": 500 } } })
  await sleep(15)
  eq(live.liveSnapshot().user, usersBefore, "other owner looked-only change keeps live.user identity")
  eq(live.liveSnapshot().me, meBefore, "other owner looked-only change keeps live.me identity")
  eq(liveNotifies, notifiesBefore, "other owner looked-only change does not notify useLive listeners")
  eq(live.currentMark("w:p1"), 500, "w:p1 mark updated to 500 from key owner id")
  eq(p1Marks.join(","), "250,400,500", "w:p1 mark listener notified with 500")

  // TRAP CHECK 3: user doc changes ONLY `seen` (and then both `looked` + `seen`) -> keeps live.user/me identity.
  ws1.receive({ kind: "user", doc: { ...ownerTs, looked: { "w:p1": 400, "w:p2": 50 }, seen: 123_456 } })
  await sleep(15)
  eq(live.liveSnapshot().user, usersBefore, "seen-only change keeps live.user identity")
  eq(live.liveSnapshot().me, meBefore, "seen-only change keeps live.me identity")
  eq(liveNotifies, notifiesBefore, "seen-only change does not notify useLive listeners")
  eq(p1Marks.join(","), "250,400,500", "seen-only change does not notify mark listener")

  ws1.receive({ kind: "user", doc: { ...ownerTs, looked: { "w:p1": 550, "w:p2": 50 }, seen: 123_999 } })
  await sleep(15)
  eq(live.liveSnapshot().user, usersBefore, "looked+seen-only change keeps live.user identity")
  eq(live.liveSnapshot().me, meBefore, "looked+seen-only change keeps live.me identity")
  eq(liveNotifies, notifiesBefore, "looked+seen-only change does not notify useLive listeners")
  eq(live.currentMark("w:p1"), 550, "looked+seen-only updates mark to 550")
  eq(p1Marks.join(","), "250,400,500,550", "looked+seen-only notifies w:p1 mark listener")

  // TRAP CHECK 4: user doc changes `name` -> DOES renew live.user and live.me and notifies useLive listeners.
  ws1.receive({ kind: "user", doc: { ...ownerTs, looked: { "w:p1": 550, "w:p2": 50 }, seen: 123_999, name: "Mario G" } })
  await sleep(15)
  need(live.liveSnapshot().user !== usersBefore, "name change renews live.user")
  need(live.liveSnapshot().me !== meBefore, "name change renews live.me")
  eq(live.liveSnapshot().me?.name, "Mario G", "live.me gets updated name")
  need(liveNotifies > notifiesBefore, "name change notifies useLive listeners")

  // Other user's `name` change renews live.user while keeping live.me identity.
  const usersAfterMeRename = live.liveSnapshot().user
  const meAfterRename = live.liveSnapshot().me
  const notifiesAfterMeRename = liveNotifies
  ws1.receive({ kind: "user", doc: { ...guest1, name: "Guest Renamed" } })
  await sleep(15)
  need(live.liveSnapshot().user !== usersAfterMeRename, "other user name change renews live.user")
  eq(live.liveSnapshot().me, meAfterRename, "other user name change keeps live.me identity")
  need(liveNotifies > notifiesAfterMeRename, "other user name change notifies useLive listeners")

  // `look` is quiet in order(): does not clear an existing wrong error when connected.
  ws1.receive({ wrong: "Something else failed." })
  await sleep(15)
  eq(live.liveSnapshot().wrong, "Something else failed.", "wrong message is showing")
  const sentBeforeLook = ws1.sent.length
  eq(live.order("look", { project: "p1", at: 600 }), true, "order('look') sends while connected")
  await sleep(15)
  eq(ws1.sent.length, sentBeforeLook + 1, "look sent over socket")
  eq(ws1.sent.at(-1)?.order, "look", "sent order is look")
  eq(live.liveSnapshot().wrong, "Something else failed.", "connected order('look') does NOT clear showing error")

  // `older` with `since` and `to`, plus `onOlder` listener.
  const olderEvents: Array<{ key: string; to?: string; since?: number; count: number; lost?: boolean }> = []
  const unsubOlder = live.onOlder(e => olderEvents.push(e))

  // Empty answer to `older` with `since` -> must NOT set live.first[key].
  eq(live.order("older", { project: "p1", before: 1000, since: 500 }), true, "send older with since")
  ws1.receive({ older: [] })
  await sleep(15)
  eq(live.liveSnapshot().first.p1, undefined, "empty older(since) does NOT mark first['p1']")
  eq(olderEvents.length, 1, "onOlder fired for empty older(since)")
  eq(olderEvents[0]?.key, "p1", "onOlder key")
  eq(olderEvents[0]?.since, 500, "onOlder since")
  eq(olderEvents[0]?.to, undefined, "onOlder to undefined")
  eq(olderEvents[0]?.count, 0, "onOlder count 0")
  eq(olderEvents[0]?.lost, undefined, "onOlder not lost")

  // Empty answer to `older` with `since: 0` -> also must NOT set live.first[key].
  eq(live.order("older", { project: "p1", before: 1000, since: 0 }), true, "send older with since=0")
  ws1.receive({ older: [] })
  await sleep(15)
  eq(live.liveSnapshot().first.p1, undefined, "empty older(since: 0) does NOT mark first['p1']")
  eq(olderEvents[1]?.since, 0, "onOlder preserves since=0")
  eq(olderEvents[1]?.count, 0, "onOlder count 0 for since=0")

  // Empty answer to `older` with `to` -> must NOT set live.first[key], tells page original is gone.
  eq(live.order("older", { project: "r1", before: 1000, to: "gone-msg" }), true, "send older with to")
  ws1.receive({ older: [] })
  await sleep(15)
  eq(live.liveSnapshot().first.r1, undefined, "empty older(to) does NOT mark first['r1']")
  eq(olderEvents[2]?.key, "r1", "onOlder key of the second chat")
  eq(olderEvents[2]?.to, "gone-msg", "onOlder to")
  eq(olderEvents[2]?.count, 0, "onOlder count 0 for missing original")

  // Non-empty answer to `older` with `since` -> merges messages and reports count.
  const olderMsgs: Message[] = [
    { id: "om1", project: "p1", from: "god", text: "old 1", at: 510 },
    { id: "om2", project: "p1", from: "god", text: "old 2", at: 520 },
  ]
  eq(live.order("older", { project: "p1", before: 1000, since: 500 }), true, "send older(since) with results")
  ws1.receive({ older: olderMsgs })
  await sleep(15)
  eq(live.liveSnapshot().message.filter(m => m.id === "om1" || m.id === "om2").length, 2, "older messages added to live.message")
  eq(olderEvents[3]?.count, 2, "onOlder reports 2 messages")

  // Empty answer to plain `older` (no `to`, no `since`) -> DOES set live.first[key] = true.
  eq(live.order("older", { project: "p1", before: 500 }), true, "send plain older")
  ws1.receive({ older: [] })
  await sleep(15)
  eq(live.liveSnapshot().first.p1, true, "empty plain older marks first['p1'] = true")
  eq(olderEvents[4]?.key, "p1", "onOlder key for plain older")
  eq(olderEvents[4]?.to, undefined, "plain older to undefined")
  eq(olderEvents[4]?.since, undefined, "plain older since undefined")
  eq(olderEvents[4]?.count, 0, "plain older count 0")

  // Lost connection while `older` requests are pending -> onOlder fires with lost: true so nobody waits forever.
  eq(live.order("older", { project: "p1", before: 500, to: "m-lost" }), true, "queue older(to) before drop")
  eq(live.order("older", { project: "r1", before: 500, since: 123 }), true, "queue older(since) before drop")
  live.clearWrong()
  await sleep(15)
  eq(live.liveSnapshot().wrong, "", "cleared wrong before disconnect test")

  ws1.close()
  await sleep(15)

  eq(olderEvents.length, 7, "onOlder fired for both pending older requests on disconnect")
  eq(olderEvents[5]?.key, "p1", "lost older #1 key")
  eq(olderEvents[5]?.to, "m-lost", "lost older #1 to")
  eq(olderEvents[5]?.count, 0, "lost older #1 count 0")
  eq(olderEvents[5]?.lost, true, "lost older #1 lost flag")
  eq(olderEvents[6]?.key, "r1", "lost older #2 key")
  eq(olderEvents[6]?.since, 123, "lost older #2 since")
  eq(olderEvents[6]?.count, 0, "lost older #2 count 0")
  eq(olderEvents[6]?.lost, true, "lost older #2 lost flag")

  // `look` without a connection: returns false and sets NO error text.
  eq(live.order("look", { project: "p1", at: 700 }), false, "order('look') returns false while disconnected")
  await sleep(15)
  eq(live.liveSnapshot().wrong, "", "order('look') without connection sets NO error")

  // A non-quiet order sets an error while disconnected, and `look` afterwards keeps it untouched.
  eq(live.order("quest", { id: "q1", what: "go" }), false, "non-quiet order returns false while disconnected")
  await sleep(15)
  need(live.liveSnapshot().wrong.length > 0, "non-quiet order sets wrong while disconnected")
  const prevWrong = live.liveSnapshot().wrong
  eq(live.order("look", { project: "p1", at: 701 }), false, "order('look') returns false while disconnected with error showing")
  await sleep(15)
  eq(live.liveSnapshot().wrong, prevWrong, "disconnected order('look') does not clear or overwrite showing error")
  live.clearWrong()

  // Reconnect via `online` nudge (also clears retry timer) and verify `hello` refreshes marks (guest case too!).
  for (const fn of winListeners.get("online") ?? []) fn()
  eq(sockets.length, 2, "online nudge opened a new WebSocket")
  const ws2 = sockets[1]!
  ws2.onopen?.()

  // Hello as guest1: w:p1 mark drops to undefined (guest cannot use owner marks, and guest1 has no own w:p1 here), w:r1 becomes 40.
  const guestClean: User = { id: "g1", name: "Guest", email: "g1@x.com", role: "guest", at: 3, looked: { "w:r1": 40 } }
  const ownerToo: User = { id: "owner", name: "Owner", email: "", role: "owner", at: 1, looked: { "w:r1": 999 } }
  ws2.receive({
    hello: "v1",
    me: guestClean,
    docs: { user: [guestClean, ownerToo] },
  })
  await sleep(15)

  eq(live.currentMark("w:p1"), undefined, "hello refresh clears stale w:p1 mark for guest")
  eq(p1Marks.at(-1), undefined, "w:p1 mark listener notified with undefined on hello refresh")
  eq(live.currentMark("w:r1"), 40, "hello refresh sets guest w:r1 mark to 40 (ignores owner 999)")
  eq(r1Marks.join(","), "40", "w:r1 listener got 40 on hello")

  const guestSnap = live.liveSnapshot()
  const guestUsers = guestSnap.user
  const guestMe = guestSnap.me
  const guestNotifies = liveNotifies

  // Guest updates own `looked` -> keeps live.user and live.me identity, notifies w:r1 mark listener.
  ws2.receive({ kind: "user", doc: { ...guestClean, looked: { "w:r1": 85 } } })
  await sleep(15)
  eq(live.liveSnapshot().user, guestUsers, "guest looked-only keeps live.user identity")
  eq(live.liveSnapshot().me, guestMe, "guest looked-only keeps live.me identity")
  eq(liveNotifies, guestNotifies, "guest looked-only does not notify useLive")
  eq(live.currentMark("w:r1"), 85, "guest w:r1 mark updated to 85")
  eq(r1Marks.join(","), "40,85", "guest w:r1 listener got 85")

  // Owner updates `looked` in room -> guest's mark stays 85 and live.user/me keep identity.
  ws2.receive({ kind: "user", doc: { ...ownerToo, looked: { "w:r1": 1200 } } })
  await sleep(15)
  eq(live.liveSnapshot().user, guestUsers, "owner looked-only in guest session keeps live.user identity")
  eq(live.currentMark("w:r1"), 85, "guest mark ignores owner looked change")
  eq(r1Marks.join(","), "40,85", "guest w:r1 listener not called on owner looked change")

  unsubLive()
  unsubP1()
  unsubP2()
  unsubR1()
  unsubOlder()
  live.clearWrong()
  live.clearNotice()
  } finally {
    restoreGlobals()
  }
}

// ============================================================================
// 9. Headless Chromium two-device checks ("New since your last visit")
// ============================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  await checkArrivals()
  console.log("seen.ts passed (pure rules + live store; Chromium not installed, skipping browser checks).")
  process.exit(0)
}

{
  const now = Date.now()
  const ago = (min: number) => now - min * 60_000
  const OWNER_TS_TOKEN = "owner-ts-session-seen-check-1234567890"
  const GUEST_TOKEN = "guest-session-seen-check-1234567890"

  const smallMark = ago(20)
  const manyMark = ago(75)
  const manyUpdateAt = (n: number) => ago(70 - (n - 1) * 2)
  const deepMark = ago(1955)
  const jumpsMark = ago(110)
  const sharedOwnerMark = ago(36)
  const sharedGuestMark = ago(44)

  const docs: SeedDoc[] = [
    // Two owner user documents: key link ("owner") and TerraScale ("ts-owner"), sharing the same owner email.
    {
      kind: "user",
      doc: {
        id: "owner",
        name: "Owner",
        email: "owner@example.com",
        role: "owner",
        at: ago(3000),
        looked: {
          "w:small": smallMark,
          "w:deep": deepMark,
          "w:jumps": jumpsMark,
          "w:shared": sharedOwnerMark,
        },
      },
    },
    {
      kind: "user",
      doc: {
        id: "ts-owner",
        name: "Mario",
        email: "owner@example.com",
        role: "owner",
        at: ago(2900),
        looked: {
          // Stored only on the TerraScale owner doc to prove key-link phone picks it up.
          "w:many": manyMark,
        },
      },
    },
    {
      kind: "user",
      doc: {
        id: "guest-1",
        name: "Maya",
        email: "maya@example.com",
        role: "guest",
        at: ago(2800),
        looked: {
          "w:shared": sharedGuestMark,
        },
      },
    },

    // Workspaces
    {
      kind: "project",
      doc: {
        ...sampleProject,
        id: "small",
        name: "Small Harbor",
        url: "https://example.invalid/small.git",
        archived: undefined,
        fresh: [{ id: "fresh-small-1", at: ago(15) }],
      },
    },
    {
      kind: "project",
      doc: { ...sampleProject, id: "many", name: "Many Creek", url: "https://example.invalid/many.git", archived: undefined },
    },
    {
      kind: "project",
      doc: { ...sampleProject, id: "deep", name: "Deep Canyon", url: "https://example.invalid/deep.git", archived: undefined },
    },
    {
      kind: "project",
      doc: { ...sampleProject, id: "jumps", name: "Jump Ridge", url: "https://example.invalid/jumps.git", archived: undefined },
    },
    {
      kind: "project",
      doc: { ...sampleProject, id: "first", name: "First Cove", url: "https://example.invalid/first.git", archived: undefined },
    },
    {
      kind: "project",
      doc: { ...sampleProject, id: "shared", name: "Shared Hall", url: "https://example.invalid/shared.git", archived: undefined, members: ["guest-1"] },
    },

    // 1. `small`: fits on screen + has a "Fresh start" line at ago(15) + 2 unread messages after smallMark (ago(20)).
    { kind: "message", doc: { id: "m-small-old-1", project: "small", from: "you", by: "owner", text: "Earlier harbor note.", at: ago(30) } },
    { kind: "message", doc: { id: "m-small-old-2", project: "small", from: "god", text: "Noted before fresh start.", at: ago(22) } },
    { kind: "message", doc: { id: "m-small-new-1", project: "small", from: "god", text: "First unread update in Small Harbor.", at: ago(10) } },
    { kind: "message", doc: { id: "m-small-new-2", project: "small", from: "god", text: "Second unread update in Small Harbor.", at: ago(8) } },

    // 2. `many`: 8 read + 24 unread (does not fit on screen). Mark lives on `ts-owner`.
    ...Array.from({ length: 8 }, (_, i): SeedDoc => ({
      kind: "message",
      doc: {
        id: `m-many-old-${i + 1}`,
        project: "many",
        from: i % 2 === 0 ? "you" : "god",
        ...(i % 2 === 0 ? { by: "ts-owner" } : {}),
        text: `Many Creek read note ${i + 1} before the unread line.`,
        at: ago(92 - i * 2),
      },
    })),
    ...Array.from({ length: 24 }, (_, i): SeedDoc => ({
      kind: "message",
      doc: {
        id: `m-many-new-${i + 1}`,
        project: "many",
        from: "god",
        // Leave a real gap between the replayed viewport and the centered divider.
        text: `Many Creek unread update #${i + 1}. The bridge inspection is complete. The crew checked the west approach, cleared debris from the channel and recorded the water level for tomorrow's report.`,
        at: manyUpdateAt(i + 1),
      },
    })),

    // 3. `deep`: 325 messages — 10 read + 315 unread (> 300 new messages).
    ...Array.from({ length: 325 }, (_, i): SeedDoc => {
      const n = i + 1
      const id = `m-deep-${String(n).padStart(3, "0")}`
      const at = ago(2000 - i * 5)
      return {
        kind: "message",
        doc: {
          id,
          project: "deep",
          from: n <= 10 && n % 2 === 1 ? "you" : "god",
          ...(n <= 10 && n % 2 === 1 ? { by: "owner" } : {}),
          text: n === 10
            ? "Last read message right above the 315 unread updates."
            : n === 11
              ? "First of 315 unread messages in Deep Canyon."
              : `Deep Canyon entry #${n}`,
          at,
        },
      }
    }),

    // 4. `jumps`: 5 read + 25 unread; last message has search token + reply quote back to old message.
    ...Array.from({ length: 5 }, (_, i): SeedDoc => ({
      kind: "message",
      doc: {
        id: `m-j-old-${i + 1}`,
        project: "jumps",
        from: "god",
        text: `Jump Ridge read entry ${i + 1}.`,
        at: ago(120 - i * 2),
      },
    })),
    ...Array.from({ length: 25 }, (_, i): SeedDoc => {
      const n = i + 1
      const isLast = n === 25
      return {
        kind: "message",
        doc: {
          id: `m-j-new-${n}`,
          project: "jumps",
          from: "god",
          text: isLast ? "Final ridge message with search token cobalt-7742." : `Jump Ridge unread entry #${n}.`,
          ...(isLast ? { re: { message: "m-j-old-2", project: "jumps", from: "god", text: "Jump Ridge read entry 2." } } : {}),
          at: ago(100 - i * 2),
        },
      }
    }),

    // 5. `first`: first time ever (no looked mark).
    { kind: "message", doc: { id: "m-first-1", project: "first", from: "you", by: "owner", text: "Hello First Cove.", at: ago(40) } },
    { kind: "message", doc: { id: "m-first-2", project: "first", from: "god", text: "Welcome to First Cove.", at: ago(38) } },
    { kind: "message", doc: { id: "m-first-3", project: "first", from: "god", text: "Ready whenever you are.", at: ago(36) } },

    // 6. `shared`, with a member: 5 messages; guest mark is at m-r-1 (ago(44)), owner mark is at m-r-3 (ago(36)).
    { kind: "message", doc: { id: "m-r-1", project: "shared", from: "you", by: "owner", text: "Opening note.", at: ago(44) } },
    { kind: "message", doc: { id: "m-r-2", project: "shared", from: "god", text: "First guest-unseen note.", at: ago(40) } },
    { kind: "message", doc: { id: "m-r-3", project: "shared", from: "you", by: "guest-1", text: "Guest checked in.", at: ago(36) } },
    { kind: "message", doc: { id: "m-r-4", project: "shared", from: "god", text: "First owner-unseen update.", at: ago(28) } },
    { kind: "message", doc: { id: "m-r-5", project: "shared", from: "you", by: "guest-1", text: "Second owner-unseen update.", at: ago(24) } },

    { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
  ]

  const ichor = await startIchor({
    docs,
    ownerEmail: "owner@example.com",
    sessions: [
      { token: OWNER_TS_TOKEN, user: "ts-owner", email: "owner@example.com", via: "ts" },
      { token: GUEST_TOKEN, user: "guest-1", email: "maya@example.com", via: "ts" },
    ],
  })
  const browser = await startBrowser({ chromeBin })

  const readOwnerMark = (chatKey: string): number | undefined => {
    let best: number | undefined
    for (const u of ichor.ts.docs<User>("user")) {
      if (u.role !== "owner") continue
      const v = u.looked?.[chatKey]
      if (typeof v === "number" && (best === undefined || v > best)) best = v
    }
    return best
  }

  const readUserMark = (userId: string, chatKey: string): number | undefined => {
    return ichor.ts.get<User>("user", userId)?.looked?.[chatKey]
  }

  const waitServerMark = async (fn: () => number | undefined, pred: (v: number | undefined) => boolean, label: string, timeoutMs = 8_000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (pred(fn())) return
      await Bun.sleep(40)
    }
    throw new Error(`Timed out waiting for server mark (${label}); current=${JSON.stringify(fn())}`)
  }

  const contrastScript = (theme: "dark" | "light", selector: string) => `(() => {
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
    const fails = [];
    for (const root of document.querySelectorAll(${JSON.stringify(selector)})) {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const txt = (n.nodeValue || "").trim();
        if (!txt) continue;
        const el = n.parentElement;
        if (!el || getComputedStyle(el).display === "none") continue;
        const bg = effBg(el), fg = over(parse(getComputedStyle(el).color), bg), cr = ratio(fg, bg);
        if (cr < 4.5) fails.push({ text: txt.slice(0, 32), ratio: Number(cr.toFixed(2)) });
      }
    }
    return fails;
  })()`

  try {
    // Two browser contexts for the same owner: Phone via key link ("owner"), Desktop via TerraScale ("ts-owner").
    const phone = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark", isolated: true })
    const desktop = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })

    await phone.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
    await phone.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "phone signed in via key link")

    await desktop.setCookie({ name: "ichor", value: OWNER_TS_TOKEN, url: ichor.url })
    await desktop.goto(ichor.url)
    await desktop.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "desktop signed in via TerraScale owner")

    // --- 9A. Little is new (fits on screen): opens at end, line stays while reading, Fresh start + New line together,
    //         read on phone -> no line on desktop (shared across key link + TS owner), gone on phone next visit ---
    {
      await phone.eval(`location.hash = "#w/small/chat"`)
      await phone.waitFor(`document.querySelector(".new-line") && document.querySelector(".fresh-line")`, "phone small chat shows both Fresh start and New line")

      const smallCheck = await phone.eval<{
        role: string | null
        label: string | null
        text: string
        nextId: string | null
        isItem: boolean
        tabIndex: string | null
        atEnd: boolean
        btnCount: number
        overflow: number
      }>(`(() => {
        const line = document.querySelector(".new-line");
        const chat = document.querySelector(".chat");
        return {
          role: line.getAttribute("role"),
          label: line.getAttribute("aria-label"),
          text: line.textContent.trim(),
          nextId: line.nextElementSibling?.getAttribute("data-item") ?? null,
          isItem: line.classList.contains("gchat-item") || line.hasAttribute("data-item"),
          tabIndex: line.getAttribute("tabindex"),
          atEnd: chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80,
          btnCount: document.querySelectorAll(".fresh").length,
          overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, chat.scrollWidth - chat.clientWidth),
        };
      })()`)
      eq(smallCheck.role, "separator", "new-line role")
      eq(smallCheck.label, "New since your last visit", "new-line aria-label")
      eq(smallCheck.text, "New since your last visit", "new-line text")
      eq(smallCheck.nextId, "m-small-new-1", "new-line placed directly above first new message")
      eq(smallCheck.isItem, false, "new-line is not a stream item for Reply/Copy")
      eq(smallCheck.tabIndex, null, "new-line has no tabIndex for arrow keys")
      eq(smallCheck.atEnd, true, "when little is new, chat opens at the end")
      eq(smallCheck.btnCount, 0, "no To the end button when already at end")
      need(smallCheck.overflow <= 0, `no horizontal overflow on phone with new-line: ${smallCheck.overflow}`)

      // Wait for server mark to advance from Phone ("owner") reading `small`
      await waitServerMark(() => readOwnerMark("w:small"), v => (v ?? 0) >= ago(8), "phone read small")

      // Line STAYS while Phone is still reading!
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), true, "line stays while reading after look confirms")

      // Dark & light WCAG AA contrast on .new-line
      for (const theme of ["dark", "light"] as const) {
        await phone.setViewport({ width: 390, height: 844, mobile: true, theme })
        await Bun.sleep(50)
        const fails = await phone.eval<{ text: string; ratio: number }[]>(contrastScript(theme, ".new-line"))
        need(fails.length === 0, `new-line contrast < 4.5:1 (${theme}): ${JSON.stringify(fails)}`)
      }
      await phone.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })

      // Desktop (TerraScale owner `ts-owner`) opens `#w/small/chat` -> NO line because Phone (`owner`) already read it!
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "desktop opened small")
      await Bun.sleep(100)
      eq(await desktop.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "read on phone -> no line on desktop (shared key link + TS owner)")

      // Phone leaves and comes back (next visit) -> line is GONE!
      await phone.eval(`location.hash = "#menu"`)
      await phone.waitFor(`document.querySelector(".app[data-view=menu]")`, "phone left small to menu")
      await phone.eval(`location.hash = "#w/small/chat"`)
      await phone.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "phone returned to small")
      await Bun.sleep(100)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "line is gone at the next visit")
    }

    // --- 9B. Open at the end without acknowledging skipped messages, even on return.
    const atBottom = `(() => {
      const c = document.querySelector(".chat")
      return c && Math.abs(c.scrollHeight - c.scrollTop - c.clientHeight) <= 2 && !document.querySelector(".fresh")
    })()`
    {
      await phone.eval(`location.hash = "#w/many/chat"`)
      await phone.waitFor(`document.querySelector('[data-msg="m-many-new-24"]') && document.querySelector(".new-line")`, "phone loaded many with unread divider")
      {
        const end = Date.now() + 4_000
        while (Date.now() < end && !(await phone.eval<boolean>(atBottom))) await Bun.sleep(30)
        need(await phone.eval<boolean>(atBottom), "opening many with unread messages must scroll to the latest message")
      }
      await Bun.sleep(120)
      eq(readOwnerMark("w:many"), manyMark, "automatic opening leaves skipped entries unread")
      await phone.eval(`document.querySelector(".chat").scrollTop -= 550`)
      await phone.waitFor(`document.querySelector(".fresh")`, "manual browsing offers To the end")
      const readingTop = await phone.eval<number>(`document.querySelector(".chat").scrollTop`)
      await phone.eval(`document.querySelector('[data-msg="m-many-new-24"]').style.paddingBottom = "250px"`)
      await Bun.sleep(120)
      eq(await phone.eval<number>(`document.querySelector(".chat").scrollTop`), readingTop, "existing content growth preserves manual reading")
      await phone.eval(`location.hash = "#menu"`)
      await phone.waitFor(`document.querySelector(".app[data-view=menu]")`, "left many while reading")
      eq(readOwnerMark("w:many"), manyMark, "leaving flushes no skipped mark")
      await phone.eval(`location.hash = "#w/many/chat"`)
      await phone.waitFor(`document.querySelector('[data-msg="m-many-new-24"]') && document.querySelector(".new-line") && ${atBottom}`, "reopening returns to end")
      await phone.eval(`document.querySelector(".chat").scrollTop -= 550`)
      await phone.waitFor(`document.querySelector(".fresh")`, "button available again")
      await phone.eval(`(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true })
        document.dispatchEvent(new Event("visibilitychange"))
      })()`)
      await Bun.sleep(80)
      await phone.eval(`(() => {
        delete document.hidden
        document.dispatchEvent(new Event("visibilitychange"))
      })()`)
      await phone.waitFor(atBottom, "visible return resumes following")
      await phone.eval(`document.querySelector(".chat").scrollTop -= 550`)
      await phone.waitFor(`document.querySelector(".fresh")`, "reading before reconnect")
      const beforeReplay = await phone.eval<number>(`document.querySelector(".chat").scrollTop`)
      await ichor.stop()
      await phone.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "disconnected while browsing")
      await ichor.restart()
      await phone.eval(`window.dispatchEvent(new Event("online"))`)
      await phone.waitFor(`document.querySelector(".say textarea:not(:disabled)") &&
        !document.querySelector(".say .note")?.textContent?.includes("No connection")`, "reconnected while browsing")
      await Bun.sleep(120)
      const afterReplay = await phone.eval<number>(`document.querySelector(".chat").scrollTop`)
      need(Math.abs(afterReplay - beforeReplay) <= 2, `reconnect moved reading position ${beforeReplay} to ${afterReplay}`)
      eq(await phone.eval<string>(`document.querySelector(".fresh-count")?.textContent`), "24 new", "replay preserves count")
      console.log("replayed many", { beforeReplay, afterReplay, manyMark, mark: readOwnerMark("w:many") })
      eq(readOwnerMark("w:many"), manyMark, "reconnect leaves skipped entries unread")
      const skipped = `document.querySelector('[data-msg="m-many-new-8"]').getBoundingClientRect()`
      const viewport = `document.querySelector(".chat").getBoundingClientRect()`
      need(await phone.eval<boolean>(`${skipped}.bottom < ${viewport}.top`), "update 8 is above the replayed viewport")
      await phone.eval(`document.querySelector(".new-line").scrollIntoView({ block: "center" })`)
      await phone.waitFor(`document.querySelector(".fresh") && ${skipped}.top > ${viewport}.bottom`, "divider reached with update 8 still below the viewport")

      const manyCheck = await phone.eval<{
        nextId: string | null
        lineTopRel: number
        prevBottomRel: number
        atEnd: boolean
        btnCount: number
        btnText: string
        btnH: number
        countText: string
        countH: number
        separate: boolean
        overflow: number
      }>(`(() => {
        const chat = document.querySelector(".chat");
        const cr = chat.getBoundingClientRect();
        const line = document.querySelector(".new-line");
        const lr = line.getBoundingClientRect();
        const prev = document.querySelector('.gchat-item[data-msg="m-many-old-8"]');
        const pr = prev.getBoundingClientRect();
        const btns = [...document.querySelectorAll(".fresh")];
        const btn = btns[0];
        const counts = document.querySelectorAll(".fresh-count");
        const count = counts[0];
        return {
          nextId: line.nextElementSibling?.getAttribute("data-item") ?? null,
          lineTopRel: Math.round(lr.top - cr.top),
          prevBottomRel: Math.round(pr.bottom - cr.top),
          atEnd: chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80,
          btnCount: btns.length,
          countText: count?.textContent ?? "",
          countH: count?.getBoundingClientRect().height ?? 0,
          separate: counts.length === 1 && count.matches("button:enabled") && btn?.matches("button:enabled") &&
            count !== btn && !btn.contains(count) && !count.contains(btn),
          btnText: btn?.textContent?.replace(/\\s+/g, " ").trim() ?? "",
          btnH: Math.round(btn?.getBoundingClientRect().height ?? 0),
          overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, chat.scrollWidth - chat.clientWidth),
        };
      })()`)
      eq(manyCheck.nextId, "m-many-new-1", "many line above m-many-new-1 (picked up ts-owner mark)")
      need(manyCheck.lineTopRel > 0 && manyCheck.prevBottomRel > 0, "reader can still see context above divider")
      eq(manyCheck.atEnd, false, "manual browsing stays away from the end")
      eq(manyCheck.btnCount, 1, "one To the end button")
      need(manyCheck.separate, "the unread count and To the end are separate buttons")
      need(manyCheck.btnText.includes("To the end") && !manyCheck.btnText.includes("24"), manyCheck.btnText)
      need(/\b24\b/.test(manyCheck.countText), `expected 24 unread: ${manyCheck.countText}`)
      need(manyCheck.countH >= 44, `phone unread count must be >=44px, got ${manyCheck.countH}px`)
      need(manyCheck.btnH >= 44, `phone To the end button must be >=44px, got ${manyCheck.btnH}px`)
      need(manyCheck.overflow <= 0, `no horizontal overflow on phone many chat: ${manyCheck.overflow}`)

      // AA contrast on both buttons in dark and light
      for (const theme of ["dark", "light"] as const) {
        await phone.setViewport({ width: 390, height: 844, mobile: true, theme })
        await Bun.sleep(50)
        const fails = await phone.eval<{ text: string; ratio: number }[]>(contrastScript(theme, ".fresh, .fresh-count"))
        need(fails.length === 0, `Unread or end button contrast < 4.5:1 (${theme}): ${JSON.stringify(fails)}`)
      }
      await phone.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })

      const partialMark = readOwnerMark("w:many")
      need(partialMark !== undefined && partialMark >= manyMark && partialMark < manyUpdateAt(8),
        `before To the end, mark must stay below skipped update 8 (${manyUpdateAt(8)}): got ${partialMark}`)

      // Tapping "To the end" scrolls to end, hides button, and marks all 24 as seen!
      await phone.eval(`document.querySelector(".fresh").click()`)
      await phone.waitFor(`!document.querySelector(".fresh")`, "button gone after clicking To the end")
      await waitServerMark(() => readOwnerMark("w:many"), v => v === manyUpdateAt(24), "phone clicked To the end on many")

      // Line still stays while Phone stays on `many`!
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), true, "line stays on many until next visit")

      // Desktop opens `many` -> NO line!
      await desktop.eval(`location.hash = "#w/many/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-many-new-24"]')`, "desktop opened many")
      await Bun.sleep(100)
      eq(await desktop.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "desktop sees no line on many after phone finished")
    }

    // --- 9C. Older history still supplies the divider for all 315 unread entries.
    {
      await desktop.eval(`location.hash = "#w/deep/chat"`)
      await desktop.waitFor(`document.querySelector(".new-line")?.nextElementSibling?.dataset.item === "m-deep-011" &&
        !document.querySelector(".chat[data-placing]") && ${atBottom}`, "deep history opens at end with divider above entry 11")
      await Bun.sleep(120)
      eq(readOwnerMark("w:deep"), deepMark, "automatic deep opening cannot skip unread entries")
      await desktop.eval(`document.querySelector(".new-line").scrollIntoView({ block: "center" })`)
      await desktop.waitFor(`document.querySelector("button.fresh-count")?.textContent.includes("315") && document.querySelector("button.fresh")`, "deep history has all 315 unread entries")
      need(await desktop.eval<boolean>(`(() => {
        const chat = document.querySelector(".chat").getBoundingClientRect()
        const prev = document.querySelector('[data-msg="m-deep-010"]').getBoundingClientRect()
        const line = document.querySelector(".new-line").getBoundingClientRect()
        return prev.bottom > chat.top && prev.top < line.top && line.bottom <= chat.bottom
      })()`), "previous read entry and divider visible together")
    }

    // --- 9D. Search jump, reply jump, and archive + restore do NOT move the mark (`jumps`) ---
    {
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "desktop on small before search jump")

      // Search jump directly to the VERY LAST message of `jumps` (`m-j-new-25`)
      await desktop.key("k", { modifiers: 2 })
      await desktop.waitFor(`document.querySelector(".sr-input")`, "search open")
      // Widen search to All workspaces
      await desktop.eval(`[...document.querySelectorAll(".sr-scope button")].find(b => b.textContent.includes("All"))?.click()`)
      await desktop.type("cobalt-7742")
      await desktop.waitFor(`document.querySelector(".sr-hit")`, "search hit for cobalt-7742")
      await desktop.key("Enter")
      await desktop.waitFor(`location.pathname === "/jump-ridge/chat/m-j-new-25" && document.querySelector('.gchat-item[data-item="m-j-new-25"][data-flash]')`, "search jumped to last message of jumps")
      await Bun.sleep(250)
      eq(readOwnerMark("w:jumps"), jumpsMark, "search jump to last message must NOT move the mark")

      // Reply jump from m-j-new-25 to m-j-old-2 -> still must NOT move the mark
      await desktop.eval(`document.querySelector('.gchat-item[data-msg="m-j-new-25"] .reply-quote-btn').click()`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-item="m-j-old-2"][data-flash]')`, "reply jump reached m-j-old-2")
      await Bun.sleep(200)
      eq(readOwnerMark("w:jumps"), jumpsMark, "reply jump must NOT move the mark")
      await desktop.eval(`document.querySelector('[data-item="m-j-new-25"]').style.paddingBottom = "350px"`)
      await Bun.sleep(120)
      need(await desktop.eval<boolean>(`(() => {
        const chat = document.querySelector(".chat").getBoundingClientRect()
        const target = document.querySelector('[data-item="m-j-old-2"]').getBoundingClientRect()
        return target.bottom > chat.top && target.top < chat.bottom
      })()`), "existing message growth preserves explicit reply jump")

      // Leave `jumps` without scrolling by themself -> mark STILL untouched!
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "left jumps after search+reply jumps")
      await Bun.sleep(150)
      eq(readOwnerMark("w:jumps"), jumpsMark, "leaving after jumps without manual scroll must NOT move the mark")

      // Archive `jumps` via workspace settings, open archived chat, click "Bring it back" -> mark STILL untouched!
      await desktop.eval(`location.hash = "#w/jumps/setup/archive"`)
      await desktop.waitFor(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Archive")`, "jumps setup open")
      await desktop.eval(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Archive").click()`)
      await desktop.waitFor(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim().startsWith("Yes, archive"))`, "archive armed")
      await desktop.eval(`[...document.querySelectorAll("button")].find(b => b.textContent?.trim().startsWith("Yes, archive")).click()`)
      await desktop.waitFor(`[...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Bring it back")`, "jumps archived")
      eq(readOwnerMark("w:jumps"), jumpsMark, "archiving must NOT move the mark")

      // Open archived chat directly -> must NOT move the mark
      await desktop.eval(`location.hash = "#w/jumps/chat"`)
      await desktop.waitFor(`document.querySelector(".archived-bar")`, "archived jumps chat opened")
      await Bun.sleep(200)
      eq(readOwnerMark("w:jumps"), jumpsMark, "showing archived chat must NOT move the mark")

      // Click "Bring it back" inside archived chat -> restoring must NOT move the mark!
      await desktop.eval(`document.querySelector(".archived-bar button").click()`)
      await desktop.waitFor(`!document.querySelector(".archived-bar") && document.querySelector(".say textarea")`, "jumps brought back in place")
      await Bun.sleep(250)
      eq(readOwnerMark("w:jumps"), jumpsMark, "bringing back archived chat must NOT move the mark")

      // Leave and re-open normally -> line still sits at m-j-new-1 with 25 new!
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "left restored jumps")
      await Bun.sleep(150)
      eq(readOwnerMark("w:jumps"), jumpsMark, "leaving restored jumps without reading must NOT move the mark")
      await desktop.eval(`location.hash = "#w/jumps/chat"`)
      await desktop.waitFor(`document.querySelector(".new-line")?.nextElementSibling?.getAttribute("data-item") === "m-j-new-1"`, "jumps still shows full 25 unread after search/reply/archive/restore")
    }

    // --- 9E. First time ever + own message from the other device is not new ---
    {
      eq(readOwnerMark("w:first"), undefined, "first has no mark initially")
      await phone.eval(`location.hash = "#w/first/chat"`)
      await phone.waitFor(`document.querySelector('.gchat-item[data-msg="m-first-3"]')`, "phone opened first")
      await Bun.sleep(100)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "first time ever has no line")
      await waitServerMark(() => readOwnerMark("w:first"), v => (v ?? 0) >= ago(36), "first time ever sets mark to newest")

      // Phone leaves `first`, Desktop (`ts-owner`) opens `first` and sends an own message
      await phone.eval(`location.hash = "#menu"`)
      await phone.waitFor(`document.querySelector(".app[data-view=menu]")`, "phone on menu")
      await desktop.eval(`location.hash = "#w/first/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-first-3"]') && document.querySelector(".say textarea")`, "desktop on first")
      await desktop.eval(`document.querySelector(".say textarea").focus()`)
      await desktop.type("My own note from the desktop owner.")
      await desktop.key("Enter")
      await desktop.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("My own note from the desktop owner."))`, "desktop own message posted")

      // Phone (`owner`) opens `first` -> NO line because own message from the other device is not new!
      await phone.eval(`location.hash = "#w/first/chat"`)
      await phone.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("My own note from the desktop owner."))`, "phone sees desktop own message")
      await Bun.sleep(100)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "own message from other device must NOT be new")
    }

    // --- 9F. Guest in a room with their own mark, phone behind board (`display: none`), both open at once,
    //         and background/return (including offline wake-up waiting for new `hello` + clock shift >= 5 min) ---
    {
      const guest = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "light", isolated: true })
      await guest.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichor.url })
      await guest.goto(`${ichor.url}/#w/shared/chat`)
      await guest.waitFor(`document.querySelector(".new-line")`, "guest sees own unread line in Shared Hall")

      // Guest's line is above m-r-2 (guest's own mark), NOT m-r-4 (owner's mark)!
      const guestNext = await guest.eval<string | null>(`document.querySelector(".new-line")?.nextElementSibling?.getAttribute("data-item") ?? null`)
      eq(guestNext, "m-r-2", "guest sees line at guest's own mark (m-r-2)")
      // m-r-5 is guest's own message, so guest's last non-own unseen entry is m-r-4 (ago(28)).
      await waitServerMark(() => readUserMark("guest-1", "w:shared"), v => (v ?? 0) >= ago(28), "guest mark updated")
      // Owner's mark in shared is completely unaffected by guest reading!
      eq(readOwnerMark("w:shared"), sharedOwnerMark, "guest reading must NOT move owner mark")

      // Guest leaves (reloads) -> guest's line is gone!
      await guest.reload()
      await guest.waitFor(`document.querySelector('.gchat-item[data-msg="m-r-5"]')`, "guest reloaded Shared Hall")
      await Bun.sleep(100)
      eq(await guest.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "guest line gone on next visit")

      // Phone opens `#w/shared/board` where `<main>` is `display: none` -> MUST NOT move owner mark!
      await phone.eval(`location.hash = "#w/shared/board"`)
      await phone.waitFor(`document.querySelector(".app[data-view=board]")`, "phone on room board")
      await Bun.sleep(200)
      eq(readOwnerMark("w:shared"), sharedOwnerMark, "phone behind board (display: none) must NOT move mark")

      // Both Phone and Desktop open `#w/shared/chat` AT ONCE!
      await desktop.eval(`location.hash = "#w/shared/chat"`)
      await desktop.waitFor(`document.querySelector(".new-line")`, "desktop sees shared unread line")
      const deskRoomNext = await desktop.eval<string | null>(`document.querySelector(".new-line")?.nextElementSibling?.getAttribute("data-item") ?? null`)
      eq(deskRoomNext, "m-r-4", "desktop sees owner unread line at m-r-4")

      // Phone also switches from board to chat -> both open at once!
      await phone.eval(`location.hash = "#w/shared/chat"`)
      await phone.waitFor(`document.querySelector('.gchat-item[data-msg="m-r-5"]') && document.querySelector(".app[data-view=chat]")`, "phone in shared chat")
      await waitServerMark(() => readOwnerMark("w:shared"), v => (v ?? 0) >= ago(24), "owner mark updated while both open")
      // Desktop's line stays while reading!
      eq(await desktop.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), true, "desktop line stays while reading even when phone moves mark")

      // Guest sends a live message while both Phone and Desktop are open at once!
      await guest.eval(`document.querySelector(".say textarea").focus()`)
      await guest.type("Live ping while both owner devices are open.")
      await guest.key("Enter")
      await phone.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Live ping while both owner devices are open."))`, "phone got live guest ping")
      await desktop.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Live ping while both owner devices are open."))`, "desktop got live guest ping")
      // Mark advances past m-r-5 (to the live guest message); Desktop's line stays at m-r-4 until next visit!
      await waitServerMark(() => readOwnerMark("w:shared"), v => (v ?? 0) > ago(24), "owner mark advanced for live guest ping")
      eq(await desktop.eval<string | null>(`document.querySelector(".new-line")?.nextElementSibling?.getAttribute("data-item") ?? null`), "m-r-4", "desktop line stays at m-r-4 when new message arrives")

      // Desktop leaves and returns -> line is GONE!
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "desktop left shared")
      await desktop.eval(`location.hash = "#w/shared/chat"`)
      await desktop.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Live ping while both owner devices are open."))`, "desktop returned to shared")
      await Bun.sleep(100)
      eq(await desktop.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "desktop line gone on next visit to room")

      // Phone leaves and returns so Phone starts clean with no line before background/return test
      await phone.eval(`location.hash = "#menu"`)
      await phone.waitFor(`document.querySelector(".app[data-view=menu]")`, "phone to menu before bg test")
      await phone.eval(`location.hash = "#w/shared/chat"`)
      await phone.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Live ping while both owner devices are open."))`, "phone back in shared clean")
      await Bun.sleep(80)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "phone has no line before background test")

      // Install fake clock offset on Phone (no waiting for minutes!) and hide page
      await phone.eval(`(() => {
        window.__clockOffset = 0;
        const origNow = Date.now.bind(Date);
        Date.now = () => origNow() + window.__clockOffset;
        window.__setHidden = hidden => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
          document.dispatchEvent(new Event("visibilitychange"));
        };
        window.__setHidden(true);
      })()`)

      // While Phone is hidden AND goes offline, Guest sends a new message (Desktop is on small so owner hasn't seen it)
      await desktop.eval(`location.hash = "#w/small/chat"`)
      await desktop.waitFor(`document.querySelector('.gchat-item[data-msg="m-small-new-2"]')`, "desktop moved away before bg arrival")
      // Stop Ichor briefly to drop Phone's open socket, keep Phone offline while Ichor restarts so Phone wakes up disconnected.
      await ichor.stop()
      await phone.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "phone socket closed while hidden")
      await phone.setOffline(true)
      await ichor.restart()
      await guest.waitFor(`!document.querySelector(".say .note")?.textContent?.includes("No connection")`, "guest reconnected after restart")

      const markBeforeSleepMsg = readOwnerMark("w:shared") ?? 0
      await guest.eval(`document.querySelector(".say textarea").focus()`)
      await guest.type("Arrived while phone was asleep and offline.")
      await guest.key("Enter")
      await guest.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Arrived while phone was asleep and offline."))`, "guest sent sleep message")

      // Phone wakes up STILL offline: must NOT decide yet and must NOT move mark!
      await phone.eval(`window.__setHidden(false)`)
      await Bun.sleep(150)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), false, "phone waking up offline waits for new hello")
      eq(readOwnerMark("w:shared"), markBeforeSleepMsg, "waking up offline must not move mark")

      // Phone regains connection -> new `hello` arrives -> NOW decides new visit and shows line above guest's message!
      await phone.setOffline(false)
      await phone.eval(`window.dispatchEvent(new Event("online"))`)
      await phone.waitFor(`document.querySelector(".new-line") && [...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Arrived while phone was asleep and offline."))`, "phone shows unread line after reconnect hello")
      const sleepNextText = await phone.eval<string>(`document.querySelector(".new-line")?.nextElementSibling?.textContent ?? ""`)
      need(sleepNextText.includes("Arrived while phone was asleep and offline."), `sleep line should sit above guest message, got: ${sleepNextText}`)
      await waitServerMark(() => readOwnerMark("w:shared"), v => (v ?? 0) > markBeforeSleepMsg, "phone marked sleep message seen after waking up")

      // Short background (< 5 min, nothing new): same visit -> line STAYS!
      await phone.eval(`window.__setHidden(true); window.__clockOffset += 2 * 60_000; window.__setHidden(false);`)
      await Bun.sleep(100)
      eq(await phone.eval<boolean>(`Boolean(document.querySelector(".new-line"))`), true, "background < 5 min with nothing new keeps same visit and line")

      // Long background (>= 5 min via clock offset, nothing new): new visit -> line is GONE!
      await phone.eval(`window.__setHidden(true); window.__clockOffset += 5 * 60_000; window.__setHidden(false);`)
      await phone.waitFor(`!document.querySelector(".new-line")`, "background >= 5 min starts new visit and clears read line")

      await guest.close()
    }

    await phone.close()
    await desktop.close()
  } finally {
    await browser.close()
    await ichor.close()
  }
}

await checkArrivals()
console.log("seen.ts passed (pure rules + live store + Chromium two-device checks).")
