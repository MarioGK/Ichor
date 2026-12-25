/** Web Push devices, preferences, quiet hours, visibility and the delivery queue. Everything stays in auth.db. */
import { db, https, live, origin, session, sha, tooMany, type Me } from "./auth.ts"
import { lastTextEndsWithQuestion, plain } from "./blocks.ts"
import * as rooms from "./rooms.ts"
import { needsYou, say } from "./status.ts"
import { all, get, listen } from "./store.ts"
import type { Change, Message, Project, Quest, QuestState, Room } from "./types.ts"
import { makeVapid, pushHost, send, validKeys, type Urgency, type VapidKeys } from "./webpush.ts"

export type PushKind = "waits" | "stuck" | "delivered" | "asks" | "called"
export type QueueKind = PushKind | "test"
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
export type PushPayload = { title: string; body: string; tag: string; url: string; badge: number; icon?: string; kind?: QueueKind; test?: true }
export type QueueData = { ref: "quest"; id: string; state: QuestState } | { ref: "message"; id: string } | { ref: "test" }

const MAX_DEVICES = 20
const MAX_TRIES = 6
const DEBOUNCE_MS = 2_000
const LOOK_MS = 90_000
const OLD_MESSAGE_MS = 10 * 60_000
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

// --- Tables in auth.db: never in shared documents, the page's documents, /api/state or logs ---

db.run("CREATE TABLE IF NOT EXISTS push_keys (id TEXT PRIMARY KEY, public TEXT NOT NULL, private TEXT NOT NULL, at INTEGER NOT NULL)")
db.run(`CREATE TABLE IF NOT EXISTS push_devices (
  id TEXT PRIMARY KEY, user TEXT NOT NULL, session TEXT NOT NULL,
  endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  tz TEXT NOT NULL, prefs TEXT NOT NULL, at INTEGER NOT NULL
)`)
db.run(`CREATE TABLE IF NOT EXISTS push_queue (
  device TEXT NOT NULL, tag TEXT NOT NULL, payload TEXT NOT NULL,
  kind TEXT NOT NULL, due INTEGER NOT NULL, tries INTEGER NOT NULL,
  PRIMARY KEY (device, tag)
)`)

type KeyRow = { public: string; private: string }
type DeviceRow = { id: string; user: string; session: string; endpoint: string; p256dh: string; auth: string; tz: string; prefs: string; at: number }
type QueueRow = { device: string; tag: string; payload: string; kind: string; due: number; tries: number }

const qKey = db.query<KeyRow, []>("SELECT public, private FROM push_keys WHERE id = 'vapid'")
const qSaveKey = db.query("INSERT OR IGNORE INTO push_keys VALUES ('vapid', ?, ?, ?)")
const qDevice = db.query<DeviceRow, [string]>("SELECT * FROM push_devices WHERE id = ?")
const qAllDevices = db.query<DeviceRow, []>("SELECT * FROM push_devices")
const qUserDevices = db.query<{ id: string }, [string]>("SELECT id FROM push_devices WHERE user = ? ORDER BY at ASC")
const qSessionDevices = db.query<{ id: string }, [string]>("SELECT id FROM push_devices WHERE session = ?")
const qSaveDevice = db.query(`INSERT INTO push_devices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET user = excluded.user, session = excluded.session, endpoint = excluded.endpoint,
  p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz, prefs = excluded.prefs, at = excluded.at`)
const qTouchSession = db.query("UPDATE push_devices SET session = ? WHERE id = ? AND user = ?")
const qDelDevice = db.query("DELETE FROM push_devices WHERE id = ?")
const qDelDeviceQueue = db.query("DELETE FROM push_queue WHERE device = ?")
const qPutQueue = db.query(`INSERT INTO push_queue VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (device, tag) DO UPDATE SET payload = excluded.payload, kind = excluded.kind, due = excluded.due, tries = 0`)
const qDue = db.query<QueueRow, [number]>("SELECT * FROM push_queue WHERE due <= ? ORDER BY due ASC LIMIT 50")
const qDropExact = db.query("DELETE FROM push_queue WHERE device = ? AND tag = ? AND payload = ? AND kind = ? AND due = ? AND tries = ?")
const qRescheduleExact = db.query("UPDATE push_queue SET due = ?, tries = ? WHERE device = ? AND tag = ? AND payload = ? AND kind = ? AND due = ? AND tries = ?")
const qUpdatePendingDue = db.query("UPDATE push_queue SET due = ? WHERE device = ? AND kind != 'test' AND tries = 0")

