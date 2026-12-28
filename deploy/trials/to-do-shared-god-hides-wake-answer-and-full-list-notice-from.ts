/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, quests, sharedMod, searchMod, todosMod, scenario } from "../trial-kit.ts"

await scenario("to-do: shared God hides wake answer and full-list notice from member, and Put back holds", async c => {
  const pushMod = await import("../../src/push.ts")
  const owner = c.store.save("user", { id: "u-todo-6b-o", name: "Alex", email: "alex6b@test.invalid", role: "owner", at: 1 })
  const guestUser = c.store.save("user", { id: "u-todo-6b-g", name: "Sam", email: "sam6b@test.invalid", role: "guest", at: 2 })
  const p = c.project({ name: "HarborTwo", push: "alone" })
  const p2 = c.project({ name: "PutBackWS", push: "alone" })
  c.store.savePeople(p.id, [guestUser.id], [])
  const guestMe = { id: guestUser.id, owner: false, session: "sg-6b" }
  const memberPrompts: string[] = []

  c.agent(byRole({
    god: t => {
      const openSection = t.message.split("Open notes (handle every one):")[1] ?? t.message
      const tags = [...openSection.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (openSection.includes("SECRET_WAKE_TODO_DELTA")) {
        return json({
          reply: "Reminder: SECRET_WAKE_TODO_DELTA @Sam SECRET_WAKE_REPLY_DELTA.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      }
      if (openSection.includes("SECRET_WAKE_TODO")) {
        return json({
          reply: "Reminder: SECRET_WAKE_TODO @Sam SECRET_WAKE_REPLY.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      }
      if (openSection.includes("Fill all twenty-one items")) {
        const batch = Array.from({ length: 20 }, (_, i) => ({ text: `Hidden shared item #${i + 1}` }))
        batch.push({ text: "@Sam SECRET_OVERFLOW_TODO" })
        return json({
          reply: "Noted what fit.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          todo: batch,
        })
      }
      if (/Putback (with|after) stopped/.test(openSection)) {
        const tdTag = openSection.match(/To-do \[([0-9a-f]{6})\]:/)?.[1]
        return json({
          reply: "Dropping stopped putback item.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
          ...(tdTag ? { todo: [{ id: tdTag, do: "drop" }] } : {}),
        })
      }
      if (openSection.includes("Putback ")) {
        return json({
          reply: openSection.includes("Putback timed at") ? "Reminder: Putback timed at." : "Reminder: Putback after delivered.",
          asks: false,
          notes: tags.map(id => ({ id, became: "answer" })),
        })
      }
      memberPrompts.push(t.message)
      return json({
        reply: "Answered member.",
        asks: false,
        notes: tags.map(id => ({ id, became: "answer" })),
      })
    },
  }))

  // Part 1: Shared God answers a wake AND fills the 20-item list while member is connected.
  const guestFeed: string[] = []
  const conn = sharedMod.connect(guestMe, txt => guestFeed.push(txt), () => {})
  try {
    const normalCall = c.store.save("message", {
      id: "m-trial-normal-call", project: p.id, from: "you", by: owner.id,
      text: "Hello @Sam normal shared message.", at: Date.now(), note: "done",
    })
    const tdWake = c.store.save("todo", {
      id: "td6b00000001", project: p.id, text: "Remind me about SECRET_WAKE_TODO @Sam SECRET_WAKE_REPLY", by: "god", state: "open",
      when: { now: true }, order: 1, at: Date.now(), changed: Date.now(),
    })
    await c.waitUntil("first wake answered", () =>
      c.store.get("todo", tdWake.id)?.state === "done" && !!c.store.get("project", p.id)?.god?.ended)
    const wakeMsg1 = c.store.all("message").find(m => m.project === p.id && m.todo?.id === tdWake.id)!
    const wakeReply1 = c.store.all("message").find(m => m.project === p.id && m.id.startsWith(`reply-${wakeMsg1.id}-`))!
    need(wakeReply1 && wakeReply1.text.includes("SECRET_WAKE_REPLY"), "Wake reply must be saved for the owner.")

    const mFill = god.wish(c.store.get("project", p.id)!, { text: "Fill all twenty-one items.", by: owner.id })
    await c.waitUntil("fill turn done", () =>
      c.store.get("message", mFill.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
    const limitMsg = c.store.all("message").find(m => m.project === p.id && m.id.startsWith("todo-limit-"))!
    need(limitMsg && limitMsg.text.includes("SECRET_OVERFLOW_TODO"), "todo-limit notice must be saved for the owner.")

    // Member turn 1 (full prompt).
    sharedMod.say(guestMe, { id: "a0000006b001", project: p.id, text: "First member question.", media: [] })
    await c.waitUntil("member turn 1 done", () =>
      c.store.get("message", "a0000006b001")?.note === "done" && !!c.store.get("project", p.id)?.memberGod?.ended)

    // Trigger a second wake answer in between member turns to verify delta chatOf too!
    await Bun.sleep(5)
    const oneOpen = c.store.all("todo").find(t => t.project === p.id && t.state === "open")!
    todosMod.setOwnerTodo({ id: oneOpen.id, state: "done" })
    const tdWake2 = c.store.save("todo", {
      id: "td6b00000002", project: p.id, text: "Remind me about SECRET_WAKE_TODO_DELTA @Sam SECRET_WAKE_REPLY_DELTA", by: "god", state: "open",
      when: { now: true }, order: 0, at: Date.now(), changed: Date.now(),
    })
    await c.waitUntil("second wake answered", () =>
      c.store.get("todo", tdWake2.id)?.state === "done" && !!c.store.get("project", p.id)?.god?.ended)

    // Member turn 2 (delta prompt).
    sharedMod.say(guestMe, { id: "a0000006b002", project: p.id, text: "Second member question.", media: [] })
    await c.waitUntil("member turn 2 done", () =>
      c.store.get("message", "a0000006b002")?.note === "done" && !!c.store.get("project", p.id)?.memberGod?.ended)

    const secrets = ["SECRET_WAKE_TODO", "SECRET_WAKE_REPLY", "SECRET_WAKE_TODO_DELTA", "SECRET_WAKE_REPLY_DELTA", "SECRET_OVERFLOW_TODO"]
    need(memberPrompts.length === 2, `Expected 2 member turns, got ${memberPrompts.length}`)
    for (const prompt of memberPrompts) {
      for (const s of secrets) need(!prompt.includes(s), `Member prompt leaked ${s}:\n${prompt}`)
    }
    const gDocs = sharedMod.docsFor(guestMe)
    const gOlder = sharedMod.older(guestMe, p.id, Number.MAX_SAFE_INTEGER)
    const gDocsStr = JSON.stringify(gDocs)
    const gOlderStr = JSON.stringify(gOlder)
    const feedStr = guestFeed.join("\n")
    need(gDocs.todo.length === 0, `docsFor(member) must have zero todos, got ${gDocs.todo.length}`)
    for (const s of secrets) {
      need(!gDocsStr.includes(s), `docsFor(member) leaked ${s}`)
      need(!gOlderStr.includes(s), `older(member) leaked ${s}`)
      need(!feedStr.includes(s), `live feed leaked ${s}`)
      need(searchMod.search(guestMe, { project: p.id, text: s }).length === 0, `member search leaked ${s}`)
    }
    need(pushMod.buildCalledPayload(guestMe, normalCall.id) !== undefined, "Normal @Sam message must still build called push payload.")
    need(pushMod.buildCalledPayload(guestMe, wakeReply1.id) === undefined, "Wake reply must not build called push payload for member.")
    need(pushMod.buildCalledPayload(guestMe, limitMsg.id) === undefined, "todo-limit notice must not build called push payload for member.")
  } finally {
    conn.off()
  }

  // Part 2: Put back holds across all four fired cases (at, after, with, stopped).
  const HOUR = 3_600_000
  // The saved reminder reply must follow the wake on the real chat clock.
  let fakeNow = Date.now() - 3 * HOUR
  todosMod.todoClock.now = () => fakeNow

  const qDel = c.store.save("quest", { id: "q-6b-del", n: 1, project: p2.id, title: "Delivered Q", goal: "g", state: "paused", round: 1, at: fakeNow })
  const qStop = c.store.save("quest", { id: "q-6b-stop", n: 2, project: p2.id, title: "Stopped Q", goal: "g", state: "paused", round: 1, at: fakeNow })
  const tAt = todosMod.setOwnerTodo({ project: p2.id, text: "Remind me about Putback timed at", when: { at: fakeNow + HOUR } }, fakeNow)
  const tAfter = todosMod.setOwnerTodo({ project: p2.id, text: "Remind me about Putback after delivered", when: { after: qDel.id } }, fakeNow)
  const tWith = c.store.save("todo", {
    id: "td6b00000003", project: p2.id, text: "Putback with delivered", by: "god", state: "open",
    when: { with: qDel.id }, order: 50, at: fakeNow, changed: fakeNow,
  })
  const tStopAfter = todosMod.setOwnerTodo({ project: p2.id, text: "Putback after stopped", when: { after: qStop.id } }, fakeNow)
  const tStopWith = c.store.save("todo", {
    id: "td6b00000004", project: p2.id, text: "Putback with stopped", by: "god", state: "open",
    when: { with: qStop.id }, order: 60, at: fakeNow, changed: fakeNow,
  })

  fakeNow += 2 * HOUR
  c.store.save("quest", { ...qDel, state: "delivered", ended: fakeNow, closed: true, cleaned: true })
  c.store.save("quest", { ...qStop, state: "stopped", ended: fakeNow, closed: true, cleaned: true })

  const ids = [tAt.id, tAfter.id, tWith.id, tStopAfter.id, tStopWith.id]
  await c.waitUntil("all five fired todos closed", () =>
    ids.every(id => c.store.get("todo", id)?.state !== "open")
    && !c.store.get("project", p2.id)?.reading?.length
    && !!c.store.get("project", p2.id)?.god?.ended)

  const wakesBefore = c.store.all("message").filter(m => m.project === p2.id && !!m.todo).length
  need(wakesBefore === 4, `Expected 4 wakes before Put back, got ${wakesBefore}`)

  for (const id of ids) todosMod.setOwnerTodo({ id, state: "open" }, fakeNow + 1_000)
  fakeNow += 60_000
  for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }

  const wakesAfter = c.store.all("message").filter(m => m.project === p2.id && !!m.todo).length
  need(wakesAfter === wakesBefore, `Put back must not create spurious wakes: before=${wakesBefore} after=${wakesAfter}`)
  for (const id of ids) {
    const td = c.store.get("todo", id)!
    need(td.state === "open" && td.when === undefined && td.due === undefined,
      `Reopened to-do ${id} must stay open without fired when: ${JSON.stringify(td)}`)
  }
})
