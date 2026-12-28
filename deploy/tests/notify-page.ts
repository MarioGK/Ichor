/**
 * Checks for the browser side of Web Push notifications (without a real browser):
 * 1. Runs the real src/web/sw.js in a small made-up service worker scope:
 *    - always shows a notification (except close) even with a visible page or broken data;
 *    - close closes matching tags, sets badge, shows nothing;
 *    - single need replaces nothing; grouped `needs` replaces older `needs` and closes matching single `need-*`;
 *    - at most two action buttons and at most Notification.maxActions;
 *    - action tap posts /push/answer (ok closes, refused opens verified url, errors open home);
 *    - body tap opens exact same-origin address (open tab focus+postMessage or openWindow) and refuses foreign URLs;
 *    - pushsubscriptionchange sends v: 2.
 * 2. Renders NotificationsView for owner and guest and checks exact choices and order.
 * 3. Checks openNeeds count and rail grouping with a question, a model choice, and an archived workspace.
 * 4. Checks clearSettled (shouldCloseNotification) for needs, live, call, legacy, and test tags.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Project, Quest, User } from "../../src/types.ts"
import {
  defaultPushPrefs,
  getPushState,
  liveNeeds,
  shouldCloseNotification,
  syncAfterHello,
  toggle,
  type PushState,
} from "../../src/web/notify.tsx"
import { counts, needsLabel } from "../../src/web/counts.ts"
import { NotificationsView } from "../../src/web/settings/tabs/alerts.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// =========================================================================
// 1. Real src/web/sw.js in a made-up ServiceWorkerGlobalScope
// =========================================================================

const swSource = readFileSync(join(import.meta.dir, "../../src/web/sw.js"), "utf8")

type FakeNote = {
  title: string
  opts: Record<string, any>
  tag: string
  data: any
  closed: boolean
  close: () => void
}

type FakeWindow = {
  url: string
  visibilityState: "visible" | "hidden"
  focused: number
  messages: unknown[]
  focus: () => Promise<void>
  postMessage: (m: unknown) => void
}

function makeSwHarness(init?: {
  maxActions?: number
  subscription?: { endpoint: string } | null
  windows?: FakeWindow[]
  fetchImpl?: (url: string, opts?: RequestInit) => Promise<Response>
}) {
  const listeners = new Map<string, (e: any) => void>()
  const shown: FakeNote[] = []
  let activeNotes: FakeNote[] = []
  const openedWindows: string[] = []
  const badgeCalls: Array<number | "clear"> = []
  const fetchCalls: Array<{ url: string; opts?: RequestInit; body?: any }> = []
  let windows: FakeWindow[] = init?.windows ?? []
  let subscription: { endpoint: string } | null = init?.subscription === undefined
    ? { endpoint: "https://fcm.googleapis.com/fcm/send/dev-1" }
    : init.subscription
  let fetchImpl = init?.fetchImpl ?? (async () => Response.json({ ok: true }))

  const registration = {
    async showNotification(title: string, opts: Record<string, any> = {}) {
      const note: FakeNote = {
        title,
        opts,
        tag: typeof opts.tag === "string" ? opts.tag : "",
        data: opts.data,
        closed: false,
        close() {
          note.closed = true
          activeNotes = activeNotes.filter(x => x !== note)
        },
      }
      // Browser tag replacement semantics: same non-empty tag replaces older active notification.
      if (note.tag) {
        for (const existing of activeNotes) {
          if (existing.tag === note.tag) existing.closed = true
        }
        activeNotes = activeNotes.filter(x => x.tag !== note.tag)
      }
      activeNotes.push(note)
      shown.push(note)
    },
    async getNotifications() {
      return [...activeNotes]
    },
    pushManager: {
      async getSubscription() {
        return subscription
      },
      async subscribe(opts: any) {
        return {
          endpoint: "https://fcm.googleapis.com/fcm/send/rotated-2",
          options: opts,
          toJSON: () => ({
            endpoint: "https://fcm.googleapis.com/fcm/send/rotated-2",
            keys: { p256dh: "p256dh-val", auth: "auth-val" },
          }),
        }
      },
    },
  }

  const clients = {
    async claim() {},
    async matchAll() { return [...windows] },
    async openWindow(url: string) { openedWindows.push(url); return null },
  }

  const navigatorMock = {
    async setAppBadge(n: number) { badgeCalls.push(n) },
    async clearAppBadge() { badgeCalls.push("clear") },
  }

  const fetchMock = async (url: string, opts?: RequestInit) => {
    let parsed: any
    if (typeof opts?.body === "string") {
      try { parsed = JSON.parse(opts.body) } catch {}
    }
    fetchCalls.push({ url, opts, body: parsed })
    return fetchImpl(url, opts)
  }

  const NotificationMock = init?.maxActions === undefined ? undefined : { maxActions: init.maxActions }

  const runner = new Function(
    "addEventListener",
    "skipWaiting",
    "caches",
    "clients",
    "registration",
    "navigator",
    "location",
    "fetch",
    "Notification",
    swSource,
  )
  runner(
    (type: string, fn: (e: any) => void) => listeners.set(type, fn),
    async () => {},
    { keys: async () => [], delete: async () => {}, open: async () => ({ put: async () => {} }) },
    clients,
    registration,
    navigatorMock,
    { origin: "https://ichor.example" },
    fetchMock,
    NotificationMock,
  )

  const dispatch = async (type: string, ev: Record<string, any>) => {
    const fn = listeners.get(type)
    need(fn, `sw.js did not register ${type} listener`)
    let p: Promise<unknown> = Promise.resolve()
    fn({ ...ev, waitUntil: (x: Promise<unknown>) => { p = x } })
    await p
  }

  return {
    shown,
    active: () => [...activeNotes],
    openedWindows,
    badgeCalls,
    fetchCalls,
    setWindows: (w: FakeWindow[]) => { windows = w },
    setSubscription: (s: { endpoint: string } | null) => { subscription = s },
    setFetch: (f: (url: string, opts?: RequestInit) => Promise<Response>) => { fetchImpl = f },
    push: (payload: unknown) => dispatch("push", { data: { json: () => payload } }),
    pushBroken: (mode: "throw" | "missing" | "null" | "array") => dispatch("push", {
      data: mode === "missing"
        ? undefined
        : {
          json: () => {
            if (mode === "throw") throw new SyntaxError("bad json")
            if (mode === "null") return null
            return ["not", "an", "object"]
          },
        },
    }),
    click: (note: FakeNote, action = "") => dispatch("notificationclick", { notification: note, action }),
    subChange: (ev: Record<string, any>) => dispatch("pushsubscriptionchange", ev),
  }
}

function mkWin(url: string, visibilityState: "visible" | "hidden" = "visible"): FakeWindow {
  const w: FakeWindow = {
    url,
    visibilityState,
    focused: 0,
    messages: [],
    async focus() { w.focused++ },
    postMessage(m: unknown) { w.messages.push(m) },
  }
  return w
}

// 1a. Always shows one notification with a visible page and with broken data (no anyVisible() escape).
{
  const h = makeSwHarness({ windows: [mkWin("https://ichor.example/", "visible")] })
  await h.push({
    title: "Ichor: may the team start 'Alerts'?",
    body: "Plan is ready.",
    tag: "need-a1",
    url: "/#w/p1/quest/q1",
    badge: 1,
    kind: "needs",
    keys: ["q1:plan::10"],
  })
  eq(h.shown.length, 1, "Must show notification even while a page is visible")
  eq(h.shown[0]!.title, "Ichor: may the team start 'Alerts'?", "Title mismatch")
  eq(h.shown[0]!.data.url, "/#w/p1/quest/q1", "URL in data mismatch")
  eq(JSON.stringify(h.shown[0]!.data.keys), JSON.stringify(["q1:plan::10"]), "Keys preserved in notification.data")
  eq(h.badgeCalls.at(-1), 1, "Badge updated to 1")

  // Broken payloads MUST still show a notification (even while page is visible) to protect iOS Safari permission.
  for (const mode of ["throw", "missing", "null", "array"] as const) {
    const before = h.shown.length
    await h.pushBroken(mode)
    eq(h.shown.length, before + 1, `Broken push (${mode}) must still show a notification`)
    need(h.shown.at(-1)!.title.length > 0, `Broken push (${mode}) missing fallback title`)
  }
}

// 1b. Close push closes matching tags, updates badge, and shows NOTHING.
{
  const h = makeSwHarness()
  await h.push({ title: "Need 1", body: "b1", tag: "need-1", url: "/#inbox/m1", badge: 2, kind: "needs", keys: ["ask:m1"] })
  await h.push({ title: "Need 2", body: "b2", tag: "need-2", url: "/#inbox/m2", badge: 2, kind: "needs", keys: ["ask:m2"] })
  const shownBefore = h.shown.length
  await h.push({ close: true, tags: ["need-1"], badge: 1 })
  eq(h.shown.length, shownBefore, "Close push must show nothing")
  eq(h.active().map(n => n.tag).join(","), "need-2", "Close push should close only need-1")
  eq(h.badgeCalls.at(-1), 1, "Close push should set badge to 1")

  await h.push({ close: true, tags: ["need-2"], badge: 0 })
  eq(h.shown.length, shownBefore, "Second close push must show nothing")
  eq(h.active().length, 0, "All notifications closed")
  eq(h.badgeCalls.at(-1), "clear", "Close push with badge 0 should clear app badge")
}

// 1c. Replacing: single need replaces nothing; `needs` replaces older `needs` and closes matching single `need-*`.
{
  const h = makeSwHarness()
  await h.push({ title: "One", body: "a", tag: "need-one", url: "/#inbox/m1", badge: 1, kind: "needs", keys: ["ask:m1"] })
  await h.push({ title: "Two", body: "b", tag: "need-two", url: "/#w/p1/quest/q2", badge: 2, kind: "needs", keys: ["q2:plan::1"] })
  await h.push({ title: "Three", body: "c", tag: "need-three", url: "/#w/p2/quest/q3", badge: 3, kind: "needs", keys: ["q3:stuck::1"] })
  eq(h.active().map(n => n.tag).join(","), "need-one,need-two,need-three", "Single needs must not replace each other")

  // Grouped `needs` closes need-one and need-two (keys match), leaves need-three open.
  await h.push({
    title: "2 things need you",
    body: "One; Two",
    tag: "needs",
    url: "/#menu",
    badge: 3,
    kind: "needs",
    keys: ["ask:m1", "q2:plan::1"],
  })
  eq(h.active().map(n => n.tag).join(","), "need-three,needs", "Grouped needs must close matching single need-* only")

  // A newer `needs` replaces the older `needs` with the same tag.
  await h.push({
    title: "3 things need you",
    body: "One; Two; Three",
    tag: "needs",
    url: "/#menu",
    badge: 3,
    kind: "needs",
    keys: ["ask:m1", "q2:plan::1", "q3:stuck::1"],
  })
  eq(h.active().map(n => n.tag).join(","), "needs", "Newer needs must replace older needs and close need-three")
  eq(h.active()[0]!.title, "3 things need you", "Latest needs title active")
  eq(h.active()[0]!.opts.renotify, true, "Grouped needs sets renotify: true")
}

// 1d. Actions: at most 2 buttons, and at most Notification.maxActions when present.
{
  const actions3 = [
    { action: "0", title: "Sonnet" },
    { action: "1", title: "Haiku" },
    { action: "2", title: "Third ignored" },
  ]
  const hDefault = makeSwHarness()
  await hDefault.push({ title: "Model?", body: "Pick", tag: "need-m", url: "/#w/p1/quest/q1", badge: 1, kind: "needs", keys: ["q1:model:a:1"], actions: actions3 })
  eq(hDefault.shown[0]!.opts.actions.length, 2, "Must show at most 2 actions when Notification.maxActions is absent")
  eq(hDefault.shown[0]!.opts.actions[1].title, "Haiku", "Second action preserved")

  const hCap1 = makeSwHarness({ maxActions: 1 })
  await hCap1.push({ title: "Model?", body: "Pick", tag: "need-m", url: "/#w/p1/quest/q1", badge: 1, kind: "needs", keys: ["q1:model:a:1"], actions: actions3 })
  eq(hCap1.shown[0]!.opts.actions.length, 1, "Must respect Notification.maxActions = 1")

  const hCap0 = makeSwHarness({ maxActions: 0 })
  await hCap0.push({ title: "Model?", body: "Pick", tag: "need-m", url: "/#w/p1/quest/q1", badge: 1, kind: "needs", keys: ["q1:model:a:1"], actions: actions3 })
  eq(hCap0.shown[0]!.opts.actions, undefined, "Must omit actions when Notification.maxActions = 0")

  const hCap5 = makeSwHarness({ maxActions: 5 })
  await hCap5.push({ title: "Model?", body: "Pick", tag: "need-m", url: "/#w/p1/quest/q1", badge: 1, kind: "needs", keys: ["q1:model:a:1"], actions: actions3 })
  eq(hCap5.shown[0]!.opts.actions.length, 2, "Must still cap at 2 even when Notification.maxActions = 5")
}

// 1e. Action button tap: ok, refused (with url), refused (foreign url), 401 signed out, offline, missing subscription.
{
  // ok: true -> POSTs /push/answer, closes notification, opens NO window.
  const hOk = makeSwHarness({
    fetchImpl: async () => Response.json({ ok: true }),
  })
  await hOk.push({
    title: "Pick model",
    body: "Limit reached",
    tag: "need-m1",
    url: "/#w/p1/quest/q1",
    badge: 1,
    kind: "needs",
    keys: ["q1:model:party/a:1"],
    actions: [{ action: "0", title: "Sonnet" }],
  })
  const noteOk = hOk.shown[0]!
  await hOk.click(noteOk, "0")
  eq(hOk.fetchCalls.length, 1, "Action tap must POST /push/answer")
  eq(hOk.fetchCalls[0]!.url, "/push/answer", "Wrong answer endpoint")
  eq(hOk.fetchCalls[0]!.body.endpoint, "https://fcm.googleapis.com/fcm/send/dev-1", "Answer endpoint mismatch")
  eq(hOk.fetchCalls[0]!.body.key, "q1:model:party/a:1", "Answer key mismatch")
  eq(hOk.fetchCalls[0]!.body.action, "0", "Answer action mismatch")
  eq(noteOk.closed, true, "Notification must close on ok: true")
  eq(hOk.openedWindows.length, 0, "Must not open a window when answer succeeds")

  // ok: false with server url -> closes and opens returned url.
  const hRefused = makeSwHarness({
    fetchImpl: async () => Response.json({ ok: false, url: "/#w/p1/quest/q1" }),
  })
  await hRefused.push({
    title: "Pick model",
    body: "Limit reached",
    tag: "need-m2",
    url: "/#w/p1",
    badge: 1,
    kind: "needs",
    keys: ["q1:model:party/a:1"],
    actions: [{ action: "0", title: "Sonnet" }],
  })
  await hRefused.click(hRefused.shown[0]!, "0")
  eq(hRefused.shown[0]!.closed, true, "Refused answer must close notification")
  eq(hRefused.openedWindows.join(","), "https://ichor.example/#w/p1/quest/q1", "Refused answer must open server url")

  // ok: false with foreign url -> refuses foreign url and opens origin root.
  const hForeignRefused = makeSwHarness({
    fetchImpl: async () => Response.json({ ok: false, url: "https://evil.example/steal" }),
  })
  await hForeignRefused.push({
    title: "Pick model",
    body: "Limit reached",
    tag: "need-m3",
    url: "/#w/p1/quest/q1",
    badge: 1,
    kind: "needs",
    keys: ["q1:model:party/a:1"],
    actions: [{ action: "0", title: "Sonnet" }],
  })
  await hForeignRefused.click(hForeignRefused.shown[0]!, "0")
  eq(hForeignRefused.openedWindows.join(","), "https://ichor.example/", "Foreign url from /push/answer must be refused")

  // Signed out (401) -> closes and opens home.
  const h401 = makeSwHarness({
    fetchImpl: async () => new Response(JSON.stringify({ wrong: "Sign in first." }), { status: 401 }),
  })
  await h401.push({
    title: "Question",
    body: "Which logo?",
    tag: "need-q1",
    url: "/#inbox/m1",
    badge: 1,
    kind: "needs",
    keys: ["ask:m1"],
    actions: [{ action: "0", title: "First" }],
  })
  await h401.click(h401.shown[0]!, "0")
  eq(h401.shown[0]!.closed, true, "401 answer must close notification")
  eq(h401.openedWindows.join(","), "https://ichor.example/", "401 answer must open home")

  // Offline (fetch throws) -> closes and opens home (never lose a tap silently).
  const hOffline = makeSwHarness({
    fetchImpl: async () => { throw new Error("Network down") },
  })
  await hOffline.push({
    title: "Question",
    body: "Which logo?",
    tag: "need-q2",
    url: "/#inbox/m2",
    badge: 1,
    kind: "needs",
    keys: ["ask:m2"],
    actions: [{ action: "0", title: "First" }],
  })
  await hOffline.click(hOffline.shown[0]!, "0")
  eq(hOffline.shown[0]!.closed, true, "Offline answer must close notification")
  eq(hOffline.openedWindows.join(","), "https://ichor.example/", "Offline answer must open home")

  // Missing push subscription -> closes and opens home.
  const hNoSub = makeSwHarness({ subscription: null })
  await hNoSub.push({
    title: "Stuck",
    body: "Try again?",
    tag: "need-s1",
    url: "/#w/p1/quest/q9",
    badge: 1,
    kind: "needs",
    keys: ["q9:stuck::1"],
    actions: [{ action: "0", title: "Try again" }],
  })
  await hNoSub.click(hNoSub.shown[0]!, "0")
  eq(hNoSub.fetchCalls.length, 0, "No /push/answer call without subscription")
  eq(hNoSub.openedWindows.join(","), "https://ichor.example/", "Missing sub must open home")
}

// 1f. Body tap opens exact address (open tab focus + postMessage, or openWindow) and refuses foreign URLs.
{
  const win = mkWin("https://ichor.example/#w/p0", "hidden")
  const hOpen = makeSwHarness({ windows: [win] })
  await hOpen.push({ title: "Logo?", body: "Pick", tag: "need-c1", url: "/#inbox/m42", badge: 1, kind: "needs", keys: ["ask:m42"] })
  await hOpen.click(hOpen.shown[0]!)
  eq(hOpen.shown[0]!.closed, true, "Body tap must close notification")
  eq(win.focused, 1, "Existing window must be focused")
  eq(JSON.stringify(win.messages), JSON.stringify([{ go: "https://ichor.example/#inbox/m42" }]), "Open tab must receive exact target href")
  eq(hOpen.openedWindows.length, 0, "Should reuse existing tab instead of opening a new one")

  const hNew = makeSwHarness({ windows: [] })
  await hNew.push({ title: "Plan", body: "Approve", tag: "need-p1", url: "/#w/p1/quest/q7", badge: 1, kind: "needs", keys: ["q7:plan::1"] })
  await hNew.click(hNew.shown[0]!)
  eq(hNew.openedWindows.join(","), "https://ichor.example/#w/p1/quest/q7", "Must openWindow with exact quest URL when no tab exists")

  // Foreign URLs refused
  for (const bad of ["https://evil.example/phish", "//evil.example/x", "javascript:alert(1)"]) {
    const hBad = makeSwHarness({ windows: [] })
    await hBad.push({ title: "Bad", body: "x", tag: "need-bad", url: bad, badge: 1, kind: "needs", keys: ["ask:x"] })
    await hBad.click(hBad.shown[0]!)
    eq(hBad.openedWindows.join(","), "https://ichor.example/", `Foreign url ${bad} must be refused`)
  }
}

// 1g. pushsubscriptionchange sends v: 2.
{
  const h = makeSwHarness()
  await h.subChange({
    oldSubscription: { endpoint: "https://fcm.googleapis.com/fcm/send/old-1", options: { userVisibleOnly: true } },
    newSubscription: null,
  })
  eq(h.fetchCalls.length, 1, "pushsubscriptionchange must POST /push/subscribe")
  eq(h.fetchCalls[0]!.url, "/push/subscribe", "Wrong subscribe path")
  eq(h.fetchCalls[0]!.body.v, 2, "pushsubscriptionchange must send v: 2")
  eq(h.fetchCalls[0]!.body.old, "https://fcm.googleapis.com/fcm/send/old-1", "pushsubscriptionchange must include old endpoint")
}

// 1h. Encoded Inbox message IDs stay exact on existing-tab postMessage and new-tab openWindow.
{
  const specialId = "msg/with spaces?a=1#frag"
  const encodedUrl = `/#inbox/${encodeURIComponent(specialId)}`
  const expectedHref = `https://ichor.example${encodedUrl}`
  const win = mkWin("https://ichor.example/#inbox", "visible")
  const hExisting = makeSwHarness({ windows: [win] })
  await hExisting.push({ title: "God asks", body: "Pick one", tag: "need-enc", url: encodedUrl, badge: 1, kind: "needs", keys: [`ask:${specialId}`] })
  await hExisting.click(hExisting.shown[0]!)
  eq(JSON.stringify(win.messages), JSON.stringify([{ go: expectedHref }]), "Encoded Inbox ID must survive postMessage unchanged")
  eq(hExisting.openedWindows.length, 0, "Existing tab must be reused for encoded Inbox tap")

  const hNewTab = makeSwHarness({ windows: [] })
  await hNewTab.push({ title: "God asks", body: "Pick one", tag: "need-enc-new", url: encodedUrl, badge: 1, kind: "needs", keys: [`ask:${specialId}`] })
  await hNewTab.click(hNewTab.shown[0]!)
  eq(hNewTab.openedWindows.join(","), expectedHref, "Encoded Inbox ID must survive openWindow unchanged")
}

// 1i. Multiple concurrent God requests keep separate notifications; settling one closes only that one.
{
  const h = makeSwHarness()
  await h.push({ title: "First God question", body: "Q1", tag: "need-g1", url: "/#inbox/g1", badge: 2, kind: "needs", keys: ["ask:g1"] })
  await h.push({ title: "Second God question", body: "Q2", tag: "need-g2", url: "/#inbox/g2", badge: 2, kind: "needs", keys: ["ask:g2"] })
  eq(h.active().map(n => n.tag).join(","), "need-g1,need-g2", "Both God question alerts stay visible")
  await h.push({ close: true, tags: ["need-g1"], badge: 1 })
  eq(h.active().map(n => n.tag).join(","), "need-g2", "Closing g1 must leave g2 open")
  eq(h.active()[0]!.data.url, "/#inbox/g2", "Remaining alert must keep its exact destination")
  eq(h.badgeCalls.at(-1), 1, "Badge decrements to remaining open request")
}

// =========================================================================
// 2. Settings UI SSR for owner and guest + no old pref names in notify.tsx
// =========================================================================

function mkPushState(owner: boolean, over?: Partial<PushState>): PushState {
  const prefs = defaultPushPrefs(owner)
  return {
    checked: true,
    on: true,
    busy: false,
    testing: false,
    endpoint: "https://fcm.googleapis.com/fcm/send/dev-1",
    key: "vapid-pub",
    prefs,
    savedPrefs: prefs,
    permission: "granted",
    error: "",
    testMsg: "",
    testWrong: false,
    ...over,
  }
}

function renderSettings(owner: boolean, over?: Partial<PushState>, iosNeedsInstall = false) {
  return renderToStaticMarkup(createElement(NotificationsView, {
    owner,
    state: mkPushState(owner, over),
    tz: "America/Sao_Paulo",
    iosNeedsInstall,
    onToggle: () => {},
    onPrefs: () => {},
    onTest: () => {},
  }))
}

{
  // Defaults match contract: owner needs on, live off, quiet on 22:00-07:00; a member the same, and live on, because it is only of their own wishes.
  const ownerDef = defaultPushPrefs(true)
  need(ownerDef.needs && !ownerDef.live && ownerDef.quiet && ownerDef.from === "22:00" && ownerDef.to === "07:00", `Owner defaults wrong: ${JSON.stringify(ownerDef)}`)
  const guestDef = defaultPushPrefs(false)
  need(guestDef.needs && guestDef.live && guestDef.called && guestDef.quiet && guestDef.from === "22:00" && guestDef.to === "07:00", `Guest defaults wrong: ${JSON.stringify(guestDef)}`)

  // Owner settings: exact labels in exact order, no extra choices.
  const ownerHtml = renderSettings(true)
  const ownerExpected = [
    "Notify this device when Ichor is closed",
    "When something needs me",
    "When something is live",
    "Quiet hours",
    "From",
    "To",
    "What comes at night arrives as one message in the morning",
    "Send a test",
  ]
  let pos = -1
  for (const label of ownerExpected) {
    const idx = ownerHtml.indexOf(label)
    need(idx > pos, `Owner settings missing or out-of-order "${label}" (idx=${idx}, prev=${pos})`)
    pos = idx
  }
  const ownerSwitches = ownerHtml.match(/role="switch"/g) ?? []
  eq(ownerSwitches.length, 4, "Owner settings must have exactly 4 switches (device, needs, live, quiet)")
  const ownerTimes = ownerHtml.match(/type="time"/g) ?? []
  eq(ownerTimes.length, 2, "Owner settings must have From and To time inputs")
  for (const forbidden of ["When somebody calls me by name", "A quest waits", "A quest is stuck", "A quest is delivered", "The God asks"]) {
    need(!ownerHtml.includes(forbidden), `Owner settings must not include "${forbidden}"`)
  }

  // Guest settings: exact labels in exact order, no owner choices.
  const guestHtml = renderSettings(false)
  const guestExpected = [
    "Notify this device when Ichor is closed",
    "When something needs me",
    "When what I wished for is live",
    "When somebody answers me or calls me by name",
    "Quiet hours",
    "From",
    "To",
    "What comes at night arrives as one message in the morning",
    "Send a test",
  ]
  pos = -1
  for (const label of guestExpected) {
    const idx = guestHtml.indexOf(label)
    need(idx > pos, `Guest settings missing or out-of-order "${label}" (idx=${idx}, prev=${pos})`)
    pos = idx
  }
  const guestSwitches = guestHtml.match(/role="switch"/g) ?? []
  eq(guestSwitches.length, 5, "A member has exactly 5 switches (device, needs, live, called, quiet)")
  for (const forbidden of ["When something is live", "A quest waits", "A quest is stuck", "A quest is delivered", "The God asks"]) {
    need(!guestHtml.includes(forbidden), `Guest settings must not include "${forbidden}"`)
  }

  // Error alert when offline / save fails, plus iOS install, denied, unsupported states.
  need(renderSettings(true, { error: "Could not save that change." }).includes('role="alert">Could not save that change.'), "Error alert missing")
  need(renderSettings(true, undefined, true).includes("add Ichor to the home screen"), "iOS home screen note missing")
  need(renderSettings(true, { permission: "denied" }).includes("blocked in this browser"), "Denied permission message missing")
  need(renderSettings(true, { permission: "unsupported" }).includes("cannot show push notifications"), "Unsupported message missing")

  // Ensure no old PushPrefs names (waits, stuck, delivered, asks) remain in notify.tsx preferences.
  const notifySrc = readFileSync(join(import.meta.dir, "../../src/web/notify.tsx"), "utf8")
  const preferencesSrc = readFileSync(join(import.meta.dir, "../../src/device-preferences.ts"), "utf8")
  const prefsTypeBlock = /export type PushPrefs = \{[\s\S]*?\}/.exec(preferencesSrc)?.[0] ?? ""
  need(prefsTypeBlock.includes("needs: boolean") && prefsTypeBlock.includes("live: boolean"), "PushPrefs missing needs/live")
  for (const oldName of ["waits", "stuck", "delivered", "asks"]) {
    need(!prefsTypeBlock.includes(oldName), `Old pref name "${oldName}" still in PushPrefs`)
  }
  need(notifySrc.includes("v: SW_VERSION"), "notify.tsx must send v: 2 on /push/status and /push/subscribe")
}

// =========================================================================
// 3. Count and Rail with a question, a model choice, and an archived workspace
// =========================================================================

const T0 = Date.parse("2026-06-01T10:00:00Z")
const pActive: Project = {
  id: "p-active",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "claude/opus:high", leader: "claude/opus:high", party: "claude/sonnet:medium", judge: "claude/opus:high", helper: "claude/haiku:low" },
}
const pArchived: Project = {
  ...pActive,
  id: "p-archived",
  name: "Old Repo",
  archived: T0 - 10_000,
}
const ownerUser: User = { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: T0 - 9000 }
const guestUser: User = { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: T0 - 9000 }

const qModel: Quest = {
  id: "q-model",
  n: 14,
  project: pActive.id,
  title: "Pick another model",
  goal: "Keep building",
  state: "working",
  wants: { tier: "party", model: "claude/sonnet:medium", models: [{ model: "openai/gpt-5:medium" }] },
  round: 1,
  at: T0,
}
const qDelivered: Quest = {
  id: "q-done",
  n: 15,
  project: pActive.id,
  title: "Already shipped",
  goal: "Ship it",
  state: "delivered",
  round: 1,
  at: T0,
  ended: T0 + 1000,
}
const qArchivedStuck: Quest = {
  id: "q-arch",
  n: 16,
  project: pArchived.id,
  title: "Archived stuck quest",
  goal: "Ignored",
  state: "stuck",
  round: 1,
  at: T0,
}

const messages: Message[] = [
  { id: "m-ask", project: pActive.id, from: "god", text: "Which picture should be the logo?", asks: true, at: T0 + 500 },
  { id: "m-casual", project: pActive.id, from: "god", text: "Shall I also tidy the readme?", asks: false, at: T0 + 600 },
  { id: "m-arch-ask", project: pArchived.id, from: "god", text: "Archived question?", asks: true, at: T0 + 700 },
]

{
  const baseLive = {
    quest: [qModel, qDelivered, qArchivedStuck],
    task: [],
    message: messages,
    project: [pActive, pArchived],
    user: [ownerUser, guestUser],
    settings: [],
  }

  // Owner sees exactly 2 needs: the God question + the model choice (archived workspace & delivered & asks:false excluded).
  const ownerList = liveNeeds({ ...baseLive, me: ownerUser })
  eq(ownerList.length, 2, `Owner openNeeds count wrong: ${ownerList.map(n => n.key).join(", ")}`)
  need(ownerList.some(n => n.kind === "question" && n.message === "m-ask"), "Missing open God question need")
  need(ownerList.some(n => n.kind === "model" && n.quest === "q-model"), "Missing model choice need")

  // Guest always gets 0.
  const guestList = liveNeeds({ ...baseLive, me: guestUser })
  eq(guestList.length, 0, "Guest openNeeds count must be 0")

  // A member has what waits for them: a question by the God to them, and their own wishes; never what waits for the owner.
  const memberMessages: Message[] = [...messages, { id: "m-to", project: pActive.id, from: "god", text: "Which size?", asks: true, to: guestUser.id, at: T0 + 800 }]
  const memberQuests: Quest[] = [{ ...qModel, id: "q-own", by: guestUser.id, may: ["model"] }, { ...qModel, may: [] }]
  const theirs = liveNeeds({ ...baseLive, me: { ...guestUser, role: "member" }, message: memberMessages, quest: memberQuests })
  eq(theirs.map(n => n.key.split(":").slice(0, 2).join(":")).sort().join(), "ask:m-to,q-own:model", "What waits for a member")
  eq(liveNeeds({ ...baseLive, me: ownerUser, message: memberMessages }).length, 2, "A question to a member must not wait for the owner")

  // Menu scope counts from src/web/counts.ts: 2 things in p-active, 0 on archived, and member counts match liveNeeds.
  const scoped = counts({
    projects: baseLive.project,
    quests: baseLive.quest,
    tasks: baseLive.task,
    messages: baseLive.message,
    users: baseLive.user,
    settings: baseLive.settings[0],
  })
  eq(scoped.forProject(pActive.id).needsYou, 2, "Workspace row counts what waits there")
  eq(scoped.forProject(pArchived.id).needsYou, 0, "Archived workspace must have no count")
  const memberScoped = counts({
    projects: baseLive.project,
    quests: memberQuests,
    tasks: baseLive.task,
    messages: memberMessages,
    users: baseLive.user,
    settings: baseLive.settings[0],
    owner: false,
    member: guestUser.id,
  })
  eq(memberScoped.forProject(pActive.id).needsYou, theirs.length, "Member counts.ts must match liveNeeds")
  eq(needsLabel(2), "2 need you", "Plural needs label mismatch")
  eq(needsLabel(1), "1 needs you", "Singular needs label mismatch")
}

// =========================================================================
// 4. clearSettled (shouldCloseNotification)
// =========================================================================

{
  const openList = liveNeeds({
    me: ownerUser,
    quest: [qModel, qDelivered],
    task: [],
    message: [messages[0]!],
    project: [pActive],
    user: [ownerUser],
    settings: [],
  })
  const askNeed = openList.find(n => n.kind === "question")!
  const modelNeed = openList.find(n => n.kind === "model")!

  // Settled key -> closes even when hidden.
  eq(
    shouldCloseNotification(
      { tag: "need-old", data: { kind: "needs", keys: ["ask:gone"], url: "/#inbox/gone" } },
      { needs: openList, quests: [qModel, qDelivered], open: {}, visible: false },
    ),
    true,
    "Settled need must close even while hidden",
  )

  // Still open key, different place -> stays open.
  eq(
    shouldCloseNotification(
      { tag: "need-ask", data: { kind: "needs", keys: [askNeed.key], url: askNeed.url } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: "other", chat: "other" }, visible: true },
    ),
    false,
    "Open need in another workspace must stay open",
  )

  eq(askNeed.url, "/#inbox/m-ask", "Owner question opens the Inbox entry")
  for (const url of [askNeed.url, "/#inbox"]) {
    const notification = { tag: "needs", data: { keys: [askNeed.key], url } }
    const context = { needs: openList, quests: [], open: { inbox: true } }
    eq(shouldCloseNotification(notification, { ...context, visible: true }), true, "Visible Inbox closes questions")
    eq(shouldCloseNotification(notification, { ...context, visible: false }), false, "Hidden Inbox leaves questions")
  }

  // Still open question, its chat is open and visible -> closes.
  eq(
    shouldCloseNotification(
      { tag: "need-ask", data: { kind: "needs", keys: [askNeed.key], url: askNeed.url } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: pActive.id, chat: pActive.id }, visible: true },
    ),
    true,
    "Open question must close when its chat is open and visible",
  )

  // Still open model quest, its quest page is open and visible -> closes.
  eq(
    shouldCloseNotification(
      { tag: "need-model", data: { kind: "needs", keys: [modelNeed.key], url: modelNeed.url } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: pActive.id, quest: qModel.id }, visible: true },
    ),
    true,
    "Open quest need must close when its quest is open and visible",
  )

  // live-* closes when its quest or workspace is opened and visible, not when hidden.
  eq(
    shouldCloseNotification(
      { tag: `live-${qDelivered.id}`, data: { kind: "live", url: `/#w/${pActive.id}/quest/${qDelivered.id}` } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: pActive.id }, visible: true },
    ),
    true,
    "live-* must close when its workspace is open and visible",
  )
  eq(
    shouldCloseNotification(
      { tag: `live-${qDelivered.id}`, data: { kind: "live", url: `/#w/${pActive.id}/quest/${qDelivered.id}` } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: pActive.id }, visible: false },
    ),
    false,
    "live-* must not close while hidden",
  )

  // call-* closes when its chat is opened and visible.
  eq(
    shouldCloseNotification(
      { tag: `call-${pActive.id}`, data: { kind: "called", url: `/#w/${pActive.id}/chat/m1` } },
      { needs: openList, quests: [qModel, qDelivered], open: { project: pActive.id, chat: pActive.id }, visible: true },
    ),
    true,
    "call-* must close when its chat is open and visible",
  )

  // Legacy quest-* and chat-* notifications close once Ichor is open.
  eq(
    shouldCloseNotification(
      { tag: "quest-q1", data: { url: "/#w/p1/board/q1" } },
      { needs: openList, quests: [qModel, qDelivered], open: {}, visible: false },
    ),
    true,
    "Legacy quest-* notification must close",
  )
  eq(
    shouldCloseNotification(
      { tag: "chat-p1", data: { url: "/#w/p1" } },
      { needs: openList, quests: [qModel, qDelivered], open: {}, visible: false },
    ),
    true,
    "Legacy chat-* notification must close",
  )

  // Test notification stays open.
  eq(
    shouldCloseNotification(
      { tag: "test", data: { kind: "test", url: "/#settings" } },
      { needs: [], quests: [], open: {}, visible: true },
    ),
    false,
    "Test notification must not auto-close",
  )
}

// =========================================================================
// 5. Concurrent syncAfterHello during toggle() never clobbers or sticks busy
// =========================================================================
{
  const g = globalThis as Record<string, any>
  const prevWin = g.window
  const prevNotif = g.Notification
  const prevFetch = g.fetch
  const prevNav = g.navigator
  let releaseKey!: (r: Response) => void
  const keyPending = new Promise<Response>(r => { releaseKey = r })
  try {
    g.Notification = { permission: "granted", requestPermission: async () => "granted" }
    g.window = { isSecureContext: true, PushManager: function PushManager() {}, Notification: g.Notification }
    g.navigator = { serviceWorker: {} }
    g.fetch = async (url: string) => {
      if (url === "/push/key") return keyPending
      return new Response("{}", { status: 200 })
    }

    const toggling = toggle(true, true)
    eq(getPushState().busy, true, "toggle(true) should enter busy state while awaiting /push/key")

    // A socket `hello` arriving mid-toggle must not interrupt toggle or leave busy stuck.
    await syncAfterHello(true)
    eq(getPushState().busy, true, "syncAfterHello must be a no-op while toggle is busy")

    releaseKey(new Response(JSON.stringify({ wrong: "Temporary failure" }), { status: 500 }))
    await toggling
    eq(getPushState().busy, false, "busy must always clear when toggle finishes")
    need(getPushState().error.includes("Temporary failure"), `toggle error was clobbered by syncAfterHello: ${getPushState().error}`)
  } finally {
    if (prevWin === undefined) delete g.window; else g.window = prevWin
    if (prevNotif === undefined) delete g.Notification; else g.Notification = prevNotif
    if (prevFetch === undefined) delete g.fetch; else g.fetch = prevFetch
    if (prevNav === undefined) delete g.navigator; else g.navigator = prevNav
  }
}

console.log("All notify-page checks passed (sw.js push/close/replace/actions/answer/click/subchange, owner+guest settings SSR, openNeeds count+rail, clearSettled, toggle/sync race).")
