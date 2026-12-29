/**
 * SSR & unit checks for the quest page proof-of-work UI:
 * - ProofList comes before What was built, Tasks, and What was asked in every state from working on
 * - the word "Proven" and the green mark (data-proof="proven") appear ONLY for a run/page verified by Ichor
 * - The Proof overview shows the count before opening details, and expansion reveals each check status
 * - a claim of the Angel without proof is NEVER green and shows "Not proven" + "The Angel says:"
 * - picture-only rows show "See the picture", NOT green, and are never duplicated in Shots
 * - output with HTML tags is escaped and shown as plain text only (never HTML or Markdown)
 * - > 6 rows put non-proven rows first (up to 6) with a button for the rest
 * - while asking, the open Plan shows for each task how it will be proven
 * - taskSay returns "Being proven" when task.proofs has one with state "runs"
 * - task rows show a proof line; task Details has "Helper's note" (not green) and "Note for the next one"
 * - cards for push?, going and delivered show proof count linking to quest page; What the Judge saw stays below
 * - a member gets the proofs of their own God and nothing of another one; a card for a guest shows none
 * - src/web/proof.tsx imports provenRows from src/proven.ts
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { cut } from "../../src/cite.ts"
import { matchesProof } from "../../src/proof-passages.ts"
import { proofLine, provenCount, provenRows } from "../../src/proven.ts"
import { member, type Seen } from "../../src/member.ts"
import { taskSay, usual } from "../../src/status.ts"
import type { Proof, Quest, Task } from "../../src/types.ts"
import { QuestCardView } from "../../src/web/quest.tsx"
import { TaskProofLine } from "../../src/web/proof.tsx"
import { QuestPageView, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

/**
 * Keeps what a user sees on initial render: removes the hidden body of every closed `<details>`
 * while keeping its visible `<summary>...</summary>`.
 */
function visibleOnPage(html: string, expandProofChecks = false): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const start = html.indexOf("<details", i)
    if (start < 0) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, start)
    const tagEnd = html.indexOf(">", start)
    need(tagEnd > start, "Malformed <details> tag")
    const openTag = html.slice(start, tagEnd + 1)
    const isOpen = /\bopen(?:=|[\s>])/.test(openTag)

    let depth = 1
    let pos = tagEnd + 1
    while (depth > 0) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      need(nextClose >= 0, "Unclosed <details>")
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++
        pos = nextOpen + 8
      } else {
        depth--
        pos = nextClose + 10
      }
    }
    const block = html.slice(start, pos)
    const label = block.slice(0, block.indexOf("</summary>"))
    if (!isOpen && expandProofChecks && label.includes(">Proof checks and output<")) {
      out += visibleOnPage(block.slice(tagEnd - start + 1, -10))
    } else if (isOpen) {
      out += block
    } else {
      const sumStart = block.indexOf("<summary")
      const sumEnd = block.indexOf("</summary>")
      if (sumStart >= 0 && sumEnd > sumStart) {
        out += block.slice(sumStart, sumEnd + 10)
      }
    }
    i = pos
  }
  return out
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

function renderPage(q: Quest, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap: usualAll,
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
    ...over,
  }))
}

function renderCard(q: Quest, over: { owner?: boolean; full?: boolean; tasks?: Task[] } = {}): string {
  const qTasks = over.tasks ?? tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    usualMap: usualAll,
    titleOf,
    owner: over.owner ?? true,
    full: over.full ?? true,
    tell: noopTell,
    now: NOW,
  }))
}

