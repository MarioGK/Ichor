/**
 * Checks for unread-mark rules (`src/web/seen.ts`) and live store mark/older handling (`src/web/live.ts`).
 * Pure + stub-WebSocket checks (no browser). A later task can append browser checks at the bottom.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { lookKey } from "../../src/reply.ts"
import type { Message, User } from "../../src/types.ts"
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
  const ownerKey: User = { id: "owner", name: "Owner", email: "o@x.com", role: "owner", at: 1, looked: { "w:p1": 100, "r:r1": 400 } }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "o@x.com", role: "owner", at: 2, looked: { "w:p1": 350, "w:p2": 50 } }
  const guest1: User = { id: "g1", name: "Guest 1", email: "g1@x.com", role: "guest", at: 3, looked: { "w:p1": 9999, "r:r1": 220 } }
  const guest2: User = { id: "g2", name: "Guest 2", email: "g2@x.com", role: "guest", at: 4, looked: { "r:r1": 8888 } }
  const users = [ownerKey, ownerTs, guest1, guest2]

  // Owner gets max across all owner docs, ignoring guest docs.
  eq(chatMark(ownerKey, users, lookKey({ project: "p1" })), 350, "owner key sees max of both owner ids on w:p1")
  eq(chatMark(ownerTs, users, lookKey({ project: "p1" })), 350, "owner ts sees max of both owner ids on w:p1")
  eq(chatMark(ownerTs, users, lookKey({ room: "r1" })), 400, "owner ts picks up owner key mark on r:r1")
  eq(chatMark(ownerKey, users, lookKey({ project: "p2" })), 50, "owner key picks up owner ts mark on w:p2")
  eq(chatMark(ownerKey, users, lookKey({ project: "p3" })), undefined, "owner first time ever has undefined mark")

  // Owner fallback when me is not in users list yet.
  eq(chatMark(ownerTs, [ownerKey, guest1], "w:p2"), 50, "owner falls back to me.looked if absent from users")
  eq(chatMark(ownerTs, [ownerKey, guest1], "w:p1"), 350, "owner combines absent me.looked with users owner docs")

  // Guest gets only their own mark.
  eq(chatMark(guest1, users, "r:r1"), 220, "guest1 sees only own r:r1 mark")
  eq(chatMark(guest2, users, "r:r1"), 8888, "guest2 sees only own r:r1 mark")
  eq(chatMark(guest1, users, "r:r2"), undefined, "guest first time ever has undefined mark")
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
  const otherChat = openVisit(onQuest3, "r:r1", 70, t0 + 600_100)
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
  const unsubR1 = live.onMark("r:r1", v => r1Marks.push(v))

  const ownerKey: User = { id: "owner", name: "Owner", email: "o@x.com", role: "owner", at: 1, looked: { "w:p1": 100 } }
  const ownerTs: User = { id: "ts-owner", name: "Mario", email: "o@x.com", role: "owner", at: 2, looked: { "w:p1": 250, "w:p2": 50 } }
  const guest1: User = { id: "g1", name: "Guest", email: "g1@x.com", role: "guest", at: 3, looked: { "w:p1": 9999, "r:r1": 40 } }

  // Initial hello
  ws1.receive({
    hello: "v1",
    me: ownerTs,
    docs: { user: [ownerKey, ownerTs, guest1] },
  })
  await sleep(15)

  eq(live.currentMark("w:p1"), 250, "hello sets w:p1 mark to max of owner docs (ignoring guest)")
  eq(live.currentMark("w:p2"), 50, "hello sets w:p2 mark")
  eq(live.currentMark("r:r1"), undefined, "hello leaves unseen r:r1 mark undefined for owner")
  eq(p1Marks.join(","), "250", "w:p1 mark listener got 250 on hello")
  eq(p2Marks.join(","), "50", "w:p2 mark listener got 50 on hello")
  eq(r1Marks.length, 0, "r:r1 mark listener not called when still undefined")

  // Verify useMark() works inside React render as well.
  function MarkProbe({ chatKey }: { chatKey: string }) {
    const m = live.useMark(chatKey)
    return createElement("span", null, m === undefined ? "none" : String(m))
  }
  eq(renderToStaticMarkup(createElement(MarkProbe, { chatKey: "w:p1" })), "<span>250</span>", "useMark renders 250")
  eq(renderToStaticMarkup(createElement(MarkProbe, { chatKey: "r:r1" })), "<span>none</span>", "useMark renders none")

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
  eq(live.order("older", { room: "r1", before: 1000, to: "gone-msg" }), true, "send older with to")
  ws1.receive({ older: [] })
  await sleep(15)
  eq(live.liveSnapshot().first.r1, undefined, "empty older(to) does NOT mark first['r1']")
  eq(olderEvents[2]?.key, "r1", "onOlder room key")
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
  eq(live.order("older", { room: "r1", before: 500, since: 123 }), true, "queue older(since) before drop")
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

  // Hello as guest1: w:p1 mark drops to undefined (guest cannot use owner marks, and guest1 has no own w:p1 here), r:r1 becomes 40.
  const guestClean: User = { id: "g1", name: "Guest", email: "g1@x.com", role: "guest", at: 3, looked: { "r:r1": 40 } }
  const ownerInRoom: User = { id: "owner", name: "Owner", email: "", role: "owner", at: 1, looked: { "r:r1": 999 } }
  ws2.receive({
    hello: "v1",
    me: guestClean,
    docs: { user: [guestClean, ownerInRoom] },
  })
  await sleep(15)

  eq(live.currentMark("w:p1"), undefined, "hello refresh clears stale w:p1 mark for guest")
  eq(p1Marks.at(-1), undefined, "w:p1 mark listener notified with undefined on hello refresh")
  eq(live.currentMark("r:r1"), 40, "hello refresh sets guest r:r1 mark to 40 (ignores owner 999)")
  eq(r1Marks.join(","), "40", "r:r1 listener got 40 on hello")

  const guestSnap = live.liveSnapshot()
  const guestUsers = guestSnap.user
  const guestMe = guestSnap.me
  const guestNotifies = liveNotifies

  // Guest updates own `looked` -> keeps live.user and live.me identity, notifies r:r1 mark listener.
  ws2.receive({ kind: "user", doc: { ...guestClean, looked: { "r:r1": 85 } } })
  await sleep(15)
  eq(live.liveSnapshot().user, guestUsers, "guest looked-only keeps live.user identity")
  eq(live.liveSnapshot().me, guestMe, "guest looked-only keeps live.me identity")
  eq(liveNotifies, guestNotifies, "guest looked-only does not notify useLive")
  eq(live.currentMark("r:r1"), 85, "guest r:r1 mark updated to 85")
  eq(r1Marks.join(","), "40,85", "guest r:r1 listener got 85")

  // Owner updates `looked` in room -> guest's mark stays 85 and live.user/me keep identity.
  ws2.receive({ kind: "user", doc: { ...ownerInRoom, looked: { "r:r1": 1200 } } })
  await sleep(15)
  eq(live.liveSnapshot().user, guestUsers, "owner looked-only in guest session keeps live.user identity")
  eq(live.currentMark("r:r1"), 85, "guest mark ignores owner looked change")
  eq(r1Marks.join(","), "40,85", "guest r:r1 listener not called on owner looked change")

  unsubLive()
  unsubP1()
  unsubP2()
  unsubR1()
  unsubOlder()
  live.clearWrong()
  live.clearNotice()
}

console.log("seen.ts passed (pure rules + live store).")
