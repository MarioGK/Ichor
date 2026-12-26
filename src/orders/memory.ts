/** Orders of the page: memory. */
import type { Orders } from "../orders.ts"
import { bindOwnerMemory, revokeOwnerMemory } from "../owner-action.ts"
import { hide } from "../secret.ts"
import { save, newId } from "../store.ts"
import { no, text, id, workspace } from "../asked.ts"

export const orders = {
  "memory.add"(x) {
    const p = workspace(x.project)
    const note = hide(text(x.text, 2_000)).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300).trim()
    if (!note) no("That needs to be one line of text.")
    const memory = [...(p.memory ?? [])]
    if (memory.some(m => m.text.toLowerCase() === note.toLowerCase())) return
    const entryId = newId()
    memory.push({ id: entryId, text: note, from: "the owner", at: Date.now(), said: true })
    save("project", { ...p, memory: memory.slice(-60) })
    bindOwnerMemory(p.id, entryId, note)
  },
  "memory.forget"(x) {
    const p = workspace(x.project)
    const memory = id(x.memory)
    revokeOwnerMemory(p.id, memory)
    const next = (p.memory ?? []).filter(m => m.id !== memory)
    if (next.length !== (p.memory ?? []).length) save("project", { ...p, memory: next })
  },
} satisfies Orders
