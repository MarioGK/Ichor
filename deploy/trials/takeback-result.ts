/** After taking back, the quest and the chat say the same about the live page. */
import { liveTiming } from "../../src/quests.ts"
import { trying } from "../../src/tryout.ts"
import { undoView } from "../../src/undo-words.ts"
import type { Trial } from "../trial.ts"

export default async ({ scenario, need: must, json, byRole, passCheck }: Trial) => {
  const need: Trial["need"] = must
  type Ctx = Parameters<Parameters<typeof scenario>[1]>[0]
  const bad = "The live page has a problem now, so look at it."
  const runs = "The version before runs again."

  /** One quest goes live and is taken back. `breakPage`: from the yes on, the live page stays empty. */
  const takeBack = async (c: Ctx, breakPage: boolean) => {
    liveTiming.pollMs = 20
    const p = c.project({ push: "alone", live: "https://app.example.com/health" })
    c.probe.running = async () => ({ commit: c.mainCommit(p) })
    c.agent(byRole({
      leader: json({ summary: "Do zulu", hard: 1, tasks: [{ n: 1, title: "Do zulu", brief: "Do zulu", role: "builder", done_means: "it is there", files: ["zulu.txt"], after: [] }], tests: ["it is there"], ask: false }),
      builder: t => {
        t.write("zulu.txt", "zulu\n")
        t.ship("Work")
        return json({ done: true, summary: "Written", checks: [{ what: "read it", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["it is there"], problems: [] }),
    }))
    const posted = c.post(p, { title: "Change zulu", goal: "zulu is there" })
    const live = await c.waitFor(posted.id, x => x.state === "delivered" && !!x.cleaned)
    c.act(live, "back")
    const asks = await c.waitFor(posted.id, x => x.undo?.state === "asks")
    if (breakPage) trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: false, saw: "The page stayed empty." }] })
    c.act(asks, "back", "yes")
    // Cleaned too, or Git makes a file again in the temporary folder after it was removed.
    const quest = await c.waitFor(posted.id, x => x.state === "stopped" && x.undo?.state === "taken" && !!x.undo.seen && !!x.cleaned)
    const said = (w: string) => c.store.all("message").some(m => m.project === p.id && m.from === "god" && m.text.includes(w))
    return { quest, said }
  }

  await scenario("the result of taking back: a live page with a problem is said on the quest as in the chat", async c => {
    const { quest, said } = await takeBack(c, true)
    need(quest.undo!.bad === true, `The quest does not keep that the live page has a problem: ${JSON.stringify(quest.undo)}`)
    await c.waitUntil("the chat says it", () => said(`Quest ${quest.n} is taken back. ${bad}`))
    const lines = undoView(quest, { live: true })!.lines
    need(lines.includes(bad) && !lines.includes(runs), `The quest must say the same as the chat: ${JSON.stringify(lines)}`)
  })

  await scenario("the result of taking back: a live page that is well has no problem on the quest", async c => {
    const { quest, said } = await takeBack(c, false)
    need(quest.undo!.bad === undefined, `A well page must not be kept as a problem: ${JSON.stringify(quest.undo)}`)
    await c.waitUntil("the chat says it", () => said(`Quest ${quest.n} is taken back. ${runs}`))
    const lines = undoView(quest, { live: true })!.lines
    need(lines.includes(runs) && !lines.includes(bad), `The quest must say that the version before runs: ${JSON.stringify(lines)}`)
  })
}
