/**
 * Each workspace rents for itself: its own limits, its own key, its own trouble. Through the real loop against a made-up
 * Agent 37 with several accounts, which writes down the key of every call. Also a key that is changed while a machine
 * works, one that is refused, a restart in the middle of making a machine, and a search for the keys where they do not belong.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { setupReply } from "../rent-handshake-fixture.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const again = process.argv[2]
const tmp = again ? process.env.ICHOR_HOME! : mkdtempSync(join(tmpdir(), "ichor-rent-each-"))
const K = { shared: "shared-key-0000", a: "own-key-of-a-1111", a2: "own-key-of-a-2222", b: "own-key-of-b-3333", twin: "twin-key-of-b-4444", wrong: "wrong-key-5555" }

type Made = { id: string; status: string; type: string; name: string; metadata: Record<string, string>; resources: { cpu: number; memory: number; disk: number } }
type Account = { made: Made[]; balance: number }
/** Two keys can belong to one account. */
const accounts: Record<string, Account> = {}
const of: Record<string, string> = { [K.shared]: "S", [K.a]: "A", [K.a2]: "A2", [K.b]: "B", [K.twin]: "B" }
const refused = new Set<string>()
const calls: { key: string; what: string; id?: string }[] = [], sent: string[] = []
let mute = false, hold: Promise<void> | undefined, n = 0

const away = again ? undefined : Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r) {
    const u = new URL(r.url)
    if (u.pathname.endsWith("/info/refs")) return new Response("ok")
    const key = r.headers.get("x-agent37-key") ?? r.headers.get("authorization")?.slice(7) ?? "", at = of[key]
    // An answer that repeats the key must not carry it on.
    // Only the new credential under test fails. Background billing for other accounts continues.
    if (mute && key === K.a) return Response.json({ error: { code: "down", message: `no service for ${key}` } }, { status: 500 })
    if (!at || refused.has(key)) return Response.json({ error: { code: "invalid_api_key", message: `unknown key ${key}` } }, { status: 401 })
    const acc = accounts[at] ??= { made: [], balance: 25 }
    const [, , , id, what = r.method === "DELETE" ? "delete" : ""] = u.pathname.split("/")
    if (u.pathname.endsWith("/exec")) {
      const found = acc.made.some(i => i.id === id), body = await r.text()
      calls.push({ key, what: "exec", id }); sent.push(body)
      if (!found) return Response.json({ error: "not_found" }, { status: 404 })
      const setup = setupReply(JSON.parse(body).command)
      if (setup) return Response.json({ exit_code: 0, stdout: setup, stderr: "" })
      return Response.json({ exit_code: 0, stdout: "@load 0.1 8 0 100 1 200\n@mem 30000000 32000000\n@disk 40000000\n@t3 200\n@done\n", stderr: "" })
    }
    if (u.pathname === "/v1/billing") { calls.push({ key, what: "billing" }); return Response.json({ balance_usd: acc.balance, past_due: false, memory_limit_gb: 100 }) }
    if (u.pathname === "/v1/usage") return Response.json({ instances: [] })
    if (u.pathname.startsWith("/v1/template-builds")) return Response.json({ error: "not_found" }, { status: 404 })
    if (r.method === "GET") return Response.json({ data: acc.made })
    if (!id) {
      const b = await r.json() as Made
      calls.push({ key, what: "create", id: b.metadata.project }); sent.push(JSON.stringify(b))
      const i: Made = { ...b, id: `i${++n}`, status: "running" }
      acc.made.push(i)
      await hold
      return Response.json(i)
    }
    const i = acc.made.find(x => x.id === id)
    calls.push({ key, what, id })
    if (!i) return Response.json({ error: "not_found" }, { status: 404 })
    if (what === "delete") acc.made.splice(acc.made.indexOf(i), 1)
    else i.status = what === "sleep" ? "sleeping" : "running"
    return Response.json(i)
  },
})

