/** Web Push on this device: settings UI, background refresh, visibility heartbeats, badge and closing settled notifications. */
import { useEffect, useRef, useSyncExternalStore } from "react"
import type { Project, Quest, Room } from "../types.ts"
import { order, useLive, type State } from "./live.ts"
import { needs, type Route } from "./ui.tsx"
import { worker } from "./worker.ts"

export type PushPrefs = {
  waits: boolean
  stuck: boolean
  delivered: boolean
  asks: boolean
  called: boolean
  quiet: boolean
  from: string
  to: string
}

type PushState = {
  checked: boolean
  on: boolean
  busy: boolean
  testing: boolean
  endpoint: string
  key: string
  prefs: PushPrefs
  savedPrefs: PushPrefs
  permission: NotificationPermission | "unsupported"
  error: string
  testMsg: string
  testWrong: boolean
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const emptyPrefs = (owner = true): PushPrefs => ({
  waits: owner, stuck: owner, delivered: true, asks: true, called: true,
  quiet: false, from: "22:00", to: "07:00",
})

const isIOS = () => typeof navigator !== "undefined" && (
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
)
const isStandalone = () => typeof navigator !== "undefined" && (
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches)
)
const supported = () => typeof window !== "undefined" &&
  window.isSecureContext !== false &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window

const currentPerm = (): PushState["permission"] => supported() ? Notification.permission : "unsupported"
const timeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" } catch { return "UTC" }
}

function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : ""
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + pad)
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

async function readyWorker(): Promise<ServiceWorkerRegistration | undefined> {
  const reg = await worker
  if (!reg) return
  if (reg.active) return reg
  try { return await navigator.serviceWorker.ready } catch { return reg }
}

async function readError(r: Response, fallback: string) {
  try {
    const j = await r.json() as { wrong?: unknown }
    if (typeof j?.wrong === "string" && j.wrong) return j.wrong
  } catch {}
  return fallback
}

// --- Shared external store so background sync and Settings stay in step ---

let state: PushState = {
  checked: false,
  on: false,
  busy: false,
  testing: false,
  endpoint: "",
  key: "",
  prefs: emptyPrefs(),
  savedPrefs: emptyPrefs(),
  permission: currentPerm(),
  error: "",
  testMsg: "",
  testWrong: false,
}
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const snapshot = () => state
function set(patch: Partial<PushState>) {
  state = { ...state, ...patch }
  for (const f of listeners) f()
}

let syncSeq = 0
let saveSeq = 0