// 0. Source invariant: src/web/proof.tsx imports provenRows from src/proven.ts and shared helpers from src/proof-passages.ts.
{
  const src = readFileSync(join(import.meta.dir, "../../src/web/proof.tsx"), "utf8")
  need(src.includes('from "../proven.ts"') && src.includes("provenRows"), "src/web/proof.tsx must import provenRows from ../proven.ts")
  need(src.includes('from "../proof-passages.ts"'), "src/web/proof.tsx must share formatting helpers with ../proof-passages.ts")
  need(!src.includes("T3 Code"), "src/web/proof.tsx must never mention T3 Code")

  const pureSrc = readFileSync(join(import.meta.dir, "../../src/proof-passages.ts"), "utf8")
  need(
    !/from\s+["'](?:react|node:|bun:)|from\s+["']\.\/(?:store|auth|shared|god|main|quests|media|push|web\/)/.test(pureSrc),
    "src/proof-passages.ts must stay pure with no server or React imports",
  )
}

// 1. The Quest tab keeps its Parts disclosure. The Proof tab starts with an overview and folded checks.
{
  for (const key of ["proof_all", "proof_partial", "proof_running", "proof_failed", "proof_picture", "proof_legacy", "proof_many", "proof_long", "working_tasks", "judging", "push_ask", "going", "delivered"] as const) {
    const q = byKey[key]!
    const html = renderPage(q)
    const heroIdx = html.indexOf(q.state === "delivered" ? 'class="gk-plate jf-victory-hero' : 'class="gk-plate gq-hud')
    need(heroIdx > 0, `${key}: missing quest head`)
    if (q.state === "delivered") {
      need(html.includes('Parts, plan &amp; history') || html.includes('Parts &amp; history'), `${key}: delivered quest missing folded Parts & history`)
      need(!html.includes('data-target="proof"'), `${key}: delivered quest keeps Parts & history folded on Quest tab initial render`)
    } else {
      const proofIdx = html.indexOf('data-target="proof"')
      const tasksIdx = html.indexOf('aria-label="Parts map"')
      const askedIdx = html.indexOf('data-target="asked"')
      need(askedIdx === html.lastIndexOf('data-target="asked"'), `${key}: the original request must appear only once`)
      need(proofIdx > heroIdx, `${key}: ProofList must come after the quest's head`)
      need(html.includes('Parts and verification'), `${key}: active quest missing Parts and verification fold`)
      if (tasksIdx > 0) need(proofIdx < tasksIdx, `${key}: ProofList must come before the parts`)
      if (askedIdx > 0) need(proofIdx < askedIdx, `${key}: ProofList must come before What was asked`)
    }

    const proofTabHtml = renderPage(q, { target: "proof" })
    const proofTabVis = visibleOnPage(proofTabHtml)
    need(proofTabVis.includes('aria-label="Proof overview"'), `${key}: Proof overview must be visible`)
    need(!proofTabVis.includes('data-target="proof"'), `${key}: ProofList must start folded`)
    need(visibleOnPage(proofTabHtml, true).includes('data-target="proof"'), `${key}: expanding Proof checks must reveal ProofList`)
  }

  // States before working (posted, planning, asking) do not render ProofList on either Quest or Proof tab.
  for (const key of ["posted", "planning", "asking"] as const) {
    const html = renderPage(byKey[key]!)
    need(!html.includes('data-target="proof"'), `${key}: ProofList should not appear before working`)
    const proofTabHtml = renderPage(byKey[key]!, { target: "proof" })
    need(!proofTabHtml.includes('data-target="proof"'), `${key}: ProofList should not appear on Proof tab before working`)
  }
}

// 2. All proven (proof_all): green Proven badge, count "3 of 3 proven", before/after text, opened details show exact command, exit, time, server, short commit.
{
  const q = byKey.proof_all!
  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  const overview = visibleOnPage(html)
  need(overview.includes("3 of 3 proven") && !overview.includes("bun deploy/tests/export.ts"), "proof_all: only the count belongs on first view")
  need(vis.includes("3 of 3 proven"), "proof_all: missing count 3 of 3 proven")
  need(vis.includes('class="proof-badge" data-proof="proven">Proven<'), "proof_all: missing green Proven badge")
  need(vis.includes("bun deploy/tests/export.ts"), "proof_all: missing command in visible row")
  need(vis.includes("passed in 41 s, and failed on the old code, as it must"), "proof_all: missing before/after summary")
  need(vis.includes("answered 200"), "proof_all: missing page status 200")
  need(!vis.includes("Not proven"), "proof_all: should not say Not proven when all 3 are proven")

  // Opened row includes exact command, exit code, time, server, short commit (8 chars) for now and old code.
  const rows = provenRows(q, tasks.filter(t => t.quest === q.id))
  const openHtml = renderPage(q, {
    target: "proof",
    openProofKeys: new Set([rows[0]!.key]),
    proofOutputs: {
      media_proof_all_1: "$ bun deploy/tests/export.ts\nexit 0\nExport check passed (12 cases).",
      media_proof_all_1_before: "$ bun deploy/tests/export.ts\nexit 1\nFAIL: exportText is not defined",
    },
  })
  need(openHtml.includes("On the old code"), "proof_all opened: missing old code section")
  need(openHtml.includes("44556677") && openHtml.includes("33445566"), "proof_all opened: missing short commits")
  need(openHtml.includes("north"), "proof_all opened: missing server")
  need(openHtml.includes("Export check passed (12 cases)."), "proof_all opened: missing real output")
  need(openHtml.includes("FAIL: exportText is not defined"), "proof_all opened: missing old code output")
}

// 3. Partial proof (proof_partial): 1 of 3 proven, Judge claim without proof is NOT green and shows Not proven + The Angel says:,
//    picture row is NOT green and shows See the picture, and picture is NOT duplicated in Shots.
{
  const q = byKey.proof_partial!
  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(vis.includes("1 of 3 proven"), "proof_partial: missing count 1 of 3 proven")
  need(vis.includes('class="proof-badge" data-proof="proven">Proven<'), "proof_partial: missing Proven for P1")
  need(vis.includes('class="proof-badge" data-proof="picture">See the picture<'), "proof_partial: missing See the picture for P2")
  need(vis.includes('class="proof-badge" data-proof="not">Not proven<'), "proof_partial: Not proven must be visible when proof checks are expanded")
  need(vis.includes("No proof was named for this."), "proof_partial: missing reason for unproven Judge claim")
  need(vis.includes("The Angel says: Clicked export on a big sample and it looked responsive."), "proof_partial: missing quiet Angel quote")

  // Picture already shown by proof row must NOT be rendered a second time in Shots outside ProofList.
  const proofEnd = html.indexOf("</section>", html.indexOf('data-target="proof"'))
  const afterProof = html.slice(proofEnd)
  need(!afterProof.includes("shot_proof_partial"), "proof_partial: picture already shown in proof row must not be shown a second time")
}

// 4. Judge claim without proof and forged ok without run/status are NEVER green (no data-proof="proven", no >Proven<).
{
  const fakeQuest: Quest = {
    ...byKey.delivered!,
    id: "q-judge-claim-only",
    n: 901,
    proofs: [
      { id: "P1", what: { run: "bun test" }, state: "ok" }, // forged ok with NO now run!
      { id: "P2", what: { picture: "Only a picture" }, state: "ok", shot: "shot-pic-only" }, // picture only, never proven!
    ],
    asked: [
      { of: 1, what: "Judge claims feature works without any proof", there: true, saw: "I looked at the diff and everything is great!", proofs: [] },
      { of: 2, what: "Forged ok proof without a real Ichor run", there: true, saw: "All tests pass.", proofs: ["P1"] },
      { of: 3, what: "Picture only visual change", there: true, saw: "Looks good.", proofs: ["P2"] },
    ],
  }
  const html = renderPage(fakeQuest, { tasks: [], target: "proof" })
  const vis = visibleOnPage(html, true)
  need(!html.includes('data-proof="proven"'), "Judge claim / forged ok / picture only must NEVER be green (data-proof=proven)")
  need(!html.includes(">Proven<"), "Judge claim / forged ok / picture only must NEVER show Proven badge")
  need(vis.includes("0 of 3 proven"), "fakeQuest: expected 0 of 3 proven")
  need(vis.includes("Not proven"), "fakeQuest: Not proven must be visible when proof checks are expanded")
  need(vis.includes("The Angel says: I looked at the diff and everything is great!"), "fakeQuest: missing The Angel says:")
  need(vis.includes("See the picture"), "fakeQuest: picture row must say See the picture")
}

// 5. Picture-only quest (proof_picture): NOT green, See the picture, picture not duplicated outside ProofList.
{
  const q = byKey.proof_picture!
  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(!html.includes('data-proof="proven"'), "proof_picture: must never be green")
  need(!html.includes(">Proven<"), "proof_picture: must never show Proven")
  need(vis.includes("0 of 1 proven"), "proof_picture: expected 0 of 1 proven")
  need(vis.includes("See the picture"), "proof_picture: missing See the picture")
  need(vis.includes("/media/shot_proof_picture"), "proof_picture: missing small picture preview")
  const proofEnd = html.indexOf("</section>", html.indexOf('data-target="proof"'))
  need(!html.slice(proofEnd).includes("shot_proof_picture"), "proof_picture: picture must not appear a second time")
}

// 6. Failed proofs (proof_failed): Not proven visible, shows exit failure, passed-before-and-after, and timeout.
{
  const q = byKey.proof_failed!
  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(!html.includes('data-proof="proven"'), "proof_failed: failed proofs must never be green")
  need(visibleOnPage(html).includes("2 failed"), "proof_failed: show failure count before opening details")
  need(vis.includes("0 of 2 proven"), "proof_failed: expected 0 of 2 proven")
  need(vis.includes("Not proven"), "proof_failed: Not proven must be visible")
  need(vis.includes("Exited with 1, expected 0."), "proof_failed: missing wrong-exit reason")
  need(vis.includes("It also passes on the code from before, so it proves nothing."), "proof_failed: missing before/after failure reason")
  need(html.includes("Timed out"), "proof_failed: missing timeout label in details")
}

// 7. Proof running (proof_running): taskSay returns "Being proven", ProofList shows proven, running, and waiting.
{
  const q = byKey.proof_running!
  const qTasks = tasks.filter(t => t.quest === q.id)
  const t2 = qTasks.find(t => t.n === 2)!
  need(taskSay(t2, q, qTasks).word === "Being proven", `taskSay must return "Being proven" when task.proofs has state runs, got "${taskSay(t2, q, qTasks).word}"`)

  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(vis.includes("1 of 3 proven"), "proof_running: expected 1 of 3 proven")
  need(renderPage(q).includes("Being proven"), "proof_running: missing Being proven on task 2")
  need(vis.includes("Ichor is running this proof now."), "proof_running: missing plain running proof line")
  need(vis.includes("Waiting for Ichor to run this proof."), "proof_running: missing plain waiting proof line")
}

// 8. Legacy quest planned before this version (proof_legacy): Not proven visible, Helper's note (not green), Note for the next one.
{
  const q = byKey.proof_legacy!
  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(vis.includes("0 of 2 proven"), "proof_legacy: expected 0 of 2 proven")
  need(vis.includes("Not proven") && vis.includes("Its plan named no proof."), "proof_legacy: Not proven must be visible for pre-proof tasks")
  // The parts' own notes show once a part is opened.
  const noted = tasks.find(t => t.quest === q.id && t.checked && t.summary)
  need(noted, "proof_legacy: needs a part with a helper's note and a summary")
  const part = renderPage(q, { target: `task/${noted.id}` })
  need(!part.includes('class="jf-proof-ok'), "a helper's note must never carry the green mark")
  need(!part.includes(">What was checked<"), "task Details must not label helper note as What was checked")
  need(!part.includes(">Full summary<"), "task Details must rename Full summary to Note for the next one")
  need(part.includes("Helper&#x27;s note") || part.includes("Helper's note"), "task Details missing Helper's note")
  need(part.includes("Note for the next one"), "task Details missing Note for the next one")
}

// 9. More than 6 rows (proof_many, 25 asked things): shows 6 initially, ALL non-proven first, and "Show 19 more".
{
  const q = byKey.proof_many!
  const rows = provenRows(q, [])
  need(rows.length === 25, `proof_many: expected 25 rows, got ${rows.length}`)
  const { proven, all } = provenCount(rows)
  need(proven === 21 && all === 25, `proof_many: expected 21 of 25 proven, got ${proven} of ${all}`)

  const html = renderPage(q, { target: "proof" })
  const vis = visibleOnPage(html, true)
  need(vis.includes("21 of 25 proven"), "proof_many: missing count 21 of 25 proven")
  need(countMatches(html, /class="proof-item"/g) === 6, "proof_many: must render only 6 rows initially")
  need(vis.includes("Show 19 more"), "proof_many: missing Show 19 more button")

  // Requirements 10, 13 (picture), 17, 24 are the 4 non-proven rows and must appear BEFORE the first proven row!
  const idx10 = vis.indexOf("Requirement 10:")
  const idx13 = vis.indexOf("Requirement 13:")
  const idx17 = vis.indexOf("Requirement 17:")
  const idx24 = vis.indexOf("Requirement 24:")
  const idx1 = vis.indexOf("Requirement 1:")
  need(idx10 > 0 && idx13 > 0 && idx17 > 0 && idx24 > 0 && idx1 > 0, "proof_many: expected all 4 non-proven rows plus first proven rows in top 6")
  need(Math.max(idx10, idx13, idx17, idx24) < idx1, "proof_many: non-proven rows must come before proven rows")
}

// 10. While asking, the open Plan shows for each task how it will be proven.
{
  const q = byKey.asking!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("How each task will be proven"), "asking: open Plan missing How each task will be proven")
  need(vis.includes("bun deploy/tests/timer-settings.ts"), "asking: Plan missing task 1 prove command")
  need(vis.includes("bun deploy/tests/timer-chime.ts"), "asking: Plan missing task 2 prove command")
  need(vis.includes("Timer mute toggle in settings"), "asking: Plan missing task 2 prove picture")
}

