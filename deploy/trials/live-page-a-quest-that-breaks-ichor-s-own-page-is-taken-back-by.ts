/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { livePage } from "../trial-help.ts"

await scenario("live page: a quest that breaks Ichor's own page is taken back by itself, repaired and goes live again", async c => {
  const L = livePage(c, true, { what: "page", saw: "The page stayed empty." })
  const good = c.post(L.p, { title: "A good one", goal: "good.txt is there" })
  await c.waitFor(good.id, x => x.state === "delivered")
  const before = c.mainCommit(L.p), bad = c.post(L.p, { title: "A bad one", goal: "bad.txt is there" })
  await c.waitUntil("it is taken back", () => (c.store.get("quest", bad.id)?.events ?? []).some(e => e.what === "back" && e.why?.includes("stayed empty")))
  const log = gitCmd(["--git-dir", L.p.url, "log", "--format=%s", "main"])
  need(log.includes(`Take back quest ${bad.n}`) && gitCmd(["--git-dir", L.p.url, "merge-base", "--is-ancestor", before, "main"]) === "", `Main was not given back with a new commit:\n${log}`)
  need(c.mainFile(L.p, "good.txt") === "fine\n", "The quest before must stay.")
  const done = await c.waitFor(bad.id, x => x.state === "delivered")
  need(L.mended() === 1 && c.mainFile(L.p, "bad.txt") === "mended\n" && !done.broke, "The repaired quest must go live again, with its whole work.")
  await c.waitUntil("the God says it", () => L.said("is taken back"))
  need(!c.store.get("project", L.p.id)?.backs?.length, "After a good one the count of broken ones begins anew.")
})
