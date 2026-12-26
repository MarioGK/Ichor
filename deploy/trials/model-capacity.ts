/** A busy provider should neither spend a quest attempt nor lose unfinished work. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { defaultModels, god, models, scenario, passCheck } from "../trial-kit.ts"

const astra = "codex/gpt-6.3-astra:medium"
const sonnet = "claudeAgent/claude-sonnet-5-5:medium"

await scenario("model capacity switches Leader, builder and Angel without losing the worktree", async c => {
  const p = c.project({
    push: "alone", fallback: "auto",
    models: { ...defaultModels, party: astra, judge: sonnet },
    allowed: { leader: [defaultModels.god, astra], party: [sonnet], judge: [defaultModels.helper!] },
  })
  const attempts: string[] = []
  c.agent(byRole({
    leader: [
      t => {
        attempts.push(t.model)
        return { text: "", error: "Anthropic API: 529 Overloaded", status: "failed" }
      },
      t => {
        attempts.push(t.model)
        return json({
          summary: "Write capacity.txt.", hard: 1,
          tasks: [{ n: 1, title: "Write file", brief: "Create capacity.txt", role: "builder", done_means: "Two lines", files: ["capacity.txt"], after: [] }],
          tests: ["capacity.txt has both lines"], ask: false,
        })
      },
    ],
    builder: [
      t => {
        attempts.push(t.model)
        t.write("capacity.txt", "before\n")
        return { text: "", error: "OpenAI: out of capacity", status: "failed" }
      },
      t => {
        attempts.push(t.model)
        t.write("capacity.txt", readFileSync(join(t.worktree, "capacity.txt"), "utf8") + "after\n")
        t.ship("Finish capacity.txt")
        return json({ done: true, summary: "Finished", checks: [{ what: "cat capacity.txt", passed: true, saw: "ok" }] })
      },
    ],
    check: passCheck,
    judge: [
      t => {
        attempts.push(t.model)
        return { text: "", error: "Anthropic API: 529 Overloaded", status: "failed" }
      },
      t => {
        attempts.push(t.model)
        return json({ passed: true, evidence: ["Both lines"], problems: [] })
      },
    ],
  }))
  try {
    const q = c.post(p, { title: "Switch models", goal: "Write two lines in capacity.txt" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(attempts.join() === [p.models.leader, astra, astra, sonnet, sonnet, defaultModels.helper].join(), `Unexpected models: ${attempts.join()}`)
    need(c.mainFile(p, "capacity.txt") === "before\nafter\n", "Builder lost its original work")
    need(done.events?.filter(e => e.what === "lost" && e.cause === "room").length === 3, "All three switches must report capacity")
    need(!models.limited.size && c.tasks(q.id)[0]?.tries === 1, "Provider overload spent a quota or attempt")
  } finally { models.clearLimits() }
})

await scenario("model capacity preserves the owner's open God request and switches models", async c => {
  const p = c.project({ fallback: "auto", allowed: { god: [astra] } })
  const attempts: string[] = []
  c.agent(byRole({
    god: t => {
      attempts.push(t.model)
      if (attempts.length === 1) return { status: "failed", text: "", error: "Model is out of capacity" }
      const id = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1]
      return json({ reply: "Ready.", asks: false, notes: [{ id, became: "answer" }] })
    },
  }))
  try {
    const note = god.wish(p, { text: "Are we ready?" })
    for (let i = 0; i < 4; i++) await god.godStep(c.store.get("project", p.id)!)
    need(attempts.join() === [p.models.god, astra].join(), `Unexpected God models: ${attempts.join()}`)
    const answered = c.store.get("message", note.id)
    need(answered?.note === "done" && answered.became?.kind === "answer" && !answered.missed, `Lost God request: ${JSON.stringify(answered)}`)
    need(!models.limited.size, "Provider overload wrote a quota")
  } finally { models.clearLimits() }
})
