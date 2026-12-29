/** A God that asks with the question tool of its provider: the person gets that question with its choices, and the answer comes back. */
import { need } from "../trial-root.ts"
import { god, scenario } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

type Kit = Parameters<Parameters<typeof scenario>[1]>[0]

function setup(c: Kit) {
  const p = c.project({ name: "ToolQuestion", push: "alone" })
  const owner = c.store.save("user", { id: "owner-tq", name: "Alex", email: "alex@test.invalid", role: "owner", at: Date.now() })
  const mia = c.store.save("user", { id: "guest-tq", name: "Mia", email: "mia@test.invalid", role: "guest", at: Date.now() })
  c.store.savePeople(p.id, [mia.id], [])
  // What the T3 Code CLI tells of a tool question: that there is one, never its words.
  const asked = { status: "running" as const, pendingRequestCount: 1, pendingQuestionRequestIds: ["req-1"] }
  const layouts = [
    { label: "Focus", description: "One decision at a time" },
    { label: "Compact", description: "Everything on one line" },
    { label: "Split", description: "List beside details" },
  ]
  const turns: { thread: string; message: string }[] = []
  c.agent(byRole({
    god: t => {
      if (t.message.includes("Stop now.")) return "Stopped."
      turns.push({ thread: t.thread, message: t.message })
      // Only the thread that asked still knows its question.
      if (t.turn > 1 && t.message.includes("question tool does not reach")) {
        const first = turns.find(x => x.thread === t.thread)!.message.split("Open notes (handle every one):").at(-1)!
        const id = /\[([0-9a-f]{6})\]/i.exec(first)?.[1] ?? ""
        if (first.includes("shelf layout")) return json({ reply: "Which shelf layout?", asks: true, notes: [{ id, became: "answer" }],
          answers: layouts.map(o => o.label), options: layouts })
        if (first.includes("member colour")) return json({ reply: "Which colour?", asks: true, notes: [{ id, became: "answer" }], answers: ["Lake", "Forest"] })
        return asked
      }
      const open = t.message.split("Open notes (handle every one):").at(-1)!
      const tag = /\[([0-9a-f]{6})\]/i.exec(open)?.[1] ?? ""
      if (/\]\s[^\n]*: Compact/.test(open)) return json({ reply: "Compact it is.", asks: false, notes: [{ id: tag, became: "answer" }] })
      if (open.includes("run the tool")) return { status: "running", pendingRequestCount: 1, pendingApprovalRequestIds: ["perm-1"], pendingRequests: [{ kind: "approval" }] }
      return asked
    },
  }))
  const replyTo = (id: string) => c.store.all("message").find(m => m.id.startsWith(`reply-${id}-`))
  const wish = async (text: string, by: string, more: object = {}) => {
    const n = god.wish(c.store.get("project", p.id)!, { text, by, ...more })
    await c.waitUntil(`"${text}" is settled`, () => {
      const m = c.store.get("message", n.id)!
      return m.note === "done" || m.state === "failed"
    }, 20_000)
    return c.store.get("message", n.id)!
  }

  return { owner, mia, turns, replyTo, wish }
}

await scenario("god tool question: reaches the owner with its choices and the reply comes back to the God", async c => {
  const { owner, turns, replyTo, wish } = setup(c)
  const first = await wish("Pick a shelf layout with me", owner.id)
  const question = replyTo(first.id)
  need(first.state !== "failed" && question?.asks === true, `The question of the tool never reached the owner: ${JSON.stringify({ first, question })}`)
  need(question.text === "Which shelf layout?" && question.answers?.join() === "Focus,Compact,Split", `Choices were lost: ${JSON.stringify(question)}`)
  need(question.options?.[1]?.detail === "Everything on one line", `What a choice means was lost: ${JSON.stringify(question.options)}`)
  need(turns.length === 2 && turns[0]!.thread === turns[1]!.thread, `The God must repeat its question in the thread that asked it: ${JSON.stringify(turns.map(x => x.thread))}`)
  need(turns[0]!.message.includes("question tool"), "The God must hear at once that its question tool reaches nobody")

  // The answer goes to the God together with what it answers, in whatever thread comes next.
  const answer = await wish("Compact", owner.id, { re: { message: question.id, project: question.project, from: "god", text: question.text } })
  const heard = turns.at(-1)!.message
  need(heard.includes("> Which shelf layout?") && /Choices offered: Focus; Compact; Split/.test(heard), `The God does not hear what was answered:\n${heard.slice(-900)}`)
  need(replyTo(answer.id)?.text === "Compact it is.", "The God must go on from the answer")
})

await scenario("god tool question: a member's question goes to that member", async c => {
  const { mia, turns, replyTo, wish } = setup(c)
  const note = await wish("Choose the member colour", mia.id), theirs = replyTo(note.id)
  need(theirs?.asks && theirs.to === mia.id && theirs.answers?.join() === "Lake,Forest", `A member's question must go to that member: ${JSON.stringify({ theirs, note, turns: turns.map(x => [x.thread, x.message.slice(-200)]) })}`)
})

await scenario("god tool question: a permission is never answered or shown as a question", async c => {
  const { owner, turns, replyTo, wish } = setup(c)
  // A permission is no question. It is never shown as one and nobody can grant it here.
  const denied = await wish("Please run the tool", owner.id)
  need(!turns.some(x => x.message.includes("question tool does not reach") && turns.find(y => y.thread === x.thread)!.message.includes("run the tool")),
    "A permission must never be answered")
  need(denied.state === "failed" && !replyTo(denied.id), `A permission became an ordinary question: ${JSON.stringify(replyTo(denied.id))}`)
})
