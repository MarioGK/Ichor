import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { passCheck, quests, scenario, stuckMod } from "../trial-kit.ts"

await scenario("whole stuck quest smaller keeps one rest", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({ push: "alone" })
  const wish = "Measure three real deliveries."
  const wait = "Three real deliveries have been recorded."
  const rest = `${wish} Include the start and finish times of each wish, the commit on main, the waiting time, the slowest step and any overlap with other work. Keep every slow result and explain each delay.\nTrue when done: Publish three verified timings in deliveries.csv.`
  const retained = "The report needs a heading."
  const missing = "No actual delivery timings were supplied."
  const task = { n: 1, title: "Write report", brief: "Write report.txt", role: "builder", done_means: "Report exists", files: ["report.txt"], after: [] }
  let pending = false, retainedOnly = false
  let reviews = 0, wakes = 0, repairs = 0, cuts = 0, replan = "", review = "", repair = ""
  const q = c.post(p, { title: "Rest of quest 50: Report", goal: "Write a report with a heading.", words: [wish] })
  c.agent(byRole({
    leader: t => {
      if (!wakes) return json({ summary: "Write report", tasks: [task], tests: ["Report exists"] })
      replan = t.message
      if (++cuts === 1) return json({ tasks: [], rest, movedFindings: [2, 999], restWait: wait })
      const current = c.store.get("quest", q.id)!
      pending = !!current.advice && !current.rest && !!current.findings?.every(f => f.open)
      return json({ summary: "Deliver report", tasks: [], tests: ["Report has a heading"], rest, movedFindings: [2], restWait: wait })
    },
    builder: t => {
      t.write("report.txt", "body\n")
      t.ship("Write report")
      return json({ done: true, summary: "Wrote report" })
    },
    repair: t => {
      repairs++
      if (wakes) repair = t.message
      t.write("report.txt", wakes ? "Heading\nbody\n" : `body version ${repairs}\n`)
      t.ship("Revise report")
      return json({ done: true, summary: "Revised report" })
    },
    check: passCheck,
    judge: t => {
      reviews++
      if (!wakes) return json({ passed: false, findings: [
        { text: retained, stops: "must", was: reviews === 1 ? 0 : 1 },
        { text: missing, stops: "must", was: reviews === 1 ? 0 : 2 },
      ] })
      if (!review) {
        review = t.message
        const current = c.store.get("quest", q.id)!
        retainedOnly = current.round === 1 && current.left?.findings.join() === "1" && !current.advice
        return json({ passed: false, findings: [{ text: retained, stops: "must", was: 1 }] })
      }
      return json({ passed: true, built: "Report with heading", evidence: ["Heading above body"], problems: [] })
    },
    god: () => {
      wakes++
      return json({ reply: "Keep the report.\nMove the measurements.", fix: { do: "smaller", text: "Keep the report and defer timings." } })
    },
  }))
  await c.waitUntil("the Leader receives the smaller cut", () => replan)
  need(replan.includes('"movedFindings"') && replan.includes('"restWait"') && replan.includes(`#2 [must] ${missing}`), "The Leader needs numbered open findings and a structured cut.")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(cuts === 2 && pending, "An invalid cut must leave the advice and findings intact for the next Leader.")
  need(wakes === 1 && reviews === 5 && repairs === 3 && done.round === 2, `Expected three failures, fresh review, repair and pass: ${wakes}/${reviews}/${repairs}/${done.round}`)
  need(done.help?.total === 1 && done.help.tried?.[0]?.do === "smaller" && done.help.reasons.some(r => r.tries === 1 && r.key.startsWith("rounds")), "The cut must still count against the God's limit.")
  need(c.mainFile(p, "report.txt") === "Heading\nbody\n", "The retained repair must land on main.")
  const children = c.store.all("quest").filter(o => o.project === p.id && o.id !== q.id)
  const child = children[0]
  need(children.length === 1 && child && child.n === done.rest?.quest && child.after?.includes(q.n), "Expected one dependent rest.")
  need(review.includes(`moved to quest ${child.n}`) && review.includes(rest) && review.includes("no fault here"), "The Angel needs the exact cut and destination.")
  need(retainedOnly && review.includes("#1 [must, open]") && !review.includes("#2 [must, open]") && repair.includes(retained) && !repair.includes(missing), "Only the retained fault should require repair.")
  need(done.findings?.some(f => f.n === 2 && !f.open && f.rounds.length === 3), "Keep the moved finding's history.")
  need(child.goal.includes(rest) && child.goal.includes(q.goal) && child.words?.includes(wish), "Keep the entire goal, criteria and original context.")
  need(child.state === "paused" && child.before === "posted" && child.why?.includes(wait) && !child.leader && !c.tasks(child.id).length && !c.turns.some(t => t.branch.startsWith(`ichor/q${child.n}-`)), "Blocked work must explain how to resume and start no agents.")

  // Stop at the approval step between cuts, before any new work can start.
  stuckMod.stuckHelp.on = false
  const ready = c.post(p, { title: "Another report", goal: "Publish the report, CSV and chart.", campaign: { id: "reports", name: "Reports", order: 1 } })
  const chart = "Draw the chart. True when done: chart.svg shows all three timings."
  let deferred = rest, childPlan = "", pageReview = ""
  c.agent(byRole({
    leader: t => {
      if (t.message.includes(`Quest: Rest of quest ${ready.n}:`)) {
        childPlan = t.message
        return json({ tasks: [task], ask: true })
      }
      return json({ tasks: [task], rest: deferred, movedFindings: [], restWait: "", ask: true })
    },
    builder: t => {
      t.write("report.txt", `Report on ${t.branch}\n`)
      t.ship("Write another report")
      return json({ done: true, summary: "Second report" })
    },
    check: passCheck,
    judge: t => {
      if (t.message.includes("Small things left")) pageReview = t.message
      return json({ passed: true, evidence: ["Report exists"], asked: [{ of: 1, there: true, saw: "Report exists" }] })
    },
  }))
  const cut = async (parent: typeof ready) => {
    quests.reopenQuest(p, parent, { forSmaller: "Keep the report.", wholeQuest: true })
    return c.waitFor(parent.id, x => x.state === "asking")
  }
  const first = await cut(ready)
  const linked = c.store.all("quest").find(o => o.n === first.rest?.quest)
  need(linked && linked.campaign?.id === "reports" && linked.after?.includes(ready.n), "Keep the campaign and dependency.")
  c.store.save("quest", { ...linked, goal: linked.goal + "\nOwner edit" })
  await cut(first)
  deferred = chart
  const third = await cut(first)
  const rests = c.store.all("quest").filter(o => o.after?.includes(ready.n))
  const goal = c.store.get("quest", linked.id)!.goal
  need(rests.length === 1 && third.rest?.quest === linked.n && third.rest.what.length === 2 && goal.split(rest).length === 2 && goal.includes(chart) && goal.includes("Owner edit"), "Reuse one child without repeating, dropping or overwriting work.")
  need(!childPlan, "The rest must wait for delivery.")
  c.act(third, "go")
  await c.waitFor(ready.id, x => x.state === "delivered")
  await c.waitFor(linked.id, x => x.state === "asking")
  need(childPlan.includes(chart), "A ready rest must start automatically with the additional goal.")
  c.act(linked, "stop")

  const left = c.post(p, { title: "Small things left from quest 9", goal: "Keep report and chart." })
  const page = await cut(left)
  need(!page.rest?.quest && page.findings?.some(f => f.open && f.weight === "later" && f.text === chart) && !c.store.all("quest").some(o => o.after?.includes(left.n)), "Protected leftovers stay on the page.")
  c.act(page, "go")
  await c.waitFor(page.id, x => x.state === "delivered")
  need(pageReview.includes(chart) && pageReview.includes("left on this quest's page") && !pageReview.includes("only measures or tries out"), "The Angel must recognise page-only work.")
})
