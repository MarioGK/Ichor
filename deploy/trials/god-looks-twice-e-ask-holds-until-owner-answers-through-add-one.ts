/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, sharedMod, stuckMod, needsMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("god looks twice: e ask holds until owner answers through add, one need, next try gets question and answer", async c => {
  stuckMod.slowHelp.on = true
  c.rawAnswers(true)
  const owner = c.store.save("user", { id: "u-tw-e-o", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
  const guestUser = c.store.save("user", { id: "u-tw-e-g", name: "Guest", email: "g@test.invalid", role: "guest", at: 2 })
  const outUser = c.store.save("user", { id: "u-tw-e-out", name: "Outsider", email: "out@test.invalid", role: "guest", at: 3 })
  const outMe = { id: outUser.id, owner: false, session: "s-tw-out" } as const
  const p = c.project({ name: "TwiceAsk", push: "alone" })
  c.store.savePeople(p.id, [guestUser.id], [])

  let leaderStarts = 0
  let builderStarts = 0
  let thirdSawQA = false
  const question = "Should task 1 skip the optional cache? Yes or no."

  c.agent(byRole({
    leader: () => {
      leaderStarts++
      return json({
        summary: "Write asked.txt.",
        hard: 1,
        tasks: [{
          n: 1, title: "Build cache config", brief: "Write asked.txt", role: "builder",
          done_means: "asked.txt exists",
          proof: [{ run: "true", why: "trial mock" }],
          files: ["asked.txt"], after: [],
        }],
        tests: ["asked.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      if (t.turn === 1) builderStarts++
      if (builderStarts <= 2) return `Builder stopped without JSON on try ${builderStarts}.`
      thirdSawQA = t.message.includes(question) && t.message.includes('The owner answered: "Yes"')
      t.write("asked.txt", "skip-cache\n")
      t.ship("Ship after owner answer")
      return json({ done: true, result: "Wrote asked.txt.", summary: "Wrote asked.txt." })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Delivered asked.txt.", evidence: ["asked.txt ok"], problems: [] }),
    god: () => json({
      reply: `Task 1 stopped twice without a result.\n${question}`,
      fix: { do: "ask", text: question },
    }),
  }))

  const q = c.post(p, { title: "Twice ask owner", goal: "asked.txt reflects owner decision", by: guestUser.id })
  const qAsked = await c.waitFor(q.id, x => x.help?.case?.what === "twice" && x.help.state === "asked")

  // Must stay held while waiting for owner's answer (even across ticks).
  for (let i = 0; i < 6; i++) {
    quests.tick()
    await Bun.sleep(30)
  }
  need(c.store.get("quest", q.id)?.state === "working", "Quest must stay working while waiting for owner answer.")
  need(builderStarts === 2 && leaderStarts === 1, `Held task must not restart or replan before owner answers (b=${builderStarts}, l=${leaderStarts})`)

  const fixMsg = c.store.all("message").find(m => m.id.startsWith(`fix-${q.id}-`))!
  need(!!fixMsg && !fixMsg.to, "Question line must ask only the owner (to undefined).")
  need(sharedMod.view(outMe, "message", fixMsg) === undefined, "Outsider must never see the fix question message.")

  const ownerNeeds = needsMod.openNeeds({
    quests: [qAsked],
    tasks: c.tasks(q.id),
    messages: c.store.all("message"),
    projects: [p],
    users: [owner, guestUser],
  }).filter(n => n.quest === q.id || n.message === fixMsg.id)
  need(ownerNeeds.length === 1, `Expected exactly 1 need when God asks, got ${ownerNeeds.length}: ${JSON.stringify(ownerNeeds)}`)
  need(ownerNeeds[0]!.body.includes(question), `Need body must hold the question: ${ownerNeeds[0]!.body}`)
  need(!ownerNeeds[0]!.answers.some(a => a.do === "again" || /try again/i.test(a.label)), "Ask need must not offer Try again.")
  const memberNeeds = needsMod.openNeeds({
    quests: [qAsked],
    tasks: c.tasks(q.id),
    messages: c.store.all("message"),
    projects: [p],
    users: [owner, guestUser],
    member: guestUser.id,
  }).filter(n => n.quest === q.id || n.message === fixMsg.id)
  need(memberNeeds.length === 0, `Member must get 0 needs for owner-only twice question, got ${JSON.stringify(memberNeeds)}`)

  // Owner answers through add() -> held step restarts with question and answer in its words.
  quests.add(qAsked, "Yes")
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.state === "delivered", "Quest must deliver after owner answers via add().")
  need(Number(builderStarts) === 3 && Number(leaderStarts) === 1, `Expected 3 builder starts and no replan, got b=${builderStarts} l=${leaderStarts}`)
  need(thirdSawQA, "Next try after owner answer must receive both question and answer in its words.")
  need(c.mainFile(p, "asked.txt") === "skip-cache\n", "Delivered file must land on main.")
})
