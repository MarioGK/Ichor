/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { defaultModels, finishFakeThread, scenario, TINY_PNG } from "../trial-kit.ts"

await scenario("a finished quest that clashes is joined at once, or tried first while it waits, and each is joined once", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n", "free.txt": "0\n" })
  const joins: Turn[] = [], models: string[] = []
  const who = (t: Turn) => /Turn quest (\w+)/.exec(t.title)?.[1] ?? /Turn quest (\w+)/.exec(t.message)![1]!
  const hold = new Set<string>(["two"]), looks: string[] = []
  const waiting = new Map<string, Turn>()
  const verdict = json({ passed: true, evidence: ["ok"], problems: [] })
  const shots = join(root, "ichor", "shots"), pic = (name: string) => { mkdirSync(shots, { recursive: true }); writeFileSync(join(shots, name), TINY_PNG); return join(shots, name) }
  const seen = json({ passed: true, evidence: ["ok"], problems: [], customers: "Customers see three.", pair: { before: pic("three-before.png"), after: pic("three-after.png") } })
  const write = (t: Turn, w: string) => { t.write(w === "free" ? "free.txt" : "shared.txt", `${w}\n`); t.ship(`Write ${w}`); return json({ done: true, summary: `Wrote ${w}` }) }
  c.agent(byRole({
    leader: t => { const w = who(t); return json({ summary: w, hard: 1, tasks: [{ n: 1, title: `Turn quest ${w}`, brief: "x", role: "builder", done_means: "ok", files: [w === "free" ? "free.txt" : "shared.txt"], after: [] }], tests: ["ok"], ask: false }) },
    builder: t => { const w = who(t); if (hold.has(w)) { waiting.set(w, t); return { status: "running", text: "" } } return write(t, w) },
    repair: t => { joins.push(t); models.push(t.model); return { status: "running", text: "" } },
    judge: t => { looks.push(`${who(t)}${/You passed this quest already/.test(t.message) ? " short" : /joined afterwards/.test(t.message) ? " early" : ""}`); return looks.at(-1) === "three early" ? seen : verdict },
  }))
  const join_ = (t: Turn, text: string) => {
    t.git("fetch", "-q", "origin")
    try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
    t.write("shared.txt", text)
    t.ship("Join")
    finishFakeThread(t.thread, json({ done: true, summary: "Joined" }))
  }
  // Two begins, and one lands in the same place before it is finished.
  const two = c.post(p, { title: "Turn quest two", goal: "Turn quest two" })
  await c.waitUntil("two is being written", () => waiting.has("two") && c.tasks(two.id)[0]?.run)
  hold.add("three")
  const three = c.post(p, { title: "Turn quest three", goal: "Turn quest three" })
  await c.waitUntil("three is being written", () => waiting.has("three") && c.tasks(three.id)[0]?.run)
  const one = c.post(p, { title: "Turn quest one", goal: "Turn quest one" })
  await c.waitFor(one.id, x => x.state === "delivered")
  finishFakeThread(waiting.get("two")!.thread, write(waiting.get("two")!, "two"))
  await c.waitUntil("two has the turn and is being joined", () => (c.store.get("quest", two.id) as Kept).turn && joins.length === 1)
  // Three is finished too. It is tried on its own version, and then joined without waiting for two, which still has to be tried.
  finishFakeThread(waiting.get("three")!.thread, write(waiting.get("three")!, "three"))
  const free = c.post(p, { title: "Turn quest free", goal: "Turn quest free" })
  await c.waitFor(free.id, x => x.state === "delivered")
  await c.waitUntil("three is being joined too", () => joins.length === 2)
  join_(joins[0]!, "one\ntwo\n")
  await c.waitFor(two.id, x => x.state === "delivered")
  join_(joins[1]!, "one\ntwo\nthree\n")
  const live3 = await c.waitFor(three.id, x => x.state === "delivered" && !!x.cleaned)
  need(live3.customers === "Customers see three." && (live3.shots ?? []).filter(s => s.pair).length === 2, `The short look after the join keeps what customers notice and the two pictures: ${live3.customers}, ${JSON.stringify(live3.shots)}`)
  need(Number(joins.length) === 2 && models.every(m => m === defaultModels.judge), `Each is joined once, by the strongest model: ${joins.length}, ${models.join()}`)
  need(looks.filter(l => l.startsWith("two")).join() === "two" && looks.filter(l => l === "three early").length === 1 && looks.filter(l => l === "three short").length === 1,
    `With a free turn it is joined at once and looked at once. The one that waits is tried meanwhile, and then only the join: ${looks.join(", ")}`)
  need(c.mainFile(p, "shared.txt") === "one\ntwo\nthree\n" && c.mainFile(p, "free.txt") === "free\n", "Nothing of anybody is lost.")
})
