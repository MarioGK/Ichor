/**
 * Pure campaign and Leader-cutting logic: size limits, split parsing and validation,
 * campaign order allocation/shifting, chat summary lines, and prompt context for parts.
 * No store, no git, no engine.
 */
import { hide } from "./secret.ts"
import type { Quest, QuestState } from "./types.ts"

export const PARTS_MOST = 3
export const FILES_MOST = 15
export const SPLIT_MIN = 2
export const SPLIT_MAX = 5
export const SPLIT_TITLE_MAX = 120
export const SPLIT_GOAL_MAX = 8_000
export const CAMPAIGN_NAME_MAX = 80

const LINE_MAX = 200
const fmtNum = (n: number) => n.toLocaleString("en-US")

const cleanPath = (f: string) =>
  f.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/").replace(/\/+$/, "")

/** Same untrusted-text cleaning as readTasks / clean in src/quests.ts: trims, hides secrets, caps length. */
export function cleanAgentText(x: unknown, max = 1_000): string {
  if (typeof x !== "string") return ""
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}

function measuredLen(x: unknown): number {
  if (typeof x !== "string") return 0
  const t = x.trim()
  return Math.max(t.length, hide(t).trim().length)
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function cutWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

/** Unique normalized file paths across all tasks of a plan. */
export function distinctFiles(tasks: readonly { files?: readonly string[] }[]): string[] {
  const seen = new Set<string>()
  for (const t of tasks) {
    for (const raw of t.files ?? []) {
      if (typeof raw !== "string") continue
      const p = cleanPath(raw)
      if (p && p !== ".") seen.add(p)
    }
  }
  return [...seen]
}

export type TooBig = {
  tasks: number
  files: number
  reasons: string[]
}

/** Returns details when a plan exceeds PARTS_MOST tasks or FILES_MOST distinct files; otherwise undefined. */
export function tooBig(tasks: readonly { files?: readonly string[] }[]): TooBig | undefined {
  const taskCount = tasks.length
  const fileCount = distinctFiles(tasks).length
  const reasons: string[] = []
  if (taskCount > PARTS_MOST) reasons.push(`${taskCount} tasks (at most ${PARTS_MOST})`)
  if (fileCount > FILES_MOST) reasons.push(`${fileCount} different files (at most ${FILES_MOST})`)
  return reasons.length ? { tasks: taskCount, files: fileCount, reasons } : undefined
}

/** A quest may be cut only during first planning (no done tasks, not replanned) and never when already a part. */
export function canCut(q: Pick<Quest, "part" | "replanned">, doneCount = 0): boolean {
  return !q.part && !q.replanned && doneCount === 0
}

/** True when a Leader JSON answer is attempting a split instead of a normal plan. */
export function hasSplit(raw: { split?: unknown; tasks?: unknown } | undefined): boolean {
  if (!raw || raw.split === undefined) return false
  if (Array.isArray(raw.split) && raw.split.length === 0 && Array.isArray(raw.tasks) && raw.tasks.length > 0) return false
  return true
}

export type SplitPart = {
  /** 1-based position in the cut (1..k). */
  n: number
  title: string
  goal: string
  /** Earlier 1-based positions only (< n), sorted and unique. */
  after: number[]
}

export type ParsedSplit = {
  campaign: string
  parts: SplitPart[]
}

export type SplitResult =
  | { ok: true; split: ParsedSplit }
  | { ok: false; problems: string[] }

/** Validates and cleans a Leader's cut answer. Drops non-earlier `after` refs so cycles are impossible. */
export function readSplit(raw: { campaign?: unknown; split?: unknown } | undefined, fallbackName = ""): SplitResult {
  if (!raw || !Array.isArray(raw.split)) {
    return { ok: false, problems: [`split: must be a list of ${SPLIT_MIN} to ${SPLIT_MAX} parts`] }
  }
  const entries = raw.split
  const problems: string[] = []
  if (entries.length < SPLIT_MIN || entries.length > SPLIT_MAX) {
    problems.push(`split: ${entries.length} ${entries.length === 1 ? "part" : "parts"}, need ${SPLIT_MIN} to ${SPLIT_MAX}`)
  }

  const parts: SplitPart[] = []
  // Maps earlier entries' declared `n` -> their 1-based position, so `after` can only reference earlier entries.
  const earlierPos = new Map<number, number>()
  const inspectCount = Math.min(entries.length, 20)

  for (let i = 0; i < inspectCount; i++) {
    const pos = i + 1
    const item = entries[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`part ${pos}: must be an object with title and goal`)
      continue
    }
    const rec = item as { n?: unknown; title?: unknown; goal?: unknown; after?: unknown }
    const rawN = Number(rec.n)
    const declaredN = Number.isInteger(rawN) && rawN > 0 ? rawN : pos
    const title = oneLine(cleanAgentText(rec.title, SPLIT_TITLE_MAX))
    const goalLen = measuredLen(rec.goal)
    const goal = cleanAgentText(rec.goal, SPLIT_GOAL_MAX)

    if (!title) problems.push(`part ${pos}: missing title`)
    if (!goal) problems.push(`part ${pos}: missing goal`)
    else if (goalLen > SPLIT_GOAL_MAX) {
      problems.push(`part ${pos}, goal: ${fmtNum(goalLen)} characters, at most ${fmtNum(SPLIT_GOAL_MAX)}`)
    }

    const afterSet = new Set<number>()
    if (Array.isArray(rec.after)) {
      for (const a of rec.after.slice(0, 20)) {
        const k = typeof a === "number" ? a : typeof a === "string" && /^\d+$/.test(a.trim()) ? Number(a.trim()) : NaN
        const mapped = Number.isInteger(k) ? earlierPos.get(k) : undefined
        if (mapped !== undefined && mapped < pos) afterSet.add(mapped)
      }
    }

    parts.push({ n: pos, title, goal, after: [...afterSet].sort((a, b) => a - b) })
    if (!earlierPos.has(declaredN)) earlierPos.set(declaredN, pos)
  }

  if (problems.length) return { ok: false, problems }
  const campaign =
    oneLine(cleanAgentText(raw.campaign, CAMPAIGN_NAME_MAX))
    || oneLine(cleanAgentText(fallbackName, CAMPAIGN_NAME_MAX))
    || parts[0]!.title.slice(0, CAMPAIGN_NAME_MAX)
  return { ok: true, split: { campaign, parts } }
}

