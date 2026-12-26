/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { god, careMod, scenario } from "../trial-kit.ts"

await scenario("fresh start d: with and without forgetting memory and Undo keeping newer facts", async c => {
  const p = c.project({
    push: "alone",
    memory: [
      { id: "mem-1", text: "Always use Bun", from: "the owner", at: 100 },
      { id: "mem-2", text: "Keep replies short", from: "the owner", at: 200 },
    ],
  })

  // 1. Fresh start without forget keeps memory and makes no routine.
  const l1 = god.startFresh({ project: p.id, after: "", forget: false })!
  need(l1.routine === undefined && c.store.get("project", p.id)?.memory?.length === 2, "forget:false must keep memory and create no routine.")

  // 2. Fresh start with forget empties memory and saves a Routine with kind:'fresh'.
  const l2 = god.startFresh({ project: p.id, after: l1.id, forget: true })!
  need(!!l2.routine && c.store.get("project", p.id)?.memory?.length === 0, "forget:true must empty memory and save routine id on line.")
  const routine = c.store.get("routine", l2.routine!)!
  need(routine.kind === "fresh" && routine.state === "done" && routine.changes?.[0] === "Forgot 2 facts",
    `Unexpected fresh routine: ${JSON.stringify(routine)}`)

  // 3. Add a newer fact AND a same-text duplicate of mem-1 before Undo.
  c.store.save("project", {
    ...c.store.get("project", p.id)!,
    memory: [
      { id: "mem-dup", text: "always use bun!", from: "the owner", at: 300 },
      { id: "mem-new", text: "Prefer small commits", from: "the owner", at: 400 },
    ],
  })

  // 4. Undo succeeds even though memory changed, restores forgotten facts, keeps newer one, dedupes same text.
  const undone = careMod.undo(routine.id)
  need(undone.state === "undone", "Routine must become undone.")
  const restored = c.store.get("project", p.id)!.memory ?? []
  need(restored.length === 3, `Expected 3 unique facts after Undo, got ${restored.length}: ${JSON.stringify(restored)}`)
  need(restored.some(m => m.id === "mem-1") && restored.some(m => m.id === "mem-2") && restored.some(m => m.id === "mem-new"),
    `Undo lost a fact: ${JSON.stringify(restored)}`)

  // 5. Second Undo is refused.
  let secondRefused = false
  try { careMod.undo(routine.id) } catch { secondRefused = true }
  need(secondRefused, "Second Undo must be refused.")

  // 6. forget:true when memory is already empty creates NO routine.
  c.store.save("project", { ...c.store.get("project", p.id)!, memory: [] })
  const l3 = god.startFresh({ project: p.id, after: l2.id, forget: true })!
  need(l3.routine === undefined, "forget:true with empty memory must create no routine.")

  // 7. Tidy routine still refuses Undo when memory changed since.
  const tidyRoutine = c.store.save("routine", {
    id: c.store.newId(),
    project: p.id,
    kind: "tidy",
    state: "done",
    at: Date.now(),
    ended: Date.now(),
    changes: ["Dropped 1"],
    undo: [{ kind: "project", doc: { id: p.id, memory: { before: [{ id: "a", text: "A", at: 1 }], after: [] } } }],
  })
  c.store.save("project", { ...c.store.get("project", p.id)!, memory: [{ id: "b", text: "Changed since", at: 2 }] })
  let tidyRefused = false
  try { careMod.undo(tidyRoutine.id) } catch { tidyRefused = true }
  need(tidyRefused, "Tidy Undo must still refuse when memory changed since.")
})
