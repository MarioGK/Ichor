/**
 * The God's skill for cutting a big wish into a campaign of small quests, plus pure helpers
 * used by nightly care ("improve") to measure delivered quests and validate edits to the skill.
 */
import { past } from "./history.ts"
import { looksSecret } from "./secret.ts"
import type { Quest, Task } from "./types.ts"

export const CUT_PATH = "skills/cut-a-wish/SKILL.md"
export const CUT_LIMIT = 3_500

export const CUT_SKILL = `---
name: cut-a-wish
description: Read before turning a wish with several parts into quests, to cut it into small quests that go live quickly.
---

# How to cut a wish

Cut big wishes into a campaign of small quests that finish and go live fast.

## When to cut
- Cut any wish with more than one topic, or one that would need more than three parts or about ten files.
- One clear topic stays one quest.
- Unrelated wishes become separate quests with no campaign.
- Starting a wish with "One quest:" does not forbid cutting it; keep it together only when the owner clearly says it must stay together.

## Shape of each small quest
- One topic that is useful on its own, at most two or three parts and about ten files.
- Goes live alone and leaves nothing half done on the page.
- Never make a quest that only tests, only joins or only cleans up.

## Order and dependencies
- Put first what the owner can see and use soonest.
- What several quests share (a field, a store, a route) comes before them as a small quest of its own, only as big as the first one needs.
- Use "after" only where a quest really cannot be built without another; let all other quests run side by side.
- Parts that heavily change the same few files are better as one topic or one after the other.

## Nothing gets lost
- Put every numbered demand, limit, safety rule and proof of the wish into the goal of exactly one quest, in its exact words.
- Copy any rule that applies across quests (phone, guests, keys, style) into every quest it concerns.
- Put later or optional parts last.

## Reply
- Answer in two lines: what comes first, and what comes after.

## Examples: Ichor

Times are about first-to-last thread, waits included.

Quick, one topic:
- Quest 22 (fast and fair helper checks): 1 task, 1 Angel round, about 36 min.
- Quest 29 (a phone test): about 24 min.
- Quest 26 (quicker trials): about 83 min.
- Quest 39 (adding a workspace is a dialog): 2 tasks, about 41 min.

Slow, several topics:
- Quest 4 (nothing gets lost: eight topics, from sent messages to archiving): up to 11 tasks, 3 Angel rounds, about 3 hours, half of it repairs. Better cut: one quest per topic (sent messages, key hiding, archiving) side by side.
- Quest 11 (the God's folder in Git, its page, chat drawings and a small prompt together): 19 tasks, at least 6 repairs, 4 Angel rounds, more than 9 hours. Better cut: folder engine first, then folder page, chat drawings and small prompt side by side after it.
- Quest 10 (logos: finding, choosing, showing everywhere): 3 Angel rounds, more than 5 hours. Better cut: shared logo field and finding first, then choosing and showing everywhere side by side.
- Quest 5 (notifications and sharing): 3 Angel rounds, more than 5 hours. Better cut: notifications and sharing as two quests side by side.
`

export type QuestCampaign = { id: string; name: string; order: number }
export type CutQuest = Quest & { campaign?: QuestCampaign }

export type CutRow = {
  n: number
  title: string
  campaign: string
  planned: number
  repairs: number
  files: number
  rounds: number
  merges: number
  workMin: number
  totalMin: number
}

export type TakenBackCut = {
  commit?: string
  why: string
  before: string
  after: string
}

export type SkillParser = (path: string, text: string) => { ok: true; name: string } | { ok: false; error: string }

export type CutProposal = {
  old: string
  next: string
  updated: string
  why: string
  changeLine: string
}

const normText = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")

function cleanCell(raw: string, max: number): string {
  const s = raw.replace(/[\r\n\t|]+/g, " ").replace(/\s+/g, " ").trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

function fmtMin(m: number): string {
  if (m < 0.05) return "0"
  if (m < 1) return "<1"
  const r = m >= 10 ? Math.round(m) : Math.round(m * 10) / 10
  return Number.isInteger(r) ? `${r}` : r.toFixed(1)
}

/** Builds metrics for the newest delivered quests of one workspace (at most `max`, newest first). */
export function cutRows(quests: CutQuest[], tasks: Task[], projectId: string, now = Date.now(), max = 15): CutRow[] {
  const delivered = quests
    .filter(q => q.project === projectId && q.state === "delivered")
    .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n)
    .slice(0, max)

  const byQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const list = byQuest.get(t.quest)
    if (list) list.push(t)
    else byQuest.set(t.quest, [t])
  }

  return delivered.map(q => {
    const qTasks = byQuest.get(q.id) ?? []
    const p = past(q, qTasks, now)
    let planned = 0
    let repairs = 0
    const fileSet = new Set<string>(q.files ?? [])
    for (const t of qTasks) {
      if (t.role === "repair") repairs++
      else planned++
      for (const f of t.files ?? []) fileSet.add(f)
    }
    const workMin = Math.max(0, p.minutes - p.parts.room - p.parts.quest - p.parts.owner)
    const totalMin = Math.max(0, p.minutes)
    const campaign = q.campaign && q.campaign.name
      ? `${cleanCell(q.campaign.name, 22)} #${q.campaign.order}`
      : "-"
    return {
      n: q.n,
      title: cleanCell(q.title, 44),
      campaign,
      planned,
      repairs,
      files: fileSet.size,
      rounds: p.rounds,
      merges: p.merges,
      workMin,
      totalMin,
    }
  })
}

