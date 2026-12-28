/** Focused rendering regression for InboxImpact and InboxView integration. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement, type ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { Quest, User } from "../../src/types.ts"
import { InboxImpact, InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { getQuestionDraft, questionDraftKey, setQuestionDraft } from "../../src/web/game/question.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { questPath } from "../../src/web/ui.tsx"
import { NOW, project } from "../made-up.ts"

const LONG_TITLE = "Unblock deployment pipeline with an unusually long quest title that must wrap cleanly without horizontal overflow on phones"

const me: User = { id: "owner", role: "owner", at: NOW, name: "Owner", email: "" }
const otherProject = { ...project, id: "harbor", name: "Harbor" }

function makeQuest(id: string, n: number, title: string, proj = project.id): Pick<Quest, "id" | "n" | "title" | "project"> {
  return { id, n, title, project: proj }
}

const q1 = makeQuest("q-alpha", 11, "Ship navigation polish")
const q2 = makeQuest("q-beta", 12, LONG_TITLE)
const q3 = makeQuest("q-gamma", 13, "Restore search indexing", otherProject.id)
const privateQuest = makeQuest("q-secret", 99, "Private workspace quest", "hidden-ws")

const hrefsOf = (html: string) => [...html.matchAll(/class="ib-impact-link"[^>]*href="([^"]+)"/g)].map(m => m[1])
const controlsOf = (html: string) => {
  const expanded = html.match(/aria-expanded="(true|false)"/)?.[1]
  const controls = html.match(/aria-controls="([^"]+)"/)?.[1]
  return { expanded, controls }
}

// 1. Zero matching quests: control and panel omitted completely.
{
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [] }))
  assert.equal(html, "", "Zero unblocked quests must omit InboxImpact")
  const htmlOpen = renderToStaticMarkup(createElement(InboxImpact, { quests: [], defaultOpen: true }))
  assert.equal(htmlOpen, "", "Zero unblocked quests must omit InboxImpact even with defaultOpen")
}

// 2. Singular collapsed: exact wording, accessible disclosure semantics, no rendered rows.
{
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [q1] }))
  assert.match(html, /This answer unblocks 1 quest</, "Singular wording must be exact")
  assert.doesNotMatch(html, /1 quests/, "Singular wording must not pluralize")
  assert.match(html, /<button\b[^>]*type="button"/, "Disclosure must use a native button")
  assert.match(html, /data-inbox-impact-toggle/, "Disclosure button must mark same-card answer guard")
  const { expanded, controls } = controlsOf(html)
  assert.equal(expanded, "false", "Collapsed control must expose aria-expanded=false")
  assert.ok(controls, "Disclosure control must set aria-controls")
  assert.match(html, new RegExp(`<div id="${controls}"[^>]*hidden(?:="")?(?=[\\s>])`), "Collapsed panel must exist and be hidden")
  assert.deepEqual(hrefsOf(html), [], "Collapsed panel must not render quest links")
}

// 3. Singular expanded: exact wording, expanded state, single matching questPath link.
{
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [q1], defaultOpen: true }))
  assert.match(html, /This answer unblocks 1 quest</)
  const { expanded, controls } = controlsOf(html)
  assert.equal(expanded, "true", "Expanded control must expose aria-expanded=true")
  assert.ok(controls)
  assert.doesNotMatch(html, new RegExp(`<div id="${controls}"[^>]*hidden`), "Expanded panel must not be hidden")
  assert.deepEqual(hrefsOf(html), ["#" + questPath(q1)], "Singular expanded list must link only to the matching quest")
  assert.match(html, /#11/, "Expanded row must show quest number")
  assert.match(html, /Ship navigation polish/, "Expanded row must show quest title")
  assert.doesNotMatch(html, /q-secret|Private workspace quest|#99/, "Private quest must never appear")
}

// 4. Plural (3 quests including long title): exact label, matching links and full wrapping text.
{
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [q1, q2, q3], defaultOpen: true }))
  assert.match(html, /This answer unblocks 3 quests</, "Plural wording must match exact template")
  assert.equal(controlsOf(html).expanded, "true")
  assert.deepEqual(
    hrefsOf(html),
    ["#" + questPath(q1), "#" + questPath(q2), "#" + questPath(q3)],
    "Plural expanded list must link only to the three supplied matches",
  )
  assert.ok(html.includes("#11") && html.includes("#12") && html.includes("#13"), "All quest numbers must appear")
  assert.ok(html.includes(LONG_TITLE), "Long title must render in full without truncation")
  assert.doesNotMatch(html, /q-secret|Private workspace quest|#99/, "Unsupplied private quest must not appear")
}

// 5. Live shrink (2 quests after adding another blocker to q3): count and rows agree immediately.
{
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [q1, q2], defaultOpen: true }))
  assert.match(html, /This answer unblocks 2 quests</, "Count must drop to 2 immediately")
  assert.deepEqual(hrefsOf(html), ["#" + questPath(q1), "#" + questPath(q2)], "Rows must agree with count of 2")
  assert.doesNotMatch(html, /q-gamma|Restore search indexing|#13/, "Removed quest row must disappear immediately")
}

// 6. Special characters in titles are escaped safely.
{
  const tricky = makeQuest("q-xss", 21, 'Fix <img src=x onerror=alert(1)> "quote"')
  const html = renderToStaticMarkup(createElement(InboxImpact, { quests: [tricky], defaultOpen: true }))
  assert.doesNotMatch(html, /<img\b/, "Quest title must be HTML-escaped")
  assert.ok(html.includes("&lt;img"), "Escaped title must render as text")
  assert.deepEqual(hrefsOf(html), ["#" + questPath(tricky)])
}

// 7. InboxView integration: preserves active draft, question identity, and omits impact on non-questions.
{
  const askingQuest: Quest = {
    id: "ask-quest", n: 40, project: project.id, title: "Choose rollout strategy", goal: "Roll out safely",
    state: "working", round: 1, at: NOW - 10_000,
    questions: [{
      id: "rollout-q", n: 1, who: "leader", thread: "t-1", server: "s-1", at: NOW - 5_000,
      kind: "asked", about: "other", state: "open",
      parts: [{ text: "Which rollout order?", choices: [] }],
    }],
  }
  const qNeed: Need = {
    key: "ask-quest:question:rollout-q", kind: "question", at: NOW - 5_000,
    project: project.id, quest: askingQuest.id, question: "rollout-q",
    title: "Rollout order", body: "Which rollout order?", url: "/#inbox/rollout-q", answers: [],
  }
  const readyQuest: Quest = {
    id: "ready-quest", n: 41, project: project.id, title: "Ready release", goal: "Go live",
    state: "push?", round: 1, at: NOW - 2_000,
  }
  const readyNeed: Need = {
    key: "ready:ready-quest", kind: "ready", at: NOW - 2_000,
    project: project.id, quest: readyQuest.id,
    title: "Ready release", body: "Ready to go live", url: "/#inbox/ready-quest", answers: [],
  }
  const live: ComponentProps<typeof InboxView>["live"] = {
    me, state: "open", wrong: "", project: [project, otherProject],
    quest: [askingQuest, readyQuest], message: [],
  }
  const draftId = questionDraftKey("rollout-q", me.id)
  const before = useLiveStore.getState()
  try {
    const snap = { ...before.snap, ...live, seen: true }
    useLiveStore.setState({ ...snap, snap, projectById: new Map(live.project.map(p => [p.id, p])) })
    setQuestionDraft(draftId, "Ship beta first")
    const markup = renderToStaticMarkup(createElement(InboxView, {
      live, tasks: [], needs: [qNeed, readyNeed], now: NOW, outbox: [],
      answer: () => true, reply: replyToGod,
    }))
    assert.match(markup, /data-question="rollout-q"/, "Question card identity must render")
    assert.match(markup, /Ship beta first/, "Active draft must remain in rendered editor")
    assert.match(markup, /Send answer/, "Answer submission control must remain unchanged")
    assert.doesNotMatch(markup, /data-entry="ready:ready-quest"[\s\S]*?data-inbox-impact/, "Decision cards must not render impact disclosure")
    assert.doesNotMatch(markup, /data-inbox-impact/, "Zero-impact question must omit disclosure")
    assert.equal(getQuestionDraft(draftId), "Ship beta first")
  } finally {
    useLiveStore.setState(before)
    setQuestionDraft(draftId, "")
  }
}

// 8. Static wiring & stylesheet checks for touch targets, wrapping, focus, and answer guard.
{
  const inboxSource = readFileSync(new URL("../../src/web/game/inbox.tsx", import.meta.url), "utf8")
  assert.match(inboxSource, /import\s*\{\s*answerImpact\s*\}\s*from\s*"\.\/inbox-impact\.ts"/, "Inbox must import answerImpact from ./inbox-impact.ts")
  assert.equal((inboxSource.match(/answerImpact\(/g) ?? []).length, 1, "Inbox must derive count and rows from one answerImpact call")
  assert.match(inboxSource, /<InboxImpact\s+quests=\{impact\}\s*\/>/, "Inbox must pass the single impact array to InboxImpact")

  const editorSource = readFileSync(new URL("../../src/web/game/answer-editor.ts", import.meta.url), "utf8")
  assert.match(editorSource, /data-inbox-impact-toggle/, "Answer editor must preserve session when toggling same-card impact")

  const css = readFileSync(new URL("../../src/web/game/inbox.css", import.meta.url), "utf8")
  assert.match(css, /\.ib-impact-toggle\.gk-btn[\s\S]*?min-height:\s*var\(--tap\)/, "Toggle must meet 44px touch target")
  assert.match(css, /\.ib-impact-link[\s\S]*?min-height:\s*var\(--tap\)/, "Impact links must meet 44px touch target")
  assert.match(css, /\.ib-impact-title[\s\S]*?overflow-wrap:\s*anywhere/, "Long quest titles must wrap cleanly")
  assert.match(css, /\.ib-impact-toggle\.gk-btn:focus-visible,[\s\S]*?\.ib-impact-link:focus-visible[\s\S]*?outline:\s*2px solid var\(--gold\)/, "Toggle and links must keep gold focus treatment")
}

console.log("Inbox impact view rendering, disclosure semantics, singular/zero/plural, links and wiring passed")
