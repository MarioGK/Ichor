/** Only complete, named choices fit a button. A bare yes requires opening the question. */
export function quickAnswer(raw: unknown): string | undefined {
  if (typeof raw !== "string") return
  const label = raw.replace(/\s+/g, " ").trim()
  if (!label || label.length > 30 || /[\x00-\x1f\x7f]/.test(label)) return
  const folded = label.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Cf}\s]/gu, "")
  if (!folded || folded === "yes" || folded === "sim") return
  return label
}
