/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"
import { undoPage, changes } from "../trial-help.ts"

await scenario("take it back: newer work on the same lines is named and nothing happens, in another place of the file it works", async c => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
  const L = undoPage(c, { oscar: changes("one.txt", 2, "oscar"), papa: changes("one.txt", 2, "papa"), romeo: changes("two.txt", 2, "romeo"), victor: changes("two.txt", 25, "victor") }, { "one.txt": text, "two.txt": text })
  const a = await L.deliver("oscar"), b = await L.deliver("papa"), d = await L.deliver("romeo"), e = await L.deliver("victor")
  const before = c.mainCommit(L.p)
  const same = await L.ask(a.id)
  need(same.undo!.found?.can === "clash" && same.undo!.found.newer.some(x => x.n === b.n), `Newer work on the same lines must be named: ${JSON.stringify(same.undo)}`)
  c.act(same, "back", "yes")
  await L.rest()
  need(L.quest(a.id).state === "delivered" && L.quest(a.id).undo?.state === "asks" && c.mainCommit(L.p) === before, "With a clash, yes must do nothing.")
  const apart = await L.ask(d.id)
  need(apart.undo!.found?.can === "yes" && apart.undo!.found.newer.some(x => x.n === e.n), `Newer work in the same file must be named: ${JSON.stringify(apart.undo)}`)
  c.act(apart, "back", "yes")
  await c.waitFor(d.id, x => x.undo?.state === "taken" && !!x.undo.seen && !!x.cleaned)
  const two = c.mainFile(L.p, "two.txt")
  need(two.includes("line 2\n") && two.includes("line 25 by victor") && c.mainFile(L.p, "one.txt").includes("line 2 by papa"), `Only that quest may be taken out:\n${two}`)
})