const ac = new AbortController()
let code = 0
const output: string[] = []
for (const k of ["log", "error", "warn"] as const) { const f = console[k]; console[k] = (...x: unknown[]) => { output.push(x.map(String).join(" ")); if (process.env.LOUD || k === "log") f(...x) } }
const ts = again ? undefined : fakeTs()
try {
  if (!again) {
    const at = `http://127.0.0.1:${away!.port}`
    Object.assign(process.env, { ICHOR_HOME: tmp, ICHOR_ORIGIN: "https://ichor.example.test", AGENT37_URL: `${at}/v1`, AGENT37_EXEC_URL: `${at}/x`, AGENT37_KEY: K.shared, MODEL_URL: at, MODEL_KEY: "m", GITHUB_TOKEN: "g", ICHOR_GITHUB_URL: at, ...ts!.env })
  }
  const { privateTable, settledPrivate } = await import("../../src/private-store.ts")
  const store = await import("../../src/store.ts")
  const servers = await import("../../src/servers.ts")
  const keys = await import("../../src/rent-keys.ts")
  const orders = await import("../../src/rent-orders.ts")
  const elastic = await import("../../src/elastic.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const { RENT_WAITS } = await import("../../src/rent-words.ts")
  const { say } = await import("../../src/status.ts")
  const a37 = await import("../../src/agent37.ts")
  await store.openStore()

  const rents = (id: string) => store.get("settings", "main")?.rents?.[id]
  const all = () => store.get("settings", "main")!.rent_state!
  const of_ = (id: string) => store.all("server").filter(s => s.rented?.project === id)
  const until = async (what: string, ok: () => unknown, ms = 6_000) => { for (let end = Date.now() + ms, late = 0; !ok(); await Bun.sleep(10)) if (Date.now() > end && ++late > 100) throw new Error(`${what}\n${JSON.stringify({ calls: calls.slice(-12), rents: store.get("settings", "main")?.rents, all: store.get("settings", "main")?.rent_state, servers: store.all("server").filter(s => s.rented) }, null, 1)}`) }
  const fast = { tickMs: 10, patienceMs: 20, retryMs: 80, lookMs: 50, settleMs: 120 }
  const models = { god: "", leader: "", party: "", judge: "", helper: "" }
  let wants: Project[] = []
  const own = () => store.save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 1, load1: 4, freeGb: 1, totalGb: 8, diskGb: 50 } })
  /** What `watchServers` does: an awake machine says how much room it has. */
  const calm = (id: string) => { for (const s of of_(id)) if (s.rented!.state === "awake" && s.on) store.show("server", { ...store.get("server", s.id)!, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 30, totalGb: 32, diskGb: 40 } }) }
  const keep = setInterval(() => { own(); for (const p of store.all("project")) calm(p.id); for (const p of wants) servers.place(p) }, 15)
  const ready = (id: string) => of_(id).some(s => s.rented!.state === "awake" && s.on)

  if (again) {
    // --- After a restart, in a new process with the same data ---
    void elastic.runElastic({ ...fast, signal: ac.signal })
    await until("The machine that was being made is not found again.", () => of_("a")[0]?.rented?.instance)
    need(rents("a")!.state!.month_usd >= Number(process.env.SPENT), "What was spent is forgotten after a restart.")
    need(keys.keyNow("a").own && of_("a")[0]!.rented!.key === keys.keyNow("a").id, "The machine or the workspace lost its key.")
    await until("It does not go to sleep.", () => of_("a")[0]?.rented?.state === "asleep")
    clearInterval(keep); ac.abort()
    console.log("restarted well")
    process.exit(0)
  }

  const project = (id: string) => store.save("project", { id, name: id.toUpperCase(), url: `https://github.com/o/${id}`, branch: "main", rule: "any", servers: [], push: "ask", models })
  const a = project("a"), b = project("b"), c = project("c")
  own()
  orders.setRent({ on: true, day_usd: 1, month_usd: 10, all_day_usd: 100, all_month_usd: 1_000, idle_min: 10 })
  const loop = elastic.runElastic({ ...fast, signal: ac.signal })

  // --- Keys are tried when they are entered ---
  const enter = async (project: string, key: unknown) => (await orders.setRentKey({ project, key })).rentKey
  const wrong = await enter("a", K.wrong)
  need(!wrong.ok && wrong.why === "Agent 37 does not know this key. Nothing was saved." && !keys.keyNow("a").own, `A wrong key: ${JSON.stringify(wrong)}`)
  mute = true
  need((await enter("a", K.a)).why === "Agent 37 does not answer right now. Nothing was saved." && !keys.keyNow("a").own, "No answer is not said.")
  mute = false
  for (const bad of ["short", "has a space in it", "with\nnewline-123", "ümlaut-key-1234", 7, "x".repeat(501)]) need(!(await enter("a", bad)).ok, `${JSON.stringify(bad)} is taken as a key.`)
  need((await enter("a", ` ${K.a}\n`)).ok && keys.keyNow("a").key === K.a, "A good key is not taken.")
  const first = keys.keyNow("a").id
  need((await enter("a", K.a)).ok && keys.keyNow("a").id === first, "The same key again makes a new one.")
  need((await enter("b", K.b)).ok && JSON.stringify(rents("b")?.key) === '{"own":true}', "The settings do not say that there is an own key.")
  need(keys.keyOf("no-such-id") === undefined, "An unknown key gives another one.")

  // --- Each with its own key and limits ---
  orders.setRentOf({ project: "b", day_usd: 0.0001 })
  wants = [a, b, c]
  await until("Two workspaces do not get their machines while a third is at its limit.", () => ready("a") && ready("c") && rents("b")?.state?.limit === "day")
  const made = calls.filter(x => x.what === "create")
  need(made.length === 2 && made.find(x => x.id === "a")!.key === K.a && made.find(x => x.id === "c")!.key === K.shared, `Made with the wrong key: ${JSON.stringify(made)}`)
  need(rents("b")!.state!.why === "This workspace has used the limit for one day (0 USD) for rented machines. It goes on tomorrow." && !rents("b")!.state!.owner, `The day limit: ${rents("b")!.state!.why}`)
  need(!rents("a")?.state?.why && !all().why, `The limit of one is told of others: ${all().why}`)
  const full = servers.place(b)
  need("full" in full && full.full === RENT_WAITS.day && !/\d/.test(full.full), `A quest of it does not say why it waits: ${JSON.stringify(full)}`)
  const quest = { id: "qb", n: 1, project: "b", title: "T", goal: "", state: "working" as const, round: 1, at: 1, why: RENT_WAITS.day, events: [{ at: 1, what: "waits" as const, cause: "room" as const, why: RENT_WAITS.day }] }
  need(say(quest, []).now === RENT_WAITS.day, `The page says something else: ${say(quest, []).now}`)
  const money = () => openNeeds({ quests: [quest], tasks: [], messages: [], projects: store.all("project"), rooms: [], users: [], settings: store.get("settings", "main") } as never).filter(x => x.kind === "money")
  need(!money().length, "The limit of a day calls for the owner.")
  orders.setRentOf({ project: "b", day_usd: null, month_usd: 0.0001 })
  await until("The limit of a month is not said.", () => rents("b")?.state?.limit === "month")
  need(rents("b")!.state!.owner && money().length === 1 && money()[0]!.title === "B: its limit for rented machines this month is reached" && money()[0]!.url === "/#w/b/setup", `The owner is not called: ${JSON.stringify(money())}`)
  orders.setRentOf({ project: "b", month_usd: null, on: false })
  await until("One that rents nothing still says something.", () => !rents("b")?.state?.why && !rents("b")?.state?.limit)
  orders.setRentOf({ project: "b", on: null })
  need(rents("b")?.own === undefined, "What was taken back is still there.")
  await until("It gets no machine after its limit is gone.", () => ready("b"))
  need(calls.filter(x => x.what === "create").at(-1)!.key === K.b, "It is made with the wrong key.")

  // --- Sizes ---
  for (const [x, ok] of [[{ cpu: 8, memory_gb: 32, disk_gb: 40, type: "performance" }, true], [{ cpu: 8, memory_gb: 32, type: "default" }, false], [{ cpu: 3 }, false], [{ disk_gb: 500 }, false]] as const) {
    let said = ""
    try { orders.setRentOf({ project: "c", ...x }) } catch (e) { said = (e as Error).message }
    need(!said === ok, `${JSON.stringify(x)}: ${said || "taken"}`)
  }
  orders.setRentOf({ project: "c", cpu: null, memory_gb: null, disk_gb: null, type: null })

  // --- A machine is never offered to another workspace ---
  await Bun.sleep(80)
  wants = []
  for (const id of ["a", "b", "c"]) calm(id)
  for (const p of [a, b, c]) { const s = servers.place(p, undefined, undefined, undefined, true); need(!("full" in s) && s.rented?.project === p.id, `${p.id} does not get its own machine.`) }

  // --- The key is changed while an agent works there ---
  const old = of_("a")[0]!, instance = old.rented!.instance
  const task = store.save("task", { id: "t", quest: "qa", n: 1, title: "", brief: "", after: [], tries: 1, state: "running", run: { server: old.id, thread: "th", link: "", model: "claudeAgent/x", started: Date.now() } })
  store.save("quest", { ...quest, id: "qa", project: "a", why: undefined, events: [] } as never)
  const from = calls.length
  const changed = await enter("a", K.a2)
  need(changed.ok && changed.old === 1 && rents("a")?.key?.old === 1, `It is not said that a machine still has the old key: ${JSON.stringify(changed)}`)
  calm("a")
  need("full" in servers.place(a, undefined, undefined, undefined, true), "New work goes to a machine with an old key.")
  await Bun.sleep(150)
  need(of_("a")[0]?.rented?.state === "awake", "The work on a machine with an old key is cut off.")
  need(keys.keyOf(old.rented!.key) === K.a, "The old key is gone while a machine needs it.")
  store.save("task", { ...task, state: "done", run: { ...task.run!, ended: Date.now() } })
  await until("The machine with the old key is not ended when its work is done.", () => !of_("a").length)
  const later = calls.slice(from).filter(x => x.id === instance)
  need(later.some(x => x.what === "sleep") && later.some(x => x.what === "delete") && later.every(x => x.key === K.a), `Not every call for it used its own key: ${JSON.stringify(later)}`)
  await until("The settings still speak of an old key.", () => !rents("a")?.key?.old)
  need(keys.keyOf(old.rented!.key) === undefined, "The old key is kept although nothing needs it.")
  const bytes = JSON.stringify(privateTable("rent_keys").all())
  need(!bytes.includes(K.a) && bytes.includes(K.a2), "The old key can still be read in the private store.")

  // --- A key that Agent 37 refuses ---
  wants = [b, c]
  refused.add(K.b)
  await until("A refused key is not said.", () => rents("b")?.state?.owner && rents("b")!.state!.why!.includes("does not know the key of this workspace"))
  need(of_("b").length === 1 && of_("c").length === 1 && !all().why, "A refused key removes a machine or troubles others.")
  need(money()[0]?.title === "B: Agent 37 refuses its key", `The owner is not called for the key: ${JSON.stringify(money())}`)
  // Another key of the same account shows the same machine, so it takes it over.
  const at = of_("b")[0]!.rented!.instance
  need((await enter("b", K.twin)).ok, "The second key of the account is refused.")
  await until("The machine does not get the key that works.", () => of_("b")[0]?.rented?.key === keys.keyNow("b").id)
  need(of_("b").length === 1 && of_("b")[0]!.rented!.instance === at && accounts.B!.made.length === 1, "The machine is there twice.")

  // --- An old key that is refused, and nothing else reaches the machine ---
  orders.dropRentKey({ project: "b" })
  refused.add(K.twin)
  await until("It is not said which machine the owner has to end.", () => rents("b")?.key?.why?.includes(`cannot end ${at}`))
  need(of_("b").some(s => s.rented!.instance === at), "The document of a machine that may still cost money is gone.")
  elastic.forgetMachine(of_("b").find(s => s.rented!.instance === at)!.id)
  let kept = ""
  try { elastic.forgetMachine(of_("c")[0]!.id) } catch (e) { kept = (e as Error).message }
  need(kept.includes("Stop renting"), "A machine that Ichor can end itself may be forgotten.")

  // --- All together ---
  wants = [a]
  orders.setRent({ all_day_usd: 0.0001 })
  await until("The limit for all together is not kept.", () => all().why?.startsWith("All workspaces together have used the limit for one day") && of_("c").every(s => s.rented!.state === "asleep"))
  const none = () => { const s = servers.place(a); return !of_("a").length && "full" in s && s.full === RENT_WAITS.all }
  await until("Something is made above the limit for all.", none)
  orders.setRent({ all_day_usd: 100 })

  // --- Stop all, with several keys ---
  wants = [a, c]
  await until("They do not come back.", () => ready("a") && ready("c") && !all().why)
  wants = []
  await elastic.stopAll()
  need([...of_("a"), ...of_("c")].every(s => s.rented!.state === "asleep") && accounts.A2!.made[0]!.status === "sleeping" && accounts.S!.made[0]!.status === "sleeping", "Stop all does not reach the machines of every key.")
  elastic.go()

  // --- A restart in the middle of making a machine ---
  let open = () => {}
  hold = new Promise(r => { open = r })
  const before = of_("a").length
  for (const s of of_("a")) store.remove("server", s.id)
  accounts.A2!.made.length = 0
  wants = [a]
  await until("Nothing is ordered.", () => of_("a").length === 1 && accounts.A2!.made.length === 1)
  need(before === 1 && !of_("a")[0]!.rented!.instance && of_("a")[0]!.rented!.key === keys.keyNow("a").id, "It is not written down before it is ordered whose it is.")
  clearInterval(keep); ac.abort()
  const spent = rents("a")!.state!.month_usd
  await store.settled(2_000)
  await settledPrivate(2_000)
  const p = Bun.spawn([process.execPath, import.meta.path, "again"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, SPENT: `${spent}` } })
  const [so, se] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  need(await p.exited === 0 && so.includes("restarted well"), `After a restart: ${so}\n${se.slice(-1500)}`)
  output.push(so, se)
  need(accounts.A2!.made.length === 1, "A restart makes a second machine.")
  open()

  // --- The keys are nowhere else ---
  const files: string[] = []
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const path = join(dir, f); if (statSync(path).isDirectory()) walk(path); else files.push(path) } }
  walk(tmp)
  need(files.length > 0, "Nothing was searched.")
  const dbFiles = files.filter(f => /\.db(-wal|-shm)?$/.test(f))
  need(dbFiles.length === 0, `Unexpected SQLite files on disk: ${dbFiles.join(", ")}`)
  const places = [...files.map(f => [f, readFileSync(f, "latin1")] as const), ["the output", output.join("\n")] as const, ["what was sent to machines", sent.join("\n")] as const, ["the documents", JSON.stringify([store.all("settings"), store.all("server")])] as const]
  for (const key of Object.values(K)) for (const [where, text] of places) need(!text.includes(key) && !text.includes(btoa(key)), `The key ${key.slice(0, 8)}… stands in ${where}.`)
  need((await a37.exec("i-unknown", "true")).err === "Ichor does not know this machine.", "A command goes to a machine that nobody knows.")
  await Promise.race([loop, Bun.sleep(500)])
  console.log(`Each workspace rents for itself: ${calls.length} calls, each with the right key; searched ${files.length} files.`)
} catch (e) {
  console.error(e)
  if (!process.env.LOUD) process.stderr.write(`${e instanceof Error ? e.stack : e}\n${output.slice(-6).join("\n")}\n`)
  code = 1
} finally {
  away?.stop(true)
  ts?.close()
  if (!again) rmSync(tmp, { recursive: true, force: true })
  process.exit(code)
}
