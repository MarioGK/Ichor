/** One chat for all who share a God, tried on a running Ichor: Harbor is shared by the owner and Mem, Quarry is the owner's alone.
 *  First the rooms of before become a part of their Gods, also when Ichor is ended in the middle and when it starts again. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { oldLink } from "../../src/web/routes.ts"
import { fakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const home = mkdtempSync("/tmp/ichor-shared-"), port = freePort(), url = `http://127.0.0.1:${port}`
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const same = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`)
const now = Date.now(), M = 60_000

const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
const god = (id: string, name: string, x = {}) => ({ id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models, ...x })
const run = (n: string, x = {}) => ({ server: "gone", thread: `thread-${n}`, link: "https://t3.example.invalid/x", model: "p/m", started: now - 9 * M, ...x })
const docs: Record<string, any[]> = {
  user: [{ id: "owner", name: "Boss", email: "owner@example.invalid", role: "owner", at: 1 }, { id: "boss-ts", name: "Boss", email: "owner@example.invalid", role: "owner", at: 1 },
    { id: "mem", name: "Mem", email: "mem@example.invalid", role: "guest", at: 1, looked: { "r:room-h": 5, "w:harbor": 7 } }, { id: "out", name: "Out", email: "out@example.invalid", role: "guest", at: 1 }],
  project: [
    god("harbor", "Harbor", { god: run("own", { ended: 5 }), halls: { "room-h": run("hall") }, reading: ["r2"], turns: { "room:room-h": { notes: ["r2"], started: 1, reads: 0, saveRetries: 0, done: {}, refused: [] } } }),
    god("quarry", "Quarry"), god("attic", "Attic", { archived: 5 })],
  room: [{ id: "room-h", name: "Harbor", owner: "owner", members: ["owner", "boss-ts", "mem"], gods: ["harbor"], at: 1, expected: ["later@example.invalid"] },
    { id: "room-both", name: "Everything", owner: "owner", members: ["owner", "out"], gods: ["quarry", "harbor"], at: 1 }],
  message: [
    { id: "h1", project: "harbor", from: "you", by: "owner", text: "The very first word", at: now - 60 * M },
    { id: "r1", project: "harbor", room: "room-h", from: "you", by: "mem", text: "Mem wrote this in the room", at: now - 50 * M, media: ["froom"] },
    { id: "h2", project: "harbor", from: "god", text: "Between the two", at: now - 40 * M },
    { id: "r2", project: "harbor", room: "room-h", from: "you", by: "mem", text: "Still open in the room", at: now - 30 * M, note: "open" },
    { id: "r3", project: "", room: "room-both", from: "you", by: "out", text: "Talk among people", at: now - 20 * M },
    { id: "h3", project: "harbor", from: "god", text: "To Quarry: how deep is it?", other: "quarry", at: now - 10 * M },
    { id: "h4", project: "harbor", from: "you", by: "quarry", back: true, text: "Forty metres of stone", at: now - 9 * M },
    { id: "h5", project: "harbor", from: "god", text: "Shall I change a setting?", suggest: { kind: "wish", key: "k", why: "OWNER-ONLY", text: "x", state: "open" }, saved: [{ path: "god/quarry/x.md", id: "s" }], at: now - 8 * M },
    { id: "wake-x-1", project: "harbor", from: "you", text: "", wake: { quest: "qh", n: 1 }, at: now - 7 * M, note: "done" },
    { id: "q1", project: "quarry", from: "you", by: "owner", text: "Only about stone", at: now - 6 * M }],
  quest: [{ id: "qh", n: 1, project: "harbor", room: "room-h", title: "Paint the pier", goal: "g", state: "asking", by: "mem", round: 1, at: now - 20 * M }],
  media: [{ id: "froom", name: "room.txt", type: "text/plain", size: 4, by: "mem", at: 1, room: "room-h" }],
  settings: [{ id: "main", rent: { on: false, most: 1, day_usd: 1, month_usd: 1, cpu: 1, memory_gb: 1, disk_gb: 1, idle_min: 1, delete_days: 1 } }],
}
const ts = fakeTs()
{
  for (const u of docs.user!) ts.seedSession({ token: u.id, user: u.id, email: u.email, via: "ts", until: now + 3_600_000 })
  for (const [k, l] of Object.entries(docs)) for (const d of l) ts.seed(k, d)
  mkdirSync(`${home}/media`, { recursive: true }); writeFileSync(`${home}/media/froom`, "room")
}
const env = { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", ICHOR_DEV: "1", ICHOR_TEST: "1", ...ts.env }
const root = `${import.meta.dir}/../..`
const stored = () => {
  const out: Record<string, any[]> = {}
  for (const k of ["user", "project", "room", "message", "quest", "media", "settings"]) {
    const list = ts.docs<any>(k).sort((a, b) => String(a.id).localeCompare(String(b.id)))
    if (list.length) out[k] = list
  }
  return out
}

// The move, ended after every single write in turn: whatever is there then, the next start brings it to the same end.
{
  const move = async () => {
    const p = Bun.spawn([process.execPath, "-e", `
    const realFetch = globalThis.fetch
    let cut = false
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
      if (!cut && method === "POST" && url.includes("/transactions") && typeof init?.body === "string") {
        cut = true
        await realFetch(input, init)
        process.exit(9)
      }
      if (!cut && method === "DELETE" && url.includes("/documents/")) {
        cut = true
        await realFetch(input, init)
        process.exit(9)
      }
      return realFetch(input, init)
    }
    const store = await import("./src/store.ts")
    await store.openStore()
    const { moveRooms } = await import("./src/move.ts")
    moveRooms(); await store.settled(2_000); process.exit(0)`], { cwd: root, env, stderr: "pipe", stdout: "ignore" })
    const [exitCode, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()])
    return { exitCode, stderr }
  }
  let cuts = 0
  // Each process commits one TerraScale request (atomic transaction or delete) and then dies.
  for (; cuts < 60; cuts++) { const r = await move(); if (r.exitCode === 0) break; need(r.exitCode === 9, `The move failed: ${r.stderr.slice(-600)}`) }
  need(cuts >= 2 && cuts < 60, `The move was cut ${cuts} times`)
  const d = stored(), h = d.project!.find(p => p.id === "harbor"), q = d.project!.find(p => p.id === "quarry")
  same(d.room ?? [], [], "Rooms are left")
  same(d.message!.length, docs.message!.length, "Messages were lost")
  need(d.message!.every(m => !("room" in m)) && d.quest!.every(x => !("room" in x)) && d.media!.every(m => !("room" in m)), "Something still points to a room")
  same(d.message!.filter(m => m.project === "harbor").sort((a, b) => a.at - b.at).slice(0, 4).map(m => m.id), ["h1", "r1", "h2", "r2"], "The messages of the room do not stand at their time")
  same(d.message!.find(m => m.id === "r3").project, "quarry", "Talk among people went nowhere")
  same([h.members, h.expected, q.members], [["mem"], ["later@example.invalid"], undefined], "The wrong people")
  same([h.was, q.was], [["room-h", "room-both"], ["room-both"]], "Old links lead nowhere")
  need(!h.halls && !h.turns && !h.reading && h.leaving.length === 1 && h.leaving[0].thread === "thread-hall", `The thread of the room is not put away: ${JSON.stringify(h)}`)
  same(d.user!.find(u => u.id === "mem").looked, { "w:harbor": 7 }, "Marks of rooms stay")
  same(d.media![0].project, "harbor", "A file of the room belongs to nobody")
  const before = JSON.stringify(d); need((await move()).exitCode === 0 && JSON.stringify(stored()) === before, "A second move changes something")
}
same(oldLink("#r/room-h", [{ id: "harbor", was: ["room-h"] }]), "w/harbor/chat", "An old link to a room")
same(oldLink("#r/room-h/quest/qh", [{ id: "harbor", was: ["room-h"] }]), "w/harbor/quest/qh", "An old link to a quest")
same([oldLink("#r/other", [{ id: "harbor", was: ["room-h"] }]), oldLink("#w/harbor", [])], [undefined, undefined], "A link that is none of these")

const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd: root, stdout: "ignore", stderr: "inherit", env })
const as = (user: string, path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init, headers: { cookie: `ichor=${user}`, origin: url, ...init.headers } })
function live(user: string) {
  const told: any[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: `ichor=${user}`, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  const until = async <T>(what: string, find: (m: any) => T): Promise<NonNullable<T>> => {
    for (const end = Date.now() + 6_000; Date.now() < end; await Bun.sleep(4)) for (const m of told) { const x = find(m); if (x) return x as NonNullable<T> }
    throw new Error(`${what}: ${JSON.stringify(told.slice(-3)).slice(0, 400)}`)
  }
  return { told, until, send: (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x })), close: () => ws.close() }
}
const hereIs = (users: string[], typing: string[] = []) => (m: any) => m.here?.project === "harbor" && [...m.here.users].sort().join() === users.join() && m.here.typing.join() === typing.join()

let code = 0
try {
  await started(`${url}/health`, app.exited)
  const boss = live("boss-ts"); await boss.until("The owner gets nothing", m => m.docs)

  // 1. The whole chat from the first message, for both, without what is only for the owner or of another God.
  const mem = live("mem"), hello = await mem.until("A member gets nothing", m => m.docs && m)
  same(hello.docs.message.map((m: any) => m.id), ["h1", "r1", "h2", "r2", "h5"], "The chat of a member")
  same(hello.docs.message.at(-1).suggest ?? hello.docs.message.at(-1).saved, undefined, "A member gets a suggestion for the owner")
  for (const word of ["OWNER-ONLY", "Forty metres", "Quarry", "quarry", "Only about stone", "later@example.invalid", "owner@example.invalid"]) need(!JSON.stringify(hello).includes(word), `A member is told "${word}"`)
  same(hello.docs.quest[0].may.includes("go"), true, "A member cannot say Go to their own wish")
  same(await (await as("mem", "/media/froom")).text(), "room", "A file from the room")

  // 2. Who is here, live, once for each person.
  await boss.until("The owner is not told who is here", hereIs(["boss-ts", "mem"]))
  await mem.until("A member is not told who is here", hereIs(["boss-ts", "mem"]))
  const mem2 = live("mem"); await mem2.until("The second page gets nothing", m => m.docs)
  boss.told.length = 0; mem2.close(); await Bun.sleep(60)
  need(!boss.told.some(hereIs(["boss-ts"])), "Closing one of two pages takes a person away")

  // 3. Both write, both see it at once, and who it was.
  boss.told.length = mem.told.length = 0
  mem.send("typing", { project: "harbor" })
  await boss.until("The owner does not see who writes", hereIs(["boss-ts", "mem"], ["mem"]))
  mem.send("say", { id: "a".repeat(24), project: "harbor", text: "Blue or green?" })
  const m1 = await boss.until("The owner does not see a member's words", m => m.doc?.id === "a".repeat(24) && m.doc)
  same([m1.by, m1.note, m1.project], ["mem", "open", "harbor"], "A member's words")
  boss.told.length = 0; mem.send("typing", { project: "harbor" }); await boss.until("Who writes is not told", hereIs(["boss-ts", "mem"], ["mem"]))
  const sentAt = Date.now(); boss.told.length = 0; mem.send("say", { id: "ab".repeat(12), project: "harbor", text: "Or white?" })
  await boss.until("Somebody still writes after the words are here", hereIs(["boss-ts", "mem"]))
  need(Date.now() - sentAt < 2_500, "It only stopped because the time was over")
  boss.send("say", { id: "b".repeat(24), project: "harbor", text: "Blue, as Mem said.", re: { message: "a".repeat(24) } })
  const m2 = await mem.until("A member does not see the owner's words", m => m.doc?.id === "b".repeat(24) && m.doc)
  same([m2.by, m2.re.by, m2.re.text], ["boss-ts", "mem", "Blue or green?"], "The owner's answer to a member")
  await boss.until("Writing never ends", hereIs(["boss-ts", "mem"], []))

  // 4. What each has read is their own.
  boss.told.length = mem.told.length = 0
  mem.send("look", { project: "harbor", at: now })
  await mem.until("What a member has read is not kept", m => m.kind === "user" && m.doc.id === "mem" && m.doc.looked?.["w:harbor"] === now)
  boss.send("look", { project: "harbor", at: now - 5 })
  await boss.until("What the owner has read is not kept", m => m.kind === "user" && m.doc.id === "boss-ts" && m.doc.looked?.["w:harbor"] === now - 5)
  need(!mem.told.some(m => m.kind === "user" && m.doc.id !== "mem" && m.doc.looked), "A member sees what the owner has read")

  // 5. Older messages, search, orders: another God is not there, in the same words as one that does not exist.
  mem.told.length = 0
  mem.send("older", { project: "harbor", before: now - 35 * M })
  same((await mem.until("No older messages", m => m.older)).map((m: any) => m.id), ["h1", "r1", "h2"], "Older messages")
  mem.told.length = 0
  mem.send("older", { project: "harbor", before: now, to: "h4" })
  same(await mem.until("No answer for a message of another God", m => m.older), [], "Reaching for a message of another God")
  mem.told.length = 0
  for (const w of ["Forty metres", "stone", "room"]) mem.send("search", { ask: w.length, text: w })
  same((await mem.until("No answer of the search", m => m.found?.ask === 4 && m.found)).hits.map((h: any) => h.id), ["r2", "r1"], "Search in the shared chat")
  for (const n of [12, 5]) same((await mem.until("No answer of the search", m => m.found?.ask === n && m.found)).hits, [], "Search finds words of another God")
  const refused = async (order: string, x: object) => { mem.told.length = 0; mem.send(order, x); return await mem.until(`${order} was not refused`, m => m.wrong) as string }
  for (const [order, x] of Object.entries({ say: { id: "c".repeat(24), text: "x" }, older: { before: now }, look: { at: now }, typing: {}, fresh: { after: "" } })) {
    const a = await refused(order, { ...x, project: "quarry" }), b = await refused(order, { ...x, project: "nowhere" })
    same(a, b, `${order} tells what is there`)
  }
  same(await refused("say", { id: "c".repeat(24), project: "harbor", text: "x", re: { message: "h4" } }), await refused("say", { id: "c".repeat(24), project: "harbor", text: "x", re: { message: "none" } }), "Replying tells what is there")

  // 6. The owner lets somebody in and takes somebody out. All of it is seen at once, and taking out ends everything on the open page.
  need((await as("out", "/live")).status === 403, "Somebody who belongs to nothing gets in")
  boss.told.length = mem.told.length = 0
  boss.send("people.add", { project: "harbor", email: "out@example.invalid" })
  await mem.until("The others are not told that somebody came", m => m.doc?.id === "harbor" && m.doc.members?.join() === "mem,out")
  const out = live("out"); need((await out.until("Somebody new gets nothing", m => m.docs && m)).docs.message.length === 8, "Somebody new does not see the whole chat")
  await mem.until("The others do not see that somebody is here", hereIs(["boss-ts", "mem", "out"]))
  mem.told.length = 0
  boss.send("people.remove", { project: "harbor", user: "out" })
  await out.until("The chat stays on the page of somebody who was taken out", m => m.gone === "h1")
  await mem.until("Somebody who was taken out still counts as here", hereIs(["boss-ts", "mem"]))
  out.told.length = 0
  mem.send("say", { id: "d".repeat(24), project: "harbor", text: "Only for us now" }); mem.send("typing", { project: "harbor" })
  await boss.until("A message was lost", m => m.doc?.id === "d".repeat(24)); await Bun.sleep(60)
  same(out.told, [], "Somebody who was taken out still hears something")
  need((await as("out", "/live")).status === 403 && (await as("out", "/media/froom")).status === 404, "Somebody who was taken out still gets in")
  for (const s of [boss, mem, out]) s.close()
  console.log("One chat for all who share a God: all good.")
} catch (e) { console.error(e); code = 1 }
app.kill(9); await app.exited
ts.close()
rmSync(home, { recursive: true, force: true })
process.exit(code)
