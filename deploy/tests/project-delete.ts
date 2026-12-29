/** Deleting an archived project: who may, what stops it, what is hidden, retries, putting back and a restart. Fixtures only. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Run, Task } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-project-delete-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, { ICHOR_HOME: home, HOME: home, ICHOR_TEST: "1", TS_KEY: "", ICHOR_OWNER: "owner@example.invalid" })
delete process.env.TS_KEY_FILE

const { all, get, kinds, remove, save } = { ...await import("../../src/store.ts"), ...await import("../../src/schema.ts") }
const { privateTable } = await import("../../src/private-store.ts")
const { live, sha } = await import("../../src/auth.ts")
const { allOrders } = await import("../../src/orders.ts")
const shared = await import("../../src/shared.ts")
const { search } = await import("../../src/search.ts")
const { resolveQuest } = await import("../../src/quest-ref.ts")
const { belongs, godsOf } = await import("../../src/access.ts")
const orders = await allOrders()

const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
const signIn = (id: string) => {
  const email = `${id}@example.invalid`, hash = sha(id)
  save("user", { id, name: id, email, role: id === "owner" ? "owner" : "guest", at: 1 })
  sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 3_600_000 })
  return live(hash)!
}
const owner = signIn("owner"), guest = signIn("guest")
const models = { god: "", leader: "", party: "", judge: "", helper: "" }
const project = (id: string, name: string, more: Partial<Project> = {}) =>
  save("project", { id, name, url: `https://github.com/made/${id}`, branch: "main", rule: "any", servers: [], push: "ask", models, ...more })
const old = project("old", "Old lighthouse", { archived: 5, members: ["guest"], owners: ["guest"] })
project("other", "Harbor", { members: ["guest"] })
const quest = (id: string, p: string, n: number, more: Partial<Quest> = {}) =>
  save("quest", { id, project: p, n, title: `Zebra ${id}`, goal: "", round: 1, state: "stopped", at: n, ...more } as Quest)
const q = quest("q-old", "old", 7, { state: "paused" })
quest("q-other", "other", 7)
const task = save("task", { id: "t-old", quest: q.id, n: 1, title: "Zebra task", brief: "", role: "builder", state: "waiting", tries: 0 } as unknown as Task)
save("message", { id: "m-old", project: "old", from: "you", by: "owner", text: "Zebra words", at: 1 })
save("message", { id: "m-other", project: "other", from: "you", by: "owner", text: "Zebra elsewhere", at: 1 })
save("media", { id: "f-old", project: "old", name: "zebra.png", type: "image/png", size: 1, by: "owner", at: 1 })
save("server", { id: "gamma", ssh: "me@gamma", on: true })

const call = async (x: object, me = owner): Promise<any> => JSON.parse(((await orders["project.delete"]({ ticket: "c1", ...x }, me)) as any).projectTrash.output)
const look = (id = "old") => call({ what: "look", id })
const refuses = async (x: object, words: RegExp, me = owner) => {
  await assert.rejects(() => call(x, me), words)
  assert(!(await call({ what: "list" })).some((t: { id: string }) => t.id === "old"), "a refusal changes nothing")
}
const stored = () => JSON.stringify(kinds.map(k => all(k)))
const before = stored()

// Who and what.
const seen = await look()
assert.deepEqual([seen.quests, seen.unfinishedCount, seen.messages, seen.people, seen.blockers], [1, 1, 1, 1, []])
const good = { what: "delete", id: "old", name: "Old lighthouse", version: seen.version }
await refuses(good, /Only the owner/, guest)
await refuses(good, /Only the owner/, { ...owner, trying: true })
await refuses(good, /Only the owner/, { ...owner, session: "gone" })
await refuses({ ...good, name: "old lighthouse" }, /name does not match/)
await refuses({ ...good, version: "0".repeat(32) }, /changed since/)
await refuses({ ...good, id: "nowhere" }, /no such workspace/)
await refuses({ ...good, id: "other", name: "Harbor" }, /not archived/)
await assert.rejects(() => look("other"), /not archived/)
await assert.rejects(() => call({ ...good, extra: 1 }))
assert.equal(stored(), before)
console.log("ok  only the signed-in owner, the exact name, an archived project and the version that was looked at")

// Races: each change after the look makes the answer stale.
const changes: [string, () => void, () => void][] = [
  ["brought back", () => save("project", { ...old, archived: undefined }), () => save("project", old)],
  ["renamed", () => save("project", { ...old, name: "Lighthouse" }), () => save("project", old)],
  ["a quest changed", () => save("quest", { ...q, title: "Changed" }), () => save("quest", q)],
  ["a message came", () => save("message", { id: "late", project: "old", from: "god", text: "Late", at: 2 }), () => remove("message", "late")],
]
for (const [what, change, undo] of changes) {
  const version = (await look()).version
  change()
  await refuses({ ...good, version }, /changed since|not archived|name does not match/)
  undo()
  console.log(`ok  refused after it was looked at: ${what}`)
}

// Work, releases and rented servers.
const run = (thread: string): Run => ({ server: "gamma", thread, link: "", model: "m", started: 1 })
const stops: [string, () => void, () => void, RegExp][] = [
  ["God at work", () => save("project", { ...old, god: run("g") }), () => save("project", old), /still at work/],
  ["Leader at work", () => save("quest", { ...q, leader: run("l") }), () => save("quest", q), /still at work/],
  ["Seraph at work", () => save("quest", { ...q, review: { checks: [{ run: run("s") }] } } as Quest), () => save("quest", q), /still at work/],
  ["unconfirmed Angel launch", () => save("quest", { ...q, review: { checks: [{ launch: 1 }] } } as Quest), () => save("quest", q), /waiting for a worker/],
  ["short check at work", () => save("quest", { ...q, short: { by: run("s") } } as Quest), () => save("quest", q), /still at work/],
  ["builder at work", () => save("task", { ...task, state: "running", run: run("b") }), () => save("task", task), /still at work/],
  ["routine at work", () => save("routine", { id: "r", project: "old", kind: "tidy", state: "running", at: 1, run: run("r") } as never), () => remove("routine", "r"), /still at work/],
  ["release under way", () => save("quest", { ...q, state: "going" }), () => save("quest", q), /release/],
  ["release stuck half way", () => save("quest", { ...q, state: "stuck", before: "pushing" }), () => save("quest", q), /release/],
  ["take-back under way", () => save("quest", { ...q, state: "delivered", undo: { state: "taking", at: 1 } } as Quest), () => save("quest", q), /release/],
  ["rented server", () => save("server", { id: "hired", ssh: "me@hired", on: true, rented: { instance: "i", state: "asleep", made: 1, project: "old" } }), () => remove("server", "hired"), /rented server/],
]
for (const [what, change, undo, words] of stops) {
  change()
  const now = await look()
  assert.equal(now.blockers.length, 1, what)
  await refuses({ ...good, version: now.version }, words)
  undo()
  console.log(`ok  refused: ${what}`)
}

// An open page of the owner, and one of a member.
const page: any[] = [], theirs: any[] = []
const joined = shared.connect(owner, t => page.push(JSON.parse(t)), () => {}, "")
const joinedToo = shared.connect(guest, t => theirs.push(JSON.parse(t)), () => {}, "")
const mark = joined.mark()
page.length = theirs.length = 0
const kept = stored(), fresh = { ...good, version: (await look()).version }
const [first, second] = await Promise.all([call(fresh), call(fresh)])
assert.deepEqual(first.map((x: any) => [x.id, x.name]), [["old", "Old lighthouse"]])
assert.deepEqual(second, first)
assert.deepEqual(await call(fresh), first)
assert.equal(stored(), kept, "every record stays stored, unchanged")
const gone = page.filter(m => m.gone).map(m => `${m.kind} ${m.gone}`).sort()
assert.deepEqual(gone, ["media f-old", "message m-old", "project old", "quest q-old", "task t-old"])
assert.equal(theirs.length, 0, "a member hears nothing: an archived project was never shown")
console.log("ok  deleted once, a double click and a retry change nothing more, every record is kept, open pages drop it")

// Nothing refers to it any more.
const docs = shared.docsFor(owner)
for (const kind of ["project", "quest", "task", "message", "media"] as const)
  assert(!docs[kind].some(d => d.id.endsWith("-old") || d.id === "old"), kind)
assert.deepEqual(search(owner, { text: "zebra" }).map(h => h.project).filter(p => p !== "other"), [])
assert.equal(shared.mayRead(owner, "f-old"), undefined)
const { lookupMediaRoute } = await import("../../src/media-route.ts")
assert.equal((await lookupMediaRoute(undefined, "f-old")).status, "missing", "API lookup after project deletion must hide the file")
assert.equal((await lookupMediaRoute(owner, "f-old")).status, "missing")
// Simulate a marker written while the API was reading a request body after resolving the project.
const { partyOrderApi } = await import("../../src/party-order-api.ts")
for (const ref of ["old", "Old lighthouse"]) {
  const request = new Request(`https://example.invalid/api/party-order?project=${encodeURIComponent(ref)}`)
  assert.equal(partyOrderApi(request, get("project", "old")).status, 404, ref)
}
assert.equal(belongs(owner, "old"), false)
assert(!godsOf(owner).some(p => p.id === "old") && !godsOf({ id: "guest", owner: false }).some(p => p.id === "old"))
assert.equal((resolveQuest("7", new URLSearchParams()) as Quest).id, "q-other")
assert.equal(resolveQuest("q-old", new URLSearchParams()), undefined)
assert.throws(() => orders.project({ id: "old", archived: false }, owner), /no such workspace/)
await assert.rejects(async () => orders.quest({ id: "q-old", what: "resume" }, owner), /no such quest/)
const back = shared.connect(owner, () => {}, () => {}, mark)
assert("docs" in back.start && !("more" in back.start), "a page that was away starts from a full view")
back.off()
page.length = 0
save("quest", { ...q, title: "Late write" })
assert.equal(page.filter(m => m.kind === "quest" && (m.doc?.id ?? m.id) === "q-old").length, 0, "a late write does not show it again")
save("quest", q)
console.log("ok  gone from the page, search, files, access, quest numbers, orders and late writes")

// Back into the archive, and the old request counts no more.
page.length = 0
assert.deepEqual(await call({ what: "restore", id: "old" }), [])
assert.deepEqual(await call({ what: "restore", id: "old" }), [])
assert.equal(get("project", "old")?.archived, 5)
assert(["project old", "quest q-old", "task t-old", "message m-old"].every(x => page.some(m => m.doc && `${m.kind} ${m.doc.id}` === x)))
assert.deepEqual(theirs.filter(m => m.here?.project !== "other"), [])
await refuses(fresh, /changed since/)
assert.equal(shared.docsFor(owner).project.length, 2)
joined.off(); joinedToo.off()
console.log("ok  put back in the archive, still at rest, and a delayed delete request is refused")

// Two processes that share only the database.
const ts = fakeTs()
try {
  for (const p of all("project")) ts.seed("project", p)
  ts.seed("quest", q)
  ts.seed("user", get("user", "owner")!)
  ts.seedSession({ token: "owner", user: "owner", email: "owner@example.invalid" })
  for (const step of ["delete", "restore", "after"]) {
    const proc = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict"
      import { get, openStore, settled } from "./src/store.ts"
      import { live, sha } from "./src/auth.ts"
      import { deleteImpact, deleteProject, inTheTrash, restoreProject } from "./src/project-delete.ts"
      import { docsFor } from "./src/shared.ts"
      await openStore()
      const me = live(sha("owner")), step = "${step}"
      const shown = () => docsFor(me).project.some(p => p.id === "old")
      assert.equal(shown(), step !== "restore")
      assert.equal(inTheTrash(me).length, step === "restore" ? 1 : 0)
      if (step === "delete") await deleteProject(me, { id: "old", name: "Old lighthouse", version: deleteImpact(me, "old").version }, () => {})
      if (step === "restore") await restoreProject(me, "old", () => {})
      assert.equal(shown(), step !== "delete")
      assert(get("project", "old").archived && get("quest", "q-old"))
      await settled()
      process.exit(0)
    `], { cwd: join(import.meta.dir, "../.."), stderr: "inherit", env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid", PATH: process.env.PATH } })
    assert.equal(await proc.exited, 0, step)
    assert.equal(ts.privateRows("deleted_projects").length, step === "delete" ? 1 : 0)
    assert(ts.get("project", "old") && ts.get("quest", "q-old"), "nothing is removed from storage")
  }
  console.log("ok  a restart keeps it deleted, the next one keeps it restored, and storage lost no record")
} finally { await ts.close() }
process.exit(0)
