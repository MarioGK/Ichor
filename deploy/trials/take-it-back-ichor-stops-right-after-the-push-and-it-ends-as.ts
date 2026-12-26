/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"
import { undoPage, writes } from "../trial-help.ts"

await scenario("take it back: Ichor stops right after the push and it ends as taken, with one such commit", async c => {
  const { lookUndo } = await import("../../src/undo.ts"), { takeBack } = await import("../../src/takeback.ts")
  const L = undoPage(c, { tango: writes("tango.txt", "tango\n") })
  const q = await L.deliver("tango")
  const look = await lookUndo(L.p, { n: q.n, title: q.title, base: q.base, tip: q.tip, commit: q.commit }, [])
  need("found" in look, `The look found nothing: ${JSON.stringify(look)}`)
  const pushed = await takeBack(L.p, { from: look.from, commit: look.tip ?? "", n: q.n, title: q.title })
  need("back" in pushed, `It was not pushed: ${JSON.stringify(pushed)}`)
  // What Ichor had stored when it stopped: the yes, and not yet that the push went through.
  c.store.save("quest", { ...L.quest(q.id), undo: { state: "taking", at: Date.now(), found: look.found } })
  const gone = await c.waitFor(q.id, x => x.state === "stopped" && x.undo?.state === "taken" && !!x.undo.seen && !!x.cleaned)
  need(gone.undo!.back === pushed.back && c.mainCommit(L.p) === pushed.back, "It must end with the commit that was pushed before.")
  const log = gitCmd(["--git-dir", L.p.url, "log", "--format=%s", "main"])
  need(log.split("\n").filter(l => l.startsWith(`Take back quest ${q.n}`)).length === 1, `There must be exactly one such commit:\n${log}`)
})
