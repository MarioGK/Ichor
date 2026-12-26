/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, sharedMod, scenario } from "../trial-kit.ts"

await scenario("the owner and a member write at the same time: two threads, one chat, and each thread hears of the other", async c => {
  const p = c.project({ name: "Harbor", push: "ask" }), other = c.project({ name: "Quarry", push: "ask" })
  c.store.save("user", { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: 1 })
  c.store.save("user", { id: "member-9", name: "Nora", email: "nora@example.com", role: "guest", at: 1 })
  c.store.savePeople(p.id, ["member-9"], [])
  const turns: { message: string; thread: string; members: boolean }[] = []
  // The God of the other workspace has turns too, whenever it likes. They are its own, and not what is looked at here.
  const elsewhere = new Set<string>()
  c.agent(byRole({
    god: t => {
      if (t.message.includes('Workspace "Quarry"')) elsewhere.add(t.thread)
      if (!elsewhere.has(t.thread)) turns.push({ message: t.message, thread: t.thread, members: t.title.includes("members") })
      const tags = [...t.message.split("Open notes")[1]!.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      // It tries to pass it on each time. Only the owner, who names that God, may have that.
      return json({ reply: t.message.includes("Quarry") ? "I asked Quarry." : `Done, ${t.title.includes("members") ? "Nora" : "Mario"}.`, asks: false, notes: tags.map(id => ({ id, became: "answer" })), tell: [{ god: "Quarry", text: "PASSED_ON" }] })
    },
  }))
  const me = { id: "member-9", owner: false, session: "s" }, boss = { id: "owner", owner: true, session: "s" }
  const say = async (who: typeof me, id: string, text: string) => {
    sharedMod.say(who, { id, project: p.id, text, media: [] })
    return () => c.waitUntil(`answer to "${text}"`, () => c.store.get("message", id)?.note === "done" && !c.store.get("project", p.id)!.reading?.length)
  }
  const both = [await say(boss, "a".repeat(24), "Paint it red."), await say(me, "b".repeat(24), "Make it round.")]
  for (const done of both) await done()
  // What came from this God; what the other God itself answers to it does not count.
  const passed = () => c.store.all("message").filter(m => m.project === other.id && m.by === p.id).length
  for (const t of turns) if (t.members) need(!t.message.includes("Quarry"), `A member's turn names another God:\n${t.message}`)
  need(turns.length === 2 && turns[0]!.thread !== turns[1]!.thread && turns.filter(t => t.members).length === 1, `Two people need two threads: ${JSON.stringify(turns.map(t => [t.members, t.thread]))}`)
  need(turns.every(t => t.members === t.message.split("Open notes")[1]!.includes("Nora (member): Make it round.")) && turns.every(t => t.members !== t.message.split("Open notes")[1]!.includes("Mario (the owner): Paint it red.")), "Words of a member and of the owner share a turn.")
  need(passed() === 0, "The God wrote to another God without the owner naming it.")

  // The next words of each: the same two threads go on, and each is told what was said in the other one.
  await (await say(boss, "c".repeat(24), "And what now?"))(); await (await say(me, "d".repeat(24), "Is it round?"))()
  const [own, theirs] = [turns[2]!, turns[3]!]
  need(!own.members && theirs.members && own.thread === turns.find(t => !t.members)!.thread && theirs.thread === turns.find(t => t.members)!.thread, "A thread did not go on.")
  need((turns.find(t => !t.members)!.message + own.message).includes("Nora (member): Make it round.") && own.message.includes("You: Done, Nora."), `The owner's thread did not hear of the member:\n${own.message}`)
  need(theirs.message.includes("Mario (the owner): And what now?") && theirs.message.includes("You: Done, Mario."), `The member's thread did not hear of the owner:\n${theirs.message}`)

  // The owner has another God asked: it goes out, and neither the question nor the answer is there for the member.
  await (await say(boss, "e".repeat(24), "Ask Quarry how deep it is."))()
  need(passed() === 1, "The owner cannot have another God asked.")
  god.wish(c.store.get("project", p.id)!, { id: "f".repeat(24), text: "FORTY_METRES", by: other.id, back: true })
  await c.waitUntil("the other God's answer is dealt with", () => c.store.get("message", "f".repeat(24))?.note === "done" && !c.store.get("project", p.id)!.reading?.length)
  await (await say(me, "0".repeat(24), "What did you do?"))()
  need(!/Quarry|FORTY_METRES|PASSED_ON/.test(turns.at(-1)!.message), `A member's turn heard of another God:\n${turns.at(-1)!.message}`)
  const seen = JSON.stringify(sharedMod.docsFor(me))
  need(!/quarry|FORTY_METRES|PASSED_ON/i.test(seen), "A member's page got something of another God.")
  need(seen.includes("Paint it red.") && seen.includes("I asked another God.") && passed() === 1, `A member does not see the owner's words, or had them passed on: ${passed()} ${seen.includes("Paint it red.")} ${JSON.stringify(sharedMod.docsFor(me).message.map((m: any) => m.text))}`)
})
