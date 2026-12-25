/**
 * Spreads work over three made-up servers like the real ones: even by strength, away from a full, hot or switched-off one
 * between two turns, to a new one at once, never back and forth, and what a lost server still runs is ended when it returns.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
// Again in a child whose home and programs are made up, so that the real T3 Code of this server is never asked.
if (!process.env.ICHOR_SPREAD) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-spread-"))
  const p = Bun.spawn([process.execPath, import.meta.path], { stdout: "inherit", stderr: "inherit", env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, ICHOR_HOME: join(dir, "ichor"), T3CODE_HOME: join(dir, "none"), ICHOR_TEST: "1", ICHOR_SPREAD: dir } })
  const c = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(c)
}
const tmp = process.env.ICHOR_SPREAD
let code = 0
try {
  // A made-up T3 Code that writes down what it is asked.
  mkdirSync(join(tmp, "bin"))
  writeFileSync(join(tmp, "bin", "t3"), `#!/bin/sh\necho "$@" >> ${tmp}/asked\n[ "$2" = settle ] && exit 0\necho '{}'\n`, { mode: 0o755 })
  writeFileSync(join(tmp, ".bash_profile"), `export PATH="${tmp}/bin:$PATH"\n`)
  need(Bun.spawnSync(["bash", "-lc", "command -v t3"], { env: process.env }).stdout.toString().trim() === `${tmp}/bin/t3`, "The made-up T3 Code is not the one that is found.")
  const store = await import("../../src/store.ts")
  const servers = await import("../../src/servers.ts")
  const spread = await import("../../src/spread.ts")
  const behind = await import("../../src/behind.ts")
  await store.openStore()

  const models = { god: "", leader: "", party: "", judge: "", helper: "" }
  const p = store.save("project", { id: "p", name: "P", url: "https://github.com/a/b", branch: "main", rule: "any", servers: [], push: "ask", models })
  type L = { cores: number; load1: number; freeGb: number; totalGb: number; diskGb?: number; online?: boolean }
  const server = (id: string, l: L, on = true) => store.save("server", { id, ssh: null, on, load: { at: Date.now(), online: true, diskGb: 100, ...l } })
  const calm = { gamma: { cores: 46, load1: 4, freeGb: 30, totalGb: 39 }, delta: { cores: 16, load1: 1.5, freeGb: 25, totalGb: 31 }, small: { cores: 8, load1: 0.5, freeGb: 14, totalGb: 16 } }
  let n = 0
  const run = (at: string, quest = `q${n}`) => {
    n++
    const r = { server: at, thread: `t${n}`, link: "", model: "claudeAgent/x", branch: `b${n}`, started: Date.now() }
    if (!store.get("quest", quest)) store.save("quest", { id: quest, n, project: "p", title: "", goal: "", state: "working", round: 1, at: 0 } as never)
    store.save("task", { id: `k${n}`, quest, n, title: "", brief: "", after: [], tries: 1, state: "running", run: r })
    return r
  }
  const clear = () => { for (const t of store.all("task")) store.remove("task", t.id) }
  const placed = (quest?: string) => { const s = servers.place(p, quest); if ("full" in s) throw new Error(s.full); return s.id }
  const fill = (many: number, quest?: string) => { const c: Record<string, number> = {}; for (let i = 0; i < many; i++) { const at = placed(quest ?? `new${n}`); run(at, quest); c[at] = (c[at] ?? 0) + 1 } return c }

  // Two servers, then a third one: each gets work by its strength.
  server("gamma", calm.gamma); server("delta", calm.delta)
  const two = fill(12)
  need(two.gamma! > two.delta! && two.delta! >= 2, `Twelve parts do not go by strength: ${JSON.stringify(two)}`)
  server("small", calm.small)
  need(placed() === "small", "A new server does not get the next work, though the others have some.")
  const three = fill(8)
  need(three.small! >= 2, `A new server gets hardly anything: ${JSON.stringify(three)}`)

  // The parts of one quest spread out.
  clear()
  const one = fill(6, "same")
  need(Object.keys(one).length === 3, `Six parts of one quest are not on three servers: ${JSON.stringify(one)}`)

  // A full server and a switched-off one get nothing.
  clear()
  server("gamma", { ...calm.gamma, freeGb: 1 })
  need(!fill(6).gamma, "A server without memory gets work.")
  clear()
  server("gamma", { ...calm.gamma, diskGb: 2 }); server("delta", calm.delta, false)
  need(fill(3).small === 3, "A server without disk, or one that is switched off, gets work.")

  // Between two turns a part leaves a server that is short for a while, but not for one bad number.
  clear()
  server("gamma", { ...calm.gamma, freeGb: 1 }); server("delta", calm.delta)
  const r = run("gamma")
  spread.spreadTiming.shortMs = 60
  need(!spread.leaves(p, { run: r }, "q"), "One bad number moves a part.")
  await Bun.sleep(80)
  need(spread.leaves(p, { run: r }, "q")?.includes("gamma was short of memory"), "A part stays on a full server.")
  need(!spread.leaves(p, { run: r, moves: 4 }, "q"), "A part moves without end.")

  // The same for one that is far too busy, only when another one is calm, and only twice.
  server("gamma", { ...calm.gamma, load1: 70 })
  need(spread.leaves(p, { run: r }, "q")?.includes("gamma was very busy"), "A part stays on a server that works far above its cores.")
  need(!spread.leaves(p, { run: r, moves: 2 }, "q"), "A part moves a third time only to make things even.")
  server("delta", { ...calm.delta, load1: 15 }); server("small", { ...calm.small, load1: 7 })
  need(!spread.leaves(p, { run: r }, "q"), "A part moves from one busy server to another busy one.")
  server("gamma", { ...calm.gamma, load1: 40 }); server("delta", calm.delta)
  need(!spread.leaves(p, { run: r }, "q"), "A part moves although its server can do the work.")
  // Back again: what moved to delta has no reason to return while delta is calm.
  need(!spread.leaves(p, { run: { ...r, server: "delta" }, moves: 1 }, "q"), "A part goes back and forth.")
  // A workspace that allows only one server never leaves it.
  server("gamma", { ...calm.gamma, load1: 70 })
  need(!spread.leaves({ ...p, rule: "only", servers: ["gamma"] }, { run: r }, "q"), "A part goes to a server that its workspace does not allow.")
  // A server that does not have the model is no place to go to.
  need(!spread.leaves(p, { run: r }, "q", s => s.id === "gamma"), "A part goes to a server that does not have its model.")
  need(!servers.wanting().projects.length, "Only looking for another server counts as waiting work.")

  // Why it is there.
  clear()
  server("gamma", calm.gamma)
  need(spread.whyHere(store.get("server", "gamma")!) === "It had the most room: 42 of 46 cores and 30 GB were free.", `The reason is not plain: ${spread.whyHere(store.get("server", "gamma")!)}`)

  server("gamma", { ...calm.gamma, load1: 60 })
  need(spread.whyHere(store.get("server", "gamma")!).startsWith("All servers were busy."), "Without a free core it is said that there was the most room.")

  // A server that was lost comes back with a thread whose work goes on elsewhere.
  const asked = () => Bun.file(`${tmp}/asked`).text().catch(() => "")
  const lost = { server: "delta", thread: "old-thread", link: "", model: "m", started: 0 }
  server("delta", { ...calm.delta, online: false })
  behind.leftBehind(lost)
  behind.sweep()
  await Bun.sleep(150)
  need(!(await asked()).includes("old-thread"), "A server that is away is asked.")
  server("delta", calm.delta)
  behind.sweep()
  for (const end = Date.now() + 5_000; !(await asked()).includes("thread settle old-thread"); await Bun.sleep(30)) if (Date.now() > end) throw new Error(`The old thread is not ended: ${await asked()}`)
  const times = async () => (await asked()).split("old-thread").length
  await Bun.sleep(150)
  const before = await times()
  behind.sweep()
  await Bun.sleep(300)
  need(await times() === before, "It is ended again and again.")
  console.log(`Work spreads: 12 parts on two servers ${JSON.stringify(two)}, 8 more with a third ${JSON.stringify(three)}, 6 of one quest ${JSON.stringify(one)}.`)
} catch (e) {
  console.error(e)
  code = 1
}
process.exit(code)
