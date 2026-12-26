/**
 * Proofs that run on a rented machine: what passes there counts, what fails there counts only when an own server says the
 * same. The made-up Agent 37 really runs the commands, in a home of its own and with a mark that it is another machine.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
if (!process.env.RENT_PROOF) {
  const dir = mkdtempSync("/tmp/ichor-rent-proof-")
  const p = Bun.spawn([process.execPath, import.meta.path], { stdout: "inherit", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: join(dir, "own"), ICHOR_HOME: join(dir, "ichor"), T3CODE_HOME: join(dir, "t3"), ICHOR_TEST: "1", RENT_PROOF: dir } })
  const c = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(c)
}
const root = process.env.RENT_PROOF, own = join(root, "own"), far = join(root, "far")
let code = 0
const ran: string[] = [], kids: { kill: (s?: number) => void }[] = []
const away = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(r) {
  const { command } = await r.json() as { command: string }
  const p = Bun.spawn(["sh", "-c", command], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: far, RENTED: "1" } })
  kids.push(p)
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  ran.push(command.slice(0, 40))
  return Response.json({ exit_code: await p.exited, stdout, stderr })
} })
try {
  for (const h of [own, far]) { mkdirSync(h, { recursive: true }); writeFileSync(join(h, ".gitconfig"), "[user]\n\tname = T\n\temail = t@localhost\n[init]\n\tdefaultBranch = main\n") }
  Object.assign(process.env, { AGENT37_KEY: "k", AGENT37_EXEC_URL: `http://127.0.0.1:${away.port}/v1` })
  const git = (...a: string[]) => { const r = Bun.spawnSync(["git", ...a], { cwd: join(root, "work"), stdout: "pipe", stderr: "pipe", env: process.env }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim() }
  mkdirSync(join(root, "work"))
  Bun.spawnSync(["git", "init", "-q", "--bare", join(root, "o.git")], { env: process.env })
  git("init", "-q"); writeFileSync(join(root, "work", "a"), "a\n"); git("add", "."); git("commit", "-qm", "one"); git("push", "-q", join(root, "o.git"), "HEAD:main")
  const commit = git("rev-parse", "HEAD")

  const { prove, timing } = await import("../../src/proving.ts")
  const { save, show, get } = await import("../../src/store.ts")
  const { shopJobs, takeAgain, takeShop } = await import("../../src/shop.ts")
  timing.shopMs = 50
  const models = { god: "", leader: "", party: "", judge: "", helper: "" }
  save("settings", { id: "main", rent: { on: true, most: 1, day_usd: 1, month_usd: 1, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 1, delete_days: 1 } })
  const p = save("project", { id: "p", name: "P", url: join(root, "o.git"), branch: "main", rule: "any", servers: [], push: "ask", models })
  const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  save("server", { id: "own", ssh: null, on: true, load: load() })
  save("server", { id: "far", ssh: null, on: true, load: load(), rented: { instance: "i1", state: "awake", made: Date.now(), project: "p", shop: true } })
  const renew = setInterval(() => { for (const id of ["own", "far"]) show("server", { ...get("server", id)!, load: load() }) }, 500)

  // A rented machine that is awake costs money, so it is taken first. Then the own workshop is taken too, and the proofs go to the rented one.
  const paid = takeShop(p, "something first")!, busy = takeShop(p, "something else", "own")!
  need(paid.server.id === "far" && busy.server.id === "own", `The rented machine is not the first one: ${paid.server.id}, ${busy.server.id}`)
  paid.leave()
  const all = prove(p, { commit, wants: [{ run: "echo fine" }, { run: '[ -z "$RENTED" ] && echo here' }, { run: "echo wrong; exit 3" }, { run: `f="${root}/once-\${RENTED:-own}"; [ -e "$f" ] && echo steady || { touch "$f"; exit 1; }` }] })
  // The preparing, and each of the three commands.
  for (const end = Date.now() + 40_000; ran.length < 8 && Date.now() < end;) await Bun.sleep(50)
  need(ran.length >= 8, `Not everything ran on the rented machine: ${ran.length}`)
  // The own server has its job all the time. When this waited for it, the rented machine stood locked and idle for up to 20 minutes.
  const res = await Promise.race([all, Bun.sleep(30_000).then(() => { throw new Error("What failed on the rented machine waits behind the job of the own server.") })])
  const third = takeShop(p, "third")
  need(third?.server.id === "far", "The rented machine is free as soon as the answer is there.")
  for (const s of ["far", "own"]) shopJobs().filter(j => j.server === s).length || need(false, `Nothing works on ${s}.`)
  if ("wait" in res) throw new Error(`It waits: ${res.wait}`)
  const [fine, differs, wrong, once] = res.proofs
  need(once!.state === "ok" && once!.now!.server === "far", `What only failed once needs an own server: ${JSON.stringify(once)}`)
  need(fine!.state === "ok" && fine!.now!.server === "far", `What passes there does not count: ${JSON.stringify(fine)}`)
  need(differs!.state === "ok" && differs!.now!.server === "own" && differs!.now!.last === "here", `Something that only fails on the rented machine is a fault: ${JSON.stringify(differs)}`)
  need(wrong!.state === "bad" && wrong!.now!.server === "own" && wrong!.now!.code === 3, `A real fault is not one: ${JSON.stringify(wrong)}`)
  // From the image it has the tools of our servers: the same words twice are a fault of the work, and no own server is asked. What was only slow is.
  save("server", { ...get("server", "far")!, rented: { ...get("server", "far")!.rented!, from: "ichor-tools@1" } })
  const same = await prove(p, { commit, on: get("server", "far")!, wants: [{ run: "echo error: a wrong word; exit 5" }, { run: "echo error: Timed out waiting for: the page; exit 6" }] })
  if ("wait" in same) throw new Error(`It waits: ${same.wait}`)
  need(same.proofs[0]!.state === "bad" && same.proofs[0]!.now!.server === "far", `A clear fault is tried a third time: ${JSON.stringify(same.proofs[0])}`)
  need(same.proofs[1]!.state === "bad" && same.proofs[1]!.now!.server === "own", `What was only slow there counts at once: ${JSON.stringify(same.proofs[1])}`)
  busy.leave()
  third!.leave()
  need(takeShop(p, "after", "own")?.server.id === "own", "The workshop of the own server is free again.")
  const places = [takeAgain(p), takeAgain(p), takeAgain(p)]
  need(places[0]?.server.id === "own" && places[1]?.server.id === "own" && !places[2], "Two at once are tried again on an own server, not more, and never on a rented one.")
  places[0]!.leave(); places[0]!.leave()
  need(takeAgain(p) && !takeAgain(p), "Leaving twice frees one place only.")
  // A release of Ichor cuts the connection. The command goes on there, and who asks again gets its result instead of a second run.
  const lasting = { run: `echo x >> "${root}/count"; sleep 6; echo survived` }
  const cut = prove(p, { commit, wants: [lasting], on: get("server", "far")!, stay: true })
  for (const end = Date.now() + 20_000; !existsSync(join(root, "count")) && Date.now() < end;) await Bun.sleep(50)
  kids.at(-1)!.kill(9)
  need("wait" in await cut, "A cut connection is no answer.")
  const later = await prove(p, { commit, wants: [lasting], on: get("server", "far")!, stay: true })
  need("proofs" in later && later.proofs[0]!.state === "ok" && later.proofs[0]!.now!.last === "survived", `It is lost with the connection: ${JSON.stringify(later)}`)
  need(readFileSync(join(root, "count"), "utf8") === "x\n", "It ran a second time.")
  clearInterval(renew)
  console.log("Proofs on a rented machine: passed counts, failed only when an own server says the same.")
} catch (e) { console.error(e); code = 1 } finally { away.stop(true) }
process.exit(code)
