/** A quest that only looks: its report in the chat and on its page, the short answer once, and no untrue words. */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say, steps, usual } from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { questGlance } from "../../src/web/game/glance.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { Icon } from "../../src/web/icons.tsx"
import { ReportView } from "../../src/web/report.tsx"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const count = (html: string, text: string) => html.split(text).length - 1
const tell = () => true

const report = {
  short: "SHORT-ANSWER here.",
  text: `## Findings\n${"A long line of the report.\n".repeat(30)}`,
  suggests: [{ title: "First idea", goal: "Do the first." }, { title: "Second idea", goal: "Do the second.", quest: 8 }],
  parts: [{ title: "Eye one", model: "claudeAgent/claude-haiku-5-5:low", text: "PART-TEXT" }],
}
const q: Quest = { id: "q", n: 7, project: "p", title: "Review the readme", goal: "Is it good?", state: "delivered", round: 1, at: 1, ended: 60_000, built: report.short, report, events: [{ at: 1, what: "posted" }, { at: 60_000, what: "delivered" }] }
const tasks: Task[] = [{ id: "t", quest: "q", n: 1, title: "Look", brief: "Look.", role: "scout", after: [], state: "done", tries: 1 }]
const project = { id: "p", name: "Trial", live: "https://x.test", push: "alone", models: { party: "a/b" } } as never

const view = renderToStaticMarkup(createElement(ReportView, { report, canAct: true, tell, linkOf: (n: number) => `#/q/${n}` }))
need(view.indexOf("SHORT-ANSWER") < view.indexOf("Findings"), "The short answer comes first.")
need(view.includes("Read the full report") && !/<details[^>]* open/.test(view), "A long report is folded.")
const downIcon = renderToStaticMarkup(createElement(Icon, { name: "down", size: 16 }))
need(count(view, `<summary>${downIcon}`) === 2, "Both report folds start with the shared down icon.")
need(view.includes("Eye one") && view.includes("PART-TEXT"), "Each scout's part is there.")
need(count(view, "Make a quest of it") === 1 && view.includes('href="#/q/8"'), "One button for the open suggestion, a link for the made one.")

const guest = renderToStaticMarkup(createElement(ReportView, { report: { ...report, suggests: [{ title: "First idea", goal: "Do the first." }] }, canAct: false, tell }))
need(!guest.includes("Make a quest") && guest.includes("First idea"), "A guest has no button.")

const line = renderToStaticMarkup(createElement(QuestLineView, { q, tasks, owner: true, tell }))
need(count(line, "SHORT-ANSWER") === 1 && line.includes("Answered") && !line.includes(">Live<"), "In the chat the answer stands once, and nothing says Live.")

const page = renderToStaticMarkup(createElement(QuestPageView, { q, tasks, project, leaders: [], users: [], media: [], backTo: "/", backLabel: "Back", backShort: "Back", tell, now: 60_000 }))
need(page.includes("SHORT-ANSWER") && page.includes("Make a quest of it") && page.includes("Answered"), "The page has the report.")
need(!page.includes("The Angel passed it") && !page.includes(">Live<"), "No Judge and nothing live on the page.")

need(say(q, tasks, { live: true }).now === "The answer is here." && say(q, [], { guest: true }).now === "The answer is here.", "Delivered says that the answer is here.")
need(steps(q, tasks).map(s => s.label).join() === "Plan,Look", `Steps: ${steps(q, tasks).map(s => s.label)}`)
need(!Object.keys(usual(Array(6).fill(q), tasks)).length, "It does not count in the usual times.")

const running = { ...q, state: "working" as const, report: undefined, ended: undefined, built: undefined }
const glance = questGlance(running, { tasks: [{ ...tasks[0]!, state: "running" }], project, now: 60_000 })
need(glance.left.length === 1 && !JSON.stringify([glance.left, glance.state]).match(/Angel|live|built/i), `No untrue words while looking: ${JSON.stringify(glance.left)} ${glance.state}`)
console.log("A look-only quest shows its report once, with its suggestions and only true words.")
