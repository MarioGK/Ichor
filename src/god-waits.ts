import { all, get, save } from "./store.ts"
import type { Message, Project } from "./types.ts"
import { tellChat, waitTiming } from "./waits.ts"

type GodWait = NonNullable<Project["godWait"]>

// The failure may arrive after a retry, a close or a move to another conversation.
function affected(project: string, ids: Iterable<string>) {
  const notes: Message[] = []
  for (const id of new Set(ids)) {
    const m = get("message", id)
    if (m?.project === project && m.note === "open" && !m.wake && m.state !== "failed" && (m.missed ?? 0) < 3) notes.push(m)
  }
  return notes
}

// Only fixed words reach the conversation, even if the failure contains private details.
function explanation(key: string, why: string, owner: boolean) {
  const reason = key + " " + why
  const pending = "All pending messages are safe. "
  if (owner) {
    if (/disk|storage space/i.test(reason)) return pending + "Free some disk space on a server so I can read them."
    if (/server/i.test(reason)) return pending + "No available server can run my model. Allow a suitable server or choose another model in workspace settings."
    if (/limit|quota/i.test(reason)) return pending + "My model reached its limit. Choose another model in workspace settings."
    return pending + "I need a model to read them. Choose one for the God in workspace settings."
  }
  if (/limit|quota/i.test(reason)) return pending + "I’ll read them when my model’s limit resets."
  if (/measur|checking/i.test(reason)) return pending + "I’m checking which servers have room and will try again."
  if (/room|busy|memory|full/i.test(reason)) return pending + "I’ll read them when a server has room."
  if (/server|offline/i.test(reason)) return pending + "I’ll read them when a server responds."
  return pending + "I couldn’t start reading them. I’ll try again automatically."
}

function retire(project: string, id: string) {
  const m = get("message", id)
  if (m?.project === project && m.from === "god" && m.asks && m.about) {
    save("message", { ...m, asks: false, about: undefined })
  }
}

function settle(p: Project) {
  if (p.godWait?.notice) retire(p.id, p.godWait.notice)
  // Before the first tracked outage there can still be per-note repair requests.
  if (p.godWaitSeq === undefined) {
    for (const m of all("message")) {
      if (m.project === p.id && m.asks && m.id.startsWith("waits-")) retire(p.id, m.id)
    }
  }
}

export function clearGodWait(project: string): void {
  const p = get("project", project)
  if (!p) return
  settle(p)
  const current = get("project", project)
  if (current?.godWait && current.godWait === p.godWait) {
    save("project", { ...current, godWait: undefined })
  }
}

export function recordGodWait(project: string, notes: readonly Message[], key: string, why: string, owner: boolean): void {
  const p = get("project", project)
  if (!p || p.archived) return
  const old = p.godWait
  const live = affected(project, [...(old?.notes ?? []), ...notes.map(m => m.id)])
  const first = live[0]
  if (!first) return clearGodWait(project)

  const same = old?.key === key && old.owner === owner
  if (!same) settle(p)
  const now = Date.now()
  const seq = same ? old.seq : Math.max(p.godWaitSeq ?? 0, old?.seq ?? 0) + 1
  const since = same ? old.since : now
  const due = owner || now - since >= waitTiming.delayMs
  const notice = (same && old.notice) || (due ? `waits-${first.id}-${seq}` : undefined)
  const wait: GodWait = { key, owner, since, seq, notes: live.map(m => m.id), notice }

  // Reserve the ID before telling. After a cut the next tick fills in the missing message.
  const current = get("project", project)
  if (!current || current.archived || current.godWait !== old) return
  if (!same || old.notice !== notice || old.notes.length !== live.length || old.notes.some((id, i) => id !== live[i]!.id)) {
    save("project", { ...current, godWait: wait, godWaitSeq: seq })
  }
  if (!notice || get("project", project)?.godWait?.notice !== notice) return
  const m = get("message", notice)
  const ownerOnly = live.some(n => n.ownerOnly || n.todo || n.todoOnly || n.habit || n.other || n.back)
  const fields = { ...(owner && { asks: true, about: first.id }), ...(ownerOnly && { ownerOnly: true }) }
  if (!m) tellChat(notice, project, explanation(key, why, owner), fields)
  else if (m.project === project && m.from === "god" && ((owner && (!m.asks || m.about !== first.id)) || (ownerOnly && !m.ownerOnly))) {
    save("message", { ...m, ...fields })
  }
}
