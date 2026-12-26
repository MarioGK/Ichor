import { deepStrictEqual, throws } from "node:assert/strict"
import { need } from "../trial-root.ts"
import { god, scenario } from "../trial-kit.ts"
import { byRole, json } from "../trial-t3.ts"
import { openNeeds } from "../../src/needs.ts"

await scenario("silent god: missed retry", async c => {
  const { orders } = await import("../../src/orders/note-retry.ts")
  const retry = orders["note.retry"]
  const p = c.project()
  const owner = { id: "owner", owner: true, session: "trial" }
  const note = god.wish(p, {
    by: owner.id, text: "Which release tag should I use?", media: ["release-file"],
    re: { from: "god", text: "Use the release guide." },
    cites: [{ from: "god", where: "Guide", text: "Release tags use dates." }],
  })
  const current = () => c.store.get("message", note.id)!
  const project = () => c.store.get("project", p.id)!
  const needsRetry = () => openNeeds({
    projects: [project()], messages: [current()], quests: [], users: [],
  }).some(n => n.message === note.id && n.kind === "unread")
  const request = { project: p.id, id: note.id, retrySeq: 0 }
  const answer = "Use the date of the release."
  let recover = false
  c.agent(byRole({ god: t => {
    if (!recover) return json({ reply: "", notes: [], quests: [] })
    need(t.message.includes(note.text), "The God must receive the same question.")
    return json({ reply: answer, notes: [{ id: note.id, became: "answer" }] })
  } }))
  const fail = () => c.waitUntil("missed note", () => current().state === "failed" && !project().reading?.length)
  await fail()
  need(needsRetry(), "The failed note must need the owner.")
  const failed = c.store.save("message", {
    ...current(), done: { remember: ["Use date tags."] }, ownerOnly: true,
  } as typeof note)
  throws(() => retry(request, { ...owner, owner: false }))
  throws(() => retry({ ...request, retrySeq: 0.5 }, owner))
  throws(() => retry({ ...request, retrySeq: -1 }, owner))
  throws(() => retry({ ...request, project: c.project().id }, owner))
  c.store.save("project", { ...project(), reading: [note.id] })
  throws(() => retry(request, owner))
  c.store.save("project", { ...project(), reading: undefined })
  deepStrictEqual(current(), failed)

  retry(request, owner)
  throws(() => retry(request, owner))
  deepStrictEqual(current(), { ...failed, missed: 0, state: undefined, retrySeq: 1 })
  need(!needsRetry(), "Retry must clear the failed need.")
  await fail()
  const second = current()
  throws(() => retry(request, owner))
  deepStrictEqual(current(), second)
  recover = true
  retry({ ...request, retrySeq: 1 }, owner)
  await c.waitUntil("answer on original note", () => current().note === "done")
  need(current().became?.kind === "answer" && current().retrySeq === 2 && !needsRetry(), "Expected one answered note.")
  const chat = c.store.all("message").filter(m => m.project === p.id)
  deepStrictEqual(chat.filter(m => m.from === "you").map(m => m.id), [note.id])
  need(chat.some(m => m.from === "god" && m.text.includes(answer)), "Missing answer.")
  throws(() => retry({ ...request, retrySeq: 2 }, owner))
})