async function postJson(path: string, body: object) {
  return fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** Syncs browser subscription with server after each `hello`, never asking for permission. */
async function syncAfterHello(owner: boolean) {
  const seq = ++syncSeq
  const perm = currentPerm()
  if (perm === "unsupported") {
    set({ checked: true, on: false, endpoint: "", permission: perm })
    return
  }
  const reg = await readyWorker()
  if (seq !== syncSeq) return
  if (!reg?.pushManager) {
    set({ checked: true, on: false, endpoint: "", permission: currentPerm() })
    return
  }
  let sub: PushSubscription | null = null
  try { sub = await reg.pushManager.getSubscription() } catch {}
  if (seq !== syncSeq) return
  const livePerm = currentPerm()
  if (!sub || livePerm !== "granted") {
    if (sub && livePerm !== "granted") await sub.unsubscribe().catch(() => {})
    const defs = emptyPrefs(owner)
    set({ checked: true, on: false, endpoint: "", prefs: defs, savedPrefs: defs, permission: livePerm })
    return
  }
  let res: Response
  try { res = await postJson("/push/status", { endpoint: sub.endpoint }) } catch {
    if (seq === syncSeq) set({ checked: true, permission: livePerm })
    return
  }
  if (seq !== syncSeq) return
  if (!res.ok) {
    set({ checked: true, permission: livePerm })
    return
  }
  const data = await res.json() as { key: string; subscribed: boolean; prefs: PushPrefs; defaults: PushPrefs }
  if (seq !== syncSeq) return
  if (!data.subscribed) {
    // Subscription belongs to another user or was removed on the server: unsubscribe and show off.
    await sub.unsubscribe().catch(() => {})
    if (seq !== syncSeq) return
    set({ checked: true, on: false, endpoint: "", key: data.key, prefs: data.defaults, savedPrefs: data.defaults, permission: livePerm })
    return
  }
  const rawKey = sub.options?.applicationServerKey
  const subKey = rawKey ? bytesToBase64Url(new Uint8Array(rawKey)) : ""
  if (subKey && data.key && subKey !== data.key) {
    // VAPID key rotated: silently subscribe anew with `old`, else show off.
    const oldEndpoint = sub.endpoint
    try {
      await sub.unsubscribe()
      const next = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(data.key) })
      const json = next.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("missing keys")
      const r2 = await postJson("/push/subscribe", {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        old: oldEndpoint,
        tz: timeZone(),
      })
      if (!r2.ok) { await next.unsubscribe().catch(() => {}); throw new Error("refused") }
      const d2 = await r2.json() as { prefs: PushPrefs }
      if (seq !== syncSeq) return
      set({ checked: true, on: true, endpoint: json.endpoint, key: data.key, prefs: d2.prefs, savedPrefs: d2.prefs, permission: livePerm, error: "" })
    } catch {
      if (seq !== syncSeq) return
      set({ checked: true, on: false, endpoint: "", key: data.key, prefs: data.defaults, savedPrefs: data.defaults, permission: livePerm })
    }
    return
  }
  set({ checked: true, on: true, endpoint: sub.endpoint, key: data.key, prefs: data.prefs, savedPrefs: data.prefs, permission: livePerm })
}

/** Turns notifications on or off. Permission is requested synchronously inside the tap when turning on. */
async function toggle(want: boolean, owner: boolean) {
  if (state.busy) return
  if (want) {
    if (!supported()) { set({ permission: "unsupported" }); return }
    const nowPerm = Notification.permission
    if (nowPerm === "denied") { set({ permission: "denied", error: "" }); return }
    // Must be called directly inside the tap gesture before any await.
    if (nowPerm === "default") {
      set({ busy: true, error: "", testMsg: "", testWrong: false })
      let perm: NotificationPermission
      try { perm = await Notification.requestPermission() } catch { perm = currentPerm() as NotificationPermission }
      if (perm !== "granted") {
        set({
          busy: false,
          on: false,
          permission: perm,
          error: perm === "denied" ? "" : "Permission was not given.",
        })
        return
      }
      set({ permission: "granted" })
    } else {
      set({ busy: true, permission: nowPerm, error: "", testMsg: "", testWrong: false })
    }
    const seq = ++syncSeq
    try {
      const keyRes = await fetch("/push/key")
      if (!keyRes.ok) {
        set({ busy: false, error: await readError(keyRes, "Could not reach Ichor.") })
        return
      }
      const { key } = await keyRes.json() as { key: string }
      const reg = await readyWorker()
      if (!reg?.pushManager) {
        set({ busy: false, error: "The service worker is not ready yet. Reload and try again." })
        return
      }
      let sub = await reg.pushManager.getSubscription()
      let oldEndpoint: string | undefined
      if (sub) {
        const rawKey = sub.options?.applicationServerKey
        const subKey = rawKey ? bytesToBase64Url(new Uint8Array(rawKey)) : ""
        if (subKey && subKey !== key) {
          oldEndpoint = sub.endpoint
          await sub.unsubscribe().catch(() => {})
          sub = null
        }
      }
      if (!sub) {
        try {
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(key) })
        } catch {
          set({ busy: false, on: false, error: "This browser could not subscribe to its push service." })
          return
        }
      }
      const json = sub.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        await sub.unsubscribe().catch(() => {})
        set({ busy: false, on: false, error: "The push keys of this browser could not be read." })
        return
      }
      const res = await postJson("/push/subscribe", {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        tz: timeZone(),
        ...(oldEndpoint ? { old: oldEndpoint } : {}),
      })
      if (!res.ok) {
        await sub.unsubscribe().catch(() => {})
        set({ busy: false, on: false, error: await readError(res, "Could not turn notifications on.") })
        return
      }
      const data = await res.json() as { prefs: PushPrefs }
      if (seq !== syncSeq) return
      set({ checked: true, busy: false, on: true, endpoint: json.endpoint, key, prefs: data.prefs, savedPrefs: data.prefs, error: "", permission: currentPerm() })
    } catch {
      if (seq === syncSeq) set({ busy: false, on: false, error: "Could not turn notifications on." })
    }
    return
  }

  // Turning off
  const seq = ++syncSeq
  set({ busy: true, error: "", testMsg: "", testWrong: false })
  try {
    const reg = await readyWorker()
    const sub = await reg?.pushManager?.getSubscription().catch(() => null)
    const endpoint = state.endpoint || sub?.endpoint || ""
    if (endpoint) {
      order("push.look", { endpoint, visible: false })
      const res = await postJson("/push/unsubscribe", { endpoint })
      if (!res.ok) {
        set({ busy: false, error: await readError(res, "Could not turn notifications off.") })
        return
      }
    }
    await sub?.unsubscribe().catch(() => {})
    if (seq !== syncSeq) return
    const defs = emptyPrefs(owner)
    set({ checked: true, busy: false, on: false, endpoint: "", prefs: defs, savedPrefs: defs, error: "" })
  } catch {
    if (seq === syncSeq) set({ busy: false, error: "Could not turn notifications off." })
  }
}

