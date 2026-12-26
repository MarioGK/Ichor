import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message } from "../../src/types.ts"
import { GodQuestionView, replyToGod } from "../../src/web/game/god-question.tsx"

const note: Message = {
  id: "god", project: "map", from: "god", asks: true, at: 1, text: "",
  answers: ["Export as Markdown", "Export as plain text"],
}
const view = (text: string, connected = true) => renderToStaticMarkup(createElement(GodQuestionView, {
  note: { ...note, text }, connected, projects: [], quests: [], reply: replyToGod,
}))
const must = (ok: unknown, reason: string) => { if (!ok) throw new Error(reason) }

const safe = view("Both formats open in a text editor. Which export format?\nRecommended: Export as Markdown")
must(safe.includes('>Recommended</span>') && safe.includes("Which export format?"), "The marked choice and question must appear.")
must(/data-kind="you"[^>]*><span class="gk-btn-label"><span class="gask-recommended">Recommended<\/span>Export as Markdown</.test(safe), "Only the exact recommended choice receives emphasis.")
must(!view("Approve the paid export?\nRecommended: Export as Markdown").includes('>Recommended</span>'), "Spending must be left to the owner.")
must(!view("Which export format?\nRecommended: Export as PDF").includes('>Recommended</span>'), "An unavailable choice cannot be recommended.")
must(!view("Please paste your API key.").includes("<textarea"), "Credential questions must go to Settings.")
must(view("Which export format?", false).includes("Your draft is kept"), "A disconnected question must explain its behavior.")
console.log("God questions render the recommended choice, preserve exact answers and protect credentials and spending decisions.")
