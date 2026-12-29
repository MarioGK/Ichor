/** Web Push devices, v2 preferences, quiet hours, visibility, need scheduling, settled-elsewhere close and quick answers. Everything stays in private_kv. */
import { formerly, spoken } from "./address.ts"
import { https, live, origin, session, sha, tooMany, type Me } from "./auth.ts"
import { plain } from "./blocks.ts"
import { citePreview } from "./cite.ts"
import { wish } from "./god.ts"
import { deliveryOutcome } from "./live-proof.ts"
import { inInbox, openNeeds, type Need, type NeedAnswer, type NeedKind } from "./needs.ts"
import { quietPair, quietRevision, repeatedKeys } from "./admin-device-protocol.ts"
import { privateRevision, privateTable } from "./private-store.ts"
import { orders as questOrders } from "./orders/quest.ts"
import { observeWatches, watchAlert, watchTag, type WatchRef } from "./quest-watch-push.ts"
import { MAX_PUSH_ANSWER_LABEL, quickAnswers } from "./quick-answer.ts"
import { belongs, godsOf } from "./access.ts"
import { seen } from "./member.ts"
import { can } from "./rights.ts"
import { acceptConversationReply } from "./conversation-answer.ts"
import { acceptProjectReply } from "./project-answer.ts"
import { checkQuestChat, names, partOf, resolveReply, view } from "./shared.ts"
import { say } from "./status.ts"
import { all, get, listen } from "./store.ts"
import type { Change, Docs, Kind, Message, Project, Quest, QuestState } from "./types.ts"
import { makeVapid, pushHost, send, validKeys, type Urgency, type VapidKeys } from "./webpush.ts"

export type PushKind = "needs" | "live" | "called" | "test"
export type PushPrefs = {
  needs: boolean
  live: boolean
  called: boolean
  quiet: boolean
  from: string
  to: string
}
export type PushAction = { action: string; title: string }
export type AlertPayload = {
  title: string
  body: string
  tag: string
  url: string
  badge: number
  icon?: string
  kind: PushKind
  keys?: string[]
  actions?: PushAction[]
  test?: true
}
export type ClosePayload = {
  close: true
  tags: string[]
  badge: number
}
export type PushPayload = AlertPayload | ClosePayload

export type DeviceView = {
  id: string
  owner: boolean
  endpoint: string
  tz: string
  v: number
  prefs: PushPrefs
  visible: boolean
  closesToday: number
}
export type ToldRow = { key: string; told: number; reminded: number; tag: string }
export type LiveItem = { id: string; project: string; title: string; body: string; url: string; icon?: string; verified?: boolean }
export type Decision = {
  send?: {
    payload: AlertPayload
    urgency: Urgency
    toldKeys: string[]
    remindedKeys: string[]
    liveIds: string[]
  }
  markVisible?: {
    toldKeys: string[]
    remindedKeys: string[]
    liveIds: string[]
  }
  close?: {
    payload: ClosePayload
    tags: string[]
  }
  clearTags: string[]
}

export const WAIT_MS = 2 * 60_000
export const REMIND_MIN_MS = 8 * 3_600_000
export const CLOSE_PER_DAY = 4
export const CLEANUP_MS = 30 * 86_400_000

/** Two minutes in normal operation; may be shortened only together with ICHOR_EMPTY for live browser trials. */
export function effectiveWaitMs(): number {
  if (!process.env.ICHOR_EMPTY) return WAIT_MS
  const raw = Number(process.env.ICHOR_PUSH_WAIT_MS)
  return Number.isFinite(raw) && raw >= 500 && raw < WAIT_MS ? Math.floor(raw) : WAIT_MS
}

const MAX_DEVICES = 20
const MAX_TRIES = 6
const LOOK_MS = 90_000
const OLD_MESSAGE_MS = 10 * 60_000
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const PREF_KEYS = new Set(["needs", "live", "called", "quiet", "from", "to"])
const SELF_SETTLING = new Set<NeedKind>(["model", "stuck", "owner", "money"])

// --- Tables in private_kv: never in shared documents, the page's documents, /api/state or logs ---

type KeyRow = { public: string; private: string; at: number }
type DeviceRow = { id: string; user: string; session: string; endpoint: string; p256dh: string; auth: string; tz: string; prefs: string; at: number; v: number }
type QueueRow = { device: string; tag: string; payload: string; kind: string; due: number; tries: number }
type SeenRow = { key: string; at: number }
type StoredToldRow = ToldRow & { device: string; project?: string; models?: string }
type CloseRow = { device: string; day: string; n: number }

const pushKeys = privateTable<KeyRow>("push_keys")
const pushDevices = privateTable<DeviceRow>("push_devices")
// Bind even identical resubscriptions and change-away-and-back saves to a new observation.
const subscriptionRevision = (d: DeviceRow) =>
  sha(JSON.stringify([d.id, d.session, privateRevision("push_devices", d.id)]))
const stillAllowed = (me: Me) => {
  const current = live(me.session)
  return current?.id === me.id && current.owner === me.owner && (current.owner || godsOf(current).length > 0)
}
const pushQueue = privateTable<QueueRow>("push_queue")
const pushSeen = privateTable<SeenRow>("push_seen")
const pushTold = privateTable<StoredToldRow>("push_told")
const pushCloses = privateTable<CloseRow>("push_closes")

const queueKey = (device: string, tag: string) => `${device}\0${tag}`
const toldKey = (device: string, key: string) => `${device}\0${key}`
const closeKey = (device: string, day: string) => `${device}\0${day}`

const touchSession = (sessionId: string, id: string, user: string) => {
  const d = pushDevices.get(id)
  if (d && d.user === user) pushDevices.set(id, { ...d, session: sessionId })
}
const updateV = (v: number, id: string, user: string) => {
  const d = pushDevices.get(id)
  if (d && d.user === user) pushDevices.set(id, { ...d, v })
}
const updatePrefs = (prefs: string, id: string) => {
  const d = pushDevices.get(id)
  if (d) pushDevices.set(id, { ...d, prefs })
}
const putQueue = (device: string, tag: string, payload: string, kind: string, due: number, tries: number) =>
  pushQueue.set(queueKey(device, tag), { device, tag, payload, kind, due, tries })
const delQueueTag = (device: string, tag: string) => pushQueue.del(queueKey(device, tag))
const insertSeen = (key: string, at: number) => {
  if (!pushSeen.has(key)) pushSeen.set(key, { key, at })
}
const putTold = (device: string, key: string, told: number, reminded: number, tag: string, scope?: Pick<StoredToldRow, "project" | "models">) =>
  pushTold.set(toldKey(device, key), { device, key, told, reminded, tag, ...scope })
const insertToldIgnore = (device: string, row: Omit<StoredToldRow, "device">) => {
  const k = toldKey(device, row.key)
  if (!pushTold.has(k)) pushTold.set(k, { ...row, device })
}
const markReminded = (reminded: number, tag: string, device: string, key: string) => {
  const k = toldKey(device, key)
  const cur = pushTold.get(k)
  if (cur) pushTold.set(k, { ...cur, reminded, tag })
}
const clearTag = (device: string, tag: string) => {
  for (const [k, r] of pushTold.entries()) {
    if (r.device === device && r.tag === tag) pushTold.set(k, { ...r, tag: "" })
  }
}
const incCloseCount = (device: string, day: string) => {
  const k = closeKey(device, day)
  const cur = pushCloses.get(k)
  pushCloses.set(k, { device, day, n: (cur?.n ?? 0) + 1 })
}

let nowFn: () => number = Date.now

let cachedKeys: Promise<VapidKeys> | undefined
export function loadKeys(): Promise<VapidKeys> {
  return (cachedKeys ??= (async () => {
    const row = pushKeys.get("vapid")
    if (row) return { publicKey: row.public, privateKey: JSON.parse(row.private) as JsonWebKey }
    const made = await makeVapid()
    if (!pushKeys.has("vapid")) pushKeys.set("vapid", { public: made.publicKey, private: JSON.stringify(made.privateKey), at: nowFn() })
    const kept = pushKeys.get("vapid")
    return kept ? { publicKey: kept.public, privateKey: JSON.parse(kept.private) as JsonWebKey } : made
  })())
}

// --- Preferences (v: 2), migration, time zones, quiet hours and morning calculation ---

/** A member hears by itself of their own wishes only, so also when one of them is live. */
export const defaultPrefs = (owner: boolean): PushPrefs => ({
  needs: true,
  live: !owner,
  called: !owner,
  quiet: true,
  from: "22:00",
  to: "07:00",
})

const savePrefsJson = (p: PushPrefs) => JSON.stringify({ v: 3, ...p })

function isV2Prefs(raw: string): boolean {
  try {
    const x = JSON.parse(raw) as { v?: unknown }
    return x?.v === 2 || x?.v === 3
  } catch { return false }
}

