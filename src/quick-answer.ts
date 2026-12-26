import { looksSecret } from "./secret.ts"

// The God supplies standalone choices. A bare answer anywhere sends the whole question to chat.
const bare = new Set(["yes", "no", "ok", "sim", "não"])

export function quickAnswers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const choices: string[] = []
  for (const answer of raw) {
    if (typeof answer !== "string") continue
    const label = answer.trim()
    // Fold only for comparison. Keep the God's wording and spacing on the button.
    const folded = label.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Cf}\p{Default_Ignorable_Code_Point}\s]/gu, "")
    if (bare.has(folded)) return []
    if (!folded || label.length > 30 || /[\x00-\x1f\x7f]/.test(label)) continue
    // wish() would mask this choice and send words the God never offered.
    if (looksSecret(label)) continue
    if (choices.length < 2 && !choices.includes(label)) choices.push(label)
  }
  return choices
}
