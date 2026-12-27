import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message as MessageDoc, Project, User } from "../../src/types.ts"
import { Message } from "../../src/web/game/chat.tsx"
import { clock } from "../../src/web/ui.tsx"
import { NOW, project } from "../made-up.ts"

const globalOwner: User = { id: "u-owner", name: "Mario", email: "mario@example.com", role: "owner", at: NOW - 10_000_000 }
const projectOwner: User = { id: "u-rafael", name: "Rafael", email: "rafael@example.com", role: "member", at: NOW - 9_000_000 }
const longOwner: User = { id: "u-long", name: "Maximilian Alexander Bartholomew-Montgomery", email: "max@example.com", role: "member", at: NOW - 8_000_000 }
const member: User = { id: "u-elena", name: "Elena", email: "elena@example.com", role: "member", at: NOW - 7_000_000 }
const otherProject: Project = { ...project, id: "river", name: "River" }
const users = [globalOwner, projectOwner, longOwner, member]
const projects = [project, otherProject]

function renderMsg(m: MessageDoc, over: { meId?: string; follows?: boolean; messages?: readonly MessageDoc[] } = {}) {
  return renderToStaticMarkup(createElement(Message, {
    m,
    users,
    projects,
    quests: [],
    media: [],
    meId: over.meId ?? globalOwner.id,
    follows: over.follows ?? false,
    messages: over.messages,
  }))
}

function count(haystack: string, needle: string): number {
  if (!needle) return 0
  return haystack.split(needle).length - 1
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, "")
}

const askMsg: MessageDoc = {
  id: "ask-1",
  project: project.id,
  from: "god",
  asks: true,
  text: "Should we keep the summary layout for Friday?",
  at: NOW - 120_000,
}

// 1. Project Owner answer from another person: one name, one role, one action, one timestamp.
{
  const at = NOW - 90_000
  const m: MessageDoc = {
    id: "ans-po",
    project: project.id,
    from: "you",
    by: projectOwner.id,
    text: "Keep the summary layout.",
    re: { message: askMsg.id, from: "god", text: askMsg.text },
    note: "done",
    became: { kind: "answer" },
    conversationAnswer: { name: "Rafael", role: "project-owner" },
    at,
  }
  const html = renderMsg(m, { meId: globalOwner.id, messages: [askMsg, m] })
  const text = stripTags(html)
  assert.ok(html.includes('data-conversation-answer="project-owner"'), "Expected project-owner marker")
  assert.equal(count(html, "data-conversation-answer="), 1, "Expected exactly one conversation answer marker")
  assert.equal(count(text, "Rafael"), 1, "Name must appear exactly once")
  assert.equal(count(text, "Project Owner"), 1, "Role must appear exactly once")
  assert.equal(count(text, "Answered"), 1, "Action must appear exactly once (no duplicate outcome pill)")
  assert.ok(text.includes("Rafael · Project Owner · Answered"), `Unexpected wording: ${text}`)
  assert.equal(count(html, "<time "), 1, "Expected exactly one <time> element")
  assert.ok(html.toLowerCase().includes(`datetime="${new Date(at).toISOString().toLowerCase()}"`), "Expected ISO datetime on answer timestamp")
  assert.equal(count(text, clock(at)), 1, "Localized timestamp must appear exactly once")
  assert.ok(!html.includes("gchat-msg-meta"), "Must not render an empty outcome row when Answered is already shown")
  assert.ok(html.includes("Keep the summary layout."), "Reply text must remain intact")
}

// 2. Global owner's own answer (mine === true): actual name (not just "You"), Global owner role, single timestamp.
{
  const at = NOW - 60_000
  const m: MessageDoc = {
    id: "ans-go",
    project: project.id,
    from: "you",
    by: globalOwner.id,
    text: "Approved for Friday.",
    note: "done",
    became: { kind: "answer" },
    conversationAnswer: { name: "Mario", role: "global-owner" },
    at,
  }
  const html = renderMsg(m, { meId: globalOwner.id, messages: [askMsg, m] })
  const text = stripTags(html)
  assert.ok(html.includes('data-from="me"'), "Own reply stays on reader's side")
  assert.ok(html.includes('data-conversation-answer="global-owner"'), "Expected global-owner marker")
  assert.equal(count(text, "Mario"), 1, "Own actual name must appear exactly once")
  assert.equal(count(text, "Global owner"), 1, "Global owner role must appear exactly once")
  assert.equal(count(text, "Answered"), 1, "Action must appear exactly once on own answer")
  assert.ok(text.includes("Mario · Global owner · Answered"), `Unexpected wording: ${text}`)
  assert.equal(count(html, "<time "), 1, "Expected exactly one <time> element on own answer")
  assert.equal(count(text, clock(at)), 1, "Localized timestamp must appear exactly once on own answer")
  assert.ok(!html.includes("gchat-msg-author"), "Own answer reuses existing meta row without adding an author row")
  assert.ok(!html.includes("gchat-sign"), "Duplicate Answered outcome pill must be suppressed")
}

