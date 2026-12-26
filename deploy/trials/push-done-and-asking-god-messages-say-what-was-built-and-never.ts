/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("push, done and asking-God messages say what was built and never plan.summary", async c => {
  const asker = c.project({ name: "Asker" })
  const p = c.project({ name: "Worker", push: "ask" })

  // 1) Judge provides explicit built text.
  const judgeBuilt = "Added widget.txt with verified output."
  const planSummary1 = "PLAN_SUMMARY_ONE_MUST_NOT_APPEAR"
  c.agent(byRole({
    leader: json({
      summary: planSummary1,
      hard: 1,
      tasks: [{ n: 1, title: "Write widget", brief: "Create widget.txt", role: "builder", done_means: "widget.txt exists", files: ["widget.txt"], after: [] }],
      tests: ["widget.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("widget.txt", "widget\n")
      t.ship("Add widget.txt")
      return json({ done: true, summary: "Builder wrote widget.txt. Extra detail.", checks: [{ what: "cat widget.txt", passed: true, saw: "widget" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: judgeBuilt, evidence: ["widget.txt exists"], problems: [] }),
  }))

  const q1 = c.post(p, { title: "Ship widget", goal: "widget.txt exists on main", by: asker.id })
  const waitPush1 = await c.waitFor(q1.id, x => x.state === "push?")
  const pushMsg1 = c.store.all("message").find(m => m.id.startsWith(`push-${q1.id}-`))
  need(pushMsg1, "Expected a 'push' chat message for q1.")
  const expectedPush1 = `Quest ${q1.n}: ${q1.title} — ${statusMod.line(statusMod.say(waitPush1, c.tasks(q1.id), { ask: true, live: false }))}`
  need(pushMsg1.text.startsWith(expectedPush1) && pushMsg1.text.includes(judgeBuilt),
    `Expected 'push' message to hold status sentence and judge built, got: ${pushMsg1.text}`)
  need(!pushMsg1.text.includes(planSummary1), `'push' message must not contain plan.summary: ${pushMsg1.text}`)

  c.act(waitPush1, "push")
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  const doneMsg1 = c.store.all("message").find(m => m.id.startsWith(`done-${q1.id}-`))
  need(doneMsg1, "Expected a 'done' chat message for q1.")
  need(doneMsg1.text.startsWith(`Quest ${q1.n} is delivered: ${judgeBuilt}`) && doneMsg1.text.split("\n").length === 2,
    `Expected 'done' message to hold two lines starting with judge built, got: ${doneMsg1.text}`)
  need(!doneMsg1.text.includes(planSummary1), `'done' message must not contain plan.summary: ${doneMsg1.text}`)

  const toldMsg1 = c.store.get("message", `told-${q1.id}`)
  need(toldMsg1 && toldMsg1.project === asker.id, "Expected delivery message to asking God for q1.")
  need(toldMsg1.text.includes(judgeBuilt) && !toldMsg1.text.includes(planSummary1),
    `Expected asking-God message to hold judge built without plan.summary, got: ${toldMsg1.text}`)

  // 2) Judge omits built: falls back to the first sentence of done non-scout task summaries.
  const planSummary2 = "PLAN_SUMMARY_TWO_MUST_NOT_APPEAR"
  c.agent(byRole({
    leader: json({
      summary: planSummary2,
      hard: 1,
      tasks: [
        { n: 1, title: "Scout files", brief: "Inspect repo", role: "scout", done_means: "Repo inspected", files: [], after: [] },
        { n: 2, title: "Write fallback", brief: "Create fallback.txt", role: "builder", done_means: "fallback.txt exists", files: ["fallback.txt"], after: [1] },
      ],
      tests: ["fallback.txt exists"],
      ask: false,
    }),
    scout: json({ done: true, summary: "Scout inspected the repo. Should stay out of built." }),
    builder: t => {
      t.write("fallback.txt", "ok\n")
      t.ship("Add fallback.txt")
      return json({ done: true, summary: "Created fallback.txt cleanly. Second sentence stays out.", checks: [{ what: "cat fallback.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["fallback.txt exists"], problems: [] }),
  }))

  const q2 = c.post(p, { title: "Fallback built", goal: "fallback.txt exists on main", by: asker.id })
  const waitPush2 = await c.waitFor(q2.id, x => x.state === "push?")
  const fallbackBuilt = "Created fallback.txt cleanly."
  const pushMsg2 = c.store.all("message").find(m => m.id.startsWith(`push-${q2.id}-`))
  need(pushMsg2, "Expected a 'push' chat message for q2.")
  const expectedPush2 = `Quest ${q2.n}: ${q2.title} — ${statusMod.line(statusMod.say(waitPush2, c.tasks(q2.id), { ask: true, live: false }))}`
  need(pushMsg2.text.startsWith(expectedPush2) && pushMsg2.text.includes(fallbackBuilt),
    `Expected fallback 'push' message to hold the status sentence and task first sentence, got: ${pushMsg2.text}`)
  need(!pushMsg2.text.includes(planSummary2) && !pushMsg2.text.includes("Second sentence") && !pushMsg2.text.includes("Scout inspected"),
    `Fallback 'push' message leaked plan, scout, or second sentence: ${pushMsg2.text}`)

  c.act(waitPush2, "push")
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  const doneMsg2 = c.store.all("message").find(m => m.id.startsWith(`done-${q2.id}-`))
  need(doneMsg2, "Expected a 'done' chat message for q2.")
  need(doneMsg2.text.startsWith(`Quest ${q2.n} is delivered: ${fallbackBuilt}`) && doneMsg2.text.split("\n").length === 2,
    `Expected fallback 'done' message to hold two lines starting with task first sentence, got: ${doneMsg2.text}`)
  need(!doneMsg2.text.includes(planSummary2) && !doneMsg2.text.includes("Second sentence") && !doneMsg2.text.includes("Scout inspected"),
    `Fallback 'done' message leaked plan, scout, or second sentence: ${doneMsg2.text}`)

  const toldMsg2 = c.store.get("message", `told-${q2.id}`)
  need(toldMsg2 && toldMsg2.project === asker.id, "Expected delivery message to asking God for q2.")
  need(toldMsg2.text.includes(fallbackBuilt) && !toldMsg2.text.includes(planSummary2) && !toldMsg2.text.includes("Second sentence") && !toldMsg2.text.includes("Scout inspected"),
    `Fallback asking-God message wrong: ${toldMsg2.text}`)
})