export function validZone(tz: unknown): string {
  if (typeof tz !== "string" || !tz || tz.length > 80) return "UTC"
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz } catch { return "UTC" }
}

const parseV = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 1000 ? v : undefined

function parsePrefs(raw: string, owner: boolean): PushPrefs {
  const base = defaultPrefs(owner)
  try {
    const x = JSON.parse(raw) as Partial<PushPrefs> & { v?: unknown }
    if (typeof x.from === "string" && HHMM.test(x.from)) base.from = x.from
    if (typeof x.to === "string" && HHMM.test(x.to)) base.to = x.to
    if (x.v === 2 || x.v === 3) {
      // Until v 3 a member could not choose the first two, so what stands there is no choice of theirs.
      for (const k of owner || x.v === 3 ? ["needs", "live", "called", "quiet"] as const : ["called", "quiet"] as const)
        if (typeof x[k] === "boolean") base[k] = x[k]
    } else if (x.quiet === true) {
      base.quiet = true
    }
  } catch {}
  return base
}

function mergePrefs(base: PushPrefs, patch: Record<string, unknown>, owner: boolean): PushPrefs {
  for (const k of Object.keys(patch)) {
    if (!PREF_KEYS.has(k)) throw new Error("Ichor does not know that notification choice.")
  }
  const next = { ...base }
  for (const k of ["needs", "live", "called", "quiet"] as const) {
    if (patch[k] === undefined) continue
    if (typeof patch[k] !== "boolean") throw new Error("That is a yes or a no.")
    next[k] = patch[k]
  }
  for (const k of ["from", "to"] as const) {
    if (patch[k] === undefined) continue
    if (typeof patch[k] !== "string" || !HHMM.test(patch[k])) throw new Error("Give a time like 22:00.")
    next[k] = patch[k]
  }
  return next
}

function minsOf(s: string): number | undefined {
  const m = HHMM.exec(s)
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined
}

type LocalParts = { y: number; m: number; d: number; h: number; min: number; sec: number }
function localParts(ms: number, tz: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms)
  const n = (t: string) => Number(parts.find(p => p.type === t)?.value ?? 0)
  return { y: n("year"), m: n("month"), d: n("day"), h: n("hour") % 24, min: n("minute"), sec: n("second") }
}

const pad2 = (n: number) => String(n).padStart(2, "0")
function localDate(ms: number, tz: string): string {
  const p = localParts(ms, validZone(tz))
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`
}

const wallMsOf = (p: LocalParts) => Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.sec)

function wallToUtc(y: number, m: number, d: number, targetMin: number, zone: string, afterMs: number): number {
  const targetWall = Date.UTC(y, m - 1, d, Math.floor(targetMin / 60), targetMin % 60, 0)
  let guess = targetWall
  for (let i = 0; i < 3; i++) {
    const loc = wallMsOf(localParts(guess, zone))
    if (loc === targetWall) break
    guess += targetWall - loc
  }
  if (wallMsOf(localParts(guess, zone)) === targetWall) {
    // On fall-back (repeated wall time), prefer the earlier occurrence when it is still >= afterMs.
    const earlier = guess - 3_600_000
    if (earlier >= afterMs && wallMsOf(localParts(earlier, zone)) === targetWall) return earlier
    return guess
  }
  // On spring-forward (skipped wall time), binary search the exact instant local wall time crosses targetWall.
  let lo = guess - 3_600_000, hi = guess + 3_600_000
  while (wallMsOf(localParts(lo, zone)) >= targetWall) lo -= 3_600_000
  while (wallMsOf(localParts(hi, zone)) < targetWall) hi += 3_600_000
  while (hi - lo > 1_000) {
    const mid = Math.floor((lo + hi) / 2)
    if (wallMsOf(localParts(mid, zone)) >= targetWall) hi = mid
    else lo = mid
  }
  return Math.ceil(hi / 1_000) * 1_000
}

/** First instant >= `afterMs` at which local wall time in `tz` reaches `hhmm` (handles DST transitions). */
export function nextMorning(afterMs: number, tz: string, hhmm: string): number {
  const targetMin = minsOf(hhmm) ?? 7 * 60
  const zone = validZone(tz)
  const loc = localParts(afterMs, zone)
  const today = wallToUtc(loc.y, loc.m, loc.d, targetMin, zone, afterMs)
  if (today >= afterMs) return today
  const nextDay = new Date(Date.UTC(loc.y, loc.m - 1, loc.d + 1))
  return wallToUtc(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), targetMin, zone, afterMs)
}

const inQuiet = (cur: number, from: number, to: number) => from < to ? cur >= from && cur < to : cur >= from || cur < to

/** When quiet hours end for this device, or undefined when it is not quiet right now. */
export function quietUntil(now: number, tz: string, p: Pick<PushPrefs, "quiet" | "from" | "to">): number | undefined {
  if (!p.quiet) return
  const from = minsOf(p.from), to = minsOf(p.to)
  if (from === undefined || to === undefined || from === to) return
  const zone = validZone(tz)
  const cur = localParts(now, zone)
  const curMin = cur.h * 60 + cur.min
  if (!inQuiet(curMin, from, to)) return
  let target = nextMorning(now, zone, p.to)
  if (target <= now) target = now + 60_000
  for (let i = 0; i < 4; i++) {
    const tLoc = localParts(target, zone)
    if (!inQuiet(tLoc.h * 60 + tLoc.min, from, to)) break
    target += 15 * 60_000
  }
  return target
}

// --- Pure helpers & pure decision function ---

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()
function clipWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function framedTitle(prefix: string, quote: string, suffix: string, max = 90): string {
  const q = oneLine(quote)
  const full = `${prefix}${q}${suffix}`
  if (full.length <= max) return full
  const room = max - prefix.length - suffix.length
  if (room >= 8) return `${prefix}${clipWord(q, room)}${suffix}`
  return clipWord(full, max)
}

export const needTag = (key: string) => `need-${sha(key).slice(0, 12)}`

export function isApplePush(endpoint: string): boolean {
  const host = pushHost(endpoint)
  return host === "web.push.apple.com" || !!host?.endsWith(".push.apple.com")
}

function bundleBody(titles: readonly string[], extra?: string): string {
  const lines = titles.slice(0, 3)
  if (titles.length > 3) lines.push(`and ${titles.length - 3} more`)
  if (extra) lines.push(extra)
  return lines.join("\n").slice(0, 300)
}

function singleProjectOf(projects: readonly (string | undefined)[]): string | undefined {
  const set = new Set(projects)
  if (set.size !== 1) return undefined
  const only = [...set][0]
  return only || undefined
}

function buttonsFor(need: Need): NeedAnswer[] {
  if (need.kind !== "question") return need.answers.slice(0, 2)
  if (need.multi) return []
  const labels = quickAnswers(need.answers.map(a => a.text), MAX_PUSH_ANSWER_LABEL)
  return need.answers.filter(a => a.do === "say" && a.label === a.text && !/[<>\[\]`*\p{Cf}]|:\/\//u.test(a.label) && labels.includes(a.label)).slice(0, 2)
}

// A position from an older notification must never select a different reply.
function actionId({ key, version }: Need, answer: NeedAnswer, index: number): string {
  return answer.do === "say" ? sha(JSON.stringify(version ? [key, answer.text, version] : [key, answer.text])).slice(0, 20) : String(index)
}

/**
 * Pure decision function for one device at `now`: what to send, what counts as told while looking,
 * and which shown notifications settled elsewhere. No DB, store or clock side effects.
 */
