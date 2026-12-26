/**
 * Pure helpers for the game-HUD chat: state line parsing, smart wish folding,
 * ETA formatting, progress estimation, and internal link guards.
 */
import { steps } from "../../../status.ts"
import type { Message as MessageDoc, Project, Quest, Run, Task } from "../../../types.ts"
import { isBehind } from "../../promises.tsx"
import { busy, needs } from "../../ui.tsx"
import { formatEtaParts, type Eta, type Tone } from "../kit.tsx"

export type StateLineKind = "stuck" | "wait" | "asking" | "push" | "done"

const STATE_LINE = /^(stuck|wait|asking|push|done)-/

export const stateLineKind = (m: MessageDoc): StateLineKind | undefined =>
  m.from === "god" && m.quest && !m.notice ? (STATE_LINE.exec(m.id)?.[1] as StateLineKind | undefined) : undefined

export const stateLineToQuestState: Record<StateLineKind, Quest["state"]> = {
  stuck: "stuck",
  wait: "paused",
  asking: "asking",
  push: "push?",
  done: "delivered",
}

export const QUEST_ACK_RE =
  /^(on it|got it|started|starting|quest\s+#?\d|handed|turning this into|made quest|added to quest|is delivered|is live|paused|resumed)/i

export function hashSigil(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return (Math.abs(h) % 24) + 1
}

/** Normalizes UI-generated status labels to "Angel" (never applied to stored old messages). */
export function asAngel(s: string): string {
  if (!s || !/judg/i.test(s)) return s
  return s
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bA [Jj]udge\b/g, "An Angel")
    .replace(/\ba [Jj]udge\b/g, "an Angel")
    .replace(/\b[Jj]udge\b/g, "Angel")
}

/** Formats ETA using `mid` / `at most` from glance.ts v2 via kit's formatEtaParts. */
export function formatEtaBrief(eta: Eta): string {
  return formatEtaParts(eta).main
}

function cleanLine(s: string): string {
  return s
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*(?:[-*•]|\d{1,3}[.)])\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

function capitalizeFirst(s: string): string {
  if (!s) return s
  const first = s[0]!
  return first >= "a" && first <= "z" ? first.toUpperCase() + s.slice(1) : s
}