/** Next free order number in a campaign (1 when empty). */
export function nextOrder(quests: readonly Pick<Quest, "campaign">[], campaignId: string): number {
  let max = 0
  for (const q of quests) {
    if (q.campaign?.id === campaignId && q.campaign.order > max) max = q.campaign.order
  }
  return max + 1
}

/**
 * Idempotent order shifts when a quest at `baseOrder` inside an existing campaign is cut into `count` parts.
 * Excludes the cut quest itself and any already-created sibling with `part.from === fromId`, so a restart
 * mid-cut never shifts later orders twice.
 */
export function orderShifts(
  quests: readonly Pick<Quest, "id" | "campaign" | "part">[],
  campaignId: string,
  baseOrder: number,
  count: number,
  fromId: string,
): { id: string; order: number }[] {
  if (count <= 1) return []
  const later = quests.filter(
    q => q.id !== fromId && q.part?.from !== fromId && q.campaign?.id === campaignId && q.campaign.order > baseOrder,
  )
  if (!later.length) return []
  const minLater = Math.min(...later.map(q => q.campaign!.order))
  const shift = Math.max(0, baseOrder + count - minLater)
  if (shift <= 0) return []
  return later
    .sort((a, b) => a.campaign!.order - b.campaign!.order)
    .map(q => ({ id: q.id, order: q.campaign!.order + shift }))
}

function stateLabel(state: QuestState): string {
  if (state === "stopped") return "stopped — its work is not there"
  if (state === "judging") return "with the Angel"
  return state
}

/**
 * Prompt section for quests that came from a Leader's cut (`q.part` is set).
 * Returns undefined for quests without `q.part` so their prompts stay unchanged.
 */
