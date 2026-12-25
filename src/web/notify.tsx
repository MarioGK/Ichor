/** Web Push on this device: settings UI, background refresh, visibility heartbeats, badge and closing settled notifications. */
import { isOwner } from "../rights.ts"
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { openNeeds, type Need } from "../needs.ts"
import type { Project, Quest, Room } from "../types.ts"
import { order, useLive, type State } from "./live.ts"
import type { Route } from "./ui.tsx"
import { worker } from "./worker.ts"

export type PushPrefs = {
  needs: boolean
  live: boolean
  called: boolean
  quiet: boolean
  from: string
  to: string
}

export type PushState = {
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
const SW_VERSION = 2

export const defaultPushPrefs = (owner = true): PushPrefs => ({
  needs: owner,
  live: false,
  called: true,
  quiet: true,
  from: "22:00",
  to: "07:00",
})

function normalizePrefs(raw: Partial<PushPrefs> | undefined, owner: boolean): PushPrefs {
  const base = defaultPushPrefs(owner)
  if (!raw || typeof raw !== "object") return base
  return {
    needs: typeof raw.needs === "boolean" ? raw.needs : base.needs,
    live: typeof raw.live === "boolean" ? raw.live : base.live,
    called: typeof raw.called === "boolean" ? raw.called : base.called,
    quiet: typeof raw.quiet === "boolean" ? raw.quiet : base.quiet,
    from: typeof raw.from === "string" && HHMM.test(raw.from) ? raw.from : base.from,
    to: typeof raw.to === "string" && HHMM.test(raw.to) ? raw.to : base.to,
  }
}

/** Open items that currently need the owner from live documents; always empty for guests. */
export function liveNeeds(
  live: Pick<State, "me" | "quest" | "task" | "message" | "project" | "room" | "user" | "settings">,
): Need[] {
  if (live.me?.role === "guest") return []
  const all = openNeeds({
    quests: live.quest,
    tasks: live.task,
    messages: live.message,
    projects: live.project,
    rooms: live.room,
    users: live.user,
    settings: live.settings[0],
  })
  // Questions and money wait for the owner; a member has what a quest waits for them with.
  return isOwner(live.me) ? all : all.filter(n => !!n.quest && n.kind !== "question" && n.kind !== "unread")
}

/** Memoized list of open needs from live documents, computed once per document change. */
export function useOpenNeeds(live: State): Need[] {
  return useMemo(
    () => liveNeeds(live),
    [live.me?.role, live.quest, live.task, live.message, live.project, live.room, live.user, live.settings],
  )
}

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
  prefs: defaultPushPrefs(),
  savedPrefs: defaultPushPrefs(),
  permission: currentPerm(),
  error: "",
  testMsg: "",
  testWrong: false,
}
const listeners = new Set<() => void>()
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))
const snapshot = () => state
export const getPushState = snapshot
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
export async function syncAfterHello(owner: boolean) {
  if (state.busy) return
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
    const defs = defaultPushPrefs(owner)
    set({ checked: true, on: false, endpoint: "", prefs: defs, savedPrefs: defs, permission: livePerm })
    return
  }
  let res: Response
  try { res = await postJson("/push/status", { endpoint: sub.endpoint, v: SW_VERSION }) } catch {
    if (seq === syncSeq) set({ checked: true, permission: livePerm })
    return
  }
  if (seq !== syncSeq) return
  if (!res.ok) {
    set({ checked: true, permission: livePerm })
    return
  }
  const data = await res.json() as { key: string; subscribed: boolean; prefs?: Partial<PushPrefs>; defaults?: Partial<PushPrefs> }
  if (seq !== syncSeq) return
  const defs = normalizePrefs(data.defaults, owner)
  const prefs = normalizePrefs(data.prefs, owner)
  if (!data.subscribed) {
    // Subscription belongs to another user or was removed on the server: unsubscribe and show off.
    await sub.unsubscribe().catch(() => {})
    if (seq !== syncSeq) return
    set({ checked: true, on: false, endpoint: "", key: data.key, prefs: defs, savedPrefs: defs, permission: livePerm })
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
        v: SW_VERSION,
      })
      if (!r2.ok) { await next.unsubscribe().catch(() => {}); throw new Error("refused") }
      const d2 = await r2.json() as { prefs?: Partial<PushPrefs> }
      if (seq !== syncSeq) return
      const nextPrefs = normalizePrefs(d2.prefs, owner)
      set({ checked: true, on: true, endpoint: json.endpoint, key: data.key, prefs: nextPrefs, savedPrefs: nextPrefs, permission: livePerm, error: "" })
    } catch {
      if (seq !== syncSeq) return
      set({ checked: true, on: false, endpoint: "", key: data.key, prefs: defs, savedPrefs: defs, permission: livePerm })
    }
    return
  }
  set({ checked: true, on: true, endpoint: sub.endpoint, key: data.key, prefs, savedPrefs: prefs, permission: livePerm })
}

