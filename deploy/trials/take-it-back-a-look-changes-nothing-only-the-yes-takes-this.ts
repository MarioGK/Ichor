/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { undoPage, writes } from "../trial-help.ts"

await scenario("take it back: a look changes nothing, only the yes takes this quest out, and its repair goes live again", async c => {
  const L = undoPage(c, { zulu: writes("zulu.txt", "zulu\n"), yankee: writes("yankee.txt", "yankee\n") })
  const q = await L.deliver("zulu")
  await L.deliver("yankee")
  const before = c.mainCommit(L.p), count = c.store.get("leader", q.hero!)!.delivered
  const asks = await L.ask(q.id)
  need(asks.undo!.found?.can === "yes" && c.mainCommit(L.p) === before, `A look must change nothing: ${JSON.stringify(asks.undo)}`)
  c.act(asks, "back", "no")
  need(!L.quest(q.id).undo, "No must remove the question.")
  await L.rest()
  need(c.mainCommit(L.p) === before, "No must change nothing.")
  c.act(await L.ask(q.id), "back", "yes")
  const gone = await c.waitFor(q.id, x => x.state === "stopped" && x.undo?.state === "taken" && !!x.undo.seen && !!x.cleaned)
  need(typeof asks.ended === "number" && gone.ended === asks.ended && gone.events!.at(-1)!.at > gone.ended, `Taking back must leave the moment it went live: ${asks.ended}, then ${gone.ended}`)
  gitCmd(["--git-dir", L.p.url, "merge-base", "--is-ancestor", before, "main"])
  need(c.mainCommit(L.p) === gone.undo!.back && c.mainCommit(L.p) !== before, "It must be taken out with a new commit on top.")
  need(!L.has("zulu.txt") && c.mainFile(L.p, "yankee.txt") === "yankee\n", "Only this quest may be taken out.")
  need(!!gone.base && !!gone.commit && gone.events?.at(-1)?.why === "Taken back.", "The quest must stay readable and say why it stopped.")
  await c.waitUntil("the chat says it", () => L.said(`Quest ${q.n} is taken back. The version before runs again.`))
  need(L.said("Data that was changed stays as it is."), "The chat must say that data stays.")
  let no = ""
  try { c.act(gone, "again") } catch (e) { no = e instanceof Error ? e.message : String(e) }
  need(no === "Say what has to be repaired." && L.quest(q.id).state === "stopped", `The usual way must not put it back: ${no}`)
  c.act(gone, "back", "repair\nMake zulu better")
  await c.waitFor(q.id, x => x.state === "delivered" && !x.undo && !!x.cleaned)
  need(c.mainFile(L.p, "zulu.txt") === "zulu\n" && c.mainFile(L.p, "mended.txt") === "mended\n", "The repaired quest must go live with its whole work.")
  need(L.quest(q.id).words?.includes("Make zulu better"), "The words of the owner must stay with the quest.")
  need(c.store.get("leader", q.hero!)!.delivered === count, `The Leader's quest was counted twice: ${c.store.get("leader", q.hero!)!.delivered} instead of ${count}`)
})
