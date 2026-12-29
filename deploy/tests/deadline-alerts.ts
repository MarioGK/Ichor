import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { ETA_STEP_MS } from "../../src/eta.ts"
import { formatDeadline, resolveDeadline, type Deadline } from "../../src/quest-deadline.ts"
import type { QuestEta } from "../../src/status/shared.ts"
import type { Message, Quest, Task, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { startIchor, type SeedDoc } from "../page.ts"

const minute = 60_000
const at = Math.floor(Date.now() / minute) * minute - minute
const zone = "America/Sao_Paulo"
const users: User[] = ["owner", "manager", "member"].map(id => ({
  id, name: id, email: id + "@example.com", role: id === "owner" ? "owner" : "guest", at,
}))
const workspace = { ...project, members: ["manager", "member"], owners: ["manager"] }
function quest(n: number, title: string): Quest {
  return { id: "work-" + n, n, title, project: project.id, goal: title, at, state: "working", round: 1,
    events: [{ what: "posted", at }, { what: "planned", at }] }
}
function task(q: Quest): Task {
  return { id: q.id + "-task", quest: q.id, n: 1, title: q.title, brief: "Prepare", after: [], state: "waiting", tries: 0 }
}
const target: Quest = { ...quest(1, "Release"), priority: "high", behind: [2, 3] }
const quick: Quest = { ...quest(2, "Quick check"), state: "going", pushed: at }
const slow = quest(3, "Long migration")
const ready: Quest = { ...slow, state: "going", pushed: at }
const busy = quest(4, "Other work")
const other: Quest = { ...quest(1, "Separate release"), id: "other-work", project: "other", state: "paused",
  before: "working", why: "Keep this pause", wait: { key: "review", n: 1, at } }
const docs: SeedDoc[] = [
  ...users.map(doc => ({ kind: "user", doc })),
  { kind: "project", doc: workspace }, { kind: "project", doc: { ...project, id: "other", name: "Other" } },
  ...[target, quick, ready, busy, other].map(doc => ({ kind: "quest", doc })),
  ...[task(target), task(slow), { ...task(busy), state: "running", tries: 1,
    run: { started: at, server: "local", thread: "busy", link: "", model: "fixture" } }].map(doc => ({ kind: "task", doc })),
]
// A worker takes 30 minutes, review and release take two minutes each.
for (let n = 10; n < 20; n++) {
  const start = at - n * 60 * minute
  const begun = start + 2 * minute, done = begun + 30 * minute, pushed = done + 2 * minute, ended = pushed + 2 * minute
  const doc: Quest = { ...quest(n, "Example"), at: start, state: "delivered", pushed, ended, events: [
    { what: "posted", at: start }, { what: "planned", at: begun },
    { what: "begun", n: 1, server: "local", model: "fixture", at: begun },
    { what: "done", n: 1, server: "local", at: done },
    { what: "judge", n: 1, server: "local", model: "fixture", at: done },
    { what: "passed", n: 1, server: "local", model: "fixture", at: pushed },
    { what: "pushing", at: pushed }, { what: "delivered", at: ended },
  ] }
  docs.push({ kind: "quest", doc }, { kind: "task", doc: { ...task(doc), state: "done", tries: 1,
    run: { started: begun, ended: done, thread: doc.id, server: "local", model: "fixture", link: "" } } })
}

const app = await startIchor({ docs, env: { ICHOR_PUSH_URL: "http://127.0.0.1:1" },
  sessions: users.map(({ id, email }) => ({ token: id, user: id, email })) })
const draft = { id: "draft", by: "owner", ownerContext: true, version: 1, updated: at,
  projects: [project.id], turns: [{ text: "Keep this private plan" }] }
const hour = new Date().getUTCHours()
const clock = (offset: number) => String((hour + offset + 24) % 24).padStart(2, "0") + ":00"
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const devices = [false, true].map(quiet => {
  const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/fixture-" + quiet
  return {
    id: hash(endpoint), user: "owner", session: hash("owner"), endpoint, auth: "", p256dh: "", tz: "UTC", at, v: 2,
    prefs: JSON.stringify({ v: 3, needs: quiet, live: quiet, called: quiet, quiet, from: clock(-1), to: clock(2) }),
  }
}).sort((a, b) => a.id.localeCompare(b.id))
async function preferences() {
  for (const device of devices) {
    const res = await fetch(app.url + "/push/status", {
      method: "POST", headers: { origin: app.url, cookie: "ichor=owner", "content-type": "application/json" },
      body: JSON.stringify({ endpoint: device.endpoint }),
    })
    assert.equal(res.status, 200)
    const status = await res.json() as { subscribed: boolean; prefs: object; tz: string }
    assert.equal(status.subscribed, true)
    assert.equal(status.tz, device.tz)
    assert.deepEqual({ v: 3, ...status.prefs }, JSON.parse(device.prefs))
    console.log("Device", status.tz, status.prefs)
  }
}
const sockets: WebSocket[] = []
const readers: any[][] = []
function disconnect() {
  for (const socket of sockets.splice(0)) socket.close()
}
async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(30)) {
    const value = await read()
    if (value !== undefined) return value
  }
  assert.fail(label)
}
async function connect(user: string) {
  const ws = new WebSocket(app.url.replace(/^http/, "ws") + "/live?since=",
    { headers: { cookie: "ichor=" + user, origin: app.url } } as never)
  sockets.push(ws)
  const frames: any[] = []
  ws.onmessage = e => frames.push(JSON.parse(String(e.data)))
  const hello = await until("hello " + user, () => frames.find(m => m.hello !== undefined))
  assert.ok(hello.docs.quest.some((q: Quest) => q.id === target.id))
  if (user !== "owner") readers.push(frames)
  let serial = 0
  async function save(expectedRev: number, deadline: Deadline | null) {
    const ack = "save" + ++serial
    ws.send(JSON.stringify({ order: "quest.deadline", id: target.id, expectedRev, deadline, ack }))
    const reply = await until("deadline reply", () => frames.find(m => m.ack === ack))
    console.log(user, expectedRev, deadline, reply.wrong ?? "accepted")
    assert.equal(!!reply.wrong, user !== "owner", reply.wrong)
  }
  return { hello, frames, save }
}

