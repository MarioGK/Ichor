/**
 * A rented machine works hard or sleeps: it takes tests once the owned workshop is full. Only when it is full
 * another one comes, a small one, and only when the money lasts for the day. Nobody who only writes goes there, and one that
 * is hardly used takes nothing new and sleeps. Through the real loop against a made-up Agent 37.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setupReply } from "../rent-handshake-fixture.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
type Made = { id: string; status: string; type: string; metadata: Record<string, string>; resources: { cpu: number; memory: number; disk: number } }
const instances: Made[] = [], did: string[] = []
let n = 0
const away = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(r) {
    const u = new URL(r.url), [, , , id, what] = u.pathname.split("/")
    if (u.pathname.endsWith("/info/refs")) return new Response("ok")
    if (u.pathname.endsWith("/exec")) {
      const b = await r.json() as { command: string }
      return Response.json({ exit_code: 0, stdout: setupReply(b.command) ?? "@done\n", stderr: "" })
    }
    if (u.pathname === "/v1/billing") return Response.json({ balance_usd: 25, past_due: false, memory_limit_gb: 48 })
    if (u.pathname === "/v1/usage") return Response.json({ instances: [] })
    if (u.pathname.startsWith("/v1/template-builds")) return Response.json({ error: "not_found" }, { status: 404 })
    if (r.method === "GET") return Response.json({ data: instances })
    if (r.method === "POST" && !id) {
      const b = await r.json() as Omit<Made, "id" | "status">, made = { ...b, id: `i${++n}`, status: "running" }
      did.push(`create ${b.type} ${b.resources.cpu}/${b.resources.memory}`)
      instances.push(made)
      return Response.json(made)
    }
    const i = instances.find(x => x.id === id)
    if (!i) return Response.json({ error: "not_found" }, { status: 404 })
    did.push(r.method === "DELETE" ? "delete" : what!)
    if (r.method === "DELETE") instances.splice(instances.indexOf(i), 1)
    else i.status = what === "sleep" ? "sleeping" : "running"
    return Response.json(i)
  },
})

const tmp = mkdtempSync(join(tmpdir(), "ichor-rent-full-")), ac = new AbortController()
let code = 0
try {
  const at = `http://127.0.0.1:${away.port}`
  Object.assign(process.env, { ICHOR_HOME: tmp, ICHOR_ORIGIN: "https://ichor.example.test", AGENT37_URL: `${at}/v1`, AGENT37_EXEC_URL: `${at}/x`, AGENT37_KEY: "k", MODEL_URL: at, MODEL_KEY: "m", GITHUB_TOKEN: "g", ICHOR_GITHUB_URL: at })
  const store = await import("../../src/store.ts")
  const { place } = await import("../../src/servers.ts")
  const shop = await import("../../src/shop.ts")
  const { tooEarly } = await import("../../src/rent-money.ts")
  const use = await import("../../src/rent-use.ts")
  const { runElastic } = await import("../../src/elastic.ts")
  await store.openStore()

  // --- The money of a day lasts for the day ---
  const day = Date.UTC(2026, 5, 15), H = 3_600_000, x = (spent: number, more: number) => ({ day: spent, month: 1, more, day_usd: 4, month_usd: 100 })
  need(!tooEarly(x(0.5, 0.2), day + H), "At the beginning of a day nothing may be spent.")
  need(tooEarly(x(1.5, 0.2), day + H)?.limit === "pace", "A third of the day's money is gone after an hour, and one more is rented.")
  need(tooEarly(x(2.9, 0.2), day + 12 * H)?.limit === "pace" && !tooEarly(x(2.0, 0.2), day + 12 * H), "By noon more than two thirds may be gone, or less may not.")
  need(!tooEarly(x(3.7, 0.2), day + 23.9 * H), "In the evening the rest of the day's money may not be spent.")

  const models = { god: "", leader: "", party: "", judge: "", helper: "" }
  const p = store.save("project", { id: "p", name: "P", url: "https://github.com/o/p", branch: "main", rule: "any", servers: [], push: "ask", models })
  const own = (load1 = 1) => store.save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1, freeGb: 20, totalGb: 32, diskGb: 90 } })
  const loads: Record<string, number> = {}
  const rented = () => store.all("server").filter(s => s.rented)
  const tellLoads = () => { own(); for (const s of rented()) if (s.rented!.state === "awake") store.show("server", { ...store.get("server", s.id)!, load: { at: Date.now(), online: true, cores: s.rented!.size!.cpu, load1: loads[s.id] ?? 0, freeGb: s.rented!.size!.memory_gb - 1, totalGb: s.rented!.size!.memory_gb, diskGb: 30 } }) }
  store.save("settings", { id: "main", rent: { on: true, day_usd: 90, month_usd: 900, type: "performance", cpu: 8, memory_gb: 32, disk_gb: 40, idle_min: 0.005, delete_days: 3 } })
  const until = async (what: string, ok: () => unknown, ms = 8_000) => { for (let end = Date.now() + ms, late = 0; !ok(); await Bun.sleep(15)) if (Date.now() > end && ++late > 100) throw new Error(`${what}\n${JSON.stringify({ did, rents: store.get("settings", "main")?.rents, all: store.get("settings", "main")?.rent_state, rented: rented() })}`) }
  own()
  void runElastic({ tickMs: 15, patienceMs: 40, retryMs: 100, lookMs: 80, settleMs: 100, shopMs: 60, signal: ac.signal })
  let wants: string[] = []
  const got = new Map<string, NonNullable<ReturnType<typeof shop.takeShop>>>()
  const ask = setInterval(() => { tellLoads(); for (const w of wants) if (!got.has(w)) { const s = shop.takeShop(p, w); if (s) got.set(w, s) } }, 20)
  const where = (w: string) => got.get(w)?.server.id

  // --- The first one is the chosen one, and it is filled before another comes ---
  wants = ["one", "two"]
  await until("No machine comes for a test that waits.", () => got.size === 2)
  need(where("one") === "own" && did[0] === "create performance 8/32", `The first machine is not the chosen one: ${did}`)
  const big = where("two")!
  wants = ["one", "two", "three", "four", "five"]
  await until("A machine with free cores does not take more tests.", () => got.size === 5)
  need(["three", "four", "five"].every(w => where(w) === big) && did.filter(d => d.startsWith("create")).length === 1, `They are elsewhere: ${[...got].map(([w, s]) => `${w} ${s.server.id}`)}`)
  loads[big] = 7.5
  await Bun.sleep(80)
  need(!shop.shopSpare(p) && !shop.shopFree(p), "A machine whose cores are busy still takes tests.")

  // --- When it is full a small one comes beside it, which is more work for the money ---
  wants.push("six")
  await until("No second machine comes although the first is full.", () => got.has("six"))
  need(did.filter(d => d.startsWith("create")).join(",") === "create performance 8/32,create vm 4/16" && store.get("server", where("six")!)!.rented!.more, `The second is not a small one: ${did}`)

  // --- Too early in the day the second one waits, and it is said why ---
  got.get("six")!.leave(); got.delete("six")
  wants = wants.filter(w => w !== "six")
  await until("The small one does not sleep without work.", () => rented().some(s => s.rented!.more && s.rented!.state === "asleep"))
  store.save("settings", { ...store.get("settings", "main")!, rent: { ...store.get("settings", "main")!.rent, day_usd: 0.4, month_usd: 900 } })
  loads[big] = 7.5
  wants.push("seven")
  const early = tooEarly({ day: 0, month: 0, more: 0.032 + 0.162, day_usd: 0.4, month_usd: 900 })
  if (early) await until("It is not said that the money has to last.", () => store.get("settings", "main")?.rents?.p?.state?.limit === "pace")
  else await until("The second one does not come although the money lasts.", () => got.has("seven"))
  wants = wants.filter(w => w !== "seven")
  got.get("seven")?.leave(); got.delete("seven")
  store.save("settings", { ...store.get("settings", "main")!, rent: { ...store.get("settings", "main")!.rent, day_usd: 90 } })

  // --- Who only writes stays at home, unless there is no memory ---
  loads[big] = 0
  await Bun.sleep(60)
  const placed = () => { const s = place(p, undefined, "claudeAgent/x", undefined, true); return "full" in s ? s.full : s.id }
  need(placed() === "own", `Somebody who writes goes to a rented machine: ${placed()}`)

  // --- Hardly used: it takes nothing new, and sleeps when its agent is done ---
  await until("Who stopped asking still counts as waiting.", () => !shop.shopWaiting().length)
  await until("The small one stays awake without work.", () => rented().every(s => !s.rented!.more || s.rented!.state === "asleep"))
  use.timing.latelyMs = 300
  const run = { server: big, thread: "t", link: "", model: "claudeAgent/x", started: Date.now() }
  store.save("quest", { id: "q", n: 1, project: "p", title: "", goal: "", state: "judging", round: 1, at: 1, judge: run } as never)
  wants = []
  for (const s of got.values()) s.leave()
  got.clear()
  await until("One that is hardly used goes on as if it were not.", () => store.get("server", big)?.rented?.drain && !store.get("server", big)!.on)
  need(store.get("server", big)!.rented!.state === "awake", "Its agent is cut off in the middle.")
  // Work that waits opens it again at once, because it is awake and paid.
  const first = shop.takeShop(p, "at home", "own")!
  wants = ["again"]
  await until("It stays closed although a test waits.", () => where("again") === big)
  wants = []
  got.get("again")!.leave(); got.clear(); first.leave()
  store.save("quest", { ...store.get("quest", "q")!, judge: { ...run, ended: Date.now() } })
  await until("It does not sleep when nobody needs it.", () => store.get("server", big)?.rented?.state === "asleep" || !store.get("server", big))
  need(use.usedSince(0).some(u => u.server === big && u.tests >= 5 && u.awake_ms > 0), `It is not written down how it was used: ${JSON.stringify(use.usedSince(0))}`)

  // --- There is an image now: a machine from before it finishes its test, takes nothing new, and the next one comes from the image ---
  const home = shop.takeShop(p, "at home", "own")!
  wants = ["long"]
  await until("No machine for a long test.", () => where("long") && where("long") !== "own")
  const before = where("long")!
  store.save("settings", { ...store.get("settings", "main")!, rent_images: { shared: { use: "ichor-tools@2", mark: "m", at: Date.now(), tested: Date.now(), tried: Date.now() } } })
  await until("A machine without the image goes on taking tests.", () => store.get("server", before)?.rented?.drain && !store.get("server", before)!.on)
  need(got.has("long") && store.get("server", before)!.rented!.state === "awake", "Its test is cut off.")
  wants = ["long", "next"]
  await until("The next test gets no machine from the image.", () => { const at_ = where("next"); return at_ && (at_ === "own" || store.get("server", at_)!.rented!.from === "ichor-tools@2") })
  wants = []
  for (const s of got.values()) s.leave()
  got.clear()
  home.leave()
  await until("The old one is not given back.", () => !store.get("server", before))

  // --- Two from before a newer image: only one is emptied at a time, and a sleeping old one is not woken for new work ---
  const home3 = shop.takeShop(p, "at home", "own")!
  wants = ["old one"]
  await until("No machine for the first old one.", () => where("old one"))
  loads[where("old one")!] = 7.5
  wants = ["old one", "old two"]
  await until("No machine for the second old one.", () => where("old two"))
  const olds = [where("old one")!, where("old two")!]
  need(olds[0] !== olds[1], "Both are on one machine already.")
  store.save("settings", { ...store.get("settings", "main")!, rent_images: { shared: { use: "ichor-tools@3", mark: "n", at: Date.now(), tested: Date.now(), tried: Date.now() } } })
  await until("No old one is emptied.", () => olds.some(o => store.get("server", o)!.rented!.drain))
  await Bun.sleep(200)
  need(olds.filter(o => store.get("server", o)!.rented!.drain).length === 1, "Both are emptied at once, and the tests have no place.")
  wants = []
  for (const s of got.values()) s.leave()
  got.clear(); home3.leave()
  await until("The old ones stay.", () => olds.every(o => !store.get("server", o)))

  // --- Two that share what fits into one: the emptier one finishes its test, takes nothing new, and sleeps ---
  const home2 = shop.takeShop(p, "at home", "own")!
  wants = ["left"]
  await until("No machine for the first of two.", () => where("left"))
  loads[where("left")!] = 7.5
  wants = ["left", "right"]
  await until("No machine for the second of two.", () => where("right"))
  const [left, right] = [where("left")!, where("right")!]
  need(left !== right, "Both are on one machine already.")
  loads[left] = 1.5; loads[right] = 0.8
  await until("Both stay open although one is enough.", () => store.get("server", right)!.rented!.drain && !store.get("server", right)!.on)
  need(got.has("right") && store.get("server", right)!.rented!.state === "awake" && store.get("server", left)!.on, "The wrong one is given up, or its test is cut off.")
  wants = []
  for (const s of got.values()) s.leave()
  got.clear(); home2.leave()
  clearInterval(ask)
  ac.abort()
  console.log(`Rented machines work hard or sleep: ${did.join(", ")}.`)
} catch (e) {
  console.error(e)
  code = 1
} finally {
  away.stop(true)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(code)
}