const QUEST_FRAME_PREFIX =
  /^(?:one\s+(?:(?:small|urgent|quick|short|big|tiny|fast|new|follow-?up)(?:[,\s]+(?:and\s+)?)?)*quest|quest(?:\s+#?\d+)?|wish)\s*:\s*/i

const OWNER_WORDS_PREFIX = /^the\s+owner(?:'|’)s\s+(?:words|goal)\s*:\s*/i

/** Finds the end of the first real sentence without splitting on abbreviations (etc., e.g., i.e.) or decimals. */
function takeFirstSentence(text: string): string {
  const abbr = /\b(?:etc|e\.g|i\.e|vs|mr|mrs|dr|no|fig|approx)\.$/i
  let idx = 0
  while (idx < text.length) {
    const ch = text[idx]!
    if (ch === "." || ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？") {
      const next = text[idx + 1]
      const atBoundary = next === undefined || /\s|["”’)\]]/.test(next)
      if (atBoundary) {
        const candidate = text.slice(0, idx + 1)
        const prev = text[idx - 1]
        // Avoid breaking on numbered list markers ("1.") or common abbreviations ("etc.")
        if (!(ch === "." && ((prev && /\d/.test(prev) && idx < 4) || abbr.test(candidate)))) {
          // Include closing quote/bracket if immediately attached
          let end = idx + 1
          while (end < text.length && /["”’)\]]/.test(text[end]!)) end++
          return text.slice(0, end).trim()
        }
      }
    }
    idx++
  }
  return text.trim()
}

/**
 * Extracts a crisp, readable first sentence for folding long owner wishes (1,000–4,000 chars).
 * For "One small quest: <goal>. The owner's words: ..." returns what is wanted cleanly.
 */
export function firstSentenceOf(text: string, maxChars = 155): string {
  const lines = text.replace(/\r/g, "").split("\n").map(s => s.trim()).filter(Boolean)
  const firstRaw = lines.find(l => !l.startsWith("```")) ?? lines[0] ?? ""
  let cleaned = cleanLine(firstRaw)
  if (!cleaned) return ""

  // Strip framing boilerplate like "One small, urgent quest: ..." so the preview leads with what is wanted.
  if (QUEST_FRAME_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(QUEST_FRAME_PREFIX, "").trim()
  } else if (OWNER_WORDS_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(OWNER_WORDS_PREFIX, "").replace(/^["“]|["”]$/g, "").trim()
  }

  // If the stripped first sentence itself is just empty or meta ("The owner's words: ..."), grab the quoted wish.
  let sentence = takeFirstSentence(cleaned)
  if (OWNER_WORDS_PREFIX.test(sentence)) {
    sentence = sentence.replace(OWNER_WORDS_PREFIX, "").replace(/^["“]|["”]$/g, "").trim()
  }
  sentence = capitalizeFirst(sentence)

  if (sentence.length <= maxChars) return sentence
  const cut = sentence.slice(0, maxChars - 1)
  const sp = cut.lastIndexOf(" ")
  return `${(sp > 30 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

export function foldStats(text: string): { shouldFold: boolean; preview: string; extraLines: number; extraWords: number } {
  const raw = text.replace(/\r/g, "").trim()
  const lines = raw.split("\n").filter(l => l.trim().length > 0)
  const words = raw.split(/\s+/).filter(Boolean).length
  const shouldFold = raw.length > 240 || lines.length > 4
  const preview = firstSentenceOf(raw, 155)
  const previewWords = preview.split(/\s+/).filter(Boolean).length
  return {
    shouldFold,
    preview,
    extraLines: Math.max(0, lines.length - 1),
    extraWords: Math.max(0, words - previewWords),
  }
}

export function firstStoredLine(m: MessageDoc): string {
  const first = m.text.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? ""
  return first.length > 160 ? `${first.slice(0, 159).trimEnd()}…` : first
}

export function deliveryLinesOf(m: MessageDoc): [string, string] | undefined {
  const lines = m.text.split("\n").map(s => s.trim()).filter(Boolean)
  return lines.length === 2 ? [lines[0]!, lines[1]!] : undefined
}

export function questTone(q: Quest, owner: boolean, locked?: boolean): Tone {
  if (owner && !locked && needs(q)) return "you"
  if (q.state === "stuck") return !owner ? "bad" : q.help?.state === "looking" ? "run" : q.help?.state === "waiting" ? "wait" : "bad"
  if (q.state === "delivered") return "run"
  if (q.state === "paused" || q.state === "stopped" || isBehind(q)) return "wait"
  if (busy(q) || q.state === "posted") return "run"
  return "calm"
}

export function computeQuestProgress(q: Quest, tasks: Task[], now: number): number {
  if (q.state === "delivered") return 1
  if (tasks.length > 0 && (q.state === "working" || q.state === "judging" || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "stuck")) {
    const done = tasks.filter(t => t.state === "done").length
    const active = tasks.filter(t => t.state === "running").length
    if (q.state === "push?" || q.state === "pushing" || q.state === "going") return 0.92
    return Math.min(0.95, Math.max(0.08, (done + active * 0.35) / tasks.length))
  }
  const st = steps(q, tasks, now)
  const done = st.filter(s => s.state === "done").length
  const active = st.filter(s => s.state === "now").length
  return Math.min(1, (done + active * 0.45) / (st.length || 5))
}

export function serverSummary(p?: Project, activeRun?: Run): { label: string; tip: string } {
  if (activeRun?.server) {
    return { label: activeRun.server, tip: `The God is currently running on server ${activeRun.server}.` }
  }
  if (!p) return { label: "Any", tip: "Work runs on whichever connected server has room." }
  if (p.rule === "only" && p.servers.length) {
    return { label: p.servers.join(", "), tip: `This workspace is pinned to: ${p.servers.join(", ")}.` }
  }
  if (p.rule === "but" && p.servers.length) {
    return { label: `Any ≠ ${p.servers[0]}`, tip: `Runs on any server except ${p.servers.join(", ")}.` }
  }
  return { label: "Any", tip: "Runs on whichever connected server has room." }
}

/** Validates an optional internal Ichor agent link. Never allows external links. */
export function safeInternalAgentHref(href?: string): string | undefined {
  if (!href) return undefined
  return href.startsWith("#") || href.startsWith("/") ? href : undefined
}
