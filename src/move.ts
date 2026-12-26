/** Makes what was in rooms a part of their Gods. Runs at each start, changes nothing when there is nothing left, and goes on where a cut left it:
 *  each document is written by itself, and a room goes only when nothing points to it any more. */
import { movePeople } from "./access.ts"
import { handOff } from "./room-handoff.ts"
import { all, get, remove, save } from "./store.ts"
import type { Message, Project, Run } from "./types.ts"

type Old = { room?: string }
type OldGod = Project & { halls?: Record<string, Run> }

export function moveRooms() {
  movePeople()
  for (const room of all("room")) {
    const gods = room.gods.filter(id => get("project", id)), home = gods[0]
    const messages = (all("message") as (Message & Old)[]).filter(m => m.room === room.id)
    const media = all("media").filter(m => (m as Old).room === room.id)
    // Without a God there is no chat that could take them. They stay until somebody looks.
    if (!home && (messages.length || media.length)) { console.error(`The room ${room.id} has ${messages.length} messages, but no God.`); continue }
    if (room.archived && home) handOff(room, messages, home)
    // The Gods first: only while the messages still say where they were is it known which turn was in the room.
    for (const id of new Set([...gods, ...all("project").filter(p => (p as OldGod).halls?.[room.id]).map(p => p.id)])) {
      const { halls, ...p } = get("project", id) as OldGod
      // Already done before a cut: writing it again would only stand in the way of the rest.
      const mine = gods.includes(id), waits = p.reading?.some(n => messages.some(m => m.id === n)) || !!p.turns?.[`room:${room.id}`]
      if (!halls && !waits && (!mine || p.was?.includes(room.id))) continue
      const run = halls?.[room.id], left = Object.entries(halls ?? {}).filter(([r]) => r !== room.id)
      const was = mine && !p.was?.includes(room.id) ? [...(p.was ?? []), room.id] : p.was
      const turns = Object.entries(p.turns ?? {}).filter(([lane]) => lane !== `room:${room.id}`)
      // A turn that was under way in the room starts again in the God's own chat: its notes are still open.
      const reading = p.reading?.some(n => messages.some(m => m.id === n)) ? undefined : p.reading
      save("project", { ...p, was, reading, turns: turns.length ? Object.fromEntries(turns) : undefined,
        ...(run && { leaving: [...(p.leaving ?? []).filter(r => r.thread !== run.thread), { ...run, ended: run.ended ?? Date.now(), told: undefined, turn: undefined }] }),
        ...(left.length && { halls: Object.fromEntries(left) }) } as Project)
    }
    for (const original of messages) {
      const { room: _, ...m } = get("message", original.id) as Message & Old
      save("message", { ...m, project: get("project", m.project) ? m.project : home! })
    }
    for (const m of media) { const { room: _, ...rest } = get("media", m.id) as typeof m & Old; save("media", { ...rest, project: rest.project ?? home! }) }
    for (const q of all("quest")) if ((q as Old).room === room.id) { const { room: _, ...rest } = q as typeof q & Old; save("quest", rest) }
    for (const u of all("user")) if (u.looked && `r:${room.id}` in u.looked) save("user", { ...u, looked: Object.fromEntries(Object.entries(u.looked).filter(([k]) => k !== `r:${room.id}`)) })
    remove("room", room.id)
    console.log(`The room ${room.id} is a part of its God now: ${messages.length} messages, ${media.length} files.`)
  }
}