// 11. Output with HTML tags is shown as plain text only (never HTML or Markdown).
{
  const tagPayload = '<script>alert("xss")</script><img src=x onerror="alert(1)"><b>not bold</b> [not a link](https://evil.invalid)'
  const qTags: Quest = {
    ...byKey.proof_all!,
    id: "q-proof-tags",
    n: 902,
    proofs: [
      {
        id: "P1",
        what: { run: "echo '<script>tag</script>'" },
        state: "ok",
        now: {
          key: "k-tag-1",
          commit: "cc22dd33ee44ff55667788990011223344556677",
          tree: "t-tag",
          code: 0,
          ms: 1500,
          at: NOW,
          server: "north",
          last: tagPayload,
          out: "media-tag-out",
        },
      },
      {
        id: "P2",
        what: { run: "echo fallback" },
        state: "ok",
        now: {
          key: "k-tag-2",
          commit: "cc22dd33ee44ff55667788990011223344556677",
          tree: "t-tag",
          code: 0,
          ms: 900,
          at: NOW,
          server: "north",
          last: tagPayload,
        },
      },
    ],
    asked: [
      { of: 1, what: "Fetched media output escapes HTML tags", there: true, saw: "Checked.", proofs: ["P1"] },
      { of: 2, what: "Inline fallback output escapes HTML tags", there: true, saw: "Checked.", proofs: ["P2"] },
    ],
  }
  const rows = provenRows(qTags, [])
  const html = renderPage(qTags, {
    tasks: [],
    target: "proof",
    openProofKeys: new Set(rows.map(r => r.key)),
    proofOutputs: { "media-tag-out": tagPayload },
  })
  need(!html.includes("<script>"), "output must NEVER render unescaped <script> tag")
  need(!html.includes('<img src=x'), "output must NEVER render unescaped <img> tag")
  need(!html.includes("<b>not bold</b>"), "output must NEVER render unescaped <b> tag")
  need(!html.includes('href="https://evil.invalid"'), "output must NEVER parse Markdown links")
  need(countMatches(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/g) === 2, "both fetched and fallback outputs must render escaped tags as plain text inside <pre>")
}

