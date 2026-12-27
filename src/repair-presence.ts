/** An editor can delay recovery only while its socket's session can still answer that request. */
import { projectRole } from "./access.ts"
import { live, sha, type Me } from "./auth.ts"
import { member, seen } from "./member.ts"
import { get } from "./store.ts"
import type { Message, Quest } from "./types.ts"

const lifetime = 45_000
type Target = { quest: string; question?: string; message?: string }
type Lease = {
  session: string
  user: string
  target: Target
  version: string
  until: number
  timer: ReturnType<typeof setTimeout>
}
const leases = new Map<object, Lease>()

function chatTarget(id: string, project?: string): Target | undefined {
  const note = get("message", id)
  if (!note?.quest || (project !== undefined && note.project !== project)) return
  return { quest: note.quest, question: note.question, message: id }
}

function resolve(key: string, user: string): Target | undefined {
  const reply = /^reply:([\w.-]+):([\w.-]+)$/.exec(key)
  if (reply) return chatTarget(reply[2]!, reply[1])
  const help = /^help:([\w.-]+):(\d+)$/.exec(key)
  if (help) {
    const q = get("quest", help[1]!)
    if (q?.help && String(q.help.n) === help[2]) return { quest: q.id }
    return
  }
  // QuestionCard uses JSON.stringify([person, questionId]). Never take the person from the frame.
  let pair: unknown
  try { pair = JSON.parse(key) } catch { return }
  if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== user || typeof pair[1] !== "string") return
  const id: string = pair[1]
  if (id.startsWith("god:")) return chatTarget(id.slice(4))
  // recordQuestion assigns <quest>-q<number> before publishing the chat mirror.
  const match = /^([\w.-]+)-q\d+$/.exec(id)
  if (match) return { quest: match[1]!, question: id }
}

function visibleReply(me: Me, q: Quest, note: Message, target: Target) {
  return note.from === "god" && note.asks && !note.wake && note.project === q.project &&
    note.quest === q.id && note.question === target.question && (!note.to || note.to === me.id) &&
    (me.owner || !!member(seen(me), "message", note))
}

function version(me: Me, target: Target): string | undefined {
  const q = get("quest", target.quest)
  if (!q || me.trying || ["paused", "delivered", "stopped"].includes(q.state)) return
  if (get("project", q.project)?.archived || projectRole(me, q.project) !== "owner") return
  const note = target.message ? get("message", target.message) : undefined
  if (target.message && (!note || !visibleReply(me, q, note, target))) return
  const source = [q.project, note?.at, note?.text, note?.answers, note?.to]
  if (target.question) {
    const item = q.questions?.find(x => x.id === target.question)
    if (item?.state !== "open") return
    return sha(JSON.stringify([...source, item.id, item.n, item.at, item.thread, item.server, item.who,
      item.task, item.kind, item.about, item.secret, item.parts]))
  }
  const h = q.help
  if (h?.state !== "asked" || !h.question?.trim()) return
  // Load the engine only for a help card. The engine registers the answer
  // handler while loading, so it cannot be a static dependency of ask.ts.
  const { isCaseStillActive, fixChatId }: typeof import("./stuck.ts") = require("./stuck.ts")
  if (q.state !== "stuck" && (!h.case || !isCaseStillActive(q, h.case))) return
  // HelpAnswer submits an owner-only quest action. Chat replies use the scoped message rights.
  if (note ? note.id !== fixChatId(q.id, h.n) : !me.owner) return
  return sha(JSON.stringify([...source, h.n, h.question]))
}

function clear(socket: object) {
  const lease = leases.get(socket)
  if (lease) clearTimeout(lease.timer)
  leases.delete(socket)
}

function valid(socket: object, lease: Lease) {
  const me = live(lease.session)
  if (lease.until > Date.now() && me?.id === lease.user && version(me, lease.target) === lease.version) return true
  clear(socket)
  return false
}

// A lost connection leaves its last lease intact. Only an explicit exit clears it immediately.
function renew(socket: object, entry: Omit<Lease, "until" | "timer">) {
  clear(socket)
  const timer = setTimeout(() => leases.delete(socket), lifetime)
  timer.unref()
  leases.set(socket, { ...entry, until: Date.now() + lifetime, timer })
}

export function repairAnswerFrame(socket: object, session: string, key: unknown): void {
  if (key === null) return clear(socket)
  if (typeof key !== "string" || !key || key.length > 512) return
  const me = live(session)
  if (!me || me.trying) return
  const target = resolve(key, me.id)
  if (!target) return
  const current = version(me, target)
  if (current) renew(socket, { session, user: me.id, target, version: current })
}

export function repairAnswerHeartbeat(socket: object): void {
  const lease = leases.get(socket)
  if (lease && valid(socket, lease)) renew(socket, lease)
}

export function repairAnswerActive(questId: string): boolean {
  for (const [socket, lease] of leases) {
    if (lease.target.quest === questId && valid(socket, lease)) return true
  }
  return false
}
