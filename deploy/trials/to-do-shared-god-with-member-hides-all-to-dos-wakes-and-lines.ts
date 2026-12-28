/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { sharedMod, todosMod, scenario } from "../trial-kit.ts"

await scenario("to-do: shared God with member hides all to-dos, wakes and lines, and blocks member writes", async c => {
  const owner = c.store.save("user", { id: "u-todo-6-o", name: "Alex", email: "alex6@test.invalid", role: "owner", at: 1 })
  const guestUser = c.store.save("user", { id: "u-todo-6-g", name: "Sam", email: "sam6@test.invalid", role: "guest", at: 2 })
  const p = c.project({ name: "Harbor", push: "alone" })
  c.store.savePeople(p.id, [guestUser.id], [])
  const guestMe = { id: guestUser.id, owner: false, session: "sg" }

  // Seed an open owner to-do (and its chat line) BEFORE connecting the member socket.
  const secretTodo = todosMod.setOwnerTodo({ project: p.id, text: "SECRET_OWNER_TODO", when: { at: Date.now() + 3_600_000 } })
  const guestFeed: string[] = []
  const conn = sharedMod.connect(guestMe, txt => guestFeed.push(txt), () => {})
  try {
    // Trigger live to-do changes, a chat line, and a wake note while member socket is live.
    const dueTodo = c.store.save("todo", {
      id: "td-member-wake", project: p.id, text: "SECRET_WAKE_TODO", by: "god", state: "open",
      when: { now: true }, order: 5, at: Date.now(), changed: Date.now(),
    })
    const wakes = todosMod.todosDue()
    need(wakes.length === 1 && wakes[0]!.todo?.id === dueTodo.id, "Owner wake note must be created.")
    // Close the wake note before the member turn so the engine focuses cleanly on the member turn, while keeping wake message in store.
    todosMod.setOwnerTodo({ id: dueTodo.id, state: "done" })
    const todosBefore = c.store.all("todo").filter(t => t.project === p.id).map(t => `${t.id}:${t.state}:${t.text}`).sort()

    const memberPrompts: string[] = []
    c.agent(byRole({
      god: t => {
        memberPrompts.push(t.message)
        const tags = [...t.message.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
        return json({
          reply: "Answered member.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: [{ text: "Illegal member todo" }],
        })
      },
    }))

    // Member message in shared God chat.
    sharedMod.say(guestMe, { project: p.id, text: "Hello Harbor, member asks for a todo.", media: [] })
    await c.waitUntil("member message answered", () => {
      const m = c.store.all("message").find(x => x.project === p.id && x.by === guestUser.id)
      return m?.note === "done" && !!c.store.get("project", p.id)?.memberGod?.ended
    })

    need(memberPrompts.length === 1, `Expected 1 member turn, got ${memberPrompts.length}`)
    for (const prompt of memberPrompts) {
      need(!prompt.includes("SECRET_OWNER_TODO") && !prompt.includes("SECRET_WAKE_TODO") && !prompt.includes("- todo:") && !prompt.includes("To-do:") && !prompt.includes("To-do updates:") && !prompt.includes(todosMod.todoTag(secretTodo.id)),
        `Member prompt leaked to-do data or ability:\n${prompt}`)
    }

    const todosAfter = c.store.all("todo").filter(t => t.project === p.id).map(t => `${t.id}:${t.state}:${t.text}`).sort()
    need(JSON.stringify(todosAfter) === JSON.stringify(todosBefore),
      `Member message may not change to-do list: before=${JSON.stringify(todosBefore)} after=${JSON.stringify(todosAfter)}`)

    // Check shared.docsFor for member: zero todos, zero todo lines, zero wake notes.
    const gDocs = sharedMod.docsFor(guestMe)
    need(gDocs.todo.length === 0, `shared.docsFor(member) must return no todos, got ${gDocs.todo.length}`)
    need(!gDocs.message.some(m => m.todo || m.todos || m.text.includes("SECRET_OWNER_TODO") || m.text.includes("SECRET_WAKE_TODO")),
      `shared.docsFor(member) leaked todo message or wake: ${JSON.stringify(gDocs.message)}`)
    need(!JSON.stringify(gDocs).includes("SECRET_OWNER_TODO") && !JSON.stringify(gDocs).includes("SECRET_WAKE_TODO"),
      "shared.docsFor(member) leaked secret to-do text.")

    // Check live socket feed for member: zero todo docs, zero todo lines, zero wakes.
    const parsedFeed = guestFeed.map(x => JSON.parse(x) as Record<string, unknown>)
    need(!parsedFeed.some(e => e.kind === "todo"), `Live member feed leaked todo event: ${JSON.stringify(parsedFeed)}`)
    need(!parsedFeed.some(e => {
      const doc = e.doc as Record<string, unknown> | undefined
      return e.kind === "message" && doc && ("todo" in doc || "todos" in doc)
    }), `Live member feed leaked todo line or wake: ${JSON.stringify(parsedFeed)}`)
    need(!guestFeed.join("\n").includes("SECRET_OWNER_TODO") && !guestFeed.join("\n").includes("SECRET_WAKE_TODO"),
      `Live member feed leaked secret to-do text: ${guestFeed.join("\n")}`)
  } finally {
    conn.off()
  }
})
