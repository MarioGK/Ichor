import { policyCandidate } from "../god/admin-policy-intent.ts"
import { projectRole } from "../access.ts"
import type { Me } from "../auth.ts"
import { validSource } from "../god/targets.ts"
import { get } from "../store.ts"
import type { Message, Run } from "../types.ts"
import { adminDevice } from "./origin.ts"

// Only direct page messages enter this map. No API, routine, planning, agent,
// resumed turn or future policy grant can be promoted by copying a message ID.
type Request = {
  me: Me
  socket: WeakRef<object>
  device: string
  project: string
  quest?: string
  role: "owner" | "member"
  revision: number
  audience: "shared" | "private"
  expires: number
}
const originals = new WeakMap<Message, string>()
const pending = new WeakMap<Message, Request>()
const accepted = new WeakMap<Run, Request & { notes: Message[]; reading: string[] }>()

export function captureAdminNote(socket: unknown, me: Me, note: Message, text: string) {
  if (!socket || typeof socket !== "object" || !text || note.text !== text || note.by !== me.id ||
    note.note !== "open" || note.re?.message || note.cites?.length || note.media?.length ||
    note.questChat || note.about || note.other || note.habit || note.wake ||
    (note.ownerOnly && !(me.owner && note.ownerAction && policyCandidate(text))) ||
    note.todo || note.hops || note.back || get("project", me.id) || get("message", note.id) !== note) return
  // Quoted blocks and pasted forwards are context, never an instruction source.
  if (/^\s*(?:>|["“«]|---+\s*forwarded message|forwarded message:)/im.test(text)) return
  const device = adminDevice(socket, me)
  const p = get("project", note.project), role = projectRole(me, note.project)
  if (!device || !p || p.archived || !role || !validSource(p, note)) return
  originals.set(note, text)
  pending.set(note, {
    me: { ...me }, socket: new WeakRef(socket), device, project: p.id, quest: note.re?.quest,
    role, revision: p.peopleRev ?? 0, audience: p.members?.length ? "shared" : "private",
    expires: Date.now() + 15 * 60_000,
  })
}

// Called synchronously after setTurn accepts a new delivery, on both new and
// reused God threads. Consume even a mixed batch so a retry cannot split it.
export function acceptAdminTurn(project: string, members: boolean, notes: Message[], reading: string[]) {
  const requests = notes.map(note => pending.get(note))
  for (const note of notes) pending.delete(note)
  const first = requests[0], p = get("project", project)
  const run = members ? p?.memberGod : p?.god
  if (!first || !run || run.turn || run.ended || !run.thread || p?.reading !== reading ||
    project !== first.project || first.me.owner === members || notes.length !== reading.length ||
    requests.some((r, i) => !r || r.device !== first.device || r.me.session !== first.me.session ||
      r.project !== project || r.quest !== first.quest || r.revision !== first.revision ||
      r.role !== first.role || r.audience !== first.audience || notes[i]?.id !== reading[i])) return
  accepted.set(run, { ...first, notes: [...notes], reading, expires: Math.min(...requests.map(r => r!.expires)) })
}

export function takeAdminTurn(run: Run) {
  const request = accepted.get(run)
  accepted.delete(run)
  return request
}

// A poll may learn a new thread URL while the answer is pending. Defer that
// cosmetic update until completion instead of replacing a bound Run object.
export const awaitingAdminTurn = (run: Run) => accepted.has(run)
export const originalAdminText = (note: Message) => originals.get(note)

// Prompt construction precedes acceptance. Read the captured scope without
// consuming it or granting a turn to a copied, edited or stale note.
export function discoveryOrigin(note: Message) {
  const r = pending.get(note), p = get("project", note.project)
  const socket = r?.socket.deref()
  if (!r || !socket || !p || p.archived || r.expires <= Date.now() ||
    r.project !== p.id || r.quest !== note.re?.quest || r.me.id !== note.by ||
    get("message", note.id) !== note || originals.get(note) !== note.text ||
    (p.peopleRev ?? 0) !== r.revision || projectRole(r.me, p.id) !== r.role ||
    (p.members?.length ? "shared" : "private") !== r.audience ||
    adminDevice(socket, r.me) !== r.device) return
  return { me: { ...r.me }, project: r.project, quest: r.quest, audience: r.audience, socket }
}