/** Formats the "How wishes are cut" prompt section with the current skill and delivered-quest table. */
export function formatCutSection(skillText: string, rows: CutRow[], maxChars = 6_500): string {
  const header = "| Quest | Title | Campaign | Tasks | Repairs | Files | Rounds | Merges | Work min | Total min |"
  const sep = "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  const tableLines = rows.map(r =>
    `| Q${r.n} | ${r.title} | ${r.campaign} | ${r.planned} | ${r.repairs} | ${r.files} | ${r.rounds} | ${r.merges} | ${fmtMin(r.workMin)} | ${fmtMin(r.totalMin)} |`,
  )

  const plural = (n: number, word: string) => `${n} ${n === 1 ? word : `${word}s`}`
  let glance = ""
  if (rows.length >= 2) {
    const sorted = [...rows].sort((a, b) => a.workMin - b.workMin || a.n - b.n)
    const quick = sorted[0]!
    const slow = sorted[sorted.length - 1]!
    glance = `Quickest: Q${quick.n} (${fmtMin(quick.workMin)} min work, ${plural(quick.planned, "task")}, ${plural(quick.repairs, "repair")}). Slowest: Q${slow.n} (${fmtMin(slow.workMin)} min work, ${plural(slow.planned, "task")}, ${plural(slow.repairs, "repair")}).`
  } else if (rows.length === 1) {
    const only = rows[0]!
    glance = `Delivered: Q${only.n} (${fmtMin(only.workMin)} min work, ${plural(only.planned, "task")}, ${plural(only.repairs, "repair")}).`
  }

  const tableBlock = [
    `Newest delivered quests (${rows.length}; Work min excludes waiting for a server, another quest or the owner):`,
    ...(glance ? [glance] : []),
    header,
    sep,
    ...tableLines,
  ].join("\n")

  const skillHead = `## How wishes are cut\nPresent skill (${CUT_PATH}, ${skillText.length}/${CUT_LIMIT} chars):\n`
  const skillBody = skillText.trimEnd()
  const full = `${skillHead}${skillBody}\n\n${tableBlock}`
  if (full.length <= maxChars) return full

  // Keep the table intact and trim only an oversized skill body.
  const room = maxChars - skillHead.length - tableBlock.length - 20
  if (room >= 200) {
    return `${skillHead}${skillBody.slice(0, room).trimEnd()}\n…(trimmed)\n\n${tableBlock}`
  }
  return full.slice(0, Math.max(0, maxChars - 12)).trimEnd() + "\n…(trimmed)"
}

