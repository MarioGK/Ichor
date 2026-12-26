/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Run } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { freshLoad, scenario, world } from "../trial-kit.ts"

await scenario("a part leaves a far too busy server between two turns with its files and last words", async c => {
  const p = c.project({ push: "alone" })
  let first = "", builder = "", kept = false, told = false, tries = 0
  let moved = undefined as Run | undefined
  c.agent(byRole({
    leader: json({
      summary: "Write one.txt.", hard: 1,
      tasks: [{ n: 1, title: "Write one", brief: "Create one.txt", role: "builder", done_means: "one.txt says v2", files: ["one.txt"], after: [] }],
      tests: ["one.txt says v2"], ask: false,
    }),
    builder: t => {
      builder = t.thread
      t.write("one.txt", "v1\n")
      t.ship("Add one.txt")
      t.write("half.txt", "not pushed yet\n")
      return `I left half.txt for later.\n${json({ done: true, summary: "Added one.txt", checks: [] })}`
    },
    repair: t => {
      need(t.thread !== builder && t.turn === 1, "The part goes on in its old thread.")
      kept = existsSync(join(t.worktree, "half.txt")) && readFileSync(join(t.worktree, "one.txt"), "utf8") === "v1\n"
      told = t.message.includes("I left half.txt for later.") && t.message.includes("one.txt needs v2")
      t.write("one.txt", "v2\n")
      t.ship("one.txt says v2")
      return json({ done: true, summary: "one.txt says v2", checks: [] })
    },
    judge: () => {
      if (++tries > 1) {
        moved = c.tasks(q.id).find(x => x.role === "repair")?.run
        return json({ passed: true, evidence: ["one.txt says v2"], problems: [] })
      }
      first = c.tasks(q.id).find(x => x.n === 1)!.run!.server
      for (const s of c.store.all("server")) c.store.show("server", { ...s, load: freshLoad(s.id) })
      return json({ passed: false, evidence: ["one.txt says v1"], problems: ["one.txt needs v2"] })
    },
  }))
  world.customLoadOf = id => ({ at: Date.now(), online: true, cores: 8, load1: id === first ? 30 : 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  const q = c.post(p, { title: "Leave a busy server", goal: "one.txt says v2" })
  try {
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(moved && moved.server !== first, `The part stayed on the busy server ${first}.`)
    need(moved.from === first && moved.here?.includes(`${first} was very busy`), `It is not said why it moved: ${JSON.stringify(moved)}`)
    need(kept, "The file that was not pushed did not come along.")
    need(told, "The one who goes on does not know the last words and the reason.")
    need(done.state === "delivered" && c.mainFile(p, "one.txt") === "v2\n", "The quest is not delivered.")
  } finally { world.customLoadOf = undefined }
})
