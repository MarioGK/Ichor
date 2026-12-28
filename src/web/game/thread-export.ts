import type { FullThreadEntry } from "../../full-thread.ts"
import { readThreadPage } from "./thread-history.ts"

function heading(text: string) {
  return text.replace(/[\r\n]+/g, " ").replace(/([\\\[\]*_`<>#])/g, "\\$1")
}

function markdown(entry: FullThreadEntry) {
  const when = entry.at ? " · " + new Date(entry.at).toISOString() : ""
  const label = entry.role === "user" ? "Prompt" : entry.role === "assistant" ? "Assistant" : "Tool · " + heading(entry.title || entry.kind || "Call")
  let body = entry.text
  if (entry.role === "tool") {
    let length = 3
    for (const hit of body.matchAll(/`{3,}/g)) length = Math.max(length, hit[0].length + 1)
    const fence = "`".repeat(length)
    body = fence + "text\n" + body + "\n" + fence
  }
  return "## " + label + when + "\n\n" + body + "\n\n"
}

/** A fresh snapshot with the chosen visibility. Never offer a partial download on error. */
export async function exportThread(url: string, title: string, tools: boolean, signal: AbortSignal) {
  const pages: string[] = []
  let before: number | undefined
  do {
    const page = await readThreadPage(url, { tools, before }, signal)
    if (!page || (page.before !== undefined && (!Number.isSafeInteger(page.before) || page.before < 0 || page.before >= (before ?? Infinity)))) {
      throw new Error("Invalid thread page")
    }
    pages.push(page.entries.filter(entry => tools || entry.role !== "tool").map(markdown).join(""))
    before = page.before
  } while (before !== undefined)
  return new Blob(["# " + heading(title) + "\n\n", ...pages.reverse()], { type: "text/markdown;charset=utf-8" })
}
