import type { Kept } from "../../src/engine/kept.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { flashBeta } from "../trial-flash-beta.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { defaultModels, finishFakeThread, scenario, setPause } from "../trial-kit.ts"

const { seraphLimit } = await import("../../src/engine/seraphim.ts")
const { CHECKS_MOST } = await import("../../src/engine/seraph-plan.ts")

await scenario("Angel rounds review only what changed and answer for the earlier blocker", async c => {
  setPause(150, 40)
  seraphLimit.most = CHECKS_MOST
  const p = c.project({ models: { ...defaultModels, judge: FLASH_ANGEL } })
  await flashBeta(p.id)
  let reviews = 0, second = "", range = "", changed = ""
  c.agent(byRole({
    leader: json({ summary: "Write both files.", tasks: [{ n: 1, title: "Write files", role: "builder", brief: "Write hello.txt and bye.txt", files: ["hello.txt", "bye.txt"], after: [] }] }),
    builder: t => {
      t.write("hello.txt", "Hello\n")
      t.write("bye.txt", "Bye.\n")
      t.ship("Add both files")
      return json({ done: true, summary: "Files written." })
    },
    repair: t => {
      t.write("hello.txt", "Hello.\n")
      t.ship("Add the period")
      return json({ done: true, summary: "Added the period." })
    },
    judge: t => {
      const commit = /one verdict for commit ([0-9a-f]+)/.exec(t.message)?.[1]
      const wish2 = { of: 2, there: true, saw: "bye.txt reads Bye. on its only line." }
      if (t.message.includes("You are the Seraph for check")) return json({ passed: true, evidence: [], asked: [wish2], tried: [{ did: "cat bye.txt", saw: "Bye." }], unsure: [] })
      if (!commit && t.turn === 1 && !t.message.includes("An earlier Angel reviewed commit")) {
        // It answers last, so that what the other one saw is known when the repair begins.
        setTimeout(() => finishFakeThread(t.thread, json({ passed: false, evidence: ["Read hello.txt."], asked: [{ of: 1, there: false, saw: "hello.txt lacks the closing period." }] })), 6_000)
        return { status: "running", text: "" }
      }
      reviews++
      if (reviews === 1) {
        second = t.message
        range = /git diff ([0-9a-f]{40}\.\.[0-9a-f]{40})/.exec(t.message)?.[1] ?? ""
        if (range) changed = t.git("diff", "--name-only", range).trim()
        // Says nothing about the earlier blocker.
        return json({ passed: true, evidence: ["bye.txt reads Bye."] })
      }
      return json({ passed: true, evidence: ["hello.txt reads Hello. with its period."], gone: [1] })
    },
  }))
  const q = c.post(p, { title: "Two files", goal: "Write Hello. in hello.txt.", words: ["Write Bye. in bye.txt."] })
  const done = await c.waitFor(q.id, x => x.state === "delivered", 45_000) as Kept
  need(range && changed === "hello.txt", `The second Angel was not pointed at the repair alone: ${range} ${changed}`)
  need(second.includes("Wish 2: bye.txt reads Bye. on its only line.") && second.includes("Check in full: wish 1."), "The earlier observation did not reach the next Angel")
  need(reviews === 2 && done.round === 2, `A silent pass closed the blocker, or cost a new thread: ${reviews} reviews in round ${done.round}`)
  need(done.findings?.every(f => !f.open) && done.reviewed?.commit === done.passed, "The repaired blocker or the reviewed commit was not kept")
})
