import type { KeptQuestion } from "./ask.ts"

function splitPartAnswers(answer: string, count: number): string[] | undefined {
  if (count <= 1) return undefined
  const lines = answer.split(/\r?\n/)
  const byNum = new Map<number, string[]>()
  let cur = 0
  let hasNumbered = false
  let leadingText = false
  for (const rawLine of lines) {
    const m = /^\s*(\d+)\s*[.):\-]\s*(.*)$/.exec(rawLine)
    if (m) {
      const num = Number(m[1])
      if (num >= 1 && num <= count && !byNum.has(num)) {
        hasNumbered = true
        cur = num
        byNum.set(num, m[2]!.trim() ? [m[2]!.trim()] : [])
        continue
      }
      if (hasNumbered) return undefined
    }
    if (cur > 0) {
      const trimmed = rawLine.trim()
      if (trimmed) byNum.get(cur)!.push(trimmed)
    } else if (rawLine.trim()) {
      leadingText = true
    }
  }
  if (hasNumbered && !leadingText && byNum.size === count) {
    const out: string[] = []
    for (let i = 1; i <= count; i++) {
      const txt = (byNum.get(i) ?? []).join("\n").trim()
      if (!txt) return undefined
      out.push(txt)
    }
    return out
  }
  const nonEmpty = lines.map(l => l.trim()).filter(Boolean)
  if (!hasNumbered && nonEmpty.length === count) return nonEmpty
  return undefined
}

/** Formats the exact answer text sent into the agent's thread (pairing each question with its own answer when available). */
export function formatAnswerForAgent(question: KeptQuestion, steerBlock?: string): string {
  const answer = question.answer ?? ""
  let base: string
  if (question.parts.length > 1) {
    const perPart = splitPartAnswers(answer, question.parts.length)
    base = perPart
      ? question.parts.map((p, i) => `${i + 1}. ${p.text}\nAnswer: ${perPart[i]!}`).join("\n\n")
      : `Questions:\n${question.parts.map((p, i) => `${i + 1}. ${p.text}`).join("\n")}\n\nAnswer:\n${answer}`
  } else {
    base = answer
  }
  return steerBlock ? `${base}\n\n${steerBlock}` : base
}
