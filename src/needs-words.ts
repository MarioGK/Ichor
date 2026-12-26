/** Small texts of what needs the owner. Pure, no store. */

export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export function moneyTitle(why: string): string {
  const w = oneLine(why).toLowerCase()
  if (w.includes("github does not know")) return "Ichor: GitHub does not know its key any more"
  if (w.includes("missing") || w.includes("still needs")) return "Ichor: rented servers need a missing key"
  if (w.includes("past due")) return "Ichor: rented server account is past due"
  if (w.includes("balance")) return "Ichor: rented server balance is too low"
  if (w.includes("month")) return "Ichor: monthly rented server limit reached"
  return "Ichor: rented servers need your attention"
}

export function reasonWithoutNumbers(raw: string): string {
  const cleaned = raw.replace(/\d+(?:[.,]\d+)?/g, "").replace(/\s+/g, " ").trim().toLowerCase()
  return cleaned || "renting"
}

export function utcMonth(ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : 0)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}

export function questionParts(text: string): { head: string; rest: string } {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (!lines.length) return { head: "", rest: "" }

  type Segment = { text: string; lineIdx: number }
  const segments: Segment[] = []
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i]!.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/).map(s => s.trim()).filter(Boolean)
    for (const part of parts) segments.push({ text: part, lineIdx: i })
  }

  let qIdx = -1
  for (let i = segments.length - 1; i >= 0; i--) {
    if (/[?？]["')\]»”’]*$/.test(segments[i]!.text)) {
      qIdx = i
      break
    }
  }
  if (qIdx >= 0) {
    const head = segments[qIdx]!.text
    const rest = segments.filter((_, i) => i !== qIdx).map(s => s.text).join(" ")
    return { head, rest }
  }
  return { head: lines[0]!, rest: lines.slice(1).join(" ") }
}
