/**
 * Durable God wait lifecycle: tracks one uninterrupted outage per workspace across
 * all eligible queued and carried open notes, survives restarts, retries due notices
 * deterministically, and retires actionable notices when the wait changes or recovers.
 */
import { ownerOnlyMessage } from "./member.ts"
import { hide } from "./secret.ts"
import { get, save } from "./store.ts"
import type { Message, Project } from "./types.ts"
import { tellChat, waitTiming } from "./waits.ts"

const MISSES = 3
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

/** Clean, safe plain explanation without raw failures or excessive length. */
function safeWhy(why: string): string {
  const s = oneLine(hide(why))
    .replace(/\b(?:https?|t3(?:code)?):\S+/gi, "(hidden)")
    .slice(0, 260)
  return s || "The God cannot run right now."
}

function eligibleNoteIds(project: string, notes: readonly Pick<Message, "id">[], existing: readonly string[] = []): string[] {
  const ids = new Set<string>()
  for (const m of notes) ids.add(m.id)
  for (const id of existing) ids.add(id)
  const valid: Message[] = []
  for (const id of ids) {
    const cur = get("message", id)
    if (!cur || cur.project !== project || cur.note !== "open" || cur.wake || (cur.missed ?? 0) >= MISSES) continue
    valid.push(cur)
  }
  valid.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  return valid.map(m => m.id)
}

function isAnyPrivate(ids: readonly string[]): boolean {
  for (const id of ids) {
    const m = get("message", id)
    if (m && ownerOnlyMessage(m)) return true
  }
  return false
}

function retireNotice(noticeId: string | undefined) {
  if (!noticeId) return
  const msg = get("message", noticeId)
  if (!msg || (!msg.asks && !msg.about)) return
  save("message", { ...msg, asks: undefined, about: undefined })
}

function waitText(why: string, count: number): string {
  const base = safeWhy(why)
  const lead = count > 1 ? `I cannot read ${count} messages yet:` : "I cannot read your message yet:"
  const tail = count > 1 ? "They are safe on my board." : "It is safe on my board."
  return `${lead} ${base}${/[.!?]$/.test(base) ? "" : "."} ${tail}`
}

/**
 * Records or continues a God wait episode covering all eligible open notes.
 * Temporary waits post after `waitTiming.delayMs`; owner-only waits post immediately with `asks: true`.
 */
export function recordGodWait(
  project: string,
  notes: readonly Message[],
  key: string,
  why: string,
  owner: boolean,
): void {
  const p = get("project", project)
  if (!p || p.archived) return

  const prev = p.godWait
  const reasonKey = `${owner ? "owner" : "temp"}:${key}`
  const sameEpisode = !!prev && prev.key === reasonKey
  const covered = eligibleNoteIds(project, notes, sameEpisode ? prev.notes : undefined)
  if (!covered.length) {
    if (prev) clearGodWait(project)
    return
  }

  const now = Date.now()
  const isPrivate = isAnyPrivate(covered)
  let gw: NonNullable<Project["godWait"]>

  if (sameEpisode) {
    gw = {
      ...prev,
      notes: covered,
    }
    const notesChanged = covered.length !== prev.notes.length || covered.some((id, i) => id !== prev.notes[i])
    if (notesChanged) {
      save("project", { ...p, godWait: gw })
    }
  } else {
    retireNotice(prev?.notice)
    const freshP = get("project", project)
    if (!freshP || freshP.archived) return
    const seq = Math.max(freshP.godWaitSeq ?? 0, freshP.godWait?.seq ?? 0) + 1
    gw = {
      key: reasonKey,
      since: now,
      seq,
      owner,
      notes: covered,
    }
    save("project", { ...freshP, godWait: gw, godWaitSeq: seq })
  }

  // Keep an already-posted actionable notice pointed at a still-open affected note.
  if (gw.notice) {
    const existing = get("message", gw.notice)
    if (existing) {
      if (gw.owner && existing.asks) {
        const nextAbout = covered.includes(existing.about ?? "") ? existing.about : covered[0]
        const nextPrivate = existing.ownerOnly || isPrivate ? true : undefined
        if (nextAbout !== existing.about || nextPrivate !== existing.ownerOnly) {
          save("message", { ...existing, about: nextAbout, ...(nextPrivate && { ownerOnly: true }) })
        }
      }
      return
    }
  }

  // Temporary waits stay silent until `waitTiming.delayMs` has elapsed without a break.
  if (!owner && now - gw.since < waitTiming.delayMs) return

  const curP = get("project", project)
  if (!curP || curP.archived || curP.godWait?.seq !== gw.seq || curP.godWait.key !== reasonKey) return

  const msgId = gw.notice ?? `waits-${covered[0]!}-${gw.seq}`
  // Persist the notice ID BEFORE writing the chat message so crashes retry the same ID.
  if (!gw.notice) {
    gw = { ...gw, notice: msgId }
    save("project", { ...curP, godWait: gw })
  }

  tellChat(msgId, project, waitText(why, covered.length), {
    ...(owner && { asks: true, about: covered[0]! }),
    ...(isPrivate && { ownerOnly: true }),
  })
}

/** Ends the current God wait episode and retires its actionable notice while keeping historical text. */
export function clearGodWait(project: string): void {
  const p = get("project", project)
  if (!p?.godWait) return
  retireNotice(p.godWait.notice)
  const freshP = get("project", project)
  if (!freshP?.godWait) return
  save("project", { ...freshP, godWait: undefined })
}
