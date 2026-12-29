/** Two pages merge real socket frames, including field removals. Restart against the same fake TerraScale. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"
import { CHAT_PAGE } from "../../src/chat-history.ts"

const home = mkdtempSync("/tmp/ichor-project-live-"), ts = fakeTs()
const port = freePort(), origin = `http://127.0.0.1:${port}`
const pages = new Set<WebSocket>()
const launch = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`, stdout: "ignore", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: origin, ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", ICHOR_DEV: "1", ...ts.env },
})
let app: ReturnType<typeof launch> | undefined
async function restart() {
  for (const ws of pages) ws.close()
  pages.clear()
  if (app) { app.kill(); await app.exited }
  app = launch()
  await started(origin + "/health", app.exited)
}
async function until(check: () => unknown, why: string) {
  for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(8)) if (check()) return
  throw new Error(why)
}

async function page(user = "sam", since = "") {
  const socket = new WebSocket(origin.replace("http:", "ws:") + "/live?since=" + encodeURIComponent(since),
    { headers: { cookie: "ichor=" + user, origin } } as never)
  pages.add(socket)
  const docs = new Map<string, any>(), frames: any[] = []
  const read = (kind: string, id: string) => docs.get(kind + " " + id)
  let hello: any
  socket.onmessage = e => {
    const m = JSON.parse(String(e.data))
    frames.push(structuredClone(m))
    if (m.docs) {
      hello = m
      for (const [k, list] of Object.entries(m.docs as Record<string, any[]>)) for (const d of list) docs.set(k + " " + d.id, d)
    } else if (m.kind) {
      if (m.doc) docs.set(m.kind + " " + m.doc.id, m.doc)
      else if (m.gone) docs.delete(m.kind + " " + m.gone)
      else if (m.set) {
        const doc = read(m.kind, m.id)
        Object.assign(doc, m.set)
        for (const k of m.drop ?? []) delete doc[k]
      }
    }
  }
  await until(() => hello, "No hello for " + user)
  let seq = 0
  async function request(order: string, fields: object) {
    const ack = String(++seq)
    socket.send(JSON.stringify({ order, ack, ...fields }))
    await until(() => frames.some(m => m.ack === ack), order)
    return frames.find(m => m.ack === ack).wrong
  }
  async function order(name: string, fields: object) {
    assert.equal(await request(name, fields), undefined, name)
  }
  async function refused(name: string, fields: object) {
    assert(await request(name, fields), name + " was accepted")
  }
  return { read, docs, frames, hello, order, refused, close: () => socket.close() }
}
type Page = Awaited<ReturnType<typeof page>>
const at = Date.now() - 10000
const ask = { id: "decision", n: 1, who: "leader", server: "PRIVATE-server", thread: "PRIVATE-thread", at,
  parts: [{ text: "Approve release?", choices: ["Release", "Wait"], recommended: "Wait", multi: true }],
  kind: "asked", state: "open", about: "live", ownerAction: "PRIVATE-action" }
const quest = { id: "launch", project: "bay", n: 1, title: "Launch", goal: "Deliver", state: "push?", round: 1, at,
  questions: [ask, { ...ask, id: "key", about: "keys", parts: [{ text: "API key?", choices: ["PRIVATE-key"] }] },
    { ...ask, id: "closed", state: "answered", answer: "PRIVATE-answer" }] }
const god = { project: "bay", from: "god", asks: true, text: "Ready?", at }
const protectedEmail = "future@example.invalid"
const pending = ["waiting@example.invalid", protectedEmail]
function memberOnly(project: object) {
  for (const key of ["projectOwner", "owners", "expected", "expectedOwners", "peopleRev"]) assert(!(key in project), key)
}
function check(p: Page, owns: boolean) {
  const project = p.read("project", "bay"), q = p.read("quest", "launch")
  assert.equal(p.hello.me.role, "member")
  assert.equal(project.projectOwner, owns || undefined)
  assert.deepEqual(project.owners, owns ? ["sam"] : undefined)
  assert.deepEqual(project.expected, owns ? pending.slice(0, 1) : undefined)
  assert.deepEqual(project.expectedOwners, undefined)
  assert.equal(project.peopleRev, undefined)
  if (!owns) memberOnly(project)
  assert.equal(q.may.includes("push"), owns)
  assert.equal(q.may.includes("first"), owns)
  assert.equal(!!p.read("message", "card"), owns)
  assert.equal(p.read("message", "direct").to, "sam")
  memberOnly(p.read("project", "lake"))
  assert.equal(p.read("quest", "other").questions, undefined)
  assert.doesNotMatch(JSON.stringify([...p.docs.values()]), /PRIVATE-|owner@example|pat@example|10\.1\.2\.3/)
  if (!owns) {
    assert.equal(q.questions, undefined)
    assert.doesNotMatch(JSON.stringify([...p.docs.values()]), /waiting@example|Approve release|projectAnswerTo/)
    return
  }
  assert.deepEqual(q.questions.map((x: any) => x.id), ["decision", "key"])
  assert.deepEqual(q.questions[0].parts, ask.parts)
  assert.equal(q.questions[1].secret, true)
  assert.deepEqual(q.questions[1].parts[0].choices, [])
  assert(p.read("message", "old")?.asks)
}
try {
  for (const id of ["owner", "sam", "pat", "lee"]) {
    const email = id + "@example.invalid"
    ts.seed("user", { id, name: id, role: id === "owner" ? "owner" : "guest", email, at })
    ts.seedSession({ token: id, user: id, email })
  }
  const models = { god: "test", leader: "test", party: "test", judge: "test", helper: "test" }
  for (const id of ["bay", "lake", "PRIVATE-workspace"]) ts.seed("project", {
    id, name: id, url: "https://example.invalid/" + id, branch: "main", rule: "any", servers: [], push: "ask", models,
    routing: "PRIVATE-routing", members: id === "lake" ? ["sam", "pat", "lee"] : id === "bay" ? ["sam", "pat"] : [],
    expected: [id === "bay" ? "waiting@example.invalid" : "PRIVATE-invite@example.invalid"],
  })
  ts.seed("quest", quest)
  ts.seed("quest", { ...quest, id: "other", n: 2, project: "lake", questions: [{ ...ask, id: "PRIVATE-other" }] })
  ts.seed("message", { ...god, id: "old" })
  ts.seed("message", { ...god, id: "card", quest: quest.id, question: ask.id, text: "PRIVATE-raw" })
  for (let i = 1; i <= CHAT_PAGE; i++) ts.seed("message", { id: "row" + i, project: "bay", from: "god", text: "History", at: at + i })
  ts.seed("message", { ...god, id: "direct", to: "sam", at: at + 500 })
  ts.seed("message", { ...god, id: "private", text: "PRIVATE-note", ownerOnly: true, at: at + 501 })
  await restart()
  const admin = await page("owner"), first = await page(), second = await page(), peer = await page("pat")
  const both = [first, second]
  for (const p of both) { check(p, false); assert(!p.read("message", "old")) }
  const lee = await page("lee")
  assert(!lee.read("project", "bay"))
  assert.equal(admin.read("user", "lee").email, "lee@example.invalid")
  const invite = { project: "bay", email: "lee@example.invalid", role: "owner", peopleRev: 0 }
  await peer.refused("people.add", invite)
  await admin.order("people.add", invite)
  await until(() => lee.read("quest", "launch")?.may.includes("push"), "Verified Owner did not get release rights")
  assert.deepEqual(lee.read("project", "bay").owners, ["lee"])
  memberOnly(lee.read("project", "lake"))
  const future = { ...invite, email: protectedEmail, peopleRev: 1 }
  await lee.refused("people.add", future)
  await admin.refused("people.add", { ...future, peopleRev: 0 })
  await admin.order("people.add", { ...future, email: protectedEmail.toUpperCase() })
  await until(() => admin.read("project", "bay").expectedOwners?.includes(protectedEmail), "Pending Owner missing")
  assert.deepEqual(admin.read("project", "bay").expected, pending)
  assert.deepEqual(admin.read("project", "bay").expectedOwners, [protectedEmail])
  assert.deepEqual(lee.read("project", "bay").expected, pending.slice(0, 1))
  assert.equal(lee.read("project", "bay").expectedOwners, undefined)
  assert.equal(lee.read("project", "bay").peopleRev, undefined)
  assert.equal(lee.read("user", "lee").email, invite.email)
  assert.equal(lee.read("user", "sam").email, "")
  assert.equal(first.read("user", "lee").email, "")
  const cancel = { project: "bay", email: protectedEmail }
  await lee.refused("people.unadd", cancel)
  await lee.refused("people.add", cancel)
  await lee.refused("people.role", { project: "bay", user: "pat", role: "owner", peopleRev: 2 })
  await lee.refused("people.remove", { project: "lake", user: "pat" })
  await admin.order("people.remove", { project: "bay", user: "lee" })
  await until(() => !lee.read("project", "bay") && !lee.read("quest", "launch"), "Removed Owner retained Bay")
  await lee.refused("people.add", { project: "bay", email: "later@example.invalid" })
  assert.equal(admin.read("project", "bay").peopleRev, 3)
  const role = (role: string) => admin.order("people.role", { project: "bay", user: "sam", role, peopleRev: admin.read("project", "bay").peopleRev ?? 0 })
  await role("owner")
  for (const p of both) {
    await until(() => p.read("message", "card") && p.read("message", "old") && p.read("quest", "launch")?.questions, "Missing pending questions")
    check(p, true)
  }
  const promoted = await page("sam", first.hello.mark)
  assert(!promoted.hello.more)
  check(promoted, true)
  const cross = await page("pat", first.hello.mark)
  assert(!cross.hello.more)
  ts.seed("message", { ...god, id: "new", text: "Ship from 10.1.2.3?", at: Date.now() })
  for (const p of both) await until(() => p.read("message", "new")?.asks, "New God question missing")
  const delta = await page("sam", promoted.hello.mark)
  assert(delta.hello.more && delta.read("message", "new")?.asks)
  delta.close()
  const reply = "a".repeat(24)
  await first.order("say", { id: reply, project: "bay", text: "Ship", re: { message: "new" } })
  for (const p of both) await until(() => p.read("message", reply)?.projectAnswerTo === "new", "Missing accepted target")
  await role("member")
  for (const p of both) {
    await until(() => !p.read("message", "card") && !p.read("message", reply)?.projectAnswerTo && !p.read("quest", "launch").questions, "Stale owner messages")
    check(p, false)
    assert(!p.read("message", "old"))
    for (const key of ["projectOwner", "owners", "expected"]) {
      assert(p.frames.some(m => m.kind === "project" && m.id === "bay" && m.drop?.includes(key)), key)
    }
  }
  await second.refused("people.unadd", { project: "bay", email: pending[0] })
  const demoted = await page("sam", promoted.hello.mark)
  assert(!demoted.hello.more)
  check(demoted, false)
  assert(!(await page("sam", first.hello.mark)).hello.more, "Old Member mark survived an intervening grant")
  await role("owner")
  await admin.order("people.remove", { project: "bay", user: "sam" })
  for (const p of both) {
    await until(() => !p.read("message", "direct") && ![...p.docs.values()].some(d => d.project === "bay"), "Removed history remains")
    assert(!p.read("project", "bay") && ![...p.docs.values()].some(d => d.project === "bay"))
    assert(p.read("project", "lake"))
  }
  const removed = await page("sam", promoted.hello.mark)
  assert(!removed.hello.more && !removed.read("project", "bay"))
  await admin.order("people.add", { project: "bay", email: "sam@example.invalid", role: "member", peopleRev: admin.read("project", "bay").peopleRev })
  for (const p of both) {
    await until(() => p.read("message", "direct") && p.read("quest", "launch"), "Reinvitation missing")
    check(p, false)
  }
  await role("owner")
  const before = await page()
  check(before, true)
  await until(() => ts.get<{ peopleRev: number }>("project", "bay")?.peopleRev === admin.read("project", "bay").peopleRev, "People not saved")
  await restart()
  const lost = await page("lee", lee.hello.mark)
  assert(!lost.hello.more && !lost.read("project", "bay"))
  memberOnly(lost.read("project", "lake"))
  // With the same rights a mark outlives a restart: what the page has, and what it missed, is still an Owner's view.
  const after = await page("sam", before.hello.mark)
  assert(after.hello.more)
  for (const [key, doc] of before.docs) if (!after.docs.has(key)) after.docs.set(key, doc)
  for (const x of after.hello.gone ?? []) after.docs.delete(x.kind + " " + x.id)
  check(after, true)
  const anew = await page("sam")
  assert(!anew.hello.more)
  check(anew, true)
  assert.equal(after.read("message", reply).projectAnswerTo, "new")
  ts.seed("quest", { ...quest, questions: [] })
  await until(() => !after.read("message", "card"), "Closed question still in chat")
  assert(!after.read("quest", "launch").questions)
  assert(!(await page("sam", after.hello.mark)).hello.more)
  const closed = await page("sam")
  const restoredAdmin = await page("owner")
  await restoredAdmin.order("people.unadd", cancel)
  await until(() => !restoredAdmin.read("project", "bay").expectedOwners?.length, "Cancelled Owner invitation remains")
  assert.deepEqual(after.read("project", "bay").expected, ["waiting@example.invalid"])
  const refreshed = await page("sam", closed.hello.mark)
  assert(!refreshed.hello.more)
  assert.deepEqual(refreshed.read("project", "bay").expected, ["waiting@example.invalid"])
  assert.equal(refreshed.read("project", "bay").expectedOwners, undefined)
  for (const p of [...both, peer, promoted, after, lee, lost]) assert.doesNotMatch(JSON.stringify(p.frames), /PRIVATE-|owner@example|future@example|expectedOwners|peopleRev|10\.1\.2\.3/)
  assert.doesNotMatch(JSON.stringify(peer.frames), /waiting@example|future@example|expectedOwners|Approve release|projectAnswerTo|projectOwner/)
  console.log("Two pages refreshed ownership, questions and release rights across role changes, reconnects and restart.")
} finally {
  for (const ws of pages) ws.close()
  if (app) { app.kill(); await app.exited }
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
