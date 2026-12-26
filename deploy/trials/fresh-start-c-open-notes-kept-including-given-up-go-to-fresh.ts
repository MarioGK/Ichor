/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, scenario } from "../trial-kit.ts"

await scenario("fresh start c: open notes kept including given-up go to fresh God, dropped ones stay dropped", async c => {
  const p = c.project({ push: "alone" })
  const other = c.project({ push: "alone" })
  const keep1 = god.wish(p, { text: "OPEN_KEEP_NORMAL" })
  const keep2 = god.wish(p, { text: "OPEN_KEEP_GIVEN_UP" })
  c.store.save("message", { ...keep2, missed: 3, state: "failed" })
  const dropMe = god.wish(p, { text: "OPEN_DROP_ME" })
  const otherOpen = god.wish(other, { text: "OTHER_WORKSPACE_OPEN" })
  // Also a closed message before the line that must NOT be sent.
  c.store.save("message", { id: c.store.newId(), project: p.id, from: "god", text: "CLOSED_OLD_CONTEXT", at: Date.now() })

  // Pass both dropMe and otherOpen in drop; only dropMe belongs to this place.
  const line = god.startFresh({ project: p.id, after: "", drop: [dropMe.id, otherOpen.id] })
  need(line?.kept === 2, `Expected line.kept === 2, got ${JSON.stringify(line)}`)

  const droppedDoc = c.store.get("message", dropMe.id)!
  need(droppedDoc.note === "done" && droppedDoc.became?.kind === "dropped" && droppedDoc.became?.why === "Fresh start",
    `Dropped note has wrong state: ${JSON.stringify(droppedDoc)}`)
  const kept1Doc = c.store.get("message", keep1.id)!
  const kept2Doc = c.store.get("message", keep2.id)!
  need(kept1Doc.note === "open" && kept1Doc.missed === 0 && kept1Doc.state === undefined, `keep1 bad: ${JSON.stringify(kept1Doc)}`)
  need(kept2Doc.note === "open" && kept2Doc.missed === 0 && kept2Doc.state === undefined, `Given-up note must be reset to missed=0, no state: ${JSON.stringify(kept2Doc)}`)
  need(c.store.get("message", otherOpen.id)?.note === "open", "Open note of another workspace must not be dropped.")

  let seenPrompt = ""
  c.agent(byRole({
    god: t => {
      if (t.title.includes(p.name)) seenPrompt = t.message
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({ reply: "Dealt with kept notes", notes: tags.map(id => ({ id, became: "answer" })) })
    },
  }))
  await c.waitUntil("both kept open notes answered by fresh God", () =>
    c.store.get("message", keep1.id)?.note === "done" && c.store.get("message", keep2.id)?.note === "done")

  need(seenPrompt.includes("OPEN_KEEP_NORMAL") && seenPrompt.includes("OPEN_KEEP_GIVEN_UP"),
    `Fresh God did not receive both kept open notes:\n${seenPrompt}`)
  need(!seenPrompt.includes("OPEN_DROP_ME") && !seenPrompt.includes("CLOSED_OLD_CONTEXT"),
    `Fresh God received dropped or pre-line closed message:\n${seenPrompt}`)
})