async function updatePrefs(patch: Partial<PushPrefs>) {
  if (!state.on || !state.endpoint) return
  const endpoint = state.endpoint
  const seq = ++saveSeq
  set({ prefs: { ...state.prefs, ...patch }, error: "" })
  try {
    const res = await postJson("/push/prefs", { endpoint, prefs: patch, tz: timeZone() })
    if (!res.ok) {
      const msg = await readError(res, "Could not save that change.")
      if (seq !== saveSeq) return
      await restoreSaved(endpoint, msg)
      return
    }
    const data = await res.json() as { prefs: PushPrefs }
    if (seq !== saveSeq) {
      set({ savedPrefs: data.prefs })
      return
    }
    set({ prefs: data.prefs, savedPrefs: data.prefs, error: "" })
  } catch {
    if (seq !== saveSeq) return
    await restoreSaved(endpoint, "Could not save that change.")
  }
}

async function restoreSaved(endpoint: string, error: string) {
  try {
    const res = await postJson("/push/status", { endpoint })
    if (res.ok) {
      const data = await res.json() as { subscribed: boolean; prefs: PushPrefs; defaults: PushPrefs }
      if (!data.subscribed) {
        const reg = await readyWorker()
        await reg?.pushManager?.getSubscription().then(s => s?.unsubscribe()).catch(() => {})
        set({ on: false, endpoint: "", prefs: data.defaults, savedPrefs: data.defaults, error })
        return
      }
      set({ prefs: data.prefs, savedPrefs: data.prefs, error })
      return
    }
  } catch {}
  set({ prefs: state.savedPrefs, error })
}

async function sendTest() {
  if (!state.on || !state.endpoint || state.testing) return
  set({ testing: true, testMsg: "Sending...", testWrong: false, error: "" })
  try {
    const res = await postJson("/push/test", { endpoint: state.endpoint })
    let data: { ok?: boolean; wrong?: string; gone?: boolean } = {}
    try { data = await res.json() as typeof data } catch {}
    if (res.ok) {
      set({ testing: false, testMsg: "Sent.", testWrong: false })
      return
    }
    if (data.gone) {
      const reg = await readyWorker()
      await reg?.pushManager?.getSubscription().then(s => s?.unsubscribe()).catch(() => {})
      set({ testing: false, on: false, endpoint: "", testMsg: data.wrong || "Subscription expired.", testWrong: true })
      return
    }
    set({ testing: false, testMsg: data.wrong || "Could not send a test.", testWrong: true })
  } catch {
    set({ testing: false, testMsg: "Could not reach Ichor.", testWrong: true })
  }
}

// --- Closing settled notifications ---

