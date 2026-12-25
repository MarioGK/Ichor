/**
 * Static SSR and route checks for the God's folder page (src/web/folder.tsx and src/web/ui.tsx):
 * - Route parsing with both encoded (#folder/god%2FINSTRUCTIONS.md) and plain (#folder/god/INSTRUCTIONS.md) paths
 * - List grouping order (Instructions: all Gods then workspaces by name, Skills with front matter, Plans by workspace newest first and folded when many)
 * - Filter by name when there are many files
 * - File reading: Markdown rendering, skill front matter shown as name and description (never raw --- lines), 1,500-char instruction budget
 * - History: date, who, why, added/removed line diff, "File then" view, Take back confirmation, server error display
 * - Offline line with waiting count, turned-off state, loading state, and plain non-Git visible wording
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FIRST_INSTRUCTIONS, type CommitEntry, type HomeFile, type HomeStatus, type ReadResult } from "../../src/home.ts"
import type { Project } from "../../src/types.ts"
import {
  diffLines,
  FileHistoryView,
  FileReadView,
  FolderListView,
  FolderStatusBanner,
  formatSkillDoc,
  INSTRUCTIONS_LIMIT,
  parseSkillDoc,
} from "../../src/web/folder.tsx"
import { folderHref, parseRoute } from "../../src/web/ui.tsx"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function checkNoGitJargon(html: string, label: string) {
  const text = html.replace(/<[^>]+>/g, " ")
  const forbidden = text.match(/\b(commits?|push(?:ed|ing)?|branch(?:es)?|repositor(?:y|ies)|hash(?:es)?|sha|reverts?|merg(?:e|ed|ing))\b/gi)
  need(!forbidden, `${label}: found Git jargon in visible text: ${forbidden?.join(", ")}`)
}

const models = { god: "c/o", leader: "c/o", party: "c/s", judge: "c/o", helper: "c/h" }
const projects: Project[] = [
  { id: "p-z", name: "Zebra App", folder: "zebra-app", url: "https://example.invalid/z.git", branch: "main", rule: "any", servers: [], push: "ask", models },
  { id: "p-a", name: "Alpha Tool", folder: "alpha-tool", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models },
]

const T = Date.parse("2026-06-15T14:30:00Z")

// 1. Route parsing: #folder, encoded paths, plain paths, malformed percent escapes.
{
  const root = parseRoute("#folder")
  need(root.at === "folder" && root.id === "", `Expected folder root route, got ${JSON.stringify(root)}`)

  const paths = [
    "god/INSTRUCTIONS.md",
    "god/alpha-tool/INSTRUCTIONS.md",
    "skills/deploy-checks/SKILL.md",
    "plans/zebra-app/12-visual-god.md",
  ]
  for (const p of paths) {
    const href = folderHref(p)
    need(href.startsWith("#folder/") && !href.slice("#folder/".length).includes("/"), `folderHref must encode slashes: ${href}`)
    const fromEncoded = parseRoute(href)
    need(fromEncoded.at === "folder" && fromEncoded.id === p, `Encoded route failed for ${p}: ${JSON.stringify(fromEncoded)}`)
    const fromPlain = parseRoute(`#folder/${p}`)
    need(fromPlain.at === "folder" && fromPlain.id === p, `Plain route failed for ${p}: ${JSON.stringify(fromPlain)}`)
  }

  const badPct = parseRoute("#folder/skills%ZZbroken")
  need(badPct.at === "folder" && badPct.id === "skills%ZZbroken", `Malformed percent route should not throw: ${JSON.stringify(badPct)}`)
}

// 2. Skill front matter builder & parser round-trip.
{
  const doc = formatSkillDoc("Deploy Checks", "Use when: verifying a release \"before\" going live", "# Steps\n\n1. Run smoke.\n")
  const parsed = parseSkillDoc(doc)
  need(parsed && parsed.name === "deploy-checks", `Unexpected parsed skill name: ${JSON.stringify(parsed)}`)
  need(parsed.description === 'Use when: verifying a release "before" going live', `Unexpected parsed skill desc: ${parsed.description}`)
  need(parsed.body.includes("# Steps") && parsed.body.includes("1. Run smoke."), `Unexpected skill body: ${parsed.body}`)
}

// 3. List rendering: 3 groups in exact order, workspace sorting, newest-first folded plans, search field, metadata.
{
  const files: HomeFile[] = [
    { path: "god/zebra-app/INSTRUCTIONS.md", size: 120, kind: "instructions", at: T - 3600_000, who: "the owner", why: "Keep Zebra visual" },
    { path: "god/INSTRUCTIONS.md", size: 420, kind: "instructions", at: T - 7200_000, who: "Ichor", why: "Create first instructions: be visual" },
    { path: "god/alpha-tool/INSTRUCTIONS.md", size: 95, kind: "instructions", at: T - 1800_000, who: "the God of Alpha Tool", why: "Prefer small tables" },
    { path: "skills/visual-cards/SKILL.md", size: 310, kind: "skill", name: "visual-cards", description: "Show quest cards and charts clearly", at: T - 900_000, who: "the owner", why: "Add skill visual-cards" },
    { path: "plans/alpha-tool/1-first-setup.md", size: 900, kind: "plan", at: T - 500_000, who: "Ichor", why: "Record plan for quest 1" },
    { path: "plans/alpha-tool/2-second-step.md", size: 900, kind: "plan", at: T - 400_000, who: "Ichor", why: "Record plan for quest 2" },
    { path: "plans/alpha-tool/3-third-step.md", size: 900, kind: "plan", at: T - 300_000, who: "Ichor", why: "Record plan for quest 3" },
    { path: "plans/alpha-tool/4-fourth-step.md", size: 900, kind: "plan", at: T - 200_000, who: "Ichor", why: "Record plan for quest 4" },
    { path: "plans/alpha-tool/5-fifth-step.md", size: 900, kind: "plan", at: T - 100_000, who: "Ichor", why: "Record plan for quest 5" },
    { path: "plans/alpha-tool/6-newest-plan.md", size: 900, kind: "plan", at: T, who: "Ichor", why: "Record plan for quest 6" },
  ]
  const okStatus: HomeStatus = { state: "ok", pending: 0, failed: [] }
  const html = renderToStaticMarkup(createElement(FolderListView, {
    status: okStatus,
    files,
    projects,
    onNewSkill: () => {},
    onNewWorkspaceInstructions: () => {},
  }))

  // Three groups in order: Instructions -> Skills -> Plans
  const iInst = html.indexOf(">Instructions<")
  const iSkills = html.indexOf(">Skills<")
  const iPlans = html.indexOf(">Plans<")
  need(iInst > 0 && iSkills > iInst && iPlans > iSkills, "Groups must appear in order: Instructions, Skills, Plans.")

  // Instructions order: For all Gods -> Alpha Tool -> Zebra App
  const iAll = html.indexOf("For all Gods")
  const iAlpha = html.indexOf("Alpha Tool")
  const iZebra = html.indexOf("Zebra App")
  need(iAll > iInst && iAlpha > iAll && iZebra > iAlpha, "Instructions must order For all Gods first, then workspaces by name.")

  // Skill shows name and description from front matter, plus who & why
  need(html.includes("visual-cards") && html.includes("Show quest cards and charts clearly"), "Skill row missing name or description.")
  need(html.includes("Add skill visual-cards") && html.includes("the owner"), "Row missing who or why metadata.")

  // Plans are newest first and folded in <details> when there are many
  need(html.includes('<details class="folder-fold">'), "Many plans must be folded in <details>.")
  need(html.includes("6 plans"), "Folded plan group missing count.")
  const iPlan6 = html.indexOf("Quest 6: Newest plan")
  const iPlan1 = html.indexOf("Quest 1: First setup")
  need(iPlan6 > 0 && iPlan1 > iPlan6, "Plans must be sorted newest first.")

  // Links use encoded paths so slashes survive the route reader
  need(html.includes('href="#folder/god%2FINSTRUCTIONS.md"'), "File links must encode slashes.")

  // Search filter field appears when there are many files
  need(html.includes('type="search"') && html.includes("Filter by name"), "Search input missing when there are many files.")

  checkNoGitJargon(html, "folder list")

  // Filtering by name narrows the list
  const filteredHtml = renderToStaticMarkup(createElement(FolderListView, {
    status: okStatus,
    files,
    projects,
    filter: "visual-cards",
  }))
  need(filteredHtml.includes("visual-cards") && !filteredHtml.includes("Zebra App"), "Name filter did not filter list rows.")
}

// 4. File reading: skill hides raw YAML front matter and shows Name + Description; instructions show 1,500-char budget.
{
  const skillText = "---\nname: visual-cards\ndescription: Prefer cards and small charts\n---\n\n# Visual cards\n\nUse `[quest 12]` on its own line.\n"
  const skillFile: ReadResult = { path: "skills/visual-cards/SKILL.md", text: skillText, version: "abcdef123456" }
  const skillHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: skillFile.path,
    file: skillFile,
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(skillHtml.includes("<dt>Name</dt><dd>visual-cards</dd>"), "Skill reader must show Name from front matter.")
  need(skillHtml.includes("<dt>Description</dt><dd>Prefer cards and small charts</dd>"), "Skill reader must show Description from front matter.")
  need(!skillHtml.includes("---"), "Skill reader must not show raw YAML front matter delimiters.")
  need(skillHtml.includes("Visual cards") && skillHtml.includes("<code>[quest 12]</code>"), "Skill reader must render Markdown body.")
  checkNoGitJargon(skillHtml, "skill read view")

  const instText = "# How to answer\n\nBe visual.\n"
  const instFile: ReadResult = { path: "god/INSTRUCTIONS.md", text: instText, version: "abcdef123456" }
  const instHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: instFile.path,
    file: instFile,
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(instHtml.includes(`${instText.length} of ${INSTRUCTIONS_LIMIT.toLocaleString("en-US")} characters read in one turn`), "Instructions view missing 1,500-char usage budget.")
  need(instHtml.includes('role="meter"') && instHtml.includes('aria-valuemax="1500"'), "Instructions budget missing accessible meter.")
  checkNoGitJargon(instHtml, "instructions read view")

  // FIRST_INSTRUCTIONS (and older god/INSTRUCTIONS.md with literal ```chart) render the last bullet cleanly without flipped code tags.
  const firstInstHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: "god/INSTRUCTIONS.md",
    file: { path: "god/INSTRUCTIONS.md", text: FIRST_INSTRUCTIONS, version: "abcdef123456" },
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(firstInstHtml.includes("<code>chart</code>") && firstInstHtml.includes("<code>bar Title</code>")
    && firstInstHtml.includes("<code>line Title</code>") && firstInstHtml.includes("<code>label: number</code>"),
    `FIRST_INSTRUCTIONS chart bullet did not render inline code spans cleanly:\n${firstInstHtml}`)
  need(!firstInstHtml.includes("<code> or </code>") && !firstInstHtml.includes("<code>, followed by </code>"),
    `FIRST_INSTRUCTIONS flipped code tags:\n${firstInstHtml}`)

  const legacyInst = FIRST_INSTRUCTIONS.replace("A fenced `chart` block", "A fenced ```chart block")
  const legacyInstHtml = renderToStaticMarkup(createElement(FileReadView, {
    path: "god/INSTRUCTIONS.md",
    file: { path: "god/INSTRUCTIONS.md", text: legacyInst, version: "abcdef123456" },
    projects,
    onEdit: () => {},
    onHistory: () => {},
  }))
  need(legacyInstHtml.includes("<code>bar Title</code>") && legacyInstHtml.includes("<code>line Title</code>") && legacyInstHtml.includes("<code>label: number</code>"),
    `Legacy triple-backtick chart bullet did not render inline code spans cleanly:\n${legacyInstHtml}`)
  need(!legacyInstHtml.includes("<code> or </code>") && !legacyInstHtml.includes("<code>, followed by </code>"),
    `Legacy triple-backtick chart bullet flipped code tags:\n${legacyInstHtml}`)
}

// 5. History view: date, who, why, added/removed diff, "File then" tab, Take back button, and server error display.
{
  const entries: CommitEntry[] = [
    { commit: "3333333333333333333333333333333333333333", why: "Take back 2222222: Add chart rule", who: "the owner", at: T + 60_000 },
    { commit: "2222222222222222222222222222222222222222", why: "Add chart rule", who: "the owner", at: T },
    { commit: "1111111111111111111111111111111111111111", why: "Create first instructions", who: "Ichor", at: T - 3600_000 },
  ]
  const selectedRead: ReadResult = {
    path: "god/INSTRUCTIONS.md",
    text: "# How to answer\n\nBe visual.\nPrefer charts.\n",
    prevText: "# How to answer\n\nBe brief.\n",
    version: entries[1]!.commit,
  }
  const d = diffLines(selectedRead.prevText!, selectedRead.text)
  need(d.added === 2 && d.removed === 1, `Expected 2 added and 1 removed, got ${JSON.stringify(d)}`)

  const histChangesHtml = renderToStaticMarkup(createElement(FileHistoryView, {
    path: "god/INSTRUCTIONS.md",
    entries,
    selectedCommit: entries[1]!.commit,
    selectedRead,
    onSelect: () => {},
    onTakeBack: () => {},
    takeBackError: "Later changes are in the way, so this save could not be taken back. Nothing was changed.",
  }))
  need(histChangesHtml.includes("Take back: Add chart rule"), "Take-back entry should strip internal short hash.")
  need(histChangesHtml.includes("Add chart rule") && histChangesHtml.includes("the owner"), "History missing why or who.")
  need(histChangesHtml.includes("2 lines added, 1 line removed"), "History diff missing added/removed summary.")
  need(histChangesHtml.includes("Added: ") && histChangesHtml.includes("Prefer charts."), "History diff missing added line.")
  need(histChangesHtml.includes("Removed: ") && histChangesHtml.includes("Be brief."), "History diff missing removed line.")
  need(histChangesHtml.includes("Take back"), "History detail missing Take back button.")
  need(histChangesHtml.includes("Later changes are in the way, so this save could not be taken back. Nothing was changed."), "History missing server take-back error.")
  need(!histChangesHtml.includes("2222222"), "History visible HTML must not display raw hashes.")
  checkNoGitJargon(histChangesHtml, "history diff view")

  const histThenHtml = renderToStaticMarkup(createElement(FileHistoryView, {
    path: "god/INSTRUCTIONS.md",
    entries,
    selectedCommit: entries[0]!.commit,
    selectedRead,
    initialTab: "then",
    onSelect: () => {},
    onTakeBack: () => {},
  }))
  need(histThenHtml.includes("Prefer charts.") && histThenHtml.includes("folder-then-card"), "History 'File then' view did not render file contents.")
  checkNoGitJargon(histThenHtml, "history file-then view")
}

// 6. State banners: offline line with waiting count, off state, loading state.
{
  const offlineStatus: HomeStatus = { state: "offline", pending: 2, failed: [], offline: "Connection refused" }
  const offlineHtml = renderToStaticMarkup(createElement(FolderStatusBanner, { status: offlineStatus, onRetry: () => {} }))
  need(offlineHtml.includes("Saved here. It goes to GitHub as soon as it answers."), "Offline banner missing required calm sentence.")
  need(offlineHtml.includes("2 changes waiting."), "Offline banner missing number of waiting changes.")
  checkNoGitJargon(offlineHtml, "offline banner")

  const offHtml = renderToStaticMarkup(createElement(FolderListView, {
    status: { state: "off", pending: 0, failed: [] },
    files: [],
    projects,
  }))
  need(offHtml.includes("turned off") && offHtml.includes('href="#settings"'), "Off state must explain folder is off and link to Settings.")
  checkNoGitJargon(offHtml, "off state")

  const loadingHtml = renderToStaticMarkup(createElement(FolderStatusBanner, { loading: true }))
  need(loadingHtml.includes("Loading the folder"), "Loading banner missing calm loading message.")
  checkNoGitJargon(loadingHtml, "loading banner")
}

console.log("All God's folder page SSR and route checks passed (encoded/plain routes, list groups, skill reader, 1500-char budget, history diff/then/take-back, offline/off/loading, plain wording).")
