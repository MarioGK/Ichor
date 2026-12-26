/** The sentences of the engine: to the chat, on the card, when it is live and when it is stuck. */
import { canCopyQuest } from "../member-privacy.ts"
import { proofLine } from "../proven.ts"
import { line as statusLine, say, type SayOpts } from "../status.ts"
import { all, get, save } from "../store.ts"
import { clearQuestHelp, onQuestStuck, stuckHelp } from "../stuck.ts"
import type { MergeFrom, Quest, StuckCause, Task } from "../types.ts"
import { type Kept, hash, clean, tasksOf, fresh } from "./kept.ts"
import { type Event, move, times } from "./record.ts"

export function firstSentence(text: string): string {
  const line = clean(text, 600).split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  if (!line) return ""
  const m = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(line)
  return (m ? m[0] : line).trim()
}

/** What was built, when the judge did not say: the first sentence of each done task that changed something. */
export function builtFrom(tasks: Task[]): string | undefined {
  let out = ""
  for (const t of tasks) {
    if (t.state !== "done" || t.role === "scout" || !t.summary) continue
    let s = firstSentence(t.summary)
    if (!s) continue
    if (!/[.!?…。！？]$/.test(s)) s = s.length < 600 ? `${s}.` : `${s.slice(0, 599).trimEnd()}…`
    if (!out) { out = s.slice(0, 600); continue }
    if (out.length + 1 + s.length > 600) break
    out += ` ${s}`
  }
  return out || undefined
}

export const LINE_MAX = 200
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

export function lookLink(look: string, live?: string): string {
  const s = oneLine(look)
  if (!s) return ""
  if (live && /^(?:\/(?!\/)|#)\S*$/.test(s)) {
    try {
      const u = new URL(live)
      if (u.protocol === "https:") return new URL(s, u.origin).href
    } catch {}
  }
  return s
}

export function cutWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

export function statusOpts(q: Quest, p = get("project", q.project)): SayOpts {
  return {
    ask: p?.push === "ask",
    live: !!p?.live,
    archived: !!p?.archived,
    title: n => {
      const other = all("quest").find(o => o.project === q.project && o.n === n)
      return other && canCopyQuest(other) ? other.title : undefined
    },
  }
}

export function short(q: Quest, p = get("project", q.project)) {
  const sentence = statusLine(say(q, tasksOf(q), statusOpts(q, p)))
  const head = `Quest ${q.n}: `
  const sep = " — "
  const title = canCopyQuest(q) ? oneLine(q.title) : ""
  const titleRoom = LINE_MAX - head.length - sep.length - sentence.length
  if (title && titleRoom >= 12) return `${head}${cutWord(title, titleRoom)}${sep}${sentence}`
  const full = title ? `${head}${cutWord(title, 40)}${sep}${sentence}` : `${head}${sentence}`
  return cutWord(full, LINE_MAX)
}

export function fitSentences(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  const parts = s.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/).map(p => p.trim()).filter(Boolean)
  if (parts.length > 1) {
    let out = ""
    for (const p of parts) {
      const next = out ? `${out} ${p}` : p
      if (next.length > max) break
      out = next
    }
    if (out) return out
  }
  return cutWord(s, max)
}

export const plainLine = (x: unknown) => fitSentences(clean(x), 90)