type OpenView = { project?: string; room?: string; quest?: string; chat?: string }

function matchesUrlSpace(url: string | undefined, open: OpenView) {
  if (!url) return false
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : ""
  const [at, id] = hash.split("/")
  return (at === "w" && !!open.project && id === open.project) || (at === "r" && !!open.room && id === open.room)
}

async function clearSettled(quests: Quest[], open: OpenView) {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
  const reg = await readyWorker()
  if (!reg?.getNotifications) return
  let list: Notification[]
  try { list = await reg.getNotifications() } catch { return }
  if (!list.length) return
  const visible = document.visibilityState === "visible"
  const byId = new Map(quests.map(q => [q.id, q]))
  for (const n of list) {
    const tag = n.tag || ""
    const data = (n.data ?? {}) as { url?: string; kind?: string }
    if (tag.startsWith("quest-")) {
      const qid = tag.slice(6)
      const q = byId.get(qid)
      const isDelivered = data.kind === "delivered" || (!data.kind && /\bdelivered\b/i.test(n.title))
      if (isDelivered) {
        if (!visible) continue
        const matchesQuest = open.quest === qid
        const matchesSpace = q
          ? (!!open.project && q.project === open.project) || (!!open.room && q.room === open.room)
          : matchesUrlSpace(data.url, open)
        if (matchesQuest || matchesSpace) n.close()
      } else {
        const noLongerWaits = !q || !needs(q)
        const opened = visible && open.quest === qid
        if (noLongerWaits || opened) n.close()
      }
    } else if (visible && (tag.startsWith("chat-") || tag.startsWith("call-"))) {
      const target = tag.slice(5)
      if (open.chat && open.chat === target) n.close()
    }
  }
}

/** Runs in App: background refresh after hello, visibility heartbeats, app badge, and closing settled notifications. */
export function useNotify({ live, route, page, view, project, room, asks }: {
  live: State
  route: Route
  page: string
  view: string
  project?: Project
  room?: Room
  asks: number
}) {
  const push = useSyncExternalStore(subscribe, snapshot)
  const signedIn = live.seen && !!live.me && live.state === "open"
  const owner = live.me?.role !== "guest"

  // 1. Refresh subscription after every socket `hello`, never asking for permission.
  useEffect(() => {
    if (live.state === "locked" || live.state === "noroom") {
      syncSeq++
      set({ checked: false, on: false, endpoint: "", error: "", testMsg: "", testWrong: false })
      return
    }
    if (!live.hellos || !live.me || live.state !== "open") return
    void syncAfterHello(owner)
  }, [live.hellos, live.state, live.me?.id, owner])

  // 2. Visibility heartbeats: `push.look` at once and every 30 s while visible, false on hide/pagehide.
  useEffect(() => {
    if (!signedIn || !push.on || !push.endpoint) return
    const endpoint = push.endpoint
    const tell = (visible: boolean) => { order("push.look", { endpoint, visible }) }
    const report = () => tell(document.visibilityState === "visible")
    report()
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") tell(true)
    }, 30_000)
    const onHide = () => tell(false)
    document.addEventListener("visibilitychange", report)
    addEventListener("pagehide", onHide)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", report)
      removeEventListener("pagehide", onHide)
    }
  }, [signedIn, push.on, push.endpoint, live.hellos])

  // 3. App badge while the page is open.
  useEffect(() => {
    if (!live.seen && live.state !== "locked" && live.state !== "noroom") return
    const count = live.state === "locked" || live.state === "noroom" ? 0 : asks
    try {
      const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
      if (count > 0) void nav.setAppBadge?.(count)?.catch(() => {})
      else void nav.clearAppBadge?.()?.catch(() => {})
    } catch {}
  }, [live.seen, live.state, asks])

  // 4. Close settled notifications when visible or when quests/open page change.
  const open: OpenView = page === "chat" && view !== "menu"
    ? {
      project: !room ? project?.id : undefined,
      room: room?.id,
      quest: (route.view === "board" || route.view === "quest") && route.quest ? route.quest : undefined,
      chat: view === "chat" || (view !== "atlas" && typeof innerWidth === "number" && innerWidth >= 1180) ? (room?.id ?? project?.id) : undefined,
    }
    : {}
  const latest = useRef({ quests: live.quest, open, active: signedIn })
  latest.current = { quests: live.quest, open, active: signedIn }

  useEffect(() => {
    if (!signedIn) return
    void clearSettled(live.quest, open)
  }, [signedIn, live.quest, open.project, open.room, open.quest, open.chat])

  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState !== "visible" || !latest.current.active) return
      void clearSettled(latest.current.quests, latest.current.open)
    }
    document.addEventListener("visibilitychange", onShow)
    addEventListener("focus", onShow)
    return () => {
      document.removeEventListener("visibilitychange", onShow)
      removeEventListener("focus", onShow)
    }
  }, [])
}