export function campaignContext(
  q: Pick<Quest, "id" | "campaign" | "part" | "words">,
  others: readonly Pick<Quest, "id" | "n" | "title" | "state" | "campaign">[],
  opts: { showWholeGoal?: boolean } = {},
): string | undefined {
  if (!q.part) return undefined
  const lines: string[] = []
  const siblings = q.campaign
    ? others
        .filter(o => o.id !== q.id && o.campaign?.id === q.campaign!.id)
        .sort((a, b) => (a.campaign!.order - b.campaign!.order) || (a.n - b.n))
    : []

  if (q.campaign) {
    lines.push(`Campaign: ${q.campaign.name} (part ${q.campaign.order} of ${siblings.length + 1})`)
  }
  if (siblings.length) {
    lines.push("Other quests in this campaign:")
    for (const o of siblings) {
      lines.push(`- Quest ${o.n}: ${o.title} (${stateLabel(o.state)})`)
    }
  }
  if (opts.showWholeGoal) {
    const wholeGoal = q.part.goal.trim()
    if (wholeGoal) {
      lines.push("Goal of the whole wish before the cut:")
      lines.push(wholeGoal)
    }
  }
  const olderCount = Math.max(0, Math.min(q.part.words, q.words?.length ?? 0))
  const olderWords = (q.words ?? []).slice(0, olderCount).map(w => w.trim()).filter(Boolean)
  if (olderWords.length) {
    lines.push("Words of the whole wish:")
    lines.push(olderWords.map(w => `- ${w}`).join("\n").slice(-30_000))
  }
  if (!lines.length) return undefined
  return lines.join("\n")
}

/**
 * Prompt section for quests that the God cut from one wish (`q.whole` is set): which part it is, what the others do,
 * and for the Leader the whole wish. Undefined for every other quest, so their prompts stay unchanged.
 */
export function godCutContext(
  q: Pick<Quest, "id" | "campaign" | "whole" | "words">,
  others: readonly Pick<Quest, "id" | "n" | "title" | "state" | "campaign">[],
  who: "leader" | "party" | "judge",
): string | undefined {
  const camp = q.campaign
  if (!camp || !q.whole) return undefined
  const peers = others
    .filter(o => o.id !== q.id && o.campaign?.id === camp.id)
    .sort((a, b) => (a.campaign!.order - b.campaign!.order) || (a.n - b.n))
  const of = `art ${camp.order} of ${Math.max(camp.order, peers.length + 1)} in campaign "${camp.name}".`
  const titles = peers.map(o => o.title).join("; ")
  if (who === "party") return `P${of}${titles ? ` Other parts (do not do these): ${titles}.` : " Do not do other parts of the campaign."}`
  if (who === "judge") return `This quest is p${of}${titles ? ` Other parts: ${titles}.` : ""} Check only the wishes listed here; a missing thing belonging to another part is no finding.`
  const whole = (q.words ?? []).slice(0, q.whole).map(w => `- ${w}`).join("\n").slice(-30_000)
  return [
    `This quest is p${of} Plan ONLY this quest's goal.`,
    peers.length ? `Other parts of this campaign:\n${peers.map(o => `- Quest ${o.n}: ${o.title} (${o.state})`).join("\n")}` : "",
    whole ? `Whole campaign wish (for orientation only — do not plan other parts):\n${whole}` : "",
  ].filter(Boolean).join("\n")
}

/** Two short chat lines describing a Leader's cut: what comes first, what then, with quest numbers. */
export function splitChatMessage(
  campaignName: string,
  parts: readonly { n: number; title: string; after: readonly number[] }[],
): string {
  const name = oneLine(campaignName) || "Campaign"
  const first = parts.filter(p => !p.after.length)
  const later = parts.filter(p => p.after.length > 0)
  const item = (p: { n: number; title: string }) => `#${p.n} ${oneLine(p.title)}`
  if (later.length) {
    const line1 = cutWord(`First (${name}): ${first.map(item).join(", ")}.`, LINE_MAX)
    const line2 = cutWord(
      `Then: ${later.map(p => `${item(p)} (after ${p.after.map(n => `#${n}`).join(", ")})`).join("; ")}.`,
      LINE_MAX,
    )
    return `${line1}\n${line2}`
  }
  const head = first[0] ?? parts[0]
  const rest = (first.length ? first.slice(1) : parts.slice(1))
  const line1 = cutWord(`First (${name}): ${head ? item(head) : ""}.`, LINE_MAX)
  const line2 = cutWord(`Side by side: ${rest.map(item).join(", ")}.`, LINE_MAX)
  return `${line1}\n${line2}`
}