/** Turns notifications on or off. Permission is requested synchronously inside the tap when turning on. */
export async function toggle(want: boolean, owner: boolean) {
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
        v: SW_VERSION,
        ...(oldEndpoint ? { old: oldEndpoint } : {}),
      })
      if (!res.ok) {
        await sub.unsubscribe().catch(() => {})
        set({ busy: false, on: false, error: await readError(res, "Could not turn notifications on.") })
        return
      }
      const data = await res.json() as { prefs?: Partial<PushPrefs> }
      if (seq !== syncSeq) { set({ busy: false }); return }
      const prefs = normalizePrefs(data.prefs, owner)
      set({ checked: true, busy: false, on: true, endpoint: json.endpoint, key, prefs, savedPrefs: prefs, error: "", permission: currentPerm() })
    } catch {
      if (seq === syncSeq) set({ busy: false, on: false, error: "Could not turn notifications on." })
      else set({ busy: false })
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
    if (seq !== syncSeq) { set({ busy: false }); return }
    const defs = defaultPushPrefs(owner)
    set({ checked: true, busy: false, on: false, endpoint: "", prefs: defs, savedPrefs: defs, error: "" })
  } catch {
    if (seq === syncSeq) set({ busy: false, error: "Could not turn notifications off." })
    else set({ busy: false })
  }
}

async function updatePrefs(patch: Partial<PushPrefs>, owner: boolean) {
  if (!state.on || !state.endpoint) return
  const endpoint = state.endpoint
  const seq = ++saveSeq
  set({ prefs: { ...state.prefs, ...patch }, error: "" })
  try {
    const res = await postJson("/push/prefs", { endpoint, prefs: patch, tz: timeZone() })
    if (!res.ok) {
      const msg = await readError(res, "Could not save that change.")
      if (seq !== saveSeq) return
      await restoreSaved(endpoint, msg, owner)
      return
    }
    const data = await res.json() as { prefs?: Partial<PushPrefs> }
    const nextPrefs = normalizePrefs(data.prefs, owner)
    if (seq !== saveSeq) {
      set({ savedPrefs: nextPrefs })
      return
    }
    set({ prefs: nextPrefs, savedPrefs: nextPrefs, error: "" })
  } catch {
    if (seq !== saveSeq) return
    await restoreSaved(endpoint, "Could not save that change.", owner)
  }
}

