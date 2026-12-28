// Wire data only. This file is also copied into the pre-change checkout.
export const layouts = ["list", "gallery", "comparison"] as const
export const surfaces = ["chat", "inbox", "quest", "plan"] as const
const counts = ["three", "four", "five", "six", "seven", "eight", "nine"]
const colours = ["#224466", "#cc8833", "#448855", "#663388", "#331177", "#aabbcc", "#ee4477", "#441100", "#998811"]
const themes = ["reading names", "colour samples", "reading trade-offs"]
// Try this request in Plan first to compare structure without colours or assets.
export const inboxWish = "Give me nine Inbox layouts with a small formatted example of each. Let me choose several."
const inbox = [
  ["Focus", "<strong>Next decision</strong><br>Choose a title"],
  ["Compact", "**Two waiting** · Title · Cover"],
  ["Split", "<strong>Queue</strong> | <em>Title details</em>"],
  ["By project", "<strong>Library</strong><br>Title · Cover<br><strong>Garden</strong><br>Plant list"],
  ["Cards", "<p><strong>Book title</strong><br>Two titles to compare</p><p>Cover art</p>"],
  ["Priority", "**Urgent** · Book title<br>Later · Cover art"],
  ["Timeline", "<strong>Today</strong> · Title<br>Yesterday · Cover"],
  ["Columns", "<strong>Waiting</strong> | Done<br>Title | Cover"],
  ["Pinned", "**Keep on top** · Cover<br>Other questions · Title"],
] as const
export function wish(index: number) {
  if (index === 10) return inboxWish
  const count = index % 7
  return `Give me ${index % 2 ? count + 3 : counts[count]} options for ${themes[index % 3]} in the ${surfaces[Math.floor(index / 3)]} example.`
}

// Keep the count sweep independent from the nine-layout rendering exercises.
export function pageWish(index: number) {
  if (index === 1 || index === 7) return inboxWish + " Use the " + (index === 1 ? "chat" : "quest") + " example."
  return wish(index)
}

export function script(request: string, tracker = "/adaptive-tracker") {
  const index = Array.from({ length: 12 }, (_, i) => i).find(i => wish(i) === request || pageWish(i) === request)
  if (index === undefined) throw Error("Unexpected request: " + request)
  const layout = layouts[index % 3]!
  const count = index % 7 + 3
  const samples = request.startsWith(inboxWish)
  const labels = samples ? inbox.map(([label]) => label) : Array.from({ length: count }, (_, i) => i === count - 1 ? "Evening reading by the window" : "Reading " + (i + 1))
  const subject = samples ? "Inbox" : "reading"
  const question = `Which **${subject}** <em>style</em> fits example ${index}? <img src="${tracker}" onerror="window.adaptiveBad=1"><button id="forged">Fake choice</button><script>window.adaptiveBad=1</script>`
  const options = labels.map((label, i) => ({
    label, detail: samples ? "Layout " + (i + 1) : "Edition " + (i + 1),
    ...(samples ? { sample: inbox[i]![1] } : layout === "gallery" && { preview: colours[i]! }),
    // An incomplete set with a forbidden resource must fall back to the list.
    ...(index === 9 && i === 0 && { sample: `<img src="${tracker}">` }),
    ...(layout === "comparison" && { pros: "Shows " + (i + 2) + " lines", cons: "Needs " + (i + 2) + " pages" }),
  }))
  const multi = layout === "gallery"
  return {
    index, labels, layout, multi, question, options, subject, samples,
    god: { reply: question + "\nRecommended: " + labels[0], asks: true, answers: labels, options, multi },
    quest: { ask: [{ question, choices: labels, options, multi, recommended: labels[0] }], about: "other" },
    plan: { phase: "ideas", text: samples ? "Compare the Inbox layouts." : "Compare the reading styles.", question, multi,
      choices: options.map((o, i) => ({ ...o, recommended: i === 0 })) },
  }
}

export type BenchmarkOption = {
  label: string
  detail?: string
  preview?: string
  sample?: string
  pros?: string
  cons?: string
}

export type BenchmarkCase = {
  id: string
  title: string
  layout: "list" | "gallery" | "comparison"
  expectedRenderedLayout: "list" | "gallery" | "comparison"
  multi: boolean
  question: string
  recommended?: string
  options: BenchmarkOption[]
  labels: string[]
  expectPhoneMultiCol?: boolean
  expectWide3x3?: boolean
  expectStackedOnPhone?: boolean
  expectSideBySideProsCons?: boolean
  checkCodeWhitespace?: boolean
  checkInertHtml?: boolean
  checkSwatches?: boolean
  baselineRef?: Partial<Record<number, number>>
}

