/** Web Push on this device: settings UI, background refresh, visibility heartbeats, badge and closing settled notifications. */
import { isOwner } from "../rights.ts"
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import type { Need } from "../needs.ts"
import type { Project, Quest } from "../types.ts"
import { counts } from "./counts.ts"
import { order, type Answer, type State } from "./live.ts"
import type { Route } from "./ui.tsx"
import { innerOf } from "./where.ts"
import { worker } from "./worker.ts"

import { defaultPushPrefs, normalizePrefs, type PushPrefs } from "../device-preferences.ts"
export { defaultPushPrefs, type PushPrefs } from "../device-preferences.ts"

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

const SW_VERSION = 2

/** What waits for the one who looks: for the owner all of it, for a member their own wishes and what the God asks them. */
export function liveNeeds(
  live: Pick<State, "me" | "quest" | "task" | "message" | "project" | "user" | "settings">,
): Need[] {
  const guest = live.me?.role === "guest"
  const owner = isOwner(live.me)
  return counts({
    projects: live.project,
    quests: live.quest,
    tasks: live.task,
    messages: live.message,
    users: live.user,
    settings: live.settings[0],
    guest,
    owner,
    ...(!guest && !owner && live.me?.id ? { member: live.me.id } : {}),
  }).all.needs
}

/** Memoized list of open needs from live documents, computed once per document change. */
export function useOpenNeeds(live: State): Need[] {
  return useMemo(
    () => liveNeeds(live),
    [live.me?.id, live.me?.role, live.quest, live.task, live.message, live.project, live.user, live.settings],
  )
}

export const isIOS = () => typeof navigator !== "undefined" && (
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
)
export const isStandalone = () => typeof navigator !== "undefined" && (
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches)
)
const supported = () => typeof window !== "undefined" &&
  window.isSecureContext !== false &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  typeof window.Notification?.requestPermission === "function"

const currentPerm = (): PushState["permission"] => supported() ? Notification.permission : "unsupported"
export const timeZone = () => {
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

// Browser push APIs do not accept an AbortSignal. Never leave the device switch locked.
async function bounded<T>(task: Promise<T>, ms = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DOMException("Timed out", "TimeoutError")), ms)
    })])
  } finally { clearTimeout(timer) }
}

function readyWorker(retry = false) {
  return bounded(worker(retry).then(reg => reg && !reg.active ? navigator.serviceWorker.ready : reg)).catch(() => undefined)
}

