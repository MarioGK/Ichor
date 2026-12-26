import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Quest, User } from "../../src/types.ts"
import { counts, needsLabel } from "../../src/web/counts.ts"
import { collectGoldItems, GodHead, Message as ChatMessage, OffscreenNeedsBar, QuestLineView } from "../../src/web/game/chat.tsx"
import { byKey, NOW, project, tasks } from "../made-up.ts"

const working = { ...byKey.working_tasks!, built: "Weekly totals recorded.", look: "Open the chart.", evidence: ["Chart checked."] }
const asking = byKey.asking!
const waiting = byKey.working_behind!
const history: Message[] = [{ id: "update", project: project.id, from: "god", quest: working.id, text: "Chart ready.", at: NOW }]
const row = (q: Quest, revealQuest = false, owner = true) => renderToStaticMarkup(createElement(QuestLineView, {
  q, project, owner, revealQuest, now: NOW, tell: () => true,
  tasks: tasks.filter(t => t.quest === q.id),
  history: q === working ? history : [],
}))

const folded = row(working)
assert.match(folded, /class="gchat-qrow"[^>]*data-tier="run"/)
assert.match(folded, /class="gchat-chev-btn" aria-expanded="false"/)
assert.match(folded, /class="gchat-thin-bar"/)
assert.ok(folded.includes(working.title) && folded.includes(`#${working.n}`) && folded.includes("Being built"))
assert.doesNotMatch(folded, /gchat-qrow-now|gchat-qfold|Weekly totals recorded|Chart ready/)
const open = row(working, true)
assert.match(open, /class="gchat-chev-btn" aria-expanded="true"/)
for (const part of ["gchat-qrow-now", working.built, working.look, "Chart checked.", "Chart ready.", "Stats for quest"]) {
  assert.ok(open.includes(part), `Missing unfolded detail: ${part}`)
}
assert.doesNotMatch(row(waiting), /gchat-thin-bar/)
assert.match(row(waiting, true), /This one first/)
const gold = row(asking)
assert.match(gold, /data-tier="you"/)
assert.match(gold, /data-main-button/)
assert.match(gold, /Change something/)
assert.doesNotMatch(row(asking, false, false), /data-main-button|data-tier="you"|gchat-qrow-num/)

const input = (quests: Quest[]) => ({ quests, projects: [project], tasks, messages: [], guest: false, now: NOW })
const head = (quests: Quest[]) => renderToStaticMarkup(createElement(GodHead, {
  ...input(quests), project, gods: [project], thinking: [], onBack() {}, onBoard() {},
}))
const noNeeds = head([working, waiting])
assert.doesNotMatch(noNeeds, /data-tone="you"|data-you="true"/)
assert.match(noNeeds, /data-tone="run">1 running</)
assert.match(noNeeds, /data-tone="wait">1 waiting</)
for (const needs of [[asking], [asking, byKey.push_ask!, byKey.stuck_rounds!]]) {
  const data = input([...needs, working, waiting])
  const scope = counts(data).forProject(project.id)
  assert.equal(scope.needsYou, needs.length)
  const label = needsLabel(scope.needsYou)
  const items = collectGoldItems({ ...data, scope }).slice(-2)
  const bar = renderToStaticMarkup(createElement(OffscreenNeedsBar, {
    scrollRef: { current: null }, items, total: scope.needsYou, onJump() {},
  }))
  assert.ok(head(data.quests).includes(`data-tone="you">${label}<`))
  assert.ok(bar.includes(`class="gchat-needs-badge-full">${label}<`))
  assert.doesNotMatch(bar, />\d+\/\d+</)
  if (items.length > 1) assert.match(bar, /class="gchat-needs-step" aria-label="[^"]*1 of 2/)
}

const owner: User = { id: "u-owner", name: "Mario", email: "owner@example.com", role: "owner", at: NOW }
const renderMessage = (m: Message) => renderToStaticMarkup(createElement(ChatMessage, {
  m, users: [owner], projects: [project], quests: [], media: [], meId: owner.id,
}))

const longTail = "TAIL_MARKER_UNWATCHED_REPLY"
const longGodReply: Message = {
  id: "god-long-unwatched",
  project: project.id,
  from: "god",
  text: `Here is the full plan before we touch any code.\n\n1. Open every God reply by default so nothing important hides behind a fold.\n2. Keep a manual Fold message toggle on every God reply.\n3. Keep human wish folding unchanged.\n\n${"Additional explanation that pushes this reply well past the human fold limit. ".repeat(5)}${longTail}`,
  at: NOW,
}
const godLongHtml = renderMessage(longGodReply)
assert.doesNotMatch(godLongHtml, /gchat-fold-preview/)
assert.ok(godLongHtml.includes(longTail), "Long unwatched God reply must render in full by default")
assert.match(godLongHtml, /class="gchat-fold-btn"[^>]*aria-expanded="true"[^>]*><span>Fold message<\/span><\/button>/)

const godShortHtml = renderMessage({ id: "god-short", project: project.id, from: "god", text: "All set.", at: NOW })
assert.ok(godShortHtml.includes("All set."))
assert.doesNotMatch(godShortHtml, /gchat-fold-preview/)
assert.match(godShortHtml, /class="gchat-fold-btn"[^>]*aria-expanded="true"[^>]*><span>Fold message<\/span><\/button>/)

const humanLongHtml = renderMessage({
  id: "human-long",
  project: project.id,
  from: "you",
  by: owner.id,
  text: `One small quest: keep long wishes folded.\n\n${"Extra detail about the human wish that stays folded by default. ".repeat(6)}HUMAN_TAIL_MARKER`,
  at: NOW,
})
assert.match(humanLongHtml, /gchat-fold-preview/)
assert.ok(!humanLongHtml.includes("HUMAN_TAIL_MARKER"), "Long human wish must stay folded by default")
assert.match(humanLongHtml, /class="gchat-fold-btn"[^>]*aria-expanded="false"/)
assert.ok(humanLongHtml.includes("Show full message"))

const humanShortHtml = renderMessage({ id: "human-short", project: project.id, from: "you", by: owner.id, text: "Keep it brief.", at: NOW })
assert.ok(humanShortHtml.includes("Keep it brief."))
assert.doesNotMatch(humanShortHtml, /gchat-fold-btn/)

const css = readFileSync(new URL("../../src/web/game/chat.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
assert.doesNotMatch(css, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\(/i)
assert.doesNotMatch(css, /\bfont(?:-size)?\s*:[^;}]*\dpx/i)
assert.match(css, /\.gchat-head-line \[data-tone="run"\]\s*\{\s*color: var\(--blood-bright\)/)
assert.match(css, /\.gchat-head-line \[data-tone="you"\]\s*\{\s*color: var\(--gold\)/)
console.log("Chat rows fold, God replies open in full with toggles, human previews stay folded, and the head and off-screen bar agree.")