let cachedKeys: Promise<VapidKeys> | undefined
export function loadKeys(): Promise<VapidKeys> {
  return (cachedKeys ??= (async () => {
    const row = qKey.get()
    if (row) return { publicKey: row.public, privateKey: JSON.parse(row.private) as JsonWebKey }
    const made = await makeVapid()
    qSaveKey.run(made.publicKey, JSON.stringify(made.privateKey), Date.now())
    const kept = qKey.get()
    return kept ? { publicKey: kept.public, privateKey: JSON.parse(kept.private) as JsonWebKey } : made
  })())
}

// --- Preferences and quiet hours ---

export const defaultPrefs = (owner: boolean): PushPrefs => ({
  waits: owner, stuck: owner, delivered: true, asks: true, called: true,
  quiet: false, from: "22:00", to: "07:00",
})

export function validZone(tz: unknown): string {
  if (typeof tz !== "string" || !tz || tz.length > 80) return "UTC"
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz } catch { return "UTC" }
}

function parsePrefs(raw: string, owner: boolean): PushPrefs {
  const base = defaultPrefs(owner)
  try {
    const x = JSON.parse(raw) as Partial<PushPrefs>
    for (const k of ["waits", "stuck", "delivered", "asks", "called", "quiet"] as const)
      if (typeof x[k] === "boolean") base[k] = x[k]
    if (typeof x.from === "string" && HHMM.test(x.from)) base.from = x.from
    if (typeof x.to === "string" && HHMM.test(x.to)) base.to = x.to
  } catch {}
  return base
}

