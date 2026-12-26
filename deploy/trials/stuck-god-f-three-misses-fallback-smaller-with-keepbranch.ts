/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, stuckMod, defaultModels, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god f: three misses fallback, smaller with keepBranch, disallowed model asks, wait for quest", async c => {
  stuckMod.stuckHelp.on = true
  const p = c.project({
    push: "alone",
    allowed: { party: [defaultModels.party], judge: [defaultModels.judge] },
  })

  // 1. Three unusable answers -> Ichor asks owner itself without "your message".
  {
    let misses = 0
    c.agent(byRole({
      god: () => { misses++; return "not json at all" },
    }))
    const qMiss = c.store.save("quest", {
      id: c.store.newId(), n: 1, project: p.id, title: "Three misses", goal: "g", state: "stuck", round: 1,
      why: "It failed.", at: Date.now(), events: [{ at: Date.now(), what: "stuck", cause: "error", why: "It failed." }],
    })
    const afterMiss = await c.waitFor(qMiss.id, x => x.help?.state === "asked")
    need(misses === 3, `Expected 3 miss tries, got ${misses}`)
    need(afterMiss.help?.question?.includes('Quest 1 "Three misses" is stuck:') && afterMiss.help.question.includes("Try once more? Yes or no."),
      `Unexpected fallback ask: ${afterMiss.help?.question}`)
    need(!c.store.all("message").some(m => m.project === p.id && m.text.includes("your message")),
      "Wake misses must never mention 'your message'.")
    c.act(afterMiss, "stop")
  }

  // 2. Disallowed model is never used and becomes a question.
  {
    c.agent(byRole({
      god: () => json({
        reply: "Trying a bigger model.\nSwitching to an unapproved model.",
        fix: { do: "model", tier: "party", model: "openai/gpt-unapproved:high", text: "Retry with stronger model" },
      }),
    }))
    const qModel = c.store.save("quest", {
      id: c.store.newId(), n: 2, project: p.id, title: "Model guard", goal: "g", state: "stuck", round: 1,
      why: "Stuck.", at: Date.now(), events: [{ at: Date.now(), what: "stuck", cause: "plans", why: "Stuck." }],
    })
    const asked = await c.waitFor(qModel.id, x => x.help?.state === "asked")
    const fixMsg = c.store.get("message", stuckMod.fixChatId(qModel.id, asked.help!.n))
    need(!!fixMsg && fixMsg.asks === true, "Disallowed model must become an asks:true question.")
    need(!c.tasks(qModel.id).some(t => t.model === "openai/gpt-unapproved:high"), "Disallowed model must never be set on any task.")
    c.act(asked, "stop")
  }

  // 3. smaller: keeps finished task 1 on quest branch (keepBranch), shows God's advice first in replan prompt.
  {
    let planNum = 0
    let advicePrompt = ""
    let godReplied = false
    c.agent(byRole({
      leader: t => {
        planNum++
        if (planNum === 1) {
          return json({
            summary: "Two tasks.",
            hard: 2,
            tasks: [
              { n: 1, title: "Task one", brief: "Write one.txt", role: "builder", done_means: "one.txt exists", files: ["one.txt"], after: [] },
              { n: 2, title: "Task two big", brief: "Write two.txt", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [1] },
            ],
            tests: ["both exist"],
            ask: false,
          })
        }
        if (planNum === 2) {
          return json({
            summary: "Replan task two.",
            hard: 2,
            tasks: [{ n: 3, title: "Task two retry", brief: "Write two.txt", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [1] }],
            tests: ["both exist"],
            ask: false,
          })
        }
        advicePrompt = t.message
        return json({
          summary: "Smaller cut for task two.",
          hard: 1,
          tasks: [{ n: 4, title: "Small two", brief: "Write two.txt small", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [1] }],
          tests: ["both exist"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Task one")) {
          t.write("one.txt", "kept-one\n")
          t.ship("Add one.txt")
          return json({ done: true, summary: "Wrote one.txt" })
        }
        if (t.title.includes("Small two")) {
          need(existsSync(join(t.worktree, "one.txt")), "keepBranch must preserve finished task 1's one.txt.")
          t.write("two.txt", "small-two\n")
          t.ship("Add two.txt")
          return json({ done: true, summary: "Wrote two.txt" })
        }
        return json({ done: false, summary: "Too big to finish in one step" })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Delivered one.txt and two.txt via smaller cut.", evidence: ["ok"], problems: [] }),
      god: () => {
        godReplied = true
        return json({
          reply: "Task 2 was too large across both plans.\nReplanning a smaller cut while keeping task 1.",
          fix: { do: "smaller", text: "Cut task 2 into one tiny edit for two.txt only." },
        })
      },
    }))
    const qSmall = c.post(p, { title: "Smaller cut quest", goal: "Create one.txt and two.txt." })
    const done = await c.waitFor(qSmall.id, x => x.state === "delivered")
    need(godReplied, "God should have answered smaller.")
    need(advicePrompt.includes("Advice from the God (follow this first):\nCut task 2 into one tiny edit for two.txt only."),
      `Replan prompt must show God advice first:\n${advicePrompt.slice(0, 600)}`)
    need(advicePrompt.indexOf("Advice from the God") < advicePrompt.indexOf("Quest:"), "Advice must appear before Quest: in replan prompt.")
    need(c.mainFile(p, "one.txt") === "kept-one\n" && c.mainFile(p, "two.txt") === "small-two\n", "Both files must land on main.")
    need(done.state === "delivered", "Smaller cut quest must deliver.")
  }

  // 4. wait for another open quest: waits while other is open, goes on when other stops.
  {
    const qBlocker = c.store.save("quest", {
      id: c.store.newId(), n: 20, project: p.id, title: "Open blocker", goal: "g", state: "asking", round: 1, at: Date.now(),
    })
    c.agent(byRole({
      god: () => json({
        reply: "Quest 21 conflicts with open quest 20.\nWaiting for quest 20 before resuming.",
        fix: { do: "wait", after: qBlocker.n, text: "Continue after quest 20 finishes." },
      }),
      repair: t => {
        t.write("after-wait.txt", "ok\n")
        t.ship("After wait")
        return json({ done: true, summary: "Done after wait" })
      },
      judge: json({ passed: true, built: "Finished after waiting.", evidence: ["ok"], problems: [] }),
    }))
    const qWait = c.store.save("quest", {
      id: c.store.newId(), n: 21, project: p.id, title: "Waiting quest", goal: "g", state: "stuck", round: 1,
      why: "Waiting test.", at: Date.now(), events: [{ at: Date.now(), what: "stuck", cause: "merge", why: "Conflict" }],
    })
    // Create quest branch so repair task can run.
    const branchMade = await quests.git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/ichor/q21"`)
    need(branchMade.ok, "Setup branch for wait quest failed.")
    const waiting = await c.waitFor(qWait.id, x => x.help?.state === "waiting" && x.help.after === qBlocker.n)
    need(waiting.state === "stuck", "Waiting quest stays stuck until blocker ends.")
    // Stop the blocker -> waiting quest resumes automatically and delivers!
    c.act(qBlocker, "stop")
    const done = await c.waitFor(qWait.id, x => x.state === "delivered")
    need(done.state === "delivered", "Waiting quest must go on when blocker stops.")
  }
})