export function decide(input: {
  now: number
  device: DeviceView
  needs: readonly Need[]
  seen: ReadonlyMap<string, number>
  told: readonly ToldRow[]
  lives?: readonly LiveItem[]
  iconOf?: (projectId: string) => string | undefined
  waitMs?: number
  /** Still open for shared-tag closes, but scheduled individually. */
  separate?: ReadonlySet<string>
  /** What the number on the icon says, when it is not just these needs. */
  badge?: number
}): Decision {
  const { now, device, needs, seen, told, lives = [], iconOf, waitMs = WAIT_MS } = input

  const openSet = new Set(needs.map(n => n.key))
  const toldMap = new Map(told.map(r => [r.key, r]))
  const badge = input.badge ?? needs.length

  // 1. Settled elsewhere: shown tags whose needs are ALL settled.
  const byTag = new Map<string, ToldRow[]>()
  for (const r of told) {
    if (!r.tag) continue
    const list = byTag.get(r.tag)
    if (list) list.push(r)
    else byTag.set(r.tag, [r])
  }
  const allSettledTags: string[] = []
  for (const [tag, rows] of byTag) {
    if (rows.every(r => !openSet.has(r.key))) allSettledTags.push(tag)
  }
  const finish = (extra: Pick<Decision, "send" | "markVisible"> = {}): Decision => {
    const replacedTag = extra.send?.payload.tag
    const settledTags = replacedTag ? allSettledTags.filter(t => t !== replacedTag) : allSettledTags
    if (settledTags.length === 0) return { ...extra, clearTags: [] }
    if (device.v >= 2 && !isApplePush(device.endpoint) && device.closesToday < CLOSE_PER_DAY && !device.visible) {
      return { ...extra, close: { payload: { close: true, tags: settledTags, badge }, tags: settledTags }, clearTags: [] }
    }
    return { ...extra, clearTags: settledTags }
  }

  // 2. Quiet hours: new alerts wait until morning.
  if (quietUntil(now, device.tz, device.prefs) !== undefined) {
    return finish()
  }

  // 3. Gather due untold needs, due morning reminders, and due live quests.
  const dueUntold: Need[] = []
  const dueReminders: Need[] = []
  const dueLives: LiveItem[] = device.prefs.live
    ? lives.filter(l => !toldMap.has(`live:${l.id}`))
    : []

  if (device.prefs.needs) {
    const untold: Need[] = []
    const mature: Need[] = []
    for (const n of needs) {
      if (input.separate?.has(n.key)) continue
      const r = toldMap.get(n.key)
      if (!r) {
        untold.push(n)
        const firstSeen = seen.get(n.key) ?? now
        if (now - firstSeen >= waitMs) mature.push(n)
      } else if (r.told > 0 && r.reminded === 0) {
        const remindAt = nextMorning(r.told + REMIND_MIN_MS, device.tz, device.prefs.to)
        if (now >= remindAt) dueReminders.push(n)
      }
    }
    if (mature.length > 0 || dueReminders.length > 0 || dueLives.length > 0) {
      const matureSet = new Set(mature.map(n => n.key))
      for (const n of untold) {
        // model, stuck, owner and money ALWAYS wait their own two minutes.
        if (matureSet.has(n.key) || !SELF_SETTLING.has(n.kind)) dueUntold.push(n)
      }
    }
  }

  const sendNeeds = [...dueUntold, ...dueReminders]
  if (sendNeeds.length === 0 && dueLives.length === 0) {
    return finish()
  }

  // 4. Owner is looking at Ichor on this device: send nothing, mark as told here.
  if (device.visible) {
    return finish({
      markVisible: {
        toldKeys: dueUntold.map(n => n.key),
        remindedKeys: dueReminders.map(n => n.key),
        liveIds: dueLives.map(l => l.id),
      },
    })
  }

  const toldKeys = dueUntold.map(n => n.key)
  const remindedKeys = dueReminders.map(n => n.key)
  const liveIds = dueLives.map(l => l.id)

  // 5. Build ONE payload.
  if (sendNeeds.length === 1 && dueLives.length === 0) {
    const n = sendNeeds[0]!
    const icon = n.project ? iconOf?.(n.project) : undefined
    const buttons = device.v >= 2 ? buttonsFor(n) : []
    const actions = buttons.map((a, i) => ({ action: actionId(n, a, i), title: a.label }))
    return finish({
      send: {
        payload: {
          title: n.title,
          body: n.body,
          tag: needTag(n.key),
          url: n.url,
          badge,
          ...(icon && { icon }),
          kind: "needs",
          keys: [n.key],
          ...(actions.length && { actions }),
        },
        urgency: "high",
        toldKeys,
        remindedKeys,
        liveIds,
      },
    })
  }

  if (sendNeeds.length >= 2 && dueLives.length === 0) {
    const questions = sendNeeds.every(inInbox)
    const sp = singleProjectOf(sendNeeds.map(n => n.project))
    const icon = sp ? iconOf?.(sp) : undefined
    return finish({
      send: {
        payload: {
          title: questions ? `${sendNeeds.length} questions for you` : `${sendNeeds.length} things need you`,
          body: bundleBody(sendNeeds.map(n => n.title)),
          tag: "needs",
          url: questions ? "/#inbox" : sp ? `/#w/${sp}/board` : "/#menu",
          badge,
          ...(icon && { icon }),
          kind: "needs",
          keys: sendNeeds.map(n => n.key),
        },
        urgency: "high",
        toldKeys,
        remindedKeys,
        liveIds,
      },
    })
  }

  if (sendNeeds.length === 0 && dueLives.length === 1) {
    const l = dueLives[0]!
    const icon = l.icon ?? iconOf?.(l.project)
    return finish({
      send: {
        payload: {
          title: l.title,
          body: l.body,
          tag: `live-${l.id}`,
          url: l.url,
          badge,
          ...(icon && { icon }),
          kind: "live",
        },
        urgency: "normal",
        toldKeys,
        remindedKeys,
        liveIds,
      },
    })
  }

  const finished = dueLives.every(item => item.verified) ? `${dueLives.length} things went live` : `${dueLives.length} quests finished`
  if (sendNeeds.length === 0 && dueLives.length >= 2) {
    const sp = singleProjectOf(dueLives.map(l => l.project))
    const icon = sp ? iconOf?.(sp) : undefined
    return finish({
      send: {
        payload: {
          title: finished,
          body: bundleBody(dueLives.map(l => l.title)),
          tag: `live-${dueLives[dueLives.length - 1]!.id}`,
          url: sp ? `/#w/${sp}/board` : "/#menu",
          badge,
          ...(icon && { icon }),
          kind: "live",
        },
        urgency: "normal",
        toldKeys,
        remindedKeys,
        liveIds,
      },
    })
  }

  // Combined morning summary: both needs and live quests.
  const liveLine = dueLives.length === 1 ? dueLives[0]!.title : finished
  const title = sendNeeds.length === 1 ? sendNeeds[0]!.title : `${sendNeeds.length} things need you`
  const body = sendNeeds.length === 1
    ? `${sendNeeds[0]!.body}\n${liveLine}`.slice(0, 300)
    : bundleBody(sendNeeds.map(n => n.title), liveLine)
  const sp = singleProjectOf([...sendNeeds.map(n => n.project), ...dueLives.map(l => l.project)])
  const icon = sp ? iconOf?.(sp) : undefined
  return finish({
    send: {
      payload: {
        title,
        body,
        tag: "needs",
        url: sp ? `/#w/${sp}/board` : "/#menu",
        badge,
        ...(icon && { icon }),
        kind: "needs",
        keys: sendNeeds.map(n => n.key),
      },
      urgency: "high",
      toldKeys,
      remindedKeys,
      liveIds,
    },
  })
}

// --- Store view helpers ---

const RASTER_ICON = new Set(["image/png", "image/jpeg", "image/webp"])
function projectIcon(p?: Project): string | undefined {
  const show = p?.logo?.show
  if (!show) return
  const pick = RASTER_ICON.has(show.type) ? show : p.logo?.icon
  if (!pick || !RASTER_ICON.has(pick.type)) return
  return `/logo/${p.id}/${pick.id}`
}

const iconOfProject = (projectId: string) => projectIcon(get("project", projectId))

export function currentNeeds(): Need[] {
  return openNeeds({
    quests: all("quest"),
    tasks: all("task"),
    messages: all("message").filter(localMessage),
    projects: all("project"),
    users: all("user"),
    settings: get("settings", "main"),
  })
}