export const cutText = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`

/** The last scout answers; what the others said stands beside it. */
export function reportOf(tasks: Task[]): Quest["report"] {
  const done = tasks.filter(t => t.state === "done")
  const last = done.filter(t => !done.some(o => o.after.includes(t.n))).at(-1)
  if (!last) return
  const parts = done.filter(t => t !== last).map(t => ({ title: t.title, ...(t.run?.model && { model: t.run.model }), text: t.summary ?? "" }))
  return { short: clean(last.result, 160) || cutText(firstSentence(last.summary ?? ""), 160), text: last.summary ?? "", suggests: last.suggests ?? [], ...(parts.length && { parts }) }
}

/** Delivery message: line 1 is what is new, line 2 is proofLine(), line 3 is where to try it (omitted if none). Each <= 200 chars. */
export function deliveryMessage(
  q: Quest | Pick<Quest, "n" | "title" | "built" | "look" | "proofs" | "asked" | "report">,
  tasks: Task[] = [],
  opts?: string | { from?: string; live?: string },
): string {
  const from = typeof opts === "string" ? opts : opts?.from
  const live = typeof opts === "string" ? undefined : opts?.live
  const ws = from ? oneLine(from) : ""
  const head = `${ws ? `${ws}: ` : ""}Quest ${q.n} is delivered: `
  const built = oneLine(q.built ?? "") || oneLine(builtFrom(tasks) ?? "") || ("goal" in q && !canCopyQuest(q) ? `Quest ${q.n}` : oneLine(q.title))
  const room = LINE_MAX - head.length
  const line1 = room > 1 ? `${head}${fitSentences(built, room)}` : cutWord(`${head}${built}`, LINE_MAX)
  const line2 = q.report ? "The full report is in the quest." : cutWord(proofLine(q as Quest, tasks), LINE_MAX)
  const look = lookLink(q.look ?? "", live)
  const line3 = look ? cutWord(look, LINE_MAX) : ""
  return line3 ? `${line1}\n${line2}\n${line3}` : `${line1}\n${line2}`
}

/** A message of Ichor in the God's chat, once for each `id`. No model is needed for it. */
export function tellChat(id: string, project: string, text: string, x: { quest?: string; asks?: boolean; about?: string; media?: string[]; other?: string; todoOnly?: boolean } = {}) {
  if (get("message", id)) return
  const lineAt = get("project", project)?.fresh?.at(-1)?.at ?? 0
  save("message", { id, project, from: "god", text, at: Math.max(Date.now(), lineAt), ...x })
}
export const about = (q: Quest, key: string, text: string, detail = "", n = 0, media?: string[]) =>
  tellChat(`${key}-${q.id}-${(q as Kept).starts ?? 0}-${n}-${hash(detail || text)}`, q.project, text, { quest: q.id, ...(media?.length && { media }) })

export function stuck(q: Quest, why: string, cause: StuckCause, change: Partial<Kept> = {}, ...before: Event[]) {
  if (q.state === "stuck") return
  const now = fresh(q)
  if (!now || now.state !== q.state) return
  if (now.help?.case) clearQuestHelp(now.id)
  const trimmedWhy = why.slice(0, 2_000)
  // What is live and broken is a question to the owner, and nothing for the God to repair.
  const help = stuckHelp.on && !change.broke ? onQuestStuck({ ...now, ...change, state: "stuck", why: trimmedWhy }, cause) : undefined
  const next = move(q, { ...change, ...(help && { help }), godNote: undefined, state: "stuck", why: trimmedWhy }, ...before, { what: "stuck", cause, why })
  if (next && next.help?.state !== "looking" && next.help?.state !== "waiting") {
    about(next, "stuck", short(next), why, times(next, "stuck"))
  }
}

/** Attributes a main-branch conflict to another quest when one moved main or delivered while this quest was open. */
export function mainFrom(q: Kept): MergeFrom {
  if (/^Quest \d+\b/i.test(q.moved?.by ?? "")) return "quest"
  if (all("quest").some(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && !o.report && (o.ended ?? o.pushed ?? o.at) >= q.at)) return "quest"
  return "other"
}

export function questLine(q: Quest): string {
  const sum = q.plan?.summary ? firstSentence(q.plan.summary) : ""
  if (!canCopyQuest(q)) return `Quest ${q.n}`
  const title = clean(q.title, 120)
  return clean(sum && sum.toLowerCase() !== title.toLowerCase() ? `Quest ${q.n}: ${title} — ${sum}` : `Quest ${q.n}: ${title}`, 220)
}

export const questNumsText = (nums: number[]) =>
  nums.length === 1 ? `quest ${nums[0]}` : `quests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`
export const numbers = (nums: number[]) => nums.length === 1 ? `quest ${nums[0]}` : `quests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`
