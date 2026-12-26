import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { deleteFakeThread, freshLoad, god, homeMod, makeBareRepo, scenario, setHomeUrl, t3, t3Home } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"

function refuse(thread: string) {
  const path = `${t3Home}/threads/${thread}.json.refuse-send`
  writeFileSync(path, "0")
  // A stale diagnostic can say this even while the provider still lists the agent.
  writeFileSync(path + ".why", "Trial rejected the message. The server in yesterday's report is gone.")
  return () => {
    const attempts = Number(readFileSync(path, "utf8"))
    rmSync(path)
    rmSync(path + ".why")
    need(attempts === 1, `Expected one refused send, got ${attempts}`)
  }
}

const answer = (message: string) => ({
  reply: "Release tags use rel-YYYY.MM.DD.",
  asks: false,
  notes: [{ id: message.match(/\[([0-9a-f]{6})\]/i)?.[1], became: "answer" }],
})

for (const mode of ["missing while reading", "missing while idle", "temporary refusal while idle"]) {
  await scenario(`silent god conversation: ${mode}`, async c => {
    const p = c.project()
    const current = () => c.store.get("project", p.id)!
    const step = () => god.godStep(current())
    const threads: string[] = []
    c.agent(byRole({ god: t => {
      threads.push(t.thread)
      return json(answer(t.message))
    } }))
    const first = god.wish(p, { text: "What tags do we use?" })
    await step()
    const old = current().god!
    let note = first
    if (mode !== "missing while reading") {
      await step()
      need(current().god?.ended && c.store.get("message", first.id)?.note === "done", "The God never became idle")
      note = god.wish(current(), { text: "Repeat the release tag format." })
    }
    const temporary = mode === "temporary refusal while idle"
    if (temporary) {
      const release = refuse(old.thread)
      await step()
      await step()
      release()
      need(current().god?.thread === old.thread && !current().reading?.length, "Refusal replaced the idle God")
    } else {
      deleteFakeThread(old.thread)
      const missing = await t3.look(old, true)
      need(missing.gone === "agent" && missing.why?.includes("The agent is gone"), `Unexpected reason: ${missing.why}`)
      await step()
      if (mode === "missing while reading") need(!current().god, "Kept a missing agent after reading")
    }
    const pending = c.store.get("message", note.id)!
    need(pending.note === "open" && !pending.missed, "Lost the note or charged a try")
    await c.waitUntil("the God answers", () => c.store.get("message", note.id)?.note === "done" && current().god?.ended)
    need(threads.length === 2 && threads[1] === current().god?.thread && (threads[1] === old.thread) === temporary,
      `Unexpected agents or extra delivery: ${threads.join(", ")}`)
  })
}

for (const mode of ["temporary follow-up refusal", "removed server", "missing agent during follow-up"]) {
  await scenario(`silent god conversation: ${mode}`, async c => {
    setHomeUrl(makeBareRepo({
      "god/INSTRUCTIONS.md": "Check the release skill.",
      "skills/release/SKILL.md": "---\nname: release\ndescription: How we release.\n---\nTag rel-YYYY.MM.DD.\n",
    }))
    await homeMod.refresh()
    const owner = c.store.save("user", { id: "conversation-owner", role: "owner", name: "Alex", email: "alex@test.invalid", at: Date.now() })
    const p = c.project()
    const harbor = c.project({ name: "Harbor" + p.id.slice(-6) })
    const current = () => c.store.get("project", p.id)!
    const turns: string[] = []
    let lastPrompt = ""
    const tell = [{ god: harbor.name, text: "Webhook updates Monday." }]
    c.agent(byRole({ god: t => {
      lastPrompt = t.message
      turns.push(t.thread)
      // Repeat the action on purpose. The first accepted answer already applied it.
      return json({ ...answer(t.message), tell, ...(turns.length === 1 && { read: ["skills/release/SKILL.md"] }) })
    } }))
    const note = god.wish(p, { text: `Tell ${harbor.name} about webhooks and read our release tag format.`, by: owner.id })
    await god.godStep(current())
    const old = current().god!
    const release = refuse(old.thread)
    await god.godStep(current())
    release()
    const kept = current()
    need(kept.reading?.includes(note.id) && kept.god?.thread === old.thread && kept.god.turn?.pending?.tries === 1
      && kept.god.turn.done.tell?.length === 1, "Lost the pending follow-up or its applied action")
    const removed = mode === "removed server" ? c.store.get("server", old.server)! : undefined
    try {
      if (removed) c.store.remove("server", removed.id)
      if (mode === "missing agent during follow-up") deleteFakeThread(old.thread)
      // Step this God alone so Harbor cannot add an unrelated answer to the conversation.
      await Bun.sleep(Math.max(0, kept.god.turn.pending.retryAt! - Date.now() + 1))
      await god.godStep(current())
      if (mode !== "temporary follow-up refusal") {
        need(!current().god && current().turns?.owner?.done.tell?.length === 1, "Lost the carried turn")
        await god.godStep(current())
      }
      await god.godStep(current())
      const final = current()
      need(turns.length === 2 && turns[1] === final.god?.thread && (turns[1] === old.thread) === (mode === "temporary follow-up refusal"),
        `Unexpected follow-up agents: ${turns.join(", ")}`)
      if (removed) need(final.god?.server !== removed.id, "Reused the removed server")
      const answered = c.store.get("message", note.id)!
      need(final.god?.ended && !final.reading?.length && !final.turns && answered.note === "done" && !answered.missed,
        "Unfinished work or extra try")
      need(lastPrompt.includes(`- Told ${harbor.name}:`) && lastPrompt.includes("Tag rel-YYYY.MM.DD."), "Lost the action or requested file")
      const delivered = c.store.all("message").filter(m => m.project === harbor.id && m.by === p.id)
      need(delivered.length === 1, `Harbor received ${delivered.length} messages`)
    } finally {
      c.store.save("project", { ...harbor, archived: Date.now() })
      if (removed) {
        c.store.save("server", removed)
        c.store.show("server", { ...removed, load: freshLoad(removed.id) })
      }
    }
  })
}