/** What waits for this person, as their own page says it: never more than they may read. */
export function needsFor(me: Me): Need[] {
  if (me.owner) return currentNeeds()
  const old = unlisten && memberNeeds.get(me.id)
  if (old && old.rev === rev) return old.needs
  const needs = readNeeds(me)
  memberNeeds.set(me.id, { rev, needs })
  return needs
}
/** Nothing can wait anew before something has changed, and this is asked every second. */
const memberNeeds = new Map<string, { rev: number; needs: Need[] }>()
let rev = 0
function readNeeds(me: Me): Need[] {
  const s = seen(me)
  const theirs = <K extends Kind>(kind: K, docs: Docs[K][]) => docs.flatMap(d => (partOf(s, kind, d) as Docs[K] | undefined) ?? [])
  const quests = all("quest").filter(q => s.gods.has(q.project) && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused"), open = new Set(quests.map(q => q.id))
  const messages = theirs("message", all("message").filter(m => !m.wake && s.gods.has(m.project) && localMessage(m) && (m.by === me.id || m.to === me.id)))
  return openNeeds({
    member: me.id,
    quests: theirs("quest", quests),
    tasks: theirs("task", all("task").filter(t => open.has(t.quest))),
    messages,
    projects: theirs("project", all("project")),
    users: theirs("user", all("user")),
  })
}
/** Of that, what is worth a notification: for a member only their own wishes and words, not every quest that they could help. */
export const tellsOf = (me: Me, needs: Need[]) => needs.filter(n => {
  const m = n.message && get("message", n.message)
  if (m && m.notice) return me.owner && m.ownerOnly && m.from === "god" && m.notice.kind === "request" &&
    m.asks === true && inInbox(n) && n.key === `ask:${m.id}`
  return me.owner || !n.quest || get("quest", n.quest)?.by === me.id
})

export const badgeOf = (me: Me) => needsFor(me).length

export function buildLiveItem(raw: Quest, me?: Me): LiveItem | undefined {
  const rawProject = get("project", raw.project)
  const q = me ? view(me, "quest", raw) : raw, p = me && rawProject ? view(me, "project", rawProject) : rawProject
  if (!q || q.state !== "delivered" || (me && !me.owner && raw.by !== me.id)) return
  if (!p || p.archived) return
  const ws = oneLine(p.name) || "Ichor"
  const qt = oneLine(q.title) || "this work"
  const outcome = deliveryOutcome(q, p.live)
  const title = framedTitle(`${ws}: '`, qt, "' " + outcome)
  const tasks = all("task").filter(t => t.quest === q.id).flatMap(t => me ? view(me, "task", t) ?? [] : t)
  const peers = all("quest").filter(o => o.project === q.project)
  const s = say(q, tasks, { ask: p.push === "ask", live: !!p.live, title: n => {
    const peer = peers.find(o => o.n === n)
    return me && peer ? view(me, "quest", peer)?.title : peer?.title
  } })
  const body = clipWord(q.built?.trim() || s.now, 300)
  const url = `/#w/${q.project}/quest/${q.id}`
  const icon = projectIcon(p)
  return { id: q.id, project: q.project, title, body, url, verified: outcome === "is live", ...(icon && { icon }) }
}

// --- Visibility: no notification while the page is open and visible on that device ---

const wsSeen = new Map<unknown, Set<string>>()
const wsSession = new Map<unknown, string>()
const httpSeen = new Map<string, number>()

export function isVisible(deviceId: string, now = nowFn()): boolean {
  if ((httpSeen.get(deviceId) ?? 0) > now) return true
  for (const set of wsSeen.values()) if (set.has(deviceId)) return true
  return false
}

export function look(me: Me, endpoint: string, visible: boolean, socket?: unknown, now = nowFn()) {
  if (!endpoint || endpoint.length > 2_000) return
  const id = sha(endpoint)
  const d = pushDevices.get(id)
  if (!d || d.user !== me.id) return
  if (d.session !== me.session) touchSession(me.session, id, me.id)
  if (socket !== undefined) {
    wsSession.set(socket, me.session)
    if (visible) {
      let set = wsSeen.get(socket)
      if (!set) { set = new Set(); wsSeen.set(socket, set) }
      set.add(id)
    } else {
      wsSeen.get(socket)?.delete(id)
      httpSeen.delete(id)
    }
  } else if (visible) {
    httpSeen.set(id, now + LOOK_MS)
  } else {
    httpSeen.delete(id)
    for (const [s, set] of wsSeen) if (wsSession.get(s) === me.session) set.delete(id)
  }
}

export function unlook(socket: unknown) {
  wsSeen.delete(socket)
  wsSession.delete(socket)
}

// --- Devices ---

function deleteDevice(id: string) {
  pushQueue.delWhere(r => r.device === id)
  pushTold.delWhere(r => r.device === id)
  pushCloses.delWhere(r => r.device === id)
  pushDevices.del(id)
  httpSeen.delete(id)
  for (const set of wsSeen.values()) set.delete(id)
}

/** Deletes all push devices, queued notifications, told rows and close counters bound to a session (explicit sign-out). */
export function forgetSession(sessionId: string) {
  for (const d of pushDevices.all()) if (d.session === sessionId) deleteDevice(d.id)
}

function markPresentNeedsTold(me: Me, deviceId: string, now: number) {
  for (const n of needsFor(me)) {
    insertSeen(n.key, now)
    insertToldIgnore(deviceId, { key: n.key, told: now, reminded: now, tag: "", project: n.project })
  }
}

export async function subscribe(
  me: Me,
  x: { endpoint: string; p256dh: string; auth: string; old?: string; tz?: string; prefs?: Record<string, unknown>; v?: number },
  now = nowFn(),
): Promise<PushPrefs> {
  if (!pushHost(x.endpoint)) throw new Error("Ichor does not know the push service of this browser.")
  const keys = await validKeys(x.p256dh, x.auth)
  if (!keys) throw new Error("The push keys of this browser could not be read.")
  const id = sha(x.endpoint)
  const old = pushDevices.get(id)
  let base = old && old.user === me.id ? parsePrefs(old.prefs, me.owner) : defaultPrefs(me.owner)
  let tz = old && old.user === me.id ? old.tz : "UTC"
  let v = old && old.user === me.id ? old.v : 1
  let brandNew = !(old && old.user === me.id)
  if (old && old.user !== me.id) deleteDevice(id)
  if (x.old && x.old !== x.endpoint && x.old.length <= 2_000) {
    const prevId = sha(x.old), prev = pushDevices.get(prevId)
    if (prev && prev.user === me.id) {
      if (brandNew) {
        base = parsePrefs(prev.prefs, me.owner)
        tz = prev.tz
        v = prev.v
        for (const r of pushTold.all()) {
          if (r.device === prevId) insertToldIgnore(id, r)
        }
        brandNew = false
      }
      deleteDevice(prevId)
    }
  }
  const prefs = x.prefs ? mergePrefs(base, x.prefs, me.owner) : base
  if (x.tz !== undefined) tz = validZone(x.tz)
  const givenV = parseV(x.v)
  if (givenV !== undefined) v = givenV
  // Keep at most 20 devices for each user; drop the oldest.
  const mine = pushDevices.all().filter(d => d.user === me.id && d.id !== id).sort((a, b) => a.at - b.at)
  while (mine.length >= MAX_DEVICES) deleteDevice(mine.shift()!.id)
  pushDevices.set(id, { id, user: me.id, session: me.session, endpoint: x.endpoint, p256dh: keys.p256dh, auth: keys.auth, tz, prefs: savePrefsJson(prefs), at: now, v })
  if (brandNew) markPresentNeedsTold(me, id, now)
  return prefs
}

export function unsubscribe(me: Me, endpoint: string) {
  if (!endpoint || endpoint.length > 2_000) return
  const id = sha(endpoint), d = pushDevices.get(id)
  if (d && d.user === me.id) deleteDevice(id)
}

export function setPrefs(me: Me, endpoint: string, patch: Record<string, unknown>, tz?: string, now = nowFn()): PushPrefs {
  if (!endpoint || endpoint.length > 2_000) throw new Error("Notifications are not turned on for this device.")
  const id = sha(endpoint), d = pushDevices.get(id)
  if (!d || d.user !== me.id) throw new Error("Notifications are not turned on for this device.")
  const prefs = mergePrefs(parsePrefs(d.prefs, me.owner), patch, me.owner)
  const zone = tz !== undefined ? validZone(tz) : d.tz
  pushDevices.set(d.id, { ...d, session: me.session, tz: zone, prefs: savePrefsJson(prefs) })
  const due = quietUntil(now, zone, prefs) ?? now
  for (const [k, r] of pushQueue.entries()) {
    if (r.device === d.id && r.kind === "watch" && !prefs.live) pushQueue.del(k)
    else if (r.device === d.id && (r.kind === "called" || r.kind === "watch") && r.tries === 0) pushQueue.set(k, { ...r, due })
  }
  return prefs
}

/** The address of a notification in words, with the names that this person sees. */
function inWords<T extends object>(me: Me, x: T): T {
  if (!("url" in x) || typeof x.url !== "string") return x
  const url = x.url
  const [, project, id] = /^\/#w\/([^/]+)\/quest\/([^/]+)$/.exec(url) ?? []
  const q = id ? get("quest", id) : undefined
  const quests = q && q.project === project && activeFor(me, q.project) ? [q] : []
  if (me.owner) return { ...x, url: spoken(url, all("project"), quests) }
  return { ...x, url: spoken(url, godsOf(me).filter(p => !p.archived).map(p => ({ ...p, names: formerly(p.names) })), quests) }
}

export async function sendTest(me: Me, endpoint: string, sender: typeof send = send): Promise<{ ok: true } | { ok: false; status: number; wrong: string; gone?: true }> {
  if (!endpoint || endpoint.length > 2_000) throw new Error("Notifications are not turned on for this device.")
  const id = sha(endpoint), d = pushDevices.get(id)
  if (!d || d.user !== me.id) throw new Error("Notifications are not turned on for this device.")
  const host = pushHost(d.endpoint)
  if (!host) throw new Error("Ichor does not know the push service of this browser.")
  if (d.session !== me.session) touchSession(me.session, id, me.id)
  const payload: AlertPayload = {
    title: "Notifications work",
    body: "This is how Ichor tells you when something needs you.",
    tag: "test",
    url: "/#settings",
    badge: badgeOf(me),
    kind: "test",
    test: true,
  }
  const keys = await loadKeys()
  const subject = https ? origin : "mailto:ichor@example.com"
  const status = await sender(
    { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
    JSON.stringify(inWords(me, payload)),
    { keys, subject, tag: payload.tag, urgency: "high" },
  )
  if (status >= 200 && status < 300) return { ok: true }
  console.error("Push:", host, status)
  if (status === 404 || status === 410) {
    deleteDevice(d.id)
    return { ok: false, status: 410, gone: true, wrong: "This browser's subscription expired. Turn notifications on again." }
  }
  const retry = host === "jmt17.google.com" || host === "fcm.googleapis.com"
    ? "Try again later or turn on notifications in Firefox." : "Try again later."
  return { ok: false, status: 502, wrong: status ? `The push service answered ${status}.` : `Ichor couldn’t reach ${host}. ${retry}` }
}

// --- Quick answer route logic ---

function activeFor(me: Me, project: string) {
  return belongs(me, project) && !get("project", project)?.archived
}

function localMessage(m: Message) {
  if (m.quest && get("quest", m.quest)?.project !== m.project) return false
  if (m.re?.project && m.re.project !== m.project) return false
  if (m.re?.quest && get("quest", m.re.quest)?.project !== m.project) return false
  const target = m.re?.message && get("message", m.re.message)
  return !target || target.project === m.project
}

function fallbackUrl(me: Me, key: string, project?: string): string {
  const allowed = (id: string) => (!project || project === id) && activeFor(me, id)
  if (key.startsWith("ask:") || key.startsWith("note:")) {
    const m = get("message", key.slice(key.indexOf(":") + 1))
    if (m && allowed(m.project) && localMessage(m) && view(me, "message", m)) return `/#w/${m.project}/chat/${m.id}`
    return "/"
  }
  if (key.includes(":question:")) return me.owner ? "/#inbox" : "/"
  if (key.startsWith("money:")) return me.owner ? "/#servers" : "/"
  const sep = key.indexOf(":")
  if (sep > 0) {
    const q = get("quest", key.slice(0, sep))
    if (q && allowed(q.project) && view(me, "quest", q)) return `/#w/${q.project}/quest/${q.id}`
  }
  return "/"
}

const mayDo = (me: Me, q: Quest, what: "model" | "again") => { const seen = view(me, "quest", q); return !!seen && can(seen, what) }

export type AnswerResult = { ok: true } | { ok: false; url: string }

/**
 * Executes a quick-answer button tap from a notification.
 * Verifies device ownership + that this waits for this person + open need with exact key; reads the answer only from openNeeds().
 * Only "model", "again" and "say" can run here — never go, push or stop.
 */
export function answer(me: Me, x: { endpoint: string; key: string; action: string }): AnswerResult {
  if (!x.endpoint || x.endpoint.length > 2_000) throw new Error("Notifications are not turned on for this device.")
  const id = sha(x.endpoint), d = pushDevices.get(id)
  if (!d || d.user !== me.id) throw new Error("Notifications are not turned on for this device.")
  if (d.session !== me.session) touchSession(me.session, id, me.id)
  const receipt = pushTold.get(toldKey(id, x.key))
  const project = receipt?.project
  const need = tellsOf(me, me.owner ? currentNeeds() : readNeeds(me)).find(n => n.key === x.key)
  if (!need) return { ok: false, url: fallbackUrl(me, x.key, project) }
  if (project && need.project !== project) return { ok: false, url: "/" }
  if (need.project && !activeFor(me, need.project)) return { ok: false, url: "/" }
  if (receipt?.models && receipt.models !== modelChoices(need)) return { ok: false, url: need.url }
  const chosen = buttonsFor(need).find((a, i) => actionId(need, a, i) === x.action)
  if (!chosen) return { ok: false, url: need.url }

  if (chosen.do === "model") {
    if (!need.quest || !chosen.text) return { ok: false, url: need.url }
    const q = get("quest", need.quest)
    if (!q || q.project !== need.project || !q.wants || !mayDo(me, q, "model")) return { ok: false, url: need.url }
    questOrders.quest({ id: q.id, what: "model", text: chosen.text }, me)
    return { ok: true }
  }
  if (chosen.do === "again") {
    if (!need.quest) return { ok: false, url: need.url }
    const q = get("quest", need.quest)
    if (!q || q.project !== need.project || q.state !== "stuck" || !mayDo(me, q, "again")) return { ok: false, url: need.url }
    questOrders.quest({ id: q.id, what: "again" }, me)
    return { ok: true }
  }
  if (chosen.do === "say") {
    if (!need.project || !chosen.text) return { ok: false, url: need.url }
    const p = get("project", need.project)
    if (!p || p.archived) return { ok: false, url: need.url }
    const question = need.message && get("message", need.message)
    if (!question || question.project !== p.id || question.from !== "god" || !question.asks ||
        question.multi || !Array.isArray(question.answers) || !question.answers.includes(chosen.text) ||
        !quickAnswers(question.answers, MAX_PUSH_ANSWER_LABEL).includes(chosen.text)) return { ok: false, url: need.url }
    const msgId = sha(`push-answer:${need.key}`).slice(0, 24)
    if (get("message", msgId)) return { ok: false, url: need.url }
    // The same target, right and settlement as a reply in the chat. Whatever changed since the alert opens the question instead.
    try {
      const { questChat } = question
      checkQuestChat(me, p.id, questChat)
      const re = resolveReply(me, { message: question.id }, p.id, questChat)
      const answer = acceptConversationReply(me, question, acceptProjectReply(me, p.id, question.id, chosen.text, msgId))
      wish(p, { id: msgId, ...answer, questChat, text: chosen.text, by: me.id, re })
    } catch (e) {
      console.error("A choice of a notification was not taken:", e instanceof Error ? e.message : e)
      return { ok: false, url: need.url }
    }
    return { ok: true }
  }
  return { ok: false, url: need.url }
}

// --- Calls: somebody names a member with @, or answers their message ---

const isOwnerUser = (uid: string) => uid === "owner" || get("user", uid)?.role === "owner"
const isOwnMessage = (me: Me, m: Message) => m.from === "you" && (m.by === me.id || (me.owner && (!m.by || isOwnerUser(m.by))))
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Members of a God called by @name in `text`. Longest name wins when one name starts another (Ann, Ann Lee). */
export function calledUsers(project: Pick<Project, "members">, text: string): Set<string> {
  const byName = new Map<string, { name: string; ids: string[] }>()
  for (const uid of project.members ?? []) {
    const name = get("user", uid)?.name?.trim()
    if (!name) continue
    const key = name.toLowerCase()
    const g = byName.get(key)
    if (g) g.ids.push(uid)
    else byName.set(key, { name, ids: [uid] })
  }
  const groups = [...byName.values()].sort((a, b) => b.name.length - a.name.length)
  const out = new Set<string>()
  let rest = text
  for (const g of groups) {
    if (!names(rest, g.name)) continue
    for (const uid of g.ids) out.add(uid)
    rest = rest.replace(new RegExp(`(^|[\\s(,:;])@${literal(g.name)}(?![\\p{L}\\p{N}_-])`, "giu"), "$1 ")
  }
  return out
}

const clip = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max)

/** Whose message these words of a person answer. */
function answers(m: Message, me?: Me) {
  if (m.from !== "you" || !m.re?.message || (m.re.project && m.re.project !== m.project)) return
  const target = get("message", m.re.message)
  if (target?.project !== m.project || !localMessage(target) || (me && !view(me, "message", target))) return
  return target.by
}

export function buildCalledPayload(me: Me, messageId: string): { payload: AlertPayload; urgency: Urgency } | undefined {
  if (me.owner) return
  const raw = get("message", messageId)
  if (!raw || raw.notice || !localMessage(raw) || raw.wake || raw.todo || raw.todos || raw.todoOnly || isOwnMessage(me, raw)) return
  const rawProject = get("project", raw.project)
  if (!rawProject || rawProject.archived || !belongs(me, rawProject.id)) return
  const m = view(me, "message", raw), p = view(me, "project", rawProject)
  if (!m || !p) return
  const answered = answers(raw, me) === me.id
  const rawUser = m.by ? get("user", m.by) : undefined
  const u = rawUser ? view(me, "user", rawUser) : undefined
  const title = m.from === "god" ? `${p.name} called you` : `${u?.name || "Somebody"} ${answered ? "answered" : "called"} you in ${p.name}`
  const questTitle = (n: number) => {
    const rawQ = all("quest").find(q => q.project === m.project && q.n === n)
    return rawQ ? view(me, "quest", rawQ)?.title : undefined
  }
  const rawBody = plain(m.text, { brackets: m.from === "god", questTitle, workspace: p.name })
  const body = clip(rawBody || citePreview(m.cites, 290), 300)
  const icon = projectIcon(p)
  return {
    payload: {
      title,
      body,
      tag: `call-${m.project}`,
      url: `/#w/${m.project}/chat/${m.id}`,
      badge: badgeOf(me),
      ...(icon && { icon }),
      kind: "called",
    },
    urgency: "high",
  }
}

// --- Store listener: only tracks live transitions (for opt-in owner live), calls, and real-time push_seen ---

const questStates = new Map<string, QuestState>()
const seenMessages = new Set<string>()
let liveLoop = false

function onQuest(q: Quest) {
  const prev = questStates.get(q.id)
  questStates.set(q.id, q.state)
  if (prev === q.state || q.state !== "delivered") return
  const p = get("project", q.project)
  if (!p || p.archived) return
  const now = nowFn()
  if (prev === undefined && now - (q.ended ?? q.at) > OLD_MESSAGE_MS) return
  const tag = `live-${q.id}`
  const payload = JSON.stringify({ ref: "live", id: q.id, project: q.project })
  for (const d of pushDevices.all()) {
    const me = live(d.session)
    // The owner hears of every quest, a member of what they wished themselves.
    if (!me || me.id !== d.user || (!me.owner && (q.by !== me.id || !view(me, "quest", q)))) continue
    const prefs = parsePrefs(d.prefs, me.owner)
    if (!prefs.live) continue
    putQueue(d.id, tag, payload, "live", now, 0)
  }
}

function onMessage(m: Message) {
  if (m.notice || m.wake || m.todo || m.todos || m.todoOnly || !localMessage(m)) return
  if (seenMessages.has(m.id)) return
  seenMessages.add(m.id)
  const now = nowFn()
  if (now - m.at > OLD_MESSAGE_MS) return
  const project = get("project", m.project)
  if (!project?.members?.length || project.archived) return
  const called = calledUsers(project, m.text)
  const answered = answers(m)
  if (answered) called.add(answered)
  if (!called.size) return
  const data = JSON.stringify({ ref: "called", id: m.id })
  for (const d of pushDevices.all()) {
    const me = live(d.session)
    // Only members get these. What needs the owner reaches them as an open need.
    if (!me || me.id !== d.user || me.owner || isOwnMessage(me, m)) continue
    if (!called.has(me.id) || !belongs(me, project.id)) continue
    const prefs = parsePrefs(d.prefs, false)
    if (!prefs.called) continue
    if (!view(me, "message", m)) continue
    const due = quietUntil(now, d.tz, prefs) ?? now
    putQueue(d.id, `call-${m.project}`, data, "called", due, 0)
  }
}

function queueWatch(ref: WatchRef, now: number) {
  const tag = watchTag(ref)
  for (const d of pushDevices.all()) {
    if (d.user !== ref.user || pushQueue.has(queueKey(d.id, tag)) || pushTold.has(toldKey(d.id, tag))) continue
    const me = live(d.session)
    if (!me || me.id !== d.user) continue
    const prefs = parsePrefs(d.prefs, me.owner)
    if (!prefs.live) continue
    // Preserve the ordinary delivery batch, including its retries and recipient checks.
    if (ref.what === "delivered" && (pushQueue.has(queueKey(d.id, "live-" + ref.quest)) ||
        pushTold.has(toldKey(d.id, "live:" + ref.quest)))) continue
    putQueue(d.id, tag, JSON.stringify(ref), "watch", quietUntil(now, d.tz, prefs) ?? now, 0)
  }
}

function onChange(c: Change) {
  rev++
  if ("gone" in c) {
    if (c.kind === "quest") questStates.delete(c.gone)
    else if (c.kind === "message") seenMessages.delete(c.gone)
  } else if (c.kind === "quest") onQuest(c.doc)
  else if (c.kind === "message") onMessage(c.doc)
  if (["quest", "task", "project", "user"].includes(c.kind)) observeWatches(nowFn(), queueWatch, c)
  if (["quest", "task", "message", "settings", "project", "user"].includes(c.kind)) {
    // Manual flushes supply their own clock. Still observe settlements between them.
    reconcileNeeds(pushDevices.all(), liveLoop ? nowFn() : undefined)
  }
}

// --- Delivery loop ---

const inFlight = new Set<string>()
const dropExact = (r: QueueRow) => {
  const k = queueKey(r.device, r.tag)
  const cur = pushQueue.get(k)
  if (cur && cur.device === r.device && cur.tag === r.tag && cur.payload === r.payload && cur.kind === r.kind && cur.due === r.due && cur.tries === r.tries) {
    pushQueue.del(k)
  }
}
const rescheduleExact = (r: QueueRow, due: number, tries: number) => {
  const k = queueKey(r.device, r.tag)
  const cur = pushQueue.get(k)
  if (cur && cur.device === r.device && cur.tag === r.tag && cur.payload === r.payload && cur.kind === r.kind && cur.due === r.due && cur.tries === r.tries) {
    pushQueue.set(k, { ...cur, due, tries })
  }
}

// Older model buttons carry a position. A changed list must not silently select a different model.
const modelChoices = (n: Need) => n.kind === "model" ? sha(JSON.stringify(n.answers)) : undefined

function recordTold(deviceId: string, now: number, tag: string, toldKeys: readonly string[], remindedKeys: readonly string[], liveIds: readonly string[], waiting: Need[]) {
  const sent = new Set(toldKeys)
  for (const n of waiting) {
    if (sent.has(n.key)) putTold(deviceId, n.key, now, 0, tag, { project: n.project, models: modelChoices(n) })
  }
  for (const k of remindedKeys) markReminded(now, tag, deviceId, k)
  for (const id of liveIds) {
    putTold(deviceId, `live:${id}`, now, now, "")
    delQueueTag(deviceId, `live-${id}`)
  }
}

function dropFailedNeedSend(deviceId: string, now: number, toldKeys: readonly string[], remindedKeys: readonly string[], liveIds: readonly string[]) {
  delQueueTag(deviceId, "needs")
  for (const k of toldKeys) putTold(deviceId, k, now, now, "")
  for (const k of remindedKeys) markReminded(now, "", deviceId, k)
  for (const id of liveIds) {
    putTold(deviceId, `live:${id}`, now, now, "")
    delQueueTag(deviceId, `live-${id}`)
  }
}

/** A skipped delivery (even an expired session) does not settle a member's question. */
function reconcileNeeds(devices: DeviceRow[], now?: number) {
  const needs = currentNeeds()
  const openSet = new Set(needs.map(n => n.key))
  const forPerson = new Set<string>()
  for (const d of devices) {
    if (forPerson.has(d.user)) continue
    const me = live(d.session) ?? { id: d.user, owner: isOwnerUser(d.user), session: d.session }
    if (me.owner || me.id !== d.user) continue
    const theirs = needsFor(me)
    forPerson.add(me.id)
    for (const n of theirs) openSet.add(n.key)
  }

  const usedByTold = new Set(pushTold.all().map(r => r.key))
  const seen = new Map<string, number>()
  for (const row of pushSeen.all()) {
    if (openSet.has(row.key)) seen.set(row.key, row.at)
    else if (!usedByTold.has(row.key)) pushSeen.del(row.key)
  }
  if (now !== undefined) {
    for (const key of openSet) {
      if (seen.has(key)) continue
      insertSeen(key, now)
      seen.set(key, now)
    }
  }
  return { needs, openSet, seen }
}

/** Evaluates openNeeds(), reminders, quiet hours, live quests, calls, close pushes and 30-day cleanup once at `now`. */
export async function flushOnce(now = nowFn(), sender: typeof send = send) {
  const keys = await loadKeys()
  const devices = pushDevices.all()
  observeWatches(now, queueWatch, "tick")
  const { needs, openSet, seen } = reconcileNeeds(devices, now)
  const revision = rev
  const subject = https ? origin : "mailto:ichor@example.com"

  // 2. Evaluate every device via pure decide().
  for (const device of devices) {
    const d = pushDevices.get(device.id)
    if (!d || d.user !== device.user) continue
    const flightKey = `dev:${d.id}`
    if (inFlight.has(flightKey)) continue
    const host = pushHost(d.endpoint)
    if (!host) continue
    const me = live(d.session)
    if (!me || me.id !== d.user) continue

    inFlight.add(flightKey)
    try {
      const prefs = parsePrefs(d.prefs, me.owner)
      // An earlier send may have yielded while access or the waiting work changed.
      const retry = pushQueue.get(queueKey(d.id, "needs"))
      const current = me.owner ? (revision === rev ? needs : currentNeeds()) : retry ? readNeeds(me) : needsFor(me)
      const waiting = current.filter(n => {
        const project = pushTold.get(toldKey(d.id, n.key))?.project
        return !project || project === n.project
      })
      const told: ToldRow[] = pushTold.all()
        .filter(r => r.device === d.id)
        .map(r => ({ key: r.key, told: r.told, reminded: r.reminded, tag: r.tag }))
      const day = localDate(now, d.tz)
      const closesToday = pushCloses.get(closeKey(d.id, day))?.n ?? 0

      // Gather queued live items for this device, re-reading fresh quest text from the store.
      const toldKeysSet = new Set(told.map(r => r.key))
      const lives: LiveItem[] = []
      const liveRows = pushQueue.all()
        .filter(r => r.device === d.id && r.kind === "live")
        .sort((a, b) => a.due - b.due)
      for (const lr of liveRows) {
        let ref: { id?: string; project?: string } | undefined
        try { ref = JSON.parse(lr.payload) } catch {}
        const q = ref?.id ? get("quest", ref.id) : undefined
        if (!q || lr.tag !== `live-${q.id}` || (ref?.project !== undefined && ref.project !== q.project)) {
          dropExact(lr)
          continue
        }
        const item = buildLiveItem(q, me)
        if (!item || !prefs.live || toldKeysSet.has(`live:${item.id}`)) {
          delQueueTag(d.id, lr.tag)
          continue
        }
        lives.push(item)
      }

      // Only the ordinary batch evaluates closes, against the full set of open keys.
      const eligible = tellsOf(me, waiting)
      const requests = eligible.filter(n => n.message && get("message", n.message)?.notice)
      const separate = new Set(requests.map(n => n.key))
      const requestTags = new Set(requests.map(n => needTag(n.key)))
      pushQueue.delWhere(r => r.device === d.id && r.kind === "needs" && r.tag.startsWith("need-") && !requestTags.has(r.tag))
      const input = {
        now,
        device: { id: d.id, owner: me.owner, endpoint: d.endpoint, tz: d.tz, v: d.v, prefs, visible: isVisible(d.id, now), closesToday },
        needs: eligible,
        badge: waiting.length,
        seen,
        told,
        lives,
        iconOf: iconOfProject,
        waitMs: effectiveWaitMs(),
      }
      const decision = decide({ ...input, separate })
      const plannedAt = rev
      const stillCurrent = () => {
        const session = live(d.session)
        return plannedAt === rev && pushDevices.get(d.id) === d && session?.id === me.id && session.owner === me.owner
      }
      for (const request of [undefined, ...requests]) {
        // A preceding network call can yield to settlement, sign-out or a settings change.
        if (!stillCurrent()) break
        const tag = request ? needTag(request.key) : "needs"
        const batch = request ? decide({
          ...input, needs: [request], lives: [], told: told.filter(r => r.key === request.key),
          device: { ...input.device, visible: isVisible(d.id, now) },
        }) : decision
        if (batch.markVisible) {
          delQueueTag(d.id, tag)
          recordTold(d.id, now, "", batch.markVisible.toldKeys, batch.markVisible.remindedKeys, batch.markVisible.liveIds, waiting)
          continue
        }
        if (!batch.send) {
          if (!request) delQueueTag(d.id, tag)
          continue
        }
        const backoff = pushQueue.get(queueKey(d.id, tag))
        if (backoff && backoff.due > now) continue
        const { payload, urgency, toldKeys, remindedKeys, liveIds } = batch.send
        const status = await sender(
          { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
          JSON.stringify(inWords(me, payload)),
          { keys, subject, tag: payload.tag, urgency },
        )
        if (pushDevices.get(d.id)?.user !== d.user) break
        if (status >= 200 && status < 300) {
          delQueueTag(d.id, tag)
          recordTold(d.id, now, payload.tag, toldKeys, remindedKeys, liveIds, waiting)
          continue
        }
        console.error("Push:", host, status)
        if (status === 404 || status === 410) {
          deleteDevice(d.id)
          break
        }
        const tries = backoff?.tries ?? 0
        const transient = status === 0 || status === 408 || status === 429 || status >= 500
        if (transient && tries < MAX_TRIES) {
          putQueue(d.id, tag, JSON.stringify({ keys: payload.keys ?? [] }), "needs", now + 30_000 * 2 ** tries, tries + 1)
        } else if (request) {
          // Stop retrying until settlement without inventing a delivery receipt.
          putQueue(d.id, tag, JSON.stringify({ keys: [request.key] }), "needs", Number.MAX_SAFE_INTEGER, tries)
        } else {
          dropFailedNeedSend(d.id, now, toldKeys, remindedKeys, liveIds)
        }
      }

      if (stillCurrent()) {
        for (const tag of decision.clearTags) clearTag(d.id, tag)
        if (decision.close) {
          const status = await sender(
            { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
            JSON.stringify(decision.close.payload),
            { keys, subject, tag: decision.close.tags[0]!, urgency: "normal" },
          )
          if (status >= 200 && status < 300) {
            for (const tag of decision.close.tags) clearTag(d.id, tag)
            incCloseCount(d.id, day)
          } else if (status === 404 || status === 410) {
            console.error("Push:", host, status)
            deleteDevice(d.id)
          } else {
            console.error("Push:", host, status)
            for (const tag of decision.close.tags) clearTag(d.id, tag)
          }
        }
      }
    } catch (e) {
      console.error("Push:", e instanceof Error ? e.message : "error")
    } finally {
      inFlight.delete(flightKey)
    }
  }

  // 3. Rebuild individual notifications from current, authorized documents.
  const individual = pushQueue.all()
    .filter(r => r.kind === "watch" || (r.kind === "called" && r.due <= now))
    .sort((a, b) => a.due - b.due)
  let remaining = 50
  for (const row of individual) {
    if (pushQueue.get(queueKey(row.device, row.tag)) !== row) continue
    const flightKey = `call:${row.device}:${row.tag}`
    if (inFlight.has(flightKey)) continue
    inFlight.add(flightKey)
    try {
      const d = pushDevices.get(row.device)
      const host = d ? pushHost(d.endpoint) : undefined
      if (!d || !host) { dropExact(row); continue }
      const me = live(d.session)
      if (!me || me.id !== d.user) { dropExact(row); continue }
      const prefs = parsePrefs(d.prefs, me.owner)
      let built: { payload: AlertPayload; urgency: Urgency } | undefined
      let receipt: string, projectId: string
      if (row.kind === "watch") {
        let ref: WatchRef
        try { ref = JSON.parse(row.payload) } catch { dropExact(row); continue }
        if (!prefs.live || !ref || watchTag(ref) !== row.tag ||
            (ref.what === "delivered" && (pushQueue.has(queueKey(d.id, "live-" + ref.quest)) ||
              pushTold.has(toldKey(d.id, "live:" + ref.quest))))) { dropExact(row); continue }
        const alert = watchAlert(me, ref, now, row.due > now)
        if (!alert) { dropExact(row); continue }
        if (alert === "pending") continue
        receipt = row.tag
        projectId = ref.project
        built = { payload: { ...alert, tag: row.tag, badge: badgeOf(me), kind: "live" }, urgency: "normal" }
      } else {
        if (me.owner || !prefs.called) { dropExact(row); continue }
        let data: { id?: string }
        try { data = JSON.parse(row.payload) } catch { dropExact(row); continue }
        const message = data?.id && get("message", data.id)
        const project = message && get("project", message.project)
        if (!message || !project || row.tag !== `call-${project.id}` ||
            (!calledUsers(project, message.text).has(me.id) && answers(message, me) !== me.id)) {
          dropExact(row)
          continue
        }
        receipt = `called:${message.id}`
        projectId = project.id
        built = buildCalledPayload(me, message.id)
      }
      if (!built || pushTold.has(toldKey(d.id, receipt))) { dropExact(row); continue }
      const until = quietUntil(now, d.tz, prefs)
      if (until !== undefined) { rescheduleExact(row, until, row.tries); continue }
      if (isVisible(d.id, now)) {
        if (row.kind === "watch") putTold(d.id, receipt, now, now, "", { project: projectId })
        dropExact(row)
        continue
      }
      if (remaining-- <= 0) break
      const status = await sender(
        { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
        JSON.stringify(inWords(me, built.payload)),
        { keys, subject, tag: built.payload.tag, urgency: built.urgency },
      )
      if (status >= 200 && status < 300) {
        if (pushDevices.get(d.id)?.user === d.user) putTold(d.id, receipt, now, now, "", { project: projectId })
        dropExact(row)
      } else if (status === 404 || status === 410) {
        console.error("Push:", host, status)
        deleteDevice(d.id)
      } else if (status === 0 || status === 408 || status === 429 || status >= 500) {
        console.error("Push:", host, status)
        if (row.tries < MAX_TRIES) rescheduleExact(row, now + 30_000 * 2 ** row.tries, row.tries + 1)
        else dropExact(row)
      } else {
        console.error("Push:", host, status)
        dropExact(row)
      }
    } catch (e) {
      console.error("Push:", e instanceof Error ? e.message : "error")
    } finally {
      inFlight.delete(flightKey)
    }
  }

  // 4. Clear settled rows older than 30 days.
  const cutoff = now - CLEANUP_MS
  for (const row of pushTold.all()) {
    if (Math.max(row.told, row.reminded) <= cutoff && !openSet.has(row.key)) pushTold.del(toldKey(row.device, row.key))
  }
  const stillTold = new Set(pushTold.all().map(r => r.key))
  for (const row of pushSeen.all()) {
    if (row.at <= cutoff && !openSet.has(row.key) && !stillTold.has(row.key)) pushSeen.del(row.key)
  }
  const oldDay = localDate(cutoff, "UTC")
  pushCloses.delWhere(r => r.day < oldDay)
}

// --- Startup & v1 -> v2 migration ---

/** Migrates any saved device row without v:2 to the new defaults while preserving from/to and quiet=true, and marks present needs as told. */
export function migrateDevices(now = nowFn()) {
  const needs = currentNeeds()
  for (const n of needs) insertSeen(n.key, now)
  for (const d of pushDevices.all()) {
    if (isV2Prefs(d.prefs)) continue
    const owner = live(d.session)?.owner ?? isOwnerUser(d.user)
    const migrated = parsePrefs(d.prefs, owner)
    updatePrefs(savePrefsJson(migrated), d.id)
    pushQueue.delWhere(r => r.device === d.id && r.kind !== "needs" && r.kind !== "live" && r.kind !== "called")
    if (owner) {
      for (const n of needs) insertToldIgnore(d.id, { key: n.key, told: now, reminded: now, tag: "", project: n.project })
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined
let unlisten: (() => void) | undefined
let flushing = false

/** Starts push after openStore: migrates v1 devices, records push_seen, snapshots quests/messages, listens, and runs the 1 s loop. */
export async function start(loop = true, clock: () => number = Date.now) {
  nowFn = clock
  liveLoop = loop
  await loadKeys()
  migrateDevices(nowFn())
  if (!unlisten) {
    memberNeeds.clear()
    questStates.clear()
    seenMessages.clear()
    for (const q of all("quest")) questStates.set(q.id, q.state)
    for (const m of all("message")) seenMessages.add(m.id)
    observeWatches(nowFn(), queueWatch, "start")
    unlisten = listen(onChange)
  }
  if (loop) {
    timer ??= setInterval(() => {
      if (flushing) return
      flushing = true
      void flushOnce().catch(e => console.error("Push:", e instanceof Error ? e.message : "error")).finally(() => { flushing = false })
    }, 1_000)
  }
}

export function stop() {
  liveLoop = false
  nowFn = Date.now
  if (timer) { clearInterval(timer); timer = undefined }
  if (unlisten) { unlisten(); unlisten = undefined }
}

// --- HTTP routes under /push/* ---

const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })
const asString = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : ""

async function readJson(r: Request): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > 16_384) throw new Error("That is too much.")
  const raw = await r.text()
  let x: unknown
  try { x = JSON.parse(raw) } catch { throw new Error("Send JSON.") }
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Send a JSON object.")
  if ("expected" in x && repeatedKeys(raw, x)) throw new Error("Send each preference only once.")
  return x as Record<string, unknown>
}

export async function route(r: Request, action: string, sameOrigin: boolean, stopping: boolean): Promise<Response> {
  const me = session(r)
  if (!me) return wrong(401, "Sign in first.")
  const allowed = me.owner || godsOf(me).length > 0
  if (action === "key" && (r.method === "GET" || r.method === "HEAD")) {
    if (!allowed) return wrong(403, "You belong to no God of this Ichor.")
    return Response.json({ key: (await loadKeys()).publicKey })
  }
  if (r.method !== "POST") return wrong(404, "Nothing here.")
  if (!sameOrigin) return wrong(403, "Wrong origin.")
  if (stopping) return wrong(503, "Ichor is restarting.")
  if (action !== "unsubscribe" && !allowed) return wrong(403, "You belong to no God of this Ichor.")
  if (tooMany(`push ${me.id}`, 120)) return wrong(429, "That was too much at once. Wait a moment.")
  const x = await readJson(r)
  const endpoint = asString(x.endpoint, 2_000)
  if (action === "status") {
    if (x.readOnly === true) {
      const d = endpoint ? pushDevices.get(sha(endpoint)) : undefined
      return Response.json(d && d.user === me.id && d.session === me.session && x.user === me.id && d.endpoint === endpoint && stillAllowed(me)
        ? { subscribed: true, prefs: parsePrefs(d.prefs, me.owner), revision: subscriptionRevision(d) } : { subscribed: false })
    }
    const key = (await loadKeys()).publicKey
    const defaults = defaultPrefs(me.owner)
    const d = endpoint ? pushDevices.get(sha(endpoint)) : undefined
    if (d && d.user === me.id) {
      if (d.session !== me.session) touchSession(me.session, d.id, me.id)
      const givenV = parseV(x.v)
      const v = givenV !== undefined ? givenV : d.v
      if (givenV !== undefined && givenV !== d.v) updateV(givenV, d.id, me.id)
      return Response.json({ key, subscribed: true, prefs: parsePrefs(d.prefs, me.owner), tz: d.tz, defaults, v })
    }
    return Response.json({ key, subscribed: false, prefs: defaults, defaults })
  }
  if (action === "subscribe") {
    const keys = x.keys && typeof x.keys === "object" && !Array.isArray(x.keys) ? x.keys as Record<string, unknown> : x
    const prefs = await subscribe(me, {
      endpoint,
      p256dh: asString(keys.p256dh, 256),
      auth: asString(keys.auth, 128),
      old: typeof x.old === "string" ? x.old : undefined,
      tz: typeof x.tz === "string" ? x.tz : undefined,
      prefs: x.prefs && typeof x.prefs === "object" && !Array.isArray(x.prefs) ? x.prefs as Record<string, unknown> : undefined,
      v: parseV(x.v),
    })
    return Response.json({ ok: true, prefs })
  }
  if (action === "unsubscribe") {
    unsubscribe(me, endpoint)
    return Response.json({ ok: true })
  }
  if (action === "prefs") {
    let patch: Record<string, unknown>
    if (x.prefs !== undefined) {
      if (!x.prefs || typeof x.prefs !== "object" || Array.isArray(x.prefs)) throw new Error("Send a JSON object.")
      patch = x.prefs as Record<string, unknown>
    } else {
      patch = {}
      for (const [k, v] of Object.entries(x)) {
        if (k === "endpoint" || k === "tz") continue
        patch[k] = v
      }
    }
    if (x.expected !== undefined) {
      const d = pushDevices.get(sha(endpoint))
      const expected = x.expected as Record<string, unknown>
      if (!d || d.endpoint !== endpoint || d.user !== me.id || d.session !== me.session || expected?.user !== me.id ||
        !stillAllowed(me) || typeof expected.expires !== "number" || !Number.isSafeInteger(expected.expires) ||
        expected.expires <= Date.now()) return wrong(409, "Check Notifications again before saving.")
      const current = parsePrefs(d.prefs, me.owner)
      if (expected.field === "quietHours") {
        if (Object.keys(x).length !== 3 || Object.keys(expected).length !== 4 || !quietPair(x.prefs) ||
          !current.quiet || expected.revision !== quietRevision(current, subscriptionRevision(d)))
          return wrong(409, "Check Notifications again before saving.")
        setPrefs(me, endpoint, patch)
        return Response.json({ ok: true, revision: subscriptionRevision(d) })
      }
      if (Object.keys(expected).length !== 3 || Object.keys(patch).length !== 1 ||
        JSON.stringify(current) !== expected.revision)
        return wrong(409, "Check Notifications again before saving.")
    }
    const prefs = setPrefs(me, endpoint, patch, typeof x.tz === "string" ? x.tz : undefined)
    return Response.json({ ok: true, prefs })
  }
  if (action === "test") {
    if (tooMany(`push.test ${me.id}`, 10)) return wrong(429, "That was too much at once. Wait a moment.")
    const res = await sendTest(me, endpoint)
    return res.ok ? Response.json({ ok: true }) : Response.json({ wrong: res.wrong, ...(res.gone ? { gone: true } : {}) }, { status: res.status })
  }
  if (action === "look") {
    if (typeof x.visible !== "boolean") throw new Error("That is a yes or a no.")
    look(me, endpoint, x.visible)
    return Response.json({ ok: true })
  }
  if (action === "answer") {
    const current = live(me.session)
    if (!current || current.trying || current.id !== me.id || current.owner !== me.owner) return wrong(403, "Sign in again.")
    if (Object.keys(x).some(k => !["endpoint", "key", "action"].includes(k))) return wrong(400, "Unexpected answer field.")
    if (tooMany(`push.answer ${me.id}`, 60)) return wrong(429, "That was too much at once. Wait a moment.")
    const key = asString(x.key, 300)
    const actStr = asString(x.action, 20)
    if (!endpoint || !key || !actStr) return wrong(400, "Missing endpoint, key or action.")
    const d = pushDevices.get(sha(endpoint))
    if (!d || d.user !== me.id) return wrong(403, "Notifications are not turned on for this device.")
    return Response.json(inWords(me, answer(me, { endpoint, key, action: actStr })))
  }
  return wrong(404, "Nothing here.")
}
