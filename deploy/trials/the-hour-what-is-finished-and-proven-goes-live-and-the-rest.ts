/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { quests, clockMod, origHour, scenario } from "../trial-kit.ts"

await scenario("the hour: what is finished and proven goes live, and the rest becomes the next quest", async c => {
  const p = c.project({ push: "alone" })
  let slow: Turn | undefined, judgePrompt = "", restPrompt = ""
  c.agent(byRole({
    leader: t => {
      const rest = /Rest of quest \d+/.test(t.message)
      if (rest) restPrompt = t.message
      return json({ summary: "Parts.", hard: 2, tasks: (rest ? ["late"] : ["quick", "late"]).map((x, i) => ({ n: i + 1, title: `Write ${x}`, brief: `BRIEF_${x}: write ${x}.txt`, role: "builder", done_means: "ok", proof: [{ run: `test -f ${x}.txt`, before: true }], files: [`${x}.txt`], after: [] })), tests: ["ok"], ask: false })
    },
    builder: t => {
      const x = t.title.includes("quick") ? "quick" : "late"
      if (x === "late" && !slow) { slow = t; return { status: "running", text: "" } }
      t.write(`${x}.txt`, "ok\n"); t.ship(`Write ${x}`)
      return json({ done: true, summary: `Wrote ${x}` })
    },
    judge: t => { judgePrompt ||= t.message; return json({ passed: true, evidence: ["ok"], problems: [] }) },
  }))
  const q = c.post(p, { title: "Two parts", goal: "quick.txt and late.txt", words: ["Both of them"] })
  await c.waitUntil("one part is done and one still writes", () => slow && c.tasks(q.id).some(t => t.state === "done"))
  // Three quarters of the hour are over.
  clockMod.HOUR.cut = 1
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  clockMod.HOUR.cut = origHour.cut
  need(c.mainFile(p, "quick.txt") === "ok\n", "What was finished must be live.")
  need(done.rest?.what.some(w => w.includes("Write late")) && c.tasks(q.id).length === 1, `The open part must have moved on: ${JSON.stringify(done.rest)}`)
  need(judgePrompt.includes(`moved to quest ${done.rest!.quest}`), `The Angel must know that it is no fault:\n${judgePrompt}`)
  const said = c.store.all("message").filter(m => m.quest === q.id && m.text.includes(`as quest ${done.rest!.quest}`))
  need(said.length === 1, `The owner hears it in one sentence, got ${said.length}.`)
  const next = c.store.all("quest").find(x => x.n === done.rest!.quest)!
  need(next.after?.includes(q.n) && next.words?.includes("Both of them") && next.goal.includes("BRIEF_late"), `Nothing of the wish may be lost: ${JSON.stringify(next)}`)
  c.store.save("quest", { ...q, id: "first-open", n: 900, state: "working", rest: { quest: next.n, what: [] } } as never)
  const pressed = quests.act(c.store.get("quest", next.id)!, "anyway")
  need(!!pressed && !!pressed.note?.includes("rest of quest 900") && !c.store.get("quest", next.id)?.anyway, `The rest cannot begin without the code of the first: ${JSON.stringify(pressed)}`)
  c.store.remove("quest", "first-open")
  await c.waitFor(next.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "late.txt") === "ok\n" && restPrompt.includes("quick"), "The rest must go live by itself after it.")
})