function mergePrefs(base: PushPrefs, patch: Record<string, unknown>): PushPrefs {
  const next = { ...base }
  for (const k of ["waits", "stuck", "delivered", "asks", "called", "quiet"] as const) {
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

function localTime(ms: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(ms)
  const n = (t: string) => Number(parts.find(p => p.type === t)?.value ?? 0)
  return { min: (n("hour") % 24) * 60 + n("minute"), sec: n("second") }
}

const inQuiet = (cur: number, from: number, to: number) => from < to ? cur >= from && cur < to : cur >= from || cur < to

/** When quiet hours end for this device, or undefined when it is not quiet right now. */
export function quietUntil(now: number, tz: string, p: Pick<PushPrefs, "quiet" | "from" | "to">): number | undefined {
  if (!p.quiet) return
  const from = minsOf(p.from), to = minsOf(p.to)
  if (from === undefined || to === undefined || from === to) return
  const zone = validZone(tz)
  const { min: cur, sec } = localTime(now, zone)
  if (!inQuiet(cur, from, to)) return
  const deltaMin = cur < to ? to - cur : 1440 - cur + to
  let target = now + deltaMin * 60_000 - sec * 1_000
  // Refine once for DST transitions.
  const check = localTime(target, zone)
  let diff = to - check.min
  if (diff > 720) diff -= 1440
  if (diff < -720) diff += 1440
  if (diff !== 0) target += diff * 60_000
  if (target <= now) target = now + 60_000
  for (let i = 0; i < 4 && inQuiet(localTime(target, zone).min, from, to); i++) target += 15 * 60_000
  return target
}

// --- Visibility: no notification while the page is open and visible on that device ---

const wsSeen = new Map<unknown, Set<string>>()
const wsSession = new Map<unknown, string>()
const httpSeen = new Map<string, number>()

export function isVisible(deviceId: string, now = Date.now()): boolean {
  if ((httpSeen.get(deviceId) ?? 0) > now) return true
  for (const set of wsSeen.values()) if (set.has(deviceId)) return true
  return false
}

export function look(me: Me, endpoint: string, visible: boolean, socket?: unknown) {
  if (!endpoint || endpoint.length > 2_000) return
  const id = sha(endpoint)
  const d = qDevice.get(id)
  if (!d || d.user !== me.id) return
  if (d.session !== me.session) qTouchSession.run(me.session, id, me.id)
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
    httpSeen.set(id, Date.now() + LOOK_MS)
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
  qDelDeviceQueue.run(id)
  qDelDevice.run(id)
  httpSeen.delete(id)
  for (const set of wsSeen.values()) set.delete(id)
}

/** Deletes all push devices and queued notifications bound to a session (explicit sign-out). */
export function forgetSession(session: string) {
  for (const d of qSessionDevices.all(session)) deleteDevice(d.id)
}

export async function subscribe(
  me: Me,
  x: { endpoint: string; p256dh: string; auth: string; old?: string; tz?: string; prefs?: Record<string, unknown> },
): Promise<PushPrefs> {
  if (!pushHost(x.endpoint)) throw new Error("Ichor does not know the push service of this browser.")
  const keys = await validKeys(x.p256dh, x.auth)
  if (!keys) throw new Error("The push keys of this browser could not be read.")
  const id = sha(x.endpoint)
  const old = qDevice.get(id)
  let base = old && old.user === me.id ? parsePrefs(old.prefs, me.owner) : defaultPrefs(me.owner)
  let tz = old && old.user === me.id ? old.tz : "UTC"
  if (old && old.user !== me.id) deleteDevice(id)
  if (x.old && x.old !== x.endpoint && x.old.length <= 2_000) {
    const prevId = sha(x.old), prev = qDevice.get(prevId)
    if (prev && prev.user === me.id) {
      if (!old || old.user !== me.id) { base = parsePrefs(prev.prefs, me.owner); tz = prev.tz }
      deleteDevice(prevId)
    }
  }
  const prefs = x.prefs ? mergePrefs(base, x.prefs) : base
  if (x.tz !== undefined) tz = validZone(x.tz)
  // Keep at most 20 devices for each user; drop the oldest.
  const mine = qUserDevices.all(me.id).filter(d => d.id !== id)
  while (mine.length >= MAX_DEVICES) deleteDevice(mine.shift()!.id)
  qSaveDevice.run(id, me.id, me.session, x.endpoint, keys.p256dh, keys.auth, tz, JSON.stringify(prefs), Date.now())
  return prefs
}

export function unsubscribe(me: Me, endpoint: string) {
  if (!endpoint || endpoint.length > 2_000) return
  const id = sha(endpoint), d = qDevice.get(id)
  if (d && d.user === me.id) deleteDevice(id)
}

export function setPrefs(me: Me, endpoint: string, patch: Record<string, unknown>, tz?: string): PushPrefs {
  if (!endpoint || endpoint.length > 2_000) throw new Error("Notifications are not turned on for this device.")
  const id = sha(endpoint), d = qDevice.get(id)
  if (!d || d.user !== me.id) throw new Error("Notifications are not turned on for this device.")
  const prefs = mergePrefs(parsePrefs(d.prefs, me.owner), patch)
  const zone = tz !== undefined ? validZone(tz) : d.tz
  qSaveDevice.run(d.id, d.user, me.session, d.endpoint, d.p256dh, d.auth, zone, JSON.stringify(prefs), d.at)
  const now = Date.now()
  qUpdatePendingDue.run(quietUntil(now, zone, prefs) ?? now + DEBOUNCE_MS, d.id)
  return prefs
}

export async function sendTest(me: Me, endpoint: string): Promise<{ ok: true } | { ok: false; status: number; wrong: string; gone?: true }> {
  if (!endpoint || endpoint.length > 2_000) throw new Error("Notifications are not turned on for this device.")
  const id = sha(endpoint), d = qDevice.get(id)
  if (!d || d.user !== me.id) throw new Error("Notifications are not turned on for this device.")
  const host = pushHost(d.endpoint)
  if (!host) throw new Error("Ichor does not know the push service of this browser.")
  if (d.session !== me.session) qTouchSession.run(me.session, id, me.id)
  const built = buildPayload(me, "test", { ref: "test" })!
  const keys = await loadKeys()
  const subject = https ? origin : "mailto:ichor@example.com"
  const status = await send(
    { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
    JSON.stringify(built.payload),
    { keys, subject, tag: built.payload.tag, urgency: built.urgency },
  )
  if (status >= 200 && status < 300) return { ok: true }
  console.error("Push:", host, status)
  if (status === 404 || status === 410) {
    deleteDevice(d.id)
    return { ok: false, status: 410, gone: true, wrong: "This browser's subscription expired. Turn notifications on again." }
  }
  return { ok: false, status: 502, wrong: status ? `The push service answered ${status}.` : "The push service did not answer." }
}

// --- Who gets what ---

const isOwnerUser = (uid: string) => uid === "owner" || get("user", uid)?.role === "owner"
const isMember = (me: Me, room: Room) => me.owner ? room.members.some(u => u === me.id || isOwnerUser(u)) : room.members.includes(me.id)
const isCalled = (me: Me, called: Set<string>) => me.owner ? [...called].some(u => u === me.id || isOwnerUser(u)) : called.has(me.id)
const isOwnMessage = (me: Me, m: Message) => m.from === "you" && (m.by === me.id || (me.owner && (!m.by || isOwnerUser(m.by))))

/** True when a God message asks the person something. Falls back to a trailing "?" for older threads without `asks`. */
export function isAsk(m: Message): boolean {
  if (m.from !== "god") return false
  if (typeof m.asks === "boolean") return m.asks
  if (m.quest) return false
  return lastTextEndsWithQuestion(m.text, true)
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Room members called by @name in `text`. Longest name wins when one name starts another (Ann, Ann Lee). */
export function calledUsers(room: Room, text: string): Set<string> {
  const byName = new Map<string, { name: string; ids: string[] }>()
  for (const uid of room.members) {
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
    if (!rooms.names(rest, g.name)) continue
    for (const uid of g.ids) out.add(uid)
    rest = rest.replace(new RegExp(`(^|[\\s(,:;])@${literal(g.name)}(?![\\p{L}\\p{N}_-])`, "giu"), "$1 ")
  }
  return out
}

const clip = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max)
const RASTER_ICON = new Set(["image/png", "image/jpeg", "image/webp"])
function projectIcon(p?: Project): string | undefined {
  const show = p?.logo?.show
  if (!show) return
  const pick = RASTER_ICON.has(show.type) ? show : p.logo?.icon
  if (!pick || !RASTER_ICON.has(pick.type)) return
  return `/logo/${p.id}/${pick.id}`
}
const badgeOf = (me: Me) => me.owner
  ? all("quest").filter(q => !get("project", q.project)?.archived && needsYou(q)).length
  : 0

export function buildPayload(me: Me, kind: QueueKind, data: QueueData): { payload: PushPayload; urgency: Urgency } | undefined {
  if (kind === "test" || data.ref === "test") {
    return {
      payload: {
        title: "Notifications work",
        body: "This is how Ichor tells you when something needs you.",
        tag: "test",
        url: "/#settings",
        badge: badgeOf(me),
        kind: "test",
        test: true,
      },
      urgency: "high",
    }
  }
  if (data.ref === "quest") {
    const raw = get("quest", data.id)
    if (!raw || get("project", raw.project)?.archived) return
    if (kind !== "delivered" && raw.state !== data.state) return
    const q = rooms.view(me, "quest", raw)
    if (!q) return
    const isDelivered = kind === "delivered" || raw.state === "delivered"
    if (!isDelivered && raw.state !== "asking" && raw.state !== "push?" && raw.state !== "stuck") return
    if (!isDelivered && raw.state === "stuck" && (raw.help?.state === "looking" || raw.help?.state === "waiting")) return
    const proj = get("project", raw.project)
    const qTasks = me.owner ? all("task").filter(t => t.quest === raw.id) : []
    const titleOf = me.owner
      ? (n: number) => all("quest").find(o => o.project === raw.project && o.n === n)?.title
      : undefined
    const base = me.owner ? raw : q
    const forSay = isDelivered && base.state !== "delivered" ? { ...base, state: "delivered" as const } : base
    const s = say(forSay, qTasks, {
      guest: !me.owner,
      ask: proj?.push === "ask",
      live: !!proj?.live,
      archived: !!proj?.archived,
      title: titleOf,
    })
    const title = `Quest ${q.n}: ${q.title}`
    const body = clip(
      isDelivered
        ? (q.built?.trim() ? q.built : s.now)
        : `${s.now} ${s.you}`,
      300,
    )
    const url = me.owner ? `/#w/${q.project}/board/${q.id}` : `/#r/${q.room}/board/${q.id}`
    const icon = projectIcon(proj ? (me.owner ? proj : rooms.view(me, "project", proj)) : undefined)
    return { payload: { title, body, tag: `quest-${q.id}`, url, badge: badgeOf(me), ...(icon && { icon }), kind }, urgency: kind === "delivered" ? "normal" : "high" }
  }
  const raw = get("message", data.id)
  if (!raw || raw.wake || isOwnMessage(me, raw)) return
  if (raw.room) {
    const rawRoom = get("room", raw.room)
    if (!rawRoom || rawRoom.archived || !isMember(me, rawRoom)) return
  } else if (!me.owner || get("project", raw.project)?.archived) return
  const m = rooms.view(me, "message", raw)
  if (!m) return
  const rawProject = m.project ? get("project", m.project) : undefined
  const p = rawProject ? rooms.view(me, "project", rawProject) : undefined
  const rawRoom = m.room ? get("room", m.room) : undefined
  const r = rawRoom ? rooms.view(me, "room", rawRoom) : undefined
  let title: string, tag: string
  if (kind === "called") {
    const rawUser = m.by ? get("user", m.by) : undefined
    const u = rawUser ? rooms.view(me, "user", rawUser) : undefined
    const sender = m.from === "god" ? (p?.name || "Ichor") : (u?.name || "Somebody")
    title = r ? `${sender} called you in ${r.name}` : `${sender} called you`
    tag = `call-${m.room}`
  } else {
    const who = p?.name || "Ichor"
    title = r ? `${who} asks in ${r.name}` : `${who} asks`
    tag = `chat-${m.room ?? m.project}`
  }
  const url = m.room ? `/#r/${m.room}` : `/#w/${m.project}/chat/${m.id}`
  const questTitle = (n: number) => {
    if (!m.project) return undefined
    const rawQ = all("quest").find(q => q.project === m.project && q.n === n)
    const visible = rawQ ? rooms.view(me, "quest", rawQ) : undefined
    return visible?.title
  }
  const body = clip(plain(m.text, { brackets: m.from === "god", questTitle, workspace: p?.name }), 300)
  const icon = projectIcon(p)
  return { payload: { title, body, tag, url, badge: badgeOf(me), ...(icon && { icon }), kind }, urgency: "high" }
}

// --- Store listener ---

const questStates = new Map<string, QuestState>()
const questHelpStates = new Map<string, NonNullable<Quest["help"]>["state"] | undefined>()
const seenMessages = new Set<string>()

function enqueue(d: DeviceRow, tag: string, data: QueueData, kind: PushKind, prefs: PushPrefs, now = Date.now()) {
  const due = quietUntil(now, d.tz, prefs) ?? now + DEBOUNCE_MS
  qPutQueue.run(d.id, tag, JSON.stringify(data), kind, due, 0)
}

function onQuest(q: Quest) {
  const prev = questStates.get(q.id)
  const prevHelp = questHelpStates.get(q.id)
  questStates.set(q.id, q.state)
  questHelpStates.set(q.id, q.help?.state)
  const helpAsked = q.state === "stuck" && q.help?.state === "asked" && prevHelp !== "asked"
  if ((prev === q.state && !helpAsked) || get("project", q.project)?.archived) return
  // Ignore old quests that arrive on a reconnect to TerraScale without a prior state.
  if (prev === undefined && Date.now() - (q.ended ?? q.at) > OLD_MESSAGE_MS) return
  if (q.state === "stuck" && (q.help?.state === "looking" || q.help?.state === "waiting")) return
  if (q.state === "stuck" && q.help?.state === "asked" && get("message", `fix-${q.id}-${q.help.n}`)) return
  const kind: PushKind | undefined =
    q.state === "asking" || q.state === "push?" ? "waits"
      : q.state === "stuck" ? "stuck"
        : q.state === "delivered" ? "delivered"
          : undefined
  if (!kind) return
  const tag = `quest-${q.id}`, data: QueueData = { ref: "quest", id: q.id, state: q.state }
  for (const d of qAllDevices.all()) {
    const me = live(d.session)
    if (!me || me.id !== d.user) continue
    const prefs = parsePrefs(d.prefs, me.owner)
    if (!prefs[kind]) continue
    if (!me.owner && !rooms.view(me, "quest", q)) continue
    enqueue(d, tag, data, kind, prefs)
  }
}

function onMessage(m: Message) {
  if (m.wake) return
  if (seenMessages.has(m.id)) return
  seenMessages.add(m.id)
  if (Date.now() - m.at > OLD_MESSAGE_MS) return
  const asks = isAsk(m)
  const room = m.room ? get("room", m.room) : undefined
  if (m.room ? room?.archived : get("project", m.project)?.archived) return
  const called = room ? calledUsers(room, m.text) : undefined
  if (!asks && (!called || !called.size)) return
  const data: QueueData = { ref: "message", id: m.id }
  const isFixAsk = !m.room && !!m.quest && m.id.startsWith("fix-") && asks
  for (const d of qAllDevices.all()) {
    const me = live(d.session)
    if (!me || me.id !== d.user || isOwnMessage(me, m)) continue
    const prefs = parsePrefs(d.prefs, me.owner)
    if (m.room) {
      if (!room || !isMember(me, room)) continue
      if (!me.owner && !rooms.view(me, "message", m)) continue
      // One notification per message per device; called goes before asks.
      if (called && isCalled(me, called) && prefs.called) enqueue(d, `call-${m.room}`, data, "called", prefs)
      else if (asks && prefs.asks) enqueue(d, `chat-${m.room}`, data, "asks", prefs)
    } else if (me.owner && isFixAsk && (prefs.asks || prefs.stuck)) {
      // Share the quest tag so asking about a stuck quest always yields one notification, never two.
      enqueue(d, `quest-${m.quest}`, data, prefs.asks ? "asks" : "stuck", prefs)
    } else if (me.owner && asks && prefs.asks) {
      enqueue(d, `chat-${m.project}`, data, "asks", prefs)
    }
  }
}

function onChange(c: Change) {
  if ("gone" in c) {
    if (c.kind === "quest") { questStates.delete(c.gone); questHelpStates.delete(c.gone) }
    else if (c.kind === "message") seenMessages.delete(c.gone)
    return
  }
  if (c.kind === "quest") onQuest(c.doc)
  else if (c.kind === "message") onMessage(c.doc)
}

// --- Delivery loop ---

const inFlight = new Set<string>()
const dropExact = (r: QueueRow) => qDropExact.run(r.device, r.tag, r.payload, r.kind, r.due, r.tries)
const rescheduleExact = (r: QueueRow, due: number, tries: number) => qRescheduleExact.run(due, tries, r.device, r.tag, r.payload, r.kind, r.due, r.tries)

/** Processes all due queued notifications once. Exported for tests. */
export async function flushOnce(now = Date.now(), sender: typeof send = send) {
  const rows = qDue.all(now)
  if (!rows.length) return
  const keys = await loadKeys()
  const subject = https ? origin : "mailto:ichor@example.com"
  for (const row of rows) {
    const key = `${row.device} ${row.tag}`
    if (inFlight.has(key)) continue
    inFlight.add(key)
    try {
      const d = qDevice.get(row.device)
      const host = d ? pushHost(d.endpoint) : undefined
      if (!d || !host) { dropExact(row); continue }
      const me = live(d.session)
      if (!me || me.id !== d.user) { dropExact(row); continue }
      let data: QueueData
      try { data = JSON.parse(row.payload) as QueueData } catch { dropExact(row); continue }
      const prefs = parsePrefs(d.prefs, me.owner)
      if (row.kind !== "test") {
        if (!prefs[row.kind as PushKind]) { dropExact(row); continue }
        const until = quietUntil(now, d.tz, prefs)
        if (until !== undefined) { rescheduleExact(row, until, row.tries); continue }
        if (isVisible(d.id, now)) { dropExact(row); continue }
      }
      const built = buildPayload(me, row.kind as QueueKind, data)
      if (!built) { dropExact(row); continue }
      const status = await sender(
        { endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth },
        JSON.stringify(built.payload),
        { keys, subject, tag: built.payload.tag, urgency: built.urgency },
      )
      if (status >= 200 && status < 300) {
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
      inFlight.delete(key)
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined
let unlisten: (() => void) | undefined
let flushing = false

/** Starts push after openStore: snapshots existing quests and messages, listens, and runs the 1 s loop. */
export async function start(loop = true) {
  await loadKeys()
  if (!unlisten) {
    questStates.clear()
    questHelpStates.clear()
    seenMessages.clear()
    for (const q of all("quest")) {
      questStates.set(q.id, q.state)
      questHelpStates.set(q.id, q.help?.state)
    }
    for (const m of all("message")) seenMessages.add(m.id)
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
  if (timer) { clearInterval(timer); timer = undefined }
  if (unlisten) { unlisten(); unlisten = undefined }
}

// --- HTTP routes under /push/* ---

const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })
const asString = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : ""

async function readJson(r: Request): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > 16_384) throw new Error("That is too much.")
  const x = await r.json().catch(() => { throw new Error("Send JSON.") })
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Send a JSON object.")
  return x as Record<string, unknown>
}

export async function route(r: Request, action: string, sameOrigin: boolean, stopping: boolean): Promise<Response> {
  const me = session(r)
  if (!me) return wrong(401, "Sign in first.")
  const allowedRoom = me.owner || rooms.roomsOf(me.id).length > 0
  if (action === "key" && (r.method === "GET" || r.method === "HEAD")) {
    if (!allowedRoom) return wrong(403, "You are in no room of this Ichor.")
    return Response.json({ key: (await loadKeys()).publicKey })
  }
  if (r.method !== "POST") return wrong(404, "Nothing here.")
  if (!sameOrigin) return wrong(403, "Wrong origin.")
  if (stopping) return wrong(503, "Ichor is restarting.")
  if (action !== "unsubscribe" && !allowedRoom) return wrong(403, "You are in no room of this Ichor.")
  if (tooMany(`push ${me.id}`, 120)) return wrong(429, "That was too much at once. Wait a moment.")
  const x = await readJson(r)
  const endpoint = asString(x.endpoint, 2_000)
  if (action === "status") {
    const key = (await loadKeys()).publicKey
    const defaults = defaultPrefs(me.owner)
    const d = endpoint ? qDevice.get(sha(endpoint)) : undefined
    if (d && d.user === me.id) {
      if (d.session !== me.session) qTouchSession.run(me.session, d.id, me.id)
      return Response.json({ key, subscribed: true, prefs: parsePrefs(d.prefs, me.owner), tz: d.tz, defaults })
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
    })
    return Response.json({ ok: true, prefs })
  }
  if (action === "unsubscribe") {
    unsubscribe(me, endpoint)
    return Response.json({ ok: true })
  }
  if (action === "prefs") {
    const patch = x.prefs && typeof x.prefs === "object" && !Array.isArray(x.prefs) ? x.prefs as Record<string, unknown> : x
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
  return wrong(404, "Nothing here.")
}
