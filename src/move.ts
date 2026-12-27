/** Makes what was in rooms a part of their Gods. Runs at each start, changes nothing when there is nothing left, and goes on where a cut left it:
 *  each document is written by itself, and a room goes only when nothing points to it any more. */
import { movePeople } from "./access.ts"
import { isOwnerNote } from "./decide.ts"
import { all, beginRoomMove, get, save } from "./store.ts"
import type { Media, Message, Project, Run } from "./types.ts"

type Old = { room?: string }
type OldGod = Project & { halls?: Record<string, Run> }

function collectPrivateMediaIds(notes: readonly Message[]): Set<string> {
  const out = new Set<string>()
  const queue: string[] = []
  for (const m of notes) {
    for (const id of m.media ?? []) if (!out.has(id)) { out.add(id); queue.push(id) }
  }
  // Include any media derived from a private note's media (`of` chain in both directions).
  const allMedia = all("media")
  while (queue.length) {
    const id = queue.pop()!
    const doc = get("media", id)
    if (doc?.of && !out.has(doc.of)) { out.add(doc.of); queue.push(doc.of) }
    for (const child of allMedia) {
      if (child.of === id && !out.has(child.id)) { out.add(child.id); queue.push(child.id) }
    }
  }
  return out
}

export function moveRooms() {
  movePeople()
  for (const room of all("room")) {
    const gods = room.gods.filter(id => get("project", id)), home = gods[0]
    const messages = (all("message") as (Message & Old)[]).filter(m => m.room === room.id)
    const media = all("media").filter(m => (m as Old).room === room.id) as (Media & Old)[]
    // Without a God there is no chat that could take them. They stay until somebody looks.
    if (!home && (messages.length || media.length)) { console.error(`The room ${room.id} has ${messages.length} messages, but no God.`); continue }
    const finishMove = beginRoomMove(room.id)
    // Identify outstanding direct owner notes (including failed notes) before removing any room references.
    const privateNotes = messages.filter(m => m.note === "open" && isOwnerNote(m))
    const privateNoteIds = new Set(privateNotes.map(m => m.id))
    const privateMediaIds = collectPrivateMediaIds(privateNotes)
    // Mark private media as ownerOnly first so interrupted migrations never expose it.
    for (const id of privateMediaIds) {
      const doc = get("media", id)
      if (doc && !doc.ownerOnly) save("media", { ...doc, ownerOnly: true })
    }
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
    // Move outstanding owner notes with ownerOnly protection and a single private handoff line before dropping room refs.
    for (const { room: _, ...m } of privateNotes) {
      const target = get("project", m.project) ? m.project : home!
      const dest = get("project", target)
      const moved = save("message", { ...m, project: target, ownerOnly: true })
      const handoffId = `moved-room-${room.id}-${m.id}`
      if (!get("message", handoffId)) {
        const destName = dest?.name || target
        const status = m.state === "failed" ? "unanswered (failed)" : "open"
        save("message", {
          id: handoffId,
          project: target,
          from: "god",
          ownerOnly: true,
          text: `Moved your ${status} note from an archived room into ${destName}. It stays private to you.`,
          re: { message: moved.id, project: target, from: "you", ...(m.by && { by: m.by }), text: "Private note from an archived room" },
          at: Math.max(Date.now(), moved.at),
        })
      }
    }
    for (const { room: _, ...m } of messages) {
      if (privateNoteIds.has(m.id)) continue
      save("message", { ...m, project: get("project", m.project) ? m.project : home! })
    }
    for (const m of media) {
      const { room: _, ...rest } = m
      save("media", { ...rest, project: rest.project ?? home!, ...(privateMediaIds.has(m.id) && { ownerOnly: true }) })
    }
    for (const q of all("quest")) if ((q as Old).room === room.id) { const { room: _, ...rest } = q as typeof q & Old; save("quest", rest) }
    for (const u of all("user")) if (u.looked && `r:${room.id}` in u.looked) save("user", { ...u, looked: Object.fromEntries(Object.entries(u.looked).filter(([k]) => k !== `r:${room.id}`)) })
    finishMove()
    console.log(`The room ${room.id} is a part of its God now: ${messages.length} messages, ${media.length} files.`)
  }
}
