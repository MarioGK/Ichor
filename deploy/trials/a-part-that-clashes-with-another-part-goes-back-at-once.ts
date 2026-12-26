/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("a part that clashes with another part goes back at once", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  let questId = "", t2Turn = 0, t2FirstThread = "", t2SecondThread = "", t2SecondPrompt = ""
  c.agent(byRole({
    leader: json({
      summary: "Two parallel builders edit shared.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Parallel one", brief: "Write line one to shared.txt", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
        { n: 2, title: "Parallel two", brief: "Write line two to shared.txt", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
      ],
      tests: ["shared.txt has one and two"],
      ask: false,
    }),
    builder: async t => {
      if (t.title.includes("Parallel one")) {
        t.write("shared.txt", "one\n")
        t.ship("Task one writes one")
        return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
      }
      t2Turn++
      if (t2Turn === 1) {
        t2FirstThread = t.thread
        for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(30)) {
          if (questId && c.tasks(questId).find(x => x.n === 1)?.state === "done") break
        }
        t.write("shared.txt", "two-only\n")
        t.ship("Task two conflicting commit")
        return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-only" }] })
      }
      t2SecondThread = t.thread
      t2SecondPrompt = t.message
      t.git("fetch", "-q", "origin")
      const qDoc = c.store.get("quest", questId)!
      try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
      t.write("shared.txt", "one\ntwo\n")
      t.ship("Task two merged both sides")
      return json({ done: true, summary: "Merged both", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
    },
    judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
  }))
  const q = c.post(p, { title: "Conflict skips check", goal: "shared.txt has one and two" })
  questId = q.id
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(t2FirstThread && t2SecondThread === t2FirstThread, `Expected task 2 merge retry in same thread (${t2FirstThread}), got ${t2SecondThread}.`)
  need(t2SecondPrompt.includes(`origin/ichor/q${q.n}`) && t2SecondPrompt.includes("shared.txt") && t2SecondPrompt.includes("keep both sides"),
    `Expected merge instructions in task 2 retry prompt, got:\n${t2SecondPrompt}`)
  const t2 = c.tasks(q.id).find(t => t.n === 2)
  need(t2 && t2.tries === 1 && !t2.tried?.length, `Task 2 merge conflict must keep tries=1, got tries=${t2?.tries} tried=${JSON.stringify(t2?.tried)}.`)
  need((done.events ?? []).some(e => e.what === "again" && e.n === 2 && e.cause === "merge" && e.from === "task"),
    "Expected again event with cause='merge' and from='task' for task 2.")
  need(c.mainFile(p, "shared.txt") === "one\ntwo\n", `Expected shared.txt to have one and two, got ${c.mainFile(p, "shared.txt")}`)
})
