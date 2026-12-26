/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, scenario, passCheck } from "../trial-kit.ts"

await scenario("fresh start g: quests go on and post-line quest messages count as new", async c => {
  const p = c.project({ push: "alone" })
  const oldMsg = god.wish(p, { text: "OLD_CHAT_BEFORE_QUEST" })
  c.store.save("message", { ...oldMsg, note: "done", became: { kind: "answer" } })

  let postFreshGodPrompt = ""
  c.agent(byRole({
    leader: json({
      summary: "Add keep.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write keep", brief: "Write keep.txt", role: "builder", done_means: "keep.txt exists", files: ["keep.txt"], after: [] }],
      tests: ["keep.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("keep.txt", "kept\n")
      t.ship("Add keep.txt")
      return json({ done: true, summary: "Wrote keep.txt", checks: [{ what: "cat keep.txt", passed: true, saw: "kept" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered keep.txt cleanly.", evidence: ["keep.txt exists"], problems: [] }),
    god: t => {
      postFreshGodPrompt = t.message
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({ reply: "Saw delivery", notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))

  // Post a quest, then immediately start fresh while the quest runs.
  const q = c.post(p, { title: "Keep going after fresh start", goal: "keep.txt exists" })
  const line = god.startFresh({ project: p.id, after: "" })!
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "keep.txt") === "kept\n", "Quest must go on and deliver after fresh start.")

  // The delivery message written after the line must have at >= line.at and appear in the fresh God's history.
  const doneMsg = c.store.all("message").find(m => m.project === p.id && m.quest === done.id && m.id.startsWith("done-"))
  need(!!doneMsg && doneMsg.at >= line.at, `Delivery message must be after fresh line: ${JSON.stringify(doneMsg)}`)

  const mAfter = god.wish(c.store.get("project", p.id)!, { text: "What just shipped?" })
  await c.waitUntil("post-delivery fresh turn done", () => c.store.get("message", mAfter.id)?.note === "done")
  need(postFreshGodPrompt.includes("Delivered keep.txt cleanly.") && !postFreshGodPrompt.includes("OLD_CHAT_BEFORE_QUEST"),
    `Fresh God prompt should see post-line delivery and not pre-line chat:\n${postFreshGodPrompt}`)
})