/** Settings section for Web Push on this device (owner and guests). */
export function Notifications() {
  const live = useLive()
  const s = useSyncExternalStore(subscribe, snapshot)
  const owner = live.me?.role !== "guest"
  const iosNeedsInstall = isIOS() && !isStandalone()
  const cantPush = !iosNeedsInstall && s.permission === "unsupported"
  const blocked = !iosNeedsInstall && !cantPush && s.permission === "denied"
  const tz = timeZone()

  return <section>
    <h2>Notifications on this device</h2>
    {iosNeedsInstall ? (
      <p className="dim">On iPhone and iPad, add Ichor to the home screen first to get notifications.</p>
    ) : cantPush ? (
      <p className="dim">This browser cannot show push notifications.</p>
    ) : blocked ? (
      <p className="why">Notifications are blocked in this browser. Change that in the browser’s settings for this site.</p>
    ) : <>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={s.on}
          disabled={s.busy}
          onChange={e => void toggle(e.target.checked, owner)}
        />
        Notify this device when Ichor is closed
      </label>
      {s.error && <p className="why" role="alert">{s.error}</p>}
      {s.on && <>
        <fieldset className="stack">
          <legend>Tell me when</legend>
          <label className="check">
            <input type="checkbox" checked={s.prefs.waits} onChange={e => void updatePrefs({ waits: e.target.checked })} />
            {owner ? "A quest waits for your Go or approval" : "A quest waits for the owner"}
          </label>
          <label className="check">
            <input type="checkbox" checked={s.prefs.stuck} onChange={e => void updatePrefs({ stuck: e.target.checked })} />
            A quest is stuck
          </label>
          <label className="check">
            <input type="checkbox" checked={s.prefs.delivered} onChange={e => void updatePrefs({ delivered: e.target.checked })} />
            A quest is delivered
          </label>
          <label className="check">
            <input type="checkbox" checked={s.prefs.asks} onChange={e => void updatePrefs({ asks: e.target.checked })} />
            The God asks something
          </label>
          <label className="check">
            <input type="checkbox" checked={s.prefs.called} onChange={e => void updatePrefs({ called: e.target.checked })} />
            Somebody calls me by name in a room
          </label>
        </fieldset>
        <label className="switch">
          <input type="checkbox" role="switch" checked={s.prefs.quiet} onChange={e => void updatePrefs({ quiet: e.target.checked })} />
          Quiet hours
        </label>
        {s.prefs.quiet && <>
          <div className="two">
            <label>From<input type="time" value={s.prefs.from} onChange={e => { if (HHMM.test(e.target.value)) void updatePrefs({ from: e.target.value }) }} /></label>
            <label>To<input type="time" value={s.prefs.to} onChange={e => { if (HHMM.test(e.target.value)) void updatePrefs({ to: e.target.value }) }} /></label>
          </div>
          <p><small>Quiet hours follow the clock of this device ({tz}).</small></p>
        </>}
        <div className="orders">
          <button type="button" disabled={s.busy || s.testing} onClick={() => void sendTest()}>
            {s.testing ? "Sending..." : "Send a test"}
          </button>
          {s.testMsg && <small role="status" className={s.testWrong ? "why" : undefined}>{s.testMsg}</small>}
        </div>
      </>}
    </>}
  </section>
}