type Alert = { rev: number; episode: number; late: boolean; forecastAt?: number; dependencyN?: number }
const stored = () => app.ts.get<Quest & { deadlineAlert?: Alert }>("quest", target.id)!
const warnings = () => app.ts.docs<Message>("message").filter(m => m.notice?.kind === "warning")
async function forecast(label: string, matches: (eta: QuestEta) => boolean) {
  return until(label, async () => {
    const res = await fetch(app.url + "/api/quest/" + target.id, { headers: { authorization: "Bearer " + app.key } })
    assert.equal(res.status, 200)
    const { eta } = await res.json() as { eta: QuestEta }
    if (!matches(eta)) return
    console.log(label, new Date().toISOString(), eta.text, eta.middle, "ms")
    return eta
  })
}
function count(label: string, expected: number) {
  const messages = warnings()
  console.log(label, messages.length, messages.map(m => m.id))
  assert.equal(messages.length, expected)
  return messages
}
function privacy() {
  for (const frames of readers) {
    const json = JSON.stringify(frames)
    assert.doesNotMatch(json, /"deadline(?:Rev|Alert)?"|America\/Sao_Paulo|"kind":"warning"/)
    for (const m of warnings()) assert.ok(!json.includes(m.id))
  }
  console.log("Unauthorized initial and live views checked", readers.length)
}
type QueuedWatch = { device: string; tag: string; payload: string; kind: string; due: number; tries: number }
function assertQueuedDeadline(episode: number, deadlineAt: number) {
  assert.deepEqual(app.ts.privateRows("push_told"), [], "push_told")
  const queue = app.ts.privateRows<QueuedWatch>("push_queue")
  const enabled = devices.find(d => JSON.parse(d.prefs).live)!
  const disabled = devices.find(d => !JSON.parse(d.prefs).live)!
  assert.equal(queue.length, 1, "push_queue")
  const row = queue[0]!
  assert.equal(row.device, enabled.id)
  assert.notEqual(row.device, disabled.id)
  assert.equal(row.kind, "watch")
  assert.equal(row.tries, 0)
  assert.match(row.tag, /^watch-[0-9a-f]{24}$/)
  assert.ok(row.due > Date.now() && row.due - Date.now() <= 3 * 3_600_000, "quiet hours defer the deadline watch push")
  assert.equal(new Date(row.due).getUTCMinutes(), 0)
  assert.deepEqual(JSON.parse(row.payload), {
    user: "owner", project: target.project, quest: target.id,
    generation: JSON.stringify(["deadline", "owner", target.id, 1]),
    what: "deadline", deadlineAt, episode,
  })
  assert.doesNotMatch(row.payload, /Release|Prepare|America\/Sao_Paulo/)
  console.log("Deadline watch push queued once for the enabled quiet-hours device, episode", episode)
}
function unchanged(queued?: { episode: number; deadlineAt: number }) {
  assert.deepEqual(app.ts.privateRows("planning"), [draft])
  assert.deepEqual(app.ts.privateRows("push_devices").sort((a, b) => String(a.id).localeCompare(String(b.id))), devices)
  if (queued) assertQueuedDeadline(queued.episode, queued.deadlineAt)
  else {
    assert.deepEqual(app.ts.privateRows("push_queue"), [], "push_queue")
    assert.deepEqual(app.ts.privateRows("push_told"), [], "push_told")
  }
  assert.deepEqual(app.ts.get("quest", other.id), other)
  assert.deepEqual(app.ts.get("task", task(target).id), task(target))
  const q = stored()
  for (const k of ["events", "priority", "state", "round", "questions", "wants"] as const) assert.deepEqual(q[k], target[k], k)
  console.log("Preserved draft, history, priority, paused Q1 and device preferences", devices.map(d => d.prefs))
}

