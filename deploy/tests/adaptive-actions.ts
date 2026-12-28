/**
 * Focused rendering and eligibility checks for scoped question actions
 * ([data-question-actions]) across ordinary multi-select, multi-part,
 * custom-answer, sensitive/protected, GodQuestionView, and Plan first cards.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PlanReply } from "../../src/plan-draft.ts"
import type { Message, Quest, Question } from "../../src/types.ts"
import { PlanQuestion } from "../../src/web/game/brainstorm-parts.tsx"
import { GodQuestionView, replyToGod } from "../../src/web/game/god-question.tsx"
import {
  QuestionCard,
  SECRET_CHOICES,
  SECRET_NOTICE,
  TRY_AGAIN,
  questionDraftKey,
  setQuestionDraft,
  setQuestionPartDrafts,
  setStoredPicks,
  type QuestionCardProps,
} from "../../src/web/game/question.tsx"

function render(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(node)
}

function count(html: string, pattern: RegExp): number {
  return (html.match(pattern) ?? []).length
}

function makeQuestion(over: Partial<Question> = {}): QuestionCardProps["question"] {
  return {
    id: "q-actions-1",
    state: "open",
    kind: "asked",
    about: "other",
    parts: [{ text: "Pick options", choices: ["Alpha", "Beta", "Gamma"], multi: true }],
    ...over,
  }
}

const quest: Pick<Quest, "id" | "n" | "title" | "project"> = {
  id: "quest-171",
  n: 171,
  title: "Adaptive question actions",
  project: "ichor",
}

// 1. Ordinary single-part multi-select QuestionCard
{
  const html = render(createElement(QuestionCard, {
    question: makeQuestion({ id: "q-act-multi" }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.equal(count(html, /data-question-actions="/g), 1, "multi-select exposes one scoped action region")
  assert.ok(html.includes('data-question-actions="flow"'), "SSR defaults action region to safe in-flow state")
  assert.ok(html.includes('data-question-options=""'), "keeps existing data-question-options root")
  assert.ok(html.includes('<span role="status">0 selected</span>'), "keeps live selection count")
  assert.ok(html.includes('aria-label="Send selected answers"'), "keeps accessible Send control")
  assert.ok(html.includes('class="gask-custom ib-context"'), "keeps custom-answer disclosure")
}

// 2. Pure eligibility helper: tall/short, editing, keyboard, constrained height
{
  // Check the rendered card first so the pre-feature revision fails on missing actions.
  const { MIN_STICKY_OVERFLOW, MIN_STICKY_VIEWPORT, questionActionsMode } =
    await import("../../src/web/game/question-actions.ts")
  const tall = {
    eligible: true,
    writing: false,
    keyboardOpen: false,
    cardHeight: 900,
    viewportHeight: 600,
    actionHeight: 60,
  }
  assert.equal(questionActionsMode(tall), "sticky", "tall eligible question pins actions")
  assert.equal(questionActionsMode({ ...tall, eligible: false }), "flow", "ineligible stays in flow")
  assert.equal(questionActionsMode({ ...tall, writing: true }), "flow", "editing releases sticky")
  assert.equal(questionActionsMode({ ...tall, keyboardOpen: true }), "flow", "open keyboard releases sticky")
  assert.equal(
    questionActionsMode({ ...tall, cardHeight: 600 + MIN_STICKY_OVERFLOW }),
    "flow",
    "short/borderline question stays in flow",
  )
  assert.equal(
    questionActionsMode({ ...tall, cardHeight: 600 + MIN_STICKY_OVERFLOW + 1 }),
    "sticky",
    "question overflowing past threshold pins actions",
  )
  assert.equal(
    questionActionsMode({ ...tall, viewportHeight: MIN_STICKY_VIEWPORT - 1 }),
    "flow",
    "tight viewport keeps actions in flow",
  )
  assert.equal(
    questionActionsMode({ ...tall, actionHeight: 120, viewportHeight: 350 }),
    "flow",
    "viewport smaller than 3x action bar keeps actions in flow",
  )
  assert.equal(
    questionActionsMode({ ...tall, cardHeight: 0 }),
    "flow",
    "unmeasured card stays in flow",
  )
}

// 3. Ordinary single-part single-choice QuestionCard (one-tap)
{
  const html = render(createElement(QuestionCard, {
    question: makeQuestion({
      id: "q-act-single",
      parts: [{ text: "Pick one", choices: ["One", "Two", "Three"] }],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.equal(count(html, /data-question-actions="/g), 0, "one-tap single choice has no sticky multi-action bar")
  assert.ok(html.includes('data-question-options=""'), "keeps existing data-question-options root")
}

// 4. Ordinary multi-part QuestionCard & draft persistence
{
  const qid = "q-act-multipart"
  const key = questionDraftKey(qid, undefined)
  setStoredPicks(key, { 0: ["One"] })
  setQuestionPartDrafts(key, { 1: "Custom note" })
  try {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({
        id: qid,
        parts: [
          { text: "Part one", choices: ["One", "Two"] },
          { text: "Part two", choices: [] },
        ],
      }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.equal(count(html, /data-question-actions="/g), 1, "multi-part exposes exactly one scoped action region")
    assert.ok(html.includes('data-question-actions="flow"'), "editing part text keeps actions in flow")
    assert.ok(html.includes('<span role="status">2 of 2 ready</span>'), "live multipart count reflects picks and drafts")
    assert.ok(html.includes('aria-label="Send all answers"'), "keeps accessible Send all answers control")
  } finally {
    setStoredPicks(key, {})
    setQuestionPartDrafts(key, {})
  }
}

// 5. Custom-answer open draft keeps actions in flow
{
  const qid = "q-act-custom-open"
  const key = questionDraftKey(qid, undefined)
  setQuestionDraft(key, "My custom reply")
  try {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({ id: qid }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.ok(/class="gask-custom ib-context"[^>]*open=""/.test(html), "custom answer opens when draft exists")
    assert.ok(html.includes('data-question-actions="flow"'), "open custom draft keeps actions in flow")
  } finally {
    setQuestionDraft(key, "")
  }
}

// 6. Queued / pending state keeps disabled send inside scoped action region
{
  const html = render(createElement(QuestionCard, {
    question: makeQuestion({ id: "q-act-queued" }),
    quest,
    owner: true,
    connected: true,
    queued: true,
    onAnswer: () => true,
  }))
  assert.equal(count(html, /data-question-actions="/g), 1, "queued multi-select keeps single scoped action region")
  assert.ok(html.includes("Sending your answer"), "queued state announces sending")
  assert.ok(html.includes("disabled"), "queued state disables send control")
}

// 7. Sensitive, secret, unread, approval, guest, answered, and closed cards stay ineligible
{
  for (const about of ["delete", "money", "live"] as const) {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({
        id: `q-act-${about}`,
        about,
        parts: [{ text: "Sensitive action", choices: ["Proceed", "Cancel"], multi: true }],
      }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.equal(count(html, /data-question-actions="/g), 0, `sensitive ${about} must not opt into data-question-actions`)
    assert.ok(html.includes("gask-choices"), `sensitive ${about} retains gask-choices`)
  }

  const secretHtml = render(createElement(QuestionCard, {
    question: makeQuestion({
      id: "q-act-secret",
      about: "keys",
      secret: true,
      parts: [{ text: "Share key?", choices: ["Sure", "No"] }],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.equal(count(secretHtml, /data-question-actions="/g), 0, "secret card has no data-question-actions")
  assert.ok(secretHtml.includes(SECRET_NOTICE.replaceAll("'", "&#x27;")), "secret card keeps notice")
  for (const c of SECRET_CHOICES) assert.ok(secretHtml.includes(c), `secret card keeps choice ${c}`)

  for (const kind of ["unread", "approval"] as const) {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({ id: `q-act-${kind}`, kind, parts: [{ text: "Retry", choices: [TRY_AGAIN] }] }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.equal(count(html, /data-question-actions="/g), 0, `${kind} card has no data-question-actions`)
    assert.ok(html.includes(TRY_AGAIN), `${kind} card keeps Try again`)
  }

  for (const [label, owner, question] of [
    ["guest", false, makeQuestion({ id: "q-act-guest" })],
    ["answered", true, makeQuestion({ id: "q-act-ans", state: "answered", answer: "Alpha", by: "owner" })],
    ["closed", true, makeQuestion({ id: "q-act-cls", state: "closed", why: "Superseded" })],
  ] as const) {
    const html = render(createElement(QuestionCard, {
      question,
      quest,
      owner,
      connected: true,
      onAnswer: () => true,
    }))
    assert.equal(count(html, /data-question-actions="/g), 0, `${label} card has no data-question-actions`)
  }
}

// 8. GodQuestionView keeps exact original answer mapping with multi-select action region
{
  const note: Message = {
    id: "god-act-1",
    project: "map",
    from: "god",
    asks: true,
    at: 1,
    text: "Pick formats",
    answers: ["Markdown (Recommended)", "Plain text"],
    multi: true,
  }
  const html = render(createElement(GodQuestionView, {
    note,
    connected: true,
    projects: [],
    quests: [],
    reply: replyToGod,
  }))
  assert.equal(count(html, /data-question-actions="/g), 1, "ordinary multi GodQuestionView exposes one action region")
  assert.ok(html.includes('aria-label="Send selected answers"'), "GodQuestionView keeps accessible Send control")

  const sent: string[] = []
  const el = GodQuestionView({
    note,
    connected: true,
    projects: [],
    quests: [],
    reply: (_, _orig, _who, text) => {
      sent.push(text)
      return true
    },
  })
  const props = el.props as QuestionCardProps
  assert.equal(props.onAnswer(props.question.id, "Markdown (Recommended), Plain text"), true)
  assert.deepEqual(sent, ["Markdown (Recommended), Plain text"], "GodQuestionView delivers exact original labels")
}

// 9. Plan first PlanQuestion action region & writing safeguards
{
  const baseReply: PlanReply = {
    phase: "research",
    text: "Details",
    question: "Which options?",
    multi: true,
    choices: [
      { label: "Alpha", detail: "First option" },
      { label: "Beta", detail: "Second option" },
      { label: "Gamma", detail: "Third option" },
    ],
  }

  const noneSelected = render(createElement(PlanQuestion, {
    reply: baseReply,
    selected: [],
    disabled: false,
    onPick: () => {},
    onSendSelected: () => {},
    onClearSelected: () => {},
  }))
  assert.equal(count(noneSelected, /data-question-actions="/g), 0, "Plan first hides action bar with no selections")

  const withSelected = render(createElement(PlanQuestion, {
    reply: baseReply,
    selected: ["Alpha", "Gamma"],
    disabled: false,
    onPick: () => {},
    onSendSelected: () => {},
    onClearSelected: () => {},
  }))
  assert.equal(count(withSelected, /data-question-actions="/g), 1, "Plan first exposes one scoped action region")
  assert.ok(withSelected.includes('class="brain-multi-actions" data-question-actions="flow"'), "Plan first marks brain-multi-actions")
  assert.ok(withSelected.includes("Send 2 selected"), "Plan first keeps Send N selected wording")
  assert.ok(withSelected.includes("Clear"), "Plan first keeps Clear action")

  const whileWriting = render(createElement(PlanQuestion, {
    reply: baseReply,
    selected: ["Alpha"],
    disabled: false,
    sendDisabled: true,
    writing: true,
    onPick: () => {},
    onSendSelected: () => {},
    onClearSelected: () => {},
  }))
  assert.ok(whileWriting.includes('data-question-actions="flow"'), "Plan first keeps actions in flow while writing")
  assert.ok(whileWriting.includes("Send or clear your reply before sending selections."), "Plan first keeps writing safeguard notice")

  const singleReply = render(createElement(PlanQuestion, {
    reply: { ...baseReply, multi: false },
    selected: ["Alpha"],
    disabled: false,
    onPick: () => {},
    onSendSelected: () => {},
  }))
  assert.equal(count(singleReply, /data-question-actions="/g), 0, "single-choice Plan first has no multi-action bar")
}

// 10. Shared CSS safety contract
{
  const css = readFileSync("src/web/game/question-actions.css", "utf8")
  assert.match(css, /\[data-question-actions="sticky"\][\s\S]*position:\s*sticky/, "defines sticky positioning only on sticky state")
  assert.match(css, /scroll-margin-bottom:/, "reserves scroll clearance for focused options and fields")
  assert.match(css, /\.gask-custom\[open\]/, "releases sticky when custom answer is open")
  assert.match(css, /:focus/, "releases sticky while a text input has focus")
  assert.match(css, /@media \(max-height:/, "releases sticky on short viewports")
  assert.doesNotMatch(css, /box-shadow|backdrop-filter/, "avoids heavy effects on scrolling rows")
  assert.doesNotMatch(css, /prefers-color-scheme:\s*light/, "stays dark-only")
}

console.log("adaptive-actions: all eligibility, ordinary, multipart, custom, sensitive, GodQuestionView, Plan first, and CSS checks passed.")
