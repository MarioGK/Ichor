/** Kept independent of marked so the workspace menu can label an output
 * without downloading the Markdown reader or exposing source in snippets. */
export function outputFormat(info: string) {
  const match = /^(html|markdown|md)(?:\s+(?:preview|render))?$/i.exec(info.trim())
  if (match) return match[1]!.toLowerCase() === "html" ? "HTML" : "Markdown"
}

export function outputLabel(info: string) {
  const format = outputFormat(info)
  return format && format + " preview"
}

/** Keep short summaries readable when truncation would split a document. */
export function outputLead(text: string) {
  const fence = /^ {0,3}(?:`{3,}|~{3,})(.*)$/m.exec(text)
  const label = fence && outputLabel(fence[1]!)
  return fence && label ? text.slice(0, fence.index).trim() || label : text
}
