/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole, type RecordedTurn } from "../trial-t3.ts"
import { god, t3, scenario } from "../trial-kit.ts"

await scenario("fresh start e: a shared chat starts afresh for everybody, in both threads of the God", async c => {
  t3.stopTiming.pollMs = 40
  const p = c.project({ name: "Atlas", push: "alone" })
  c.store.save("user", { id: "owner", name: "Mario", email: "", role: "owner", at: 1 })
  c.store.save("user", { id: "mem", name: "Nora", email: "", role: "guest", at: 1 })
  c.store.savePeople(p.id, ["mem"], [])
  const turns: RecordedTurn[] = []
  c.agent(byRole({
    god: t => { turns.push(t); return json({ reply: "Ack", notes: [...t.message.split("Open notes")[1]!.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => ({ id: m[1]!, became: "answer" })) }) },
  }))
  const ask = async (text: string, by: string) => {
    const m = god.wish(c.store.get("project", p.id)!, { text, by })
    await c.waitUntil(text, () => c.store.get("message", m.id)?.note === "done" && !c.store.get("project", p.id)!.reading?.length)
    return turns.at(-1)!
  }
  const own = await ask("OWNER_BEFORE", "owner"), theirs = await ask("MEMBER_BEFORE", "mem")
  const line = god.startFresh({ project: p.id, after: "" })!, after = c.store.get("project", p.id)!
  need(!after.god && !after.memberGod && [own.thread, theirs.thread].every(t => after.leaving?.some(r => r.thread === t)), `Both threads must end: ${JSON.stringify(after.leaving)}`)
  for (const [text, by, old] of [["MEMBER_AFTER", "mem", theirs], ["OWNER_AFTER", "owner", own]] as const) {
    const t = await ask(text, by)
    need(t.thread !== old.thread && t.title.endsWith(` #${line.id.slice(-6)}`), `A fresh thread was expected: ${t.title}`)
    need(!/OWNER_BEFORE|MEMBER_BEFORE/.test(t.message), `Something from before the line was told:\n${t.message}`)
  }
})
