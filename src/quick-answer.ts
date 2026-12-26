// The God supplies standalone choices. A bare answer anywhere sends the whole question to chat.
const bare = new Set(["yes", "no", "ok", "sim", "não"])

export function quickAnswers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const choices: string[] = []
  for (const answer of raw) {
    if (typeof answer !== "string") continue
    const label = answer.trim()
    if (bare.has(label.normalize("NFC").toLowerCase())) return []
    if (!label || label.length > 30 || /[\x00-\x1f\x7f]/.test(label)) continue
    if (choices.length < 2 && !choices.includes(label)) choices.push(label)
  }
  return choices
}