async function checkWarning(episode: number, eta: QuestEta, deadline: Deadline, dependency?: number) {
  await until("Missing deadline warning for slip " + episode, () => warnings().length >= episode ? true : undefined)
  const alert = await until("persisted late forecast", () => {
    const a = stored().deadlineAlert
    return a?.late && a.episode === episode && a.forecastAt !== undefined ? a : undefined
  })
  const messages = count("slip " + episode, episode)
  const m = messages.sort((a, b) => a.at - b.at)[episode - 1]!
  assert.equal(m.project, target.project)
  assert.equal(m.notice?.quest, target.id)
  assert.equal(m.ownerOnly, true)
  assert.equal(m.from, "god")
  assert.ok(!m.asks && !m.question)
  assert.equal(alert.rev, 1)
  assert.equal(alert.dependencyN, dependency)
  const forecastAt = Math.floor(m.at / ETA_STEP_MS) * ETA_STEP_MS + eta.middle
  console.log(m.id, new Date(m.at).toISOString(), new Date(forecastAt).toISOString(), m.text)
  assert.ok(forecastAt > deadline.at)
  assert.ok(m.text.includes(formatDeadline({ at: forecastAt, zone })))
  assert.ok(m.text.includes(formatDeadline(deadline)))
  if (dependency) assert.match(m.text, /Quest #?3\b/)
  else assert.doesNotMatch(m.text, /delayed by|because|dependency|Quest #?[234]\b|Long migration/i)
  assert.doesNotMatch(m.text, /Quest #?2\b|Quick check|Separate release/)
  return m
}
async function phase(label: string, late: boolean, known: boolean) {
  const state = await until(label, () => {
    const a = stored().deadlineAlert
    return a?.late === late && (a.forecastAt !== undefined) === known ? a : undefined
  })
  console.log(label, state)
  assert.equal(state.episode, 1)
  if (!known) assert.equal(state.dependencyN, undefined)
}
try {
  app.ts.seedPrivate("planning", draft.id, draft)
  for (const d of devices) app.ts.seedPrivate("push_devices", d.id, d)
  await app.restart() // Hydrate both devices and the draft before saving a target.
  await preferences()
  const owner = await connect("owner")
  const manager = await connect("manager"), member = await connect("member")
  const initial = await forecast("on time", e => e.known && !e.atMostOnly)
  const date = Math.ceil((Date.now() + initial.middle) / minute) * minute + 8 * minute
  const local = formatDeadline({ at: date, zone }).split(", ")[1]!.slice(0, 16)
  const deadline = resolveDeadline(local, zone, Date.now())
  if (typeof deadline === "string") assert.fail(deadline)
  assert.equal(deadline.at, date)
  await manager.save(0, deadline)
  await owner.save(0, deadline)
  await member.save(1, null)
  await until("saved deadline", () => stored().deadlineRev === 1 ? true : undefined)
  assert.deepEqual(stored().deadline, deadline)
  // Allow the initial on-time observation without requiring new fields on the baseline.
  await forecast("saved on time", e => e.known && !e.atMostOnly && Date.now() + e.middle <= date)
  await Bun.sleep(300)
  count("initial", 0)
  const late = (e: QuestEta) => e.known && !e.atMostOnly && Date.now() + e.middle > date + minute
  app.ts.seed("quest", slow)
  const firstEta = await forecast("parallel slip", late)
  assert.match(firstEta.text, /waiting for Quest 3/)
  const first = await checkWarning(1, firstEta, deadline, 3)
  await until("owner received warning", () => owner.frames.find(f => f.doc?.id === first.id))
  for (let i = 0; i < 3; i++) app.ts.seed("quest", { ...slow, title: slow.title + i })
  await Bun.sleep(300)
  privacy()
  disconnect()
  const back = await connect("owner")
  assert.ok(back.hello.docs.message.some((m: Message) => m.id === first.id))
  await connect("member")
  assert.deepEqual(count("updates and reconnect", 1), [first])
  privacy()
  disconnect()
  await app.restart()
  const after = await connect("owner")
  await connect("manager")
  await connect("member")
  await forecast("restart", late)
  assert.deepEqual(count("restart", 1), [first])
  unchanged({ episode: 1, deadlineAt: deadline.at })
  app.ts.seed("quest", { ...slow, state: "paused", before: "working" })
  await forecast("unavailable", e => !e.known)
  await phase("unknown keeps episode", true, false)
  app.ts.seed("quest", slow)
  await forecast("still late", late)
  await phase("same slip", true, true)
  assert.deepEqual(count("after uncertainty", 1), [first])
  app.ts.seed("quest", ready)
  await forecast("recovery", e => e.known && !e.atMostOnly && Date.now() + e.middle <= date)
  await phase("rearmed", false, true)
  // Keep the busy worker’s elapsed time on one ETA step across the read and warning.
  const remaining = ETA_STEP_MS - Date.now() % ETA_STEP_MS
  if (remaining < 1500) await Bun.sleep(remaining + 10)
  const wait = { n: 1, key: "place", cause: "room" as const, at }
  app.ts.seed("quest", { ...stored(), behind: [], wait })
  const queued = await forecast("queue slip", late)
  assert.equal(queued.waitsFor, undefined)
  assert.ok(queued.middle > initial.middle + 8 * minute)
  const second = await checkWarning(2, queued, deadline)
  assert.notEqual(first.id, second.id)
  await Bun.sleep(1100) // Include a push scheduler tick with both devices registered.
  await preferences()
  assert.deepEqual(stored().wait, wait)
  privacy()
  await after.save(1, null)
  await until("persisted null clear", () => {
    const raw = app.ts.rawCollection("quests").get(target.id)
    return raw?.deadlineRev === 2 && raw.deadline === null ? true : undefined
  })
  disconnect()
  await app.restart()
  const cleared = await connect("owner")
  const q = cleared.hello.docs.quest.find((q: Quest) => q.id === target.id)
  assert.equal(q.deadline, null)
  assert.equal(q.deadlineRev, 2)
  assert.equal(q.deadlineAlert, undefined)
  await connect("member")
  privacy()
  unchanged()
  assert.deepEqual(count("cleared and restarted", 2).sort((a, b) => a.at - b.at), [first, second])
} finally {
  disconnect()
  await app.close()
}
