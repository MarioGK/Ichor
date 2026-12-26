/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { stuckMod, needsMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: c god never answers usably, replan goes on with one line and no notification", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const owner = c.store.save("user", { id: "u-tw-c", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
  const p = c.project({ name: "TwiceBadGod", push: "alone" })

  let leaderStarts = 0
  let godCalls = 0

  c.agent(byRole({
    leader: t => {
      leaderStarts++
      if (leaderStarts === 1) {
        return json({
          summary: "First plan.",
          hard: 1,
          tasks: [{
            n: 1, title: "First plan task", brief: "Write first.txt", role: "builder",
            done_means: "first.txt exists",
            proof: [{ run: "true", why: "trial mock" }],
            files: ["first.txt"], after: [],
          }],
          tests: ["first.txt exists"],
          ask: false,
        })
      }
      need(t.message.includes("Plan ONLY what is left"), `Second Leader should be a replan:\n${t.message.slice(0, 300)}`)
      return json({
        summary: "Second plan after God missed.",
        hard: 1,
        tasks: [{
          n: 1, title: "Second plan task", brief: "Write second.txt", role: "builder",
          done_means: "second.txt exists",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["second.txt"], after: [],
        }],
        tests: ["second.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("First plan task")) {
        return `Builder for task 1 ended without JSON on branch ${t.branch}.`
      }
      t.write("second.txt", "replanned\n")
      t.ship("Ship second plan")
      return json({ done: true, result: "Wrote second.txt.", summary: "Wrote second.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered second plan.", evidence: ["second.txt ok"], problems: [] }),
    god: () => {
      godCalls++
      if (godCalls === 2) return json({ reply: "Bad action", fix: { do: "bogus" } })
      return `God gave no usable JSON on try ${godCalls}.`
    },
  }))

  const q = c.post(p, { title: "Unusable God on twice", goal: "Deliver via replan when God misses" })
  const fixMsg = await c.waitUntil("fallback line after 3 misses", () =>
    c.store.all("message").find(m => m.id.startsWith(`fix-${q.id}-`)),
  )
  const qAfterMiss = c.store.get("quest", q.id)!
  const needsAfterMiss = needsMod.openNeeds({
    quests: [qAfterMiss],
    tasks: c.tasks(q.id),
    messages: c.store.all("message"),
    projects: [p],
    users: [owner],
  })
  need(needsAfterMiss.length === 0, `Expected 0 needs/notifications after last miss, got ${JSON.stringify(needsAfterMiss)}`)
  need(!fixMsg.asks && !fixMsg.text.includes("\n") && /could not find out why the agent stopped/i.test(fixMsg.text),
    `Expected one non-asking line in chat after last miss, got: ${JSON.stringify(fixMsg)}`)
  need(!qAfterMiss.help?.question && qAfterMiss.help?.state !== "asked",
    `No question may be asked after last miss: ${JSON.stringify(qAfterMiss.help)}`)

  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Today's way (replan) must continue and deliver after God's last miss.")
  need(godCalls === 3, `Expected 3 God attempts (misses), got ${godCalls}`)
  need(leaderStarts === 2, `Expected a new plan after hold ended, got leaderStarts=${leaderStarts}`)
  need(c.mainFile(p, "second.txt") === "replanned\n", "Second plan's work must land on main.")
})