// 12. Quest cards: push?, going and delivered show proof count linking to quest page; What the Judge saw stays below; guests see none.
{
  for (const key of ["proof_partial", "going", "proof_all"] as const) {
    const q = byKey[key]!
    const html = renderCard(q)
    need(html.includes('class="card-proof"'), `${key} card: missing proof count line`)
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${key} card: proof line must link to quest page`)
  }
  const pushCard = renderCard(byKey.proof_partial!)
  const proofIdx = pushCard.indexOf('class="card-proof"')
  const judgeIdx = pushCard.indexOf("What the Angel saw")
  need(proofIdx > 0 && judgeIdx > proofIdx, "push? card: What the Angel saw must stay below the proof count")
  need(pushCard.includes("1 of 3 proven"), "push? card: missing 1 of 3 proven count")

  const allCard = renderCard(byKey.proof_all!)
  need(allCard.includes('class="card-proof"') && allCard.includes('data-proof="proven"') && allCard.includes("3 of 3 proven"), "delivered all-proven card: missing green 3 of 3 proven")

  // Guest card must never show proof line or proof details.
  const guestCard = renderCard(byKey.proof_all!, { owner: false })
  need(!guestCard.includes("card-proof") && !guestCard.includes("3 of 3 proven") && !guestCard.includes("export.ts"), "guest card must not show proofs")
}

// 13. A member of this God gets its proofs, somebody of another God gets nothing.
{
  const who = (god: string): Seen => ({ me: { id: "u-mem" }, gods: new Set([god]), people: new Set() })
  const mine = member(who(project.id), "quest", byKey.proof_all!) as Quest | undefined
  need(mine?.proofs?.length === byKey.proof_all!.proofs!.length, "A member does not get the proofs of their God.")
  need(member(who("elsewhere"), "quest", byKey.proof_all!) === undefined, "A quest of another God reaches a member.")
  const qTask = tasks.find(t => t.quest === byKey.proof_all!.id)!
  need(member(who("elsewhere"), "task", qTask) === undefined, "A task of another God reaches a member.")
}

// 14. Small quests have no plan. A task's command and the Angel's links answer different questions.
{
  const base = byKey.proof_all!
  const command = base.proofs![0]!
  const wish = base.asked![0]!
  const small: Quest = { ...base, small: true, plan: undefined, asked: [], proofs: [] }
  const task: Task = {
    id: "small-export", quest: small.id, n: 1, title: "Export plain text", brief: wish.what,
    after: [], state: "done", tries: 1,
  }
  const seen: Seen = { me: { id: "u-mem" }, gods: new Set([project.id]), people: new Set() }
  function check(q: Quest, part: Task | undefined, count: number, reason: string, taskText?: string) {
    const mine = member(seen, "quest", q) as Quest | undefined
    need(mine?.small, "Member lost the small quest flag")
    const parts = part ? [part] : []
    const total = part ? 1 : 0
    const tally = `${count} of ${total} proven`
    for (const view of [q, mine]) {
      const html = renderPage(view, { tasks: parts, target: "proof" })
      const start = html.indexOf('data-target="proof"')
      need(start >= 0, "Missing small quest Proof section")
      const card = visibleOnPage(html.slice(start, html.indexOf("</section>", start)))
      const line = part ? renderToStaticMarkup(createElement(TaskProofLine, { q: view, task: part })) : ""
      const summary = proofLine(view, parts)
      need(!/\bplan(?:ned)?\b/i.test(card + line + summary), "Small proof mentioned a plan")
      const pending = view.state === "working" && (part?.state === "running" || part?.state === "waiting")
      const heading = pending ? "Checks pending" : tally
      need(card.includes(heading) && card.includes(reason), `Expected ${heading} and ${reason} in ${card}`)
      if (pending) need(!card.includes(tally), "A pending check must not look like a failed result")
      need(card.includes('data-proof="proven"') === (count === 1), "Incorrect small proof badge")
      if (taskText) need(line.includes(taskText), `Expected ${taskText} in ${line}`)
      if (view.asked?.length && !count) {
        need(card.includes("Not proven") && card.includes("The Angel says: " + wish.saw), "Missing visible Angel observation")
      }
      need(proofLine(view, parts, true) === tally + ".", "Guest summary must contain only counts")
    }
  }

  for (const state of ["waiting", "running"] as const) {
    check({ ...small, state: "working" }, { ...task, state }, 0, 'data-proof="waits"', "Waiting for proof")
  }
  const missing = "The builder gave no proof command."
  check(small, task, 0, missing, missing)
  check(small, undefined, 0, "No proof check is available yet.")
  need(proofLine(small, []).includes("No proof check is available yet."), "Missing empty small summary")

  const unlinked: Quest = { ...small, proofs: [command], asked: [{ ...wish, proofs: [] }] }
  check(unlinked, task, 0, "The Angel linked no proof to this wish.", missing)
  const checked = { ...task, proofs: [command] }
  check({ ...unlinked, asked: [{ ...wish, proofs: ["unknown"] }] }, checked, 0, "The named proof was not found.", "Proven")
  check({ ...unlinked, asked: [wish] }, checked, 1, "bun deploy/tests/export.ts", "bun deploy/tests/export.ts")
  const failed: Proof = { id: command.id, what: command.what, state: "bad", why: "Export was empty." }
  check({ ...small, proofs: [failed], asked: [wish] }, { ...task, proofs: [failed] }, 0, failed.why!, failed.why)

  const ordinary = { ...small, small: false }
  need(proofLine(ordinary, [task]).includes("Its plan named no proof."), "Ordinary task wording changed")
  need(proofLine(ordinary, []).includes("no proof checks were planned."), "Ordinary empty summary changed")
  need(renderPage(ordinary, { tasks: [], target: "proof" }).includes("No proof checks were planned."), "Ordinary empty card changed")
}

// 15. Shared proof passage matcher: rendered quest/task rows, summaries, literal output, fallback, unlinked proofs, planned rows and task isolation.
{
  const decodeHtml = (s: string) =>
    s.replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, m =>
      m === "&amp;" ? "&"
        : m === "&lt;" ? "<"
          : m === "&gt;" ? ">"
            : m === "&quot;" ? '"'
              : "'",
    )

  const renderedText = (html: string) =>
    decodeHtml(
      html
        .replace(/<svg[\s\S]*?<\/svg>/gi, "")
        .replace(/<\/(?:span|code|dt|dd|p|div|li|pre|small|figcaption|summary|details|dl)>/gi, "\n")
        .replace(/<[^>]+>/g, ""),
    )
      .replace(/\n{2,}/g, "\n")
      .trim()

  const renderedProofItems = (html: string) =>
    [...html.matchAll(/<li class="proof-item"[\s\S]*?<\/li>/g)].map(m => renderedText(m[0]!))

  // 15a. Rendered quest rows match in full and in parts (summaries, facts, uppercase kickers, whitespace, cut passages, outputs).
  const allQuest = byKey.proof_all!
  const allTasks = tasks.filter(t => t.quest === allQuest.id)
  const allRows = provenRows(allQuest, allTasks)
  const allOutputs: Record<string, string> = {
    media_proof_all_1: "$ bun deploy/tests/export.ts\nexit 0\nExport check passed (12 cases).\n" + "line detail ".repeat(20) + "FINAL_EXPORT_MARKER",
    media_proof_all_1_before: "$ bun deploy/tests/export.ts\nexit 1\nFAIL: exportText is not defined",
    media_proof_all_2: "$ bun deploy/tests/export-range.ts\nexit 0\nDate range filter passed.",
  }
  const allHtml = renderPage(allQuest, {
    tasks: allTasks,
    target: "proof",
    openProofKeys: new Set(allRows.map(r => r.key)),
    proofOutputs: allOutputs,
  })
  const allRendered = renderedProofItems(allHtml)
  need(allRendered.length === 3, `Expected 3 rendered proof rows on proof_all, got ${allRendered.length}`)

  const readAll = async (id: string) => allOutputs[id]
  for (const rowText of allRendered) {
    need(await matchesProof(rowText, allQuest, allTasks, undefined, readAll), `Full rendered proof_all row did not match:\n${rowText}`)
  }

  for (const okPassage of [
    "passed in 41 s, and failed on the old code, as it must",
    "answered 200",
    "HTTP 200",
    "COMMAND\nbun deploy/tests/export.ts",
    "ON THE OLD CODE\nExit code\t1\nTime   12 s\nServer north\nCommit 33445566",
    "$ bun deploy/tests/export.ts\nexit 1\nFAIL: exportText is not defined",
    "Download reading log as plain text [...] FINAL_EXPORT_MARKER",
    cut(allOutputs.media_proof_all_1!, 90).text,
    "The Angel says: Downloaded the text file and checked every line.",
  ]) {
    need(await matchesProof(okPassage, allQuest, allTasks, undefined, readAll), `Expected proof_all passage to match: ${JSON.stringify(okPassage)}`)
  }

  for (const badPassage of [
    "",
    "   ",
    "completely invented proof sentence",
    "Download reading log as plain text [...] invented tail",
    "FINAL_EXPORT_MARKER [...] Download reading log as plain text",
    // Never join unrelated rows (row 1 + row 2)
    "Download reading log as plain text without HTML markup Filter exported entries by start and end date",
    "Download reading log as plain text [...] Filter exported entries by start and end date",
    // Punctuation in commands and outputs stays meaningful
    "bun deploy tests export ts",
    "FAIL exportText is not defined",
    // Unrendered / arbitrary proof fields are rejected
    "44556677889900aabbccddeeff00112233445566",
    "k-pa-1-now",
    "t-pa-now",
    "media_proof_all_1",
  ]) {
    need(!(await matchesProof(badPassage, allQuest, allTasks, undefined, readAll)), `Expected proof_all passage to be rejected: ${JSON.stringify(badPassage)}`)
  }

  // 15b. Picture rows, Angel claims, failed/timed-out runs, non-zero expected exit, and literal HTML/Markdown output.
  const partialQuest = byKey.proof_partial!
  const partialRows = provenRows(partialQuest, [])
  const partialHtml = renderPage(partialQuest, {
    tasks: [],
    target: "proof",
    openProofKeys: new Set(partialRows.map(r => r.key)),
    proofOutputs: { media_proof_partial_1: "Dialog open/close test passed." },
  })
  for (const rowText of renderedProofItems(partialHtml)) {
    need(await matchesProof(rowText, partialQuest, [], undefined, async id => id === "media_proof_partial_1" ? "Dialog open/close test passed." : undefined),
      `Rendered proof_partial row did not match:\n${rowText}`)
  }
  need(!(await matchesProof("shot_proof_partial", partialQuest, [], undefined, async () => undefined)), "Picture media ID must not match")

  const failedQuest = byKey.proof_failed!
  const failedTasks = tasks.filter(t => t.quest === failedQuest.id)
  const failedRows = provenRows(failedQuest, failedTasks)
  const failedHtml = renderPage(failedQuest, {
    tasks: failedTasks,
    target: "proof",
    openProofKeys: new Set(failedRows.map(r => r.key)),
    proofOutputs: {
      media_proof_fail_1: "FAIL: expected tab 2 at offset 420, got 0",
      media_proof_fail_1_before: "FAIL: sync handler not found",
    },
  })
  const failedOut: Record<string, string> = {
    media_proof_fail_1: "FAIL: expected tab 2 at offset 420, got 0",
    media_proof_fail_1_before: "FAIL: sync handler not found",
  }
  for (const rowText of renderedProofItems(failedHtml)) {
    need(await matchesProof(rowText, failedQuest, failedTasks, undefined, async id => failedOut[id]),
      `Rendered proof_failed row did not match:\n${rowText}`)
  }
  need(await matchesProof("Exit code Timed out", failedQuest, failedTasks, undefined, async () => undefined), "Timed out exit label must match")
  need(await matchesProof("Waiting for peer reply...", failedQuest, failedTasks, undefined, async () => undefined), "Inline run.last without out ID must match")

  const customExitQuest: Quest = {
    ...allQuest,
    id: "q-proof-custom-exit",
    n: 903,
    proofs: [{
      id: "P1",
      what: { run: "bun deploy/tests/expect-two.ts", exit: 2, files: ["src/secret-unrendered-file.ts"], why: "unrendered run what.why" },
      state: "bad",
      why: "Exited with 1, expected 2.",
      now: { key: "k-ce-1", commit: "12345678abcdef0012345678abcdef0012345678", tree: "t-ce", code: 1, ms: 420, at: NOW, server: "north", last: '<script>alert("xss")</script> [not a link](https://evil.invalid)' },
      before: { key: "k-ce-0", commit: "87654321fedcba0087654321fedcba0087654321", tree: "t-ce0", code: 0, ms: 310, at: NOW, server: "north", last: "old output line" },
    }],
    asked: [{ of: 1, what: "Reject invalid input with exit code 2", there: false, saw: "Saw exit 1.", proofs: ["P1"] }],
  }
  need(await matchesProof("Exit code 1 (expected 2)", customExitQuest, [], undefined, async () => undefined), "Expected exit suffix on now run must match")
  need(await matchesProof("0.4 s", customExitQuest, [], undefined, async () => undefined), "Sub-second duration must match")
  need(await matchesProof('<script>alert("xss")</script> [not a link](https://evil.invalid)', customExitQuest, [], undefined, async () => undefined), "Literal HTML/Markdown output must match")
  need(!(await matchesProof("script alert xss", customExitQuest, [], undefined, async () => undefined)), "Punctuation-stripped output must not match")
  need(!(await matchesProof("Exit code 0 (expected 2)", customExitQuest, [], undefined, async () => undefined)), "Before run must not include expected exit suffix")
  need(!(await matchesProof("src/secret-unrendered-file.ts", customExitQuest, [], undefined, async () => undefined)), "Unrendered prove.files must not match")
  need(!(await matchesProof("unrendered run what.why", customExitQuest, [], undefined, async () => undefined)), "Unrendered run what.why must not match")

  // 15c. Unlinked proofs are rejected and output() is never called for them.
  const unlinkedCalls: string[] = []
  const unlinkedQuest: Quest = {
    ...allQuest,
    id: "q-proof-unlinked",
    n: 904,
    proofs: [
      {
        id: "P1",
        what: { run: "bun deploy/tests/linked.ts" },
        state: "ok",
        now: { key: "k-u-1", commit: "aaaa1111bbbb2222cccc3333dddd4444eeee5555", tree: "t-u1", code: 0, ms: 2000, at: NOW, server: "north", last: "HIDDEN_LINKED_LAST", out: "out-linked-1" },
      },
      {
        id: "P2",
        what: { run: "bun deploy/tests/unlinked-secret.ts" },
        state: "ok",
        why: "Unlinked proof note",
        now: { key: "k-u-2", commit: "ffff9999eeee8888dddd7777cccc6666bbbb5555", tree: "t-u2", code: 0, ms: 3000, at: NOW, server: "south", last: "UNLINKED_LAST_TEXT", out: "out-unlinked-2" },
      },
    ],
    asked: [{ of: 1, what: "Linked requirement only", there: true, saw: "Checked linked.", proofs: ["P1"] }],
  }
  const readUnlinked = async (id: string) => {
    unlinkedCalls.push(id)
    if (id === "out-linked-1") return "LINKED_REAL_OUTPUT"
    if (id === "out-unlinked-2") return "UNLINKED_SECRET_OUTPUT"
    return undefined
  }
  need(await matchesProof("LINKED_REAL_OUTPUT", unlinkedQuest, [], undefined, readUnlinked), "Linked proof output must match")
  need(!(await matchesProof("bun deploy/tests/unlinked-secret.ts", unlinkedQuest, [], undefined, readUnlinked)), "Unlinked proof command must be rejected")
  need(!(await matchesProof("UNLINKED_LAST_TEXT", unlinkedQuest, [], undefined, readUnlinked)), "Unlinked proof last output must be rejected")
  need(!(await matchesProof("UNLINKED_SECRET_OUTPUT", unlinkedQuest, [], undefined, readUnlinked)), "Unlinked proof media output must be rejected")
  need(!unlinkedCalls.includes("out-unlinked-2"), `output() must never be called for unlinked proof IDs, got: ${unlinkedCalls.join(", ")}`)

  // 15d. Output fallback rules: run.last is hidden whenever run.out exists (whether readable, missing or throwing); inline run.last works without calling output().
  const fallbackCalls: string[] = []
  const fallbackQuest: Quest = {
    ...allQuest,
    id: "q-proof-fallback",
    n: 905,
    proofs: [
      {
        id: "P1",
        what: { run: "bun deploy/tests/out-present.ts" },
        state: "ok",
        now: { key: "k-f-1", commit: "1111222233334444555566667777888899990000", tree: "t-f1", code: 0, ms: 1000, at: NOW, server: "north", last: "HIDDEN_FALLBACK_PRESENT", out: "out-present" },
      },
      {
        id: "P2",
        what: { run: "bun deploy/tests/out-missing.ts" },
        state: "ok",
        now: { key: "k-f-2", commit: "1111222233334444555566667777888899990000", tree: "t-f2", code: 0, ms: 1000, at: NOW, server: "north", last: "HIDDEN_FALLBACK_MISSING", out: "out-missing" },
        before: { key: "k-f-2b", commit: "9999888877776666555544443333222211110000", tree: "t-f2b", code: 1, ms: 1000, at: NOW, server: "north", last: "BEFORE_INLINE_FALLBACK" },
      },
      {
        id: "P3",
        what: { run: "bun deploy/tests/out-throws.ts" },
        state: "ok",
        now: { key: "k-f-3", commit: "1111222233334444555566667777888899990000", tree: "t-f3", code: 0, ms: 1000, at: NOW, server: "north", last: "HIDDEN_FALLBACK_THROWS", out: "out-throws" },
      },
      {
        id: "P4",
        what: { run: "bun deploy/tests/out-inline.ts" },
        state: "ok",
        now: { key: "k-f-4", commit: "1111222233334444555566667777888899990000", tree: "t-f4", code: 0, ms: 1000, at: NOW, server: "north", last: "VISIBLE_INLINE_LAST_ONLY" },
      },
    ],
    asked: [
      { of: 1, what: "Present output", there: true, saw: "ok", proofs: ["P1"] },
      { of: 2, what: "Missing output", there: true, saw: "ok", proofs: ["P2"] },
      { of: 3, what: "Throwing output", there: true, saw: "ok", proofs: ["P3"] },
      { of: 4, what: "Inline output", there: true, saw: "ok", proofs: ["P4"] },
    ],
  }
  const readFallback = async (id: string) => {
    fallbackCalls.push(id)
    if (id === "out-present") return "REAL_PRESENT_OUTPUT"
    if (id === "out-throws") throw new Error("disk unreadable")
    return undefined
  }
  need(await matchesProof("VISIBLE_INLINE_LAST_ONLY", fallbackQuest, [], undefined, readFallback), "Inline run.last without out ID must match")
  need(fallbackCalls.length === 0, `Inline run.last should match without calling output(), got: ${fallbackCalls.join(", ")}`)
  need(await matchesProof("REAL_PRESENT_OUTPUT", fallbackQuest, [], undefined, readFallback), "Readable out media must match")
  need(await matchesProof("BEFORE_INLINE_FALLBACK", fallbackQuest, [], undefined, readFallback), "Before inline run.last without out ID must match")
  need(!(await matchesProof("HIDDEN_FALLBACK_PRESENT", fallbackQuest, [], undefined, readFallback)), "Hidden run.last must be rejected when run.out exists and is readable")
  need(!(await matchesProof("HIDDEN_FALLBACK_MISSING", fallbackQuest, [], undefined, readFallback)), "Hidden run.last must be rejected when run.out is missing")
  need(!(await matchesProof("HIDDEN_FALLBACK_THROWS", fallbackQuest, [], undefined, readFallback)), "Hidden run.last must be rejected when output() throws")
  need(!(await matchesProof("The output file is gone.", fallbackQuest, [], undefined, readFallback)), "Missing output error chrome must not supply a passage")
  need(!(await matchesProof("Commit 11112222 On the old code", fallbackQuest, [], undefined, readFallback)), "Uncut passage must not bridge across missing output")

  // 15e. Task isolation, TaskProofLine rendering, scouts, planned rows, and legacy tasks.
  const t1: Task = {
    id: "iso-t1", quest: unlinkedQuest.id, n: 1, title: "Task one title", plain: "Task one plain", brief: "Task one secret brief",
    after: [], state: "done", tries: 1,
    prove: [{ run: "bun deploy/tests/task-one.ts" }],
    proofs: [{
      id: "TP1", n: 1, what: { run: "bun deploy/tests/task-one.ts" }, state: "ok",
      now: { key: "k-t1", commit: "aaaa000011112222333344445555666677778888", tree: "t-t1", code: 0, ms: 4000, at: NOW, server: "north", last: "T1_HIDDEN_LAST", out: "out-t1" },
    }],
  }
  const t2: Task = {
    id: "iso-t2", quest: unlinkedQuest.id, n: 2, title: "Task two title", plain: "Task two plain", brief: "Task two brief",
    after: [], state: "done", tries: 1,
    prove: [{ run: "bun deploy/tests/task-two.ts" }],
    proofs: [{
      id: "TP2", n: 2, what: { run: "bun deploy/tests/task-two.ts" }, state: "ok",
      now: { key: "k-t2", commit: "bbbb000011112222333344445555666677778888", tree: "t-t2", code: 0, ms: 5000, at: NOW, server: "south", last: "T2_HIDDEN_LAST", out: "out-t2" },
    }],
  }
  const scoutTask: Task = {
    id: "iso-scout", quest: unlinkedQuest.id, n: 3, role: "scout", title: "Scout task", plain: "Scout findings", brief: "Scout brief",
    after: [], state: "done", tries: 1,
    prove: [{ run: "bun deploy/tests/scout.ts" }],
    proofs: [{
      id: "SP1", n: 3, what: { run: "bun deploy/tests/scout.ts" }, state: "ok",
      now: { key: "k-sc", commit: "cccc000011112222333344445555666677778888", tree: "t-sc", code: 0, ms: 1000, at: NOW, server: "north", last: "SCOUT_LAST", out: "out-scout" },
    }],
  }
  const isoCalls: string[] = []
  const readIso = async (id: string) => {
    isoCalls.push(id)
    if (id === "out-t1") return "TASK_ONE_REAL_OUTPUT"
    if (id === "out-t2") return "TASK_TWO_REAL_OUTPUT"
    if (id === "out-scout") return "SCOUT_REAL_OUTPUT"
    if (id === "out-linked-1") return "LINKED_REAL_OUTPUT"
    return undefined
  }

  const t1LineText = renderedText(renderToStaticMarkup(createElement(TaskProofLine, { q: unlinkedQuest, task: t1 })))
  need(await matchesProof(t1LineText, unlinkedQuest, [t1, t2, scoutTask], t1, readIso), `Rendered TaskProofLine for t1 did not match: ${t1LineText}`)
  need(await matchesProof("TASK_ONE_REAL_OUTPUT", unlinkedQuest, [t1, t2, scoutTask], t1, readIso), "Task 1 output must match for task 1")
  need(!(await matchesProof("T1_HIDDEN_LAST", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Task 1 hidden run.last must be rejected when out ID exists")
  need(!(await matchesProof("TASK_TWO_REAL_OUTPUT", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Task 2 output must be rejected for task 1")
  need(!(await matchesProof("bun deploy/tests/task-two.ts", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Task 2 command must be rejected for task 1")
  need(!(await matchesProof("LINKED_REAL_OUTPUT", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Quest asked proof output must be rejected for explicit task 1")
  need(!(await matchesProof("Linked requirement only", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Quest asked row must be ignored for explicit task 1")
  need(!(await matchesProof("Task one secret brief", unlinkedQuest, [t1, t2, scoutTask], t1, readIso)), "Task brief is not rendered in proof row")
  need(!isoCalls.includes("out-t2") && !isoCalls.includes("out-scout") && !isoCalls.includes("out-linked-1"),
    `Explicit task 1 must never read other task or quest outputs, called: ${isoCalls.join(", ")}`)

  // Scout task produces no proof row for either explicit task or fallback quest rows.
  isoCalls.length = 0
  need(!(await matchesProof("bun deploy/tests/scout.ts", unlinkedQuest, [t1, t2, scoutTask], scoutTask, readIso)), "Scout task must produce no proof row")
  need(!(await matchesProof("SCOUT_REAL_OUTPUT", { ...unlinkedQuest, asked: undefined }, [t1, t2, scoutTask], undefined, readIso)), "Fallback quest proof rows must skip scouts")
  need(!isoCalls.includes("out-scout"), `output() must never be called for scout task, called: ${isoCalls.join(", ")}`)

  // Running and planned rows (ProofRowItem vs TaskProofLine)
  const runQuest = byKey.proof_running!
  const runTasks = tasks.filter(t => t.quest === runQuest.id)
  const runTask2 = runTasks.find(t => t.n === 2)!
  const waitTask3 = runTasks.find(t => t.n === 3)!
  const runHtml = renderPage(runQuest, { tasks: runTasks, target: "proof", openProofKeys: new Set(provenRows(runQuest, runTasks).map(r => r.key)) })
  for (const rowText of renderedProofItems(runHtml)) {
    need(await matchesProof(rowText, runQuest, runTasks, undefined, async () => undefined), `Rendered proof_running row did not match:\n${rowText}`)
  }
  const t2LineText = renderedText(renderToStaticMarkup(createElement(TaskProofLine, { q: runQuest, task: runTask2 })))
  const t3LineText = renderedText(renderToStaticMarkup(createElement(TaskProofLine, { q: runQuest, task: waitTask3 })))
  need(await matchesProof(t2LineText, runQuest, runTasks, runTask2, async () => undefined), `Running TaskProofLine did not match: ${t2LineText}`)
  need(await matchesProof(t3LineText, runQuest, runTasks, waitTask3, async () => undefined), `Planned waiting TaskProofLine did not match: ${t3LineText}`)
  need(await matchesProof("This command has not run yet.", runQuest, runTasks, waitTask3, async () => undefined), "Planned waiting row detail note must match")
  need(!(await matchesProof("Being proven", runQuest, runTasks, undefined, async () => undefined)), "TaskProofLine-only label Being proven must not match quest ProofRowItem")
  need(!(await matchesProof("Waiting for proof", runQuest, runTasks, undefined, async () => undefined)), "TaskProofLine-only label Waiting for proof must not match quest ProofRowItem")

  // Planned picture & page tasks (waiting) and unrun done task
  const plannedPicTask: Task = {
    id: "plan-pic", quest: runQuest.id, n: 4, title: "Tune contrast", plain: "Check dark contrast", brief: "b",
    after: [], state: "waiting", tries: 1, prove: [{ picture: "Timer mute toggle in settings" }],
  }
  const plannedPageTask: Task = {
    id: "plan-page", quest: runQuest.id, n: 5, title: "Open timer page", plain: "Check timer route", brief: "b",
    after: [], state: "waiting", tries: 1, prove: [{ page: "https://lantern.example.invalid/timer" }],
  }
  const plannedUnrunDone: Task = {
    id: "plan-done", quest: runQuest.id, n: 6, title: "Done without runs", plain: "Finished code only", brief: "b",
    after: [], state: "done", tries: 1, prove: [{ run: "bun deploy/tests/unrun-check.ts" }],
  }
  const picLineText = renderedText(renderToStaticMarkup(createElement(TaskProofLine, { q: runQuest, task: plannedPicTask })))
  const pageLineText = renderedText(renderToStaticMarkup(createElement(TaskProofLine, { q: runQuest, task: plannedPageTask })))
  need(await matchesProof(picLineText, runQuest, [plannedPicTask], plannedPicTask, async () => undefined), `Planned picture TaskProofLine did not match: ${picLineText}`)
  need(await matchesProof(pageLineText, runQuest, [plannedPageTask], plannedPageTask, async () => undefined), `Planned page TaskProofLine did not match: ${pageLineText}`)
  need(await matchesProof("Proof checks have not run.", runQuest, [plannedUnrunDone], plannedUnrunDone, async () => undefined), "Unrun planned task reason must match")

  // Legacy task without prove/proofs matches its rendered reason and rejects helper/summary notes.
  const legQuest = byKey.proof_legacy!
  const legTasks = tasks.filter(t => t.quest === legQuest.id)
  const legTask1 = legTasks.find(t => t.n === 1)!
  need(await matchesProof("Its plan named no proof.", legQuest, legTasks, legTask1, async () => undefined), "Legacy task proof reason must match")
  need(!(await matchesProof("Helper checked spacing at 360 px", legQuest, legTasks, legTask1, async () => undefined)), "Task checked helper note must not match proof row")
  need(!(await matchesProof("Adjusted list padding tokens", legQuest, legTasks, legTask1, async () => undefined)), "Task summary note must not match proof row")

  // Quest with no rows matches nothing.
  need(!(await matchesProof("No proof checks were planned.", { ...legQuest, asked: undefined }, [], undefined, async () => undefined)), "Quest with zero proof rows must match nothing")
}

console.log("All proof-page checks passed (order, green-only-when-proven, Not proven visible, Judge claim never green, HTML tags as text, >6 ordering, asking plan proofs, task Being proven, cards, guest privacy, small quests, proof passage matching).")
