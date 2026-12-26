/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"
import { undoPage, writes } from "../trial-help.ts"

await scenario("take it back: changed stored data is named, and nothing happens until the yes", async c => {
  const L = undoPage(c, { sierra: writes("migrations/001_add_color.sql", "ALTER TABLE notes ADD COLUMN color TEXT;\n") })
  const q = await L.deliver("sierra")
  const before = c.mainCommit(L.p)
  const asks = await L.ask(q.id)
  need(asks.undo!.found?.data === "yes" && asks.undo!.found.can === "yes", `Changed data must be named: ${JSON.stringify(asks.undo)}`)
  await L.rest()
  need(c.mainCommit(L.p) === before && L.quest(q.id).undo?.state === "asks", "Nothing may happen by itself.")
  c.act(asks, "back", "yes")
  await c.waitFor(q.id, x => x.undo?.state === "taken" && !!x.undo.seen && !!x.cleaned)
  need(!L.has("migrations/001_add_color.sql"), "The quest must be out.")
  await c.waitUntil("the chat says it", () => L.said("Data that was changed stays as it is."))
})
