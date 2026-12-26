import { mergeTurnDone } from "./god.ts"
import { archivedNote } from "./owner-note.ts"
import { snippet } from "./reply.ts"
import { all, get, save } from "./store.ts"
import type { Message, Project, Room, Run } from "./types.ts"

/** Save the receipt and the guards before moveRooms retires the room turn or removes the source pointer. */
export function handOff(room: Room, messages: Message[], home: string) {
  const turns = all("project").flatMap(p => [
    p.turns?.[`room:${room.id}`],
    (p as Project & { halls?: Record<string, Run> }).halls?.[room.id]?.turn,
  ])
  for (const m of messages) {
    if (!archivedNote(m)) continue
    const p = get("project", m.project) ?? get("project", home)!
    for (const id of m.media ?? []) {
      const file = get("media", id)
      if (file && !file.ownerOnly) save("media", { ...file, ownerOnly: true, project: p.id })
    }
    let done = m.done
    for (const turn of turns) if (turn?.notes.includes(m.id)) done = mergeTurnDone(done, turn.done)
    if (!m.ownerOnly || JSON.stringify(done) !== JSON.stringify(m.done)) {
      save("message", { ...m, ownerOnly: true, done })
    }
    const id = `archived-${m.id}`
    if (get("message", id)) continue
    save("message", {
      id, project: p.id, from: "god", ownerOnly: true,
      text: `The room “${room.name}” was archived. Your unanswered note is now with the God of ${p.name}.`,
      re: { message: m.id, project: p.id, from: m.from, by: m.by, text: snippet(m.text), files: m.media?.length },
      at: Math.max(Date.now(), m.at, p.fresh?.at(-1)?.at ?? 0),
    })
  }
}