function fromScript(
  id: string,
  title: string,
  index: number,
  tracker: string,
  extra: Partial<BenchmarkCase> = {},
): BenchmarkCase {
  const f = script(pageWish(index), tracker)
  return {
    id,
    title,
    layout: f.layout,
    expectedRenderedLayout: f.layout,
    multi: f.multi,
    question: f.question,
    recommended: f.labels[0],
    options: f.options,
    labels: f.labels,
    ...extra,
  }
}

/** Deterministic benchmark cases shared across before/after revisions. Wire data only. */
export function benchmarkCases(tracker = "/adaptive-tracker"): BenchmarkCase[] {
  const plain9Labels = inbox.map(([label]) => label)
  return [
    fromScript("inbox-samples-9", "Nine formatted Inbox examples", 1, tracker, {
      expectPhoneMultiCol: true,
      expectWide3x3: true,
      checkInertHtml: true,
      baselineRef: { 360: 1109, 390: 691 },
    }),
    fromScript("plain-choices-6", "Six plain choices with short details", 3, tracker, {
      expectPhoneMultiCol: true,
      baselineRef: { 360: 460, 390: 460 },
    }),
    {
      id: "plain-choices-9",
      title: "Nine concise plain choices",
      layout: "list",
      expectedRenderedLayout: "list",
      multi: true,
      question: "Pick **plain** Inbox <em>views</em> to keep.",
      recommended: plain9Labels[0],
      labels: plain9Labels,
      options: plain9Labels.map(label => ({ label })),
      expectPhoneMultiCol: true,
      baselineRef: { 360: 460, 390: 460 },
    },
    fromScript("short-comparisons-8", "Eight short pros/cons comparisons", 5, tracker, {
      multi: true,
      recommended: undefined,
      expectSideBySideProsCons: true,
      baselineRef: { 360: 1514, 390: 1514 },
    }),
    fromScript("choices-3", "Three concise choices", 0, tracker, {
      expectPhoneMultiCol: true,
    }),
    fromScript("choices-4", "Four short comparisons", 8, tracker, {
      expectSideBySideProsCons: true,
    }),
    fromScript("choices-5", "Five short comparisons", 2, tracker, {
      expectSideBySideProsCons: true,
    }),
    fromScript("choices-7", "Seven colour swatches", 4, tracker, {
      expectPhoneMultiCol: true,
      checkSwatches: true,
    }),
    {
      id: "swatches-6",
      title: "Six colour swatches",
      layout: "gallery",
      expectedRenderedLayout: "gallery",
      multi: true,
      question: "Which **accent** <em>swatches</em> fit best?",
      recommended: "Deep sea",
      labels: ["Deep sea", "Ochre", "Moss", "Plum", "Indigo", "Rose"],
      options: [
        { label: "Deep sea", detail: "Calm slate", preview: "#224466" },
        { label: "Ochre", detail: "Warm brass", preview: "#cc8833" },
        { label: "Moss", detail: "Quiet green", preview: "#448855" },
        { label: "Plum", detail: "Rich violet", preview: "#663388" },
        { label: "Indigo", detail: "Night ink", preview: "#331177" },
        { label: "Rose", detail: "Bright alert", preview: "#ee4477" },
      ],
      expectPhoneMultiCol: true,
      checkSwatches: true,
    },
    {
      id: "long-labels",
      title: "Long wrapping labels",
      layout: "list",
      expectedRenderedLayout: "list",
      multi: true,
      question: "Choose which **long-form** <em>workflows</em> should remain visible without truncation.",
      recommended: "Keep the full archived quest history visible beside the active workspace notes",
      labels: [
        "Keep the full archived quest history visible beside the active workspace notes",
        "Group unfinished reading notes by bookshelf with unread counters and timestamps",
        "Preserve draft replies across offline reconnects and rapid tab switches on phones",
        "Show the latest reading journal summary above the remaining discussion topics",
      ],
      options: [
        {
          label: "Keep the full archived quest history visible beside the active workspace notes",
          detail: "Shows every completed quest with full proof links and timestamps without clipping.",
        },
        {
          label: "Group unfinished reading notes by bookshelf with unread counters and timestamps",
          detail: "Keeps urgent workspace prompts grouped together so nothing gets buried.",
        },
        {
          label: "Preserve draft replies across offline reconnects and rapid tab switches on phones",
          detail: "Keeps unfinished text and selected picks together while the reader is offline.",
        },
        {
          label: "Show the latest reading journal summary above the remaining discussion topics",
          detail: "Highlights the exact command output and screenshot path before the next round.",
        },
      ],
      expectStackedOnPhone: true,
    },
    {
      id: "verbose-markdown",
      title: "Verbose Markdown options",
      layout: "gallery",
      expectedRenderedLayout: "gallery",
      multi: false,
      question: "Which **detailed** <em>summary</em> format works best?",
      recommended: "Structured digest",
      labels: ["Structured digest", "Timeline report", "Checklist view"],
      options: [
        {
          label: "Structured digest",
          detail: "Groups findings into **priority**, *risks*, and follow-up actions for careful review.",
          sample: "<p><strong>Morning digest</strong></p><p>Summarises open questions, pending reviews, and completed proofs across every active workspace with clear spacing.</p>",
        },
        {
          label: "Timeline report",
          detail: "Lists every state change in chronological order with exact timestamps and actors.",
          sample: "<p><strong>Chronological log</strong></p><p>Tracks each planning turn, chapter outline, and revision so regressions are easy to trace.</p>",
        },
        {
          label: "Checklist view",
          detail: "Shows pass/fail criteria side by side with remaining chapters and reading notes.",
          sample: "<p><strong>Reading progress</strong></p><p>Lists recent chapters, illustrated side notes, and the next reading group discussion topics.</p>",
        },
      ],
      expectStackedOnPhone: true,
    },
    {
      id: "inert-html",
      title: "Inert HTML and active-content rejection",
      layout: "gallery",
      expectedRenderedLayout: "gallery",
      multi: false,
      question: `Which **card** <em>style</em> reads best? <img src="${tracker}" onerror="window.adaptiveBad=1"><button id="forged">Fake choice</button><script>window.adaptiveBad=1</script>`,
      recommended: "Safe card",
      labels: ["Safe card", "Clean split", "Quiet list", "Compact row"],
      options: [
        { label: "Safe card", detail: "Inert tags only", sample: "<strong>Header</strong><br><em>Subheading</em>" },
        { label: "Clean split", detail: "Two lines", sample: "<p><strong>Left</strong> | Right</p>" },
        { label: "Quiet list", detail: "Simple items", sample: "<ul><li>First item</li><li>Second item</li></ul>" },
        { label: "Compact row", detail: "Inline emphasis", sample: "<strong>Now</strong> · <em>Ready</em>" },
      ],
      expectPhoneMultiCol: true,
      checkInertHtml: true,
    },
    {
      id: "code-whitespace",
      title: "Code-heavy whitespace preservation",
      layout: "gallery",
      expectedRenderedLayout: "gallery",
      multi: false,
      question: "Which **code** <em>snippet</em> preserves indentation best?",
      recommended: "Guard clause",
      labels: ["Guard clause", "Pipeline", "Table map"],
      options: [
        {
          label: "Guard clause",
          detail: "Early return with two-space indent",
          sample: "<pre><code>if (!ready) {\n  return null\n}\n  return run(next)</code></pre>",
        },
        {
          label: "Pipeline",
          detail: "Chained helper steps",
          sample: "<pre><code>const out = items\n  .filter(Boolean)\n    .map(format)</code></pre>",
        },
        {
          label: "Table map",
          detail: "Aligned table entries",
          sample: "<pre><code>const modes = {\n  phone:   2,\n  desktop: 3,\n}</code></pre>",
        },
      ],
      expectStackedOnPhone: true,
      checkCodeWhitespace: true,
    },
    {
      id: "partial-metadata",
      title: "Incomplete metadata fallback to list",
      layout: "list",
      expectedRenderedLayout: "list",
      multi: false,
      question: "Which **chapter** <em>name</em> fits best?",
      recommended: "Alpha",
      labels: ["Alpha", "Beta", "Gamma", "Delta"],
      options: [
        { label: "Alpha", detail: "Only option with sample", sample: "<strong>Sample A</strong>" },
        { label: "Beta", detail: "Only option with preview", preview: "#224466" },
        { label: "Gamma", detail: "Only pros without cons", pros: "Fast" },
        { label: "Delta", detail: "Plain option" },
      ],
    },
    {
      id: "recommendations-multi",
      title: "Recommendation vs selection distinction",
      layout: "list",
      expectedRenderedLayout: "list",
      multi: true,
      question: "Check **recommendation** versus <em>selection</em> clarity.",
      recommended: "Balanced",
      labels: ["Balanced", "Dense", "Spacious", "Minimal", "Classic"],
      options: [
        { label: "Balanced", detail: "Default density" },
        { label: "Dense", detail: "More rows visible" },
        { label: "Spacious", detail: "Extra breathing room" },
        { label: "Minimal", detail: "Labels only" },
        { label: "Classic", detail: "Familiar rhythm" },
      ],
      expectPhoneMultiCol: true,
    },
  ]
}

/** Stable fingerprint of fixture identity (labels, options, questions) for before/after parity. */
export function fixtureFingerprint(cases: readonly BenchmarkCase[]): string {
  const canonical = cases.map(c => ({
    id: c.id,
    question: c.question.replace(/http:\/\/127\.0\.0\.1:\d+\/adaptive-tracker/g, "/adaptive-tracker"),
    layout: c.layout,
    expectedRenderedLayout: c.expectedRenderedLayout,
    multi: c.multi,
    recommended: c.recommended ?? null,
    labels: c.labels,
    options: c.options,
  }))
  const raw = JSON.stringify(canonical)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0
  }
  return `${cases.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`
}
