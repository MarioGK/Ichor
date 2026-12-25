/**
 * Tests for rich chat blocks (src/blocks.ts, src/web/markdown.tsx, src/web/blocks.tsx, src/web/game/menu.tsx, src/push.ts):
 * - Pure parsing of all five forms ([quest N], [pictures N], [logo], Markdown tables, bar/line charts)
 * - Malformed forms fall back to plain text or code blocks, never errors or empty boxes
 * - Table caps (<= 12 cols, <= 100 rows), alignment, escaped pipes, inline code pipes
 * - Chart caps (1..24 points), negative/decimal numbers, optional units, unreadable numbers rejected
 * - HTML/XSS safety in cells, headers, chart titles, chart labels and units
 * - plain() short words, rail snippets, push notification body and isAsk() when a drawing is last
 * - Static markup rendering of all five forms, duplicate QuestCard suppression, person-vs-God rules, and guest limits
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  FORMS,
  MAX_CHART_POINTS,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  formatValue,
  lastTextEndsWithQuestion,
  parseBlocks,
  plain,
} from "../../src/blocks.ts"
import type { Message, Project, Quest, Room } from "../../src/types.ts"
import { MessageBlocks } from "../../src/web/blocks.tsx"
import { Markdown } from "../../src/web/markdown.tsx"
import { snippet } from "../../src/web/game/menu.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 1. Module purity and form registry
{
  const src = readFileSync(join(import.meta.dir, "../../src/blocks.ts"), "utf8")
  need(!/from\s+["'][^"']*\/web\//.test(src) && !/from\s+["']react["']/.test(src), "src/blocks.ts must not import from the page or React.")
  need(FORMS.join(",") === "quest,pictures,logo,table,chart", `Unexpected FORMS list: ${FORMS.join(",")}`)
}

// 2. Pure parsing of every form
{
  const text = [
    "Overview:",
    "[logo]",
    "[quest 12]",
    "[pictures 12]",
    "",
    "| Metric | Left | Center | Right |",
    "| --- | :--- | :---: | ---: |",
    "| Latency | ok | **12 ms** | `4.5` |",
    "| Pipe \\| test | `a|b` | mid | -2 |",
    "",
    "```chart",
    "bar Response time",
    "Home: 120 ms",
    "Search: -3.5%",
    "Board: 0",
    "10:30: 42.25 req/s",
    "```",
    "",
    "```chart",
    "line Daily quests",
    "Mon: 1",
    "Tue: 4.5",
    "Wed: -2.25 °C",
    "```",
  ].join("\n")

  const blocks = parseBlocks(text, { brackets: true })
  need(blocks.map(b => b.kind).join(",") === "text,logo,quest,pictures,table,chart,chart", `Unexpected block sequence: ${blocks.map(b => b.kind).join(",")}`)

  const q = blocks[2]!
  need(q.kind === "quest" && q.n === 12, "Failed to parse [quest 12].")
  const pic = blocks[3]!
  need(pic.kind === "pictures" && pic.n === 12, "Failed to parse [pictures 12].")

  const tbl = blocks[4]!
  need(tbl.kind === "table", "Expected table block.")
  need(tbl.headers.join("|") === "Metric|Left|Center|Right", `Bad table headers: ${tbl.headers.join("|")}`)
  need(tbl.align.join(",") === "left,left,center,right", `Bad table alignments: ${tbl.align.join(",")}`)
  need(tbl.rows.length === 2, `Expected 2 rows, got ${tbl.rows.length}`)
  need(tbl.rows[1]![0] === "Pipe | test" && tbl.rows[1]![1] === "`a|b`", `Escaped/code pipes broken: ${JSON.stringify(tbl.rows[1])}`)

  const bar = blocks[5]!
  need(bar.kind === "chart" && bar.chart === "bar" && bar.title === "Response time" && bar.points.length === 4, "Failed to parse bar chart.")
  need(bar.points[0]!.value === 120 && bar.points[0]!.unit === "ms", "Bad bar point 0.")
  need(bar.points[1]!.value === -3.5 && bar.points[1]!.unit === "%", "Bad negative decimal percent point.")
  need(bar.points[2]!.value === 0 && bar.points[2]!.unit === "", "Bad zero point.")
  need(bar.points[3]!.label === "10:30" && bar.points[3]!.value === 42.25 && bar.points[3]!.unit === "req/s", "Label with colon failed.")

  const line = blocks[6]!
  need(line.kind === "chart" && line.chart === "line" && line.title === "Daily quests" && line.points.length === 3, "Failed to parse line chart.")
  need(line.points[2]!.value === -2.25 && line.points[2]!.unit === "°C", "Bad line point 2.")

  // With brackets disabled (person message), bracket forms stay plain text while tables and charts parse.
  const personBlocks = parseBlocks(text, { brackets: false })
  need(!personBlocks.some(b => b.kind === "quest" || b.kind === "pictures" || b.kind === "logo"), "Bracket forms must not parse when brackets=false.")
  need(personBlocks.some(b => b.kind === "table") && personBlocks.filter(b => b.kind === "chart").length === 2, "Tables and charts must parse when brackets=false.")
}

// 3. Limits: table max 12 cols & 100 rows; chart 1..24 points
{
  const cols = Array.from({ length: 16 }, (_, i) => `C${i + 1}`)
  const sep = cols.map(() => "---")
  const rows = Array.from({ length: 120 }, (_, r) => cols.map((_, c) => `r${r + 1}c${c + 1}`).join(" | "))
  const bigTable = [cols.join(" | "), sep.join(" | "), ...rows].join("\n")
  const [tb] = parseBlocks(bigTable)
  need(tb && tb.kind === "table", "Big table failed to parse.")
  need(tb.headers.length === MAX_TABLE_COLS && tb.align.length === MAX_TABLE_COLS, `Expected ${MAX_TABLE_COLS} cols, got ${tb.headers.length}`)
  need(tb.rows.length === MAX_TABLE_ROWS && tb.rows[0]!.length === MAX_TABLE_COLS, `Expected ${MAX_TABLE_ROWS}x${MAX_TABLE_COLS}, got ${tb.rows.length}x${tb.rows[0]!.length}`)
  need(tb.totalCols === 16 && tb.totalRows === 120, "Total table dimensions not tracked.")

  const pts24 = Array.from({ length: MAX_CHART_POINTS }, (_, i) => `P${i + 1}: ${i - 10}`).join("\n")
  const [c24] = parseBlocks(`\`\`\`chart\nbar Twenty four\n${pts24}\n\`\`\``)
  need(c24?.kind === "chart" && c24.points.length === 24, "24-point chart should be valid.")

  const pts25 = Array.from({ length: 25 }, (_, i) => `P${i + 1}: ${i}`).join("\n")
  const [c25] = parseBlocks(`\`\`\`chart\nbar Too many\n${pts25}\n\`\`\``)
  need(c25?.kind === "code", "25-point chart must fall back to code block.")

  const [c1] = parseBlocks("```chart\nline Single\nOnly: 7.5 ms\n```")
  need(c1?.kind === "chart" && c1.points.length === 1, "1-point chart should be valid.")
}

// 4. Malformed forms stay plain text or code blocks
{
  const malformedTexts = [
    "Inline [quest 12] in sentence",
    "Inline [pictures 12] and [logo] here",
    "[quest 0]",
    "[quest -5]",
    "[quest abc]",
    "[pictures]",
    "[logo extra]",
    "| A | B |\n| --- | --- |", // unfinished table (no body rows)
    "| A | B |\n| --- |\n| 1 | 2 |", // mismatched separator count
    "| A | B |\n| not | sep |\n| 1 | 2 |", // bad separator
    "| Just one line |",
  ]
  for (const sample of malformedTexts) {
    const bs = parseBlocks(sample, { brackets: true })
    need(bs.length === 1 && bs[0]!.kind === "text", `Malformed text should stay plain text: ${JSON.stringify(sample)} -> ${JSON.stringify(bs)}`)
  }

  const malformedCharts = [
    "```chart\npie Bad kind\nA: 1\n```",
    "```chart\nbar\nA: 1\n```",
    "```chart\nbar Empty\n```",
    "```chart\nbar Bad num\nA: nope\n```",
    "```chart\nbar Double dot\nA: 12.3.4\n```",
    "```chart\nbar Two nums\nA: 12 34\n```",
    "```chart\nbar NaN\nA: NaN\n```",
    "```chart\nbar Missing colon\nA 12\n```",
    "```chart\nbar Empty label\n: 12\n```",
    "```chart\nbar Unclosed\nA: 12",
  ]
  for (const sample of malformedCharts) {
    const bs = parseBlocks(sample, { brackets: true })
    need(bs.length === 1 && bs[0]!.kind === "code", `Malformed chart should become code block: ${JSON.stringify(sample)} -> ${JSON.stringify(bs)}`)
  }

  // Forms inside fenced code blocks must stay code, never parsed.
  const fenced = "```\n[quest 12]\n[logo]\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```"
  const [cb] = parseBlocks(fenced, { brackets: true })
  need(cb?.kind === "code", "Bracket forms and tables inside code fences must remain code.")
}

// 5. plain() and lastTextEndsWithQuestion()
{
  const titles: Record<number, string> = { 12: "Faster search" }
  const qLookup = (n: number) => titles[n]

  need(plain("[quest 12]", { questTitle: qLookup }) === "Quest 12: Faster search", "plain([quest 12]) mismatch.")
  need(plain("[quest 99]", { questTitle: qLookup }) === "Quest 99", "plain([quest 99]) unknown mismatch.")
  need(plain("[pictures 12]", { questTitle: qLookup }) === "Pictures of quest 12", "plain([pictures 12]) mismatch.")
  need(plain("[logo]", { workspace: "Ichor" }) === "Ichor", "plain([logo]) with workspace mismatch.")
  need(plain("[logo]") === "Logo", "plain([logo]) default mismatch.")
  need(plain("| A | B |\n| --- | --- |\n| 1 | 2 |") === "Table", "plain(table) mismatch.")
  need(plain("```chart\nbar Build speed\nMon: 12 s\n```") === "Build speed", "plain(chart) mismatch.")

  const combined = "Status update:\n\n[quest 12]\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```chart\nline Latency\nMon: 10 ms\n```"
  const p = plain(combined, { questTitle: qLookup })
  need(p === "Status update: Quest 12: Faster search Table Latency", `Combined plain() mismatch: ${p}`)
  need(!p.includes("[") && !p.includes("|") && !p.includes("```"), `plain() leaked raw markup: ${p}`)

  // Guest / missing lookup must never reveal a private title.
  need(plain("[quest 12]") === "Quest 12", "plain() without questTitle must not include title.")

  // Person message does not interpret bracket forms.
  need(plain("[quest 12]", { brackets: false, questTitle: qLookup }) === "[quest 12]", "brackets=false should keep literal brackets.")

  // lastTextEndsWithQuestion() keeps isAsk() accurate when a drawing is last.
  need(lastTextEndsWithQuestion("Should we ship this?\n\n[quest 12]") === true, "Question before [quest 12] must count as ask.")
  need(lastTextEndsWithQuestion("Pick one?\n\n| A | B |\n| --- | --- |\n| 1 | 2 |") === true, "Question before table must count as ask.")
  need(lastTextEndsWithQuestion("Does this look right?\n\n```chart\nbar T\nA: 1\n```\n[pictures 12]\n[logo]") === true, "Question before trailing drawings must count as ask.")
  need(lastTextEndsWithQuestion("Question?\n\n[quest 12]\n\nNever mind, done.") === false, "Non-question text after drawing must not count as ask.")
  need(lastTextEndsWithQuestion("[quest 12]") === false, "Only a drawing must not count as ask.")
  need(lastTextEndsWithQuestion("All good.\n\n| Q | A |\n| --- | --- |\n| Ready? | Yes |") === false, "Question mark inside table must not make statement an ask.")
  need(lastTextEndsWithQuestion("What is this?\n\n```js\nfoo()\n```") === false, "Code block at end is not a drawing.")

  // formatValue edge cases
  need(formatValue(-0, "ms") === "0 ms" && formatValue(98.5, "%") === "98.5%" && formatValue(-3.25, "°C") === "-3.25°C", "formatValue formatting mismatch.")
}

// 6. Static markup rendering (SSR): all 5 forms, malformed, HTML escaping, dedup, person-vs-God, guest limits
{
  const project: Project = {
    id: "p1",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "claude/opus:high", leader: "claude/opus:high", party: "claude/sonnet:medium", judge: "claude/opus:high", helper: "claude/haiku:low" },
  }
  const room: Room = { id: "r1", name: "Hall", owner: "owner", members: ["owner", "g1"], gods: ["p1"], at: 1000 }
  const q12: Quest = {
    id: "q12",
    n: 12,
    project: "p1",
    title: "Visual chat blocks",
    goal: "Draw visual forms",
    state: "delivered",
    built: "Tables, charts, cards, pictures and logo.",
    round: 1,
    at: 1000,
    ended: 5000,
    shots: [
      { id: "shot-1", what: "Desktop dark view of all forms", by: "builder", n: 2 },
      { id: "shot-2", what: "Phone 360px light view", by: "judge" },
    ],
  }
  const qRoom: Quest = {
    id: "q15",
    n: 15,
    project: "p1",
    room: "r1",
    title: "Shared room feature",
    goal: "",
    state: "working",
    round: 0,
    at: 2000,
  }
  const qNoShots: Quest = {
    id: "q16",
    n: 16,
    project: "p1",
    title: "Quest without pictures",
    goal: "",
    state: "posted",
    round: 0,
    at: 3000,
  }

  // 6a. All 5 forms in a God message (owner view, q12 not yet in stream)
  const godAll = [
    "[logo]",
    "Here is the summary:",
    "[quest 12]",
    "[quest 12]", // second occurrence in same message -> compact link line, never a second full card
    "[pictures 12]",
    "",
    "| Item | Align | Score |",
    "| :--- | :---: | ---: |",
    "| Alpha | ok | 98 |",
    "| Beta | mid | -4.5 |",
    "",
    "```chart",
    "bar Quest times",
    "Plan: 3.5 min",
    "Build: 12 min",
    "Delta: -1.5 min",
    "```",
    "",
    "```chart",
    "line Weekly trend",
    "W1: 4",
    "W2: 7.5",
    "W3: 6",
    "```",
  ].join("\n")

  const htmlAll = renderToStaticMarkup(createElement(MessageBlocks, {
    text: godAll,
    allowBrackets: true,
    projectId: "p1",
    projects: [project],
    quests: [q12, qRoom, qNoShots],
  }))

  // Logo via Tile (<svg class="sigil">)
  need(htmlAll.includes('class="md-logo"') && htmlAll.includes('class="sigil"'), "Missing [logo] Tile rendering.")
  // Exactly ONE full QuestCard for q12, plus ONE compact link line for the second [quest 12]
  const fullCards = htmlAll.match(/<div class="md-quest-card">/g)?.length ?? 0
  const compactRefs = htmlAll.match(/class="md-quest-ref"/g)?.length ?? 0
  need(fullCards === 1, `Expected 1 full QuestCard, got ${fullCards}`)
  need(compactRefs === 1, `Expected 1 compact link line for duplicate [quest 12], got ${compactRefs}`)
  need(htmlAll.includes('href="#w/p1/quest/q12"'), "Quest link href missing.")
  // Pictures with alt text
  need(htmlAll.includes('class="md-pictures"') && htmlAll.includes('src="/media/shot-1"') && htmlAll.includes('alt="Desktop dark view of all forms"'), "Missing [pictures 12] thumbnail or alt text.")
  need(htmlAll.includes('src="/media/shot-2"') && htmlAll.includes('alt="Phone 360px light view"'), "Missing second shot.")
  // Table with alignment
  need(htmlAll.includes('class="md-table-wrap"') && htmlAll.includes('<table class="md-table">'), "Missing table markup.")
  need(htmlAll.includes('data-align="center"') && htmlAll.includes('data-align="right"'), "Missing table alignment attributes.")
  // Bar and line charts as inline SVG with screen reader equivalents
  const svgs = htmlAll.match(/class="md-chart-svg"/g)?.length ?? 0
  need(svgs === 2, `Expected 2 inline chart SVGs, got ${svgs}`)
  need(htmlAll.includes("Bar chart: Quest times. Plan: 3.5 min, Build: 12 min, Delta: -1.5 min."), "Bar chart screen reader text missing.")
  need(htmlAll.includes("Line chart: Weekly trend. W1: 4, W2: 7.5, W3: 6."), "Line chart screen reader text missing.")
  need(htmlAll.includes("md-chart-bar-neg"), "Negative bar styling class missing.")

  // 6b. When quest already has its card in the stream (compactQuests includes q12), [quest 12] draws only compact link line
  const htmlCompact = renderToStaticMarkup(createElement(MessageBlocks, {
    text: "[quest 12]",
    allowBrackets: true,
    projectId: "p1",
    projects: [project],
    quests: [q12],
    compactQuests: ["q12"],
  }))
  need(!htmlCompact.includes('class="md-quest-card"'), "Must not render full QuestCard when quest is already in stream.")
  need(htmlCompact.includes('class="md-quest-ref"') && htmlCompact.includes("Visual chat blocks"), "Compact quest link line missing.")

  // 6c. Person message: tables and charts draw, bracket forms stay plain text
  const personHtml = renderToStaticMarkup(createElement(MessageBlocks, {
    text: "[quest 12]\n[pictures 12]\n[logo]\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```chart\nbar My numbers\nX: 5\n```",
    allowBrackets: false,
    projectId: "p1",
    projects: [project],
    quests: [q12],
  }))
  need(!personHtml.includes('class="md-quest-card"') && !personHtml.includes('class="md-pictures"') && !personHtml.includes('class="md-logo"'), "Person message must not draw bracket forms.")
  need(personHtml.includes("[quest 12]") && personHtml.includes("[pictures 12]") && personHtml.includes("[logo]"), "Person message bracket forms must remain plain text.")
  need(personHtml.includes('<table class="md-table">') && personHtml.includes('class="md-chart-svg"'), "Person message must still draw tables and charts.")

  // 6d. Guest in room: only sees quests in their live documents, never shots, never private quest title
  const guestHtml = renderToStaticMarkup(createElement(MessageBlocks, {
    text: "[quest 12]\n[pictures 12]\n[quest 15]\n[pictures 15]",
    allowBrackets: true,
    projectId: "p1",
    projects: [project],
    quests: [qRoom], // Guest only has qRoom (no q12, and qRoom has no shots)
    room,
    guest: true,
  }))
  need(guestHtml.includes("<p>[quest 12]</p>") && !guestHtml.includes("Visual chat blocks"), "Guest saw private quest or its title.")
  need(guestHtml.includes("<p>[pictures 12]</p>") && guestHtml.includes("<p>[pictures 15]</p>"), "Guest must see [pictures N] as plain text when shots are absent.")
  need(guestHtml.includes('data-guest="true"') && guestHtml.includes("Shared room feature"), "Guest room quest card should render in guest mode.")
  need(!/>(?:Go|Start|Go live|Stop|Pause|Change something)</.test(guestHtml), "Guest quest card must offer no commands.")

  // 6e. Malformed & missing quest/shots render as plain text or code blocks, never errors or empty boxes
  const badHtml = renderToStaticMarkup(createElement(MessageBlocks, {
    text: [
      "[quest 999]",
      "[pictures 16]",
      "| Only | Header |",
      "| --- | --- |",
      "",
      "```chart",
      "bar Broken",
      "A: not-a-number",
      "```",
    ].join("\n"),
    allowBrackets: true,
    projectId: "p1",
    projects: [project],
    quests: [qNoShots],
  }))
  need(badHtml.includes("<p>[quest 999]</p>"), "Missing quest should render as plain text.")
  need(badHtml.includes("<p>[pictures 16]</p>"), "Quest with no shots should render as plain text, not an empty box.")
  need(!badHtml.includes("<table") && badHtml.includes("| Only | Header |"), "Unfinished table should stay plain text.")
  need(!badHtml.includes('class="md-chart"') && badHtml.includes("<pre") && badHtml.includes("A: not-a-number"), "Malformed chart should render as code block.")

  // 6f. HTML / XSS in table headers, cells, chart title, chart labels and units must be escaped, never HTML
  const xss = [
    "| <script>alert(1)</script> | <img src=x onerror=alert(2)> |",
    "| --- | --- |",
    "| <svg onload=alert(3)> | <b>bold?</b> |",
    "",
    "```chart",
    "bar <script>evil()</script>",
    "<img src=x>: 10 <b>ms</b>",
    "```",
  ].join("\n")
  const xssHtml = renderToStaticMarkup(createElement(Markdown, { text: xss }))
  need(!xssHtml.includes("<script>") && !xssHtml.includes("<img ") && !xssHtml.includes("<svg onload") && !xssHtml.includes("<b>bold?</b>") && !xssHtml.includes("<b>ms</b>"), `Raw HTML leaked into markup: ${xssHtml}`)
  need(xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && xssHtml.includes("&lt;script&gt;evil()&lt;/script&gt;") && xssHtml.includes("&lt;svg onload=alert(3)&gt;"), "Escaped HTML text missing.")

  // 6f2. Inline code with multi-backtick spans and unmatched triple backticks never flips later inline code marks
  const tickHtml = renderToStaticMarkup(createElement(Markdown, {
    text: "- Use `` ```chart `` or ```chart with `bar Title` or `line Title`, followed by `label: number` lines.",
  }))
  need(tickHtml.includes("<code>```chart</code>") && tickHtml.includes("<code>bar Title</code>")
    && tickHtml.includes("<code>line Title</code>") && tickHtml.includes("<code>label: number</code>"),
    `Inline backtick spans rendered wrong: ${tickHtml}`)
  need(!tickHtml.includes("<code> or </code>") && !tickHtml.includes("<code>, followed by </code>"),
    `Inline backticks flipped code tags: ${tickHtml}`)

  // 6g. Rail snippet uses plain() and never leaks raw brackets or pipes
  const railMsg: Message = {
    id: "m1",
    project: "p1",
    from: "god",
    text: "[quest 12]\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```chart\nbar Latency\nA: 5 ms\n```",
    at: 4000,
  }
  const railText = snippet(railMsg, { quest: [q12], project: [project] })
  need(railText === "Quest 12: Visual chat blocks Table Latency", `Unexpected rail snippet: ${railText}`)
  need(!railText.includes("[") && !railText.includes("|"), "Rail snippet leaked raw brackets or pipes.")

  // Guest rail snippet (q12 absent from guest live.quest) must not reveal title
  const guestRailText = snippet(railMsg, { quest: [qRoom], project: [project] })
  need(guestRailText === "Quest 12 Table Latency", `Guest rail snippet leaked title: ${guestRailText}`)
}

// 7. Push integration: lastTextEndsWithQuestion() with trailing drawings and notification payload body uses plain() without leaking guest titles
{
  const { save } = await import("../../src/store.ts")
  const auth = await import("../../src/auth.ts")
  const push = await import("../../src/push.ts")

  const models = { god: "claude/opus:high", leader: "claude/opus:high", party: "claude/sonnet:medium", judge: "claude/opus:high", helper: "claude/haiku:low" }
  save("project", { id: "p-push", name: "Alpha", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "alone", models })
  save("room", { id: "r-push", name: "Hall", owner: "owner", members: ["owner", "g-push"], gods: ["p-push"], at: Date.now() })
  save("user", { id: "owner", name: "Owner", email: "owner@example.test", role: "owner", at: Date.now() })
  save("user", { id: "g-push", name: "Guest", email: "g@example.test", role: "guest", at: Date.now() })
  save("quest", { id: "q-priv", n: 7, project: "p-push", title: "Secret Owner Plan", goal: "Private", state: "working", round: 1, at: Date.now() })
  save("quest", { id: "q-pub", n: 8, project: "p-push", room: "r-push", title: "Public Room Task", goal: "Shared", state: "working", round: 1, at: Date.now() })

  need(lastTextEndsWithQuestion("Shall we continue?\n\n[quest 7]", true) === true, "lastTextEndsWithQuestion failed with trailing [quest 7].")
  need(lastTextEndsWithQuestion("Looks good?\n\n```chart\nbar Times\nA: 10 s\n```", true) === true, "lastTextEndsWithQuestion failed with trailing chart.")
  need(lastTextEndsWithQuestion("Done.\n\n[quest 7]", true) === false, "lastTextEndsWithQuestion wrongly returned true for statement + drawing.")

  let clock = Date.UTC(2026, 5, 1, 12, 0, 0)
  await push.start(false, () => clock)
  const makeSession = (user: string, email: string, via: string) => {
    const hash = auth.sha(`tok-${user}-${Math.random()}`)
    auth.db.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [hash, user, email, via, Date.now() + 86_400_000])
    return auth.live(hash)!
  }
  const key = readFileSync(`${process.env.ICHOR_HOME}/key`, "utf8").trim()
  const ownerMe = makeSession("owner", "", `key:${auth.sha(key).slice(0, 16)}`)
  const guestMe = makeSession("g-push", "g@example.test", "ts")

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const pub = Buffer.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))).toString("base64url")
  const authKey = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")
  await push.subscribe(ownerMe, { endpoint: "https://fcm.googleapis.com/fcm/send/owner-blocks", p256dh: pub, auth: authKey, tz: "UTC", v: 2, prefs: { quiet: false } }, clock)
  await push.subscribe(guestMe, { endpoint: "https://fcm.googleapis.com/fcm/send/guest-blocks", p256dh: pub, auth: authKey, tz: "UTC", v: 2, prefs: { quiet: false } }, clock)

  save("message", { id: "m-owner-turn", project: "p-push", room: "r-push", from: "you", by: "owner", text: "What next?", at: clock - 1_000 })
  save("message", {
    id: "m-ask-blocks",
    project: "p-push",
    room: "r-push",
    from: "god",
    asks: true,
    text: "@Guest Which path should we take?\n\n[quest 7]\n[quest 8]\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```chart\nbar Cost\nFast: 10 USD\n```",
    at: clock,
  })

  const sent: { endpoint: string; payload: { title: string; body: string } }[] = []
  const rec = async (sub: { endpoint: string }, body: string | Uint8Array) => {
    const text = typeof body === "string" ? body : new TextDecoder().decode(body)
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(text) })
    return 201
  }
  await push.flushOnce(clock, rec)
  await push.flushOnce(clock + push.WAIT_MS, rec)
  push.stop()

  const ownerSent = sent.find(s => s.endpoint.endsWith("owner-blocks"))
  const guestSent = sent.find(s => s.endpoint.endsWith("guest-blocks"))
  need(ownerSent && guestSent, `Expected both owner and guest push payloads, got ${sent.length}.`)
  need(ownerSent.payload.body.includes("Quest 7: Secret Owner Plan") && ownerSent.payload.body.includes("Quest 8: Public Room Task")
    && ownerSent.payload.body.includes("Table") && ownerSent.payload.body.includes("Cost"),
    `Owner push body unexpected: ${ownerSent.payload.body}`)
  need(!ownerSent.payload.body.includes("[") && !ownerSent.payload.body.includes("|"), `Owner push body leaked raw markup: ${ownerSent.payload.body}`)
  need(guestSent.payload.body.includes("Quest 7 ") && !guestSent.payload.body.includes("Secret Owner Plan")
    && guestSent.payload.body.includes("Quest 8: Public Room Task") && guestSent.payload.body.includes("Table") && guestSent.payload.body.includes("Cost"),
    `Guest push body unexpected or leaked private title: ${guestSent.payload.body}`)
}

console.log("All rich chat blocks checks passed (parsing, limits, malformed, XSS, plain, rail, push, SSR, dedup, guest limits).")