// 3. Grouped targeted Member reply (follows === true): still shows name, Member role, Answered and single time.
{
  const at = NOW - 45_000
  const m: MessageDoc = {
    id: "ans-mem-grouped",
    project: project.id,
    from: "you",
    by: member.id,
    text: "Yes, send it to the school office.",
    note: "done",
    became: { kind: "answer" },
    conversationAnswer: { name: "Elena", role: "member" },
    at,
  }
  const html = renderMsg(m, { meId: globalOwner.id, follows: true, messages: [askMsg, m] })
  const text = stripTags(html)
  assert.ok(!html.includes('data-follows="true"'), "Marked grouped reply must reveal its author/answer header")
  assert.ok(html.includes('data-conversation-answer="member"'), "Expected member marker")
  assert.equal(count(text, "Elena"), 1, "Grouped reply name must appear exactly once")
  assert.equal(count(text, "Member"), 1, "Grouped reply role must appear exactly once")
  assert.equal(count(text, "Answered"), 1, "Grouped reply action must appear exactly once")
  assert.ok(text.includes("Elena · Member · Answered"), `Unexpected wording: ${text}`)
  assert.equal(count(html, "<time "), 1, "Expected exactly one <time> element on grouped answer")
  assert.equal(count(text, clock(at)), 1, "Localized timestamp must appear exactly once on grouped answer")
}

// 4. Long project Owner name preserves full name, role, action and time without losing text.
{
  const at = NOW - 30_000
  const m: MessageDoc = {
    id: "ans-long",
    project: project.id,
    from: "you",
    by: longOwner.id,
    text: "We will verify the roster first.",
    conversationAnswer: { name: longOwner.name, role: "project-owner" },
    at,
  }
  const html = renderMsg(m, { meId: globalOwner.id })
  const text = stripTags(html)
  assert.ok(text.includes(`${longOwner.name} · Project Owner · Answered`), "Full long name must be rendered")
  assert.equal(count(text, longOwner.name), 1, "Long name must appear exactly once")
  assert.equal(count(html, "<time "), 1, "Expected exactly one <time> element")
}

// 5. Unmarked messages stay unchanged: no inference from reply quotes, roles, or automation.
{
  const plainReplyWithQuote: MessageDoc = {
    id: "unmarked-quote",
    project: project.id,
    from: "you",
    by: projectOwner.id,
    text: "Following up on that note.",
    re: { message: askMsg.id, from: "god", text: askMsg.text },
    at: NOW - 20_000,
  }
  const htmlQuote = renderMsg(plainReplyWithQuote, { meId: globalOwner.id, messages: [askMsg, plainReplyWithQuote] })
  assert.ok(!htmlQuote.includes("data-conversation-answer"), "Reply quote alone must not infer conversation answer")
  assert.ok(!htmlQuote.includes("Answered"), "Unmarked reply must not show Answered")
  assert.ok(htmlQuote.includes("reply-quote"), "Reply quote itself must be preserved")

  const ownerUnmarked: MessageDoc = {
    id: "unmarked-owner",
    project: project.id,
    from: "you",
    by: globalOwner.id,
    text: "Just checking in.",
    at: NOW - 15_000,
  }
  const htmlOwner = renderMsg(ownerUnmarked, { meId: globalOwner.id })
  assert.ok(!htmlOwner.includes("data-conversation-answer"), "Owner role alone must not infer conversation answer")
  assert.ok(!htmlOwner.includes("Global owner"), "Unmarked owner message must not show Global owner role")
  assert.ok(!/datetime=/i.test(htmlOwner), "Unmarked message markup stays unchanged")

  const godFakeAnswer: MessageDoc = {
    id: "god-fake",
    project: project.id,
    from: "god",
    text: "Automated reply.",
    conversationAnswer: { name: "Rafael", role: "project-owner" },
    at: NOW - 10_000,
  }
  assert.ok(!renderMsg(godFakeAnswer).includes("data-conversation-answer"), "God messages must not receive human attribution")

  const otherGodFake: MessageDoc = {
    id: "other-god-fake",
    project: project.id,
    from: "you",
    by: otherProject.id,
    text: "Cross-God relay.",
    conversationAnswer: { name: "Mario", role: "global-owner" },
    at: NOW - 9_000,
  }
  assert.ok(!renderMsg(otherGodFake).includes("data-conversation-answer"), "Other-God messages must not receive human attribution")

  const habitFake: MessageDoc = {
    id: "habit-fake",
    project: project.id,
    from: "you",
    by: globalOwner.id,
    habit: "daily-check",
    text: "Routine check.",
    conversationAnswer: { name: "Mario", role: "global-owner" },
    at: NOW - 8_000,
  }
  assert.ok(!renderMsg(habitFake).includes("data-conversation-answer"), "Habit/routine messages must not receive human attribution")
  assert.ok(renderMsg(habitFake).includes("Routine"), "Routine tag must be preserved")

  const blankName: MessageDoc = {
    id: "blank-name",
    project: project.id,
    from: "you",
    by: member.id,
    text: "Blank name guard.",
    conversationAnswer: { name: "   ", role: "member" },
    at: NOW - 7_000,
  }
  assert.ok(!renderMsg(blankName).includes("data-conversation-answer"), "Blank attribution name must be ignored")
}

// 6. Citation attributes and long message fold stay preserved on marked answers.
{
  const longText = "We checked every page of the schedule and confirmed all deliveries.\n\n" + "Additional detail. ".repeat(40)
  const m: MessageDoc = {
    id: "ans-fold",
    project: project.id,
    from: "you",
    by: projectOwner.id,
    text: longText,
    conversationAnswer: { name: "Rafael", role: "project-owner" },
    at: NOW - 5_000,
  }
  const html = renderMsg(m, { meId: globalOwner.id })
  assert.ok(html.includes('data-conversation-answer="project-owner"'), "Marked long reply keeps attribution")
  assert.ok(html.includes("gchat-fold-btn"), "Long reply fold button stays preserved")
  assert.ok(html.includes("data-cite"), "Citation attribute stays preserved")
}

console.log("Conversation answer view assertions passed.")
