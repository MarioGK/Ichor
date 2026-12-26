/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { clockMod, scenario } from "../trial-kit.ts"

await scenario("an agent far over its time is replaced once, and the next one goes on with its work", async c => {
  const p = c.project({ push: "alone" })
  const seen: Turn[] = []
  let found = false
  c.agent(byRole({
    leader: json({ summary: "One.", hard: 1, tasks: [{ n: 1, title: "Slow one", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "test -f a.txt", before: true }], files: ["a.txt"], after: [] }], tests: ["ok"], ask: false }),
    builder: t => {
      if (t.message.startsWith("Stop now")) return "Stopped."
      seen.push(t)
      if (seen.length === 1) { t.write("half.txt", "half\n"); return { status: "running", text: "" } }
      found = existsSync(join(t.worktree, "half.txt"))
      t.write("a.txt", "ok\n"); t.ship("Write a.txt")
      return json({ done: true, summary: "Wrote it" })
    },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))
  const q = c.post(p, { title: "Slow agent", goal: "a.txt" })
  await c.waitUntil("the first one writes", () => seen.length === 1 && c.tasks(q.id)[0]?.run)
  clockMod.HOUR.write = 1
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(seen.length === 2 && seen[1]!.thread !== seen[0]!.thread && found, `Another one goes on with what is there (${seen.length}, ${found}).`)
  need(done.events!.some(e => e.what === "lost" && /took longer/.test(e.why ?? "")), "The quest must say why.")
})