async function restoreSaved(endpoint: string, error: string, owner: boolean) {
  try {
    const res = await postJson("/push/status", { endpoint, v: SW_VERSION })
    if (res.ok) {
      const data = await res.json() as { subscribed: boolean; prefs?: Partial<PushPrefs>; defaults?: Partial<PushPrefs> }
      const defs = normalizePrefs(data.defaults, owner)
      if (!data.subscribed) {
        const reg = await readyWorker()
        await reg?.pushManager?.getSubscription().then(s => s?.unsubscribe()).catch(() => {})
        set({ on: false, endpoint: "", prefs: defs, savedPrefs: defs, error })
        return
      }
      const prefs = normalizePrefs(data.prefs, owner)
      set({ prefs, savedPrefs: prefs, error })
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

export type OpenView = { project?: string; room?: string; quest?: string; chat?: string; servers?: boolean }
export type NotificationLike = { tag?: string; data?: unknown }

function matchesUrlSpace(url: string | undefined, open: OpenView) {
  if (!url) return false
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : ""
  const [at, id] = hash.split("/")
  return (at === "w" && !!open.project && id === open.project) || (at === "r" && !!open.room && id === open.room)
}

function placeIsOpen(url: string | undefined, open: OpenView): boolean {
  if (!url) return false
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : ""
  const [at = "", id = "", view = "", target = ""] = hash.split("/")
  if (at === "servers") return !!open.servers
  if ((at === "w" || at === "r") && id) {
    if ((view === "quest" || view === "board") && target) return open.quest === target
    if (!view || view === "chat") return open.chat === id
  }
  return false
}

/** Whether an open system notification should be closed right now. */
export function shouldCloseNotification(
  n: NotificationLike,
  ctx: { needs: readonly Need[]; quests: readonly Quest[]; open: OpenView; visible: boolean },
): boolean {
  const tag = n.tag || ""
  const data = (n.data && typeof n.data === "object" ? n.data : {}) as { url?: string; kind?: string; keys?: unknown }

  // Notifications from before this change are closed once Ichor is open.
  if (tag.startsWith("quest-") || tag.startsWith("chat-")) return true

  // Needs notifications: close when none of its keys is open any more, or when its place is open and visible.
  if (tag.startsWith("need-") || tag === "needs" || data.kind === "needs") {
    const openByKey = new Map(ctx.needs.map(item => [item.key, item]))
    const keys = Array.isArray(data.keys) ? data.keys.filter((k): k is string => typeof k === "string" && !!k) : []
    if (keys.length > 0) {
      const stillOpen = keys.map(k => openByKey.get(k)).filter((x): x is Need => !!x)
      if (stillOpen.length === 0) return true
      if (ctx.visible && (placeIsOpen(data.url, ctx.open) || stillOpen.every(item => placeIsOpen(item.url, ctx.open)))) {
        return true
      }
      return false
    }
    if (ctx.needs.length === 0) return true
    return ctx.visible && placeIsOpen(data.url, ctx.open)
  }

  // Live notifications: close when its quest or workspace is opened and visible.
  if (tag.startsWith("live-") || data.kind === "live") {
    if (!ctx.visible) return false
    const qid = tag.startsWith("live-") ? tag.slice(5) : ""
    const q = qid ? ctx.quests.find(x => x.id === qid) : undefined
    if (qid && ctx.open.quest === qid) return true
    if (q) return (!!ctx.open.project && q.project === ctx.open.project) || (!!ctx.open.room && q.room === ctx.open.room)
    return matchesUrlSpace(data.url, ctx.open)
  }

  // Call notifications: close when its room is opened and visible.
  if (tag.startsWith("call-") || data.kind === "called") {
    if (!ctx.visible) return false
    const rid = tag.startsWith("call-") ? tag.slice(5) : ""
    if (rid && (ctx.open.room === rid || ctx.open.chat === rid)) return true
    return matchesUrlSpace(data.url, ctx.open)
  }

  return false
}

async function clearSettled(needsList: readonly Need[], quests: readonly Quest[], open: OpenView) {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
  const reg = await readyWorker()
  if (!reg?.getNotifications) return
  let list: Notification[]
  try { list = await reg.getNotifications() } catch { return }
  if (!list.length) return
  const visible = document.visibilityState === "visible"
  for (const n of list) {
    if (shouldCloseNotification(n, { needs: needsList, quests, open, visible })) n.close()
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
  const push = useSyncExternalStore(subscribe, snapshot, snapshot)
  const openNeedList = useOpenNeeds(live)
  const signedIn = live.seen && !!live.me && live.state === "open"
  const owner = isOwner(live.me)

  // 1. Refresh subscription after every socket `hello`, never asking for permission.
  useEffect(() => {
    if (live.state === "locked" || live.state === "noroom") {
      syncSeq++
      set({ checked: false, busy: false, on: false, endpoint: "", error: "", testMsg: "", testWrong: false })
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

  // 4. Close settled notifications when visible or when live documents/open page change.
  const open: OpenView = page === "servers"
    ? { servers: true }
    : page === "chat" && view !== "menu"
      ? {
        project: !room ? project?.id : undefined,
        room: room?.id,
        quest: (route.view === "board" || route.view === "quest") && route.quest ? route.quest : undefined,
        chat: view === "chat" || (view !== "atlas" && typeof innerWidth === "number" && innerWidth >= 1180) ? (room?.id ?? project?.id) : undefined,
      }
      : {}
  const latest = useRef({ needs: openNeedList, quests: live.quest, open, active: signedIn })
  latest.current = { needs: openNeedList, quests: live.quest, open, active: signedIn }

  useEffect(() => {
    if (!signedIn) return
    void clearSettled(openNeedList, live.quest, open)
  }, [signedIn, openNeedList, live.quest, open.project, open.room, open.quest, open.chat, open.servers])

  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState !== "visible" || !latest.current.active) return
      void clearSettled(latest.current.needs, latest.current.quests, latest.current.open)
    }
    document.addEventListener("visibilitychange", onShow)
    addEventListener("focus", onShow)
    return () => {
      document.removeEventListener("visibilitychange", onShow)
      removeEventListener("focus", onShow)
    }
  }, [])
}

export type NotificationsViewProps = {
  owner: boolean
  state: PushState
  tz: string
  iosNeedsInstall: boolean
  onToggle: (want: boolean) => void
  onPrefs: (patch: Partial<PushPrefs>) => void
  onTest: () => void
}

/** Pure settings section for Web Push on this device so checks can render owner and guest directly. */
export function NotificationsView({
  owner,
  state: s,
  tz,
  iosNeedsInstall,
  onToggle,
  onPrefs,
  onTest,
}: NotificationsViewProps) {
  const cantPush = !iosNeedsInstall && s.permission === "unsupported"
  const blocked = !iosNeedsInstall && !cantPush && s.permission === "denied"

  return <section className="notify-section">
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
          onChange={e => onToggle(e.target.checked)}
        />
        Notify this device when Ichor is closed
      </label>
      {s.error && <p className="why" role="alert">{s.error}</p>}
      {s.on && <>
        {owner ? <>
          <label className="switch">
            <input
              type="checkbox"
              role="switch"
              checked={s.prefs.needs}
              onChange={e => onPrefs({ needs: e.target.checked })}
            />
            When something needs me
          </label>
          <label className="switch">
            <input
              type="checkbox"
              role="switch"
              checked={s.prefs.live}
              onChange={e => onPrefs({ live: e.target.checked })}
            />
            When something is live
          </label>
        </> : (
          <label className="switch">
            <input
              type="checkbox"
              role="switch"
              checked={s.prefs.called}
              onChange={e => onPrefs({ called: e.target.checked })}
            />
            When somebody calls me by name
          </label>
        )}
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={s.prefs.quiet}
            onChange={e => onPrefs({ quiet: e.target.checked })}
          />
          Quiet hours
        </label>
        {s.prefs.quiet && <div className="two">
          <label>
            From
            <input
              type="time"
              value={s.prefs.from}
              onChange={e => { if (HHMM.test(e.target.value)) onPrefs({ from: e.target.value }) }}
            />
          </label>
          <label>
            To
            <input
              type="time"
              value={s.prefs.to}
              onChange={e => { if (HHMM.test(e.target.value)) onPrefs({ to: e.target.value }) }}
            />
          </label>
        </div>}
        <p className="dim"><small>What comes at night arrives as one message in the morning{s.prefs.quiet ? ` (${tz})` : ""}.</small></p>
        <div className="orders">
          <button type="button" disabled={s.busy || s.testing} onClick={onTest}>
            {s.testing ? "Sending..." : "Send a test"}
          </button>
          {s.testMsg && <small role="status" className={s.testWrong ? "why" : undefined}>{s.testMsg}</small>}
        </div>
      </>}
    </>}
  </section>
}

/** Settings section for Web Push on this device (owner and guests). */
export function Notifications() {
  const live = useLive()
  const s = useSyncExternalStore(subscribe, snapshot, snapshot)
  const owner = isOwner(live.me)

  return <NotificationsView
    owner={owner}
    state={s}
    tz={timeZone()}
    iosNeedsInstall={isIOS() && !isStandalone()}
    onToggle={want => void toggle(want, owner)}
    onPrefs={patch => void updatePrefs(patch, owner)}
    onTest={() => void sendTest()}
  />
}
