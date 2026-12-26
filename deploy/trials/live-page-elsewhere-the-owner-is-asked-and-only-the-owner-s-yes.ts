/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: elsewhere the owner is asked, and only the owner's yes takes it back", async c => {
  const L = livePage(c, false, { what: "signin", saw: "The page asked to sign in instead of opening." })
  const bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" })
  const waits = await c.waitFor(bad.id, x => x.state === "stuck")
  need(waits.broke?.saw[0] === "The page asked to sign in instead of opening." && !waits.help, `The owner must be asked, and no God repairs it: ${JSON.stringify(waits.broke)}`)
  const { say } = await import("../../src/status.ts"), s = say(waits, [], { live: true })
  need(s.needs && s.act?.what === "back" && s.act.label === "Take it back", `The button is missing: ${JSON.stringify(s)}`)
  await Bun.sleep(300)
  need(c.mainFile(L.p, "bad.txt") === "broken\n", "Nothing may be taken back without the owner.")
  c.act(c.store.get("quest", bad.id)!, "back")
  await c.waitUntil("it is taken back", () => { try { return c.mainFile(L.p, "bad.txt") !== "broken\n" } catch { return true } })
  await c.waitFor(bad.id, x => x.state === "delivered")
  need(c.mainFile(L.p, "bad.txt") === "mended\n", "The repaired quest must go live.")
})
