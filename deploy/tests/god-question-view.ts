import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { Message } from "../../src/types.ts"
import { GodQuestion } from "../../src/web/game/god-question.tsx"

const answers: Need["answers"] = [
  { label: "Export as Markdown", do: "say" },
  { label: "Export as plain text", do: "say" },
]
const need: Need = { key: "ask:god", kind: "question", at: 1, title: "Export format", body: "", url: "/#w/map/chat/god", answers }
const note: Message = { id: "god", project: "map", from: "god", asks: true, at: 1, text: "" }
const view = (text: string, connected = true) => renderToStaticMarkup(createElement(GodQuestion, { note: { ...note, text }, need, connected }))
const must = (ok: unknown, reason: string) => { if (!ok) throw new Error(reason) }

const safe = view("Both formats open in a text editor. Which export format?\nRecommended: Export as Markdown")
must(safe.includes("Recommended answer") && safe.includes("Which export format?"), "The marked choice and question must appear.")
must(/data-kind="you"[^>]*><span class="gk-btn-label">Export as Markdown</.test(safe), "Only the exact recommended choice receives emphasis.")
must(!view("Approve the paid export?\nRecommended: Export as Markdown").includes("Recommended answer"), "Spending must be left to the owner.")
must(!view("Which export format?\nRecommended: Export as PDF").includes("Recommended answer"), "An unavailable choice cannot be recommended.")
must(!view("Please paste your API key.").includes("<textarea"), "Credential questions must go to Settings.")
must(view("Which export format?", false).includes("Reconnect to answer."), "A disconnected question must explain its behavior.")
console.log("God questions render the recommended choice, preserve exact answers and protect credentials and spending decisions.")
