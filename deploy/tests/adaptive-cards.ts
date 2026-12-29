/**
 * Focused rendering and interaction tests for adaptive QuestionOptions and QuestionCard
 * integration across compact list, local colour preview gallery, pros/cons comparison,
 * legacy choices, recommendations, busy/read-only states, drafts, and protected fallbacks.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Quest, Question } from "../../src/types.ts"
import { inboxWish, script } from "./adaptive-fixtures.ts"
import { normalizeOptions, type QuestionOption } from "../../src/question-options.ts"
import { QuestionOptions } from "../../src/web/game/question-options.tsx"
import {
  QuestionCard,
  SECRET_CHOICES,
  SECRET_NOTICE,
  TRY_AGAIN,
  getQuestionDraft,
  getStoredPicks,
  questionDraftKey,
  setQuestionDraft,
  setStoredPicks,
  type QuestionCardProps,
} from "../../src/web/game/question.tsx"
import { GodQuestionView, replyToGod } from "../../src/web/game/god-question.tsx"

function render(node: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(node)
}

function makeQuestion(over: Partial<Question> = {}): QuestionCardProps["question"] {
  return {
    id: "q-adaptive-1",
    state: "open",
    kind: "asked",
    about: "other",
    parts: [{ text: "Pick a format", choices: ["Markdown", "Plain text", "HTML"] }],
    ...over,
  }
}

const quest: Pick<Quest, "id" | "n" | "title" | "project"> = {
  id: "quest-1",
  n: 140,
  title: "Rich adaptive questions",
  project: "ichor",
}

// 1. Compact list layout via QuestionOptions
{
  const options: QuestionOption[] = [
    { label: "Alpha" },
    { label: "Beta" },
    { label: "Gamma" },
  ]
  const html = render(createElement(QuestionOptions, {
    options,
    multi: false,
    selected: ["Beta"],
    recommended: "Alpha",
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(html.includes('data-question-options=""'), "list renders data-question-options")
  assert.ok(html.includes('data-layout="list"'), "plain choices pick compact list layout")
  assert.ok(html.includes('data-option-btn="Beta"') && html.includes('aria-pressed="true"'), "selected option exposes pressed state")
  assert.ok(html.includes('data-recommended="true"') && html.includes('>Recommended</span>Alpha'), "recommended choice is marked visibly")
  assert.ok(html.includes('data-kind="you"'), "recommended/selected uses primary emphasis")
  for (const opt of options) {
    assert.ok(html.includes(opt.label), `list shows option ${opt.label}`)
  }
}

// 2. Local colour preview gallery layout (and rejects unsafe swatch URLs)
{
  const options = [
    { label: "Amber", preview: "#ffcf84", detail: "Warm highlight" },
    { label: "Crimson", preview: "#a71d3a", detail: "Strong accent" },
    { label: "Mint", preview: "#84edc9", detail: "Calm status" },
  ] satisfies QuestionOption[]
  const html = render(createElement(QuestionOptions, {
    options,
    multi: true,
    selected: ["Amber", "Mint"],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(html.includes('data-layout="gallery"'), "colour preview options pick gallery layout")
  assert.ok(html.includes('data-multi="true"'), "multi-select sets data-multi")
  assert.ok(html.includes('data-swatch="#ffcf84"'), "valid local hex colour renders swatch")
  assert.ok(html.includes("Warm highlight"), "gallery renders option detail")

  const unsafe = [
    { label: "Bad", preview: "url(https://tracker.example/x.png)" },
    { label: "Good", preview: "#123456" },
  ] satisfies QuestionOption[]
  const unsafeHtml = render(createElement(QuestionOptions, {
    options: unsafe,
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(!unsafeHtml.includes("tracker.example"), "non-hex swatch URLs are rejected")
  assert.ok(!unsafeHtml.includes('data-swatch="url('), "unsafe swatch value never reaches data-swatch")
}

// 3. Comparison layout with aligned pros/cons (and stacked phone labels)
{
  const rows = [
    { label: "Fast path", pros: "**Quick setup**", cons: "Less flexible" },
    { label: "Redesign", pros: "Easy to extend", cons: "<em>Takes longer</em>" },
    { label: "Keep current", pros: "Familiar layout", cons: "Leaves debt" },
  ]
  const options = normalizeOptions(rows.toReversed(), rows.map(row => row.label))
  const html = render(createElement(QuestionOptions, {
    options,
    multi: false,
    selected: ["Redesign"],
    recommended: "Fast path",
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(html.includes('data-layout="comparison"'), "pros/cons options pick comparison layout")
  assert.ok(html.includes('data-density="compact"'), "concise pros/cons expose compact density hint")
  assert.ok(html.includes("gqopt-compare-head"), "comparison includes desktop column headers")
  assert.ok(html.includes("gqopt-compare-cells"), "comparison groups pros/cons cells for phone side-by-side layout")
  assert.ok(html.includes('data-kind="pros">Pros</span>'), "comparison includes stacked phone Pros label")
  assert.ok(html.includes('data-kind="cons">Cons</span>'), "comparison includes stacked phone Cons label")
  assert.doesNotMatch(html, /None listed/)
  assert.deepEqual([...html.matchAll(/class="gqopt-compare-items"><p>(.*?)<\/p>/g)].map(m => m[1]), [
    "<strong>Quick setup</strong>", "Less flexible", "Easy to extend", "<em>Takes longer</em>", "Familiar layout", "Leaves debt",
  ])
  assert.deepEqual([...html.matchAll(/data-option-btn="([^"]+)"/g)].map(m => m[1]), [
    "Fast path", "Redesign", "Keep current",
  ], "comparison keeps canonical option order")
}

// 4. QuestionOptions interaction & disabled state guard
{
  const picked: string[] = []
  const options: QuestionOption[] = [{ label: "One" }, { label: "Two" }]
  const listButtons = (tree: ReturnType<typeof QuestionOptions>) => {
    const grid = (tree!.props as { children: { props: { children: Array<{ props: { onClick: () => void; disabled: boolean } }> } } }).children
    return grid.props.children
  }
  const enabledTree = QuestionOptions({
    options,
    multi: false,
    selected: [],
    disabled: false,
    onPick: label => picked.push(label),
  })
  assert.ok(enabledTree, "QuestionOptions returns element tree")
  const buttons = listButtons(enabledTree)
  assert.equal(buttons[0]!.props.disabled, false)
  buttons[0]!.props.onClick()
  assert.deepEqual(picked, ["One"], "onPick delivers plain label once")

  const disabledTree = QuestionOptions({
    options,
    multi: false,
    selected: [],
    disabled: true,
    onPick: label => picked.push(label),
  })
  const disabledButtons = listButtons(disabledTree)
  assert.equal(disabledButtons[1]!.props.disabled, true)
  disabledButtons[1]!.props.onClick()
  assert.deepEqual(picked, ["One"], "disabled QuestionOptions does not invoke onPick")
}

// 4b. Content-aware density hints, reserved check slot, recommendation distinction, and ordering
{
  const compactList = render(createElement(QuestionOptions, {
    options: Array.from({ length: 9 }, (_, i) => ({ label: `Choice ${i + 1}`, detail: `Short ${i + 1}` })),
    multi: false,
    selected: ["Choice 2"],
    recommended: "Choice 1",
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(compactList.includes('data-density="compact"'), "9 concise choices are compact")
  assert.ok(compactList.includes('data-count="9"'), "exposes option count hint for balanced 3x3 grid")
  assert.ok(compactList.includes('data-has-detail="true"'), "exposes detail presence hint")
  assert.equal((compactList.match(/class="gqopt-check"/g) ?? []).length, 9, "reserves check space on every choice before selection")
  assert.equal((compactList.match(/data-checked="true"/g) ?? []).length, 1, "only the selected choice is marked checked")
  assert.ok(/data-option-btn="Choice 1"[^>]*data-recommended="true"/.test(compactList), "recommended choice stays unselected")
  assert.ok(!/data-option-btn="Choice 1"[^>]*data-selected="true"/.test(compactList), "recommended choice is not marked selected")
  assert.deepEqual([...compactList.matchAll(/data-option-btn="([^"]+)"/g)].map(m => m[1]),
    Array.from({ length: 9 }, (_, i) => `Choice ${i + 1}`), "list preserves source order")

  const verboseList = render(createElement(QuestionOptions, {
    options: [
      { label: "Short one", detail: "Brief detail" },
      { label: "Detailed option", detail: "This explanation intentionally contains far more detail than fits comfortably in two narrow phone columns." },
    ],
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(verboseList.includes('data-density="wide"'), "verbose detail switches container hint to wide")

  const longWordList = render(createElement(QuestionOptions, {
    options: [
      { label: "Standard" },
      { label: "Supercalifragilisticexpialidocious" },
    ],
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(longWordList.includes('data-density="wide"'), "long unbreakable word switches container hint to wide")

  const codeList = render(createElement(QuestionOptions, {
    options: [
      { label: "Plain" },
      { label: "With code", detail: "`const x = 1`" },
    ],
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(codeList.includes('data-density="wide"') && codeList.includes('data-has-code="true"'), "code content marks wide and has-code hints")

  const codeCompare = render(createElement(QuestionOptions, {
    options: [
      { label: "Keep", pros: "Uses `gap: 8px`", cons: "More markup" },
      { label: "Split", pros: "Clearer", cons: "Extra wrapper" },
    ],
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(codeCompare.includes('data-layout="comparison"') && codeCompare.includes('data-density="wide"') && codeCompare.includes('data-has-code="true"'),
    "comparison with code stays comparison layout with wide density hint")

  const incompleteFallback = render(createElement(QuestionOptions, {
    options: [
      { label: "First", sample: "<strong>One</strong>" },
      { label: "Second" },
    ],
    multi: false,
    selected: [],
    disabled: false,
    onPick: () => {},
  }))
  assert.ok(incompleteFallback.includes('data-layout="list"'), "incomplete sample metadata still falls back to list")
  assert.ok(!incompleteFallback.includes("gqopt-sample"), "fallback list omits partial sample box")
}

// 5. Ordinary single-part, multi-select, and multi-part QuestionCard integration
{
  const singleHtml = render(createElement(QuestionCard, {
    question: makeQuestion({
      parts: [{ text: "Choose **one** <em>format</em>", choices: ["Option 1", "Option 2", "Option 3", "Option 4", "Option 5", "Option 6", "Option 7", "Option 8", "Option 9"] }],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.ok(singleHtml.includes("Choose <strong>one</strong> <em>format</em>"))
  assert.ok(singleHtml.includes('data-question-options=""'), "ordinary single-part card uses QuestionOptions")
  for (let i = 1; i <= 9; i++) {
    assert.ok(singleHtml.includes(`Option ${i}`), `single-part card renders all 9 choices (missing Option ${i})`)
  }
  assert.ok(singleHtml.includes("textarea"), "ordinary single-part card preserves written alternative")

  const multiHtml = render(createElement(QuestionCard, {
    question: makeQuestion({
      id: "q-multi",
      parts: [{ text: "Pick several", choices: ["A", "B", "C", "D"], multi: true }],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.ok(multiHtml.includes('data-multi="true"'), "multi-select card passes multi=true to QuestionOptions")
  assert.ok(multiHtml.includes("Send selected answers"), "multi-select card preserves single Send control")

  const multipartHtml = render(createElement(QuestionCard, {
    question: makeQuestion({
      id: "q-multipart",
      parts: [
        { text: "**Part one**", choices: ["One", "Two", "Three"] },
        { text: "<i>Part two</i>", choices: ["Red", "Blue", "Green"], multi: true },
      ],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.ok(multipartHtml.includes("<strong>Part one</strong>") && multipartHtml.includes("<em>Part two</em>"))
  assert.equal((multipartHtml.match(/data-question-options=""/g) ?? []).length, 2, "multi-part card uses QuestionOptions for each choice part")
  assert.ok(multipartHtml.includes("0 of 2 ready"), "multi-part card preserves required completion status")
  assert.ok(multipartHtml.includes("Send all answers"), "multi-part card preserves Send all answers button")
}

// 6. Busy (queued) and read-only (guest / archived) states
{
  const busyHtml = render(createElement(QuestionCard, {
    question: makeQuestion({ id: "q-busy" }),
    quest,
    owner: true,
    connected: true,
    queued: true,
    onAnswer: () => true,
  }))
  assert.ok(busyHtml.includes("disabled") && busyHtml.includes("Sending your answer"), "queued question locks choices and announces sending")

  const guestHtml = render(createElement(QuestionCard, {
    question: makeQuestion({ id: "q-guest" }),
    quest,
    owner: false,
    connected: true,
    onAnswer: () => true,
  }))
  assert.ok(!guestHtml.includes('data-question-options=""'), "guest view keeps read-only choice list")
  assert.ok(guestHtml.includes("The owner answers this question."), "guest view shows waiting notice")

  const archivedHtml = render(createElement(QuestionCard, {
    question: makeQuestion({ id: "q-archived" }),
    quest,
    owner: true,
    connected: true,
    archived: true,
    onAnswer: () => true,
  }))
  assert.ok(archivedHtml.includes("This workspace is archived."), "archived view shows archived status")
  assert.ok(archivedHtml.includes("disabled"), "archived view disables adaptive options")
}

// 7. Protected fallback cards remain unchanged
{
  const secretHtml = render(createElement(QuestionCard, {
    question: makeQuestion({
      id: "q-secret",
      about: "keys",
      secret: true,
      parts: [{ text: "Please paste your API key.", choices: ["Sure", "No"] }],
    }),
    quest,
    owner: true,
    connected: true,
    onAnswer: () => true,
  }))
  assert.ok(!secretHtml.includes('data-question-options=""'), "secret card must not use adaptive QuestionOptions")
  assert.ok(secretHtml.includes(SECRET_NOTICE.replaceAll("'", "&#x27;")), "secret card keeps secret notice")
  for (const c of SECRET_CHOICES) assert.ok(secretHtml.includes(c), `secret card keeps choice ${c}`)

  for (const kind of ["unread", "approval"] as const) {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({ id: `q-${kind}`, kind, parts: [{ text: "Needs retry", choices: [TRY_AGAIN] }] }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.ok(!html.includes('data-question-options=""'), `${kind} card must not use adaptive QuestionOptions`)
    assert.ok(html.includes(TRY_AGAIN), `${kind} card keeps Try again action`)
  }

  for (const about of ["delete", "money", "live"] as const) {
    const html = render(createElement(QuestionCard, {
      question: makeQuestion({ id: `q-${about}`, about, parts: [{ text: "Sensitive decision", choices: ["Proceed", "Cancel"] }] }),
      quest,
      owner: true,
      connected: true,
      onAnswer: () => true,
    }))
    assert.ok(!html.includes('data-question-options=""'), `sensitive ${about} card must keep existing buttons`)
    assert.ok(html.includes("gask-choices"), `sensitive ${about} card retains gask-choices layout`)
  }
}

// 8. GodQuestionView preserves exact original label & recommendation mapping
{
  const note: Message = {
    id: "god-msg-1",
    project: "map",
    from: "god",
    asks: true,
    at: 1,
    text: "Which export format?\nRecommended: Export as Markdown",
    answers: ["Export as Markdown (Recommended)", "Export as plain text"],
  }
  const html = render(createElement(GodQuestionView, {
    note,
    connected: true,
    projects: [],
    quests: [],
    reply: replyToGod,
  }))
  assert.ok(html.includes('data-question-options=""'), "ordinary GodQuestionView renders QuestionOptions")
  assert.ok(/data-kind="you"[^>]*><span class="gk-btn-label"><span class="gask-recommended">Recommended<\/span>Export as Markdown</.test(html),
    "GodQuestionView emphasizes the exact recommended choice")

  const sent: string[] = []
  const element = GodQuestionView({
    note,
    connected: true,
    projects: [],
    quests: [],
    reply: (_, original, _who, text) => {
      assert.equal(original, note)
      sent.push(text)
      return true
    },
  })
  const props = element.props as QuestionCardProps
  assert.equal(props.onAnswer(props.question.id, "Export as Markdown"), true)
  assert.deepEqual(sent, ["Export as Markdown (Recommended)"], "GodQuestionView delivers exact original answer label")
}

// The God body override and quest card must render the same inert samples.
{
  const f = script(inboxWish)
  const options = normalizeOptions(f.options, f.labels)
  const note: Message = { id: "gallery", project: "map", from: "god", at: 1, asks: true,
    text: f.god.reply, answers: f.labels, options, multi: true }
  const god = render(createElement(GodQuestionView, {
    note, connected: true, projects: [], quests: [], reply: replyToGod,
  }))
  const card = render(createElement(QuestionCard, {
    question: makeQuestion({ parts: [{ text: f.question, choices: f.labels, options, multi: true }] }),
    quest, connected: true, onAnswer: () => true,
  }))
  for (const html of [god, card]) {
    assert.match(html, /Which <strong>Inbox<\/strong> <em>style<\/em>/)
    assert.doesNotMatch(html, /adaptive-tracker|Fake choice|adaptiveBad/)
    assert.match(html, /data-layout="gallery" data-multi="true"/)
    assert.match(html, /data-density="compact"/)
    assert.match(html, /data-count="9"/)
    assert.match(html, /data-has-sample="true"/)
    assert.equal((html.match(/class="gqopt-check"/g) ?? []).length, 9, "all 9 gallery samples reserve check space")
    assert.deepEqual([...html.matchAll(/data-option-btn="([^"]+)"/g)].map(m => m[1]), f.labels)
    assert.deepEqual([...html.matchAll(/class="gqopt-sample">.*?<strong>(.*?)<\/strong>/g)].map(m => m[1]),
      ["Next decision", "Two waiting", "Queue", "Library", "Book title", "Urgent", "Today", "Waiting", "Keep on top"])
  }
}

// 9. Scoped draft and pick persistence across re-renders
{
  const key = questionDraftKey("q-draft-persist", "alice")
  setQuestionDraft(key, "Keep this note")
  setStoredPicks(key, { 0: ["Beta"] })
  assert.equal(getQuestionDraft(key), "Keep this note", "draft text survives re-read")
  assert.deepEqual(getStoredPicks(key), { 0: ["Beta"] }, "selected picks survive re-read")
  setQuestionDraft(key, "")
  setStoredPicks(key, {})
}

console.log("adaptive-cards: all QuestionOptions, QuestionCard, GodQuestionView, fallback, and draft checks passed.")
