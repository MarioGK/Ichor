/** What a member of a God sees and may do, tried on a running Ichor with Harbor as their God and Quarry out of reach.
 *  Nothing of Quarry may reach them by any way in, not even its name, and no key, address or account of anything. */
import type { Project } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { deepStrictEqual } from "node:assert"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { moves, MOVES, ORDERS } from "../../src/rights.ts"
import { memberQuota } from "../../src/quota-member.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const home = mkdtempSync("/tmp/ichor-rights-"), port = freePort(), url = `http://127.0.0.1:${port}`
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const now = Date.now()

// --- The world: everything that must not come out has a word that is easy to find ---

const SECRETS = ["798a0767", "quarry", "granite", "deploy@10.9.8.7", "10.9.8.7", "box-instance-77", "box-instance-78", "rented-2", "t3.example.invalid", "thread-secret", "/home/keeper/app/secrets", "sk_live_1234567890abcdef", "owner@example.invalid",
  "ichor-home.git", "example.invalid/harbor.git", "balance_usd", "day_usd", "acct-one", "other@example.invalid", "waiting@example.invalid", "OWNER-ROUTING"]
const run = (n: string, server = "delta", extra = {}) => ({ server, thread: `thread-secret-${n}`, link: `https://t3.example.invalid/threads/${n}`, model: "claudeAgent/claude-opus-5-6:high", branch: `ichor/${n}`, started: now - 60_000, ...extra })
const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }
const pic = (c: string) => ({ id: c.repeat(64), type: "image/png", size: 10 })
const docs: Record<string, any[]> = {
  user: [{ id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }, { id: "mem", name: "Mem", email: "mem@example.invalid", role: "guest", at: 1 },
    { id: "out", name: "Out", email: "out@example.invalid", role: "guest", at: 1 }, { id: "other", name: "Stranger Granite", email: "other@example.invalid", role: "guest", at: 1 }],
  project: [
    { id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models, routing: "OWNER-ROUTING", folder: "harbor", members: ["mem"], expected: ["waiting@example.invalid"], god: run("g1", "delta", { ended: 5 }),
      memory: [{ id: "m1", text: "Boats are blue", at: 1 }, { id: "m2", text: "Quarry pays for it", at: 1 }], logo: { pick: "auto", show: pic("a"), list: [pic("b")] } },
    { id: "quarry", name: "Quarry", url: "https://example.invalid/granite.git", branch: "main", rule: "any", servers: [], push: "alone", models, members: ["other"], god: run("g2"), logo: { pick: "auto", show: pic("c") } }],
  quest: [
    { id: "h1", n: 1, project: "harbor", title: "Paint the pier", goal: "Blue, by ssh deploy@10.9.8.7 with sk_live_1234567890abcdef from /home/keeper/app/secrets/key", words: ["pier, as in Quarry", "like granite, in mcp:798a0767-1bac-4845-88a3-1e93aea91692"], state: "asking", by: "owner", round: 1, at: now, leader: run("l1"), media: ["mh"], plan: { summary: "Paint", tests: [], risks: [], assumed: [] }, threads: ["thread-secret-x"], cleanup: { tries: 1, at: 1, left: [{ kind: "thread", server: "delta", thread: "thread-secret-y", why: "x" }] }, planFile: "quarry/plan.md" },
    { id: "h2", n: 2, project: "harbor", title: "Mine to go", goal: "g", state: "asking", by: "mem", round: 1, at: now, plan: { summary: "Paint", tests: [], risks: [], assumed: [] } },
    { id: "h3", n: 3, project: "harbor", title: "Told by another God", goal: "g", state: "delivered", by: "quarry", better: [{ at: 1, text: "Now blue", words: "blue", by: "quarry" }], round: 1, at: now },
    { id: "h4", n: 4, project: "harbor", title: "Passed", goal: "g", state: "push?", by: "mem", round: 1, at: now },
    { id: "h5", n: 6, project: "harbor", title: "Taken out", goal: "g", state: "stopped", by: "mem", round: 1, at: now, undo: { state: "taken", at: 1, seen: true, bad: true, back: "abc1234", why: "granite", words: "granite", found: { main: "abc1234", can: "yes", newer: [{ n: 1, title: "Blast granite" }], data: "no", payments: "no" } } },
    { id: "h6", n: 7, project: "harbor", title: "Asked about", goal: "g", state: "delivered", by: "mem", commit: "abc1234", round: 1, at: now, undo: { state: "asks", at: 1, found: { main: "abc1234", can: "yes", newer: [{ title: "granite" }], data: "yes", payments: "no" } } },
    { id: "q1", n: 1, project: "quarry", title: "Blast granite", goal: "granite", state: "asking", by: "owner", round: 1, at: now, leader: run("l2") }],
  task: [{ id: "th", quest: "h1", n: 1, title: "Brush", brief: "Brush it", after: [], state: "done", tries: 0, run: run("t1", "delta", { ended: 9 }), summary: "Brushed the pier" }, { id: "tq", quest: "q1", n: 1, title: "Drill granite", brief: "granite", after: [], state: "running", tries: 0, run: run("t2") }],
  leader: [{ id: "lh", project: "harbor", name: "Sable", field: "boats", avatar: 1, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 1 }, { id: "lq", project: "quarry", name: "Granite", field: "stone", avatar: 1, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 1 }],
  tavern: [{ id: "vh", project: "harbor", from: "lh", kind: "leader", text: "Pier talk about quarry", at: 1 }, { id: "vq", project: "quarry", from: "lq", kind: "leader", text: "granite talk", at: 1 }],
  habit: [{ id: "bh", project: "harbor", text: "Sweep the pier", by: "owner", on: false, tz: "UTC", when: { days: [1], at: "10:00" }, at: 1 }, { id: "bq", project: "quarry", text: "granite", by: "owner", on: false, tz: "UTC", when: { days: [1], at: "10:00" }, at: 1 }],
  routine: [{ id: "rh", project: "harbor", kind: "tidy", state: "done", at: 1, changes: ['god/INSTRUCTIONS.md: "Never tell guests about Quarry"'], run: run("r", "delta", { ended: 3 }), undo: [{ kind: "project", doc: { url: "granite" } }] }, { id: "rq", project: "quarry", kind: "tidy", state: "done", at: 1, why: "granite" }],
  message: [{ id: "mq", project: "quarry", from: "you", by: "owner", text: "granite", at: 1 }, { id: "mr", project: "harbor", from: "you", by: "owner", text: "Like Quarry, on deploy@10.9.8.7", at: 1 }],
  media: [{ id: "mh", name: "pier.txt", type: "text/plain", size: 90, by: "ichor", at: 1, project: "harbor" }, { id: "mq1", name: "granite.txt", type: "text/plain", size: 4, by: "ichor", at: 1, project: "quarry" }],
  server: [{ id: "delta", ssh: "deploy@10.9.8.7", on: true, load: { at: 1, online: false, cores: 8, load1: 1, freeGb: 8, totalGb: 16, error: "ssh: deploy@10.9.8.7 refused" } },
    { id: "rented-1", ssh: null, on: true, rented: { instance: "box-instance-77", state: "asleep", made: 1, why: "Quarry needed it", project: "harbor" } },
    { id: "rented-2", ssh: null, on: true, rented: { instance: "box-instance-78", state: "asleep", made: 1, project: "quarry" } }],
  settings: [{ id: "main", rent: { on: false, most: 1, day_usd: 1, month_usd: 1, cpu: 1, memory_gb: 1, disk_gb: 1, idle_min: 1, delete_days: 1 }, rent_state: { at: 1, balance_usd: 5, day_usd: 1, month_usd: 1 }, home: "git@github.com:x/ichor-home.git" }],
}
const dock = { members: ["captain", "mate", "keeper"], owners: ["captain", "former", "keeper"], expected: ["pending@example.invalid"], peopleRev: 12 }
const ts = fakeTs()
{
  // A persisted grant outlived membership. Keep these accounts separate from Harbor and Quarry.
  for (const id of ["captain", "mate", "keeper", "former"]) {
    docs.user!.push({ id, name: id, email: id + "@example.invalid", role: "guest", at: 1 })
  }
  docs.project!.push({
    id: "dock", name: "Dock", url: "https://example.invalid/dock.git", branch: "main", rule: "any", servers: [], push: "ask", models,
    ...dock,
  })
  for (const u of docs.user!) ts.seedSession({ token: u.id, user: u.id, email: u.email, via: "ts", until: now + 3_600_000 })
  for (const [k, l] of Object.entries(docs)) for (const d of l) ts.seed(k, d)
  mkdirSync(`${home}/media`, { recursive: true }); mkdirSync(`${home}/logos`, { recursive: true })
  for (const m of docs.media!) writeFileSync(`${home}/media/${m.id}`, "pier, seen from deploy@10.9.8.7 beside the QUARRY in /home/keeper/app/secrets/key")
  // The models as they were last read: one that also another God's machine has, and one that only that machine has.
  const has = (server: string, ids: string[]) => ({ id: server, at: now, ok: true, more: 0, providers: [{ id: "claudeAgent", driver: "claudeAgent", canRun: true, more: 0, models: ids.map(id => ({ id, key: `claudeAgent/${id}`, name: id, maker: "Anthropic", levels: ["low"], favorite: false })) }] })
  writeFileSync(`${home}/models.json`, JSON.stringify({ v: 1, servers: [has("delta", ["opus"]), has("rented-2", ["opus", "only-there"])] }))
  for (const c of "abc") writeFileSync(`${home}/logos/${c.repeat(64)}`, "x")
}
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/../..`, stdout: "ignore", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", ICHOR_DEV: "1", ...ts.env },
})
const as = (user: string, path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init, headers: { cookie: `ichor=${user}`, origin: url, ...init.headers } })
function live(user: string) {
  const told: any[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: `ichor=${user}`, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  const until = async <T>(what: string, find: (m: any) => T): Promise<NonNullable<T>> => {
    for (const end = Date.now() + 4_000; Date.now() < end; await Bun.sleep(4)) for (const m of told) { const x = find(m); if (x) return x as NonNullable<T> }
    throw new Error(`${what}: ${JSON.stringify(told.slice(-3)).slice(0, 400)}`)
  }
  const send = (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x }))
  return { told, until, send, close: () => ws.close(),
    async refused(order: string, x: object, why?: string) { told.length = 0; send(order, x); const m = await until(`${order} ${JSON.stringify(x)} was not refused`, m => m.wrong); need(!why || m === why, `${order}: "${m}" instead of "${why}"`); return m as string } }
}
const quiet = (what: string, x: unknown) => { const s = JSON.stringify(x).toLowerCase(); for (const w of SECRETS) need(!s.includes(w.toLowerCase()), `${what} tells a member "${w}": …${s.slice(Math.max(0, s.indexOf(w.toLowerCase()) - 80), s.indexOf(w.toLowerCase()) + 60)}`) }

let code = 0
try {
  await started(`${url}/health`, app.exited)
  const ONLY = "Only the owner can do that."
  const owner = live("owner"), mem = live("mem")
  const ownerSnapshot = await owner.until("The owner gets nothing", m => m.docs)
  const hidden = ownerSnapshot.quest.find((q: any) => q.id === "q1")
  need(hidden?.project === "quarry" && hidden.n === 1 && hidden.state === "asking", "Missing Quarry Q1")
  const hello = await mem.until("A member gets nothing", m => m.docs && m)

  // 1. What they are sent.
  quiet("The start", hello)
  need(!/"(owners|expected|expectedOwners|peopleRev|projectOwner)":/.test(JSON.stringify(hello.docs.project)), "Member received People management fields")
  const ids = (k: string) => (hello.docs[k] as { id: string }[]).map(d => d.id).sort().join()
  for (const [k, want] of Object.entries({ project: "harbor", quest: "h1,h2,h3,h4,h5,h6", task: "th", leader: "lh", tavern: "vh", habit: "", routine: "", schedule: "", media: "mh", settings: "", message: "mr", user: "mem,owner", server: "delta,rented-1" }))
    need(ids(k) === want, `A member gets ${k}: ${ids(k)} instead of ${want}`)
  need(hello.me.role === "member" && hello.home === undefined, "A member is not called a member, or is told of the God's folder")
  const h1 = hello.docs.quest.find((q: any) => q.id === "h1")
  need(h1.n === 1 && h1.project === "harbor", "The member must see Harbor Q1")
  need(h1.goal.startsWith("Blue, by ssh") && h1.leader.server === "delta" && h1.leader.link === "" && h1.plan, "A member does not see the quest with its plan and Leader")
  need(hello.docs.project[0].memory.length === 1 && hello.docs.quest.find((q: any) => q.id === "h3").by === undefined, "Another God shows through the memory or a quest")

  const [h5, h6] = ["h5", "h6"].map(id => hello.docs.quest.find((q: any) => q.id === id))
  need(JSON.stringify(h5.undo) === '{"state":"taken","at":1,"seen":true,"bad":true}' && h6.undo === undefined, `A member sees more of a quest that is taken back than that it is out: ${JSON.stringify([h5.undo, h6.undo])}`)
  need(!h5.may.includes("again") && !h5.may.includes("back"), `A member may start again what was taken back: ${h5.may}`)

  // 2. The servers page: exactly this, and nothing else.
  need(JSON.stringify(hello.docs.server) === JSON.stringify([
    { id: "delta", ssh: null, on: true, other: 3, load: { at: 1, online: false, cores: 8, load1: 1, freeGb: 8, totalGb: 16, error: "This server does not answer." } },
    { id: "rented-1", ssh: null, on: true, other: 0, rented: { instance: "", state: "asleep", made: 1 } }]), `The servers page sends a member: ${JSON.stringify(hello.docs.server)}`)

  // 3. Orders of the owner are refused, whatever is in them.
  for (const [order, right] of Object.entries(ORDERS)) if (right.who === "owner") await mem.refused(order, { id: "harbor", project: "harbor" }, ONLY)
  for (const x of [{ push: "alone" }, { url: "https://example.invalid/x.git" }, { branch: "x" }, { live: "" }, { archived: true }, { routing: "do it" }, { members: ["out"] }, { owners: ["mem"] }, { expectedOwners: ["waiting@example.invalid"] }, { peopleRev: 0 }]) await mem.refused("project", { id: "harbor", ...x }, ONLY)
  await mem.refused("project", { url: "https://example.invalid/new.git" }, ONLY)
  await mem.refused("leader", { id: "lh", archived: true }, ONLY)
  await mem.refused("rent.console", { id: "rented-1", action: "command", command: "pwd" }, ONLY)
  await mem.refused("server", { id: "delta", on: true, ssh: "x@y" }, ONLY)
  const invite = { project: "harbor", email: "new@example.invalid" }
  const answer = { quest: "h4", question: "pending", text: "Yes" }
  await mem.refused("people.add", invite, ONLY)
  await mem.refused("people.unadd", { ...invite, email: "waiting@example.invalid" }, ONLY)
  await mem.refused("people.remove", { project: "harbor", user: "mem" }, ONLY)
  await mem.refused("answer", answer, ONLY)
  await mem.refused("quest", { id: "h4", what: "push" }, ONLY)
  for (const id of ["h5", "h6"]) for (const text of ["", "yes", "repair\nx"]) await mem.refused("quest", { id, what: "back", text }, ONLY)
  await mem.refused("habit", { id: "bh", text: "Sweep it all" }, ONLY)
  await mem.refused("habit.gone", { id: "bh" }, ONLY)
  for (const what of ["go", "stop", "model"]) await mem.refused("quest", { id: "h1", what }, "Only the owner, or whoever wished for it, can do that.")

  // 4. "Not yours" and "not there" sound the same.
  const same = async (order: string, theirs: object, none: object) => { const a = await mem.refused(order, theirs), b = await mem.refused(order, none); need(a === b, `${order} tells what is there: "${a}" and "${b}"`) }
  await same("quest", { id: "q1", what: "pause" }, { id: "nope", what: "pause" })
  await same("quest", { id: "q1", what: "change", text: "Unauthorized" }, { id: "nope", what: "change", text: "Unauthorized" })
  await same("project", { id: "quarry", name: "x" }, { id: "nope", name: "x" })
  await same("logo", { project: "quarry", pick: "none" }, { project: "nope", pick: "none" })
  await same("leader", { id: "lq", name: "x" }, { id: "nope", name: "x" })
  await same("tavern", { project: "quarry", text: "x" }, { project: "nope", text: "x" })
  await same("look", { project: "quarry", at: 1 }, { project: "nope", at: 1 })
  await same("older", { project: "quarry", room: "x", before: now }, { project: "nope", room: "x", before: now })
  for (const id of ["new-one", "rented-2"]) await mem.refused("server", { id, on: false }, "There is no such server.")

  // 5. Files, pictures, logos, quota and the API.
  const status = async (path: string, init?: RequestInit) => (await as("mem", path, init)).status
  need(await status("/media/mh") === 200 && await status("/media/mq1") === 404 && await status("/media/nope") === 404 && await status("/media/mq1/view") === 404, "A file of another God opens, or their own does not")
  need(await status(`/logo/harbor/${"b".repeat(64)}`) === 200 && await status(`/logo/quarry/${"c".repeat(64)}`) === 404, "A logo of another God opens, or their own does not")
  need(await status("/logo/quarry", { method: "POST", body: "x" }) === 404 && await status("/logo/nope", { method: "POST", body: "x" }) === 404, "A logo can be sent to another God")
  // The list of models: only what works for their God, and never read anew by them.
  const listed = await as("mem", "/models"), list = await listed.json() as { models: { key: string; servers: { id: string }[] }[]; servers: { id: string }[] }
  need(listed.status === 200 && list.models.map(m => `${m.key} ${m.servers.map(s => s.id)}`).join() === "claudeAgent/opus delta" && list.servers.map(s => s.id).join() === "delta", `A member gets the wrong models: ${JSON.stringify(list)}`)
  quiet("The models", list)
  need((await (await as("owner", "/models")).json()).models.length === 2, "The owner misses a model")
  need(await status("/models/refresh", { method: "POST" }) === 403 && (await as("out", "/models")).status === 403, "Reading the models anew, or the list itself, is open to the wrong people")
  await mem.refused("model.star", { model: "claudeAgent/opus", on: true }, ONLY)
  await mem.refused("quest.model", { id: "h1", tier: "party", model: "claudeAgent/opus" }, ONLY)
  const quota = await as("mem", "/quota")
  need(quota.status === 200 && JSON.stringify(await quota.json()) === '{"models":[]}', "A member gets no quota, or more than what is left")
  for (const a of ["login", "refresh"]) need(await status(`/quota/${a}`, { method: "POST", body: "{}" }) === 403, `A member can do quota/${a}`)
  need(await status("/api/state") === 401 && await status("/add/repos") >= 400, "The API or adding is open to a member")
  for (const ref of ["q1", "q1?project=harbor", "1?project=quarry"]) {
    for (const init of [{}, { method: "POST", body: JSON.stringify({ what: "pause" }) }]) {
      const denied = await as("mem", `/api/quest/${ref}`, init)
      need(denied.status === 401, "A member session reached the bearer quest API")
      quiet("Denied quest request", await denied.text())
    }
  }
  need(await status("/changes/q1/views") === 404, "A member can read Quarry Q1 changes")
  need((await as("out", "/live")).status === 403 && (await as("out", "/quota")).status !== 200, "Somebody in no God gets in")

  for (const path of ["/media/mh", "/media/mh/view", "/media/mh?download=1"]) { const t = await (await as("mem", path)).text(); need(t.includes("pier, seen from"), `${path} is empty`); quiet(path, t) }
  need((await (await as("owner", "/media/mh")).text()).includes("10.9.8.7"), "The owner's own file was changed")

  // 6. Search finds their God and nothing else.
  const find = async (text: string, x = {}) => { mem.told.length = 0; const ask = Math.floor(Math.random() * 1e9); mem.send("search", { ask, text, ...x }); return (await mem.until("No answer of the search", m => m.found?.ask === ask && m.found)).hits as any[] }
  need((await find("pier")).map(h => h.kind).sort().join().includes("quest"), "Search does not find their quest")
  for (const x of [{}, { project: "quarry" }, { room: "quarry" }]) for (const w of ["granite", "quarry", "owner-routing", "deploy"]) quiet(`Search for ${w}`, (await find(w, x)).filter(h => h.project !== "harbor" || SECRETS.some(s => h.text.toLowerCase().includes(s.toLowerCase()))))

  // 7. What they may do works, and others are told.
  mem.told.length = owner.told.length = 0
  mem.send("quest", { id: "h1", what: "pause" })
  await mem.until("A member cannot pause", m => m.doc?.id === "h1" && m.doc.state === "paused")
  const check = live("owner")
  const after = await check.until("No owner snapshot after member actions", m => m.docs)
  deepStrictEqual(after.quest.find((q: any) => q.id === "q1"), hidden, "Member actions changed Quarry Q1")
  check.close()
  mem.send("project", { id: "harbor", name: "Harbour" })
  await owner.until("A member cannot rename", m => m.doc?.id === "harbor" && m.doc.name === "Harbour" && m.doc.members?.[0] === "mem" && m.doc.routing === "OWNER-ROUTING")
  mem.send("server", { id: "delta", on: false })
  await owner.until("A member cannot switch a server off", m => m.doc?.id === "delta" && m.doc.on === false && m.doc.ssh === "deploy@10.9.8.7")
  await mem.refused("quest", { id: "h2", what: "stop", rejectState: "asking" }, ONLY)
  const stale = "This quest has changed. Open it again to review it."
  await owner.refused("quest", { id: "h2", what: "stop", rejectState: "planning" }, stale)
  await owner.refused("quest", { id: "h2", what: "stop", rejectState: "asking", rejectQuestion: "closed" }, stale)
  await owner.refused("quest", { id: "h3", what: "stop", rejectState: "delivered" }, stale)
  mem.send("quest", { id: "h2", what: "stop" })
  await mem.until("A member cannot stop their own quest", m => m.doc?.id === "h2" && m.doc.state === "stopped")

  // Older clients get the same refusal before dispatch, regardless of role or workspace.
  const obsolete = { project: "harbor", places: { boats: { slot: 3, founder: "lh" } } }
  const unknownOrder = "Ichor does not know that."
  for (const page of [owner, mem]) await page.refused("places", { ...obsolete, ack: "old" }, unknownOrder)
  await mem.refused("project", { id: "harbor", places: obsolete.places }, ONLY)
  const fresh = live("mem")
  const start = await fresh.until("No workspace on reconnect", m => m.docs && m)
  quiet("The workspace on reconnect", start)
  const reconnected = start.docs.project[0]
  need(reconnected.push === "ask" && reconnected.name === "Harbour" && !("places" in reconnected), "Old client changed Harbor")
  fresh.close()

  // An unrelated former Owner must not prevent a legitimate demotion.
  {
    const captain = live("captain"), mate = live("mate")
    for (const page of [captain, mate]) await page.until("Missing Dock session", m => m.docs)
    const snapshot = async () => {
      const page = live("owner")
      const projects: Project[] = await page.until("Missing owner snapshot", m => m.docs?.project)
      page.close()
      return Object.fromEntries(projects.map(({ id, members, owners, expected, peopleRev }) =>
        [id, { members, owners, expected, peopleRev }]))
    }
    const before = await snapshot()
    deepStrictEqual(before.dock, dock)
    const demotion = { project: "dock", user: "captain", role: "member", peopleRev: 12 }
    for (const page of [captain, mate]) await page.refused("people.role", demotion, ONLY)
    await owner.refused("people.role", { ...demotion, peopleRev: 11 }, "People have changed. Refresh and try again.")
    deepStrictEqual(await snapshot(), before)
    const accept = async (order: string, fields: object, ack: string) => {
      owner.send(order, { ...fields, ack })
      const reply = await owner.until("Missing " + ack, m => m.ack === ack && m)
      need(!reply.wrong, ack + " refused: " + reply.wrong)
    }
    await accept("people.role", { ...demotion, role: "owner" }, "dock-noop")
    deepStrictEqual(await snapshot(), before)

    const saved = async (state: typeof dock) => {
      deepStrictEqual(await snapshot(), { ...before, dock: state })
      const read = () => ts.get<Project>("project", "dock")!
      for (const end = Date.now() + 4000; read().peopleRev !== state.peopleRev && Date.now() < end;) await Bun.sleep(10)
      const { members, owners, expected, peopleRev } = read()
      deepStrictEqual({ members, owners, expected, peopleRev }, state)
    }
    await accept("people.role", demotion, "dock-demotion")
    const demoted = { ...dock, owners: ["keeper"], peopleRev: 13 }
    await saved(demoted)
    await accept("people.add", { project: "dock", email: "former@example.invalid" }, "dock-reinvite")
    await saved({ ...demoted, members: [...dock.members, "former"], peopleRev: 14 })
    captain.close()
    mate.close()
  }

  // 8. A change in another God is not told, not even that there was one.
  mem.told.length = 0
  owner.send("project", { id: "quarry", rule: "but" }); owner.send("tavern", { project: "quarry", text: "granite again" }); owner.send("quest", { id: "q1", what: "pause" })
  await owner.until("The owner's order was lost", m => m.doc?.id === "q1" && m.doc.state === "paused")
  owner.send("quest", { id: "h1", what: "resume" })
  await mem.until("A change in their God is not told", m => m.doc?.id === "h1" && m.doc.state === "asking")
  const clientId = "chat1234retry5678"
  await mem.refused("quest", { id: "h1", what: "pause", clientId }, ONLY)
  await mem.refused("quest", { id: "q1", what: "say", clientId, text: "Denied" }, "There is no such quest.")
  for (const [order, fields] of [
    ["tavern", { project: "harbor", text: "Harbor note from the same tab" }],
    ["quest", { id: "h1", what: "say", text: "Clarify the pier finish" }],
  ] as const) {
    for (const copy of [0, 1]) {
      const ack = order + copy
      mem.send(order, { ...fields, clientId, ack })
      const result = await mem.until("No " + ack, m => m.ack === ack && m)
      need(!result.wrong, "Member's " + order + " was refused: " + result.wrong)
    }
  }
  const follow = live("owner")
  const afterSend = await follow.until("No snapshot after chat", m => m.docs)
  follow.close()
  need(afterSend.tavern.filter((x: any) => x.project === "harbor" && x.from === "mem" && x.text === "Harbor note from the same tab").length === 1, "Duplicate or missing History note")
  const edit = afterSend.quest.find((q: any) => q.id === "h1")
  need(edit.words.filter((word: string) => word === "Clarify the pier finish").length === 1, "Duplicate or missing quest update")
  need(edit.events.filter((e: any) => e.what === "added" && e.decision?.actor?.name === "Mem" && e.decision.actor.role === "member" && e.why === "Clarify the pier finish").length === 1, "Missing quest actor")
  need(!mem.told.some(m => m.doc?.id === "q1"), "A member received a Quarry Q1 update")
  quiet("A change", mem.told); need(!mem.told.some(m => /^(quarry|q1|vq)$/.test(m.gone ?? "")), "A member hears of a God that is not theirs")

  // Project ownership is private to Harbor and never changes the account's global permissions.
  const outsider = live("other"), second = live("owner")
  const outside = await outsider.until("No Quarry session", m => m.docs && m)
  deepStrictEqual(outside.docs.project.map((p: any) => p.id), ["quarry"])
  const initial = await second.until("No owner session", m => m.docs?.project)
  const harbor = initial.find((p: any) => p.id === "harbor")
  deepStrictEqual(harbor.owners ?? [], [])
  need((harbor.peopleRev ?? 0) === 0, "Unexpected initial revision")
  const grant = { project: "harbor", user: "mem", role: "owner", peopleRev: 0 }
  await mem.refused("people.role", grant, ONLY)
  await outsider.refused("people.role", grant, ONLY)
  for (const bad of [
    { project: "bad/id" }, { user: "" }, { user: 1 }, { role: "admin" }, { role: undefined },
    { peopleRev: undefined }, { peopleRev: null }, { peopleRev: "0" }, { peopleRev: -1 },
    { peopleRev: 0.5 }, { peopleRev: Number.MAX_SAFE_INTEGER + 1 }, { owners: ["mem"] },
  ]) {
    const why = await owner.refused("people.role", { ...grant, ...bad })
    need(why !== ONLY && why !== "That did not work.", "Expected an explicit role refusal")
  }

  await owner.refused("people.role", { ...grant, user: "other" })
  for (const role of ["owner", "member"]) await owner.refused("people.role", { ...grant, user: "owner", role })

  const changed = (rev: number) => owner.until(`No Harbor revision ${rev}`, m => m.doc?.id === "harbor" && m.doc.peopleRev === rev && m.doc)
  owner.send("people.add", { project: "harbor", email: "out@example.invalid" })
  const joined = await changed(1)
  deepStrictEqual(joined.members.slice().sort(), ["mem", "out"])
  deepStrictEqual(joined.owners ?? [], [])
  const watch = live("out")
  await watch.until("New member cannot connect", m => m.docs)
  const compete = (page: typeof owner, user: string) => {
    page.send("people.role", { ...grant, user, peopleRev: 1, ack: user })
    return page.until("No role acknowledgement", m => m.ack === user && m)
  }
  const [a, b] = await Promise.all([compete(owner, "mem"), compete(second, "out")])
  need(!!a.wrong !== !!b.wrong, "Exactly one role change must win the revision")
  deepStrictEqual((await changed(2)).owners, [a.wrong ? "out" : "mem"])
  owner.send("people.role", { ...grant, user: a.wrong ? "mem" : "out", peopleRev: 2 })
  const both = await changed(3)
  deepStrictEqual(both.owners.slice().sort(), ["mem", "out"])
  deepStrictEqual(both.members.slice().sort(), ["mem", "out"])
  const promoted = live("mem")
  const view = await promoted.until("No project Owner session", m => m.docs && m)
  // Pending invitations belong only in the managed project's People data.
  const { expected, owners, ...publicProject } = view.docs.project[0]
  deepStrictEqual(expected, ["waiting@example.invalid"])
  deepStrictEqual(owners.slice().sort(), ["mem", "out"])
  const outsidePeople = { ...view, docs: { ...view.docs, project: [publicProject] } }
  quiet("Project Owner", outsidePeople)
  need(view.me.role === "member" && view.home === undefined, "Project ownership granted global access")
  deepStrictEqual(view.docs.project.map((p: any) => p.id), ["harbor"])
  const privateFields = /"(owners|expectedOwners|peopleRev)":/
  need(!privateFields.test(JSON.stringify(outsidePeople)), "Role metadata leaked on reconnect")
  const demote = { ...grant, user: "out", role: "member", peopleRev: 3 }
  await promoted.refused("people.role", demote, ONLY)
  await promoted.refused("people.role", { ...grant, project: "quarry", user: "other" }, ONLY)
  await promoted.refused("rent.console", { id: "rented-1", action: "command", command: "pwd" }, ONLY)
  need(await status("/media/mq1") === 404, "Project ownership opened Quarry")
  for (const user of ["owner", "mem", "out", "other", "missing"]) await promoted.refused("people.remove", { project: "harbor", user })
  for (const order of ["people.add", "people.unadd"]) {
    await promoted.refused(order, { ...invite, role: "owner" }, ONLY)
    await promoted.refused(order, { ...invite, project: "quarry" }, "There is no such workspace.")
    await promoted.refused(order, { ...invite, project: "missing" }, "There is no such workspace.")
  }
  await promoted.refused("people.remove", { project: "harbor", user: "out", owner: true }, ONLY)
  await promoted.refused("project", { id: "harbor", push: "alone" }, ONLY)
  await promoted.refused("answer", { ...answer, project: "harbor" }, ONLY)
  for (const id of ["q1", "missing"]) {
    await promoted.refused("answer", { ...answer, quest: id }, "There is no such quest.")
    await promoted.refused("quest", { id, what: "push" }, "There is no such quest.")
  }
  need(view.docs.quest.find((q: any) => q.id === "h1").may.includes("first"), "Missing project Owner queue control")
  promoted.send("quest", { id: "h1", what: "first" })
  await promoted.until("No project queue update", m => m.doc?.id === "h1" && m.doc.projectFirst && !m.doc.first)
  await promoted.refused("quest", { id: "q1", what: "first" }, "There is no such quest.")
  for (const what of ["join", "back"]) await promoted.refused("quest", { id: "h4", what }, ONLY)
  await promoted.refused("quest", { id: "h4", what: "push", project: "harbor" }, ONLY)
  owner.send("people.role", demote)
  const one = await changed(4)
  deepStrictEqual(one.owners, ["mem"])
  deepStrictEqual(one.members.slice().sort(), ["mem", "out"])
  await owner.refused("people.role", { ...grant, user: "out", peopleRev: 3 })
  await watch.refused("people.add", invite, ONLY)
  await watch.refused("quest", { id: "h1", what: "first" }, ONLY)
  await watch.refused("quest", { id: "h4", what: "push" }, ONLY)
  await watch.refused("answer", answer, ONLY)
  watch.told.length = 0
  promoted.close()

  // 9. Taken out: all is gone at once on the open page, and nothing opens any more.
  mem.told.length = 0
  owner.send("people.remove", { project: "harbor", user: "mem" })
  await mem.until("The open page keeps its role", m => m.role === "guest")
  const gone = new Set(mem.told.filter(m => m.gone).map(m => `${m.kind} ${m.gone}`))
  for (const [k, l] of Object.entries(hello.docs as Record<string, { id: string }[]>)) for (const d of l) need(gone.has(`${k} ${d.id}`) || d.id === "mem", `${k} ${d.id} stays on the open page of somebody who was taken out`)
  await mem.refused("quest", { id: "h1", what: "pause" }, ONLY)
  need(await status("/media/mh") === 404 && await status("/live") === 403 && await status("/quota") !== 200, "Somebody who was taken out still gets something")
  mem.told.length = 0
  need(!(await find("pier")).length, "Somebody who was taken out still finds something")
  const removed = await changed(5)
  deepStrictEqual(removed.owners ?? [], [])
  deepStrictEqual(removed.members, ["out"])
  await watch.until("No removal update", m => m.doc?.id === "harbor" && !m.doc.members.includes("mem"))
  quiet("Project role updates", watch.told)
  need(!privateFields.test(JSON.stringify(watch.told)), "Role metadata leaked in live updates")
  need(!outsider.told.some(m => m.doc?.id === "harbor"), "Quarry heard a Harbor update")
  watch.close(); outsider.close(); second.close()
  owner.send("people.add", { project: "harbor", email: "mem@example.invalid" })
  const back = await changed(6)
  deepStrictEqual(back.members.slice().sort(), ["mem", "out"])
  deepStrictEqual(back.owners ?? [], [])
  await owner.refused("people.role", { ...grant, peopleRev: 4 })
  await mem.refused("people.role", { ...grant, peopleRev: 6 }, ONLY)
  // The same open socket is now Owner in Harbor and Member in Quarry.
  owner.send("people.role", { ...grant, peopleRev: 6 })
  await changed(7)
  owner.send("people.role", { ...grant, project: "quarry", user: "other" })
  const quarryChanged = (rev: number) => owner.until(`No Quarry revision ${rev}`, m => m.doc?.id === "quarry" && m.doc.peopleRev === rev && m.doc)
  deepStrictEqual((await quarryChanged(1)).owners, ["other"])
  const stoneOwner = live("other")
  await stoneOwner.until("No Quarry Owner session", m => m.docs)
  stoneOwner.send("people.add", { project: "quarry", email: "mem@example.invalid" })
  deepStrictEqual((await quarryChanged(2)).members, ["other", "mem"])
  await mem.refused("people.add", { ...invite, project: "quarry" }, ONLY)
  await mem.refused("people.remove", { project: "quarry", user: "other" }, ONLY)
  await mem.refused("answer", { ...answer, quest: "q1" }, ONLY)
  await mem.refused("quest", { id: "q1", what: "push" }, ONLY)
  await stoneOwner.refused("quest", { id: "h4", what: "push" }, "There is no such quest.")
  mem.send("people.add", invite)
  deepStrictEqual((await changed(8)).expected, ["waiting@example.invalid", invite.email])
  mem.send("people.unadd", invite)
  deepStrictEqual((await changed(9)).expected, ["waiting@example.invalid"])
  mem.send("people.remove", { project: "harbor", user: "out" })
  deepStrictEqual((await changed(10)).members, ["mem"])
  mem.send("quest", { id: "h4", what: "push" })
  await owner.until("Harbor Owner could not approve release", m => m.doc?.id === "h4" && m.doc.state === "pushing")
  owner.send("project", { id: "harbor", archived: true })
  await owner.until("Harbor was not archived", m => m.doc?.id === "harbor" && m.doc.archived)
  await owner.refused("places", obsolete, unknownOrder)
  await mem.refused("people.add", invite, "There is no such workspace.")
  await mem.refused("quest", { id: "h4", what: "push" }, "There is no such quest.")
  await mem.refused("answer", answer, "There is no such quest.")
  stoneOwner.send("people.remove", { project: "quarry", user: "mem" })
  deepStrictEqual((await quarryChanged(3)).members, ["other"])
  stoneOwner.close()
  const reopened = live("owner")
  const projects = await reopened.until("No projects on reconnect", m => m.docs?.project)
  need(projects.every((p: any) => !("places" in p)), "A retired order changed a workspace")
  const restored = projects.find((p: any) => p.id === "harbor")
  deepStrictEqual(restored.owners, ["mem"])
  need(restored.peopleRev === 10, "A stale grant changed the revision")
  const quarry = projects.find((p: any) => p.id === "quarry")
  deepStrictEqual(quarry.members, ["other"])
  deepStrictEqual(quarry.owners, ["other"])
  need(quarry.peopleRev === 3, "Harbor changed Quarry's revision")
  reopened.close()
  owner.close(); mem.close()

  // 10. The quota: how much is left, and no account.
  const acct = (key: string, used: number) => ({ key, provider: "claude" as const, name: "acct-one", now: { left: 100 - used, reset: 5_000, hours: 5 }, week: { left: 100 - used, reset: 5_000, hours: 168 } })
  need(JSON.stringify(memberQuota([acct("k1", 20), acct("k2", 60)], 7)) === '{"at":7,"models":[{"id":"claude","name":"Claude","now":{"left":60,"more":5000},"week":{"left":60,"more":5000}}]}', "The quota of a member holds something else")

  // 11. The table of moves.
  const release = { by: "owner", state: "push?" } as const
  deepStrictEqual(moves(release, "mem", true), [...moves(release, "mem"), "push", "first"])
  need(moves({ by: "owner", state: "stopped" }, "mem").join() === "say,change,pause,resume,anyway,later,make" && !moves({ by: "mem", state: "push?" }, "mem").includes("push") && MOVES.push === "projectOwner", "A member may do more with a quest than decided")
  need(!moves({ by: "mem", state: "stopped", undo: { state: "taken", at: 1 } }, "mem").includes("again") && moves({ by: "mem", state: "stopped" }, "mem").includes("again") && MOVES.back === "owner", "What was taken back can be started again the usual way")
  console.log("A member sees their God and nothing else, and may do what the table says.")
} catch (e) { console.error(e); code = 1 }
app.kill(9); await app.exited
ts.close()
rmSync(home, { recursive: true, force: true })
process.exit(code)