async function subscribeDevice(manager: PushManager, key: string) {
  const options = { userVisibleOnly: true, applicationServerKey: base64UrlToBytes(key) }
  try { return await bounded(manager.subscribe(options), 50_000) } catch (e) {
    if (!(e instanceof DOMException && ["AbortError", "NetworkError"].includes(e.name))) throw e
    await new Promise(resolve => setTimeout(resolve, 650))
    if (currentPerm() !== "granted" || navigator.onLine === false) throw e
    // A delayed registration may already exist. Never prompt again on an automatic retry.
    return await bounded(manager.getSubscription()) ?? bounded(manager.subscribe(options), 50_000)
  }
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
export const usePush = () => useSyncExternalStore(subscribe, snapshot, snapshot)
function set(patch: Partial<PushState>) {
  state = { ...state, ...patch }
  for (const f of listeners) f()
}

let syncSeq = 0
let saveSeq = 0
const PUSH_SYNC_MIN_MS = 5 * 60_000
let lastPushSyncAt = 0
let lastPushSyncUser = ""
let lastPushSyncOk = false

async function postJson(path: string, body: object) {
  return fetch(path, {
    method: "POST",
    signal: AbortSignal.timeout?.(30_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** Syncs browser subscription with server after each `hello`, never asking for permission. */
export async function syncAfterHello(owner: boolean, userId = "") {
  if (state.busy) return
  const seq = ++syncSeq
  const perm = currentPerm()
  if (perm === "unsupported") {
    lastPushSyncAt = Date.now()
    lastPushSyncUser = userId
    lastPushSyncOk = true
    set({ checked: true, on: false, endpoint: "", permission: perm })
    return
  }
  const reg = await readyWorker()
  if (seq !== syncSeq) return
  if (!reg?.pushManager) {
    lastPushSyncAt = Date.now()
    lastPushSyncUser = userId
    lastPushSyncOk = true
    set({ checked: true, on: false, endpoint: "", permission: currentPerm() })
    return
  }
  let sub: PushSubscription | null = null
  try { sub = await bounded(reg.pushManager.getSubscription()) } catch {}
  if (seq !== syncSeq) return
  const livePerm = currentPerm()
  if (!sub || livePerm !== "granted") {
    if (sub && livePerm !== "granted") await bounded(sub.unsubscribe()).catch(() => {})
    if (seq !== syncSeq) return
    const defs = defaultPushPrefs(owner)
    lastPushSyncAt = Date.now()
    lastPushSyncUser = userId
    lastPushSyncOk = true
    set({ checked: true, on: false, endpoint: "", prefs: defs, savedPrefs: defs, permission: livePerm })
    return
  }
  let res: Response
  try { res = await postJson("/push/status", { endpoint: sub.endpoint, v: SW_VERSION }) } catch {
    if (seq === syncSeq) {
      lastPushSyncOk = false
      set({ checked: true, permission: livePerm })
    }
    return
  }
  if (seq !== syncSeq) return
  if (!res.ok) {
    lastPushSyncOk = false
    set({ checked: true, permission: livePerm })
    return
  }
  const data = await res.json().catch(() => null) as { key: string; subscribed: boolean; prefs?: Partial<PushPrefs>; defaults?: Partial<PushPrefs> } | null
  if (seq !== syncSeq) return
  if (!data || typeof data.subscribed !== "boolean") {
    lastPushSyncOk = false
    set({ checked: true, permission: livePerm })
    return
  }
  const defs = normalizePrefs(data.defaults, owner)
  const prefs = normalizePrefs(data.prefs, owner)
  if (!data.subscribed) {
    // Subscription belongs to another user or was removed on the server: unsubscribe and show off.
    await bounded(sub.unsubscribe()).catch(() => {})
    if (seq !== syncSeq) return
    lastPushSyncAt = Date.now()
    lastPushSyncUser = userId
    lastPushSyncOk = true
    set({ checked: true, on: false, endpoint: "", key: data.key, prefs: defs, savedPrefs: defs, permission: livePerm })
    return
  }
  const rawKey = sub.options?.applicationServerKey
  const subKey = rawKey ? bytesToBase64Url(new Uint8Array(rawKey)) : ""
  if (subKey && data.key && subKey !== data.key) {
    // VAPID key rotated: silently subscribe anew with `old`, else show off.
    const oldEndpoint = sub.endpoint
    try {
      await bounded(sub.unsubscribe())
      const next = await subscribeDevice(reg.pushManager, data.key)
      const json = next.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("missing keys")
      const r2 = await postJson("/push/subscribe", {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        old: oldEndpoint,
        tz: timeZone(),
        v: SW_VERSION,
      })
      if (!r2.ok) { await bounded(next.unsubscribe()).catch(() => {}); throw new Error("refused") }
      const d2 = await r2.json() as { ok?: boolean; prefs?: Partial<PushPrefs> }
      if (d2?.ok !== true) throw new Error("unconfirmed")
      if (seq !== syncSeq) return
      const nextPrefs = normalizePrefs(d2.prefs, owner)
      lastPushSyncAt = Date.now()
      lastPushSyncUser = userId
      lastPushSyncOk = true
      set({ checked: true, on: true, endpoint: json.endpoint, key: data.key, prefs: nextPrefs, savedPrefs: nextPrefs, permission: livePerm, error: "" })
    } catch {
      if (seq !== syncSeq) return
      lastPushSyncOk = false
      set({ checked: true, on: false, endpoint: "", key: data.key, prefs: defs, savedPrefs: defs, permission: livePerm })
    }
    return
  }
  lastPushSyncAt = Date.now()
  lastPushSyncUser = userId
  lastPushSyncOk = true
  set({ checked: true, on: true, endpoint: sub.endpoint, key: data.key, prefs, savedPrefs: prefs, permission: livePerm, error: "" })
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
      const keyRes = await fetch("/push/key", { signal: AbortSignal.timeout?.(15_000) })
      if (!keyRes.ok) {
        set({ busy: false, error: await readError(keyRes, "Could not reach Ichor.") })
        return
      }
      const { key } = await keyRes.json() as { key: string }
      const reg = await readyWorker(true)
      if (!reg?.pushManager) {
        if (reg) set({ busy: false, permission: "unsupported" })
        else set({ busy: false, error: "Ichor couldn’t start notifications. Check your connection and try again." })
        return
      }
      let sub = await bounded(reg.pushManager.getSubscription())
      let oldEndpoint: string | undefined
      if (sub) {
        const rawKey = sub.options?.applicationServerKey
        const subKey = rawKey ? bytesToBase64Url(new Uint8Array(rawKey)) : ""
        if (subKey && subKey !== key) {
          oldEndpoint = sub.endpoint
          await bounded(sub.unsubscribe()).catch(() => {})
          sub = null
        }
      }
      if (!sub) {
        try {
          sub = await subscribeDevice(reg.pushManager, key)
        } catch (e) {
          if (seq !== syncSeq) return
          const permission = currentPerm()
          const error = permission === "denied" ? "" : navigator.onLine === false ? "Reconnect to the internet to turn on notifications."
            : e instanceof DOMException && e.name === "NotAllowedError" ? "Allow notifications for Ichor in site settings, then try again."
            : isIOS() ? "Check your connection and allow Ichor in Settings › Notifications."
            : "This browser couldn’t start notifications. Check your connection or open Ichor directly in Chrome, Firefox or Safari."
          set({ busy: false, on: false, permission, error })
          return
        }
      }
      const json = sub.toJSON()
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        await bounded(sub.unsubscribe()).catch(() => {})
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
        await bounded(sub.unsubscribe()).catch(() => {})
        set({ busy: false, on: false, error: await readError(res, "Could not turn notifications on.") })
        return
      }
      const data = await res.json() as { ok?: boolean; prefs?: Partial<PushPrefs> }
      if (data?.ok !== true) throw new Error("unconfirmed")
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
    const sub = reg?.pushManager && await bounded(reg.pushManager.getSubscription()).catch(() => null)
    const endpoint = state.endpoint || sub?.endpoint || ""
    if (endpoint) {
      order("push.look", { endpoint, visible: false })
      const res = await postJson("/push/unsubscribe", { endpoint })
      if (!res.ok) {
        set({ busy: false, error: await readError(res, "Could not turn notifications off.") })
        return
      }
      if ((await res.json() as { ok?: boolean })?.ok !== true) throw new Error("unconfirmed")
    }
    if (sub) await bounded(sub.unsubscribe()).catch(() => {})
    if (seq !== syncSeq) { set({ busy: false }); return }
    const defs = defaultPushPrefs(owner)
    set({ checked: true, busy: false, on: false, endpoint: "", prefs: defs, savedPrefs: defs, error: "" })
  } catch {
    if (seq === syncSeq) set({ busy: false, error: "Could not turn notifications off." })
    else set({ busy: false })
  }
}

type ExpectedPush = { field?: "quietHours"; user: string; expires: number; revision: string }

/** Read the existing subscription without repairing it, subscribing or asking for permission. */
export async function existingPush(user: string, active: () => boolean) {
  return (await observePush(user, active, false))?.prefs
}

export async function observePush(user: string, active: () => boolean, recheck = true) {
  if (!state.on || state.busy || !state.endpoint || currentPerm() !== "granted") return
  const endpoint = state.endpoint, seq = saveSeq
  const reg = await bounded(navigator.serviceWorker.getRegistration())
  if (!reg || (await bounded(reg.pushManager.getSubscription()))?.endpoint !== endpoint) return
  const res = await postJson("/push/status", { endpoint, readOnly: true, user })
  if (!res.ok) return
  const data = await res.json() as { subscribed: boolean; prefs?: PushPrefs; revision?: string }
  if (recheck && (await bounded(reg.pushManager.getSubscription()))?.endpoint !== endpoint) return
  if (!active() || seq !== saveSeq || !data.subscribed || !data.prefs || state.endpoint !== endpoint || !state.on || state.busy ||
    currentPerm() !== "granted" || JSON.stringify(state.prefs) !== JSON.stringify(state.savedPrefs)) return
  // A verified read also reconciles a missing save response. Do not publish
  // anything from an old account, a retired socket or over a manual edit.
  if (JSON.stringify(state.savedPrefs) !== JSON.stringify(data.prefs))
    set({ prefs: data.prefs, savedPrefs: data.prefs, error: "" })
  const current = () => seq === saveSeq && state.endpoint === endpoint && state.on && !state.busy &&
    currentPerm() === "granted" && active()
  return { prefs: data.prefs, revision: data.revision, endpoint, seq, current }
}

export async function updatePrefs(patch: Partial<PushPrefs>, owner: boolean, expected?: ExpectedPush): Promise<Answer> {
  if (!state.on || !state.endpoint || (expected?.field === "quietHours" && (state.busy || currentPerm() !== "granted")))
    return { ok: false, why: "Notifications are off on this device." }
  const endpoint = state.endpoint
  const seq = ++saveSeq
  if (!expected) set({ prefs: { ...state.prefs, ...patch }, error: "" })
  try {
    const res = await postJson("/push/prefs", { endpoint, prefs: patch, ...(expected ? { expected } : { tz: timeZone() }) })
    // The device handler publishes only the independent /status readback.
    if (expected?.field === "quietHours") {
      const saved = res.ok && await res.json() as { ok?: boolean; revision?: string }
      return saved && saved.ok === true && typeof saved.revision === "string" && seq === saveSeq && state.endpoint === endpoint
        ? { ok: true, output: saved.revision } : { ok: false, why: "Check Notifications again." }
    }
    if (expected) return res.ok && seq === saveSeq && state.endpoint === endpoint
      ? { ok: true } : { ok: false, why: "Check Notifications again." }
    if (!res.ok) {
      const msg = await readError(res, "Could not save that change.")
      if (seq === saveSeq) await restoreSaved(endpoint, "", owner)
      return { ok: false, why: msg }
    }
    const data = await res.json() as { prefs?: Partial<PushPrefs> }
    const nextPrefs = normalizePrefs(data.prefs, owner)
    if (seq !== saveSeq) {
      set({ savedPrefs: nextPrefs })
      return { ok: true }
    }
    set({ prefs: nextPrefs, savedPrefs: nextPrefs, error: "" })
    return { ok: true }
  } catch {
    if (!expected && seq === saveSeq) set({ prefs: state.savedPrefs })
    return { ok: false, why: "No connection.", offline: true }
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

export async function sendTest() {
  if (!state.on || !state.endpoint || state.testing) return
  set({ testing: true, testMsg: "Sending...", testWrong: false, error: "" })
  try {
    const res = await postJson("/push/test", { endpoint: state.endpoint })
    let data: { ok?: boolean; wrong?: string; gone?: boolean } = {}
    try { data = await res.json() as typeof data } catch {}
    if (res.ok && data?.ok === true) {
      set({ testing: false, testMsg: "Sent.", testWrong: false })
      return
    }
    if (data?.gone) {
      const reg = await readyWorker()
      await reg?.pushManager?.getSubscription().then(s => s?.unsubscribe()).catch(() => {})
      set({ testing: false, on: false, endpoint: "", testMsg: data?.wrong || "Subscription expired.", testWrong: true })
      return
    }
    set({ testing: false, testMsg: data?.wrong || "Could not send a test.", testWrong: true })
  } catch {
    set({ testing: false, testMsg: "Could not reach Ichor.", testWrong: true })
  }
}

// --- Closing settled notifications ---

export type OpenView = { project?: string; quest?: string; chat?: string; servers?: boolean; inbox?: boolean }
export type NotificationLike = { tag?: string; data?: unknown }

function matchesUrlSpace(url: string | undefined, open: OpenView) {
  if (!url) return false
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : ""
  const [at, id] = hash.split("/")
  return at === "w" && !!open.project && id === open.project
}

function placeIsOpen(url: string | undefined, open: OpenView): boolean {
  if (!url) return false
  const hash = url.includes("#") ? url.slice(url.indexOf("#") + 1) : ""
  const [at = "", id = "", view = "", target = ""] = hash.split("/")
  if (at === "inbox") return !!open.inbox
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
      return ctx.visible && (placeIsOpen(data.url, ctx.open) || stillOpen.every(item =>
        placeIsOpen(item.url, ctx.open) || (item.kind === "question" && (
          (!!item.quest && ctx.open.quest === item.quest) || (!!item.project && ctx.open.chat === item.project)
        )),
      ))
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
    if (q) return !!ctx.open.project && q.project === ctx.open.project
    return matchesUrlSpace(data.url, ctx.open)
  }

  // Call notifications: close when its chat is opened and visible.
  if (tag.startsWith("call-") || data.kind === "called") {
    if (!ctx.visible) return false
    const id = tag.startsWith("call-") ? tag.slice(5) : ""
    if (id && ctx.open.chat === id) return true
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
    const data = n.data && typeof n.data === "object" ? n.data as { url?: unknown } : {}
    const said = typeof data.url === "string" ? { tag: n.tag, data: { ...data, url: `/#${innerOf(data.url)}` } } : n
    if (shouldCloseNotification(said, { needs: needsList, quests, open, visible })) n.close()
  }
}

/** Runs in App: background refresh after hello, visibility heartbeats, app badge, and closing settled notifications. */
export function useNotify({ live, route, page, view, project, asks, chatShown }: {
  chatShown: boolean
  live: State
  route: Route
  page: string
  view: string
  project?: Project
  asks: number
}) {
  const push = useSyncExternalStore(subscribe, snapshot, snapshot)
  const openNeedList = useOpenNeeds(live)
  const signedIn = live.seen && !!live.me && live.state === "open"
  const owner = isOwner(live.me)

  // 1. Refresh subscription after `hello` only when user changed, previous sync failed, or > 5 min elapsed.
  useEffect(() => {
    if (live.state === "locked" || live.state === "nogod") {
      syncSeq++
      lastPushSyncAt = 0
      lastPushSyncUser = ""
      lastPushSyncOk = false
      set({ checked: false, busy: false, on: false, endpoint: "", error: "", testMsg: "", testWrong: false })
      return
    }
    if (!live.hellos || !live.me || live.state !== "open") return
    const userId = live.me.id
    if (lastPushSyncOk && lastPushSyncUser === userId && Date.now() - lastPushSyncAt < PUSH_SYNC_MIN_MS) return
    void syncAfterHello(owner, userId)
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
    if (!live.seen && live.state !== "locked" && live.state !== "nogod") return
    const count = live.state === "locked" || live.state === "nogod" ? 0 : asks
    try {
      const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
      if (count > 0) void nav.setAppBadge?.(count)?.catch(() => {})
      else void nav.clearAppBadge?.()?.catch(() => {})
    } catch {}
  }, [live.seen, live.state, asks])

  // 4. Close settled notifications when visible or when live documents/open page change.
  const open: OpenView = page === "inbox" ? { inbox: true } : page === "servers"
    ? { servers: true }
    : page === "chat" && view !== "menu"
      ? {
        project: project?.id,
        quest: (route.view === "board" || route.view === "quest") && route.quest ? route.quest : undefined,
        chat: chatShown ? project?.id : undefined,
      }
      : {}
  const latest = useRef({ needs: openNeedList, quests: live.quest, open, active: signedIn })
  latest.current = { needs: openNeedList, quests: live.quest, open, active: signedIn }

  useEffect(() => {
    if (!signedIn) return
    void clearSettled(openNeedList, live.quest, open)
  }, [signedIn, openNeedList, live.quest, open.project, open.quest, open.chat, open.servers, open.inbox])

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