/** Extracts quest numbers explicitly named in a reason (e.g. "Q12", "quest 12", "quests 4 and 11", "#12"). */
export function namedQuestNumbers(text: string): number[] {
  const found = new Set<number>()
  for (const m of text.matchAll(/\bQ#?(\d+)\b/gi)) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) found.add(n)
  }
  for (const m of text.matchAll(/\bquests?\s+(#?\d+(?:\s*(?:,|&|\band\b)\s*#?\d+)*)/gi)) {
    for (const num of m[1]!.matchAll(/\d+/g)) {
      const n = Number(num[0])
      if (Number.isInteger(n) && n > 0) found.add(n)
    }
  }
  for (const m of text.matchAll(/(?:^|[\s([,;])#(\d+)\b/g)) {
    const n = Number(m[1])
    if (Number.isInteger(n) && n > 0) found.add(n)
  }
  return [...found]
}

/** Minimal differing substrings between `before` and `after` after stripping common prefix and suffix. */
function diffSpan(before: string, after: string): [string, string] {
  let start = 0
  const minLen = Math.min(before.length, after.length)
  while (start < minLen && before.charCodeAt(start) === after.charCodeAt(start)) start++
  let endB = before.length
  let endA = after.length
  while (endB > start && endA > start && before.charCodeAt(endB - 1) === after.charCodeAt(endA - 1)) {
    endB--
    endA--
  }
  return [before.slice(start, endB), after.slice(start, endA)]
}

/** Non-empty lines removed and added between `before` and `after`. */
function lineDelta(before: string, after: string): { removed: string; added: string } {
  const bLines = before.replace(/\r\n/g, "\n").split("\n")
  const aLines = after.replace(/\r\n/g, "\n").split("\n")
  let pre = 0
  const minLen = Math.min(bLines.length, aLines.length)
  while (pre < minLen && bLines[pre] === aLines[pre]) pre++
  let endB = bLines.length
  let endA = aLines.length
  while (endB > pre && endA > pre && bLines[endB - 1] === aLines[endA - 1]) {
    endB--
    endA--
  }
  return {
    removed: normText(bLines.slice(pre, endB).join(" ")),
    added: normText(aLines.slice(pre, endA).join(" ")),
  }
}

/** True when a proposed replacement repeats a change that was already taken back in folder history. */
export function sameCutChange(
  oldText: string,
  newText: string,
  revertedBefore: string,
  revertedAfter: string,
  updatedText?: string,
): boolean {
  if (updatedText !== undefined && revertedAfter && updatedText.trim() === revertedAfter.trim()) return true
  const [pOld, pNew] = diffSpan(oldText, newText)
  const [rOld, rNew] = diffSpan(revertedBefore, revertedAfter)
  const nPOld = normText(pOld), nPNew = normText(pNew)
  const nROld = normText(rOld), nRNew = normText(rNew)
  if ((nROld || nRNew) && nPOld === nROld && nPNew === nRNew) return true
  const pDelta = lineDelta(oldText, newText)
  const rDelta = lineDelta(revertedBefore, revertedAfter)
  if ((rDelta.removed || rDelta.added) && pDelta.removed === rDelta.removed && pDelta.added === rDelta.added) return true
  return false
}

function plainSnippet(oldText: string, newText: string): string {
  const [dOld, dNew] = diffSpan(oldText, newText)
  const firstLine = (s: string) => s.split("\n").map(l => l.trim()).find(Boolean) ?? ""
  const added = firstLine(dNew) || firstLine(newText)
  const removed = firstLine(dOld) || firstLine(oldText)
  const clip = (s: string) => (s.length > 90 ? `${s.slice(0, 89).trimEnd()}…` : s)
  if (added) return `"${clip(added)}"`
  if (removed) return `removed "${clip(removed)}"`
  return "edited a passage"
}

/** Validates a nightly `cut` change against every safety, format, budget, quest-number, and take-back rule. */
export function checkCutChange(
  raw: unknown,
  currentText: string,
  tableQuestNums: ReadonlySet<number>,
  takenBack: readonly TakenBackCut[],
  parseSkill: SkillParser,
): { ok: true; proposal: CutProposal } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "Invalid cut change." }
  const x = raw as Record<string, unknown>
  if (typeof x.old !== "string" || typeof x.new !== "string" || typeof x.why !== "string") {
    return { ok: false, error: "Cut change needs old, new and why text." }
  }
  const oldText = x.old
  const newText = x.new
  if (!oldText.length || oldText === newText) return { ok: false, error: "Cut change must replace a non-empty passage with different text." }
  if (looksSecret(oldText) || looksSecret(newText) || looksSecret(x.why)) {
    return { ok: false, error: "Cut change looks like a secret." }
  }

  const why = x.why.replace(/\s+/g, " ").trim().slice(0, 160).trim()
  if (!why) return { ok: false, error: "Cut change needs a reason." }
  const named = namedQuestNumbers(why)
  if (!named.some(n => tableQuestNums.has(n))) {
    return { ok: false, error: "Reason must name at least one quest number from the table." }
  }

  const first = currentText.indexOf(oldText)
  if (first < 0) return { ok: false, error: "Passage was not found in the skill." }
  if (currentText.indexOf(oldText, first + 1) !== -1) {
    return { ok: false, error: "Passage appears more than once in the skill." }
  }

  const updated = currentText.slice(0, first) + newText + currentText.slice(first + oldText.length)
  if (updated.length > CUT_LIMIT) {
    return { ok: false, error: `Skill would exceed ${CUT_LIMIT} characters.` }
  }
  if (looksSecret(updated)) {
    return { ok: false, error: "Updated skill looks like a secret." }
  }

  const beforeParsed = parseSkill(CUT_PATH, currentText)
  const expectedName = beforeParsed.ok ? beforeParsed.name : "cut-a-wish"
  const afterParsed = parseSkill(CUT_PATH, updated)
  if (!afterParsed.ok || afterParsed.name !== expectedName) {
    return { ok: false, error: afterParsed.ok ? "Skill name must not change." : afterParsed.error }
  }

  if (takenBack.some(tb => sameCutChange(oldText, newText, tb.before, tb.after, updated))) {
    return { ok: false, error: "This change was taken back before." }
  }

  const changeLine = `Updated skill cut-a-wish: ${plainSnippet(oldText, newText)} (${why}) — can be taken back in the folder's history.`
  return {
    ok: true,
    proposal: { old: oldText, next: newText, updated, why, changeLine },
  }
}
