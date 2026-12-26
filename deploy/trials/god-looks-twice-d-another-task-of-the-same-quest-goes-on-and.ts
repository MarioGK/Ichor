/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, stuckMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: d another task of the same quest goes on and finishes while one is held", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const p = c.project({ name: "TwiceParallel", push: "alone" })

  let t1Starts = 0
  let t2Starts = 0
  let godEntered = false
  let releaseTask2!: () => void
  const task2Gate = new Promise<void>(r => { releaseTask2 = r })
  let releaseGod!: () => void
  const godGate = new Promise<void>(r => { releaseGod = r })

  c.agent(byRole({
    leader: json({
      summary: "Two independent files a.txt and b.txt.",
      hard: 1,
      tasks: [
        {
          n: 1, title: "Write a.txt", brief: "Write from-a to a.txt", role: "builder",
          done_means: "a.txt has from-a",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["a.txt"], after: [],
        },
        {
          n: 2, title: "Write b.txt", brief: "Write from-b to b.txt", role: "builder",
          done_means: "b.txt has from-b",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["b.txt"], after: [],
        },
      ],
      tests: ["a.txt and b.txt exist"],
      ask: false,
    }),
    builder: async t => {
      if (t.title.includes("[T1]")) {
        if (t.turn === 1) t1Starts++
        if (t1Starts <= 2) return `Task 1 ended without JSON on try ${t1Starts}.`
        t.write("a.txt", "from-a\n")
        t.ship("Ship a.txt")
        return json({ done: true, result: "Wrote a.txt.", summary: "Wrote a.txt." })
      }
      t2Starts++
      await task2Gate
      t.write("b.txt", "from-b\n")
      t.ship("Ship b.txt")
      return json({ done: true, result: "Wrote b.txt.", summary: "Wrote b.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered a.txt and b.txt.", evidence: ["both files ok"], problems: [] }),
    god: async () => {
      godEntered = true
      await godGate
      return json({
        reply: "Task 1 stopped twice without JSON.\nRestarting task 1 now.",
        fix: { do: "repair", text: "Write a.txt and end with the JSON block." },
      })
    },
  }))

  const q = c.post(p, { title: "Parallel task finishes while one held", goal: "a.txt and b.txt exist" })
  await c.waitUntil("god enters wake for task 1", () => godEntered)

  // Let task 2 finish while task 1 is still held waiting on the God!
  releaseTask2()
  await c.waitUntil("task 2 done while task 1 held", () =>
    c.tasks(q.id).find(t => t.n === 2)?.state === "done",
  )

  for (let i = 0; i < 4; i++) {
    quests.tick()
    await Bun.sleep(30)
  }
  const qMid = c.store.get("quest", q.id)!
  const t1Mid = c.tasks(q.id).find(t => t.n === 1)!
  const t2Mid = c.tasks(q.id).find(t => t.n === 2)!
  need(qMid.state === "working", `Quest must stay working while task 1 is held, got ${qMid.state}`)
  need(t1Mid.state === "stuck" && t1Starts === 2, `Task 1 must stay held at 2 tries, got state=${t1Mid.state} starts=${t1Starts}`)
  need(t2Mid.state === "done" && t2Starts === 1, `Task 2 must have gone on and finished while task 1 was held`)

  releaseGod()
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver once task 1 is repaired.")
  need(c.mainFile(p, "a.txt") === "from-a\n" && c.mainFile(p, "b.txt") === "from-b\n", "Both files must land on main.")
})
